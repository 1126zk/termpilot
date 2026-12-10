package app

import (
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	wailsRuntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"termpilot/internal/sftpx"
	"termpilot/internal/sshx"
	"termpilot/internal/storage"
	"termpilot/internal/terminal"
)

// 本文件是全部 IPC 通道的 handler，channel 与 shared/ipc-channels.ts 一一对应。

// ------------------------------------------------------------ 会话

func (a *App) hSessionCreate(args []interface{}) (interface{}, error) {
	input, err := arg[storage.SessionInput](args, 0)
	if err != nil {
		return nil, err
	}
	return a.store.Create(&input)
}

func (a *App) hSessionUpdate(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	patch, err := arg[storage.SessionInput](args, 1)
	if err != nil {
		return nil, err
	}
	return a.store.Update(id, &patch)
}

// ------------------------------------------------------------ 端口映射

func (a *App) hForwardList(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	rules := []storage.ForwardRule{}
	for _, r := range a.pool.ActiveForwards(id) {
		rules = append(rules, storage.ForwardRule{Type: string(r.Type), ListenPort: r.ListenPort, TargetPort: r.TargetPort})
	}
	return rules, nil
}

func (a *App) hForwardStart(args []interface{}) (interface{}, error) {
	id, rule, err := forwardArgs(args)
	if err != nil {
		return nil, err
	}
	return nil, a.pool.StartForward(id, rule)
}

func (a *App) hForwardStop(args []interface{}) (interface{}, error) {
	id, rule, err := forwardArgs(args)
	if err != nil {
		return nil, err
	}
	a.pool.StopForward(id, rule)
	return nil, nil
}

func forwardArgs(args []interface{}) (string, sshx.ForwardRule, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return "", sshx.ForwardRule{}, err
	}
	raw, err := arg[storage.ForwardRule](args, 1)
	if err != nil {
		return "", sshx.ForwardRule{}, err
	}
	valid := func(p int) bool { return p >= 1 && p <= 65535 }
	if (raw.Type != "local" && raw.Type != "remote") || !valid(raw.ListenPort) || !valid(raw.TargetPort) {
		return "", sshx.ForwardRule{}, errors.New("端口映射规则不合法")
	}
	return id, sshx.ForwardRule{Type: sshx.ForwardType(raw.Type), ListenPort: raw.ListenPort, TargetPort: raw.TargetPort}, nil
}

func (a *App) hSessionDelete(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	a.sftp.Close(id)
	return a.store.Delete(id)
}

func (a *App) hSessionReorder(args []interface{}) (interface{}, error) {
	ids, err := arg[[]string](args, 0)
	if err != nil {
		return nil, err
	}
	return nil, a.store.Reorder(ids)
}

func (a *App) hSessionDuplicate(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.store.Duplicate(id)
}

func (a *App) hSessionDetectOs(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.exec.DetectOS(id), nil
}

func (a *App) hSessionMetrics(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.exec.CollectMetrics(id)
}

func (a *App) hSessionServerInfo(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.exec.CollectServerInfo(id)
}

func (a *App) hSessionNetwork(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.exec.MeasureNetwork(a.ctx, id, func(tick sshx.NetworkTick) {
		a.emit("session:network-progress", map[string]interface{}{
			"id":     id,
			"ratio":  tick.Ratio,
			"report": tick.Report,
		})
	})
}

func (a *App) hSessionKillProc(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	pid, err := arg[int](args, 1)
	if err != nil {
		return nil, err
	}
	return nil, a.exec.KillProcess(id, pid)
}

func (a *App) hSessionDocker(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	password := ""
	if len(args) > 1 && args[1] != nil {
		password, err = argStr(args, 1)
		if err != nil {
			return nil, err
		}
	}
	return a.exec.CollectDocker(id, password)
}

func (a *App) hSessionDockerInstall(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	var mirrors []string
	if len(args) > 1 {
		if arr, ok := args[1].([]interface{}); ok {
			for _, v := range arr {
				if s, ok := v.(string); ok {
					mirrors = append(mirrors, s)
				}
			}
		}
	}
	return nil, a.exec.InstallDocker(id, mirrors, func(line string) {
		a.emit("session:docker-install-progress", map[string]string{"id": id, "line": line})
	})
}

func (a *App) hSessionDockerService(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	op, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	return nil, a.exec.DockerService(id, op)
}

func (a *App) hSessionDockerMirrorsSet(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	content, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	return nil, a.exec.SetDockerMirrors(id, content)
}

func (a *App) hSessionScriptRun(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	content, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	return nil, a.exec.RunScript(id, content, func(line string) {
		a.emit("session:script-run-progress", map[string]string{"id": id, "line": line})
	})
}

func (a *App) hSessionCronList(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.exec.CronList(id)
}

func (a *App) hSessionCronAdd(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	schedule, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	content, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	name, _ := argStr(args, 3)
	return a.exec.CronAdd(id, schedule, content, name)
}

func (a *App) hSessionCronDel(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	cronID, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	return nil, a.exec.CronDel(id, cronID)
}

func (a *App) hSessionDockerAction(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	action, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	target, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	name, _ := argStr(args, 3) // save 导出文件名用，可空
	return a.exec.DockerAction(id, action, target, name)
}

func (a *App) hSessionWeb(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.exec.CollectWeb(id)
}

func (a *App) hSessionWebInstall(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	name, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	return nil, a.exec.WebInstall(id, name, func(line string) {
		a.emit("session:web-install-progress", map[string]string{"id": id, "line": line})
	})
}

func (a *App) hSessionWebSite(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	service, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	action, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	domain, err := argStr(args, 3)
	if err != nil {
		return nil, err
	}
	port, _ := argStr(args, 4) // del 时为空
	siteType, _ := argStr(args, 5)
	target, _ := argStr(args, 6)
	return nil, a.exec.WebSite(id, service, action, domain, port, siteType, target)
}

func (a *App) hSessionWebService(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	service, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	op, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	return nil, a.exec.WebService(id, service, op)
}

func (a *App) hSessionWebSSL(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	domain, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	op := "on" // on 开启 / renew 强制续期 / off 关闭
	if len(args) > 2 {
		if v, ok := args[2].(string); ok && v != "" {
			op = v
		}
	}
	return nil, a.exec.WebSSL(id, domain, op)
}

func (a *App) hSessionSetOs(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	osName, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	return nil, a.store.SetOs(id, osName)
}

func (a *App) hSessionRevealSecret(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	secret, err := a.store.GetSecret(id)
	if err != nil {
		return nil, err
	}
	if secret == "" {
		return nil, nil
	}
	return secret, nil
}

func (a *App) hSessionRevealJumpSecrets(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	secrets, err := a.store.GetJumpSecrets(id)
	if err != nil {
		return nil, err
	}
	if secrets == nil {
		secrets = []string{}
	}
	return secrets, nil
}

func (a *App) hHostNoteSet(args []interface{}) (interface{}, error) {
	hostKey, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	remark, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	return a.store.SetHostNote(hostKey, remark)
}

func (a *App) hShellsList(_ []interface{}) (interface{}, error) {
	return terminal.DetectLocalShells(), nil
}

// ------------------------------------------------------------ 终端

func (a *App) hTermCreate(args []interface{}) (interface{}, error) {
	opts, err := arg[terminal.CreateOptions](args, 0)
	if err != nil {
		return nil, err
	}
	a.terminal.Create(opts)
	return nil, nil
}

func (a *App) hTermCwd(args []interface{}) (interface{}, error) {
	termID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	cwd := a.terminal.CwdOf(termID)
	if cwd == "" {
		return nil, nil
	}
	return cwd, nil
}

func (a *App) hTermBindView(args []interface{}) (interface{}, error) {
	termID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	a.terminal.BindView(termID)
	return nil, nil
}

func (a *App) hTermInput(args []interface{}) (interface{}, error) {
	termID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	data, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	a.terminal.Input(termID, data)
	return nil, nil
}

func (a *App) hTermResize(args []interface{}) (interface{}, error) {
	termID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	cols, err := arg[int](args, 1)
	if err != nil {
		return nil, err
	}
	rows, err := arg[int](args, 2)
	if err != nil {
		return nil, err
	}
	a.terminal.Resize(termID, cols, rows)
	return nil, nil
}

func (a *App) hTermClose(args []interface{}) (interface{}, error) {
	termID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	sessionID := a.terminal.SessionOf(termID)
	a.terminal.Close(termID)
	// 这台服务器的标签全关了，端口映射跟着停（容易忘）；文件传输不动，让它跑完
	if sessionID != "" && !a.terminal.HasSession(sessionID) {
		a.pool.StopAllForwards(sessionID)
	}
	return nil, nil
}

func (a *App) hTermLabel(args []interface{}) (interface{}, error) {
	termID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	body, err := arg[map[string]interface{}](args, 1)
	if err != nil {
		return nil, err
	}
	patch := terminal.LabelPatch{}
	if v, ok := body["title"].(string); ok {
		patch.Title = &v
	}
	if v, ok := body["remark"].(string); ok {
		patch.Remark = &v
	}
	a.terminal.SetLabel(termID, patch)
	return nil, nil
}

// ------------------------------------------------------------ SFTP

func (a *App) hSftpList(args []interface{}) (interface{}, error) {
	sessionID, dir, err := twoStrings(args)
	if err != nil {
		return nil, err
	}
	path, entries, err := a.sftp.List(sessionID, dir)
	if err != nil {
		return nil, err
	}
	return map[string]interface{}{"path": path, "entries": entries}, nil
}

func (a *App) hSftpMkdir(args []interface{}) (interface{}, error) {
	sessionID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	dir, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	name, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	return nil, a.sftp.Mkdir(sessionID, dir, name)
}

func (a *App) hSftpRemove(args []interface{}) (interface{}, error) {
	sessionID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	path, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	kind, err := arg[sftpx.FileKind](args, 2)
	if err != nil {
		return nil, err
	}
	if kind != sftpx.KindDir {
		return nil, a.sftp.Remove(sessionID, path, kind)
	}
	return nil, a.sftp.RemoveProgress(sessionID, path, kind, func(removed, total int) {
		a.emit("sftp:remove-progress", sftpx.RemoveProgress{
			SessionID: sessionID,
			Path:      path,
			Removed:   removed,
			Total:     total,
		})
	})
}

func (a *App) hSftpRename(args []interface{}) (interface{}, error) {
	sessionID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	from, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	to, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	return nil, a.sftp.Rename(sessionID, from, to)
}

func (a *App) hSftpUpload(args []interface{}) (interface{}, error) {
	sessionID, dir, err := twoStrings(args)
	if err != nil {
		return nil, err
	}
	picked, err := wailsRuntime.OpenMultipleFilesDialog(a.ctx, wailsRuntime.OpenDialogOptions{Title: "选择要上传的文件"})
	if err != nil {
		return nil, err
	}
	if len(picked) == 0 {
		return 0, nil
	}
	return a.sftp.UploadPaths(sessionID, dir, picked)
}

func (a *App) hSftpUploadDir(args []interface{}) (interface{}, error) {
	sessionID, dir, err := twoStrings(args)
	if err != nil {
		return nil, err
	}
	picked, err := wailsRuntime.OpenDirectoryDialog(a.ctx, wailsRuntime.OpenDialogOptions{Title: "选择要上传的文件夹"})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return 0, nil
	}
	return a.sftp.UploadPaths(sessionID, dir, []string{picked})
}

func (a *App) hSftpUploadPaths(args []interface{}) (interface{}, error) {
	sessionID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	dir, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	paths, err := arg[[]string](args, 2)
	if err != nil {
		return nil, err
	}
	return a.sftp.UploadPaths(sessionID, dir, paths)
}

func (a *App) hSftpDownload(args []interface{}) (interface{}, error) {
	sessionID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	file, err := arg[sftpx.RemoteFile](args, 1)
	if err != nil {
		return nil, err
	}
	picked, err := wailsRuntime.SaveFileDialog(a.ctx, wailsRuntime.SaveDialogOptions{
		Title:           "下载到",
		DefaultFilename: file.Name,
	})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return false, nil
	}
	if err := a.sftp.Download(sessionID, file, picked); err != nil {
		return nil, err
	}
	return true, nil
}

func (a *App) hSftpDownloadDir(args []interface{}) (interface{}, error) {
	sessionID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	file, err := arg[sftpx.RemoteFile](args, 1)
	if err != nil {
		return nil, err
	}
	picked, err := wailsRuntime.OpenDirectoryDialog(a.ctx, wailsRuntime.OpenDialogOptions{Title: "下载到哪个文件夹"})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return false, nil
	}
	if err := a.sftp.DownloadDir(sessionID, file, picked); err != nil {
		return nil, err
	}
	return true, nil
}

func (a *App) hSftpDownloadMany(args []interface{}) (interface{}, error) {
	sessionID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	files, err := arg[[]sftpx.RemoteFile](args, 1)
	if err != nil {
		return nil, err
	}
	targets := resolveDownloadTargets(files)
	if len(targets) == 0 {
		return false, nil
	}
	picked, err := wailsRuntime.OpenDirectoryDialog(a.ctx, wailsRuntime.OpenDialogOptions{Title: "下载到哪个文件夹"})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return false, nil
	}
	for _, target := range targets {
		item := target.file
		item.Name = target.saveName
		if item.Kind == sftpx.KindDir {
			if err := a.sftp.DownloadDir(sessionID, item, picked); err != nil {
				return nil, err
			}
			continue
		}
		if err := a.sftp.Download(sessionID, item, filepath.Join(picked, target.saveName)); err != nil {
			return nil, err
		}
	}
	return true, nil
}

func (a *App) hSftpRelay(args []interface{}) (interface{}, error) {
	fromID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	fromPath, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	toID, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	toDir, err := argStr(args, 3)
	if err != nil {
		return nil, err
	}
	mode := ""
	if len(args) > 4 && args[4] != nil {
		switch v := args[4].(type) {
		case string:
			mode = v
		case bool:
			if v {
				mode = "overwrite"
			}
		default:
			return nil, fmt.Errorf("第 5 个参数类型不对")
		}
	}
	if mode != "" && mode != "skip" && mode != "overwrite" {
		return nil, fmt.Errorf("第 5 个参数类型不对")
	}
	return nil, a.sftp.Relay(fromID, fromPath, toID, toDir, mode)
}

func (a *App) hSftpRead(args []interface{}) (interface{}, error) {
	sessionID, path, err := twoStrings(args)
	if err != nil {
		return nil, err
	}
	return a.sftp.ReadText(sessionID, path)
}

func (a *App) hSftpReadImage(args []interface{}) (interface{}, error) {
	sessionID, path, err := twoStrings(args)
	if err != nil {
		return nil, err
	}
	return a.sftp.ReadImage(sessionID, path)
}

func (a *App) hSftpWrite(args []interface{}) (interface{}, error) {
	sessionID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	path, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	text, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	return nil, a.sftp.WriteText(sessionID, path, text)
}

// hSftpSavePaste 「图片」面板粘贴的图片：参数是会话、文件名、图片的 base64，返回服务器上的绝对路径。
func (a *App) hSftpSavePaste(args []interface{}) (interface{}, error) {
	sessionID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	name, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	encoded, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, errors.New("图片数据不对")
	}
	return a.sftp.SavePaste(sessionID, name, data)
}

func (a *App) hSftpArchive(args []interface{}) (interface{}, error) {
	sessionID, dir, err := twoStrings(args)
	if err != nil {
		return nil, err
	}
	cmd, err := sftpx.TarGzCommand(dir)
	if err != nil {
		return nil, err
	}
	dest, err := sftpx.TarGzDest(dir)
	if err != nil {
		return nil, err
	}
	id := sftpx.NewTransferID()
	archiveName := pathBase(dest)
	cancel := make(chan struct{})
	var once sync.Once
	a.sftp.ArmCancel(id, func() { once.Do(func() { close(cancel) }) })
	defer a.sftp.DisarmCancel(id)

	var mu sync.Mutex
	var total, bytes int64
	var lastEmit time.Time
	var reachedTotal bool
	emit := func(done bool, errText string) {
		transferred := bytes
		if done && errText == "" && total > 0 {
			transferred = total
		}
		a.emit("sftp:transfer", sftpx.TransferEvent{
			ID: id, SessionID: sessionID, Direction: "pack", Name: archiveName,
			Transferred: transferred, Total: total, Done: done, Error: errText,
		})
	}
	emit(false, "")

	res, err := a.exec.Exec(sessionID, sshx.ExecOptions{
		Command:   cmd,
		TimeoutMs: 10 * 60 * 1000,
		Cancel:    cancel,
		OnLine: func(line string) {
			gotTotal, records, kind, ok := sftpx.ParseArchiveLine(line)
			if !ok {
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if kind == "total" {
				total = gotTotal
			} else {
				next := records * sftpx.ArchiveRecordBytes
				if total > 0 && next >= total {
					if reachedTotal {
						return
					}
					next = total
					reachedTotal = true
				}
				bytes = next
			}
			if kind == "tick" && !reachedTotal && time.Since(lastEmit) < 200*time.Millisecond {
				return
			}
			lastEmit = time.Now()
			emit(false, "")
		},
	})
	mu.Lock()
	defer mu.Unlock()
	if err != nil {
		emit(true, err.Error())
		return nil, err
	}
	if res.Canceled {
		emit(true, "已取消")
		return nil, errors.New("已取消")
	}
	if res.TimedOut {
		emit(true, "压缩超时")
		return nil, errors.New("压缩超时")
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		msg := sftpx.ArchiveFailText(res.Stderr, res.Stdout)
		emit(true, msg)
		return nil, errors.New(msg)
	}
	emit(true, "")
	return nil, nil
}

func pathBase(p string) string {
	p = strings.ReplaceAll(p, "\\", "/")
	if i := strings.LastIndex(p, "/"); i >= 0 {
		return p[i+1:]
	}
	return p
}

func (a *App) hSftpTransferCancel(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	a.sftp.CancelTransfer(id)
	return nil, nil
}

// ------------------------------------------------------------ 本机文件

func (a *App) hLocalList(args []interface{}) (interface{}, error) {
	dir, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.local.List(dir)
}

func (a *App) hLocalWSLResolve(args []interface{}) (interface{}, error) {
	path, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.local.ResolveWSL(path)
}

func (a *App) hLocalMkdir(args []interface{}) (interface{}, error) {
	dir, name, err := twoStrings(args)
	if err != nil {
		return nil, err
	}
	return nil, a.local.Mkdir(dir, name)
}

func (a *App) hLocalArchive(args []interface{}) (interface{}, error) {
	dir, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return nil, a.local.Archive(dir)
}

func (a *App) hLocalRemove(args []interface{}) (interface{}, error) {
	path, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	kind, err := arg[sftpx.FileKind](args, 1)
	if err != nil {
		return nil, err
	}
	if kind != sftpx.KindDir {
		return nil, a.local.Remove(path, kind)
	}
	return nil, a.local.RemoveProgress(path, kind, func(removed, total int) {
		a.emit("localfs:remove-progress", sftpx.RemoveProgress{
			Path:    path,
			Removed: removed,
			Total:   total,
		})
	})
}

func (a *App) hLocalRename(args []interface{}) (interface{}, error) {
	from, to, err := twoStrings(args)
	if err != nil {
		return nil, err
	}
	return nil, a.local.Rename(from, to)
}

func (a *App) hLocalUpload(args []interface{}) (interface{}, error) {
	dir, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	picked, err := wailsRuntime.OpenMultipleFilesDialog(a.ctx, wailsRuntime.OpenDialogOptions{Title: "选择文件"})
	if err != nil {
		return nil, err
	}
	if len(picked) == 0 {
		return 0, nil
	}
	return a.local.UploadPaths(dir, picked)
}

func (a *App) hLocalUploadDir(args []interface{}) (interface{}, error) {
	dir, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	picked, err := wailsRuntime.OpenDirectoryDialog(a.ctx, wailsRuntime.OpenDialogOptions{Title: "选择文件夹"})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return 0, nil
	}
	return a.local.UploadPaths(dir, []string{picked})
}

func (a *App) hLocalUploadPaths(args []interface{}) (interface{}, error) {
	dir, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	paths, err := arg[[]string](args, 1)
	if err != nil {
		return nil, err
	}
	return a.local.UploadPaths(dir, paths)
}

func (a *App) hLocalMovePaths(args []interface{}) (interface{}, error) {
	dir, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	paths, err := arg[[]string](args, 1)
	if err != nil {
		return nil, err
	}
	return a.local.MoveInto(dir, paths)
}

func (a *App) hLocalDragMove(args []interface{}) (interface{}, error) {
	paths, err := arg[[]string](args, 0)
	if err != nil {
		return nil, err
	}
	return nil, a.local.DragMove(paths)
}

func (a *App) hLocalDownload(args []interface{}) (interface{}, error) {
	file, err := arg[sftpx.RemoteFile](args, 0)
	if err != nil {
		return nil, err
	}
	if file.Kind == sftpx.KindDir {
		return nil, errors.New("先进入目录再下载里面的文件")
	}
	picked, err := wailsRuntime.SaveFileDialog(a.ctx, wailsRuntime.SaveDialogOptions{
		Title:           "另存为",
		DefaultFilename: file.Name,
	})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return false, nil
	}
	if err := a.local.CopyTo(file.Path, picked); err != nil {
		return nil, err
	}
	return true, nil
}

func (a *App) hLocalDownloadDir(args []interface{}) (interface{}, error) {
	file, err := arg[sftpx.RemoteFile](args, 0)
	if err != nil {
		return nil, err
	}
	if file.Kind != sftpx.KindDir {
		return nil, errors.New("只能下载目录")
	}
	picked, err := wailsRuntime.OpenDirectoryDialog(a.ctx, wailsRuntime.OpenDialogOptions{Title: "下载到哪个文件夹"})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return false, nil
	}
	if err := a.local.CopyTo(file.Path, joinPath(picked, file.Name)); err != nil {
		return nil, err
	}
	return true, nil
}

func (a *App) hLocalDownloadMany(args []interface{}) (interface{}, error) {
	files, err := arg[[]sftpx.RemoteFile](args, 0)
	if err != nil {
		return nil, err
	}
	targets := resolveDownloadTargets(files)
	if len(targets) == 0 {
		return false, nil
	}
	picked, err := wailsRuntime.OpenDirectoryDialog(a.ctx, wailsRuntime.OpenDialogOptions{Title: "下载到哪个文件夹"})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return false, nil
	}
	for _, target := range targets {
		if err := a.local.CopyTo(target.file.Path, filepath.Join(picked, target.saveName)); err != nil {
			return nil, err
		}
	}
	return true, nil
}

func (a *App) hLocalRead(args []interface{}) (interface{}, error) {
	path, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.local.ReadText(path)
}

func (a *App) hLocalReadImage(args []interface{}) (interface{}, error) {
	path, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.local.ReadImage(path)
}

func (a *App) hLocalWrite(args []interface{}) (interface{}, error) {
	path, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	text, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	return nil, a.local.WriteText(path, text)
}

// ------------------------------------------------------------ 片段 / 历史

func (a *App) hSnippetCreate(args []interface{}) (interface{}, error) {
	name, command, err := twoStrings(args)
	if err != nil {
		return nil, err
	}
	return a.store.CreateSnippet(name, command)
}

func (a *App) hSnippetUpdate(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	name, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	command, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	return nil, a.store.UpdateSnippet(id, name, command)
}

func (a *App) hSnippetDelete(args []interface{}) (interface{}, error) {
	id, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return nil, a.store.DeleteSnippet(id)
}

func (a *App) hHistoryList(args []interface{}) (interface{}, error) {
	termID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return a.store.ListHistory(termID)
}

func (a *App) hHistoryClear(args []interface{}) (interface{}, error) {
	termID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	return nil, a.store.ClearHistory(termID)
}

// ------------------------------------------------------------ 外观 / MCP

func (a *App) hAppearanceSave(args []interface{}) (interface{}, error) {
	input, err := arg[storage.Appearance](args, 0)
	if err != nil {
		return nil, err
	}
	// Electron 版这里会按主题重设窗口底色；Wails v2 运行期改不了窗口底色，
	// 重启后生效（记录在计划文档偏差项）。
	return a.store.SaveAppearance(input)
}

func (a *App) hMcpAudit(_ []interface{}) (interface{}, error) {
	return a.store.ListAudit(0)
}

func (a *App) hConnLog(_ []interface{}) (interface{}, error) {
	if a.terminal == nil {
		return []terminal.ConnLogEntry{}, nil
	}
	return a.terminal.ConnLog(), nil
}

func (a *App) hMcpAuditExport(_ []interface{}) (interface{}, error) {
	entries, err := a.store.ListAudit(0)
	if err != nil {
		return nil, err
	}
	picked, err := wailsRuntime.SaveFileDialog(a.ctx, wailsRuntime.SaveDialogOptions{
		Title:           "导出调用记录",
		DefaultFilename: fmt.Sprintf("termpilot-audit-%s.log", time.Now().Format("20060102-150405")),
	})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return false, nil
	}
	if err := os.WriteFile(picked, []byte(formatMcpAudit(entries)), 0o600); err != nil {
		return nil, err
	}
	return true, nil
}

func formatMcpAudit(entries []storage.McpAuditEntry) string {
	var out strings.Builder
	for _, entry := range entries {
		status := "失败"
		if entry.Ok {
			status = "成功"
		}
		fmt.Fprintf(&out, "%s %s %s", time.UnixMilli(entry.At).Local().Format("2006/01/02 15:04:05"), status, entry.Tool)
		if entry.Detail != "" {
			fmt.Fprintf(&out, " %s", entry.Detail)
		}
		out.WriteByte('\n')
	}
	return out.String()
}

// hMcpFiles 返回本机 mcp.json 和 SKILL.md 的全文。先读一次设置，保证 mcp.json 已按当前端口写出。
func (a *App) hMcpFiles(_ []interface{}) (interface{}, error) {
	if _, err := a.store.GetMcpSettings(); err != nil {
		return nil, err
	}
	mcpJSON, err := os.ReadFile(filepath.Join(a.userData, "mcp.json"))
	if err != nil {
		return nil, fmt.Errorf("读取 mcp.json 失败: %w", err)
	}
	skill, err := os.ReadFile(filepath.Join(a.userData, "SKILL.md"))
	if err != nil {
		return nil, fmt.Errorf("读取 SKILL.md 失败: %w", err)
	}
	return map[string]string{"mcpJson": string(mcpJSON), "skill": string(skill)}, nil
}

func (a *App) hMcpSave(args []interface{}) (interface{}, error) {
	input, err := arg[storage.McpSettingsInput](args, 0)
	if err != nil {
		return nil, err
	}
	settings, err := a.store.SaveMcpSettings(&input)
	if err != nil {
		return nil, err
	}
	if err := a.mcp.Apply(*settings); err != nil {
		return nil, err
	}
	return settings, nil
}

func (a *App) hMcpBound(args []interface{}) (interface{}, error) {
	termID, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	a.terminal.MarkBound(termID)
	return nil, nil
}

// ------------------------------------------------------------ 窗口

func (a *App) hAppSaveFile(args []interface{}) (interface{}, error) {
	name, err := argStr(args, 0)
	if err != nil {
		return nil, err
	}
	encoded, err := argStr(args, 1)
	if err != nil {
		return nil, err
	}
	ext, err := argStr(args, 2)
	if err != nil {
		return nil, err
	}
	ext = strings.TrimPrefix(strings.ToLower(strings.TrimSpace(ext)), ".")
	var filters []wailsRuntime.FileFilter
	switch ext {
	case "png":
		filters = []wailsRuntime.FileFilter{{DisplayName: "PNG 图片 (*.png)", Pattern: "*.png"}}
	case "svg":
		filters = []wailsRuntime.FileFilter{{DisplayName: "SVG 矢量图 (*.svg)", Pattern: "*.svg"}}
	default:
		return nil, errors.New("不支持的导出格式")
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, fmt.Errorf("导出数据无效: %w", err)
	}
	picked, err := wailsRuntime.SaveFileDialog(a.ctx, wailsRuntime.SaveDialogOptions{
		Title:           "导出图片",
		DefaultFilename: name,
		Filters:         filters,
	})
	if err != nil {
		return nil, err
	}
	if picked == "" {
		return false, nil
	}
	if suffix := "." + ext; !strings.HasSuffix(strings.ToLower(picked), suffix) {
		picked += suffix
	}
	if err := os.WriteFile(picked, data, 0o644); err != nil {
		return nil, err
	}
	return true, nil
}

func (a *App) hWinMinimize(_ []interface{}) (interface{}, error) {
	wailsRuntime.WindowMinimise(a.ctx)
	return nil, nil
}

func (a *App) hWinToggleMaximize(_ []interface{}) (interface{}, error) {
	wailsRuntime.WindowToggleMaximise(a.ctx)
	return nil, nil
}

func (a *App) hWinClose(_ []interface{}) (interface{}, error) {
	wailsRuntime.Quit(a.ctx)
	return nil, nil
}

func (a *App) hWinIsMaximized(_ []interface{}) (interface{}, error) {
	return wailsRuntime.WindowIsMaximised(a.ctx), nil
}

// hWinNew 再启动一份程序，成为另一扇窗口。主机列表仍是同一份数据库。
func (a *App) hWinNew(_ []interface{}) (interface{}, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	args := []string{"--extra-window"}
	if a.ctx != nil && !wailsRuntime.WindowIsMaximised(a.ctx) {
		x, y := wailsRuntime.WindowGetPosition(a.ctx)
		args = append(args, "--pos", strconv.Itoa(x+32), strconv.Itoa(y+32))
	}
	if err := startDetached(exe, args...); err != nil {
		return nil, err
	}
	return nil, nil
}

// ------------------------------------------------------------ 小工具

func twoStrings(args []interface{}) (string, string, error) {
	first, err := argStr(args, 0)
	if err != nil {
		return "", "", err
	}
	second, err := argStr(args, 1)
	if err != nil {
		return "", "", err
	}
	return first, second, nil
}

type downloadTarget struct {
	file     sftpx.RemoteFile
	saveName string
}

func normSlashPath(p string) string {
	norm := strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	for len(norm) > 1 && strings.HasSuffix(norm, "/") {
		norm = strings.TrimSuffix(norm, "/")
	}
	return norm
}

// pruneNestedFiles 去掉重复路径，以及已被选中父目录包含的子项。
func pruneNestedFiles(files []sftpx.RemoteFile) []sftpx.RemoteFile {
	seen := make(map[string]bool, len(files))
	uniq := make([]sftpx.RemoteFile, 0, len(files))
	dirs := make([]string, 0)
	for _, f := range files {
		p := normSlashPath(f.Path)
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		uniq = append(uniq, f)
		if f.Kind == sftpx.KindDir {
			dirs = append(dirs, p)
		}
	}
	if len(dirs) == 0 {
		return uniq
	}
	out := make([]sftpx.RemoteFile, 0, len(uniq))
	for _, f := range uniq {
		p := normSlashPath(f.Path)
		nested := false
		for _, d := range dirs {
			if p == d {
				continue
			}
			prefix := d
			if !strings.HasSuffix(prefix, "/") {
				prefix += "/"
			}
			if strings.HasPrefix(p, prefix) {
				nested = true
				break
			}
		}
		if !nested {
			out = append(out, f)
		}
	}
	return out
}

// pathAsFilename 把绝对路径转成安全的单个文件名（同名文件/文件夹下载到同一目录时使用）。
func pathAsFilename(p string) string {
	norm := strings.Trim(normSlashPath(p), "/")
	norm = strings.ReplaceAll(norm, ":/", "_")
	var b strings.Builder
	b.Grow(len(norm))
	for _, r := range norm {
		switch r {
		case '/', '\\', ':', '*', '?', '"', '<', '>', '|':
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	name := strings.Trim(b.String(), " .")
	if name == "" {
		return "file"
	}
	return name
}

func resolveDownloadTargets(files []sftpx.RemoteFile) []downloadTarget {
	pruned := pruneNestedFiles(files)
	counts := make(map[string]int, len(pruned))
	for _, f := range pruned {
		counts[strings.ToLower(f.Name)]++
	}
	used := make(map[string]bool, len(pruned))
	out := make([]downloadTarget, 0, len(pruned))
	for _, f := range pruned {
		name := f.Name
		if counts[strings.ToLower(name)] > 1 || name == "" {
			name = pathAsFilename(f.Path)
		}
		candidate := name
		for n := 2; used[strings.ToLower(candidate)]; n++ {
			candidate = fmt.Sprintf("%s_%d", name, n)
		}
		used[strings.ToLower(candidate)] = true
		out = append(out, downloadTarget{file: f, saveName: candidate})
	}
	return out
}
