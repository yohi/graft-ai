package redaction

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestRedactor_drops_payload_regardless_of_validity_and_preserves_safe_metadata(t *testing.T) {
	for _, payload := range []json.RawMessage{
		rawJSON(t, `{"prompt":"private text","nested":{"api_key":"sk-live-secret"}}`),
		json.RawMessage(`{"unclosed":`),
	} {
		span := Span{Attributes: map[string]json.RawMessage{
			PromptAttribute: payload,
			"model":         rawJSON(t, `"llama"`),
		}}
		redacted, status := NewRedactor().Redact(span)
		if !status.PayloadDropped {
			t.Fatal("payload attribute was not reported as dropped")
		}
		if _, ok := redacted.Attributes[PromptAttribute]; ok {
			t.Fatal("payload attribute survived redaction")
		}
		if got := string(redacted.Attributes["model"]); got != `"llama"` {
			t.Fatalf("safe metadata = %s, want llama", got)
		}
	}
}

func TestRedactor_keeps_existing_credential_masking_for_allowlisted_identifiers(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"request_id": rawJSON(t, `"sk-proj-api-secret"`),
	}}
	redacted, _ := NewRedactor().Redact(span)
	if got := string(redacted.Attributes["request_id"]); got != `"[REDACTED]"` {
		t.Fatalf("request ID credential = %s, want redacted", got)
	}
}

func TestRedactor_preserves_safe_numeric_usage_metadata(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"gen_ai.usage.input_tokens":  rawJSON(t, `12`),
		"gen_ai.usage.output_tokens": rawJSON(t, `8`),
		"gen_ai.usage.cost_usd":      rawJSON(t, `0.25`),
	}}

	redacted, status := NewRedactor().Redact(span)
	if status.PayloadDropped {
		t.Fatalf("safe metadata was dropped: %#v", status)
	}
	for key, want := range map[string]string{
		"gen_ai.usage.input_tokens":  "12",
		"gen_ai.usage.output_tokens": "8",
		"gen_ai.usage.cost_usd":      "0.25",
	} {
		if got := string(redacted.Attributes[key]); got != want {
			t.Fatalf("%s = %s, want %s", key, got, want)
		}
	}
}

func TestRedactor_drops_content_aliases_unknown_attributes_and_text_bypasses(t *testing.T) {
	const body = "synthetic-private-body-7c3d"
	span := Span{
		Name:          body,
		StatusMessage: body,
		Attributes: map[string]json.RawMessage{
			"gen_ai.prompt_json":        rawJSON(t, `{"messages":[{"content":"`+body+`"}]}`),
			"gen_ai.input.messages":     rawJSON(t, `[{"role":"user","content":"`+body+`"}]`),
			"system_prompt":             rawJSON(t, `"`+body+`"`),
			"gen_ai.reasoning":          rawJSON(t, `"`+body+`"`),
			"llm.output_messages":       rawJSON(t, `[{"content":"`+body+`"}]`),
			"tool.arguments":            rawJSON(t, `{"query":"`+body+`"}`),
			"tool.result":               rawJSON(t, `"`+body+`"`),
			"custom.unknown.attribute":  rawJSON(t, `"`+body+`"`),
			"input_tokens":              rawJSON(t, `"not-numeric-private-text"`),
			"gen_ai.provider.name":      rawJSON(t, `"provider-a"`),
			"gen_ai.request.model":      rawJSON(t, `"model-a"`),
			"gen_ai.response.model":     rawJSON(t, `"model-b"`),
			"gen_ai.operation.name":     rawJSON(t, `"chat"`),
			"gen_ai.usage.input_tokens": rawJSON(t, `12`),
		},
		ResourceAttributes: map[string]json.RawMessage{
			"service.name": rawJSON(t, `"gateway"`),
			"prompt":       rawJSON(t, `"`+body+`"`),
			"unknown":      rawJSON(t, `"`+body+`"`),
		},
	}

	redacted, _ := NewRedactor().Redact(span)
	encoded, err := json.Marshal(redacted)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), body) {
		t.Fatalf("content survived redaction: %s", encoded)
	}
	if redacted.Name != "" || redacted.StatusMessage != "" {
		t.Fatalf("free-form span text survived redaction: name=%q status=%q", redacted.Name, redacted.StatusMessage)
	}
	for _, key := range []string{"gen_ai.prompt_json", "gen_ai.input.messages", "system_prompt", "gen_ai.reasoning", "llm.output_messages", "tool.arguments", "tool.result", "custom.unknown.attribute", "input_tokens"} {
		if _, ok := redacted.Attributes[key]; ok {
			t.Errorf("unsafe attribute %q survived redaction", key)
		}
	}
	for _, key := range []string{"prompt", "unknown"} {
		if _, ok := redacted.ResourceAttributes[key]; ok {
			t.Errorf("unsafe resource attribute %q survived redaction", key)
		}
	}
	for key, want := range map[string]string{
		"gen_ai.provider.name":  `"provider-a"`,
		"gen_ai.request.model":  `"model-a"`,
		"gen_ai.response.model": `"model-b"`,
		"gen_ai.operation.name": `"chat"`,
	} {
		if got := string(redacted.Attributes[key]); got != want {
			t.Errorf("%s = %s, want %s", key, got, want)
		}
	}
	if got := string(redacted.Attributes["gen_ai.usage.input_tokens"]); got != "12" {
		t.Errorf("input tokens = %s, want 12", got)
	}
	if got := string(redacted.ResourceAttributes["service.name"]); got != `"gateway"` {
		t.Errorf("service.name = %s, want gateway", got)
	}
}

func rawJSON(t *testing.T, value string) json.RawMessage {
	t.Helper()
	if !json.Valid([]byte(value)) {
		t.Fatalf("invalid test JSON: %s", value)
	}
	return json.RawMessage(value)
}
