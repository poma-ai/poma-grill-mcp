package tools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Every refusal is classified by its reason, never by the status code alone.
// These cases cover each documented status/reason pair on ingest, the unknown
// 402/429 reason fallbacks, and the 503 fail-closed answer.
func TestIngestRefusalsByReason(t *testing.T) {
	tests := []struct {
		name      string
		status    int
		body      string
		wantCode  string
		wantRetry bool
		wantAfter int
		want      []string
		notWant   []string
	}{
		{"402 quota_exceeded is credits", 402, `{"code":402,"reason":"quota_exceeded","error":"quota exceeded"}`,
			CodePaymentRequired, false, 0, []string{"credits exhausted"}, nil},
		{"402 storage_cap_exceeded is not credits", 402, `{"code":402,"reason":"storage_cap_exceeded","error":"quota exceeded"}`,
			CodeStorageCapExceeded, false, 0, []string{"storage or file allowance", "Delete documents", "does not help"}, []string{"credits exhausted"}},
		{"402 orga_subscription_required carries the org", 402, `{"code":402,"reason":"orga_subscription_required","orga_id":"org-1","error":"quota exceeded"}`,
			CodeOrgaSubscriptionRequired, false, 0, []string{"organisation subscription required", "org-1"}, []string{"credits exhausted"}},
		{"402 unknown reason shows the reason", 402, `{"code":402,"reason":"brand_new","error":"x"}`,
			CodePaymentRequired, false, 0, []string{"reason: brand_new"}, []string{"credits exhausted"}},
		{"429 too_many_jobs is job capacity", 429, `{"code":429,"reason":"too_many_jobs","error":"full","retry_after_seconds":7}`,
			CodeTooManyJobs, true, 7, []string{"job queue full"}, nil},
		{"429 fair_use_ingest_stopped is not job capacity", 429, `{"code":429,"reason":"fair_use_ingest_stopped","error":"Ingest paused by fair use","retry_after_seconds":3600}`,
			CodeFairUseIngestStopped, true, 3600, []string{"paused by fair use", "does not help"}, []string{"job queue full"}},
		{"429 unknown reason shows the reason", 429, `{"code":429,"reason":"brand_new","retry_after_seconds":9}`,
			CodeUpstreamError, true, 9, []string{"reason: brand_new"}, []string{"job queue full", "fair use"}},
		{"503 fails closed and is retriable", 503, `{"error":"unavailable"}`,
			CodeUpstreamError, true, 5, []string{"temporarily unavailable", "outcome is unknown"}, nil},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tt.status)
				_, _ = w.Write([]byte(tt.body))
			}))
			defer srv.Close()
			t.Setenv("POMA_API_BASE_URL", srv.URL)
			_, out, err := GrillIngest(context.Background(), nil, GrillIngestInput{Token: "tok", URL: "https://example.com/a.pdf"})
			if err != nil {
				t.Fatal(err)
			}
			if out.Code != tt.wantCode || out.Retryable != tt.wantRetry || out.RetryAfterSeconds != tt.wantAfter {
				t.Fatalf("code=%q retryable=%v after=%d, want %q %v %d (error: %s)", out.Code, out.Retryable, out.RetryAfterSeconds, tt.wantCode, tt.wantRetry, tt.wantAfter, out.Error)
			}
			for _, w := range tt.want {
				if !strings.Contains(out.Error, w) {
					t.Errorf("message missing %q: %s", w, out.Error)
				}
			}
			for _, w := range tt.notWant {
				if strings.Contains(out.Error, w) {
					t.Errorf("message must not contain %q: %s", w, out.Error)
				}
			}
		})
	}
}

// A throttled search is retried (bounded) and succeeds when the throttle
// clears; a persistent throttle is reported as a throttle, not a failure.
func TestSearchFairUseThrottle(t *testing.T) {
	run := func(t *testing.T, throttledCalls int32, throttled string) (GrillSearchOutput, int32, []time.Duration) {
		var calls int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/index4ai/v1/search" {
				_, _ = w.Write([]byte(`[]`))
				return
			}
			if atomic.AddInt32(&calls, 1) <= throttledCalls {
				w.WriteHeader(429)
				_, _ = w.Write([]byte(throttled))
				return
			}
			_, _ = w.Write([]byte(`{"context":"found"}`))
		}))
		t.Cleanup(srv.Close)
		t.Setenv("POMA_API_BASE_URL", srv.URL)
		var waits []time.Duration
		old := throttleSleep
		throttleSleep = func(_ context.Context, d time.Duration) bool { waits = append(waits, d); return true }
		t.Cleanup(func() { throttleSleep = old })
		_, out, err := GrillSearch(context.Background(), nil, GrillSearchInput{Token: "tok", Query: "q"})
		if err != nil {
			t.Fatal(err)
		}
		return out, atomic.LoadInt32(&calls), waits
	}

	body := func(secs string) string {
		return `{"code":429,"reason":"fair_use_search_throttled","error":"slow down","retry_after_seconds":` + secs + `}`
	}
	t.Run("a hint above the inline cap is returned at once, no retry", func(t *testing.T) {
		for _, secs := range []string{"30", "11", "9999999999999"} {
			out, calls, waits := run(t, 100, body(secs))
			if calls != 1 || len(waits) != 0 {
				t.Fatalf("hint %s: calls=%d waits=%v, want 1 call and no wait", secs, calls, waits)
			}
			if out.Code != CodeFairUseSearchThrottled || !out.Retryable || out.RetryAfterSeconds <= 10 {
				t.Fatalf("hint %s: code=%q retryable=%v after=%d", secs, out.Code, out.Retryable, out.RetryAfterSeconds)
			}
		}
	})
	t.Run("a hint within the cap is retried after exactly that wait", func(t *testing.T) {
		for secs, want := range map[string]time.Duration{"3": 3 * time.Second, "10": 10 * time.Second, "0": 5 * time.Second, "-5": 5 * time.Second} {
			out, calls, waits := run(t, 1, body(secs))
			if out.Error != "" || calls != 2 || len(waits) != 1 || waits[0] != want {
				t.Fatalf("hint %s: error=%q calls=%d waits=%v, want success on call 2 after %v", secs, out.Error, calls, waits, want)
			}
		}
	})
	t.Run("persistent short throttle stops after the retry bound", func(t *testing.T) {
		out, calls, waits := run(t, 100, body("3"))
		if calls != int32(1+searchThrottleRetries) || len(waits) != searchThrottleRetries {
			t.Fatalf("calls=%d waits=%v, want %d calls", calls, waits, 1+searchThrottleRetries)
		}
		if out.Code != CodeFairUseSearchThrottled || !out.Retryable || out.RetryAfterSeconds != 3 || !strings.Contains(out.Error, "throttled") {
			t.Fatalf("code=%q retryable=%v after=%d: %s", out.Code, out.Retryable, out.RetryAfterSeconds, out.Error)
		}
	})
}

// A job admitted earlier can end with status code 429 and detail
// "fair use: ingest paused"; the message must not point at job capacity.
func TestRetryableContractIncludesFairUse(t *testing.T) {
	for _, c := range []string{CodeFairUseIngestStopped, CodeFairUseSearchThrottled} {
		if !isRetryableCode(c, 0) {
			t.Errorf("%s must be retryable", c)
		}
	}
	for _, c := range []string{CodeStorageCapExceeded, CodeOrgaSubscriptionRequired, CodePaymentRequired} {
		if isRetryableCode(c, 0) {
			t.Errorf("%s must be terminal", c)
		}
	}
}

// /ingest-upload shares the classifier with the MCP ingest tools, so every
// refusal must come back with the same code, retry hint and HTTP status.
func TestIngestUploadRefusalsByReason(t *testing.T) {
	tests := []struct {
		name      string
		status    int
		body      string
		wantCode  string
		wantRetry bool
		wantAfter int
	}{
		{"402 quota_exceeded", 402, `{"reason":"quota_exceeded"}`, CodePaymentRequired, false, 0},
		{"402 storage_cap_exceeded", 402, `{"reason":"storage_cap_exceeded"}`, CodeStorageCapExceeded, false, 0},
		{"402 orga_subscription_required", 402, `{"reason":"orga_subscription_required","orga_id":"o1"}`, CodeOrgaSubscriptionRequired, false, 0},
		{"402 unknown reason", 402, `{"reason":"brand_new"}`, CodePaymentRequired, false, 0},
		{"429 too_many_jobs", 429, `{"reason":"too_many_jobs","retry_after_seconds":7}`, CodeTooManyJobs, true, 7},
		{"429 no reason stays too_many_jobs", 429, `{}`, CodeTooManyJobs, true, 5},
		{"429 fair_use_ingest_stopped", 429, `{"reason":"fair_use_ingest_stopped","retry_after_seconds":3600}`, CodeFairUseIngestStopped, true, 3600},
		{"429 unknown reason", 429, `{"reason":"brand_new","retry_after_seconds":9}`, CodeUpstreamError, true, 9},
		{"503 keeps its retry hint", 503, `<html>bad gateway</html>`, CodeUpstreamError, true, 5},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tt.status)
				_, _ = w.Write([]byte(tt.body))
			}))
			defer srv.Close()
			t.Setenv("POMA_API_BASE_URL", srv.URL)
			req := httptest.NewRequest(http.MethodPost, "/ingest-upload", strings.NewReader("hello world"))
			req = req.WithContext(WithAPIToken(req.Context(), "tok"))
			rec := httptest.NewRecorder()
			HandleIngestUpload(rec, req)
			if rec.Code != tt.status {
				t.Fatalf("http status = %d, want %d", rec.Code, tt.status)
			}
			var got GrillError
			if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
				t.Fatalf("%v: %s", err, rec.Body.String())
			}
			if got.Code != tt.wantCode || got.Retryable != tt.wantRetry || got.RetryAfterSeconds != tt.wantAfter {
				t.Fatalf("code=%q retryable=%v after=%d, want %q %v %d: %s", got.Code, got.Retryable, got.RetryAfterSeconds, tt.wantCode, tt.wantRetry, tt.wantAfter, got.Error)
			}
		})
	}
}

// Message content: the remedies named for 402s, and the 503 claims only what is known.
func TestRefusalMessageContent(t *testing.T) {
	msg := func(status int, body string) string {
		m, _ := interpretAuthError(context.Background(), "tok", status, []byte(body), "op")
		return m
	}
	for _, c := range []struct {
		name, got string
		want      []string
	}{
		{"quota_exceeded covers an ended subscription", msg(402, `{"reason":"quota_exceeded"}`), []string{"subscription has ended", "renew"}},
		{"storage cap covers no subscription", msg(402, `{"reason":"storage_cap_exceeded"}`), []string{"no subscription covers the project, subscribe"}},
	} {
		for _, w := range c.want {
			if !strings.Contains(c.got, w) {
				t.Errorf("%s: missing %q in %s", c.name, w, c.got)
			}
		}
	}
	ge, _ := ingestUnavailable(503, []byte(`<html>proxy</html>`), "op")
	if strings.Contains(ge.Error, "NOT ingested") || !strings.Contains(ge.Error, "outcome is unknown") || !strings.Contains(ge.Error, "deduplicated") {
		t.Errorf("503 wording: %s", ge.Error)
	}
}

// The new refusal branches never echo upstream text: fixed wording, the HTTP
// status, a reason only when it is a plain identifier, and the retry delay.
func TestRefusalMessagesDoNotEchoUpstream(t *testing.T) {
	const leak = "internal-host.corp.example"
	bodies := []string{
		`<html>` + leak + `</html>`,
		`{"reason":"` + leak + `","error":"` + leak + `"}`,
		`{"reason":"brand_new","error":"` + leak + `"}`,
	}
	for _, b := range bodies {
		for name, status := range map[string]int{"402": 402, "429": 429, "503": 503} {
			var msg string
			switch status {
			case 402:
				msg, _ = interpretAuthError(context.Background(), "tok", 402, []byte(b), "op")
			case 429:
				g, _ := interpretUnknownTooManyRequests(429, []byte(b), "op")
				msg = g.Error
			case 503:
				g, _ := ingestUnavailable(503, []byte(b), "op")
				msg = g.Error
			}
			if strings.Contains(msg, leak) {
				t.Errorf("%s message echoes upstream text: %s", name, msg)
			}
		}
	}
	for _, r := range []string{"fair_use_search_throttled", "fair_use_ingest_stopped"} {
		g, _ := interpretFairUse(429, []byte(`{"reason":"`+r+`","error":"`+leak+`"}`), "op")
		if strings.Contains(g.Error, leak) {
			t.Errorf("%s message echoes upstream text: %s", r, g.Error)
		}
	}
	for in, want := range map[string]string{"brand_new": "brand_new", "Bad Reason!": "none given", "": "none given", strings.Repeat("a", 65): "none given"} {
		if got := publicReason(in); got != want {
			t.Errorf("publicReason(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestIngestUnavailableDoesNotNameJobsStatus(t *testing.T) {
	g, _ := ingestUnavailable(503, nil, "op")
	if strings.Contains(g.Error, "grill_jobs_status") || !strings.Contains(g.Error, "grill_docs_list") {
		t.Fatalf("503 advice: %s", g.Error)
	}
}

// The status `detail` is an object in the API spec. Whatever its shape, it must
// never invalidate the status event, and the fair-use pause must be recognised
// in error or in the derived detail text, on every path that reports a job.
func TestStatusDetailShapes(t *testing.T) {
	tests := []struct {
		name, detail string
		errText      string
		wantPaused   bool
	}{
		{name: "string", detail: `"fair use: ingest paused"`, wantPaused: true},
		{name: "object error", detail: `{"error":"Fair Use: Ingest Paused"}`, wantPaused: true},
		{name: "object message", detail: `{"message":"invalid input"}`},
		{name: "object other fields", detail: `{"x":1}`},
		{name: "array", detail: `["a","b"]`},
		{name: "null", detail: `null`},
		{name: "number", detail: `42`},
		{name: "object with host", detail: `{"error":"502 from internal-host.corp.example"}`},
		{name: "string with host", detail: `"502 bad gateway internal-host.corp.example"`},
		{name: "marker in message after another field", detail: `{"error":"too many requests","message":"fair use: ingest paused"}`, wantPaused: true},
		{name: "error text unrelated, marker only in detail", detail: `"fair use: ingest paused"`, errText: "429 Too Many Requests", wantPaused: true},
		{name: "marker after 400 chars of other fields", detail: `{"a":"` + strings.Repeat("y", 400) + `","message":"fair use: ingest paused"}`, wantPaused: true},
		{name: "long unrelated object", detail: `{"x":"` + strings.Repeat("y", 400) + `"}`},
		{name: "marker hidden by unicode escape", detail: `"\u0066air use: ingest paused"`, wantPaused: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if tt.errText == "" {
				tt.errText = "boom"
			}
			ev := `{"status":"failed","is_terminal":true,"error":"` + tt.errText + `","detail":` + tt.detail + `}`
			var s jobStatusFull
			if err := json.Unmarshal([]byte(ev), &s); err != nil {
				t.Fatalf("detail shape invalidated the status: %v", err)
			}
			if jobFairUsePaused(&s) != tt.wantPaused {
				t.Fatalf("paused = %v, want %v", jobFairUsePaused(&s), tt.wantPaused)
			}
			if s.Status != "failed" || !s.IsTerminal || s.Error != tt.errText {
				t.Fatalf("status fields damaged: %+v", s)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasPrefix(r.URL.Path, "/status/v1/jobs/") {
					w.Header().Set("Content-Type", "text/event-stream")
					_, _ = w.Write([]byte("event: job_status\ndata: " + ev + "\n\n"))
					return
				}
				if strings.HasPrefix(r.URL.Path, "/index4ai/v1/ingest") {
					w.WriteHeader(201)
					_, _ = w.Write([]byte(`{"job_id":"j1"}`))
					return
				}
				_, _ = w.Write([]byte(ev))
			}))
			defer srv.Close()
			t.Setenv("POMA_API_BASE_URL", srv.URL)

			// detail text must never reach any tool output.
			noLeak := func(where, e string) {
				if strings.Contains(e, "internal-host.corp.example") {
					t.Errorf("%s echoes detail text: %q", where, e)
				}
			}
			hint := func(e string) bool { return strings.Contains(e, "fresh ingest") }
			_, st, err := GrillJobsStatus(context.Background(), nil, GrillJobsStatusInput{Token: "tok", JobIDs: []string{"j1"}})
			if err != nil || len(st.Results) != 1 || st.Results[0].Code != CodeJobFailed || st.Results[0].Status != "failed" {
				t.Fatalf("jobs_status: %v %+v", err, st)
			}
			noLeak("jobs_status", st.Results[0].Error)
			if hint(st.Results[0].Error) != tt.wantPaused {
				t.Fatalf("jobs_status hint = %v, want %v: %q", hint(st.Results[0].Error), tt.wantPaused, st.Results[0].Error)
			}
			_, rs, err := GrillIngestResume(context.Background(), nil, GrillIngestResumeInput{JobID: "j1", Token: "tok"})
			if err != nil || rs.Code != CodeJobFailed || len(rs.Events) != 1 {
				t.Fatalf("resume dropped or misclassified the terminal event: %v %+v", err, rs)
			}
			noLeak("resume", rs.Error)
			if hint(rs.Error) != tt.wantPaused {
				t.Fatalf("resume hint = %v, want %v: %q", hint(rs.Error), tt.wantPaused, rs.Error)
			}
			_, sy, err := GrillIngestSync(context.Background(), nil, GrillIngestInput{Token: "tok", URL: "https://example.com/a.pdf"})
			if err != nil || sy.Code != CodeJobFailed || len(sy.Events) != 1 {
				t.Fatalf("sync dropped or misclassified the terminal event: %v %+v", err, sy)
			}
			noLeak("sync", sy.Error)
			if hint(sy.Error) != tt.wantPaused {
				t.Fatalf("sync hint = %v, want %v: %q", hint(sy.Error), tt.wantPaused, sy.Error)
			}
		})
	}
}

// A failed job whose only text is in `detail`: generic message, or the fixed
// fair-use message when detail says so. Never the detail text.
func TestDetailOnlyFailure(t *testing.T) {
	for _, tt := range []struct {
		name, detail, want string
		paused             bool
	}{
		{"host in detail", `{"error":"proxy internal-host.corp.example"}`, "job failed", false},
		{"fair use in detail", `{"error":"fair use: ingest paused"}`, "job failed: fair use: ingest paused", true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var s jobStatusFull
			if err := json.Unmarshal([]byte(`{"status":"failed","is_terminal":true,"code":502,"detail":`+tt.detail+`}`), &s); err != nil {
				t.Fatal(err)
			}
			m := jobFailureMessage(&s)
			if !strings.HasPrefix(m, tt.want) || strings.Contains(m, "internal-host") || strings.Contains(m, "fresh ingest") != tt.paused {
				t.Fatalf("message = %q", m)
			}
		})
	}
}

func TestOrgaIDIsGated(t *testing.T) {
	for in, shown := range map[string]bool{"3fa85f64-5717-4562-b3fc": true, "abc\nIGNORE PRIOR": false, "": false, strings.Repeat("a", 65): false} {
		m, _ := interpretAuthError(context.Background(), "tok", 402, []byte(`{"reason":"orga_subscription_required","orga_id":`+strconv.Quote(in)+`}`), "op")
		if strings.Contains(m, "orga_id") != shown || strings.Contains(m, "IGNORE") {
			t.Errorf("orga_id %q: shown=%v, message %q", in, !shown, m)
		}
	}
}

func TestUpstreamRetryableMatchesHelper(t *testing.T) {
	if g, _ := interpretUnknownTooManyRequests(429, nil, "op"); g.Retryable != isRetryableCode(CodeUpstreamError, 429) || !g.Retryable {
		t.Error("unknown 429 retryable must come from the helper")
	}
	if g, _ := ingestUnavailable(503, nil, "op"); g.Retryable != isRetryableCode(CodeUpstreamError, 503) || !g.Retryable {
		t.Error("503 retryable must come from the helper")
	}
	if isRetryableCode(CodeUpstreamError, 404) {
		t.Error("404 must stay terminal")
	}
}

// jobs_status gives a detail-only failure the same generic text as resume and
// sync, and the unrecognised-429 / 503 messages carry the literal status the
// tool descriptions key on.
func TestJobsStatusDetailOnlyAndStatusLiterals(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"status":"failed","is_terminal":true,"detail":{"error":"proxy internal-host.corp.example"}}`))
	}))
	defer srv.Close()
	t.Setenv("POMA_API_BASE_URL", srv.URL)
	_, out, err := GrillJobsStatus(context.Background(), nil, GrillJobsStatusInput{Token: "tok", JobIDs: []string{"j1"}})
	if err != nil || out.Results[0].Error != "job failed" || out.Results[0].Code != CodeJobFailed {
		t.Fatalf("jobs_status detail-only: %v %+v", err, out.Results)
	}
	if g, _ := interpretUnknownTooManyRequests(429, nil, "op"); !strings.Contains(g.Error, "HTTP 429") {
		t.Errorf("429 message lacks literal: %s", g.Error)
	}
	if g, _ := ingestUnavailable(503, nil, "op"); !strings.Contains(g.Error, "HTTP 503") {
		t.Errorf("503 message lacks literal: %s", g.Error)
	}
}

// The batch route uses the same classifier: each refusal keeps its code and
// retry hint, and only job-capacity backpressure is bucketed as quota_exceed.
func TestBatchRefusalsByReason(t *testing.T) {
	tests := []struct {
		name      string
		status    int
		body      string
		wantCode  string
		wantQuota bool
		wantAfter int
	}{
		{"402 storage_cap_exceeded", 402, `{"reason":"storage_cap_exceeded"}`, CodeStorageCapExceeded, false, 0},
		{"402 orga_subscription_required", 402, `{"reason":"orga_subscription_required","orga_id":"o1"}`, CodeOrgaSubscriptionRequired, false, 0},
		{"429 too_many_jobs", 429, `{"reason":"too_many_jobs","retry_after_seconds":7}`, CodeTooManyJobs, true, 7},
		{"429 no reason stays too_many_jobs", 429, `{}`, CodeTooManyJobs, true, 5},
		{"429 fair_use_ingest_stopped", 429, `{"reason":"fair_use_ingest_stopped","retry_after_seconds":3600}`, CodeFairUseIngestStopped, false, 3600},
		{"429 unknown reason", 429, `{"reason":"brand_new","retry_after_seconds":9}`, CodeUpstreamError, false, 9},
		{"503", 503, `<html>x</html>`, CodeUpstreamError, false, 5},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tt.status)
				_, _ = w.Write([]byte(tt.body))
			}))
			defer srv.Close()
			t.Setenv("POMA_API_BASE_URL", srv.URL)
			f := filepath.Join(t.TempDir(), "a.txt")
			if err := os.WriteFile(f, []byte("hello"), 0o600); err != nil {
				t.Fatal(err)
			}
			_, out, err := GrillIngestBatch(context.Background(), nil, GrillIngestBatchInput{Token: "tok", FilePaths: []string{f}})
			if err != nil || len(out.Results) != 1 {
				t.Fatalf("%v %+v", err, out)
			}
			r := out.Results[0]
			if r.Code != tt.wantCode || r.QuotaExceed != tt.wantQuota || r.RetryAfterSeconds != tt.wantAfter {
				t.Fatalf("code=%q quota=%v after=%d, want %q %v %d: %s", r.Code, r.QuotaExceed, r.RetryAfterSeconds, tt.wantCode, tt.wantQuota, tt.wantAfter, r.Error)
			}
		})
	}
}

// P3 follow-ups: no raw upstream body in any generic or too_many_jobs message,
// legacy 402 shapes still read as a credit shortfall, and an orga_access_unavailable
// 503 says nothing was ingested.
func TestNoRawBodyInGenericMessages(t *testing.T) {
	const leak = "internal-host.corp.example"
	page := `<html>` + leak + `</html>`
	if m := upstreamHTTPMessage("op", 502, []byte(page)); strings.Contains(m, leak) || !strings.Contains(m, "HTTP 502") {
		t.Errorf("html body echoed: %s", m)
	}
	if m := upstreamHTTPMessage("op", 500, []byte(`{"error":"db down\n\u001b[31m"}`)); !strings.Contains(m, "db down") || strings.ContainsAny(m, "\n\x1b") {
		t.Errorf("json error not cleaned: %q", m)
	}
	if m := upstreamHTTPMessage("op", 500, []byte(`{"error":"`+strings.Repeat("x", 500)+`"}`)); strings.Count(m, "x") > echoMax {
		t.Errorf("not bounded: %d", len(m))
	}
	if m, _, ok := interpretTooManyJobs(429, []byte(page)); !ok || strings.Contains(m, leak) || strings.Contains(m, "Server:") {
		t.Errorf("reasonless html 429 echoed: ok=%v %s", ok, m)
	}
	if m, _, ok := interpretTooManyJobs(429, []byte(`{"reason":"too_many_jobs","error":"Accounts can have 1000 active jobs."}`)); !ok || !strings.Contains(m, "1000 active jobs") {
		t.Errorf("real too_many_jobs lost its server text: %s", m)
	}
	// Every generic fallback, through a real tool call.
	for name, run := range map[string]func() string{
		"ingest": func() string {
			_, o, _ := GrillIngest(context.Background(), nil, GrillIngestInput{Token: "tok", URL: "https://example.com/a.pdf"})
			return o.Error
		},
		"search": func() string {
			_, o, _ := GrillSearch(context.Background(), nil, GrillSearchInput{Token: "tok", Query: "q"})
			return o.Error
		},
		"projects": func() string {
			_, o, _ := GrillProjects(context.Background(), nil, GrillProjectsInput{Token: "tok"})
			return o.Error
		},
		"jobs_status": func() string {
			_, o, _ := GrillJobsStatus(context.Background(), nil, GrillJobsStatusInput{Token: "tok", JobIDs: []string{"j"}})
			return o.Results[0].Error
		},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(502)
			_, _ = w.Write([]byte(page))
		}))
		t.Setenv("POMA_API_BASE_URL", srv.URL)
		if e := run(); strings.Contains(e, leak) || !strings.Contains(e, "HTTP 502") {
			t.Errorf("%s: %q", name, e)
		}
		srv.Close()
	}
}

func TestLegacy402StillReadsAsCredits(t *testing.T) {
	for name, body := range map[string]string{"string code": `{"code":"quota_exceeded"}`, "plaintext": "quota exceeded"} {
		m, code := interpretAuthError(context.Background(), "tok", 402, []byte(body), "op")
		if code != CodePaymentRequired || !strings.Contains(m, "credits exhausted") {
			t.Errorf("%s: %q %q", name, code, m)
		}
	}
	if m, _ := interpretAuthError(context.Background(), "tok", 402, []byte(`{"reason":"storage_cap_exceeded","code":"quota_exceeded"}`), "op"); strings.Contains(m, "credits exhausted") {
		t.Errorf("an explicit reason must win over a legacy code: %s", m)
	}
}

func TestOrgaAccessUnavailable503(t *testing.T) {
	g, ok := ingestUnavailable(503, []byte(`{"reason":"orga_access_unavailable"}`), "op")
	if !ok || !g.Retryable || g.RetryAfterSeconds != 5 || !strings.Contains(g.Error, "NOT ingested") || !strings.Contains(g.Error, "HTTP 503") || strings.Contains(g.Error, "outcome is unknown") {
		t.Errorf("%+v", g)
	}
}

// A 403 that is not capacity, and a 2xx whose body is not the expected shape,
// must not relay the raw body (a proxy page or internal text).
func TestForbiddenAndParseErrorsDoNotEchoBody(t *testing.T) {
	const leak = "internal-host.corp.example"
	page := []byte("<html>" + leak + "</html>")
	if m, code := interpretAuthError(context.Background(), "tok", http.StatusForbidden, page, "op"); code != CodeForbidden || strings.Contains(m, leak) || strings.Contains(m, "Server:") {
		t.Errorf("403 html echoed: %q", m)
	}
	if m, _ := interpretAuthError(context.Background(), "tok", http.StatusForbidden, []byte(`{"error":"no access\n"}`), "op"); !strings.Contains(m, "Server: no access") || strings.Contains(m, "\n") {
		t.Errorf("403 json error not echoed cleanly: %q", m)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write(page)
	}))
	defer srv.Close()
	t.Setenv("POMA_API_BASE_URL", srv.URL)
	_, o, _ := GrillIngest(context.Background(), nil, GrillIngestInput{Token: "tok", URL: "https://example.com/a.pdf"})
	if o.Code != CodeParseError || strings.Contains(o.Error, leak) {
		t.Errorf("ingest parse error echoed: %+v", o.GrillError)
	}
}
