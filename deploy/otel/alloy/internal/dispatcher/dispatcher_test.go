package dispatcher

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	collectormetricspb "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	collectortracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/protobuf/proto"
)

func TestDispatcher_handoff_sends_each_backend_independently(t *testing.T) {
	received := make(chan struct {
		backend Backend
		body    []byte
	}, 3)
	servers := make(map[Backend]*httptest.Server)
	for _, backend := range []Backend{Tempo, Loki, Prometheus} {
		servers[backend] = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
			body, err := io.ReadAll(request.Body)
			if err != nil {
				t.Errorf("read request body: %v", err)
			}
			received <- struct {
				backend Backend
				body    []byte
			}{backend: backend, body: body}
			writer.WriteHeader(http.StatusOK)
		}))
		defer servers[backend].Close()
	}

	dispatcher, err := NewDispatcher(DispatcherConfig{
		Client: &http.Client{Timeout: time.Second},
		Backends: map[Backend]BackendConfig{
			Tempo:      {URL: servers[Tempo].URL, MaxItems: 2, MaxBytes: 1024},
			Loki:       {URL: servers[Loki].URL, MaxItems: 2, MaxBytes: 1024},
			Prometheus: {URL: servers[Prometheus].URL, MaxItems: 2, MaxBytes: 1024},
		},
	})
	if err != nil {
		t.Fatalf("new dispatcher: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	dispatcher.Start(ctx)
	defer func() {
		dispatcher.Close()
		cancel()
	}()

	for _, output := range []Output{
		{Backend: Tempo, TraceID: "trace", Payload: []byte("tempo"), ContentType: "application/x-protobuf"},
		{Backend: Loki, TraceID: "trace", Payload: []byte("loki"), ContentType: "application/json"},
		{Backend: Prometheus, TraceID: "trace", Payload: []byte("metrics"), ContentType: "application/x-protobuf"},
	} {
		if result := dispatcher.Handoff(output); result.Dropped {
			t.Fatalf("handoff dropped %s: %s", output.Backend, result.Reason)
		}
	}

	receivedBodies := make(map[Backend][]byte, 3)
	for range 3 {
		select {
		case item := <-received:
			receivedBodies[item.backend] = item.body
		case <-time.After(time.Second):
			t.Fatal("backend output was not delivered")
		}
	}
	if string(receivedBodies[Tempo]) != "tempo" || string(receivedBodies[Loki]) != "loki" || string(receivedBodies[Prometheus]) != "metrics" {
		t.Fatalf("received = %#v", receivedBodies)
	}
}

func TestDispatcher_uses_direct_client_only_for_openobserve(t *testing.T) {
	var openObserveRequests, proxyRequests int
	openObserve := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		openObserveRequests++
		writer.WriteHeader(http.StatusOK)
	}))
	defer openObserve.Close()
	proxy := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		proxyRequests++
		writer.WriteHeader(http.StatusOK)
	}))
	defer proxy.Close()
	proxyURL, err := url.Parse(proxy.URL)
	if err != nil {
		t.Fatalf("parse proxy URL: %v", err)
	}

	dispatcher, err := NewDispatcher(DispatcherConfig{
		Client: &http.Client{
			Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)},
			Timeout:   time.Second,
		},
		Backends: map[Backend]BackendConfig{
			OpenObserveTraces: {URL: openObserve.URL, MaxItems: 1, MaxBytes: 1024},
			Tempo:             {URL: openObserve.URL, MaxItems: 1, MaxBytes: 1024},
		},
	})
	if err != nil {
		t.Fatalf("new dispatcher: %v", err)
	}
	for _, backend := range []Backend{OpenObserveTraces, Tempo} {
		if err := dispatcher.send(context.Background(), backend, dispatcher.queues[backend].config, Output{
			Backend: backend, Payload: []byte("synthetic"), ContentType: "application/x-protobuf",
		}); err != nil {
			t.Fatalf("send %s: %v", backend, err)
		}
	}
	if openObserveRequests != 1 || proxyRequests != 1 {
		t.Fatalf("direct OpenObserve requests = %d, proxy requests = %d; want 1 each", openObserveRequests, proxyRequests)
	}
}

func TestDispatcher_rejectsOpenObserveRedirectWithoutSendingPayloadToTarget(t *testing.T) {
	var redirectedRequests int
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		redirectedRequests++
		writer.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()
	openObserve := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Location", redirectTarget.URL)
		writer.WriteHeader(http.StatusTemporaryRedirect)
	}))
	defer openObserve.Close()

	dispatcher, err := NewDispatcher(DispatcherConfig{
		Client: &http.Client{Timeout: time.Second},
		Backends: map[Backend]BackendConfig{
			OpenObserveTraces: {URL: openObserve.URL, Headers: map[string]string{"Authorization": "Basic synthetic"}, MaxItems: 1, MaxBytes: 1024},
		},
	})
	if err != nil {
		t.Fatalf("new dispatcher: %v", err)
	}
	err = dispatcher.send(context.Background(), OpenObserveTraces, dispatcher.queues[OpenObserveTraces].config, Output{
		Backend: OpenObserveTraces, Payload: []byte("synthetic-payload"), ContentType: "application/x-protobuf",
	})
	if err == nil {
		t.Fatal("OpenObserve redirect was treated as successful delivery")
	}
	if redirectedRequests != 0 {
		t.Fatalf("redirect target received %d requests, want 0", redirectedRequests)
	}
}

func TestRetryPolicy_retries_transient_statuses_only(t *testing.T) {
	policy := DefaultRetryPolicy()
	for _, status := range []int{http.StatusRequestTimeout, http.StatusTooManyRequests, http.StatusInternalServerError} {
		if !policy.Retryable(&HTTPError{Status: status}) {
			t.Fatalf("status %d was not retryable", status)
		}
	}
	if policy.Retryable(&HTTPError{Status: http.StatusBadRequest}) {
		t.Fatal("status 400 was retryable")
	}
	if policy.Retryable(&HTTPError{Status: http.StatusTemporaryRedirect}) {
		t.Fatal("status 307 was retryable")
	}
}

func TestRetryPolicy_clamps_wait_delay_to_five_seconds(t *testing.T) {
	policy := DefaultRetryPolicy()
	policy.Backoff = []time.Duration{10 * time.Second, 20 * time.Second}
	policy.Jitter = func(d time.Duration) time.Duration { return d }
	policy.Sleep = func(ctx context.Context, d time.Duration) error {
		if d > 5*time.Second {
			t.Fatalf("delay %v exceeds 5s cap", d)
		}
		return nil
	}
	for i := range len(policy.Backoff) {
		if err := policy.wait(context.Background(), i); err != nil {
			t.Fatalf("wait %d: %v", i, err)
		}
	}
}

func TestDispatcher_records_evicted_items_as_queue_drops(t *testing.T) {
	dispatcher, err := NewDispatcher(DispatcherConfig{Backends: map[Backend]BackendConfig{
		Tempo: {URL: "http://tempo.invalid", MaxItems: 1, MaxBytes: 1024},
	}})
	if err != nil {
		t.Fatalf("new dispatcher: %v", err)
	}
	first := Output{Backend: Tempo, TraceID: "first", Payload: []byte("first"), ReceivedAt: time.Unix(1, 0)}
	second := Output{Backend: Tempo, TraceID: "second", Payload: []byte("second"), ReceivedAt: time.Unix(2, 0)}
	if result := dispatcher.Handoff(first); result.Dropped {
		t.Fatalf("first handoff dropped: %s", result.Reason)
	}
	result := dispatcher.Handoff(second)
	if result.Dropped || result.Evicted != 1 {
		t.Fatalf("second handoff = %#v, want accepted with one eviction", result)
	}
	snapshot := dispatcher.SnapshotAt(time.Unix(3, 0))
	if snapshot.Drops[Tempo] != 1 || snapshot.DropReasons[Tempo]["queue_capacity"] != 1 {
		t.Fatalf("drop metrics = %#v, want one queue_capacity drop", snapshot)
	}
	if snapshot.QueueUtilization[Tempo] != 1 {
		t.Fatalf("queue utilization = %#v, want full queue", snapshot.QueueUtilization)
	}
	if snapshot.QueueOldestAgeSeconds[Tempo] != 1 {
		t.Fatalf("queue oldest age = %#v, want one second", snapshot.QueueOldestAgeSeconds)
	}
}

func TestDispatcher_records_unconfigured_backend_drop_reason(t *testing.T) {
	dispatcher, err := NewDispatcher(DispatcherConfig{Backends: map[Backend]BackendConfig{
		Tempo: {URL: "http://tempo.invalid", MaxItems: 1, MaxBytes: 1024},
	}})
	if err != nil {
		t.Fatalf("new dispatcher: %v", err)
	}

	result := dispatcher.Handoff(Output{Backend: Loki, Payload: []byte("loki")})
	if !result.Dropped || result.Reason != "backend_unconfigured" {
		t.Fatalf("handoff result = %#v, want backend_unconfigured drop", result)
	}

	snapshot := dispatcher.SnapshotAt(time.Unix(3, 0))
	if snapshot.Drops[Loki] != 1 || snapshot.DropReasons[Loki]["backend_unconfigured"] != 1 {
		t.Fatalf("drop metrics = %#v, want backend_unconfigured reason", snapshot)
	}
}

func TestDispatcher_failure_log_omits_response_body_and_url(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		// Backends may echo rejected telemetry back in their error responses.
		writer.WriteHeader(http.StatusBadRequest)
		_, _ = io.Copy(writer, request.Body)
	}))
	defer server.Close()

	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	defer slog.SetDefault(previous)

	dispatcher, err := NewDispatcher(DispatcherConfig{
		Client: &http.Client{Timeout: time.Second},
		Backends: map[Backend]BackendConfig{
			OpenObserveLogs: {URL: server.URL + "/push?key=query-secret", MaxItems: 1, MaxBytes: 1024},
		},
	})
	if err != nil {
		t.Fatalf("new dispatcher: %v", err)
	}
	dispatcher.Start(context.Background())
	dispatcher.Handoff(Output{Backend: OpenObserveLogs, TraceID: "trace", Payload: []byte("ingested-telemetry"), ContentType: "application/json"})
	dispatcher.Close()

	output := logs.String()
	for _, forbidden := range []string{"ingested-telemetry", "query-secret"} {
		if strings.Contains(output, forbidden) {
			t.Fatalf("failure log leaked %q: %s", forbidden, output)
		}
	}
	for _, required := range []string{"backend=openobserve-logs", "status=400"} {
		if !strings.Contains(output, required) {
			t.Fatalf("failure log is missing %q: %s", required, output)
		}
	}
}

func TestDispatcher_openobserveOTLPResponsesAreObservedWithoutRetry(t *testing.T) {
	partialTrace, err := proto.Marshal(&collectortracepb.ExportTraceServiceResponse{
		PartialSuccess: &collectortracepb.ExportTracePartialSuccess{
			RejectedSpans: 2,
			ErrorMessage:  "raw-error-secret",
		},
	})
	if err != nil {
		t.Fatalf("marshal trace response: %v", err)
	}
	partialMetrics, err := proto.Marshal(&collectormetricspb.ExportMetricsServiceResponse{
		PartialSuccess: &collectormetricspb.ExportMetricsPartialSuccess{
			RejectedDataPoints: 3,
			ErrorMessage:       "raw-error-secret",
		},
	})
	if err != nil {
		t.Fatalf("marshal metrics response: %v", err)
	}
	warningTrace, err := proto.Marshal(&collectortracepb.ExportTraceServiceResponse{
		PartialSuccess: &collectortracepb.ExportTracePartialSuccess{ErrorMessage: "raw-warning-secret"},
	})
	if err != nil {
		t.Fatalf("marshal trace warning: %v", err)
	}
	negativeTrace, err := proto.Marshal(&collectortracepb.ExportTraceServiceResponse{
		PartialSuccess: &collectortracepb.ExportTracePartialSuccess{RejectedSpans: -1},
	})
	if err != nil {
		t.Fatalf("marshal negative trace response: %v", err)
	}

	for _, test := range []struct {
		name       string
		backend    Backend
		body       []byte
		wantReason string
		wantCount  string
	}{
		{name: "trace partial rejection", backend: OpenObserveTraces, body: partialTrace, wantReason: "partial_rejection", wantCount: "rejected=2"},
		{name: "metrics partial rejection", backend: OpenObserveMetrics, body: partialMetrics, wantReason: "partial_rejection", wantCount: "rejected=3"},
		{name: "trace warning", backend: OpenObserveTraces, body: warningTrace, wantReason: "server_warning", wantCount: "rejected=0"},
		{name: "unparseable trace response", backend: OpenObserveTraces, body: []byte("raw-error-secret"), wantReason: "response_unparseable", wantCount: "rejected=0"},
		{name: "negative rejected count", backend: OpenObserveTraces, body: negativeTrace, wantReason: "response_unparseable", wantCount: "rejected=0"},
		{name: "oversized response", backend: OpenObserveMetrics, body: bytes.Repeat([]byte{0}, maxDrainBytes+1), wantReason: "response_too_large", wantCount: "rejected=0"},
		{name: "complete success", backend: OpenObserveTraces, body: []byte{}, wantReason: "", wantCount: ""},
		{name: "Loki push keeps its separate contract", backend: OpenObserveLogs, body: []byte("opaque Loki response"), wantReason: "", wantCount: ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			requests := 0
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				requests++
				writer.WriteHeader(http.StatusOK)
				_, _ = writer.Write(test.body)
			}))
			defer server.Close()

			var logs bytes.Buffer
			previous := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
			defer slog.SetDefault(previous)

			dispatcher, err := NewDispatcher(DispatcherConfig{
				Client: &http.Client{Timeout: time.Second},
				Backends: map[Backend]BackendConfig{
					test.backend: {URL: server.URL + "/?credential=secret", MaxItems: 1, MaxBytes: 1024},
				},
			})
			if err != nil {
				t.Fatalf("new dispatcher: %v", err)
			}
			config := dispatcher.queues[test.backend].config
			if err := dispatcher.sendWithRetry(context.Background(), test.backend, config, Output{}); err != nil {
				t.Fatalf("sendWithRetry: %v", err)
			}
			if requests != 1 {
				t.Fatalf("requests = %d, want one attempt", requests)
			}

			output := logs.String()
			for _, forbidden := range []string{"raw-error-secret", "raw-warning-secret", "credential=secret"} {
				if strings.Contains(output, forbidden) {
					t.Fatalf("log leaked %q: %s", forbidden, output)
				}
			}
			if test.wantReason == "" {
				if output != "" {
					t.Fatalf("complete success logged partial response: %s", output)
				}
				return
			}
			for _, required := range []string{"backend=" + string(test.backend), "reason=" + test.wantReason, test.wantCount} {
				if !strings.Contains(output, required) {
					t.Fatalf("log is missing %q: %s", required, output)
				}
			}
		})
	}
}
