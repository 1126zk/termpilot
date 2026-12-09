package mcpx

import (
	"context"
	"encoding/base64"
	"errors"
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
	if typeDelay(3000) != 1*time.Millisecond {
		t.Fatalf("超长命令不应退化为 0ms: %s", typeDelay(3000))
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

func setupFastRecordClock(t *testing.T) *time.Time {
	t.Helper()
	origSleep := recordSleep
	origNow := recordNow
	origQuiet := recordQuiet
	clock := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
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
	return &clock
}

func TestRecordPendingResizeRetryAndClosedTermFinish(t *testing.T) {
	setupFastRecordClock(t)
	svc, _, term, _, _ := newTestService()
	svc.deps.RecordDir = t.TempDir()
	const id = "term-aaaa1111"
	const prompt = "u@h:~$ "
	term.terms = []terminal.TermInfo{{ID: id, Status: "connected"}}
	term.tail = prompt
	term.onInput = func(termID, data string) {
		if strings.Contains(data, "\r") {
			term.emitOutput(termID, "\r\nok\r\n"+prompt)
			term.tail = prompt
			return
		}
		term.emitOutput(termID, data)
	}
	svc.deps.RecordSnapshot = func(_ context.Context, req RecordSnapshotReq) (RecordSnapshot, error) {
		return RecordSnapshot{ID: req.ID, Cols: 80, Rows: 24, CellWidth: 9, CellHeight: 18, DPR: 1, Initial: prompt}, nil
	}

	var jobIDs []string
	var lastJob RecordRenderJob
	svc.deps.RecordRender = func(_ context.Context, job RecordRenderJob, dest string) error {
		jobIDs = append(jobIDs, job.ID)
		lastJob = job
		if len(jobIDs) == 1 {
			return errors.New("render timeout")
		}
		return os.WriteFile(dest, []byte("ftypmp42"), 0o644)
	}

	ctx := context.Background()
	if _, err := svc.invoke(ctx, "term_record_start", map[string]any{"termId": id}); err != nil {
		t.Fatal(err)
	}
	// 思考期（尚未 arm）发生的 resize 应暂存，并在第一步开始时补发。
	term.emitResize(id, 120, 36)

	if _, err := svc.invoke(ctx, "term_record_step", map[string]any{"termId": id, "command": "pwd"}); err != nil {
		t.Fatal(err)
	}

	// 模拟终端标签被关掉后，仍允许 finish 拿回片段，且渲染重试使用独立 job.ID。
	term.terms = nil
	if _, err := svc.invoke(ctx, "term_record_finish", map[string]any{"termId": id}); err == nil {
		t.Fatal("第一次渲染应按 mock 失败")
	}
	out, err := svc.invoke(ctx, "term_record_finish", map[string]any{"termId": id})
	if err != nil {
		t.Fatalf("重试 finish 应成功: %v", err)
	}
	if !strings.Contains(out, "已合成 1 条") {
		t.Fatalf("结果不符: %s", out)
	}
	if len(jobIDs) != 2 || jobIDs[0] == "" || jobIDs[0] == jobIDs[1] {
		t.Fatalf("渲染重试应生成不同请求 ID: %v", jobIDs)
	}
	foundResize := false
	for _, ev := range lastJob.Events {
		if ev.Kind == "r" && ev.Cols == 120 && ev.Rows == 36 {
			foundResize = true
			break
		}
	}
	if !foundResize {
		t.Fatalf("思考期 resize 未补发到事件流: %+v", lastJob.Events)
	}
}

func TestRecordOverlayNoOutputAndCtrlCFailCount(t *testing.T) {
	clock := setupFastRecordClock(t)
	svc, _, term, _, _ := newTestService()
	svc.deps.RecordDir = t.TempDir()
	const id = "term-bbbb2222"
	const prompt = "u@h:~$ "
	term.terms = []terminal.TermInfo{{ID: id, Status: "connected"}}
	term.tail = prompt

	// 第一步故意不输出任何 PTY 字节，且把 tail 改成非提示符以触发前台未结束状态；
	// 第二步 Ctrl+C 也不让提示符回来，验证报错与已合成条数。
	enters := 0
	term.onInput = func(termID, data string) {
		if strings.Contains(data, "\x03") {
			// 不回提示符
			return
		}
		if strings.Contains(data, "\r") {
			enters++
			if enters == 1 {
				term.tail = "stuck without prompt"
			}
		}
	}
	svc.deps.RecordSnapshot = func(_ context.Context, req RecordSnapshotReq) (RecordSnapshot, error) {
		return RecordSnapshot{ID: req.ID, Cols: 80, Rows: 24, CellWidth: 9, CellHeight: 18, DPR: 1, Initial: prompt}, nil
	}
	svc.deps.RecordRender = func(_ context.Context, _ RecordRenderJob, dest string) error {
		return os.WriteFile(dest, []byte("ftypmp42"), 0o644)
	}

	ctx := context.Background()
	if _, err := svc.invoke(ctx, "term_record_start", map[string]any{"termId": id, "overlay": "command"}); err != nil {
		t.Fatal(err)
	}
	first, err := svc.invoke(ctx, "term_record_step", map[string]any{"termId": id, "command": "noop"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(first, "这一段没有录到终端输出") {
		t.Fatalf("带 overlay 时零输出仍应提示没有录到输出: %s", first)
	}
	*clock = clock.Add(time.Second)
	_, err = svc.invoke(ctx, "term_record_step", map[string]any{"termId": id, "command": "pwd"})
	if err == nil || !strings.Contains(err.Error(), "停在第 2 条") {
		t.Fatalf("Ctrl+C 超时应报停在第 2 条: %v", err)
	}
	out, err := svc.invoke(ctx, "term_record_finish", map[string]any{"termId": id})
	if err != nil {
		t.Fatalf("失败后仍可 finish: %v", err)
	}
	if !strings.Contains(out, "已合成 1 条") {
		t.Fatalf("第 2 条未开始执行，应只报已合成 1 条: %s", out)
	}
}

func TestRecordSessionFullCap(t *testing.T) {
	setupFastRecordClock(t)
	svc, _, term, _, _ := newTestService()
	svc.deps.RecordDir = t.TempDir()
	const id = "term-cccc3333"
	const prompt = "u@h:~$ "
	term.terms = []terminal.TermInfo{{ID: id, Status: "connected"}}
	term.tail = prompt
	huge := strings.Repeat("x", 1024*1024)
	term.onInput = func(termID, data string) {
		if strings.Contains(data, "\r") {
			term.tail = "flooding"
			for i := 0; i < 10; i++ {
				term.emitOutput(termID, huge)
			}
			return
		}
		term.emitOutput(termID, data)
	}
	svc.deps.RecordSnapshot = func(_ context.Context, req RecordSnapshotReq) (RecordSnapshot, error) {
		return RecordSnapshot{ID: req.ID, Cols: 80, Rows: 24, CellWidth: 9, CellHeight: 18, DPR: 1, Initial: prompt}, nil
	}
	svc.deps.RecordRender = func(_ context.Context, _ RecordRenderJob, dest string) error {
		return os.WriteFile(dest, []byte("ftypmp42"), 0o644)
	}

	ctx := context.Background()
	if _, err := svc.invoke(ctx, "term_record_start", map[string]any{"termId": id}); err != nil {
		t.Fatal(err)
	}
	first, err := svc.invoke(ctx, "term_record_step", map[string]any{"termId": id, "command": "yes"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(first, "录制内容已达上限") {
		t.Fatalf("超容量应提示已达上限: %s", first)
	}
	if _, err := svc.invoke(ctx, "term_record_step", map[string]any{"termId": id, "command": "pwd"}); err == nil || !strings.Contains(err.Error(), "录制内容已达上限") {
		t.Fatalf("达到容量上限后下一步应立即提示 finish: %v", err)
	}
	out, err := svc.invoke(ctx, "term_record_finish", map[string]any{"termId": id})
	if err != nil || !strings.Contains(out, "录制内容已达上限") {
		t.Fatalf("finish 应交回已录片段并说明原因: out=%q err=%v", out, err)
	}
}
