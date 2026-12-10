package sshx

import (
	"context"
	"errors"
	"io"
	"math"
	"net"
	"net/netip"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

type NetworkReport struct {
	LatencyMs      float64 `json:"latencyMs"`
	LatencyP95Ms   float64 `json:"latencyP95Ms"`
	LatencyMinMs   float64 `json:"latencyMinMs"`
	LatencyMaxMs   float64 `json:"latencyMaxMs"`
	BaseLatencyMs  float64 `json:"baseLatencyMs"`
	JitterMs       float64 `json:"jitterMs"`
	ProbesSent     int     `json:"probesSent"`
	ProbesFailed   int     `json:"probesFailed"`
	TcpAvailable   bool    `json:"tcpAvailable"`
	ViaJump        bool    `json:"viaJump"`
	SampleSegments uint64  `json:"sampleSegments"`
	SampleRetrans  uint64  `json:"sampleRetrans"`
	TotalSegments  uint64  `json:"totalSegments"`
	TotalRetrans   uint64  `json:"totalRetrans"`
	Samples        int     `json:"samples"`
	DurationMs     int64   `json:"durationMs"`
	At             int64   `json:"at"`
	From           string  `json:"from"`
	To             string  `json:"to"`
}

type NetworkTick struct {
	Ratio  float64        `json:"ratio"`
	Report *NetworkReport `json:"report"`
}

const (
	networkProbeCount        = 16
	networkProbeInterval     = 350 * time.Millisecond
	networkProbeTimeout      = 2500 * time.Millisecond
	networkMaxConsecTimeouts = 3
	networkSSTimeout         = 3 * time.Second
)

// MeasureNetwork 通过 SSH 协议层 keepalive 往返探针测量本机到目标服务器的端到端延迟与抖动，
// 并在直连 Linux 主机且支持 ss 时，在探针前后各采一次单条连接的 TCP 重传统计作为补充。
func (s *ExecService) MeasureNetwork(ctx context.Context, sessionID string, on func(NetworkTick)) (*NetworkReport, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	hold, err := s.hold(sessionID)
	if err != nil {
		return nil, err
	}
	conn := hold.Conn
	if conn == nil || conn.Client == nil {
		return nil, errors.New("连接未建立")
	}
	client := conn.Client
	viaJump := conn.HasJumps()

	var beforeSnap *tcpSnap
	var from, to string
	if !viaJump {
		if snap, f, t, ok := readCurrentTCPSnapshot(ctx, client); ok {
			beforeSnap = &snap
			from, to = f, t
		}
	}

	started := time.Now()
	probeFn := func() error {
		_, _, err := client.SendRequest("keepalive@openssh.com", true, nil)
		return err
	}

	res, err := runNetworkProbes(ctx, probeConfig{
		count:            networkProbeCount,
		interval:         networkProbeInterval,
		timeout:          networkProbeTimeout,
		maxConsecTimeout: networkMaxConsecTimeouts,
		probe:            probeFn,
	}, func(step probeState) {
		if on == nil {
			return
		}
		report := buildNetworkReport(step.rtts, step.sent, step.failed, beforeSnap, nil, viaJump, from, to, started)
		ratio := float64(step.sent) / float64(networkProbeCount) * 0.92
		on(NetworkTick{Ratio: ratio, Report: report})
	})
	if err != nil {
		return nil, err
	}

	var afterSnap *tcpSnap
	if !viaJump && beforeSnap != nil && ctx.Err() == nil {
		if snap, f, t, ok := readCurrentTCPSnapshot(ctx, client); ok {
			afterSnap = &snap
			if from == "" {
				from, to = f, t
			}
		}
	}

	return buildNetworkReport(res.rtts, res.sent, res.failed, beforeSnap, afterSnap, viaJump, from, to, started), nil
}

type probeConfig struct {
	count            int
	interval         time.Duration
	timeout          time.Duration
	maxConsecTimeout int
	probe            func() error
}

type probeState struct {
	rtts   []float64
	sent   int
	failed int
}

type probeOutcome struct {
	rttMs float64
	err   error
}

func runNetworkProbes(ctx context.Context, cfg probeConfig, onTick func(probeState)) (probeState, error) {
	if cfg.count <= 0 {
		return probeState{}, errors.New("无效的探测次数")
	}
	state := probeState{rtts: make([]float64, 0, cfg.count)}
	var pending chan probeOutcome
	consecTimeouts := 0

	startProbe := func() chan probeOutcome {
		ch := make(chan probeOutcome, 1)
		t0 := time.Now()
		go func() {
			err := cfg.probe()
			ch <- probeOutcome{
				rttMs: float64(time.Since(t0)) / float64(time.Millisecond),
				err:   err,
			}
		}()
		return ch
	}

	for i := 0; i < cfg.count; i++ {
		if err := ctx.Err(); err != nil {
			return state, err
		}

		// 若上一次探针因超时仍在途，不叠加并发 SendRequest（SSH global request 按 FIFO 串行），
		// 先等它返回或再次超时。返回后丢弃该过期回包，再发本次新探针。
		if pending != nil {
			timer := time.NewTimer(cfg.timeout)
			select {
			case <-ctx.Done():
				timer.Stop()
				return state, ctx.Err()
			case out := <-pending:
				timer.Stop()
				pending = nil
				if out.err != nil {
					return state, out.err
				}
				consecTimeouts = 0
			case <-timer.C:
				state.sent++
				state.failed++
				consecTimeouts++
				if onTick != nil {
					onTick(state)
				}
				if cfg.maxConsecTimeout > 0 && consecTimeouts >= cfg.maxConsecTimeout {
					return state, nil
				}
				continue
			}
		}

		iterStart := time.Now()
		pending = startProbe()
		timer := time.NewTimer(cfg.timeout)
		select {
		case <-ctx.Done():
			timer.Stop()
			return state, ctx.Err()
		case out := <-pending:
			timer.Stop()
			pending = nil
			if out.err != nil {
				return state, out.err
			}
			state.sent++
			state.rtts = append(state.rtts, out.rttMs)
			consecTimeouts = 0
		case <-timer.C:
			state.sent++
			state.failed++
			consecTimeouts++
			if onTick != nil {
				onTick(state)
			}
			if cfg.maxConsecTimeout > 0 && consecTimeouts >= cfg.maxConsecTimeout {
				return state, nil
			}
			continue
		}

		if onTick != nil {
			onTick(state)
		}

		if i+1 < cfg.count && cfg.interval > 0 {
			if wait := cfg.interval - time.Since(iterStart); wait > 0 {
				sleepTimer := time.NewTimer(wait)
				select {
				case <-ctx.Done():
					sleepTimer.Stop()
					return state, ctx.Err()
				case <-sleepTimer.C:
				}
			}
		}
	}
	return state, nil
}

func buildNetworkReport(
	rtts []float64,
	sent, failed int,
	before, after *tcpSnap,
	viaJump bool,
	from, to string,
	started time.Time,
) *NetworkReport {
	report := &NetworkReport{
		LatencyMs:     -1,
		LatencyP95Ms:  -1,
		LatencyMinMs:  -1,
		LatencyMaxMs:  -1,
		BaseLatencyMs: -1,
		JitterMs:      -1,
		ProbesSent:    sent,
		ProbesFailed:  failed,
		ViaJump:       viaJump,
		Samples:       len(rtts),
		DurationMs:    time.Since(started).Milliseconds(),
		At:            time.Now().UnixMilli(),
		From:          from,
		To:            to,
	}

	if len(rtts) > 0 {
		sorted := make([]float64, len(rtts))
		copy(sorted, rtts)
		sort.Float64s(sorted)
		report.LatencyMs = roundMs(percentile(sorted, 0.5))
		report.LatencyP95Ms = roundMs(percentile(sorted, 0.95))
		report.LatencyMinMs = roundMs(sorted[0])
		report.LatencyMaxMs = roundMs(sorted[len(sorted)-1])
		if jitter := calcJitter(rtts); jitter >= 0 {
			report.JitterMs = roundMs(jitter)
		}
	}

	if before != nil && after != nil &&
		before.id == after.id &&
		before.hasSegments && after.hasSegments &&
		after.segments >= before.segments &&
		after.retrans >= before.retrans {
		report.TcpAvailable = true
		report.SampleSegments = after.segments - before.segments
		report.SampleRetrans = after.retrans - before.retrans
		report.TotalSegments = after.segments
		report.TotalRetrans = after.retrans
		if after.minRTT >= 0 {
			report.BaseLatencyMs = roundMs(after.minRTT)
		}
	} else if before != nil && before.minRTT >= 0 {
		report.BaseLatencyMs = roundMs(before.minRTT)
	}

	return report
}

func roundMs(v float64) float64 {
	return math.Round(v*100) / 100
}

func percentile(sorted []float64, p float64) float64 {
	n := len(sorted)
	if n == 0 {
		return -1
	}
	if n == 1 {
		return sorted[0]
	}
	pos := p * float64(n-1)
	lo := int(math.Floor(pos))
	hi := int(math.Ceil(pos))
	if lo == hi {
		return sorted[lo]
	}
	return sorted[lo] + (sorted[hi]-sorted[lo])*(pos-float64(lo))
}

func calcJitter(rtts []float64) float64 {
	if len(rtts) < 2 {
		return -1
	}
	var sum float64
	for i := 1; i < len(rtts); i++ {
		sum += math.Abs(rtts[i] - rtts[i-1])
	}
	return sum / float64(len(rtts)-1)
}

// singleSocketSSCommand 仅按当前 SSH 四元组端口过滤 ss 输出，避免全量拉取导致大连接数机器截断。
const singleSocketSSCommand = `sh -c 'set -- $SSH_CONNECTION; [ $# -eq 4 ] || exit 1; case "$2$4" in *[!0-9]*) exit 1;; esac; printf "CONN %s %s %s %s\n" "$1" "$2" "$3" "$4"; SS=$(command -v ss 2>/dev/null); for p in /usr/sbin/ss /sbin/ss /bin/ss /usr/bin/ss; do [ -n "$SS" ] && break; [ -x "$p" ] && SS=$p; done; [ -n "$SS" ] || exit 2; "$SS" -H -t -i -n state established "( sport = :$4 and dport = :$2 )" 2>/dev/null || "$SS" -H -t -i -n state established "sport = :$4" "dport = :$2"'`

func readCurrentTCPSnapshot(ctx context.Context, client *ssh.Client) (snap tcpSnap, from, to string, ok bool) {
	text, err := collectOutput(ctx, client, singleSocketSSCommand, networkSSTimeout, 32*1024)
	if err != nil {
		return tcpSnap{}, "", "", false
	}
	return parseCurrentTCPSnapshot(text)
}

func parseCurrentTCPSnapshot(text string) (snap tcpSnap, from, to string, ok bool) {
	firstLine, rest, found := strings.Cut(text, "\n")
	if !found || !strings.HasPrefix(firstLine, "CONN ") {
		return tcpSnap{}, "", "", false
	}
	key, f, t, err := sshConnectionKey(strings.TrimPrefix(firstLine, "CONN "))
	if err != nil {
		return tcpSnap{}, "", "", false
	}
	for _, s := range parseSS(rest) {
		if s.id == key {
			return s, f, t, true
		}
	}
	return tcpSnap{}, f, t, false
}

func sshConnectionKey(text string) (key, from, to string, err error) {
	fields := strings.Fields(text)
	if len(fields) != 4 {
		return "", "", "", errors.New("没有识别到当前 SSH 连接")
	}
	peerHost := canonicalHost(fields[0])
	localHost := canonicalHost(fields[2])
	peer := net.JoinHostPort(peerHost, fields[1])
	local := net.JoinHostPort(localHost, fields[3])
	return local + " " + peer, peerHost, localHost, nil
}

type tcpSnap struct {
	id          string
	segments    uint64
	hasSegments bool
	retrans     uint64
	rtt         float64
	jitter      float64
	minRTT      float64
}

func socketID(line string) string {
	var ends []string
	for _, field := range strings.Fields(line) {
		if strings.Contains(field, ":") {
			ends = append(ends, field)
		}
	}
	if len(ends) < 2 {
		return ""
	}
	return canonicalSocketAddress(ends[len(ends)-2]) + " " + canonicalSocketAddress(ends[len(ends)-1])
}

func splitHostPortLoose(address string) (host, port string, ok bool) {
	if h, p, err := net.SplitHostPort(address); err == nil {
		return h, p, true
	}
	// 旧版 iproute2 ss 输出 IPv6 时不带方括号，如 ::ffff:10.0.0.1:22 或 2001:db8::1:22
	idx := strings.LastIndex(address, ":")
	if idx <= 0 || idx+1 >= len(address) {
		return "", "", false
	}
	return address[:idx], address[idx+1:], true
}

func canonicalHost(host string) string {
	host = strings.TrimPrefix(host, "[")
	host = strings.TrimSuffix(host, "]")
	if base, _, found := strings.Cut(host, "%"); found {
		host = base
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		return addr.Unmap().String()
	}
	return host
}

func canonicalSocketAddress(address string) string {
	host, port, ok := splitHostPortLoose(address)
	if !ok {
		return address
	}
	return net.JoinHostPort(canonicalHost(host), port)
}

var (
	ssRTT        = regexp.MustCompile(`rtt:([0-9.]+)/([0-9.]+)`)
	ssMinRTT     = regexp.MustCompile(`minrtt:([0-9.]+)`)
	ssSegments   = regexp.MustCompile(`data_segs_out:(\d+)`)
	ssRetransSeg = regexp.MustCompile(`retrans:\d+/(\d+)`)
)

func parseSS(text string) []tcpSnap {
	var snaps []tcpSnap
	var cur *tcpSnap
	flush := func() {
		if cur == nil {
			return
		}
		snaps = append(snaps, *cur)
		cur = nil
	}
	for _, line := range strings.Split(text, "\n") {
		if strings.Contains(line, "Recv-Q") {
			continue
		}
		if !strings.HasPrefix(line, "\t") && !strings.HasPrefix(line, " ") {
			flush()
			if id := socketID(line); id != "" {
				cur = &tcpSnap{id: id, rtt: -1, jitter: -1, minRTT: -1}
			}
			continue
		}
		if cur == nil {
			continue
		}
		if m := ssRTT.FindStringSubmatch(line); m != nil {
			cur.rtt, _ = strconv.ParseFloat(m[1], 64)
			cur.jitter, _ = strconv.ParseFloat(m[2], 64)
		}
		if m := ssMinRTT.FindStringSubmatch(line); m != nil {
			cur.minRTT, _ = strconv.ParseFloat(m[1], 64)
		}
		if m := ssSegments.FindStringSubmatch(line); m != nil {
			cur.segments, _ = strconv.ParseUint(m[1], 10, 64)
			cur.hasSegments = true
		}
		if m := ssRetransSeg.FindStringSubmatch(line); m != nil {
			cur.retrans, _ = strconv.ParseUint(m[1], 10, 64)
		}
	}
	flush()
	return snaps
}

func collectOutput(ctx context.Context, client *ssh.Client, command string, timeout time.Duration, cap int) (string, error) {
	session, err := client.NewSession()
	if err != nil {
		return "", err
	}
	defer func() { _ = session.Close() }()
	buf := &cappedWriter{cap: cap}
	session.Stdout = buf
	session.Stderr = io.Discard
	done := make(chan error, 1)
	go func() { done <- session.Run(command) }()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-done:
		return buf.String(), err
	case <-ctx.Done():
		_ = session.Signal(ssh.SIGKILL)
		_ = session.Close()
		return buf.String(), ctx.Err()
	case <-timer.C:
		_ = session.Signal(ssh.SIGKILL)
		_ = session.Close()
		return buf.String(), errors.New("读取网络状态超时")
	}
}
