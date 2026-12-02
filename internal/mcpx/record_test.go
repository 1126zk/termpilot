package mcpx

import (
	"bytes"
	"context"
	"image"
	"image/gif"
	"image/jpeg"
	"os"
	"strings"
	"testing"
	"time"

	"termpilot/internal/terminal"
)

func TestTypeDelay(t *testing.T) {
	if typeDelay(2) != 368*time.Millisecond {
		t.Fatalf("短命令: %s", typeDelay(2))
	}
	if typeDelay(100) != 22*time.Millisecond {
		t.Fatalf("长命令: %s", typeDelay(100))
	}
	if typeDelay(400) != 5*time.Millisecond {
		t.Fatalf("更长: %s", typeDelay(400))
	}
}

func TestTypeScript(t *testing.T) {
	if got := typeScript("  "); got != "" {
		t.Fatalf("空白: %q", got)
	}
	if got := typeScript("ls"); got != "ls\n" {
		t.Fatalf("补回车: %q", got)
	}
	if got := typeScript("cat <<EOF\nhello\nEOF\n"); got != "cat <<EOF\nhello\nEOF\n" {
		t.Fatalf("保留中间换行: %q", got)
	}
}

func TestRecordStepsAndFinish(t *testing.T) {
	origSleep := recordSleep
	origQuiet := recordQuiet
	recordSleep = func(ctx context.Context, _ time.Duration) error { return ctx.Err() }
	recordQuiet = 0
	t.Cleanup(func() {
		recordSleep = origSleep
		recordQuiet = origQuiet
	})

	svc, _, term, _, _ := newTestService()
	svc.deps.RecordDir = t.TempDir()
	const id = "term-eeee5555"
	const prompt = "user@h:~$ "
	term.terms = []terminal.TermInfo{{ID: id, Status: "connected"}}
	term.tail = prompt
	enters := 0
	term.onInput = func(_, data string) {
		switch {
		case strings.Contains(data, "\x03"):
			term.tail = prompt
		case strings.Contains(data, "\r"):
			enters++
			if enters == 1 {
				term.tail = "log line keeps going"
			} else {
				term.tail = prompt
			}
		}
	}
	frame := tinyJPEG(t)
	calls := 0
	svc.deps.StartRecord = func(_ context.Context, job RecordJob) error {
		calls++
		if err := svc.PushRecordFrame(job.ID, frame, 80); err != nil {
			t.Fatal(err)
		}
		if calls == 1 {
			svc.CapRecord(job.ID)
		}
		return nil
	}

	ctx := context.Background()
	if _, err := svc.invoke(ctx, "term_record_start", map[string]any{
		"termId": id, "overlay": "command",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.invoke(ctx, "term_record_start", map[string]any{"termId": id}); err == nil {
		t.Fatal("重复开始应失败")
	}
	first, err := svc.invoke(ctx, "term_record_step", map[string]any{"termId": id, "command": "ls"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(first, "命令还在跑") {
		t.Fatalf("第一条应停在还在跑: %s", first)
	}
	second, err := svc.invoke(ctx, "term_record_step", map[string]any{
		"termId": id, "command": "pwd", "meaning": "看目录",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(second, "命令已结束") {
		t.Fatalf("第二条应结束: %s", second)
	}
	got := strings.Join(term.inputs[id], "")
	if got != "ls\r\x03pwd\r" {
		t.Fatalf("打字顺序: %q", got)
	}
	out, err := svc.invoke(ctx, "term_record_finish", map[string]any{"termId": id})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "已合成 2 条") {
		t.Fatalf("合成结果: %s", out)
	}
	path := out[strings.LastIndex(out, "\n")+1:]
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	anim, err := gif.DecodeAll(file)
	if err != nil {
		t.Fatal(err)
	}
	if len(anim.Image) != 2 {
		t.Fatalf("帧数: %d", len(anim.Image))
	}
}

func tinyJPEG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 80}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}
