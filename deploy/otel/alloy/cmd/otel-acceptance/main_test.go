package main

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	collectortracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	"google.golang.org/protobuf/proto"
)

type closeErrorWriter struct {
	closeErr error
}

func (w closeErrorWriter) Write(payload []byte) (int, error) {
	return len(payload), nil
}

func (w closeErrorWriter) Close() error {
	return w.closeErr
}

var _ io.WriteCloser = closeErrorWriter{}

func TestWriteAndCloseReturnsCloseError(t *testing.T) {
	wantErr := errors.New("close failed")
	if err := writeAndClose(closeErrorWriter{closeErr: wantErr}, []byte("payload")); !errors.Is(err, wantErr) {
		t.Fatalf("writeAndClose error = %v, want %v", err, wantErr)
	}
}

func TestWritePayloadCreatesPrivateFileAndDoesNotOverwrite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "acceptance.pb")
	if err := writePayload(path, []byte{0x08, 0x01}); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("payload permissions = %o, want 600", got)
	}
	if err := writePayload(path, []byte{0x08, 0x02}); err == nil {
		t.Fatal("writePayload must not overwrite an existing file")
	}
}

func TestBuildSyntheticPayloadUsesUniqueTraceAndCanaries(t *testing.T) {
	first, firstIDs, err := buildSyntheticPayload()
	if err != nil {
		t.Fatal(err)
	}
	second, secondIDs, err := buildSyntheticPayload()
	if err != nil {
		t.Fatal(err)
	}
	if firstIDs.TraceID == secondIDs.TraceID || firstIDs.SpanID == secondIDs.SpanID {
		t.Fatal("each generated payload must have unique trace and span IDs")
	}
	if bytes.Equal(first, second) {
		t.Fatal("each generated payload must be unique")
	}

	request := new(collectortracepb.ExportTraceServiceRequest)
	if err := proto.Unmarshal(first, request); err != nil {
		t.Fatalf("decode generated OTLP payload: %v", err)
	}
	span := request.GetResourceSpans()[0].GetScopeSpans()[0].GetSpans()[0]
	attributes := make(map[string]*commonpb.AnyValue, len(span.GetAttributes()))
	for _, attribute := range span.GetAttributes() {
		attributes[attribute.GetKey()] = attribute.GetValue()
	}
	if got := attributes["gen_ai.usage.input_tokens"].GetIntValue(); got != 23 {
		t.Fatalf("input tokens = %d, want 23", got)
	}
	if got := attributes["gen_ai.usage.output_tokens"].GetIntValue(); got != 11 {
		t.Fatalf("output tokens = %d, want 11", got)
	}
	if got := attributes["gen_ai.usage.total_tokens"].GetIntValue(); got != 34 {
		t.Fatalf("total tokens = %d, want 34", got)
	}
	if span.GetEndTimeUnixNano()-span.GetStartTimeUnixNano() != 183_000_000 {
		t.Fatal("synthetic span duration must be 183 ms")
	}
	if !bytes.Contains(first, []byte(firstIDs.PromptCanary)) ||
		!bytes.Contains(first, []byte(firstIDs.CompletionCanary)) {
		t.Fatal("encoded payload must contain both unique body canaries")
	}
	model := attributes["gen_ai.response.model"].GetStringValue()
	if len(model) < len("graft-acceptance-model-") ||
		model[:len("graft-acceptance-model-")] != "graft-acceptance-model-" ||
		attributes["gen_ai.provider.name"].GetStringValue() != "graft-acceptance-provider" {
		t.Fatal("model and provider markers are missing")
	}
}
