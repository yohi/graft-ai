package selector

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/yohi/graft-ai/deploy/otel/alloy/internal/redaction"
)

func TestRequestSelector_elects_one_request_span_with_start_and_span_id_tiebreaks(t *testing.T) {
	selector, err := NewRequestSelector(10_000, 64*1024*1024, time.Second)
	if err != nil {
		t.Fatalf("new selector: %v", err)
	}
	now := time.Unix(100, 0)
	spans := []redaction.RedactedSpan{
		testSpan("trace", "b", 10, map[string]json.RawMessage{"span.kind": raw(`"server"`)}),
		testSpan("trace", "a", 10, map[string]json.RawMessage{"span.kind": raw(`"server"`)}),
		testSpan("trace", "child", 11, map[string]json.RawMessage{
			"span.kind":      raw(`"client"`),
			"request_id":     raw(`"request-1"`),
			"parent_span_id": raw(`"a"`),
		}),
	}
	for _, span := range spans {
		selector.AddAt(span, now)
	}

	flushed := selector.FlushIdle(now.Add(time.Second))
	if len(flushed) != 1 {
		t.Fatalf("flushed traces = %d, want 1", len(flushed))
	}
	trace := flushed[0]
	if !trace.HasRequestSpan || trace.RequestSpan.SpanID != "a" {
		t.Fatalf("request span = %#v, want span a", trace.RequestSpan)
	}
	for _, span := range trace.Spans {
		want := span.SpanID == "a"
		if got := string(span.Attributes["graft_ai.request_span"]); got != boolJSON(want) {
			t.Fatalf("span %s request flag = %s, want %s", span.SpanID, got, boolJSON(want))
		}
	}
}

func TestRequestSelector_elects_cf_aig_request_internal_root_span(t *testing.T) {
	selector, err := NewRequestSelector(10_000, 64*1024*1024, time.Second)
	if err != nil {
		t.Fatalf("new selector: %v", err)
	}
	now := time.Unix(100, 0)
	span := testSpan("trace-aig", "span-root", 10, map[string]json.RawMessage{
		"span.kind": raw(`"internal"`),
	})
	span.Name = "cf.aig.request"
	selector.AddAt(span, now)

	flushed := selector.FlushIdle(now.Add(time.Second))
	if len(flushed) != 1 {
		t.Fatalf("flushed traces = %d, want 1", len(flushed))
	}
	trace := flushed[0]
	if !trace.HasRequestSpan || trace.RequestSpan.SpanID != "span-root" {
		t.Fatalf("request span = %#v, want span-root", trace.RequestSpan)
	}
}

func TestRequestSelector_recognizes_uppercase_server_enum_after_redaction(t *testing.T) {
	span := testSpan("00112233445566778899aabbccddeeff", "0112233445566778", 10, map[string]json.RawMessage{
		"span.kind": raw(`"SERVER"`),
	})
	redacted, _ := redaction.NewRedactor().Redact(span.Span)
	selector := NewDefaultRequestSelector()
	selector.AddAt(redacted, time.Unix(100, 0))

	traces := selector.FlushAll()
	if len(traces) != 1 || !traces[0].HasRequestSpan {
		t.Fatalf("traces = %#v, want one selected server request", traces)
	}
}

func TestRequestSelector_rejects_cf_aig_request_child_span_with_empty_parent_span_id_attribute(t *testing.T) {
	selector, err := NewRequestSelector(10_000, 64*1024*1024, time.Second)
	if err != nil {
		t.Fatalf("new selector: %v", err)
	}
	now := time.Unix(100, 0)
	// Structural ParentSpanID is non-empty ("actual-parent"), but attribute parent_span_id is spoofed/empty ("")
	span := testSpan("trace-aig", "child-span", 10, map[string]json.RawMessage{
		"span.kind":      raw(`"internal"`),
		"parent_span_id": raw(`""`),
	})
	span.ParentSpanID = "actual-parent"
	span.Name = "cf.aig.request"
	selector.AddAt(span, now)

	flushed := selector.FlushIdle(now.Add(time.Second))
	if len(flushed) != 1 {
		t.Fatalf("flushed traces = %d, want 1", len(flushed))
	}
	trace := flushed[0]
	if trace.HasRequestSpan {
		t.Fatalf("expected no request span for child span, got %#v", trace.RequestSpan)
	}
}

func TestRequestSelector_flushes_only_after_one_second_idle(t *testing.T) {
	selector, err := NewRequestSelector(10_000, 64*1024*1024, time.Second)
	if err != nil {
		t.Fatalf("new selector: %v", err)
	}
	now := time.Unix(100, 0)
	selector.AddAt(testSpan("trace", "span", 1, map[string]json.RawMessage{
		"span.kind": raw(`"server"`),
	}), now)
	if got := selector.FlushIdle(now.Add(999 * time.Millisecond)); len(got) != 0 {
		t.Fatalf("early flush returned %d traces", len(got))
	}
	if got := selector.FlushIdle(now.Add(time.Second)); len(got) != 1 {
		t.Fatalf("idle flush returned %d traces, want 1", len(got))
	}
}

func TestRequestSelector_evicts_oldest_trace_when_trace_or_byte_limit_is_reached(t *testing.T) {
	selector, err := NewRequestSelector(2, 400, time.Second)
	if err != nil {
		t.Fatalf("new selector: %v", err)
	}
	now := time.Unix(100, 0)
	selector.AddAt(testSpan("first", "span-1", 1, map[string]json.RawMessage{
		"span.kind": raw(`"server"`),
	}), now)
	selector.AddAt(testSpan("second", "span-2", 2, map[string]json.RawMessage{
		"span.kind": raw(`"server"`),
	}), now.Add(time.Second))
	evictions := selector.AddAt(testSpan("third", "span-3", 3, map[string]json.RawMessage{
		"span.kind": raw(`"server"`),
	}), now.Add(2*time.Second))
	if len(evictions) != 1 || evictions[0].TraceID != "first" || evictions[0].Reason != "trace_state_evicted" {
		t.Fatalf("evictions = %#v", evictions)
	}
	if selector.Len() != 2 {
		t.Fatalf("trace count = %d, want 2", selector.Len())
	}

	byteLimited, err := NewRequestSelector(10, 50, time.Second)
	if err != nil {
		t.Fatalf("new byte-limited selector: %v", err)
	}
	byteEvictions := byteLimited.AddAt(testSpan("large", "span", 1, map[string]json.RawMessage{
		"span.kind": raw(`"server"`),
		"payload":   raw(`"this makes the trace state exceed the byte limit"`),
	}), now)
	if len(byteEvictions) != 1 || byteEvictions[0].Reason != "trace_state_evicted" {
		t.Fatalf("byte evictions = %#v", byteEvictions)
	}
}

func testSpan(traceID, spanID string, start uint64, attributes map[string]json.RawMessage) redaction.RedactedSpan {
	return redaction.RedactedSpan{Span: redaction.Span{
		TraceID:       traceID,
		SpanID:        spanID,
		StartUnixNano: start,
		EndUnixNano:   start + 1,
		Attributes:    attributes,
	}}
}

func raw(value string) json.RawMessage { return json.RawMessage(value) }

func boolJSON(value bool) string {
	if value {
		return "true"
	}
	return "false"
}

func TestRequestSelector_Evict_defends_against_empty_trace_map_with_positive_bytes(t *testing.T) {
	selector, err := NewRequestSelector(2, 100, time.Second)
	if err != nil {
		t.Fatalf("new selector: %v", err)
	}
	// Simulate an inconsistent state: bytes accounting is positive but no traces remain.
	selector.bytes = 200

	evictions := selector.Evict()
	if len(evictions) != 0 {
		t.Fatalf("evictions = %d, want 0 when trace map is empty", len(evictions))
	}
	if selector.bytes != 200 {
		t.Fatalf("selector.bytes = %d, want unchanged 200 after defensive break", selector.bytes)
	}
}
