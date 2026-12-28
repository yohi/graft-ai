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

func TestRedactor_drops_invalid_numeric_values_without_synthesizing_zero(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"input_tokens":       rawJSON(t, `null`),
		"output_tokens":      rawJSON(t, `""`),
		"cost_usd":           rawJSON(t, `"not-a-number"`),
		"gen_ai.duration_ms": rawJSON(t, `null`),
		"status_code":        rawJSON(t, `-1`),
	}}

	redacted, status := NewRedactor().Redact(span)
	for _, key := range []string{"input_tokens", "output_tokens", "cost_usd", "gen_ai.duration_ms", "status_code"} {
		if _, ok := redacted.Attributes[key]; ok {
			t.Errorf("invalid numeric attribute %q survived redaction", key)
		}
	}
	if !status.PayloadDropped || status.PayloadDropReason != "numeric_field_invalid" {
		t.Fatalf("redaction status = %#v, want numeric_field_invalid", status)
	}
}

func TestRedactor_preserves_safe_numeric_strings_and_duration_alias(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"input_tokens":       rawJSON(t, `"12"`),
		"cost_usd":           rawJSON(t, `"0.25"`),
		"gen_ai.duration_ms": rawJSON(t, `125.5`),
		"total_tokens":       rawJSON(t, `0`),
		"gen_ai.usage.cost":  rawJSON(t, `1.7976931348623157e308`),
	}}

	redacted, status := NewRedactor().Redact(span)
	if status.PayloadDropped {
		t.Fatalf("safe numeric metadata was dropped: %#v", status)
	}
	for key, want := range map[string]string{
		"input_tokens":       "12",
		"cost_usd":           "0.25",
		"gen_ai.duration_ms": "125.5",
		"total_tokens":       "0",
		"gen_ai.usage.cost":  "1.7976931348623157e308",
	} {
		if got := string(redacted.Attributes[key]); got != want {
			t.Errorf("%s = %s, want %s", key, got, want)
		}
	}
}

func TestRedactor_preserves_exact_large_integer_numeric_strings(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"input_tokens":  rawJSON(t, `9007199254740993`),
		"output_tokens": rawJSON(t, `"9007199254740993"`),
	}}

	redacted, _ := NewRedactor().Redact(span)
	for _, key := range []string{"input_tokens", "output_tokens"} {
		if got := string(redacted.Attributes[key]); got != "9007199254740993" {
			t.Errorf("%s = %s, want exact integer 9007199254740993", key, got)
		}
	}
}

func TestRedactor_rejectsNullParentSpanID_butKeepsValidValues(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"parent_span_id": rawJSON(t, `null`),
	}}
	redacted, _ := NewRedactor().Redact(span)
	if _, ok := redacted.Attributes["parent_span_id"]; ok {
		t.Fatal("null parent_span_id survived redaction")
	}

	for _, value := range []string{`""`, `"0123456789abcdef"`} {
		span := Span{Attributes: map[string]json.RawMessage{
			"parent_span_id": rawJSON(t, value),
		}}
		redacted, _ := NewRedactor().Redact(span)
		if got := string(redacted.Attributes["parent_span_id"]); got != value {
			t.Errorf("parent_span_id = %s, want %s", got, value)
		}
	}
}

func TestRedactor_requires_exact_integer_usage_values_without_rounding(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"input_tokens":  rawJSON(t, `9007199254740993`),
		"output_tokens": rawJSON(t, `9007199254740993.5`),
	}}

	redacted, _ := NewRedactor().Redact(span)
	if got := string(redacted.Attributes["input_tokens"]); got != "9007199254740993" {
		t.Fatalf("large integer input_tokens = %s, want exact integer", got)
	}
	if _, ok := redacted.Attributes["output_tokens"]; ok {
		t.Fatalf("fractional output_tokens survived redaction")
	}
}

func TestRedactor_rejects_negative_underflowing_numeric_string(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"cost_usd": rawJSON(t, `"-1e-400"`),
	}}

	redacted, status := NewRedactor().Redact(span)
	if _, ok := redacted.Attributes["cost_usd"]; ok {
		t.Fatal("negative underflowing numeric string was normalized to zero")
	}
	if !status.PayloadDropped || status.PayloadDropReason != "numeric_field_invalid" {
		t.Fatalf("drop status = %#v, want numeric_field_invalid", status)
	}
}

func TestRedactor_preserves_exact_integer_numeric_notations_and_raw_precision(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"input_tokens":              rawJSON(t, `"1.2e1"`),
		"output_tokens":             rawJSON(t, `"0x1.8p1"`),
		"total_tokens":              rawJSON(t, `9007199254740993`),
		"status_code":               rawJSON(t, `"120e-1"`),
		"http.response.status_code": rawJSON(t, `"12.0"`),
		"gen_ai.usage.total_tokens": rawJSON(t, `"0x18p0"`),
	}}

	redacted, status := NewRedactor().Redact(span)
	if status.PayloadDropped {
		t.Fatalf("valid integer values were dropped: %#v", status)
	}
	for key, want := range map[string]string{
		"input_tokens":              "12",
		"output_tokens":             "3",
		"total_tokens":              "9007199254740993",
		"status_code":               "12",
		"http.response.status_code": "12",
		"gen_ai.usage.total_tokens": "24",
	} {
		if got := string(redacted.Attributes[key]); got != want {
			t.Errorf("%s = %s, want %s", key, got, want)
		}
	}
}

func TestRedactor_rejects_noninteger_decimal_usage_values(t *testing.T) {
	tests := []struct {
		name  string
		key   string
		value string
	}{
		{name: "raw fraction", key: "input_tokens", value: `1.2`},
		{name: "string fraction", key: "status_code", value: `"0.8"`},
		{name: "fractional exponent", key: "http.response.status_code", value: `"12e-1"`},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			span := Span{Attributes: map[string]json.RawMessage{tt.key: rawJSON(t, tt.value)}}

			redacted, status := NewRedactor().Redact(span)

			if _, ok := redacted.Attributes[tt.key]; ok {
				t.Fatalf("non-integer %s value %s survived redaction", tt.key, tt.value)
			}
			if !status.PayloadDropped || status.PayloadDropReason != "numeric_field_invalid" {
				t.Fatalf("redaction status = %#v, want numeric_field_invalid", status)
			}
		})
	}
}

func TestRedactor_rejects_small_input_with_extreme_fractional_exponent(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"input_tokens": rawJSON(t, `"1e-1000001"`),
	}}

	redacted, status := NewRedactor().Redact(span)
	if _, ok := redacted.Attributes["input_tokens"]; ok {
		t.Fatal("fractional token count survived redaction")
	}
	if !status.PayloadDropped || status.PayloadDropReason != "numeric_field_invalid" {
		t.Fatalf("drop status = %#v, want numeric_field_invalid", status)
	}
}

func TestRedactor_rejects_nonfinite_double_after_decode(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"cost_usd": rawJSON(t, `null`),
	}}
	redacted, status := NewRedactor().Redact(span)
	if _, ok := redacted.Attributes["cost_usd"]; ok {
		t.Fatal("null representation of a non-finite double survived redaction")
	}
	if !status.PayloadDropped || status.PayloadDropReason != "numeric_field_invalid" {
		t.Fatalf("redaction status = %#v, want numeric_field_invalid", status)
	}
}

func TestRedactor_normalizes_only_fixed_enum_attributes(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"span.kind": rawJSON(t, `"SERVER"`),
		"status":    rawJSON(t, `"error"`),
		"model":     rawJSON(t, `"model-a"`),
	}}

	redacted, _ := NewRedactor().Redact(span)
	if got := string(redacted.Attributes["span.kind"]); got != `"server"` {
		t.Fatalf("span.kind = %s, want normalized server", got)
	}
	if got := string(redacted.Attributes["status"]); got != `"ERROR"` {
		t.Fatalf("status = %s, want normalized ERROR", got)
	}
	if got := string(redacted.Attributes["model"]); got != `"model-a"` {
		t.Fatalf("model = %s, want model-a", got)
	}
}

func TestRedactor_drops_unknown_enum_attributes(t *testing.T) {
	span := Span{Attributes: map[string]json.RawMessage{
		"span.kind": rawJSON(t, `"client supplied detail"`),
		"status":    rawJSON(t, `"credentials=not-a-valid-enum"`),
	}}

	redacted, _ := NewRedactor().Redact(span)
	for _, key := range []string{"span.kind", "status"} {
		if _, ok := redacted.Attributes[key]; ok {
			t.Errorf("unknown enum attribute %q survived redaction", key)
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
