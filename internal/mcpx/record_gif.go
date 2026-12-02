package mcpx

import (
	"image"
	"image/color"
	"image/gif"
	_ "image/jpeg"
	"os"
	"sort"
)

// encodeRecordGIF 把按时间排好的 JPEG 合成一个只播放一遍的 GIF。
func encodeRecordGIF(frames []recFrame, dest string) error {
	first, err := loadFrame(frames[0].path)
	if err != nil {
		return err
	}
	bounds := image.Rect(0, 0, first.Bounds().Dx(), first.Bounds().Dy())
	pal := buildPalette(first)
	lut := buildLUT(pal)
	out := &gif.GIF{
		LoopCount: -1,
		Config: image.Config{
			Width:      bounds.Dx(),
			Height:     bounds.Dy(),
			ColorModel: pal,
		},
	}
	out.Image = append(out.Image, palettize(first, bounds, pal, lut))
	out.Delay = append(out.Delay, gifDelay(frames[0].delayMs))
	for _, frame := range frames[1:] {
		img, err := loadFrame(frame.path)
		if err != nil {
			return err
		}
		if img.Bounds().Dx() != bounds.Dx() || img.Bounds().Dy() != bounds.Dy() {
			img = scaleFrame(img, bounds)
		}
		out.Image = append(out.Image, palettize(img, bounds, pal, lut))
		out.Delay = append(out.Delay, gifDelay(frame.delayMs))
	}
	file, err := os.Create(dest)
	if err != nil {
		return err
	}
	defer file.Close()
	return gif.EncodeAll(file, out)
}

func gifDelay(ms int) int {
	cs := (ms + 5) / 10
	if cs < 2 {
		cs = 2
	}
	if cs > 5000 {
		cs = 5000
	}
	return cs
}

func loadFrame(path string) (image.Image, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	img, _, err := image.Decode(file)
	return img, err
}

func scaleFrame(src image.Image, bounds image.Rectangle) image.Image {
	dst := image.NewRGBA(bounds)
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	dw, dh := bounds.Dx(), bounds.Dy()
	if sw < 1 || sh < 1 || dw < 1 || dh < 1 {
		return dst
	}
	for y := 0; y < dh; y++ {
		sy := sb.Min.Y + y*sh/dh
		for x := 0; x < dw; x++ {
			sx := sb.Min.X + x*sw/dw
			dst.Set(x, y, src.At(sx, sy))
		}
	}
	return dst
}

func buildPalette(img image.Image) color.Palette {
	counts := map[uint16]int{}
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y += 2 {
		for x := b.Min.X; x < b.Max.X; x += 2 {
			r, g, bl, _ := img.At(x, y).RGBA()
			counts[rgb555(r, g, bl)]++
		}
	}
	type bucket struct {
		key uint16
		n   int
	}
	list := make([]bucket, 0, len(counts))
	for key, n := range counts {
		list = append(list, bucket{key, n})
	}
	bg := uint16(0)
	if len(list) > 0 {
		sort.Slice(list, func(i, j int) bool {
			if list[i].n == list[j].n {
				return list[i].key < list[j].key
			}
			return list[i].n > list[j].n
		})
		bg = list[0].key
	}
	// 纯按出现次数取色会把字色挤掉：背景和抗锯齿占满 256 色，细笔画被映射成近黑。
	sort.Slice(list, func(i, j int) bool {
		si, sj := paletteScore(list[i].n, list[i].key, bg), paletteScore(list[j].n, list[j].key, bg)
		if si == sj {
			return list[i].key < list[j].key
		}
		return si > sj
	})
	if len(list) > 256 {
		list = list[:256]
	}
	pal := make(color.Palette, 0, len(list))
	for _, item := range list {
		pal = append(pal, colorFrom555(item.key))
	}
	if len(pal) == 0 {
		pal = append(pal, color.RGBA{0, 0, 0, 255})
	}
	return pal
}

func paletteScore(n int, key, bg uint16) int {
	dr := int((key>>10)&31) - int((bg>>10)&31)
	dg := int((key>>5)&31) - int((bg>>5)&31)
	db := int(key&31) - int(bg&31)
	return n * (1 + dr*dr + dg*dg + db*db)
}

func buildLUT(pal color.Palette) *[32768]uint8 {
	lut := new([32768]uint8)
	type rgb struct{ r, g, b int }
	cols := make([]rgb, len(pal))
	for i, c := range pal {
		r, g, b, _ := c.RGBA()
		cols[i] = rgb{int(r >> 11), int(g >> 11), int(b >> 11)}
	}
	for i := 0; i < 32768; i++ {
		r := (i >> 10) & 31
		g := (i >> 5) & 31
		b := i & 31
		best, bestD := 0, 1<<30
		for pi, c := range cols {
			dr := r - c.r
			dg := g - c.g
			db := b - c.b
			d := dr*dr + dg*dg + db*db
			if d < bestD {
				bestD = d
				best = pi
			}
		}
		lut[i] = uint8(best)
	}
	return lut
}

func palettize(img image.Image, bounds image.Rectangle, pal color.Palette, lut *[32768]uint8) *image.Paletted {
	dst := image.NewPaletted(bounds, pal)
	b := img.Bounds()
	for y := 0; y < bounds.Dy(); y++ {
		for x := 0; x < bounds.Dx(); x++ {
			r, g, bl, _ := img.At(b.Min.X+x, b.Min.Y+y).RGBA()
			dst.SetColorIndex(x, y, lut[rgb555(r, g, bl)])
		}
	}
	return dst
}

func rgb555(r, g, b uint32) uint16 {
	return uint16((r>>11)<<10 | (g>>11)<<5 | (b >> 11))
}

func colorFrom555(k uint16) color.RGBA {
	return color.RGBA{
		R: uint8((k>>10)&31) * 255 / 31,
		G: uint8((k>>5)&31) * 255 / 31,
		B: uint8(k&31) * 255 / 31,
		A: 255,
	}
}
