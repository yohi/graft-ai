package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	collectortracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

type syntheticIDs struct {
	TraceID          string
	SpanID           string
	PromptCanary     string
	CompletionCanary string
}

func main() {
	output := flag.String("output", "", "write OTLP/HTTP protobuf payload to this new file")
	flag.Parse()
	if *output == "" || flag.NArg() != 0 {
		fmt.Fprintln(os.Stderr, "usage: otel-acceptance --output FILE")
		os.Exit(2)
	}

	payload, ids, err := buildSyntheticPayload()
	if err == nil {
		err = writePayload(*output, payload)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "could not create synthetic OTLP payload")
		os.Exit(1)
	}
	fmt.Printf("trace_id=%s\nspan_id=%s\n", ids.TraceID, ids.SpanID)
}

func buildSyntheticPayload() ([]byte, syntheticIDs, error) {
	var ids syntheticIDs
	traceID := make([]byte, 16)
	spanID := make([]byte, 8)
	if _, err := rand.Read(traceID); err != nil {
		return nil, ids, err
	}
	if _, err := rand.Read(spanID); err != nil {
		return nil, ids, err
	}
	ids.TraceID = hex.EncodeToString(traceID)
	ids.SpanID = hex.EncodeToString(spanID)
	ids.PromptCanary = "GRAFT_PROMPT_CANARY_" + ids.TraceID
	ids.CompletionCanary = "GRAFT_COMPLETION_CANARY_" + ids.SpanID
	model := "graft-acceptance-model-" + ids.TraceID[:8]

	start := uint64(time.Now().UnixNano())
	span := &tracepb.Span{
		TraceId:           traceID,
		SpanId:            spanID,
		Name:              "graft-ai-synthetic-acceptance",
		Kind:              tracepb.Span_SPAN_KIND_SERVER,
		StartTimeUnixNano: start,
		EndTimeUnixNano:   start + 183_000_000,
		Attributes: []*commonpb.KeyValue{
			stringAttribute("gen_ai.request.model", model),
			stringAttribute("gen_ai.response.model", model),
			stringAttribute("gen_ai.provider.name", "graft-acceptance-provider"),
			stringAttribute("gen_ai.operation.name", "chat"),
			stringAttribute("request_id", "graft-acceptance-"+ids.TraceID),
			intAttribute("gen_ai.usage.input_tokens", 23),
			intAttribute("gen_ai.usage.output_tokens", 11),
			intAttribute("gen_ai.usage.total_tokens", 34),
			intAttribute("http.response.status_code", 200),
			intAttribute("status_code", 200),
			stringAttribute("gateway", "graft-acceptance"),
			stringAttribute("env", "synthetic-acceptance"),
			stringAttribute("gen_ai.prompt_json", `{"prompt":"`+ids.PromptCanary+`"}`),
			stringAttribute("gen_ai.input.messages", `[{"content":"`+ids.PromptCanary+`"}]`),
			stringAttribute("gen_ai.completion", ids.CompletionCanary),
			stringAttribute("gen_ai.output.messages", `[{"content":"`+ids.CompletionCanary+`"}]`),
		},
	}
	request := &collectortracepb.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{
				stringAttribute("service.name", "graft-ai-acceptance"),
			}},
			ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{span}}},
		}},
	}
	payload, err := proto.Marshal(request)
	return payload, ids, err
}

func writePayload(path string, payload []byte) error {
	if path == "" || len(payload) == 0 {
		return errors.New("output path and payload are required")
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		return err
	}
	return writeAndClose(file, payload)
}

func writeAndClose(file io.WriteCloser, payload []byte) error {
	written, writeErr := file.Write(payload)
	if writeErr == nil && written != len(payload) {
		writeErr = io.ErrShortWrite
	}
	return errors.Join(writeErr, file.Close())
}

func stringAttribute(key, value string) *commonpb.KeyValue {
	return &commonpb.KeyValue{
		Key: key, Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: value}},
	}
}

func intAttribute(key string, value int64) *commonpb.KeyValue {
	return &commonpb.KeyValue{
		Key: key, Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: value}},
	}
}
