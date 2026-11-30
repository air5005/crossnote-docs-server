package main

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"unicode/utf8"

	"github.com/pdfcpu/pdfcpu/pkg/font"
	pdffont "github.com/pdfcpu/pdfcpu/pkg/pdfcpu/font"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/types"
)

const fontName = "CrossnoteSans"
const roleKey = "CrossnoteOverlay"
const watermarkRole = types.Name("WatermarkV1")

// pdfcpu needs a metrics store to embed a subset of the bundled TrueType font.
// Each invocation uses its own directory and never consults the user's font configuration.
func fontConfiguration() (*model.Configuration, func(), error) {
	fontDir := os.Getenv("CROSSNOTE_PDF_FONT_DIR")
	if fontDir == "" {
		exe, err := os.Executable()
		if err != nil {
			return nil, nil, err
		}
		fontDir = filepath.Join(filepath.Dir(filepath.Dir(exe)), "fonts")
	}
	tmp, err := os.MkdirTemp("", "crossnote-pdf-font-*")
	if err != nil {
		return nil, nil, err
	}
	cleanup := func() { os.RemoveAll(tmp) }
	conf, err := model.LoadConfiguration(tmp)
	if err == nil {
		store, _ := conf.UserFontStore()
		_, err = font.InstallTrueTypeFont(store, filepath.Join(fontDir, fontName+".ttf"))
	}
	if err != nil {
		cleanup()
		return nil, nil, fmt.Errorf("无法加载内置中文字体：%w", err)
	}
	return conf, cleanup, nil
}

// A page may point to a stream, an array, or an indirect array of streams.
// Retain the stream references and replace arrays on the page being edited only.
func contentStreams(ctx *model.Context, page types.Dict) (types.Array, error) {
	raw := page["Contents"]
	value, err := ctx.Dereference(raw)
	if err != nil {
		return nil, err
	}
	switch s := value.(type) {
	case nil:
		return nil, nil
	case types.Array:
		return slices.Clone(s), nil
	case types.StreamDict:
		return types.Array{raw}, nil
	default:
		return nil, errors.New("PDF 页面内容流无效")
	}
}

func pageWatermarks(ctx *model.Context, page types.Dict, remove bool) (bool, error) {
	streams, err := contentStreams(ctx, page)
	if err != nil {
		return false, err
	}
	var keep types.Array
	found := false
	for _, entry := range streams {
		stream, _, err := ctx.DereferenceStreamDict(entry)
		if err != nil {
			return false, err
		}
		if stream != nil && stream.Dict.NameEntry(roleKey) != nil && *stream.Dict.NameEntry(roleKey) == string(watermarkRole) {
			found = true
		} else {
			keep = append(keep, entry)
		}
	}
	if remove && found {
		page["Contents"] = keep
	}
	annotations, err := ctx.DereferenceArray(page["Annots"])
	if err != nil {
		return false, err
	}
	keep = nil
	for _, entry := range annotations {
		annot, err := ctx.DereferenceDict(entry)
		if err != nil {
			return false, err
		}
		if annot != nil && annot.Subtype() != nil && *annot.Subtype() == "Watermark" {
			found = true
		} else {
			keep = append(keep, entry)
		}
	}
	if remove && len(keep) != len(annotations) {
		if len(keep) == 0 {
			delete(page, "Annots")
		} else {
			page["Annots"] = keep
		}
	}
	return found, nil
}

func newStream(ctx *model.Context, b []byte, role types.Name) (*types.IndirectRef, error) {
	stream, err := ctx.NewStreamDictForBuf(b)
	if err != nil {
		return nil, err
	}
	if role != "" {
		stream.Dict[roleKey] = role
	}
	if err = stream.Encode(); err != nil {
		return nil, err
	}
	return ctx.IndRefForNewObject(*stream)
}

func addResource(ctx *model.Context, resources types.Dict, kind, key string, ref *types.IndirectRef) (string, error) {
	d, err := ctx.DereferenceDict(resources[kind])
	if err != nil {
		return "", err
	}
	d = maps.Clone(d)
	if d == nil {
		d = types.NewDict()
	}
	name := d.NewIDForPrefix(key, 0)
	d[name] = *ref
	resources[kind] = d
	return name, nil
}

// Coordinates are measured on the rotated crop box that is visible to the user.
// Return that viewport's dimensions and its transformation into PDF user space.
func viewport(attrs *model.InheritedPageAttrs) (w, h float64, m [6]float64, err error) {
	box := attrs.CropBox
	if box == nil {
		box = attrs.MediaBox
	}
	if box == nil || box.Width() <= 0 || box.Height() <= 0 {
		return 0, 0, m, errors.New("PDF 页面尺寸无效")
	}
	w, h = box.Width(), box.Height()
	switch ((attrs.Rotate % 360) + 360) % 360 {
	case 0:
		m = [6]float64{1, 0, 0, 1, box.LL.X, box.LL.Y}
	case 90:
		m = [6]float64{0, 1, -1, 0, box.UR.X, box.LL.Y}
		w, h = h, w
	case 180:
		m = [6]float64{-1, 0, 0, -1, box.UR.X, box.UR.Y}
	case 270:
		m = [6]float64{0, -1, 1, 0, box.LL.X, box.UR.Y}
		w, h = h, w
	default:
		return 0, 0, m, errors.New("不支持该页面旋转角度")
	}
	return w, h, m, nil
}

func anchor(position string, w, h, width, height float64) (float64, float64) {
	pad := math.Min(16, math.Min(w, h)*0.05)
	x, y := w/2, h/2
	switch position {
	case "top-left":
		x, y = pad+width/2, h-pad-height/2
	case "top-right":
		x, y = w-pad-width/2, h-pad-height/2
	case "bottom-left":
		x, y = pad+width/2, pad+height/2
	case "bottom-right":
		x, y = w-pad-width/2, pad+height/2
	}
	return x, y
}

func addText(c context.Context, ctx *model.Context, op operation, pages types.IntSet) error {
	repo := ctx.FontRepository()
	gids, ok, err := repo.GlyphIDs(c, op.Text, fontName)
	if err != nil {
		return err
	}
	if !ok || len(gids) != utf8.RuneCountInString(op.Text) {
		return errors.New("内置字体缺少输入文字中的字符")
	}
	width, err := repo.TextWidth(c, op.Text, fontName, op.FontSize)
	if err != nil {
		return err
	}
	// PrepBytes registers all used glyph IDs before EnsureFontDict subsets and embeds them.
	encoded, err := model.PrepBytes(c, ctx.XRefTable, op.Text, fontName, true, false, false)
	if err != nil {
		return err
	}
	fontRef, err := pdffont.EnsureFontDict(c, ctx.XRefTable, fontName, "", "", false, nil)
	if err != nil {
		return err
	}
	stateRef, err := ctx.IndRefForNewObject(types.Dict{"Type": types.Name("ExtGState"), "ca": types.Float(op.Opacity), "CA": types.Float(op.Opacity)})
	if err != nil {
		return err
	}
	save, err := newStream(ctx, []byte("q\n"), "")
	if err != nil {
		return err
	}
	restore, err := newStream(ctx, []byte("\nQ\n"), "")
	if err != nil {
		return err
	}
	sine, cosine := math.Sincos(op.Angle * math.Pi / 180)
	for n := range pages {
		page, _, attrs, err := ctx.PageDict(c, n, false)
		if err != nil {
			return err
		}
		w, h, m, err := viewport(attrs)
		if err != nil {
			return err
		}
		// Clone only the dictionaries we modify. Other pages can inherit the same resources.
		resources := maps.Clone(attrs.Resources)
		if resources == nil {
			resources = types.NewDict()
		}
		fKey, err := addResource(ctx, resources, "Font", "CrossnoteF", fontRef)
		if err != nil {
			return err
		}
		gKey, err := addResource(ctx, resources, "ExtGState", "CrossnoteGS", stateRef)
		if err != nil {
			return err
		}
		page["Resources"] = resources
		height := op.FontSize
		bw := math.Abs(cosine)*width + math.Abs(sine)*height
		bh := math.Abs(sine)*width + math.Abs(cosine)*height
		if bw > w || bh > h {
			return fmt.Errorf("第 %d 页容不下这段文字，请减小字号或缩短内容", n)
		}
		x, y := anchor(op.Position, w, h, bw, bh)
		if op.X != nil {
			x = *op.X * w
			y = (1 - *op.Y) * h
		}
		x = max(bw/2, min(w-bw/2, x))
		y = max(bh/2, min(h-bh/2, y))
		shade := 0.1
		role := types.Name("")
		if op.Type == "watermark" {
			shade = 0.35
			role = watermarkRole
		}
		draw := fmt.Sprintf("q %.6f %.6f %.6f %.6f %.6f %.6f cm /%s gs %.3f g BT /%s %.3f Tf %.6f %.6f %.6f %.6f %.6f %.6f Tm %.4f %.4f Td (%s) Tj ET Q\n", m[0], m[1], m[2], m[3], m[4], m[5], gKey, shade, fKey, op.FontSize, cosine, sine, -sine, cosine, x, y, -width/2, -height*0.33, encoded)
		ref, err := newStream(ctx, []byte(draw), role)
		if err != nil {
			return err
		}
		streams, err := contentStreams(ctx, page)
		if err != nil {
			return err
		}
		// Isolate our drawing from the original page's graphics state. Each removable
		// watermark occupies its own stream and never shares one with original text.
		content := make(types.Array, 0, len(streams)+3)
		if len(streams) > 0 {
			content = append(content, *save)
			content = append(content, streams...)
			content = append(content, *restore)
		}
		page["Contents"] = append(content, *ref)
	}
	return nil
}
