package ingress

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/yohi/graft-ai/deploy/otel/alloy/internal/fanout"
	"github.com/yohi/graft-ai/deploy/otel/alloy/internal/metrics"
	"github.com/yohi/graft-ai/deploy/otel/alloy/internal/redaction"
	"github.com/yohi/graft-ai/deploy/otel/alloy/internal/sampling"
	"github.com/yohi/graft-ai/deploy/otel/alloy/internal/selector"
	"github.com/yohi/graft-ai/deploy/otel/alloy/internal/wire"
	collectortracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

func TestReceiver_accepts_protobuf_and_enqueues_asynchronously(t *testing.T) {
	receiver, queue := newTestReceiver(t, 2)
	body := validOTLPBody(t, "protobuf")
	request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/x-protobuf", "")
	response := httptest.NewRecorder()

	receiver.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", response.Code)
	}
	envelope, ok := queue.Dequeue(request.Context())
	if !ok || len(envelope.Spans) != 1 || envelope.Spans[0].TraceID != "00112233445566778899aabbccddeeff" {
		t.Fatalf("envelope = %#v, ok = %v", envelope, ok)
	}
}

func TestReceiver_accepts_json_and_preserves_content_type(t *testing.T) {
	receiver, queue := newTestReceiver(t, 2)
	body := validOTLPBody(t, "json")
	request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/json", "")
	response := httptest.NewRecorder()

	receiver.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", response.Code)
	}
	envelope, ok := queue.Dequeue(request.Context())
	if !ok || len(envelope.Spans) != 1 {
		t.Fatalf("envelope = %#v, ok = %v", envelope, ok)
	}
}

func TestReceiver_returns_contract_status_reasons(t *testing.T) {
	tests := []struct {
		name       string
		path       string
		method     string
		remoteAddr string
		authority  string
		content    string
		encoding   string
		body       []byte
		wantStatus int
		wantReason string
	}{
		{name: "missing auth", path: "/v1/traces", method: http.MethodPost, remoteAddr: "127.0.0.1:4318", content: "application/x-protobuf", body: []byte("bad"), wantStatus: 401, wantReason: "auth"},
		{name: "untrusted source", path: "/v1/traces", method: http.MethodPost, remoteAddr: "198.51.100.1:4318", authority: "Bearer ingest-token", content: "application/x-protobuf", body: []byte("bad"), wantStatus: 403, wantReason: "untrusted_source"},
		{name: "unknown path", path: "/health", method: http.MethodPost, remoteAddr: "127.0.0.1:4318", authority: "Bearer ingest-token", content: "application/x-protobuf", body: []byte("bad"), wantStatus: 404, wantReason: "path"},
		{name: "wrong method", path: "/v1/traces", method: http.MethodGet, remoteAddr: "127.0.0.1:4318", authority: "Bearer ingest-token", content: "application/x-protobuf", body: []byte("bad"), wantStatus: 405, wantReason: "method"},
		{name: "malformed payload", path: "/v1/traces", method: http.MethodPost, remoteAddr: "127.0.0.1:4318", authority: "Bearer ingest-token", content: "application/x-protobuf", body: []byte("bad"), wantStatus: 400, wantReason: "parse"},
		{name: "content type mismatch", path: "/v1/traces", method: http.MethodPost, remoteAddr: "127.0.0.1:4318", authority: "Bearer ingest-token", content: "text/plain", body: []byte("bad"), wantStatus: 415, wantReason: "content_type"},
		{name: "compression", path: "/v1/traces", method: http.MethodPost, remoteAddr: "127.0.0.1:4318", authority: "Bearer ingest-token", content: "application/x-protobuf", encoding: "gzip", body: []byte("bad"), wantStatus: 415, wantReason: "compression"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			receiver, _ := newTestReceiver(t, 2)
			request := newIngestRequestForTest(t, "http://example.test"+tt.path, tt.method, tt.body, tt.remoteAddr, tt.authority, tt.content, tt.encoding)
			response := httptest.NewRecorder()

			receiver.ServeHTTP(response, request)

			if response.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d", response.Code, tt.wantStatus)
			}
			if tt.wantStatus == http.StatusMethodNotAllowed {
				if got := response.Header().Get("Allow"); got != http.MethodPost {
					t.Fatalf("Allow header = %q, want %q", got, http.MethodPost)
				}
			}
			assertReason(t, response.Body.Bytes(), tt.wantReason)
		})
	}
}

func TestReceiver_returns_413_when_body_exceeds_limit(t *testing.T) {
	receiver, _ := newTestReceiver(t, 2)
	body := bytes.Repeat([]byte("x"), 8*1024*1024+1)
	request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/x-protobuf", "")
	response := httptest.NewRecorder()

	receiver.ServeHTTP(response, request)

	if response.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", response.Code)
	}
	assertReason(t, response.Body.Bytes(), "body_size")
}

func TestReceiver_returns_200_capacity_reason_when_queue_is_full(t *testing.T) {
	receiver, _ := newTestReceiver(t, 1)
	body := validOTLPBody(t, "protobuf")
	var lastResponse *httptest.ResponseRecorder

	for range 2 {
		request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/x-protobuf", "")
		response := httptest.NewRecorder()
		receiver.ServeHTTP(response, request)
		lastResponse = response
		if response.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", response.Code)
		}
	}
	if got := lastResponse.Header().Get("X-OTel-Drop-Reason"); got != "capacity" {
		t.Fatalf("drop reason = %q, want capacity", got)
	}
	if got := lastResponse.Header().Get("X-OTel-Reason"); got != "capacity" {
		t.Fatalf("reason = %q, want capacity", got)
	}
	if got := receiver.Metrics().CapacityDrops; got != 1 {
		t.Fatalf("capacity drops = %d, want 1", got)
	}
}

func TestReceiver_returns_429_with_integer_retry_after_when_source_bucket_is_empty(t *testing.T) {
	receiver, _ := newTestReceiver(t, 64)
	body := validOTLPBody(t, "protobuf")
	for index := range 40 {
		request := httptest.NewRequest(http.MethodPost, "http://example.test/v1/traces", bytes.NewReader(body))
		request.RemoteAddr = "127.0.0.1:4318"
		request.Header.Set("Authorization", "Bearer ingest-token")
		request.Header.Set("Content-Type", "application/x-protobuf")
		response := httptest.NewRecorder()
		receiver.ServeHTTP(response, request)
		if response.Code != http.StatusOK {
			t.Fatalf("request %d status = %d, want 200", index, response.Code)
		}
	}

	request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/x-protobuf", "")
	response := httptest.NewRecorder()
	receiver.ServeHTTP(response, request)

	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429", response.Code)
	}
	if got := response.Header().Get("Retry-After"); got != "1" {
		t.Fatalf("Retry-After = %q, want integer 1", got)
	}
	assertReason(t, response.Body.Bytes(), "rate_limit")
	if got := receiver.Metrics().RateLimited; got != 1 {
		t.Fatalf("rate-limited count = %d, want 1", got)
	}
}

func newIngestRequest(t *testing.T, url string, body []byte, contentType string, encoding string) *http.Request {
	t.Helper()
	return newIngestRequestForTest(t, url, http.MethodPost, body, "127.0.0.1:4318", "Bearer ingest-token", contentType, encoding)
}

func newIngestRequestForTest(t *testing.T, url string, method string, body []byte, remoteAddr string, authority string, contentType string, encoding string) *http.Request {
	t.Helper()
	request := httptest.NewRequest(method, url, bytes.NewReader(body))
	request.RemoteAddr = remoteAddr
	request.Header.Set("Authorization", authority)
	request.Header.Set("Content-Type", contentType)
	if encoding != "" {
		request.Header.Set("Content-Encoding", encoding)
	}
	return request
}

func TestReceiver_enqueues_multiple_spans_from_one_request(t *testing.T) {
	receiver, queue := newTestReceiver(t, 4)
	body := validMultiSpanOTLPBody(t, "protobuf")
	request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/x-protobuf", "")
	response := httptest.NewRecorder()

	receiver.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", response.Code)
	}
	envelope, ok := queue.Dequeue(request.Context())
	if !ok || len(envelope.Spans) != 2 {
		t.Fatalf("envelope = %#v, ok = %v, want one request envelope with two spans", envelope, ok)
	}
	wantTraceIDs := []string{"00112233445566778899aabbccddeeff", "ffeeddccbbaa99887766554433221100"}
	for index, want := range wantTraceIDs {
		if envelope.Spans[index].TraceID != want {
			t.Fatalf("span %d trace ID = %q, want %q", index, envelope.Spans[index].TraceID, want)
		}
	}
}

func TestReceiver_and_wires_do_not_retain_bytes_canaries(t *testing.T) {
	const paddedCanary = "synthetic-private-canary"
	const paddedEncoding = "c3ludGhldGljLXByaXZhdGUtY2FuYXJ5"
	const unpaddedCanary = "abc123xyz"
	const unpaddedEncoding = "YWJjMTIzeHl6"
	payload := &collectortracepb.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{
				{Key: "service.name", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_BytesValue{BytesValue: []byte(unpaddedCanary)}}},
				stringAttribute("service.version", "version-1"),
			}},
			ScopeSpans: []*tracepb.ScopeSpans{{
				Spans: []*tracepb.Span{{
					TraceId: []byte{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff},
					SpanId:  []byte{0x01, 0x12, 0x23, 0x34, 0x45, 0x56, 0x67, 0x78},
					Name:    "cf.aig.request",
					Kind:    tracepb.Span_SPAN_KIND_SERVER,
					Attributes: []*commonpb.KeyValue{
						{Key: "model", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_BytesValue{BytesValue: []byte(paddedCanary)}}},
						{Key: "gen_ai.request.model", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_KvlistValue{KvlistValue: &commonpb.KeyValueList{Values: []*commonpb.KeyValue{
							{Key: "nested", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_BytesValue{BytesValue: []byte(unpaddedCanary)}}},
						}}}}},
						stringAttribute("provider", "provider-a"),
						intAttribute("status_code", 200),
						{Key: "cost_usd", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_DoubleValue{DoubleValue: 0}}},
						{Key: "gen_ai.duration_ms", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_DoubleValue{DoubleValue: 125.5}}},
						stringAttribute("env", "test"),
						stringAttribute("gateway", "main"),
					},
				}},
			}},
		}},
	}
	body, err := proto.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal OTLP protobuf: %v", err)
	}
	receiver, queue := newTestReceiver(t, 2)
	request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/x-protobuf", "")
	response := httptest.NewRecorder()
	receiver.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", response.Code)
	}
	envelope, ok := queue.Dequeue(request.Context())
	if !ok || len(envelope.Spans) != 1 {
		t.Fatalf("queue envelope = %#v, ok = %v", envelope, ok)
	}
	if !envelope.Spans[0].Status.PayloadDropped || envelope.Spans[0].Status.PayloadDropReason != "unsafe_attribute_dropped" {
		t.Fatalf("Queue bytes-drop status = %#v, want unsafe_attribute_dropped", envelope.Spans[0].Status)
	}
	queueBytes, err := json.Marshal(envelope)
	if err != nil {
		t.Fatal(err)
	}

	requestSelector, err := selector.NewRequestSelector(4, 1<<20, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	requestSelector.AddAt(envelope.Spans[0], time.Now())
	selected := requestSelector.FlushAll()
	sampler, err := sampling.NewSampler("synthetic-canary-test")
	if err != nil {
		t.Fatal(err)
	}
	result, err := fanout.NewFanOut(sampler).Trace(selected[0], sampling.MaxRatePPM)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Loki) != 1 {
		t.Fatalf("Loki records = %d, want 1", len(result.Loki))
	}
	if got := string(result.Loki[0].Fields["cost_usd"]); got != "0" {
		t.Fatalf("Loki cost_usd = %s, want explicit zero", got)
	}
	if got := string(result.Loki[0].Fields["duration_ms"]); got != "125.5" {
		t.Fatalf("Loki duration_ms = %s, want alias value 125.5", got)
	}
	if got := string(result.Loki[0].Fields["payload_dropped"]); got != "true" {
		t.Fatalf("Loki payload_dropped = %s, want true", got)
	}
	if got := string(result.Loki[0].Fields["payload_drop_reason"]); got != `"unsafe_attribute_dropped"` {
		t.Fatalf("Loki payload_drop_reason = %s, want unsafe_attribute_dropped", got)
	}
	if len(result.Tempo) != 1 || string(result.Tempo[0].Attributes["duration_ms"]) != "125.5" {
		t.Fatalf("Tempo attributes = %#v, want duration_ms alias 125.5", result.Tempo)
	}
	if got := string(result.Tempo[0].Attributes["cost_usd"]); got != "0" {
		t.Fatalf("Tempo cost_usd = %s, want explicit zero", got)
	}
	durationFound := false
	for _, sample := range result.Metrics.Samples {
		if sample.Name == metrics.DurationMetric {
			durationFound = sample.Value == 0.1255
		}
	}
	if !durationFound {
		t.Fatalf("metrics = %#v, want 0.1255 seconds from 125.5 ms alias", result.Metrics.Samples)
	}
	tempoPayload, err := wire.EncodeTempo(result.Tempo)
	if err != nil {
		t.Fatal(err)
	}
	lokiPayload, err := wire.EncodeLoki(result.Loki)
	if err != nil {
		t.Fatal(err)
	}
	metricsPayload, err := wire.EncodeMetrics(result.Metrics, 1, 2)
	if err != nil {
		t.Fatal(err)
	}

	for label, output := range map[string][]byte{
		"queue": queueBytes, "Tempo": tempoPayload, "Loki": lokiPayload, "metrics": metricsPayload,
	} {
		for _, canary := range []string{paddedCanary, paddedEncoding, unpaddedCanary, unpaddedEncoding} {
			if strings.Contains(string(output), canary) {
				t.Errorf("%s payload retained a synthetic bytes canary", label)
			}
		}
	}
}

func TestReceiver_marks_dropped_bytes_values_without_retaining_them(t *testing.T) {
	const spanCanary = "synthetic-span-bytes-canary"
	const resourceCanary = "synthetic-resource-bytes-canary"
	payload := &collectortracepb.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{
				{Key: "service.name", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_BytesValue{BytesValue: []byte(resourceCanary)}}},
			}},
			ScopeSpans: []*tracepb.ScopeSpans{{
				Spans: []*tracepb.Span{{
					TraceId: []byte{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff},
					SpanId:  []byte{0x01, 0x12, 0x23, 0x34, 0x45, 0x56, 0x67, 0x78},
					Name:    "cf.aig.request",
					Attributes: []*commonpb.KeyValue{
						{Key: "model", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_BytesValue{BytesValue: []byte(spanCanary)}}},
					},
				}},
			}},
		}},
	}
	body, err := proto.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal OTLP protobuf: %v", err)
	}
	receiver, queue := newTestReceiver(t, 2)
	request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/x-protobuf", "")
	response := httptest.NewRecorder()
	receiver.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", response.Code)
	}
	envelope, ok := queue.Dequeue(request.Context())
	if !ok || len(envelope.Spans) != 1 {
		t.Fatalf("queue envelope = %#v, ok = %v", envelope, ok)
	}
	if !envelope.Spans[0].Status.PayloadDropped {
		t.Fatal("Queue span did not report dropped BytesValue attributes")
	}
	if got := envelope.Spans[0].Status.PayloadDropReason; got != "unsafe_attribute_dropped" {
		t.Fatalf("Queue drop reason = %q, want unsafe_attribute_dropped", got)
	}
	queueBytes, err := json.Marshal(envelope)
	if err != nil {
		t.Fatal(err)
	}

	requestSelector, err := selector.NewRequestSelector(4, 1<<20, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	requestSelector.AddAt(envelope.Spans[0], time.Now())
	selected := requestSelector.FlushAll()
	sampler, err := sampling.NewSampler("synthetic-bytes-value-test")
	if err != nil {
		t.Fatal(err)
	}
	result, err := fanout.NewFanOut(sampler).Trace(selected[0], sampling.MaxRatePPM)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Loki) != 1 {
		t.Fatalf("Loki records = %d, want 1", len(result.Loki))
	}
	if got := string(result.Loki[0].Fields["payload_dropped"]); got != "true" {
		t.Fatalf("Loki payload_dropped = %s, want true", got)
	}
	if got := string(result.Loki[0].Fields["payload_drop_reason"]); got != `"unsafe_attribute_dropped"` {
		t.Fatalf("Loki payload_drop_reason = %s, want unsafe_attribute_dropped", got)
	}

	tempoBytes, err := json.Marshal(result.Tempo)
	if err != nil {
		t.Fatal(err)
	}
	lokiBytes, err := json.Marshal(result.Loki)
	if err != nil {
		t.Fatal(err)
	}
	metricsBytes, err := wire.EncodeMetrics(result.Metrics, 1, 2)
	if err != nil {
		t.Fatal(err)
	}
	for label, output := range map[string][]byte{
		"queue": queueBytes, "Tempo": tempoBytes, "Loki": lokiBytes, "metrics": metricsBytes,
	} {
		for _, canary := range []string{spanCanary, resourceCanary, base64.StdEncoding.EncodeToString([]byte(spanCanary)), base64.StdEncoding.EncodeToString([]byte(resourceCanary))} {
			if strings.Contains(string(output), canary) {
				t.Errorf("%s payload retained a synthetic BytesValue canary", label)
			}
		}
	}

	controlPayload := &collectortracepb.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{
				stringAttribute("service.name", "service-a"),
			}},
			ScopeSpans: []*tracepb.ScopeSpans{{
				Spans: []*tracepb.Span{{
					TraceId: []byte{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff},
					SpanId:  []byte{0x01, 0x12, 0x23, 0x34, 0x45, 0x56, 0x67, 0x78},
					Name:    "cf.aig.request",
					Attributes: []*commonpb.KeyValue{
						stringAttribute("model", "model-a"),
					},
				}},
			}},
		}},
	}
	controlBody, err := proto.Marshal(controlPayload)
	if err != nil {
		t.Fatalf("marshal control OTLP protobuf: %v", err)
	}
	controlRequest := newIngestRequest(t, "http://example.test/v1/traces", controlBody, "application/x-protobuf", "")
	controlResponse := httptest.NewRecorder()
	receiver.ServeHTTP(controlResponse, controlRequest)
	if controlResponse.Code != http.StatusOK {
		t.Fatalf("control status = %d, want 200", controlResponse.Code)
	}
	controlEnvelope, ok := queue.Dequeue(controlRequest.Context())
	if !ok || len(controlEnvelope.Spans) != 1 {
		t.Fatalf("control queue envelope = %#v, ok = %v", controlEnvelope, ok)
	}
	if controlEnvelope.Spans[0].Status.PayloadDropped || controlEnvelope.Spans[0].Status.PayloadDropReason != "" {
		t.Fatalf("ordinary string attributes reported a drop: %#v", controlEnvelope.Spans[0].Status)
	}
}

func TestReceiver_drops_whole_request_when_queue_lacks_capacity_for_envelope(t *testing.T) {
	receiver, queue := newTestReceiver(t, 1)
	if !queue.Enqueue(Envelope{Spans: []redaction.RedactedSpan{{Span: redaction.Span{TraceID: "existing"}}}}) {
		t.Fatal("failed to seed ingress queue")
	}
	body := validMultiSpanOTLPBody(t, "protobuf")
	request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/x-protobuf", "")
	response := httptest.NewRecorder()

	receiver.ServeHTTP(response, request)

	if response.Code != http.StatusOK || response.Header().Get("X-OTel-Drop-Reason") != "capacity" {
		t.Fatalf("status = %d, drop reason = %q, want 200/capacity", response.Code, response.Header().Get("X-OTel-Drop-Reason"))
	}
	first, ok := queue.Dequeue(request.Context())
	if !ok || len(first.Spans) != 1 || first.Spans[0].TraceID != "existing" {
		t.Fatalf("queue retained = %#v, ok = %v, want existing envelope only", first, ok)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, ok := queue.Dequeue(ctx); ok {
		t.Fatal("part of rejected request remained in queue")
	}
}

func TestReceiver_records_partial_acceptance_when_some_spans_are_dropped(t *testing.T) {
	receiver, queue := newTestReceiver(t, 4)
	body := mixedTraceOTLPBody(t)
	request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/x-protobuf", "")
	response := httptest.NewRecorder()

	receiver.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", response.Code)
	}
	envelope, ok := queue.Dequeue(request.Context())
	if !ok || len(envelope.Spans) != 1 || envelope.Spans[0].TraceID != "00112233445566778899aabbccddeeff" {
		t.Fatalf("valid envelope = %#v, ok = %v", envelope, ok)
	}
	if got := receiver.Metrics().Accepted; got != 1 {
		t.Fatalf("accepted = %d, want 1", got)
	}
}

func TestReceiver_keeps_redacted_span_when_metadata_exceeds_log_line_size(t *testing.T) {
	receiver, queue := newTestReceiver(t, 4)
	body := oversizedMetadataOTLPBody(t)
	request := newIngestRequest(t, "http://example.test/v1/traces", body, "application/x-protobuf", "")
	response := httptest.NewRecorder()

	receiver.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", response.Code)
	}
	if got := receiver.Metrics().SizeDrops; got != 0 {
		t.Fatalf("size drops = %d, want 0 before backend projection", got)
	}
	if got := receiver.Metrics().Accepted; got != 1 {
		t.Fatalf("accepted = %d, want 1", got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, ok := queue.Dequeue(ctx); !ok {
		t.Fatalf("expected redacted span to be enqueued")
	}
}
