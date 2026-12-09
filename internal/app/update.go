package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	updateRepo        = "1126zk/termpilot"
	updateAPILatest   = "https://api.github.com/repos/" + updateRepo + "/releases/latest"
	updateWebLatest   = "https://github.com/" + updateRepo + "/releases/latest"
	updateHTTPTimeout = 10 * time.Second
)

// UpdateInfo 版本检查结果。
type UpdateInfo struct {
	Current     string `json:"current"`
	Latest      string `json:"latest"`
	HasUpdate   bool   `json:"hasUpdate"`
	URL         string `json:"url"`
	Notes       string `json:"notes,omitempty"`
	PublishedAt string `json:"publishedAt,omitempty"`
}

type githubReleaseResp struct {
	TagName     string `json:"tag_name"`
	HTMLURL     string `json:"html_url"`
	Body        string `json:"body"`
	PublishedAt string `json:"published_at"`
}

func (a *App) hAppCheckUpdate(_ []interface{}) (interface{}, error) {
	ctx, cancel := context.WithTimeout(context.Background(), updateHTTPTimeout)
	defer cancel()
	client := &http.Client{Timeout: updateHTTPTimeout}
	return checkLatestRelease(ctx, client, updateAPILatest, updateWebLatest, appVersion)
}

// checkLatestRelease 先查 GitHub Releases API；命中匿名限流（403/429）时回退读取
// /releases/latest 的 302 重定向目标解析最新 tag，避免无 token 场景偶发失败。
func checkLatestRelease(ctx context.Context, client *http.Client, apiURL, webURL, current string) (UpdateInfo, error) {
	cur := cleanVersion(current)
	ua := "TermPilot"
	if cur != "" {
		ua = "TermPilot/" + cur
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiURL, nil)
	if err != nil {
		return UpdateInfo{}, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", ua)

	resp, err := client.Do(req)
	if err != nil {
		return UpdateInfo{}, fmt.Errorf("无法连接 GitHub：%w", err)
	}
	defer resp.Body.Close()

	switch resp.StatusCode {
	case http.StatusOK:
		var rel githubReleaseResp
		if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&rel); err != nil {
			return UpdateInfo{}, fmt.Errorf("解析版本信息失败：%w", err)
		}
		latest := cleanVersion(rel.TagName)
		if latest == "" {
			return UpdateInfo{}, errors.New("未解析到版本号")
		}
		link := strings.TrimSpace(rel.HTMLURL)
		if link == "" {
			link = webURL
		}
		return UpdateInfo{
			Current:     cur,
			Latest:      latest,
			HasUpdate:   isNewerVersion(latest, cur),
			URL:         link,
			Notes:       strings.TrimSpace(rel.Body),
			PublishedAt: strings.TrimSpace(rel.PublishedAt),
		}, nil

	case http.StatusNotFound:
		return UpdateInfo{
			Current:   cur,
			Latest:    cur,
			HasUpdate: false,
			URL:       webURL,
		}, nil

	case http.StatusForbidden, http.StatusTooManyRequests:
		return checkLatestViaRedirect(ctx, client.Transport, webURL, cur, ua)

	default:
		return UpdateInfo{}, fmt.Errorf("检查更新失败（HTTP %d）", resp.StatusCode)
	}
}

func checkLatestViaRedirect(ctx context.Context, transport http.RoundTripper, webURL, current, ua string) (UpdateInfo, error) {
	noRedirect := &http.Client{
		Transport: transport,
		Timeout:   updateHTTPTimeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, webURL, nil)
	if err != nil {
		return UpdateInfo{}, err
	}
	req.Header.Set("User-Agent", ua)
	resp, err := noRedirect.Do(req)
	if err != nil {
		return UpdateInfo{}, fmt.Errorf("无法连接 GitHub：%w", err)
	}
	defer resp.Body.Close()

	loc := strings.TrimSpace(resp.Header.Get("Location"))
	if loc == "" {
		return UpdateInfo{}, fmt.Errorf("检查更新失败（HTTP %d）", resp.StatusCode)
	}
	resolved := loc
	if base, err := url.Parse(webURL); err == nil {
		if target, err := base.Parse(loc); err == nil {
			resolved = target.String()
		}
	}
	const marker = "/releases/tag/"
	idx := strings.LastIndex(resolved, marker)
	if idx < 0 {
		return UpdateInfo{
			Current:   current,
			Latest:    current,
			HasUpdate: false,
			URL:       webURL,
		}, nil
	}
	tag := resolved[idx+len(marker):]
	if q := strings.IndexAny(tag, "?#/"); q >= 0 {
		tag = tag[:q]
	}
	latest := cleanVersion(tag)
	if latest == "" {
		return UpdateInfo{}, errors.New("未解析到版本号")
	}
	return UpdateInfo{
		Current:   current,
		Latest:    latest,
		HasUpdate: isNewerVersion(latest, current),
		URL:       resolved,
	}, nil
}

func cleanVersion(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "v")
	s = strings.TrimPrefix(s, "V")
	return s
}

// isNewerVersion 按语义化版本号比较 latest 是否严格高于 current。
func isNewerVersion(latest, current string) bool {
	lNums, lPre, okL := parseSemver(latest)
	cNums, cPre, okC := parseSemver(current)
	if !okL || !okC {
		return false
	}
	for i := 0; i < 3; i++ {
		if lNums[i] != cNums[i] {
			return lNums[i] > cNums[i]
		}
	}
	// 同主次修订号时，正式版高于预发布版；预发布版之间保守不判更新。
	return lPre == "" && cPre != ""
}

func parseSemver(raw string) ([3]int, string, bool) {
	var nums [3]int
	s := cleanVersion(raw)
	if s == "" {
		return nums, "", false
	}
	if plus := strings.IndexByte(s, '+'); plus >= 0 {
		s = s[:plus]
	}
	pre := ""
	if dash := strings.IndexByte(s, '-'); dash >= 0 {
		pre = s[dash+1:]
		s = s[:dash]
	}
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return nums, "", false
	}
	for i, part := range parts {
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 {
			return nums, "", false
		}
		nums[i] = n
	}
	return nums, pre, true
}
