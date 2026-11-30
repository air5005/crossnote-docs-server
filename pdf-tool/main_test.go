package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
)

func fixture(t *testing.T) string {
	t.Helper()
	objects := []string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] /MediaBox [0 0 500 700] /Resources << >> >>",
		"<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Annots [6 0 R 7 0 R] >>",
		"<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>",
		"<< /Length 4 >>\nstream\nq Q\nendstream",
		"<< /Type /Annot /Subtype /Watermark /Rect [10 10 24 24] /P 3 0 R >>",
		"<< /Type /Annot /Subtype /Stamp /Rect [40 40 54 54] /P 3 0 R /Name /Approved >>",
	}
	var pdf bytes.Buffer
	pdf.WriteString("%PDF-1.7\n")
	var offsets []int
	for i, obj := range objects {
		offsets = append(offsets, pdf.Len())
		fmt.Fprintf(&pdf, "%d 0 obj\n%s\nendobj\n", i+1, obj)
	}
	xref := pdf.Len()
	fmt.Fprintf(&pdf, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, offset := range offsets {
		fmt.Fprintf(&pdf, "%010d 00000 n \n", offset)
	}
	fmt.Fprintf(&pdf, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, xref)
	path := filepath.Join(t.TempDir(), "fixture.pdf")
	if err := os.WriteFile(path, pdf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func inspectFile(t *testing.T, file string, count int, pages ...int) {
	t.Helper()
	var out bytes.Buffer
	if err := run(t.Context(), []string{"inspect", file}, strings.NewReader(""), &out); err != nil {
		t.Fatal(err)
	}
	var info struct {
		PageCount      int
		WatermarkPages []int
	}
	if err := json.Unmarshal(out.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info.PageCount != count || !slices.Equal(info.WatermarkPages, pages) || info.WatermarkPages == nil {
		t.Fatalf("inspect returned %s", out.String())
	}
}

func verifyChineseTextMap(t *testing.T, file string) {
	t.Helper()
	f, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	ctx, err := api.ReadAndValidate(t.Context(), f, model.NewStatelessConfiguration())
	if err != nil {
		t.Fatal(err)
	}
	_, _, attrs, err := ctx.PageDict(t.Context(), 2, false)
	if err != nil {
		t.Fatal(err)
	}
	fonts, err := ctx.DereferenceDict(attrs.Resources["Font"])
	if err != nil || len(fonts) != 1 {
		t.Fatalf("missing watermark font: %v", err)
	}
	for _, ref := range fonts {
		d, err := ctx.DereferenceDict(ref)
		if err != nil {
			t.Fatal(err)
		}
		cmap, _, err := ctx.DereferenceStreamDict(d["ToUnicode"])
		if err != nil || cmap == nil {
			t.Fatalf("missing Unicode mapping: %v", err)
		}
		if err = ctx.DecodeStream(cmap); err != nil {
			t.Fatal(err)
		}
		// 料 shares an outline with a compatibility ideograph in the original Noto
		// font. Exporting either form should preserve the actual code point typed.
		for _, ch := range "内部资料" {
			if !bytes.Contains(cmap.Content, []byte(fmt.Sprintf("<%04X>", ch))) {
				t.Fatalf("watermark font has no mapping for %U", ch)
			}
		}
	}
}

func TestEditAndReopen(t *testing.T) {
	t.Setenv("CROSSNOTE_PDF_FONT_DIR", "fonts")
	original := fixture(t)
	inspectFile(t, original, 2, 1)
	edit := func(in, op string) string {
		t.Helper()
		out := filepath.Join(t.TempDir(), "copy.pdf")
		if err := run(t.Context(), []string{"apply", in, out}, strings.NewReader(op), &bytes.Buffer{}); err != nil {
			t.Fatal(err)
		}
		return out
	}
	marked := edit(original, `{"type":"watermark","pages":"2","text":"内部资料","angle":42,"opacity":0.32,"fontSize":26,"position":"center"}`)
	inspectFile(t, marked, 2, 1, 2)
	verifyChineseTextMap(t, marked)
	noted := edit(marked, `{"type":"text","pages":"all","text":"补充说明","fontSize":18,"position":"top-right"}`)
	clean := edit(noted, `{"type":"removeWatermark","pages":"1-2"}`)
	inspectFile(t, clean, 2)
	f, err := os.Open(clean)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	ctx, err := api.ReadAndValidate(context.Background(), f, model.NewStatelessConfiguration())
	if err != nil {
		t.Fatal(err)
	}
	page, _, _, err := ctx.PageDict(t.Context(), 1, false)
	if err != nil {
		t.Fatal(err)
	}
	annots, err := ctx.DereferenceArray(page["Annots"])
	if err != nil || len(annots) != 1 {
		t.Fatalf("preserve stamp: %v, %v", annots, err)
	}
	annot, err := ctx.DereferenceDict(annots[0])
	if err != nil || annot.Subtype() == nil || *annot.Subtype() != "Stamp" {
		t.Fatal("lost unrelated stamp")
	}
	content, err := ctx.PageContent(page, 1)
	if err != nil || !bytes.Contains(content, []byte(" Tj")) || !bytes.Contains(content, []byte("q Q")) {
		t.Fatalf("original page and added text must survive removal: %q (%v)", content, err)
	}
	rotated := edit(clean, `{"type":"rotate","pages":"1","angle":90}`)
	out := edit(rotated, `{"type":"delete","pages":"2"}`)
	inspectFile(t, out, 1)
	inspectFile(t, original, 2, 1)
}

func TestInvalidOperationsLeaveNoOutput(t *testing.T) {
	in := fixture(t)
	for _, op := range []string{`{"type":"delete","pages":"all"}`, `{"type":"rotate","pages":"3","angle":90}`, `{"type":"rotate","pages":"1","angle":45}`, `{"type":"removeWatermark","pages":"2"}`, `{"type":"watermark","pages":"1","text":"嗨","path":"other.pdf"}`} {
		out := filepath.Join(t.TempDir(), "result.pdf")
		if err := run(t.Context(), []string{"apply", in, out}, strings.NewReader(op), &bytes.Buffer{}); err == nil {
			t.Fatalf("accepted %s", op)
		}
		if _, err := os.Stat(out); !os.IsNotExist(err) {
			t.Fatalf("left partial output %s", out)
		}
	}
	if err := run(t.Context(), []string{"apply", in, in}, strings.NewReader(`{"type":"delete","pages":"1"}`), &bytes.Buffer{}); err == nil {
		t.Fatal("overwrote input")
	}
	inspectFile(t, in, 2, 1)
}

func TestPointPlacementOnRotatedCropBox(t *testing.T) {
	t.Setenv("CROSSNOTE_PDF_FONT_DIR", "fonts")
	in := fixture(t)
	dir := t.TempDir()
	rotated, edited := filepath.Join(dir, "rotated.pdf"), filepath.Join(dir, "text.pdf")
	if err := run(t.Context(), []string{"apply", in, rotated}, strings.NewReader(`{"type":"rotate","pages":"2","angle":90}`), &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), []string{"apply", rotated, edited}, strings.NewReader(`{"type":"text","pages":"2","text":"指定位置","fontSize":14,"x":0.25,"y":0.80}`), &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(edited)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	ctx, err := api.ReadAndValidate(t.Context(), f, model.NewStatelessConfiguration())
	if err != nil {
		t.Fatal(err)
	}
	page, _, _, err := ctx.PageDict(t.Context(), 2, false)
	if err != nil {
		t.Fatal(err)
	}
	content, err := ctx.PageContent(page, 2)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(content, []byte("175.000000 100.000000 Tm")) {
		t.Fatalf("wrong visual coordinates: %q", content)
	}
}
