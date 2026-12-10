package sshx

import (
	"context"
	"errors"
	"math"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSSHConnectionKeyAndNormalization(t *testing.T) {
	key, from, to, err := sshConnectionKey("100.64.0.3 58241 10.222.65.221 22\n")
	if err != nil {
		t.Fatal(err)
	}
	if key != "10.222.65.221:22 100.64.0.3:58241" || from != "100.64.0.3" || to != "10.222.65.221" {
		t.Fatalf("key=%q from=%q to=%q", key, from, to)
	}

	// IPv4-mapped IPv6 和网卡后缀应统一成纯 IPv4
	key, from, to, err = sshConnectionKey("::ffff:100.64.0.3 58241 ::ffff:10.222.65.221%eth0 22")
	if err != nil {
		t.Fatal(err)
	}
	if key != "10.222.65.221:22 100.64.0.3:58241" || from != "100.64.0.3" || to != "10.222.65.221" {
		t.Fatalf("mapped IPv4 key=%q from=%q to=%q", key, from, to)
	}

	// IPv6 压缩格式归一
	key, _, _, err = sshConnectionKey("2001:db8:0:0::1 58241 2001:db8::2 22")
	if err != nil {
		t.Fatal(err)
	}
	if key != "[2001:db8::2]:22 [2001:db8::1]:58241" {
		t.Fatalf("IPv6 key=%q", key)
	}

	if _, _, _, err := sshConnectionKey(""); err == nil {
		t.Fatal("空 SSH_CONNECTION 应报错")
	}

	cases := map[string]string{
		"10.222.65.221:22":          "10.222.65.221:22",
		"10.222.65.221%eth0:22":     "10.222.65.221:22",
		"[::ffff:10.222.65.221]:22": "10.222.65.221:22",
		"::ffff:10.222.65.221:22":   "10.222.65.221:22",
		"[2001:db8:0::2]:22":        "[2001:db8::2]:22",
		"2001:db8::2:22":            "[2001:db8::2]:22",
		"[fe80::1%eth0]:22":         "[fe80::1]:22",
	}
	for raw, want := range cases {
		if got := canonicalSocketAddress(raw); got != want {
			t.Fatalf("canonicalSocketAddress(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestParseCurrentTCPSnapshot(t *testing.T) {
	// 服务端双栈 sshd 输出 [::ffff:x.x.x.x]，且 state established 省掉了 ESTAB 列
	raw := "CONN 100.64.0.3 58241 10.222.65.221 22\n" +
		"0 0 [::ffff:10.222.65.221]:22 [::ffff:100.64.0.3]:58241\n" +
		"\t cubic rtt:36.5/2.4 minrtt:31.2 bytes_sent:46527 data_segs_out:735 retrans:0/12\n"
	snap, from, to, ok := parseCurrentTCPSnapshot(raw)
	if !ok {
		t.Fatalf("应匹配到双栈 IPv4-mapped socket")
	}
	if from != "100.64.0.3" || to != "10.222.65.221" {
		t.Fatalf("from=%q to=%q", from, to)
	}
	if !snap.hasSegments || snap.segments != 735 || snap.retrans != 12 || snap.minRTT != 31.2 {
		t.Fatalf("snap=%+v", snap)
	}

	// 老内核缺 data_segs_out 时 hasSegments 必须为 false
	oldKernel := "CONN 100.64.0.3 58241 10.222.65.221 22\n" +
		"ESTAB 0 0 10.222.65.221:22 100.64.0.3:58241\n" +
		"\t cubic rtt:20/1\n"
	snap, _, _, ok = parseCurrentTCPSnapshot(oldKernel)
	if !ok || snap.hasSegments {
		t.Fatalf("老内核应匹配 socket 但 hasSegments=false: ok=%v snap=%+v", ok, snap)
	}

	// 不带 -H 时 ss 会输出表头，必须被跳过
	withHeader := "CONN 100.64.0.3 58241 10.222.65.221 22\n" +
		"Recv-Q Send-Q Local Address:Port Peer Address:Port\n" +
		"0 0 10.222.65.221:22 100.64.0.3:58241\n" +
		"\t cubic rtt:20/1 data_segs_out:50 retrans:0/1\n"
	snap, _, _, ok = parseCurrentTCPSnapshot(withHeader)
	if !ok || snap.segments != 50 || snap.retrans != 1 {
		t.Fatalf("带表头的 ss 输出应正常解析: ok=%v snap=%+v", ok, snap)
	}
	if strings.Contains(singleSocketSSCommand, " -H ") {
		t.Fatal("ss 不应带 -H，老版 iproute2 不支持")
	}
}

func TestBuildNetworkReportStatsAndTCP(t *testing.T) {
	// 故意不排序：测试中位数、P95、min/max 和按时间顺序算的相邻抖动
	rtts := []float64{20, 30, 20, 40, 100}
	// 排序后: [20, 20, 30, 40, 100]
	// P50 = 30, P95 pos = 0.95*4 = 3.8 => 40 + 0.8*(100-40) = 88
	// 相邻差: |30-20|=10, |20-30|=10, |40-20|=20, |100-40|=60 => avg = 25
	before := &tcpSnap{id: "k", hasSegments: true, segments: 100, retrans: 2, minRTT: 18}
	after := &tcpSnap{id: "k", hasSegments: true, segments: 140, retrans: 5, minRTT: 17.5}

	report := buildNetworkReport(rtts, 5, 0, before, after, false, "1.1.1.1", "2.2.2.2", time.Now().Add(-2*time.Second))
	if report.LatencyMs != 30 || report.LatencyP95Ms != 88 || report.LatencyMinMs != 20 || report.LatencyMaxMs != 100 {
		t.Fatalf("latency stats=%+v", report)
	}
	if report.JitterMs != 25 {
		t.Fatalf("jitter=%v, want 25", report.JitterMs)
	}
	if !report.TcpAvailable || report.SampleSegments != 40 || report.SampleRetrans != 3 || report.TotalSegments != 140 || report.TotalRetrans != 5 || report.BaseLatencyMs != 17.5 {
		t.Fatalf("tcp stats=%+v", report)
	}

	// 计数倒退时应降级为 TcpAvailable=false，不影响主延迟报告
	rolled := &tcpSnap{id: "k", hasSegments: true, segments: 90, retrans: 1, minRTT: 17}
	report = buildNetworkReport(rtts, 5, 0, before, rolled, false, "1.1.1.1", "2.2.2.2", time.Now())
	if report.TcpAvailable || report.SampleSegments != 0 || report.LatencyMs != 30 {
		t.Fatalf("counter rollback should disable TCP stats only: %+v", report)
	}

	// 无 ss（非 Linux / 跳板）时仍给出完整延迟报告
	report = buildNetworkReport([]float64{42.126}, 1, 0, nil, nil, true, "", "", time.Now())
	if report.TcpAvailable || !report.ViaJump || report.LatencyMs != 42.13 || report.JitterMs != -1 {
		t.Fatalf("single sample without tcp: %+v", report)
	}
}

func TestRunNetworkProbesNormalAndTimeout(t *testing.T) {
	// 1. 正常 5 次探测
	var calls atomic.Int32
	ticks := 0
	state, err := runNetworkProbes(context.Background(), probeConfig{
		count:            5,
		interval:         5 * time.Millisecond,
		timeout:          100 * time.Millisecond,
		maxConsecTimeout: 3,
		probe: func() (time.Duration, error) {
			calls.Add(1)
			time.Sleep(2 * time.Millisecond)
			return 2 * time.Millisecond, nil
		},
	}, func(probeState) { ticks++ })
	if err != nil {
		t.Fatal(err)
	}
	if state.sent != 5 || state.failed != 0 || len(state.rtts) != 5 || ticks != 5 || calls.Load() != 5 {
		t.Fatalf("unexpected normal state: %+v ticks=%d calls=%d", state, ticks, calls.Load())
	}

	// 2. 第 1 次超时但随后恢复，不应重复并发调用，且过期回包被排空后继续正常采样
	calls.Store(0)
	state, err = runNetworkProbes(context.Background(), probeConfig{
		count:            3,
		interval:         0,
		timeout:          30 * time.Millisecond,
		maxConsecTimeout: 3,
		probe: func() (time.Duration, error) {
			if calls.Add(1) == 1 {
				time.Sleep(45 * time.Millisecond) // 第 1 次超过 30ms 超时，但在第 2 轮等待内返回
				return 45 * time.Millisecond, nil
			}
			time.Sleep(2 * time.Millisecond)
			return 2 * time.Millisecond, nil
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if state.sent != 3 || state.failed != 1 || len(state.rtts) != 2 {
		t.Fatalf("expected 1 timeout + 2 successes, got %+v", state)
	}
	for _, rtt := range state.rtts {
		if math.Abs(rtt) > 25 {
			t.Fatalf("stale timeout reply leaked into rtts: %+v", state.rtts)
		}
	}

	// 3. 连续 3 次超时提前结束，避免卡死
	release := make(chan struct{})
	defer close(release)
	calls.Store(0)
	state, err = runNetworkProbes(context.Background(), probeConfig{
		count:            10,
		interval:         0,
		timeout:          15 * time.Millisecond,
		maxConsecTimeout: 3,
		probe: func() (time.Duration, error) {
			calls.Add(1)
			<-release
			return 0, nil
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if state.sent != 3 || state.failed != 3 || len(state.rtts) != 0 || calls.Load() != 1 {
		t.Fatalf("expected early stop with single inflight probe, got state=%+v calls=%d", state, calls.Load())
	}

	// 4. 连接断开错误应立即返回
	wantErr := errors.New("connection closed")
	_, err = runNetworkProbes(context.Background(), probeConfig{
		count:            5,
		interval:         0,
		timeout:          50 * time.Millisecond,
		maxConsecTimeout: 3,
		probe:            func() (time.Duration, error) { return 0, wantErr },
	}, nil)
	if !errors.Is(err, wantErr) {
		t.Fatalf("err=%v, want %v", err, wantErr)
	}

	// 5. context 取消应立即退出
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = runNetworkProbes(ctx, probeConfig{
		count:            5,
		interval:         0,
		timeout:          50 * time.Millisecond,
		maxConsecTimeout: 3,
		probe:            func() (time.Duration, error) { return 0, nil },
	}, nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err=%v, want context.Canceled", err)
	}
}

func TestRunNetworkProbesUsesReportedRTT(t *testing.T) {
	// 探针在本机排队的时间不算进 RTT，只认 probe 自己报的耗时
	state, err := runNetworkProbes(context.Background(), probeConfig{
		count:            2,
		interval:         0,
		timeout:          200 * time.Millisecond,
		maxConsecTimeout: 3,
		probe: func() (time.Duration, error) {
			time.Sleep(30 * time.Millisecond)
			return 1500 * time.Microsecond, nil
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(state.rtts) != 2 || state.rtts[0] != 1.5 || state.rtts[1] != 1.5 {
		t.Fatalf("rtts=%v, want [1.5 1.5]", state.rtts)
	}
}

func TestPingExcludesQueueBehindKeepalive(t *testing.T) {
	server := newTestSSHServer(t, "u", "pw")
	host, port := server.addr()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := Dial(ctx, &SessionConfig{
		Host: host, Port: port, Username: "u",
		Options: &ConnectOptions{KeepaliveIntervalMs: new(int)},
	}, "pw", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if conn.pinger == nil {
		t.Fatal("拨号后应带 pinger")
	}

	// 模拟一个卡住 120ms 的保活心跳占着队列
	const hold = 120 * time.Millisecond
	conn.pinger.mu.Lock()
	go func() {
		time.Sleep(hold)
		conn.pinger.mu.Unlock()
	}()
	start := time.Now()
	rtt, err := conn.Ping()
	wall := time.Since(start)
	if err != nil {
		t.Fatal(err)
	}
	if wall < hold {
		t.Fatalf("Ping 应排在保活后面: wall=%v", wall)
	}
	if rtt >= hold/2 {
		t.Fatalf("RTT 不应包含排队时间: rtt=%v wall=%v", rtt, wall)
	}
}
