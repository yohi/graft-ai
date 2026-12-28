package ingress

import (
	"encoding/json"
	"math"
	"testing"

	collectortracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

func TestAnyValueJSON_handles_non_finite_double_values(t *testing.T) {
	tests := []struct {
		name  string
		value float64
	}{
		{name: "NaN", value: math.NaN()},
		{name: "positive infinity", value: math.Inf(1)},
		{name: "negative infinity", value: math.Inf(-1)},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			value := &commonpb.AnyValue{Value: &commonpb.AnyValue_DoubleValue{DoubleValue: tt.value}}
			got := anyValueJSON(value)
			if string(got) != "null" {
				t.Fatalf("anyValueJSON(non-finite) = %q, want null", got)
			}
			if !json.Valid(got) {
				t.Fatalf("anyValueJSON(non-finite) returned invalid JSON: %q", got)
			}
		})
	}
}

func TestAnyValueJSON_preserves_finite_double_value(t *testing.T) {
	value := &commonpb.AnyValue{Value: &commonpb.AnyValue_DoubleValue{DoubleValue: 3.14}}
	got := anyValueJSON(value)
	var parsed float64
	if err := json.Unmarshal(got, &parsed); err != nil {
		t.Fatalf("json.Unmarshal(%q): %v", got, err)
	}
	if parsed != 3.14 {
		t.Fatalf("parsed value = %v, want 3.14", parsed)
	}
}

func TestDecodeSpans_projects_every_valid_span_individually(t *testing.T) {
	body := validMultiSpanOTLPBody(t, "protobuf")
	spans, err := decodeSpans(body, "application/x-protobuf")
	if err != nil {
		t.Fatalf("decode spans: %v", err)
	}
	if len(spans) != 2 {
		t.Fatalf("got %d spans, want 2", len(spans))
	}
	wantTraceIDs := []string{"00112233445566778899aabbccddeeff", "ffeeddccbbaa99887766554433221100"}
	for i, want := range wantTraceIDs {
		if spans[i].TraceID != want {
			t.Fatalf("span[%d].TraceID = %q, want %q", i, spans[i].TraceID, want)
		}
	}
}

func TestDecodeSpans_skips_invalid_trace_ids(t *testing.T) {
	body := mixedTraceOTLPBody(t)
	spans, err := decodeSpans(body, "application/x-protobuf")
	if err != nil {
		t.Fatalf("decode spans: %v", err)
	}
	if len(spans) != 1 {
		t.Fatalf("got %d spans, want 1", len(spans))
	}
	if spans[0].TraceID != "00112233445566778899aabbccddeeff" {
		t.Fatalf("TraceID = %q, want valid trace id", spans[0].TraceID)
	}
}

func TestDecodeSpans_normalizes_proto_request_fields_for_selector(t *testing.T) {
	payload := validRequestSpanOTLPBody(t)

	spans, err := decodeSpans(payload, "application/x-protobuf")
	if err != nil {
		t.Fatalf("decode spans: %v", err)
	}
	if len(spans) != 1 {
		t.Fatalf("got %d spans, want 1", len(spans))
	}
	span := spans[0]
	if got := string(span.Attributes["span.kind"]); got != `"server"` {
		t.Fatalf("span.kind = %s, want server attribute", got)
	}
	if got := string(span.Attributes["parent_span_id"]); got != `""` {
		t.Fatalf("parent_span_id = %s, want empty root value", got)
	}
	if span.Name != "request" {
		t.Fatalf("name = %q, want request", span.Name)
	}
}

func TestDecodeSpans_normalizesCloudflareGenAIProvider(t *testing.T) {
	payload := requestSpanOTLPBody(t, []*commonpb.KeyValue{
		stringAttribute("gen_ai.request.model", "request-model"),
		stringAttribute("gen_ai.response.model", "response-model"),
		stringAttribute("gen_ai.model.provider", "provider-a"),
		stringAttribute("gen_ai.operation.name", "chat"),
		intAttribute("gen_ai.usage.input_tokens", 12),
		intAttribute("gen_ai.usage.output_tokens", 8),
		intAttribute("gen_ai.usage.total_tokens", 20),
		intAttribute("gen_ai.usage.cost", 3),
		intAttribute("http.response.status_code", 200),
		stringAttribute("gateway", "main"),
		stringAttribute("env", "prod"),
	})

	spans, err := decodeSpans(payload, "application/x-protobuf")
	if err != nil {
		t.Fatalf("decodeSpans() error = %v", err)
	}
	for key, want := range map[string]string{
		"model":                 `"request-model"`,
		"provider":              `"provider-a"`,
		"gen_ai.provider.name":  `"provider-a"`,
		"gen_ai.request.model":  `"request-model"`,
		"gen_ai.response.model": `"response-model"`,
		"gen_ai.operation.name": `"chat"`,
		"input_tokens":          "12",
		"output_tokens":         "8",
		"total_tokens":          "20",
		"cost_usd":              "3",
		"status_code":           "200",
		"gateway":               `"main"`,
		"env":                   `"prod"`,
	} {
		if got := string(spans[0].Attributes[key]); got != want {
			t.Fatalf("%s = %s, want %s", key, got, want)
		}
	}
	if _, ok := spans[0].Attributes["gen_ai.response.model"]; !ok {
		t.Fatal("response model was not preserved independently")
	}
	if got := string(spans[0].Attributes["gen_ai.response.model"]); got != `"response-model"` {
		t.Fatalf("response model = %s, want response-model", got)
	}
}

func TestDecodeSpans_does_not_infer_response_model_from_request_model(t *testing.T) {
	payload := requestSpanOTLPBody(t, []*commonpb.KeyValue{
		stringAttribute("gen_ai.request.model", "request-model"),
	})

	spans, err := decodeSpans(payload, "application/x-protobuf")
	if err != nil {
		t.Fatalf("decodeSpans() error = %v", err)
	}
	if _, ok := spans[0].Attributes["gen_ai.response.model"]; ok {
		t.Fatal("response model was synthesized from request model")
	}
}

func TestDecodeSpans_normalizes_legacy_safe_usage_for_genai_consumers(t *testing.T) {
	payload := requestSpanOTLPBody(t, []*commonpb.KeyValue{
		stringAttribute("provider", "provider-a"),
		intAttribute("input_tokens", 12),
		intAttribute("output_tokens", 8),
		intAttribute("total_tokens", 20),
		intAttribute("cost_usd", 3),
	})

	spans, err := decodeSpans(payload, "application/x-protobuf")
	if err != nil {
		t.Fatalf("decodeSpans() error = %v", err)
	}
	for key, want := range map[string]string{
		"provider":                   `"provider-a"`,
		"gen_ai.provider.name":       `"provider-a"`,
		"input_tokens":               "12",
		"gen_ai.usage.input_tokens":  "12",
		"output_tokens":              "8",
		"gen_ai.usage.output_tokens": "8",
		"total_tokens":               "20",
		"gen_ai.usage.total_tokens":  "20",
		"cost_usd":                   "3",
		"gen_ai.usage.cost":          "3",
	} {
		if got := string(spans[0].Attributes[key]); got != want {
			t.Errorf("%s = %s, want %s", key, got, want)
		}
	}
	if _, ok := spans[0].Attributes["gen_ai.response.model"]; ok {
		t.Fatal("response model was inferred from legacy model absence")
	}
}

func requestSpanOTLPBody(t *testing.T, attributes []*commonpb.KeyValue) []byte {
	t.Helper()
	payload := &collectortracepb.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			ScopeSpans: []*tracepb.ScopeSpans{{
				Spans: []*tracepb.Span{{
					TraceId:    []byte{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff},
					SpanId:     []byte{0x01, 0x12, 0x23, 0x34, 0x45, 0x56, 0x67, 0x78},
					Name:       "request",
					Kind:       tracepb.Span_SPAN_KIND_SERVER,
					Attributes: attributes,
				}},
			}},
		}},
	}
	body, err := proto.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal OTLP protobuf: %v", err)
	}
	return body
}

func stringAttribute(key, value string) *commonpb.KeyValue {
	return &commonpb.KeyValue{
		Key: key,
		Value: &commonpb.AnyValue{
			Value: &commonpb.AnyValue_StringValue{StringValue: value},
		},
	}
}

func intAttribute(key string, value int64) *commonpb.KeyValue {
	return &commonpb.KeyValue{
		Key: key,
		Value: &commonpb.AnyValue{
			Value: &commonpb.AnyValue_IntValue{IntValue: value},
		},
	}
}

func validRequestSpanOTLPBody(t *testing.T) []byte {
	t.Helper()
	payload := &collectortracepb.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			ScopeSpans: []*tracepb.ScopeSpans{{
				Spans: []*tracepb.Span{{
					TraceId: []byte{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff},
					SpanId:  []byte{0x01, 0x12, 0x23, 0x34, 0x45, 0x56, 0x67, 0x78},
					Name:    "request",
					Kind:    tracepb.Span_SPAN_KIND_SERVER,
				}},
			}},
		}},
	}
	body, err := proto.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal OTLP protobuf: %v", err)
	}
	return body
}

func TestDecodeSpans_skips_invalid_span_ids(t *testing.T) {
	body := mixedSpanIDOTLPBody(t)
	spans, err := decodeSpans(body, "application/x-protobuf")
	if err != nil {
		t.Fatalf("decode spans: %v", err)
	}
	if len(spans) != 1 {
		t.Fatalf("got %d spans, want 1", len(spans))
	}
	if spans[0].SpanID != "0112233445566778" {
		t.Fatalf("SpanID = %q, want valid span id", spans[0].SpanID)
	}
}

func mixedSpanIDOTLPBody(t *testing.T) []byte {
	t.Helper()
	payload := &collectortracepb.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			ScopeSpans: []*tracepb.ScopeSpans{{
				Spans: []*tracepb.Span{
					{
						TraceId: []byte{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff},
						SpanId:  []byte{0x01, 0x12, 0x23, 0x34, 0x45, 0x56, 0x67, 0x78},
						Name:    "valid",
					},
					{
						TraceId: []byte{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff},
						SpanId:  []byte{0x01, 0x02, 0x03},
						Name:    "invalid-span-id",
					},
				},
			}},
		}},
	}
	body, err := proto.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal OTLP protobuf: %v", err)
	}
	return body
}
