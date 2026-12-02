package mcpx

import (
	"context"
	"errors"
	"fmt"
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
	recordIntro     = 3 * time.Second
	recordWall      = 45 * time.Second
	recordInterrupt = 2500 * time.Millisecond
	recordMaxFrames = 900
)

var (
	recordSleep = defaultRecordSleep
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

// RecordJob 发给前端的录制指令。
type RecordJob struct {
	ID      string `json:"id"`
	TermID  string `json:"termId"`
	Caption string `json:"caption"`
	Pace    string `json:"pace"`  // live | fast
	Phase   string `json:"phase"` // type | output
}

// RecordStop 让前端停掉抓帧。
type RecordStop struct {
	ID string `json:"id"`
}

type recFrame struct {
	path    string
	delayMs int
}

type recSession struct {
	mu         sync.Mutex
	id         string
	termID     string
	overlay    string
	dir        string
	caption    string
	frames     []recFrame
	step       int
	foreground bool
	stepping   bool
	failed     string
	capped     bool
	fault      string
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
	if total < 480 {
		total = 480
	}
	return time.Duration(total/n) * time.Millisecond
}

func (s *Service) recordStart(raw map[string]any) (string, error) {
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
	overlay := "none"
	if text, err := textArg(raw, "overlay"); err != nil {
		return "", err
	} else if text != nil {
		overlay = *text
	}
	s.recMu.Lock()
	defer s.recMu.Unlock()
	if _, ok := s.recTerm[termID]; ok {
		return "", errors.New("这扇终端已经在录。先 term_record_finish")
	}
	id := uuid.NewString()
	dir := filepath.Join(s.deps.RecordDir, id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	sess := &recSession{id: id, termID: termID, overlay: overlay, dir: dir}
	s.recs[id] = sess
	s.recTerm[termID] = id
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
	sess.capped = false
	foreground := sess.foreground
	framesBefore := len(sess.frames)
	sess.mu.Unlock()
	defer func() {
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
	sess.step++
	step := sess.step
	sess.mu.Unlock()

	started := false
	defer func() {
		if started {
			_ = s.stopSampler(ctx, sess.id)
		}
	}()

	if foreground {
		if err := s.arm(ctx, sess, sess.captionNow(), "live", "type"); err != nil {
			return "", err
		}
		started = true
		s.deps.Terminal.Input(termID, "\x03")
		back, err := s.waitShell(ctx, termID, s.promptLine(termID), false, false, sess)
		if err != nil {
			return "", err
		}
		if !back {
			msg := fmt.Sprintf("停在第 %d 条：Ctrl+C 后提示符没有回来", step)
			s.fail(sess, msg)
			return "", fmt.Errorf("%s。调用 term_record_finish 拿走已经录成的片段", msg)
		}
		sess.mu.Lock()
		sess.foreground = false
		sess.mu.Unlock()
	}

	caption := recordCaption(sess.overlay, command, meaning)
	sess.mu.Lock()
	sess.caption = caption
	sess.mu.Unlock()
	if started {
		s.pace(sess, "live", "type")
	} else if err := s.arm(ctx, sess, caption, "live", "type"); err != nil {
		return "", err
	} else {
		started = true
	}

	before := s.promptLine(termID)
	if err := s.typeText(ctx, termID, script); err != nil {
		return "", err
	}
	finished, err := s.waitShell(ctx, termID, before, true, true, sess)
	if err != nil {
		return "", err
	}
	sess.mu.Lock()
	sess.foreground = !finished
	got := len(sess.frames) - framesBefore
	fault := sess.fault
	sess.mu.Unlock()

	head := "已录一段。命令已结束。"
	if !finished {
		head = "已录一段。命令还在跑，下一条开始前会先按 Ctrl+C。"
	}
	if got <= 0 {
		head += "\n这一段没有录到画面。"
		if fault != "" {
			head += fault
		}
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

func (s *Service) recordFinish(raw map[string]any) (string, error) {
	key, err := need(raw, "termId")
	if err != nil {
		return "", err
	}
	termID, err := s.requireTerm(key)
	if err != nil {
		return "", err
	}
	sess := s.sessionByTerm(termID)
	if sess == nil {
		return "", errors.New("这扇终端没有在录。先 term_record_start")
	}
	sess.mu.Lock()
	if sess.stepping {
		sess.mu.Unlock()
		return "", errors.New("上一条还在录")
	}
	sess.stepping = true
	frames := append([]recFrame(nil), sess.frames...)
	failed := sess.failed
	steps := sess.step
	dir := sess.dir
	sess.mu.Unlock()

	if len(frames) == 0 {
		s.dropSession(sess)
		_ = os.RemoveAll(dir)
		return "", errors.New("没有录到画面")
	}
	if err := os.MkdirAll(s.deps.RecordDir, 0o755); err != nil {
		sess.mu.Lock()
		sess.stepping = false
		sess.mu.Unlock()
		return "", err
	}
	name := fmt.Sprintf("%s-%s.gif", termID, time.Now().Format("20060102-150405"))
	dest := filepath.Join(s.deps.RecordDir, name)
	if err := encodeRecordGIF(frames, dest); err != nil {
		sess.mu.Lock()
		sess.stepping = false
		sess.mu.Unlock()
		return "", err
	}
	s.dropSession(sess)
	_ = os.RemoveAll(dir)
	var b strings.Builder
	if failed != "" {
		b.WriteString(failed)
		b.WriteString("\n")
	}
	fmt.Fprintf(&b, "已合成 %d 条。\n%s", steps, dest)
	return b.String(), nil
}

// PushRecordFrame 收下前端抓来的一帧 JPEG。
func (s *Service) PushRecordFrame(id string, jpeg []byte, delayMs int) error {
	sess := s.sessionByID(id)
	if sess == nil || len(jpeg) == 0 {
		return nil
	}
	if delayMs < 1 {
		delayMs = 1
	}
	if delayMs > 20000 {
		delayMs = 20000
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if len(sess.frames) >= recordMaxFrames {
		sess.capped = true
		return nil
	}
	file := filepath.Join(sess.dir, fmt.Sprintf("%05d.jpg", len(sess.frames)+1))
	if err := os.WriteFile(file, jpeg, 0o644); err != nil {
		return err
	}
	sess.frames = append(sess.frames, recFrame{path: file, delayMs: delayMs})
	return nil
}

// HoldRecord 画面没变时，把等待加到上一帧上。
func (s *Service) HoldRecord(id string, delayMs int) {
	if delayMs < 1 {
		return
	}
	if delayMs > 20000 {
		delayMs = 20000
	}
	sess := s.sessionByID(id)
	if sess == nil {
		return
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if n := len(sess.frames); n > 0 {
		sess.frames[n-1].delayMs += delayMs
	}
}

// CapRecord 这一段的画面时间到了上限。
func (s *Service) CapRecord(id string) {
	sess := s.sessionByID(id)
	if sess == nil {
		return
	}
	sess.mu.Lock()
	sess.capped = true
	sess.mu.Unlock()
}

// FaultRecord 记下抓帧失败的原因，只留第一条。
func (s *Service) FaultRecord(id, msg string) {
	msg = strings.TrimSpace(msg)
	if msg == "" {
		return
	}
	sess := s.sessionByID(id)
	if sess == nil {
		return
	}
	sess.mu.Lock()
	if sess.fault == "" {
		sess.fault = msg
	}
	sess.mu.Unlock()
}

func (s *Service) arm(ctx context.Context, sess *recSession, caption, pace, phase string) error {
	if s.deps.StartRecord == nil {
		return errors.New("窗口不可用，无法录制")
	}
	return s.deps.StartRecord(ctx, RecordJob{
		ID: sess.id, TermID: sess.termID, Caption: caption, Pace: pace, Phase: phase,
	})
}

func (s *Service) pace(sess *recSession, pace, phase string) {
	if s.deps.PaceRecord == nil {
		return
	}
	s.deps.PaceRecord(RecordJob{
		ID: sess.id, TermID: sess.termID, Caption: sess.captionNow(), Pace: pace, Phase: phase,
	})
}

func (s *Service) stopSampler(ctx context.Context, id string) error {
	if s.deps.StopRecord == nil {
		return nil
	}
	return s.deps.StopRecord(ctx, id)
}

func (s *Service) typeText(ctx context.Context, termID, script string) error {
	body := strings.TrimRight(script, "\n")
	n := utf8.RuneCountInString(body)
	delay := typeDelay(n)
	for _, r := range script {
		chunk := string(r)
		if r == '\n' {
			chunk = "\r"
		}
		s.deps.Terminal.Input(termID, chunk)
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
// intro 为真时，开头几秒原速，之后通知前端加速。
func (s *Service) waitShell(ctx context.Context, termID, before string, honorCap, intro bool, sess *recSession) (bool, error) {
	deadline := time.Now().Add(recordInterrupt)
	introAt := time.Now().Add(recordIntro)
	if honorCap {
		deadline = time.Now().Add(recordWall)
	}
	seen := ""
	quietAt := time.Now()
	paced := false
	if intro {
		s.pace(sess, "live", "output")
	}
	for {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if time.Now().After(deadline) {
			return false, nil
		}
		out, err := s.deps.Terminal.ReadTail(termID, 4000)
		if err != nil {
			return false, err
		}
		if out != seen {
			seen = out
			quietAt = time.Now()
		} else if time.Since(quietAt) >= recordQuiet && terminal.IsPromptAgain(terminal.LastScreenLine(out), before) {
			return true, nil
		}
		prompt := terminal.IsPromptAgain(terminal.LastScreenLine(out), before)
		if honorCap && s.capped(sess) && !prompt {
			return false, nil
		}
		if intro && !paced && time.Now().After(introAt) {
			paced = true
			s.pace(sess, "fast", "output")
		}
		if err := recordSleep(ctx, recordPoll); err != nil {
			return false, err
		}
	}
}

func (s *Service) capped(sess *recSession) bool {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	return sess.capped
}

func (s *Service) fail(sess *recSession, msg string) {
	sess.mu.Lock()
	if sess.failed == "" {
		sess.failed = msg
	}
	sess.mu.Unlock()
}

func (sess *recSession) captionNow() string {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	return sess.caption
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

func (s *Service) sessionByID(id string) *recSession {
	s.recMu.Lock()
	defer s.recMu.Unlock()
	return s.recs[id]
}

func (s *Service) dropSession(sess *recSession) {
	s.recMu.Lock()
	delete(s.recs, sess.id)
	delete(s.recTerm, sess.termID)
	s.recMu.Unlock()
}
