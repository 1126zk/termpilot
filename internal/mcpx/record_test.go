package mcpx

import (
	"context"
	"encoding/base64"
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
	origNow := recordNow
	origQuiet := recordQuiet
	clock := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	recordNow = func() time.Time { return clock }
	recordSleep = func(ctx context.Context, d time.Duration) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		clock = clock.Add(d)
		return nil
	}
	recordQuiet = 0
	t.Cleanup(func() {
		recordSleep = origSleep
		recordNow = origNow
		recordQuiet = origQuiet
	})

	svc, _, term, _, _ := newTestService()
	svc.deps.RecordDir = t.TempDir()
	const id = "term-eeee5555"
	const prompt = "user@h:~$ "
	term.terms = []terminal.TermInfo{{ID: id, Status: "connected"}}
	term.tail = prompt

	enters := 0
	term.onInput = func(termID, data string) {
		switch {
		case strings.Contains(data, "\x03"):
			term.emitOutput(termID, "^C\r\n"+prompt)
			term.tail = prompt
		case strings.Contains(data, "\r"):
			enters++
			if enters == 1 {
				// 第一条持续刷日志，推动虚拟输出时间触及 15 秒封顶。
				term.tail = "log line keeps going"
				for i := 0; i < 60; i++ {
					clock = clock.Add(1 * time.Second)
					term.emitOutput(termID, "log line\r\n")
				}
			} else {
				term.emitOutput(termID, "\r\n/home/user\r\n"+prompt)
				term.tail = prompt
			}
		default:
			// 模拟终端回显每个打字机字符
			term.emitOutput(termID, data)
		}
	}

	svc.deps.RecordSnapshot = func(_ context.Context, req RecordSnapshotReq) (RecordSnapshot, error) {
		return RecordSnapshot{
			ID:         req.ID,
			Cols:       100,
			Rows:       30,
			CellWidth:  9,
			CellHeight: 18,
			DPR:        1,
			FontFamily: "monospace",
			FontSize:   14,
			LineHeight: 1.2,
			Initial:    prompt,
		}, nil
	}

	var rendered RecordRenderJob
	svc.deps.RecordRender = func(_ context.Context, job RecordRenderJob, dest string) error {
		rendered = job
		return os.WriteFile(dest, []byte("ftypmp42"), 0o644)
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

	// 模拟 AI 思考期间 30 秒流逝以及后台杂音输出，不应进入视频。
	clock = clock.Add(30 * time.Second)
	term.emitOutput(id, "idle noise should be ignored\r\n")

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
	if !strings.HasSuffix(path, ".mp4") {
		t.Fatalf("应输出 mp4 文件: %s", path)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("输出文件不存在: %v", err)
	}
	if rendered.FPS != 30 {
		t.Fatalf("FPS: got %d, want 30", rendered.FPS)
	}
	if rendered.Snapshot.Initial != prompt {
		t.Fatalf("首屏快照丢失: %q", rendered.Snapshot.Initial)
	}

	var decoded strings.Builder
	var typeTimes []int
	for _, ev := range rendered.Events {
		if ev.Kind == "o" {
			raw, err := base64.StdEncoding.DecodeString(ev.Data)
			if err != nil {
				t.Fatalf("base64 解码失败: %v", err)
			}
			s := string(raw)
			decoded.WriteString(s)
			if s == "p" || s == "w" || s == "d" {
				typeTimes = append(typeTimes, ev.AtMs)
			}
		}
	}
	if strings.Contains(decoded.String(), "idle noise") {
		t.Fatalf("思考期后台输出不应被录进事件流")
	}
	if len(typeTimes) != 3 || !(typeTimes[0] < typeTimes[1] && typeTimes[1] < typeTimes[2]) {
		t.Fatalf("打字机时间戳应严格递增: %v", typeTimes)
	}
	lastAt := rendered.Events[len(rendered.Events)-1].AtMs
	if rendered.TotalMs < lastAt+recordEndHoldMs {
		t.Fatalf("结尾应自动停顿 1.5s: totalMs=%d, lastAt=%d", rendered.TotalMs, lastAt)
	}
}
