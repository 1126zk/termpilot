package storage

import (
	"database/sql"
	"encoding/base64"
	"path/filepath"
	"strings"
	"testing"
)

// fakeCipher 用可逆变换模拟 safeStorage，避免单测依赖真实系统钥匙串。
type fakeCipher struct{}

func (fakeCipher) IsAvailable() bool { return true }

func (fakeCipher) EncryptString(plain string) (string, error) {
	b := []byte(plain)
	for i, j := 0, len(b)-1; i < j; i, j = i+1, j-1 {
		b[i], b[j] = b[j], b[i]
	}
	return base64.StdEncoding.EncodeToString(b), nil
}

func (fakeCipher) DecryptString(ciphertextB64 string) (string, error) {
	b, err := base64.StdEncoding.DecodeString(ciphertextB64)
	if err != nil {
		return "", err
	}
	for i, j := 0, len(b)-1; i < j; i, j = i+1, j-1 {
		b[i], b[j] = b[j], b[i]
	}
	return string(b), nil
}

func strPtr(s string) *string { return &s }
func intP(v int) *int         { return &v }

func newStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(t.TempDir(), fakeCipher{})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

type hookRecorder struct {
	saved   []*SessionConfig
	deleted []string
	aliases []string
}

func (h *hookRecorder) OnSessionSaved(s *SessionConfig) { h.saved = append(h.saved, s) }
func (h *hookRecorder) OnSessionDeleted(id, alias string) {
	h.deleted = append(h.deleted, id)
	h.aliases = append(h.aliases, alias)
}

func TestSchemaAndWAL(t *testing.T) {
	s := newStore(t)
	var mode string
	if err := s.db.QueryRow("PRAGMA journal_mode").Scan(&mode); err != nil {
		t.Fatal(err)
	}
	if mode != "wal" {
		t.Fatalf("journal_mode = %q, want wal", mode)
	}
	tables := map[string]bool{}
	rows, err := s.db.Query("SELECT name FROM sqlite_master WHERE type = 'table'")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		tables[name] = true
	}
	for _, want := range []string{"sessions", "mcp_config", "appearance", "host_notes", "mcp_audit", "snippets", "history"} {
		if !tables[want] {
			t.Fatalf("缺表 %s，现有 %v", want, tables)
		}
	}
	indexes := map[string]bool{}
	rows2, err := s.db.Query("SELECT name FROM sqlite_master WHERE type = 'index'")
	if err != nil {
		t.Fatal(err)
	}
	defer rows2.Close()
	for rows2.Next() {
		var name string
		if err := rows2.Scan(&name); err != nil {
			t.Fatal(err)
		}
		indexes[name] = true
	}
	if !indexes["sessions_public_id"] || !indexes["sessions_config_host"] {
		t.Fatalf("缺索引，现有 %v", indexes)
	}
	// 抽查 sessions 列（与 Electron 版逐一对应）
	cols := map[string]bool{}
	rows3, err := s.db.Query("SELECT name FROM pragma_table_info('sessions')")
	if err != nil {
		t.Fatal(err)
	}
	defer rows3.Close()
	for rows3.Next() {
		var name string
		if err := rows3.Scan(&name); err != nil {
			t.Fatal(err)
		}
		cols[name] = true
	}
	for _, want := range []string{"id", "public_id", "name", "group_name", "host", "port", "username",
		"remark", "secret_encrypted", "jumps", "ssh_options", "config_host", "forwards", "os", "created_at", "updated_at", "use_key"} {
		if !cols[want] {
			t.Fatalf("sessions 缺列 %s", want)
		}
	}
}

func TestSessionCRUD(t *testing.T) {
	s := newStore(t)
	hook := &hookRecorder{}
	s.AddSyncHook(hook)

	created, err := s.Create(&SessionInput{
		Name: "百度云服务器", Group: "生产", Host: "1.2.3.4", Port: 22, Username: "root",
		Remark: strPtr("主力机"), Secret: strPtr("p@ssw0rd"),
		Jumps: &[]SshHopInput{
			{Host: "10.0.0.1", Port: 2222, Username: "ops", Secret: strPtr("jump-pw")},
			{Host: "10.0.0.2", Port: 22, Username: "ops2", Secret: strPtr("jump2-pw")},
		},
		SshOptions: &SshConnectOptions{ReadyTimeoutMs: intP(15000), Family: 4},
		Forwards:   &[]ForwardRule{{Type: "local", ListenPort: 8080, TargetPort: 80}},
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if !strings.HasPrefix(created.PublicID, "conn-") || len(created.PublicID) != 13 {
		t.Fatalf("PublicID 格式不对: %q", created.PublicID)
	}
	if !created.HasSecret || len(created.Jumps) != 2 || !created.Jumps[0].HasSecret || !created.Jumps[1].HasSecret {
		t.Fatal("密文标志位不对")
	}
	if created.Jumps[0].Host != "10.0.0.1" || created.Jumps[0].Port != 2222 {
		t.Fatalf("跳板字段不对: %+v", created.Jumps)
	}
	if created.SshOptions == nil || created.SshOptions.ReadyTimeoutMs == nil || *created.SshOptions.ReadyTimeoutMs != 15000 {
		t.Fatalf("sshOptions 没存住: %+v", created.SshOptions)
	}
	if len(created.Forwards) != 1 || created.Forwards[0].ListenPort != 8080 {
		t.Fatalf("forwards 没存住: %+v", created.Forwards)
	}
	if secret, _ := s.GetSecret(created.ID); secret != "p@ssw0rd" {
		t.Fatalf("GetSecret = %q", secret)
	}
	if secrets, _ := s.GetJumpSecrets(created.ID); len(secrets) != 2 || secrets[0] != "jump-pw" || secrets[1] != "jump2-pw" {
		t.Fatalf("GetJumpSecrets = %q", secrets)
	}
	if len(hook.saved) != 1 {
		t.Fatalf("钩子应触发 1 次，实际 %d", len(hook.saved))
	}

	// 部分更新：Secret=nil 保留原密文；Forwards=nil 保留
	updated, err := s.Update(created.ID, &SessionInput{
		Name: "改名后", Group: "生产", Host: "1.2.3.4", Port: 22, Username: "root",
	})
	if err != nil {
		t.Fatalf("Update: %v", err)
	}
	if updated.Name != "改名后" || !updated.HasSecret || len(updated.Forwards) != 1 {
		t.Fatalf("部分更新语义不对: %+v", updated)
	}
	if secret, _ := s.GetSecret(created.ID); secret != "p@ssw0rd" {
		t.Fatalf("未提交的 secret 被清了: %q", secret)
	}
	// 空串清凭据；空结构清 sshOptions；空切片清 forwards
	updated, err = s.Update(created.ID, &SessionInput{
		Name: "改名后", Group: "生产", Host: "1.2.3.4", Port: 22, Username: "root",
		Secret: strPtr(""), SshOptions: &SshConnectOptions{}, Forwards: &[]ForwardRule{},
	})
	if err != nil {
		t.Fatalf("Update2: %v", err)
	}
	if updated.HasSecret || updated.SshOptions != nil || updated.Forwards != nil {
		t.Fatalf("清除语义不对: %+v", updated)
	}

	// 更新不存在的会话
	got, err := s.Update("no-such-id", &SessionInput{Name: "x"})
	if err != nil || got != nil {
		t.Fatalf("Update 不存在应返回 (nil,nil)，实际 %v %v", got, err)
	}

	// 复制：密文原样带过去
	secret := "copy-me"
	dup, err := s.Duplicate(created.ID)
	if err != nil || dup == nil {
		t.Fatalf("Duplicate: %v", err)
	}
	if dup.Name != "改名后 副本" {
		t.Fatalf("副本名 = %q", dup.Name)
	}
	dup2, _ := s.Duplicate(created.ID)
	if dup2.Name != "改名后 副本 2" {
		t.Fatalf("第二个副本名 = %q", dup2.Name)
	}
	if _, err := s.Update(created.ID, &SessionInput{
		Name: "改名后", Group: "生产", Host: "h", Port: 22, Username: "u", Secret: &secret,
	}); err != nil {
		t.Fatal(err)
	}
	dup3, _ := s.Duplicate(created.ID)
	if got, _ := s.GetSecret(dup3.ID); got != "copy-me" {
		t.Fatalf("副本凭据丢了: %q", got)
	}

	// SetOs
	if err := s.SetOs(created.ID, "debian"); err != nil {
		t.Fatal(err)
	}
	back, _ := s.Get(created.ID)
	if back.Os == nil || *back.Os != "debian" {
		t.Fatalf("os 没存住: %+v", back.Os)
	}

	// 删除 + 钩子
	if err := s.SetConfigHost(created.ID, "my-alias"); err != nil {
		t.Fatal(err)
	}
	ok, err := s.Delete(created.ID)
	if err != nil || !ok {
		t.Fatalf("Delete: %v %v", ok, err)
	}
	if len(hook.deleted) != 1 || hook.aliases[0] != "my-alias" {
		t.Fatalf("删除钩子不对: %+v", hook)
	}
	ok, _ = s.Delete(created.ID)
	if ok {
		t.Fatal("重复删除应返回 false")
	}
}

func TestJumpSecretsLifecycle(t *testing.T) {
	s := newStore(t)
	created, err := s.Create(&SessionInput{
		Name: "multi", Host: "target", Port: 22, Username: "root",
		Jumps: &[]SshHopInput{
			{Host: "j1", Port: 22, Username: "ops", Secret: strPtr("jump-pw")},
			{Host: "j2", Port: 2222, Username: "deploy", Secret: strPtr("jump2-pw")},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	reordered, err := s.Update(created.ID, &SessionInput{
		Name: "multi", Host: "target", Port: 22, Username: "root",
		Jumps: &[]SshHopInput{
			{Host: "j2", Port: 2222, Username: "deploy"},
			{Host: "j1", Port: 22, Username: "ops"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(reordered.Jumps) != 2 || reordered.Jumps[0].Host != "j2" || reordered.Jumps[1].Host != "j1" {
		t.Fatalf("排序后跳板不对: %+v", reordered.Jumps)
	}
	secrets, err := s.GetJumpSecrets(created.ID)
	if err != nil || len(secrets) != 2 || secrets[0] != "jump2-pw" || secrets[1] != "jump-pw" {
		t.Fatalf("排序后密码错配: %q %v", secrets, err)
	}

	changed, err := s.Update(created.ID, &SessionInput{
		Name: "multi", Host: "target", Port: 22, Username: "root",
		Jumps: &[]SshHopInput{
			{Host: "j1", Port: 22, Username: "ops"},
			{Host: "new", Port: 22, Username: "deploy"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !changed.Jumps[0].HasSecret || changed.Jumps[1].HasSecret {
		t.Fatalf("修改地址后不应继承密码: %+v", changed.Jumps)
	}

	removed, err := s.Update(created.ID, &SessionInput{
		Name: "multi", Host: "target", Port: 22, Username: "root",
		Jumps: &[]SshHopInput{{Host: "j1", Port: 22, Username: "ops"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(removed.Jumps) != 1 || !removed.Jumps[0].HasSecret {
		t.Fatalf("删除后剩余密码不对: %+v", removed.Jumps)
	}
	dup, err := s.Duplicate(created.ID)
	if err != nil {
		t.Fatal(err)
	}
	secrets, err = s.GetJumpSecrets(dup.ID)
	if err != nil || len(secrets) != 1 || secrets[0] != "jump-pw" {
		t.Fatalf("复制后密码不对: %q %v", secrets, err)
	}

	var raw string
	if err := s.db.QueryRow("SELECT jumps FROM sessions WHERE id = ?", created.ID).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(raw, "jump-pw") || strings.Contains(raw, "jump2-pw") {
		t.Fatalf("跳板密码以明文落盘: %s", raw)
	}
}

func TestJumpSourceIDAndSync(t *testing.T) {
	s := newStore(t)
	hook := &hookRecorder{}
	s.AddSyncHook(hook)

	src, err := s.Create(&SessionInput{
		Name: "bastion", Host: "10.0.0.1", Port: 22, Username: "ops", Secret: strPtr("pw1"),
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := s.Create(&SessionInput{
		Name: "target", Host: "10.0.0.2", Port: 22, Username: "root",
		Jumps: &[]SshHopInput{
			{Host: src.Host, Port: src.Port, Username: src.Username, Secret: strPtr("pw1"), SourceID: strPtr(src.ID)},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(target.Jumps) != 1 || target.Jumps[0].SourceID != src.ID {
		t.Fatalf("Create 未保留 SourceID: %+v", target.Jumps)
	}

	got, err := s.Get(target.ID)
	if err != nil || len(got.Jumps) != 1 || got.Jumps[0].SourceID != src.ID {
		t.Fatalf("Get 未保留 SourceID: %+v err=%v", got, err)
	}

	dup, err := s.Duplicate(target.ID)
	if err != nil || len(dup.Jumps) != 1 || dup.Jumps[0].SourceID != src.ID {
		t.Fatalf("Duplicate 未保留 SourceID: %+v err=%v", dup, err)
	}

	// SourceID 为 nil 时保留原关联
	kept, err := s.Update(target.ID, &SessionInput{
		Name: target.Name, Host: target.Host, Port: target.Port, Username: target.Username,
		Jumps: &[]SshHopInput{{Host: src.Host, Port: src.Port, Username: src.Username}},
	})
	if err != nil || len(kept.Jumps) != 1 || kept.Jumps[0].SourceID != src.ID {
		t.Fatalf("Update(SourceID=nil) 应保留 SourceID: %+v err=%v", kept, err)
	}

	// ApplySshConfig 也应保留 SourceID
	if err := s.ApplySshConfig(target.ID, SshConfigApply{
		HostName: target.Host, Port: target.Port, Username: target.Username,
		Jumps: []SshHop{{Host: src.Host, Port: src.Port, Username: src.Username}},
	}); err != nil {
		t.Fatal(err)
	}
	afterApply, err := s.Get(target.ID)
	if err != nil || len(afterApply.Jumps) != 1 || afterApply.Jumps[0].SourceID != src.ID {
		t.Fatalf("ApplySshConfig 应保留 SourceID: %+v err=%v", afterApply, err)
	}

	// 更新源主机（地址、端口、用户、密码）应同步到所有引用它的跳板，并触发 OnSessionSaved
	hook.saved = nil
	if _, err := s.Update(src.ID, &SessionInput{
		Name: src.Name, Host: "10.0.0.9", Port: 2222, Username: "admin", Secret: strPtr("pw2"),
	}); err != nil {
		t.Fatal(err)
	}
	synced, err := s.Get(target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(synced.Jumps) != 1 || synced.Jumps[0].Host != "10.0.0.9" || synced.Jumps[0].Port != 2222 ||
		synced.Jumps[0].Username != "admin" || !synced.Jumps[0].HasSecret || synced.Jumps[0].SourceID != src.ID {
		t.Fatalf("源主机修改后未同步: %+v", synced.Jumps)
	}
	secrets, err := s.GetJumpSecrets(target.ID)
	if err != nil || len(secrets) != 1 || secrets[0] != "pw2" {
		t.Fatalf("源主机修改后密码未同步: %q err=%v", secrets, err)
	}
	syncedIDs := map[string]bool{}
	for _, saved := range hook.saved {
		syncedIDs[saved.ID] = true
	}
	if !syncedIDs[target.ID] || !syncedIDs[dup.ID] {
		t.Fatalf("源主机修改后未触发引用会话的 OnSessionSaved: %+v", syncedIDs)
	}

	// 源主机改用密钥登录后，引用跳板应同步为 UseKey=true 且清掉跳板密码
	useKeyTrue := true
	if _, err := s.Update(src.ID, &SessionInput{
		Name: src.Name, Host: "10.0.0.9", Port: 2222, Username: "admin", UseKey: &useKeyTrue,
	}); err != nil {
		t.Fatal(err)
	}
	syncedKey, err := s.Get(target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(syncedKey.Jumps) != 1 || !syncedKey.Jumps[0].UseKey || syncedKey.Jumps[0].HasSecret || syncedKey.Jumps[0].SourceID != src.ID {
		t.Fatalf("源主机切换密钥后未同步: %+v", syncedKey.Jumps)
	}

	// 源主机切回密码登录后，恢复使用源主机已保存的密码
	useKeyFalse := false
	if _, err := s.Update(src.ID, &SessionInput{
		Name: src.Name, Host: "10.0.0.9", Port: 2222, Username: "admin", UseKey: &useKeyFalse,
	}); err != nil {
		t.Fatal(err)
	}
	syncedPwd, err := s.Get(target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(syncedPwd.Jumps) != 1 || syncedPwd.Jumps[0].UseKey || !syncedPwd.Jumps[0].HasSecret {
		t.Fatalf("源主机切回密码后未同步: %+v", syncedPwd.Jumps)
	}
	secrets, err = s.GetJumpSecrets(target.ID)
	if err != nil || len(secrets) != 1 || secrets[0] != "pw2" {
		t.Fatalf("源主机切回密码后未恢复密码: %q err=%v", secrets, err)
	}

	// 删除源主机不应破坏引用会话里的跳板快照
	if ok, err := s.Delete(src.ID); err != nil || !ok {
		t.Fatalf("Delete src: ok=%v err=%v", ok, err)
	}
	afterDelete, err := s.Get(target.ID)
	if err != nil || len(afterDelete.Jumps) != 1 || afterDelete.Jumps[0].Host != "10.0.0.9" ||
		afterDelete.Jumps[0].Port != 2222 || afterDelete.Jumps[0].Username != "admin" {
		t.Fatalf("删除源主机后跳板快照受损: %+v err=%v", afterDelete, err)
	}
	secrets, err = s.GetJumpSecrets(target.ID)
	if err != nil || len(secrets) != 1 || secrets[0] != "pw2" {
		t.Fatalf("删除源主机后跳板密码受损: %q err=%v", secrets, err)
	}

	// SourceID 为空字符串时清除关联
	cleared, err := s.Update(target.ID, &SessionInput{
		Name: target.Name, Host: target.Host, Port: target.Port, Username: target.Username,
		Jumps: &[]SshHopInput{{Host: "10.0.0.9", Port: 2222, Username: "admin", SourceID: strPtr("")}},
	})
	if err != nil || len(cleared.Jumps) != 1 || cleared.Jumps[0].SourceID != "" {
		t.Fatalf("Update(SourceID=\"\") 应清除 SourceID: %+v err=%v", cleared, err)
	}
}

func TestPublicIDUnique(t *testing.T) {
	s := newStore(t)
	seen := map[string]bool{}
	for i := 0; i < 50; i++ {
		c, err := s.Create(&SessionInput{Name: "s", Group: "", Host: "h", Port: 22, Username: "u"})
		if err != nil {
			t.Fatal(err)
		}
		if seen[c.PublicID] {
			t.Fatalf("PublicID 重复: %s", c.PublicID)
		}
		seen[c.PublicID] = true
	}
	list, err := s.List()
	if err != nil || len(list) != 50 {
		t.Fatalf("List: %v %d", err, len(list))
	}
}

func TestReorderSessions(t *testing.T) {
	s := newStore(t)
	mk := func(name string) *SessionConfig {
		t.Helper()
		created, err := s.Create(&SessionInput{Name: name, Host: "h", Port: 22, Username: "u"})
		if err != nil {
			t.Fatal(err)
		}
		return created
	}
	a := mk("a")
	b := mk("b")
	c := mk("c")
	if err := s.Reorder([]string{c.ID, a.ID, b.ID}); err != nil {
		t.Fatal(err)
	}
	list, err := s.List()
	if err != nil {
		t.Fatal(err)
	}
	if list[0].ID != c.ID || list[1].ID != a.ID || list[2].ID != b.ID {
		t.Fatalf("order: %s %s %s", list[0].Name, list[1].Name, list[2].Name)
	}
	d := mk("d")
	list, err = s.List()
	if err != nil {
		t.Fatal(err)
	}
	if list[len(list)-1].ID != d.ID {
		t.Fatalf("new host landed at %s", list[len(list)-1].Name)
	}
}

func TestHostNotes(t *testing.T) {
	s := newStore(t)
	notes, err := s.SetHostNote("[FE80::1] ", "  跳板机  ")
	if err != nil {
		t.Fatal(err)
	}
	if notes["fe80::1"] != "跳板机" {
		t.Fatalf("host key 归一化不对: %+v", notes)
	}
	// 覆盖
	if _, err := s.SetHostNote("fe80::1", "新备注"); err != nil {
		t.Fatal(err)
	}
	notes, _ = s.ListHostNotes()
	if notes["fe80::1"] != "新备注" {
		t.Fatalf("覆盖失败: %+v", notes)
	}
	// 超长截断到 80
	long := strings.Repeat("长", 100)
	notes, _ = s.SetHostNote("a", long)
	if len([]rune(notes["a"])) != 80 {
		t.Fatalf("截断不对: %d", len([]rune(notes["a"])))
	}
	// 空备注删除
	notes, _ = s.SetHostNote("a", "")
	if _, ok := notes["a"]; ok {
		t.Fatal("空备注应删除")
	}
}

func TestAppearance(t *testing.T) {
	s := newStore(t)
	def, err := s.GetAppearance()
	if err != nil {
		t.Fatal(err)
	}
	if def != DefaultAppearance {
		t.Fatalf("默认外观 = %+v", def)
	}
	saved, err := s.SaveAppearance(Appearance{
		Theme: "dracula", TerminalFont: " Consolas ", TerminalSize: 16,
	})
	if err != nil {
		t.Fatal(err)
	}
	if saved.TerminalFont != "Consolas" || saved.TerminalSize != 16 {
		t.Fatalf("保存结果 = %+v", saved)
	}
	back, _ := s.GetAppearance()
	if back.Theme != "dracula" || back.TerminalSize != 16 {
		t.Fatalf("读回 = %+v", back)
	}
	// 废弃 id 映射 + 非法字号回落
	weird, _ := s.SaveAppearance(Appearance{Theme: "dark", TerminalFont: "x", TerminalSize: 99})
	if weird.Theme != "termius-dark" || weird.TerminalSize != 14 {
		t.Fatalf("回落不对: %+v", weird)
	}
	unknown, _ := s.SaveAppearance(Appearance{Theme: "不存在的主题"})
	if unknown.Theme != "termius-dark" {
		t.Fatalf("未知主题应回落深色: %+v", unknown)
	}
}

func TestDropExperimentalScreenshotColumn(t *testing.T) {
	dir := t.TempDir()
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(dir, "termpilot.db")))
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`CREATE TABLE appearance (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		theme TEXT,
		terminal_font TEXT,
		terminal_size INTEGER,
		experimental_screenshot INTEGER NOT NULL DEFAULT 0
	)`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(
		`INSERT INTO appearance (id, theme, terminal_font, terminal_size, experimental_screenshot)
		 VALUES (1, 'dracula', 'Consolas', 16, 1)`,
	); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	s, err := Open(dir, fakeCipher{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })

	got, err := s.GetAppearance()
	if err != nil {
		t.Fatal(err)
	}
	if got.Theme != "dracula" || got.TerminalFont != "Consolas" || got.TerminalSize != 16 {
		t.Fatalf("旧外观应保留: %+v", got)
	}
	var name string
	err = s.db.QueryRow(
		"SELECT name FROM pragma_table_info('appearance') WHERE name = 'experimental_screenshot'",
	).Scan(&name)
	if err != sql.ErrNoRows {
		t.Fatalf("废弃列应已删除, name=%q err=%v", name, err)
	}
}

func TestSnippets(t *testing.T) {
	s := newStore(t)
	a, err := s.CreateSnippet(" 列表 ", "ls -la")
	if err != nil {
		t.Fatal(err)
	}
	if a.Name != "列表" {
		t.Fatalf("name 应 trim: %q", a.Name)
	}
	if _, err := s.CreateSnippet("", "pwd"); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateSnippet(a.ID, "改名", "ls -lah"); err != nil {
		t.Fatal(err)
	}
	list, _ := s.ListSnippets()
	if len(list) != 2 || list[0].Name != "改名" || list[0].Command != "ls -lah" {
		t.Fatalf("列表不对: %+v", list)
	}
	if err := s.DeleteSnippet(a.ID); err != nil {
		t.Fatal(err)
	}
	list, _ = s.ListSnippets()
	if len(list) != 1 {
		t.Fatalf("删除后应剩 1 条: %+v", list)
	}
}

func TestHistory(t *testing.T) {
	s := newStore(t)
	// 太短的命令不记
	if ok, _ := s.AppendHistory("term-1", "x"); ok {
		t.Fatal("单字符不应入库")
	}
	if ok, _ := s.AppendHistory("term-1", "ls -la"); !ok {
		t.Fatal("应写入")
	}
	// 连续重复不记
	if ok, _ := s.AppendHistory("term-1", "ls -la"); ok {
		t.Fatal("连续重复不应入库")
	}
	if ok, _ := s.AppendHistory("term-1", "pwd"); !ok {
		t.Fatal("应写入")
	}
	// 非连续重复可以记
	if ok, _ := s.AppendHistory("term-1", "ls -la"); !ok {
		t.Fatal("非连续重复应写入")
	}
	list, _ := s.ListHistory("term-1")
	if len(list) != 3 || list[0].Command != "ls -la" || list[2].Command != "ls -la" {
		t.Fatalf("顺序（新→旧）不对: %+v", list)
	}
	// 按终端隔离
	if ok, _ := s.AppendHistory("term-2", "echo hi"); !ok {
		t.Fatal()
	}
	list2, _ := s.ListHistory("term-2")
	if len(list2) != 1 {
		t.Fatalf("term-2 应只有 1 条: %+v", list2)
	}
	// 只留最近 200 条
	for i := 0; i < 205; i++ {
		if _, err := s.AppendHistory("term-3", strings.Repeat("a", 2)+strings.Repeat("b", i%3)+string(rune('a'+i%26))+strings.Repeat("c", i%7)); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err := s.db.QueryRow("SELECT COUNT(*) FROM history WHERE term_id = 'term-3'").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count > 200 {
		t.Fatalf("历史应封顶 200，实际 %d", count)
	}
	if err := s.ClearHistory("term-1"); err != nil {
		t.Fatal(err)
	}
	list, _ = s.ListHistory("term-1")
	if len(list) != 0 {
		t.Fatalf("清空失败: %+v", list)
	}
}

func TestMcpSettings(t *testing.T) {
	s := newStore(t)
	var written []McpSettings
	s.SetMcpSettingsWriter(func(m McpSettings) error {
		written = append(written, m)
		return nil
	})
	got, err := s.GetMcpSettings()
	if err != nil {
		t.Fatal(err)
	}
	if got.Enabled || got.Port != MCPDefaultPort || got.Host != MCPHost || !got.ConfirmDangerous || !got.ShowTerminalMenu {
		t.Fatalf("默认 MCP 配置不对: %+v", got)
	}
	if len(got.Token) != 32 {
		t.Fatalf("令牌应是 24 字节 base64url = 32 字符，实际 %d", len(got.Token))
	}
	if len(written) != 1 {
		t.Fatalf("mcp.json 钩子应触发一次，实际 %d", len(written))
	}
	// 再取一次：令牌稳定
	again, _ := s.GetMcpSettings()
	if again.Token != got.Token {
		t.Fatal("令牌不应变化")
	}
	// 校验
	if _, err := s.SaveMcpSettings(&McpSettingsInput{Port: 70000, Token: strings.Repeat("a", 16)}); err == nil ||
		!strings.Contains(err.Error(), "端口需要在 1–65535") {
		t.Fatalf("端口校验: %v", err)
	}
	if _, err := s.SaveMcpSettings(&McpSettingsInput{Port: 3927, Token: "short"}); err == nil ||
		!strings.Contains(err.Error(), "令牌至少 16 位") {
		t.Fatalf("令牌校验: %v", err)
	}
	newToken := strings.Repeat("b", 24)
	saved, err := s.SaveMcpSettings(&McpSettingsInput{Enabled: true, Port: 4000, Token: newToken, ConfirmDangerous: false})
	if err != nil {
		t.Fatal(err)
	}
	if !saved.Enabled || saved.Port != 4000 || saved.Token != newToken || saved.ConfirmDangerous || saved.ShowTerminalMenu {
		t.Fatalf("保存结果不对: %+v", saved)
	}

	// 审计
	for i := 0; i < 45; i++ {
		if err := s.AppendAudit("term_exec", i%2 == 0, strings.Repeat("d", i)); err != nil {
			t.Fatal(err)
		}
	}
	audit, err := s.ListAudit(0)
	if err != nil {
		t.Fatal(err)
	}
	if len(audit) != 40 {
		t.Fatalf("默认 limit 40，实际 %d", len(audit))
	}
	if audit[0].Detail != strings.Repeat("d", 44) {
		t.Fatal("审计应按 id 倒序（最新在前）")
	}
	// detail 截断 500
	if err := s.AppendAudit("tool", true, strings.Repeat("x", 600)); err != nil {
		t.Fatal(err)
	}
	audit, _ = s.ListAudit(1)
	if len([]rune(audit[0].Detail)) != 500 {
		t.Fatalf("detail 截断不对: %d", len([]rune(audit[0].Detail)))
	}
}

func TestNoCipher(t *testing.T) {
	s, err := Open(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, err := s.Create(&SessionInput{
		Name: "x", Group: "", Host: "h", Port: 22, Username: "u", Secret: strPtr("pw"),
	}); err == nil || !strings.Contains(err.Error(), "系统钥匙串不可用") {
		t.Fatalf("无 cipher 时应拒绝存凭据: %v", err)
	}
}

func TestReopenPersists(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir, fakeCipher{})
	if err != nil {
		t.Fatal(err)
	}
	c, err := s.Create(&SessionInput{
		Name: "持久", Group: "", Host: "h", Port: 22, Username: "u", Secret: strPtr("pw1"),
	})
	if err != nil {
		t.Fatal(err)
	}
	s.Close()

	s2, err := Open(dir, fakeCipher{})
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	back, err := s2.Get(c.ID)
	if err != nil || back == nil {
		t.Fatalf("重开后读不到: %v", err)
	}
	if secret, _ := s2.GetSecret(c.ID); secret != "pw1" {
		t.Fatalf("重开后密文解不开: %q", secret)
	}
}

func TestUseKeySession(t *testing.T) {
	s := newStore(t)
	on := true
	created, err := s.Create(&SessionInput{
		Name: "密钥机", Group: "", Host: "10.0.0.8", Port: 22, Username: "deploy", UseKey: &on,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !created.UseKey || created.HasSecret {
		t.Fatalf("创建后 useKey=%v hasSecret=%v", created.UseKey, created.HasSecret)
	}
	dup, err := s.Duplicate(created.ID)
	if err != nil || dup == nil || !dup.UseKey {
		t.Fatalf("复制应带上密钥登录: %+v %v", dup, err)
	}
	kept, err := s.Update(created.ID, &SessionInput{
		Name: "密钥机", Group: "", Host: "10.0.0.8", Port: 22, Username: "deploy",
	})
	if err != nil || !kept.UseKey {
		t.Fatalf("未提交的登录方式被清了: %+v %v", kept, err)
	}
	off := false
	switched, err := s.Update(created.ID, &SessionInput{
		Name: "密钥机", Group: "", Host: "10.0.0.8", Port: 22, Username: "deploy",
		UseKey: &off, Secret: strPtr("pw"),
	})
	if err != nil || switched.UseKey || !switched.HasSecret {
		t.Fatalf("改回密码不对: %+v %v", switched, err)
	}
}

func TestJumpUseKeyRoundTrip(t *testing.T) {
	s := newStore(t)
	on := true
	created, err := s.Create(&SessionInput{
		Name: "跳板密钥", Group: "", Host: "10.0.0.8", Port: 22, Username: "root", Secret: strPtr("pw"),
		Jumps: &[]SshHopInput{
			{Host: "j1", Port: 22, Username: "ops", UseKey: &on},
		},
	})
	if err != nil || len(created.Jumps) != 1 || !created.Jumps[0].UseKey || created.Jumps[0].HasSecret {
		t.Fatalf("创建: %+v %v", created, err)
	}
	kept, err := s.Update(created.ID, &SessionInput{
		Name: "跳板密钥", Group: "", Host: "10.0.0.8", Port: 22, Username: "root",
		Jumps: &[]SshHopInput{{Host: "j1", Port: 22, Username: "ops"}},
	})
	if err != nil || len(kept.Jumps) != 1 || !kept.Jumps[0].UseKey {
		t.Fatalf("未提交的登录方式被清了: %+v %v", kept, err)
	}
	off := false
	switched, err := s.Update(created.ID, &SessionInput{
		Name: "跳板密钥", Group: "", Host: "10.0.0.8", Port: 22, Username: "root",
		Jumps: &[]SshHopInput{{Host: "j1", Port: 22, Username: "ops", UseKey: &off, Secret: strPtr("jump")}},
	})
	if err != nil || switched.Jumps[0].UseKey || !switched.Jumps[0].HasSecret {
		t.Fatalf("改回密码不对: %+v %v", switched, err)
	}
}
