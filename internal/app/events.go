package app

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"sync"

	"termpilot/internal/mcpx"
)

// MCP 的请求-应答链路（对应 Electron 版 wc.send(事件) + 等 IPC 回复）：
// Go 侧发事件给前端后阻塞等 reply 通道，ctx 取消/超时由 mcpx 控制。

func newRequestID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "req-" + hex.EncodeToString(b[:])
}

type confirmRegistry struct {
	mu      sync.Mutex
	pending map[string]chan bool
}

type captureRegistry struct {
	mu      sync.Mutex
	pending map[string]chan mcpx.CaptureReply
}

type linesRegistry struct {
	mu      sync.Mutex
	pending map[string]chan mcpx.TermLinesReply
}

type modeRegistry struct {
	mu      sync.Mutex
	pending map[string]chan mcpx.TermModeReply
}

type splitRegistry struct {
	mu      sync.Mutex
	pending map[string]chan mcpx.SplitReply
}

type pendingRecordRender struct {
	mu   sync.Mutex
	file *os.File
	part string
	dest string
	err  error
	done chan error
}

type recordRegistry struct {
	mu        sync.Mutex
	snapshots map[string]chan mcpx.RecordSnapshot
	renders   map[string]*pendingRecordRender
}

var confirms = &confirmRegistry{pending: map[string]chan bool{}}
var captures = &captureRegistry{pending: map[string]chan mcpx.CaptureReply{}}
var linesReqs = &linesRegistry{pending: map[string]chan mcpx.TermLinesReply{}}
var modeReqs = &modeRegistry{pending: map[string]chan mcpx.TermModeReply{}}
var splitReqs = &splitRegistry{pending: map[string]chan mcpx.SplitReply{}}
var recordReqs = &recordRegistry{
	snapshots: map[string]chan mcpx.RecordSnapshot{},
	renders:   map[string]*pendingRecordRender{},
}

// mcpConfirm 对应 Deps.Confirm：发 mcp:confirm 弹窗请求，等 mcp:confirm-reply。
func (a *App) mcpConfirm(ctx context.Context, command string) (bool, error) {
	id := newRequestID()
	ch := make(chan bool, 1)
	confirms.mu.Lock()
	confirms.pending[id] = ch
	confirms.mu.Unlock()
	defer func() {
		confirms.mu.Lock()
		delete(confirms.pending, id)
		confirms.mu.Unlock()
	}()
	a.emit("mcp:confirm", map[string]string{"id": id, "command": command})
	select {
	case ok := <-ch:
		return ok, nil
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

func (a *App) hMcpConfirmReply(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	ok, err := arg[bool](args, 1)
	if err != nil {
		return nil, err
	}
	confirms.mu.Lock()
	ch := confirms.pending[id]
	confirms.mu.Unlock()
	if ch != nil {
		ch <- ok
	}
	return nil, nil
}

// mcpCapture 对应 Deps.Capture：发 capture:run 让前端跑合成截图，等 capture:reply。
func (a *App) mcpCapture(ctx context.Context, req mcpx.CaptureRequest) (mcpx.CaptureReply, error) {
	ch := make(chan mcpx.CaptureReply, 1)
	captures.mu.Lock()
	captures.pending[req.ID] = ch
	captures.mu.Unlock()
	defer func() {
		captures.mu.Lock()
		delete(captures.pending, req.ID)
		captures.mu.Unlock()
	}()
	a.emit("capture:run", req)
	select {
	case reply := <-ch:
		return reply, nil
	case <-ctx.Done():
		return mcpx.CaptureReply{}, ctx.Err()
	}
}

func (a *App) hCaptureReply(args []interface{}) (interface{}, error) {
	reply, err := arg[mcpx.CaptureReply](args, 0)
	if err != nil {
		return nil, err
	}
	captures.mu.Lock()
	ch := captures.pending[reply.ID]
	captures.mu.Unlock()
	if ch != nil {
		ch <- reply
	}
	return nil, nil
}

// mcpLines 对应 Deps.Lines：发 term:lines 让前端按缓冲行读，等 term:lines-reply。
func (a *App) mcpLines(ctx context.Context, req mcpx.TermLinesRequest) (mcpx.TermLinesReply, error) {
	ch := make(chan mcpx.TermLinesReply, 1)
	linesReqs.mu.Lock()
	linesReqs.pending[req.ID] = ch
	linesReqs.mu.Unlock()
	defer func() {
		linesReqs.mu.Lock()
		delete(linesReqs.pending, req.ID)
		linesReqs.mu.Unlock()
	}()
	a.emit("term:lines", req)
	select {
	case reply := <-ch:
		return reply, nil
	case <-ctx.Done():
		return mcpx.TermLinesReply{}, ctx.Err()
	}
}

func (a *App) hTermLinesReply(args []interface{}) (interface{}, error) {
	reply, err := arg[mcpx.TermLinesReply](args, 0)
	if err != nil {
		return nil, err
	}
	linesReqs.mu.Lock()
	ch := linesReqs.pending[reply.ID]
	linesReqs.mu.Unlock()
	if ch != nil {
		ch <- reply
	}
	return nil, nil
}

// mcpSplit 对应 Deps.Split：发 mcp:split 让前端分栏，等 mcp:split-reply。
func (a *App) mcpSplit(ctx context.Context, req mcpx.SplitRequest) (mcpx.SplitReply, error) {
	ch := make(chan mcpx.SplitReply, 1)
	splitReqs.mu.Lock()
	splitReqs.pending[req.ID] = ch
	splitReqs.mu.Unlock()
	defer func() {
		splitReqs.mu.Lock()
		delete(splitReqs.pending, req.ID)
		splitReqs.mu.Unlock()
	}()
	a.emit("mcp:split", req)
	select {
	case reply := <-ch:
		return reply, nil
	case <-ctx.Done():
		return mcpx.SplitReply{}, ctx.Err()
	}
}

func (a *App) hMcpSplitReply(args []interface{}) (interface{}, error) {
	reply, err := arg[mcpx.SplitReply](args, 0)
	if err != nil {
		return nil, err
	}
	splitReqs.mu.Lock()
	ch := splitReqs.pending[reply.ID]
	splitReqs.mu.Unlock()
	if ch != nil {
		ch <- reply
	}
	return nil, nil
}

// mcpMode 对应 Deps.Mode：发 term:mode 问前端光标模式，等 term:mode-reply。
func (a *App) mcpMode(ctx context.Context, req mcpx.TermModeRequest) (mcpx.TermModeReply, error) {
	ch := make(chan mcpx.TermModeReply, 1)
	modeReqs.mu.Lock()
	modeReqs.pending[req.ID] = ch
	modeReqs.mu.Unlock()
	defer func() {
		modeReqs.mu.Lock()
		delete(modeReqs.pending, req.ID)
		modeReqs.mu.Unlock()
	}()
	a.emit("term:mode", req)
	select {
	case reply := <-ch:
		return reply, nil
	case <-ctx.Done():
		return mcpx.TermModeReply{}, ctx.Err()
	}
}

func (a *App) recordSnapshot(ctx context.Context, req mcpx.RecordSnapshotReq) (mcpx.RecordSnapshot, error) {
	ch := make(chan mcpx.RecordSnapshot, 1)
	recordReqs.mu.Lock()
	recordReqs.snapshots[req.ID] = ch
	recordReqs.mu.Unlock()
	defer func() {
		recordReqs.mu.Lock()
		delete(recordReqs.snapshots, req.ID)
		recordReqs.mu.Unlock()
	}()
	a.emit("record:snapshot", req)
	select {
	case snap := <-ch:
		return snap, nil
	case <-ctx.Done():
		return mcpx.RecordSnapshot{}, ctx.Err()
	}
}

func (a *App) hRecordSnapshotReply(args []interface{}) (interface{}, error) {
	snap, err := arg[mcpx.RecordSnapshot](args, 0)
	if err != nil {
		return nil, err
	}
	recordReqs.mu.Lock()
	ch := recordReqs.snapshots[snap.ID]
	recordReqs.mu.Unlock()
	if ch != nil {
		select {
		case ch <- snap:
		default:
		}
	}
	return nil, nil
}

func (a *App) recordRender(ctx context.Context, job mcpx.RecordRenderJob, dest string) error {
	if strings.TrimSpace(job.ID) == "" {
		job.ID = newRequestID()
	}
	part := dest + ".part"
	file, err := os.Create(part)
	if err != nil {
		return err
	}
	pr := &pendingRecordRender{
		file: file,
		part: part,
		dest: dest,
		done: make(chan error, 1),
	}
	recordReqs.mu.Lock()
	recordReqs.renders[job.ID] = pr
	recordReqs.mu.Unlock()
	defer func() {
		recordReqs.mu.Lock()
		delete(recordReqs.renders, job.ID)
		recordReqs.mu.Unlock()
	}()
	a.emit("record:render", job)
	select {
	case err := <-pr.done:
		return err
	case <-ctx.Done():
		pr.mu.Lock()
		if pr.file != nil {
			_ = pr.file.Close()
			pr.file = nil
		}
		_ = os.Remove(pr.part)
		pr.mu.Unlock()
		return ctx.Err()
	}
}

func (a *App) hRecordChunk(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	b64, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	chunk, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, err
	}
	recordReqs.mu.Lock()
	pr := recordReqs.renders[id]
	recordReqs.mu.Unlock()
	if pr == nil {
		return nil, nil
	}
	pr.mu.Lock()
	defer pr.mu.Unlock()
	if pr.file != nil && pr.err == nil && len(chunk) > 0 {
		if _, err := pr.file.Write(chunk); err != nil {
			pr.err = err
			return nil, err
		}
	}
	return nil, nil
}

func (a *App) hRecordRenderReply(args []interface{}) (interface{}, error) {
	reply, err := arg[mcpx.RecordRenderReply](args, 0)
	if err != nil {
		return nil, err
	}
	recordReqs.mu.Lock()
	pr := recordReqs.renders[reply.ID]
	recordReqs.mu.Unlock()
	if pr == nil {
		return nil, nil
	}
	pr.mu.Lock()
	var finalErr error
	if pr.file != nil {
		closeErr := pr.file.Close()
		pr.file = nil
		if pr.err == nil && closeErr != nil {
			pr.err = closeErr
		}
	}
	switch {
	case strings.TrimSpace(reply.Error) != "":
		finalErr = errors.New(strings.TrimSpace(reply.Error))
	case pr.err != nil:
		finalErr = pr.err
	default:
		_ = os.Remove(pr.dest)
		if err := os.Rename(pr.part, pr.dest); err != nil {
			finalErr = err
		}
	}
	if finalErr != nil {
		_ = os.Remove(pr.part)
	}
	pr.mu.Unlock()
	select {
	case pr.done <- finalErr:
	default:
	}
	return nil, nil
}

func (a *App) hTermModeReply(args []interface{}) (interface{}, error) {
	reply, err := arg[mcpx.TermModeReply](args, 0)
	if err != nil {
		return nil, err
	}
	modeReqs.mu.Lock()
	ch := modeReqs.pending[reply.ID]
	modeReqs.mu.Unlock()
	if ch != nil {
		ch <- reply
	}
	return nil, nil
}
