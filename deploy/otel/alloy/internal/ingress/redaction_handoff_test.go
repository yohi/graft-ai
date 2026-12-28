package ingress

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	collectortracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

func TestReceiver_redacts_and_serializes_before_queue_handoff(t *testing.T) {
	receiver, queue := newTestReceiver(t, 2)
	body := redactionPayload(t)
	request := httptest.NewRequest(http.MethodPost, "http://example.test/v1/traces", bytes.NewReader(body))
	request.RemoteAddr = "127.0.0.1:4318"
	request.Header.Set("Authorization", "Bearer ingest-token")
	request.Header.Set("Content-Type", "application/x-protobuf")
	response := httptest.NewRecorder()

	receiver.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", response.Code)
	}
	envelope, ok := queue.Dequeue(request.Context())
	if !ok {
		t.Fatal("redacted envelope was not enqueued")
	}
	if envelope.SamplingRatePPM != 500_000 {
		t.Fatalf("queued sampling rate ppm = %d, want 500000", envelope.SamplingRatePPM)
	}
	if len(envelope.Spans) != 1 || envelope.Spans[0].TraceID != "00112233445566778899aabbccddeeff" {
		t.Fatalf("queued redacted spans = %#v", envelope.Spans)
	}
	queued, err := json.Marshal(envelope)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(queued), "synthetic-private-") || strings.Contains(string(queued), "sk-live-secret") {
		t.Fatalf("content or credential reached ingress queue: %s", queued)
	}
	for _, key := range []string{"gen_ai.prompt_json", "gen_ai.input.messages"} {
		if _, ok := envelope.Spans[0].Attributes[key]; ok {
			t.Fatalf("%s reached ingress queue", key)
		}
	}
	if envelope.Spans[0].Name != "" || envelope.Spans[0].StatusMessage != "" {
		t.Fatal("free-form span text reached ingress queue")
	}
	if envelope.Spans[0].StatusCode != "ERROR" {
		t.Fatalf("span status = %q, want ERROR", envelope.Spans[0].StatusCode)
	}
}

func redactionPayload(t *testing.T) []byte {
	t.Helper()
	payload := &collectortracepb.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			ScopeSpans: []*tracepb.ScopeSpans{{
				Spans: []*tracepb.Span{{
					TraceId: []byte{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff},
					SpanId:  []byte{0x01, 0x12, 0x23, 0x34, 0x45, 0x56, 0x67, 0x78},
					Name:    "synthetic-private-span-name",
					Status:  &tracepb.Status{Code: tracepb.Status_STATUS_CODE_ERROR, Message: "synthetic-private-status-message"},
					Events: []*tracepb.Span_Event{{
						Name: "synthetic-private-event-name",
						Attributes: []*commonpb.KeyValue{
							{Key: "message", Value: stringValue("synthetic-private-event-attribute")},
						},
					}},
					Attributes: []*commonpb.KeyValue{
						{Key: "model", Value: stringValue("llama")},
						{Key: "gen_ai.prompt_json", Value: stringValue(`{"prompt":"synthetic-private-prompt","key":"sk-live-secret"}`)},
						{Key: "gen_ai.input.messages", Value: stringValue(`[{"content":"synthetic-private-message"}]`)},
					},
				}},
			}},
		}},
	}
	body, err := proto.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	return body
}

func stringValue(value string) *commonpb.AnyValue {
	return &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: value}}
}
