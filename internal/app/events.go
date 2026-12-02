package app

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"sync"
	"time"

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

type recordRegistry struct {
	mu      sync.Mutex
	ready   map[string]chan struct{}
	stopped map[string]chan struct{}
}

var confirms = &confirmRegistry{pending: map[string]chan bool{}}
var captures = &captureRegistry{pending: map[string]chan mcpx.CaptureReply{}}
var linesReqs = &linesRegistry{pending: map[string]chan mcpx.TermLinesReply{}}
var modeReqs = &modeRegistry{pending: map[string]chan mcpx.TermModeReply{}}
var splitReqs = &splitRegistry{pending: map[string]chan mcpx.SplitReply{}}
var recordReqs = &recordRegistry{
	ready:   map[string]chan struct{}{},
	stopped: map[string]chan struct{}{},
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

func (a *App) startRecord(ctx context.Context, job mcpx.RecordJob) error {
	ch := make(chan struct{}, 1)
	recordReqs.mu.Lock()
	recordReqs.ready[job.ID] = ch
	recordReqs.mu.Unlock()
	defer func() {
		recordReqs.mu.Lock()
		delete(recordReqs.ready, job.ID)
		recordReqs.mu.Unlock()
	}()
	a.emit("record:run", job)
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	select {
	case <-ch:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return errors.New("录制画面没有准备好")
	}
}

func (a *App) paceRecord(job mcpx.RecordJob) {
	a.emit("record:pace", job)
}

func (a *App) stopRecord(ctx context.Context, id string) error {
	ch := make(chan struct{}, 1)
	recordReqs.mu.Lock()
	recordReqs.stopped[id] = ch
	recordReqs.mu.Unlock()
	defer func() {
		recordReqs.mu.Lock()
		delete(recordReqs.stopped, id)
		recordReqs.mu.Unlock()
	}()
	a.emit("record:stop", mcpx.RecordStop{ID: id})
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	select {
	case <-ch:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (a *App) hRecordReady(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	recordReqs.mu.Lock()
	ch := recordReqs.ready[id]
	recordReqs.mu.Unlock()
	if ch != nil {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	return nil, nil
}

func (a *App) hRecordStopped(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	recordReqs.mu.Lock()
	ch := recordReqs.stopped[id]
	recordReqs.mu.Unlock()
	if ch != nil {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	return nil, nil
}

func (a *App) hRecordFrame(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	b64, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	delay, err := arg[int](args, 2)
	if err != nil {
		return nil, err
	}
	jpeg, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return nil, err
	}
	return nil, a.mcp.PushRecordFrame(id, jpeg, delay)
}

func (a *App) hRecordHold(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	delay, err := arg[int](args, 1)
	if err != nil {
		return nil, err
	}
	a.mcp.HoldRecord(id, delay)
	return nil, nil
}

func (a *App) hRecordCapped(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	a.mcp.CapRecord(id)
	return nil, nil
}

func (a *App) hRecordFault(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	msg, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	a.mcp.FaultRecord(id, msg)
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
