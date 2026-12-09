package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestIsNewerVersion(t *testing.T) {
	cases := []struct {
		latest  string
		current string
		want    bool
	}{
		{"v1.12.0", "1.11.0", true},
		{"1.10.0", "1.9.0", true},
		{"2.0.0", "1.99.99", true},
		{"1.11.1", "1.11.0", true},
		{"1.11.0", "1.11.0", false},
		{"1.10.9", "1.11.0", false},
		{"1.11.0", "1.11.0-beta.1", true},
		{"1.11.0-beta.2", "1.11.0", false},
		{"1.11.0", "", false},
		{"invalid", "1.11.0", false},
	}
	for _, tc := range cases {
		if got := isNewerVersion(tc.latest, tc.current); got != tc.want {
			t.Errorf("isNewerVersion(%q, %q) = %v, want %v", tc.latest, tc.current, got, tc.want)
		}
	}
}

func TestCheckLatestReleaseAPI(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"tag_name": "v1.12.0",
			"html_url": "https://github.com/1126zk/termpilot/releases/tag/v1.12.0",
			"body": "## 更新内容\n- 支持终端录屏",
			"published_at": "2026-12-09T10:00:00Z"
		}`))
	}))
	defer srv.Close()

	info, err := checkLatestRelease(context.Background(), srv.Client(), srv.URL, srv.URL, "1.11.0")
	if err != nil {
		t.Fatal(err)
	}
	if !info.HasUpdate || info.Latest != "1.12.0" || info.Current != "1.11.0" {
		t.Fatalf("unexpected info: %+v", info)
	}
	if info.Notes == "" || info.URL != "https://github.com/1126zk/termpilot/releases/tag/v1.12.0" {
		t.Fatalf("missing notes/url: %+v", info)
	}
}

func TestCheckLatestReleaseRateLimitFallback(t *testing.T) {
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api":
			w.WriteHeader(http.StatusForbidden)
		case "/latest":
			w.Header().Set("Location", srv.URL+"/releases/tag/v1.13.0")
			w.WriteHeader(http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	info, err := checkLatestRelease(context.Background(), srv.Client(), srv.URL+"/api", srv.URL+"/latest", "1.11.0")
	if err != nil {
		t.Fatal(err)
	}
	if !info.HasUpdate || info.Latest != "1.13.0" {
		t.Fatalf("fallback failed: %+v", info)
	}
	if info.URL != srv.URL+"/releases/tag/v1.13.0" {
		t.Fatalf("fallback url: %q", info.URL)
	}
}
