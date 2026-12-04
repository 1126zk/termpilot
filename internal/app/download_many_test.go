package app

import (
	"testing"

	"termpilot/internal/sftpx"
)

func TestResolveDownloadTargets(t *testing.T) {
	files := []sftpx.RemoteFile{
		{Name: "config.json", Path: "/etc/a/config.json", Kind: sftpx.KindFile},
		{Name: "config.json", Path: "/etc/b/config.json", Kind: sftpx.KindFile},
		{Name: "readme.md", Path: "/etc/a/readme.md", Kind: sftpx.KindFile},
		{Name: "sub", Path: "/etc/sub", Kind: sftpx.KindDir},
		{Name: "inner.txt", Path: "/etc/sub/inner.txt", Kind: sftpx.KindFile},
		{Name: "readme.md", Path: "/etc/a/readme.md", Kind: sftpx.KindFile}, // 重复项
	}
	got := resolveDownloadTargets(files)
	if len(got) != 4 {
		t.Fatalf("want 4 targets after dedup+prune, got %d: %+v", len(got), got)
	}
	wantNames := []string{
		"etc_a_config.json",
		"etc_b_config.json",
		"readme.md",
		"sub",
	}
	for i, want := range wantNames {
		if got[i].saveName != want {
			t.Errorf("target[%d].saveName = %q, want %q", i, got[i].saveName, want)
		}
	}
}

func TestPathAsFilenameWindows(t *testing.T) {
	got := pathAsFilename(`C:\Users\demo\app\config.json`)
	want := "C_Users_demo_app_config.json"
	if got != want {
		t.Fatalf("pathAsFilename = %q, want %q", got, want)
	}
}
