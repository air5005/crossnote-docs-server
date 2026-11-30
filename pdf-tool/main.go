package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/types"
)

const maxBytes = 64 << 20

type operation struct {
	Type     string   `json:"type"`
	Pages    string   `json:"pages"`
	Text     string   `json:"text"`
	Position string   `json:"position"`
	FontSize float64  `json:"fontSize"`
	Angle    float64  `json:"angle"`
	Opacity  float64  `json:"opacity"`
	X        *float64 `json:"x,omitempty"`
	Y        *float64 `json:"y,omitempty"`
}

type inspection struct {
	PageCount      int   `json:"pageCount"`
	WatermarkPages []int `json:"watermarkPages"`
}

func decodeOperation(r io.Reader) (operation, error) {
	var op operation
	b, err := io.ReadAll(io.LimitReader(r, 16*1024+1))
	if err != nil || len(b) > 16*1024 {
		return op, errors.New("PDF 操作参数过长")
	}
	d := json.NewDecoder(strings.NewReader(string(b)))
	d.DisallowUnknownFields()
	if err := d.Decode(&op); err != nil || d.Decode(&struct{}{}) != io.EOF {
		return op, errors.New("无效的 PDF 操作参数")
	}
	if op.X != nil || op.Y != nil {
		if op.Type != "text" || op.X == nil || op.Y == nil || *op.X < 0 || *op.X > 1 || *op.Y < 0 || *op.Y > 1 {
			return op, errors.New("文字坐标须为 0 至 1 范围内的一对数值")
		}
		if op.Position == "" {
			op.Position = "center"
		}
	}
	switch op.Type {
	case "watermark", "text":
		if strings.TrimSpace(op.Text) == "" || utf8.RuneCountInString(op.Text) > 200 || strings.IndexFunc(op.Text, unicode.IsControl) >= 0 {
			return op, errors.New("请输入 1 到 200 字的单行文字")
		}
		if op.FontSize < 6 || op.FontSize > 144 {
			return op, errors.New("字号范围为 6 至 144")
		}
		switch op.Position {
		case "center", "top-left", "top-right", "bottom-left", "bottom-right":
		default:
			return op, errors.New("无效的文字位置")
		}
		if op.Type == "text" {
			op.Angle = 0
			op.Opacity = 1
		}
		if op.Angle < -180 || op.Angle > 180 || op.Opacity < 0.05 || op.Opacity > 1 {
			return op, errors.New("水印角度或透明度超出范围")
		}
	case "rotate":
		if op.Angle != 90 && op.Angle != 180 && op.Angle != 270 {
			return op, errors.New("请旋转 90、180 或 270 度")
		}
	case "delete", "removeWatermark":
	default:
		return op, errors.New("未知的 PDF 操作")
	}
	return op, nil
}

func selectPages(s string, count int) (types.IntSet, error) {
	selected := types.IntSet{}
	if s == "all" {
		for n := 1; n <= count; n++ {
			selected[n] = true
		}
		return selected, nil
	}
	for _, part := range strings.Split(s, ",") {
		first, last, ranged := strings.Cut(strings.TrimSpace(part), "-")
		if !ranged {
			last = first
		}
		a, e1 := strconv.Atoi(first)
		b, e2 := strconv.Atoi(last)
		if e1 != nil || e2 != nil || a < 1 || b < a || b > count {
			return nil, fmt.Errorf("页码范围无效（共 %d 页）", count)
		}
		for n := a; n <= b; n++ {
			selected[n] = true
		}
	}
	return selected, nil
}

type limitedWriter struct {
	w    io.Writer
	left int64
}

func (w *limitedWriter) Write(b []byte) (int, error) {
	if int64(len(b)) > w.left {
		return 0, errors.New("编辑后的 PDF 超过 64 MiB")
	}
	n, err := w.w.Write(b)
	w.left -= int64(n)
	return n, err
}

func writeCopy(c context.Context, ctx *model.Context, filename string) error {
	f, err := os.OpenFile(filename, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return errors.New("无法创建 PDF 副本（输出路径必须是新文件）")
	}
	writeErr := api.WriteContext(c, ctx, &limitedWriter{f, maxBytes})
	closeErr := f.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		os.Remove(filename)
		return fmt.Errorf("保存 PDF 副本失败：%w", err)
	}
	return nil
}

func run(c context.Context, args []string, stdin io.Reader, stdout io.Writer) error {
	inspect := len(args) == 2 && args[0] == "inspect"
	if !inspect && (len(args) != 3 || args[0] != "apply") {
		return errors.New("用法：crossnote-pdf inspect 输入文件，或 crossnote-pdf apply 输入文件 新输出文件")
	}
	var op operation
	var err error
	if !inspect {
		if op, err = decodeOperation(stdin); err != nil {
			return err
		}
	}
	f, err := os.Open(args[1])
	if err != nil {
		return errors.New("无法读取 PDF 文件")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxBytes {
		return errors.New("只支持 64 MiB 以内的 PDF 文件")
	}
	conf := model.NewStatelessConfiguration()
	if op.Type == "text" || op.Type == "watermark" {
		var cleanup func()
		conf, cleanup, err = fontConfiguration()
		if err != nil {
			return err
		}
		defer cleanup()
	}
	conf.Offline = true
	conf.ValidateLinks = false
	conf.Limits.MaxInputBytes = maxBytes
	conf.Limits.MaxDecodeBytes = maxBytes
	ctx, err := api.ReadAndValidate(c, f, conf)
	if err != nil {
		return fmt.Errorf("无法读取该 PDF：%w", err)
	}
	if ctx.Encrypt != nil {
		return errors.New("加密 PDF 暂不支持编辑")
	}
	if ctx.PageCount < 1 || ctx.PageCount > 10000 {
		return errors.New("支持 1 到 10000 页的 PDF")
	}
	if inspect {
		summary := inspection{PageCount: ctx.PageCount, WatermarkPages: []int{}}
		for n := 1; n <= ctx.PageCount; n++ {
			page, _, _, err := ctx.PageDict(c, n, false)
			if err != nil {
				return err
			}
			found, err := pageWatermarks(ctx, page, false)
			if err != nil {
				return err
			}
			if found {
				summary.WatermarkPages = append(summary.WatermarkPages, n)
			}
		}
		return json.NewEncoder(stdout).Encode(summary)
	}
	selected, err := selectPages(op.Pages, ctx.PageCount)
	if err != nil {
		return err
	}
	switch op.Type {
	case "rotate":
		err = pdfcpu.RotatePages(c, ctx, selected, int(op.Angle))
	case "delete":
		if len(selected) == ctx.PageCount {
			return errors.New("至少需要保留一页")
		}
		var keep []int
		for n := 1; n <= ctx.PageCount; n++ {
			if !selected[n] {
				keep = append(keep, n)
			}
		}
		ctx, err = pdfcpu.ExtractPages(c, ctx, keep, false)
	case "removeWatermark":
		anyFound := false
		for n := range selected {
			page, _, _, err := ctx.PageDict(c, n, false)
			if err != nil {
				return err
			}
			found, err := pageWatermarks(ctx, page, true)
			if err != nil {
				return err
			}
			anyFound = anyFound || found
		}
		if !anyFound {
			return errors.New("所选页没有可识别的水印")
		}
	case "text", "watermark":
		err = addText(c, ctx, op, selected)
	}
	if err != nil {
		return err
	}
	return writeCopy(c, ctx, args[2])
}

func main() {
	c, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	if err := run(c, os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, strings.Join(strings.Fields(err.Error()), " "))
		os.Exit(1)
	}
}
