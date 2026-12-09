package mcpx

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"termpilot/internal/terminal"
)

const (
	recordFPS            = 30
	recordIntro          = 3 * time.Second
	recordWall           = 45 * time.Second
	recordInterrupt      = 2500 * time.Millisecond
	recordOutputCapMs    = 15_000.0
	recordLeadInMs       = 200.0
	recordBetweenStepMs  = 350.0
	recordSettleMs       = 250.0
	recordEndHoldMs      = 1500
	recordTypeGapMaxMs   = 400.0
	recordOutputGapMaxMs = 1000.0
	recordCoalesceMs     = 8
	recordCoalesceBytes  = 16 * 1024
	recordMaxBytes       = 8 * 1024 * 1024
	recordMaxEvents      = 20_000
	recordSnapshotWait   = 10 * time.Second
	recordRenderWait     = 180 * time.Second
)

var (
	recordSleep = defaultRecordSleep
	recordNow   = time.Now
	recordQuiet = 600 * time.Millisecond
	recordPoll  = 40 * time.Millisecond
)

func defaultRecordSleep(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(d)
	select {
	case <-ctx.Done():
		if !timer.Stop() {
			<-timer.C
		}
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// RecordSnapshotReq 向前端请求终端首屏快照和外观。
type RecordSnapshotReq struct {
	ID     string `json:"id"`
	TermID string `json:"termId"`
}

// RecordDeviceCells 实时 WebGL 渲染器的设备像素格子，便于离屏 1:1 复刻清晰度。
type RecordDeviceCells struct {
	CellW    int `json:"cellW"`
	CellH    int `json:"cellH"`
	CharH    int `json:"charH"`
	CharLeft int `json:"charLeft"`
	CharTop  int `json:"charTop"`
}

// RecordSnapshot 前端返回的首屏 ANSI 快照与终端外观。
type RecordSnapshot struct {
	ID             string             `json:"id"`
	Cols           int                `json:"cols"`
	Rows           int                `json:"rows"`
	CellWidth      float64            `json:"cellWidth"`
	CellHeight     float64            `json:"cellHeight"`
	DPR            float64            `json:"dpr"`
	FontFamily     string             `json:"fontFamily"`
	FontSize       float64            `json:"fontSize"`
	LineHeight     float64            `json:"lineHeight"`
	FontWeight     string             `json:"fontWeight,omitempty"`
	FontWeightBold string             `json:"fontWeightBold,omitempty"`
	LetterSpacing  float64            `json:"letterSpacing,omitempty"`
	Theme          map[string]any     `json:"theme,omitempty"`
	Device         *RecordDeviceCells `json:"device,omitempty"`
	Initial        string             `json:"initial"`
	Error          string             `json:"error,omitempty"`
}

// RecordEvent 虚拟时间轴上的单条录制事件。
// Kind: "o" 为原始 PTY 输出（Data 为 base64）；"c" 为右上角字幕；"r" 为尺寸变化。
type RecordEvent struct {
	AtMs int    `json:"atMs"`
	Kind string `json:"kind"`
	Data string `json:"data,omitempty"`
	Cols int    `json:"cols,omitempty"`
	Rows int    `json:"rows,omitempty"`
}

// RecordRenderJob 发给前端离屏渲染为 MP4 的完整任务。
type RecordRenderJob struct {
	ID       string         `json:"id"`
	Snapshot RecordSnapshot `json:"snapshot"`
	Events   []RecordEvent  `json:"events"`
	TotalMs  int            `json:"totalMs"`
	FPS      int            `json:"fps"`
}

// RecordRenderReply 前端离屏渲染结束的回执。
type RecordRenderReply struct {
	ID    string `json:"id"`
	Error string `json:"error,omitempty"`
}

type recEvent struct {
	atMs int
	kind string
	raw  []byte
	text string
	cols int
	rows int
}

type recSession struct {
	mu           sync.Mutex
	id           string
	termID       string
	overlay      string
	prompt       string
	snapshot     RecordSnapshot
	unsub        func()
	events       []recEvent
	rawBytes     int
	virtualMs    float64
	lastWall     time.Time
	stepOutputMs float64
	armed        bool
	phase        string // "type" | "output"
	pace         string // "live" | "fast"
	caption      string
	step         int
	foreground   bool
	stepping     bool
	failed       string
	stepCapped   bool
	full         bool
	lastCols     int
	lastRows     int
	pendingCols  int
	pendingRows  int
}

// typeDelay 按字数给打字机节奏。短命令每个字停得更久，长命令整段压进大约两秒。
func typeDelay(n int) time.Duration {
	if n < 1 {
		n = 1
	}
	total := 700 + 18*n
	if total > 2200 {
		total = 2200
	}
	per := total / n
	if per < 1 {
		per = 1
	}
	return time.Duration(per) * time.Millisecond
}

func (s *Service) recordStart(ctx context.Context, raw map[string]any) (string, error) {
	key, err := need(raw, "termId")
	if err != nil {
		return "", err
	}
	termID, err := s.requireLive(key)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(s.deps.RecordDir) == "" {
		return "", errors.New("录制目录不可用")
	}
	if s.deps.RecordSnapshot == nil || s.deps.RecordRender == nil {
		return "", errors.New("窗口不可用，无法录制")
	}
	overlay := "none"
	if text, err := textArg(raw, "overlay"); err != nil {
		return "", err
	} else if text != nil {
		overlay = *text
	}

	s.recMu.Lock()
	if _, ok := s.recTerm[termID]; ok {
		s.recMu.Unlock()
		return "", errors.New("这扇终端已经在录。先 term_record_finish")
	}
	s.recMu.Unlock()

	id := uuid.NewString()
	snapCtx, cancel := context.WithTimeout(ctx, recordSnapshotWait)
	defer cancel()
	snap, err := s.deps.RecordSnapshot(snapCtx, RecordSnapshotReq{ID: id, TermID: termID})
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(snap.Error) != "" {
		return "", errors.New(snap.Error)
	}
	if snap.Cols < 2 || snap.Rows < 1 {
		return "", errors.New("终端画面未就绪，无法录制")
	}

	sess := &recSession{
		id:       id,
		termID:   termID,
		overlay:  overlay,
		prompt:   s.promptLine(termID),
		snapshot: snap,
		lastCols: snap.Cols,
		lastRows: snap.Rows,
	}

	s.recMu.Lock()
	if _, ok := s.recTerm[termID]; ok {
		s.recMu.Unlock()
		return "", errors.New("这扇终端已经在录。先 term_record_finish")
	}
	sess.unsub = s.deps.Terminal.SubscribeOutput(termID, sess.onOutput, sess.onResize)
	s.recs[id] = sess
	s.recTerm[termID] = id
	s.recMu.Unlock()

	return "开始录制。用 term_record_step 逐条执行，用 term_record_finish 合成。", nil
}

func (s *Service) recordStep(ctx context.Context, raw map[string]any) (string, error) {
	key, err := need(raw, "termId")
	if err != nil {
		return "", err
	}
	termID, err := s.requireLive(key)
	if err != nil {
		return "", err
	}
	command, err := need(raw, "command")
	if err != nil {
		return "", err
	}
	meaning := ""
	if text, err := textArg(raw, "meaning"); err != nil {
		return "", err
	} else if text != nil {
		meaning = *text
	}
	sess := s.sessionByTerm(termID)
	if sess == nil {
		return "", errors.New("这扇终端没有在录。先 term_record_start")
	}
	sess.mu.Lock()
	if sess.failed != "" {
		msg := sess.failed
		sess.mu.Unlock()
		return "", fmt.Errorf("%s。调用 term_record_finish 拿走已经录成的片段", msg)
	}
	if sess.stepping {
		sess.mu.Unlock()
		return "", errors.New("上一条还在录")
	}
	sess.stepping = true
	foreground := sess.foreground
	rawBytesBefore := sess.rawBytes
	sess.mu.Unlock()
	defer func() {
		sess.disarm()
		sess.mu.Lock()
		sess.stepping = false
		sess.mu.Unlock()
	}()

	if err := s.guard(ctx, command); err != nil {
		return "", err
	}
	script := typeScript(command)
	if script == "" {
		return "", errors.New("命令是空的")
	}

	sess.mu.Lock()
	sess.stepCapped = false
	sess.stepOutputMs = 0
	nextStep := sess.step + 1
	savedPrompt := sess.prompt
	sess.mu.Unlock()

	if foreground {
		sess.arm(recordBetweenStepMs, "type", "live")
		s.deps.Terminal.Input(termID, "\x03")
		// 前台命令还在跑时，当前末行是它的输出而非提示符；必须拿之前记下的 shell 提示符比对。
		back, err := s.waitShell(ctx, termID, savedPrompt, false, false, sess)
		if err != nil {
			return "", err
		}
		if !back {
			msg := fmt.Sprintf("停在第 %d 条：Ctrl+C 后提示符没有回来", nextStep)
			s.fail(sess, msg)
			return "", fmt.Errorf("%s。调用 term_record_finish 拿走已经录成的片段", msg)
		}
		sess.mu.Lock()
		sess.foreground = false
		sess.mu.Unlock()
	}

	sess.mu.Lock()
	sess.step++
	step := sess.step
	sess.mu.Unlock()

	caption := recordCaption(sess.overlay, command, meaning)
	if foreground {
		sess.advance(200)
		sess.setCaption(caption)
		sess.setPhase("type", "live")
	} else {
		gap := recordBetweenStepMs
		if step == 1 {
			gap = 0
		}
		sess.advance(gap)
		sess.setCaption(caption)
		if step == 1 {
			sess.advance(recordLeadInMs)
		}
		sess.arm(0, "type", "live")
	}

	before := s.promptLine(termID)
	if before != "" {
		sess.mu.Lock()
		sess.prompt = before
		sess.mu.Unlock()
	}
	if err := s.typeText(ctx, termID, script, func() {
		sess.setPhase("output", "live")
	}); err != nil {
		return "", err
	}
	finished, err := s.waitShell(ctx, termID, before, true, true, sess)
	if err != nil {
		return "", err
	}
	sess.disarm()
	sess.advance(recordSettleMs)

	sess.mu.Lock()
	sess.foreground = !finished
	gotBytes := sess.rawBytes - rawBytesBefore
	full := sess.full
	sess.mu.Unlock()
	if full {
		s.fail(sess, "录制内容已达上限")
	}

	head := "已录一段。命令已结束。"
	if !finished {
		head = "已录一段。命令还在跑，下一条开始前会先按 Ctrl+C。"
	}
	if full {
		head += "\n录制内容已达上限，请调用 term_record_finish 合成已录片段。"
	} else if gotBytes <= 0 {
		head += "\n这一段没有录到终端输出。"
	}
	tail, err := s.deps.Terminal.ReadTail(termID, 8000)
	if err != nil {
		return head, nil
	}
	body := clip(agentText(tail), 8000)
	if strings.TrimSpace(body) == "" {
		return head, nil
	}
	return head + "\n" + body, nil
}

func (s *Service) recordFinish(ctx context.Context, raw map[string]any) (string, error) {
	key, err := need(raw, "termId")
	if err != nil {
		return "", err
	}
	// 终端标签中途被关掉时，若会话还在，仍允许 finish 把已录片段导出来并顺手回收会话。
	sess := s.sessionByTerm(key)
	termID := key
	if sess == nil {
		termID, err = s.requireTerm(key)
		if err != nil {
			return "", err
		}
		sess = s.sessionByTerm(termID)
		if sess == nil {
			return "", errors.New("这扇终端没有在录。先 term_record_start")
		}
	}
	if s.deps.RecordRender == nil {
		return "", errors.New("窗口不可用，无法合成视频")
	}
	sess.mu.Lock()
	if sess.stepping {
		sess.mu.Unlock()
		return "", errors.New("上一条还在录")
	}
	sess.stepping = true
	sess.armed = false
	events := sess.exportEventsLocked()
	totalMs := sess.totalMsLocked()
	failed := sess.failed
	steps := sess.step
	snap := sess.snapshot
	sess.mu.Unlock()

	if len(events) == 0 {
		s.dropSession(sess)
		return "", errors.New("没有录到画面")
	}
	if err := os.MkdirAll(s.deps.RecordDir, 0o755); err != nil {
		sess.mu.Lock()
		sess.stepping = false
		sess.mu.Unlock()
		return "", err
	}
	name := fmt.Sprintf("%s-%s.mp4", termID, time.Now().Format("20060102-150405"))
	dest := filepath.Join(s.deps.RecordDir, name)
	// 每次渲染用独立的请求 ID，防止超时重试时旧任务的 chunk/reply 串写到新任务。
	job := RecordRenderJob{
		ID:       uuid.NewString(),
		Snapshot: snap,
		Events:   events,
		TotalMs:  totalMs,
		FPS:      recordFPS,
	}
	renderCtx, cancel := context.WithTimeout(ctx, recordRenderWait)
	defer cancel()
	if err := s.deps.RecordRender(renderCtx, job, dest); err != nil {
		sess.mu.Lock()
		sess.stepping = false
		sess.mu.Unlock()
		return "", err
	}
	s.dropSession(sess)
	var b strings.Builder
	if failed != "" {
		b.WriteString(failed)
		b.WriteString("\n")
	}
	fmt.Fprintf(&b, "已合成 %d 条。\n%s", steps, dest)
	return b.String(), nil
}

func (sess *recSession) onOutput(data []byte) {
	if len(data) == 0 {
		return
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if !sess.armed || sess.stepCapped || sess.full {
		return
	}
	if sess.rawBytes+len(data) > recordMaxBytes || len(sess.events) >= recordMaxEvents {
		sess.full = true
		return
	}
	now := recordNow()
	rawMs := now.Sub(sess.lastWall).Seconds() * 1000
	if rawMs < 0 {
		rawMs = 0
	}
	maxGap := recordOutputGapMaxMs
	if sess.phase == "type" {
		maxGap = recordTypeGapMaxMs
	}
	if rawMs > maxGap {
		rawMs = maxGap
	}
	sess.lastWall = now

	dt := rawMs
	if sess.phase == "output" && sess.pace == "fast" {
		dt = rawMs / 3.0
	}
	sess.virtualMs += dt
	if sess.phase == "output" {
		sess.stepOutputMs += dt
		if sess.stepOutputMs >= recordOutputCapMs {
			sess.stepCapped = true
		}
	}
	atMs := int(math.Round(sess.virtualMs))
	sess.rawBytes += len(data)

	// 输出阶段对 8ms 内的碎片包合并，既降事件量又不影响 30fps 画面；打字阶段绝不合并以保证逐字丝滑。
	if sess.phase == "output" && len(sess.events) > 0 {
		last := &sess.events[len(sess.events)-1]
		if last.kind == "o" && atMs-last.atMs <= recordCoalesceMs && len(last.raw)+len(data) <= recordCoalesceBytes {
			last.raw = append(last.raw, data...)
			return
		}
	}
	cp := append([]byte(nil), data...)
	sess.events = append(sess.events, recEvent{atMs: atMs, kind: "o", raw: cp})
}

func (sess *recSession) onResize(cols, rows int) {
	if cols < 2 || rows < 1 {
		return
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.full {
		return
	}
	if !sess.armed || sess.stepCapped {
		// 思考期或单步封顶后发生的尺寸变化先记下，下一条开始录制时补发，避免离屏终端与真实 PTY 行列失配。
		sess.pendingCols = cols
		sess.pendingRows = rows
		return
	}
	if len(sess.events) >= recordMaxEvents {
		return
	}
	if cols == sess.lastCols && rows == sess.lastRows {
		return
	}
	sess.lastCols = cols
	sess.lastRows = rows
	sess.pendingCols = 0
	sess.pendingRows = 0
	atMs := int(math.Round(sess.virtualMs))
	sess.events = append(sess.events, recEvent{atMs: atMs, kind: "r", cols: cols, rows: rows})
}

func (sess *recSession) arm(advanceMs float64, phase, pace string) {
	sess.mu.Lock()
	sess.virtualMs += advanceMs
	sess.phase = phase
	sess.pace = pace
	sess.lastWall = recordNow()
	if !sess.full && sess.pendingCols >= 2 && sess.pendingRows >= 1 &&
		(sess.pendingCols != sess.lastCols || sess.pendingRows != sess.lastRows) &&
		len(sess.events) < recordMaxEvents {
		atMs := int(math.Round(sess.virtualMs))
		sess.events = append(sess.events, recEvent{
			atMs: atMs, kind: "r", cols: sess.pendingCols, rows: sess.pendingRows,
		})
		sess.lastCols = sess.pendingCols
		sess.lastRows = sess.pendingRows
		sess.pendingCols = 0
		sess.pendingRows = 0
	}
	sess.armed = true
	sess.mu.Unlock()
}

func (sess *recSession) disarm() {
	sess.mu.Lock()
	sess.armed = false
	sess.mu.Unlock()
}

func (sess *recSession) advance(ms float64) {
	if ms <= 0 {
		return
	}
	sess.mu.Lock()
	sess.virtualMs += ms
	sess.lastWall = recordNow()
	sess.mu.Unlock()
}

func (sess *recSession) setPhase(phase, pace string) {
	sess.mu.Lock()
	sess.phase = phase
	sess.pace = pace
	sess.mu.Unlock()
}

func (sess *recSession) setCaption(caption string) {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if caption == sess.caption {
		return
	}
	sess.caption = caption
	atMs := int(math.Round(sess.virtualMs))
	sess.events = append(sess.events, recEvent{atMs: atMs, kind: "c", text: caption})
}

func (sess *recSession) exportEventsLocked() []RecordEvent {
	out := make([]RecordEvent, 0, len(sess.events))
	for _, ev := range sess.events {
		switch ev.kind {
		case "o":
			out = append(out, RecordEvent{
				AtMs: ev.atMs,
				Kind: "o",
				Data: base64.StdEncoding.EncodeToString(ev.raw),
			})
		case "c":
			out = append(out, RecordEvent{
				AtMs: ev.atMs,
				Kind: "c",
				Data: ev.text,
			})
		case "r":
			out = append(out, RecordEvent{
				AtMs: ev.atMs,
				Kind: "r",
				Cols: ev.cols,
				Rows: ev.rows,
			})
		}
	}
	return out
}

func (sess *recSession) totalMsLocked() int {
	endMs := int(math.Round(sess.virtualMs))
	if n := len(sess.events); n > 0 && sess.events[n-1].atMs > endMs {
		endMs = sess.events[n-1].atMs
	}
	return endMs + recordEndHoldMs
}

func (s *Service) typeText(ctx context.Context, termID, script string, beforeEnter func()) error {
	body := strings.TrimRight(script, "\n")
	n := utf8.RuneCountInString(body)
	delay := typeDelay(n)
	runes := []rune(script)
	for i, r := range runes {
		isLastEnter := i == len(runes)-1 && r == '\n'
		if isLastEnter && beforeEnter != nil {
			beforeEnter()
		}
		chunk := string(r)
		if r == '\n' {
			chunk = "\r"
		}
		s.deps.Terminal.Input(termID, chunk)
		if isLastEnter {
			// 回车发出后立刻交由 waitShell 等待输出结束。
			break
		}
		if err := recordSleep(ctx, delay); err != nil {
			return err
		}
	}
	return nil
}

// typeScript 保留命令中间的换行，并保证最后有一次回车。
func typeScript(command string) string {
	s := strings.ReplaceAll(command, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	s = strings.TrimRight(s, "\n")
	if strings.TrimSpace(s) == "" {
		return ""
	}
	return s + "\n"
}

func (s *Service) promptLine(termID string) string {
	tail, err := s.deps.Terminal.ReadTail(termID, 4000)
	if err != nil {
		return ""
	}
	return terminal.LastScreenLine(tail)
}

// waitShell 等到提示符回来。honorCap 为真时，画面封顶且还不是提示符就停。
// intro 为真时，开头几秒原速，之后虚拟时间轴 3x 加速。
func (s *Service) waitShell(ctx context.Context, termID, before string, honorCap, intro bool, sess *recSession) (bool, error) {
	now := recordNow()
	deadline := now.Add(recordInterrupt)
	introAt := now.Add(recordIntro)
	if honorCap {
		deadline = now.Add(recordWall)
	}
	seen := ""
	quietAt := now
	paced := false
	if intro {
		sess.setPhase("output", "live")
	}
	for {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		cur := recordNow()
		if cur.After(deadline) {
			return false, nil
		}
		out, err := s.deps.Terminal.ReadTail(termID, 4000)
		if err != nil {
			return false, err
		}
		if out != seen {
			seen = out
			quietAt = cur
		} else if cur.Sub(quietAt) >= recordQuiet && terminal.IsPromptAgain(terminal.LastScreenLine(out), before) {
			return true, nil
		}
		prompt := terminal.IsPromptAgain(terminal.LastScreenLine(out), before)
		if honorCap && s.capped(sess) && !prompt {
			return false, nil
		}
		if intro && !paced && cur.After(introAt) {
			paced = true
			sess.setPhase("output", "fast")
		}
		if err := recordSleep(ctx, recordPoll); err != nil {
			return false, err
		}
	}
}

func (s *Service) capped(sess *recSession) bool {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	return sess.stepCapped || sess.full
}

func (s *Service) fail(sess *recSession, msg string) {
	sess.mu.Lock()
	if sess.failed == "" {
		sess.failed = msg
	}
	sess.mu.Unlock()
}

func recordCaption(overlay, command, meaning string) string {
	switch overlay {
	case "command":
		return oneLine(command, 120)
	case "meaning":
		if strings.TrimSpace(meaning) != "" {
			return oneLine(meaning, 120)
		}
		return oneLine(command, 120)
	default:
		return ""
	}
}

func oneLine(s string, max int) string {
	s = strings.Join(strings.Fields(s), " ")
	r := []rune(s)
	if max < 2 || len(r) <= max {
		return s
	}
	return string(r[:max-1]) + "…"
}

func (s *Service) sessionByTerm(termID string) *recSession {
	s.recMu.Lock()
	defer s.recMu.Unlock()
	id := s.recTerm[termID]
	return s.recs[id]
}

func (s *Service) dropSession(sess *recSession) {
	s.recMu.Lock()
	delete(s.recs, sess.id)
	delete(s.recTerm, sess.termID)
	s.recMu.Unlock()
	if sess.unsub != nil {
		sess.unsub()
	}
}

func (s *Service) clearRecordSessions() {
	s.recMu.Lock()
	all := make([]*recSession, 0, len(s.recs))
	for _, sess := range s.recs {
		all = append(all, sess)
	}
	s.recs = map[string]*recSession{}
	s.recTerm = map[string]string{}
	s.recMu.Unlock()
	for _, sess := range all {
		if sess.unsub != nil {
			sess.unsub()
		}
	}
}
