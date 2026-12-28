package redaction

import (
	"bytes"
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
)

const (
	PromptAttribute     = "gen_ai.prompt_json"
	CompletionAttribute = "gen_ai.completion_json"
	MetadataAttribute   = "cf-aig-metadata"
)

type Span struct {
	TraceID            string
	SpanID             string
	ParentSpanID       string
	Name               string
	Kind               string
	StatusCode         string
	StatusMessage      string
	StartUnixNano      uint64
	EndUnixNano        uint64
	Attributes         map[string]json.RawMessage
	ResourceAttributes map[string]json.RawMessage
}

type RedactedSpan struct {
	Span
	Status RedactionStatus
}

type RedactionStatus struct {
	PayloadDropped    bool
	PayloadDropReason string
}

type Redactor struct{}

func NewRedactor() Redactor {
	return Redactor{}
}

func (Redactor) Redact(span Span) (RedactedSpan, RedactionStatus) {
	name := ""
	status := RedactionStatus{}
	if span.Name == "cf.aig.request" {
		name = span.Name
	} else if span.Name != "" {
		status.PayloadDropped = true
		status.PayloadDropReason = "unsafe_text_dropped"
	}
	if span.StatusMessage != "" {
		status.PayloadDropped = true
		status.PayloadDropReason = "unsafe_text_dropped"
	}
	redacted := RedactedSpan{Span: Span{
		TraceID:            span.TraceID,
		SpanID:             span.SpanID,
		ParentSpanID:       span.ParentSpanID,
		Name:               name,
		Kind:               span.Kind,
		StatusCode:         span.StatusCode,
		StartUnixNano:      span.StartUnixNano,
		EndUnixNano:        span.EndUnixNano,
		Attributes:         nil,
		ResourceAttributes: nil,
	}}
	redacted.Attributes, status = sanitizeAttributes(span.Attributes, status)
	redacted.ResourceAttributes, status = sanitizeResourceAttributes(span.ResourceAttributes, status)
	redacted.Status = status
	return redacted, status
}

func sanitizeAttributes(attributes map[string]json.RawMessage, status RedactionStatus) (map[string]json.RawMessage, RedactionStatus) {
	safe := make(map[string]json.RawMessage, len(attributes))
	for key, value := range attributes {
		if isPayloadKey(key) || !safeAttributeKeys[key] {
			status.PayloadDropped = true
			if status.PayloadDropReason == "" {
				status.PayloadDropReason = "unsafe_attribute_dropped"
			}
			continue
		}
		clean, ok := sanitizeAttributeValue(key, value)
		if !ok {
			status.PayloadDropped = true
			if status.PayloadDropReason == "" {
				status.PayloadDropReason = "unsafe_attribute_dropped"
			}
			continue
		}
		safe[key] = clean
	}
	return safe, status
}

func sanitizeResourceAttributes(attributes map[string]json.RawMessage, status RedactionStatus) (map[string]json.RawMessage, RedactionStatus) {
	safe := make(map[string]json.RawMessage, len(attributes))
	for key, value := range attributes {
		if !safeResourceAttributeKeys[key] {
			status.PayloadDropped = true
			if status.PayloadDropReason == "" {
				status.PayloadDropReason = "unsafe_attribute_dropped"
			}
			continue
		}
		clean, ok := safeStringAttribute(value, 256)
		if !ok {
			status.PayloadDropped = true
			if status.PayloadDropReason == "" {
				status.PayloadDropReason = "unsafe_attribute_dropped"
			}
			continue
		}
		safe[key] = clean
	}
	return safe, status
}

var safeAttributeKeys = map[string]bool{
	"span.kind":                   true,
	"parent_span_id":              true,
	"graft_ai.request_span":       true,
	"request_id":                  true,
	"model":                       true,
	"provider":                    true,
	"status":                      true,
	"status_code":                 true,
	"gateway":                     true,
	"env":                         true,
	"input_tokens":                true,
	"output_tokens":               true,
	"total_tokens":                true,
	"cost_usd":                    true,
	"duration_ms":                 true,
	"gen_ai.provider.name":        true,
	"gen_ai.model.provider":       true,
	"gen_ai.system":               true,
	"gen_ai.request.model":        true,
	"gen_ai.response.model":       true,
	"gen_ai.operation.name":       true,
	"gen_ai.usage.input_tokens":   true,
	"gen_ai.usage.output_tokens":  true,
	"gen_ai.usage.total_tokens":   true,
	"gen_ai.usage.cost":           true,
	"gen_ai.usage.cost_usd":       true,
	"http.response.status_code":   true,
	"deployment.environment":      true,
	"deployment.environment.name": true,
	"cf-aig-request-id":           true,
	"cf_aig_request_id":           true,
	"cf-aig-gateway":              true,
	"ai_gateway.name":             true,
}

var safeResourceAttributeKeys = map[string]bool{
	"service.name":           true,
	"service.version":        true,
	"deployment.environment": true,
	"cloud.provider":         true,
	"cloud.region":           true,
}

var safeIdentifierPattern = regexp.MustCompile(`^[A-Za-z0-9._:/-]{1,256}$`)
var safeRequestIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

func sanitizeAttributeValue(key string, value json.RawMessage) (json.RawMessage, bool) {
	switch key {
	case "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "gen_ai.usage.total_tokens", "gen_ai.usage.cost", "gen_ai.usage.cost_usd", "input_tokens", "output_tokens", "total_tokens", "cost_usd", "duration_ms", "status_code", "http.response.status_code":
		number, ok := finiteNonnegativeNumber(value)
		if !ok {
			return nil, false
		}
		if isIntegerAttribute(key) && math.Trunc(number) != number {
			return nil, false
		}
		return json.RawMessage(strconv.FormatFloat(number, 'f', -1, 64)), true
	case "graft_ai.request_span":
		if bytes.Equal(bytes.TrimSpace(value), []byte("true")) || bytes.Equal(bytes.TrimSpace(value), []byte("false")) {
			return append(json.RawMessage(nil), bytes.TrimSpace(value)...), true
		}
		return nil, false
	case "span.kind", "status":
		var text string
		if json.Unmarshal(value, &text) != nil {
			return nil, false
		}
		allowed := key == "status" && (text == "OK" || text == "ERROR" || text == "UNSET") ||
			key == "span.kind" && (text == "internal" || text == "server" || text == "client" || text == "producer" || text == "consumer" || text == "unspecified")
		if !allowed {
			return nil, false
		}
		encoded, err := json.Marshal(text)
		return encoded, err == nil
	case "parent_span_id":
		var text string
		if json.Unmarshal(value, &text) != nil || text != "" && !hexIDPattern.MatchString(text) {
			return nil, false
		}
		encoded, err := json.Marshal(text)
		return encoded, err == nil
	default:
		maxLength := 256
		if key == "request_id" || key == "cf-aig-request-id" || key == "cf_aig_request_id" {
			maxLength = 128
		}
		return safeStringAttribute(value, maxLength)
	}
}

func isIntegerAttribute(key string) bool {
	switch key {
	case "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "gen_ai.usage.total_tokens", "input_tokens", "output_tokens", "total_tokens", "status_code", "http.response.status_code":
		return true
	default:
		return false
	}
}

var hexIDPattern = regexp.MustCompile(`^(?:[0-9a-fA-F]{16})?$`)

func safeStringAttribute(value json.RawMessage, maxLength int) (json.RawMessage, bool) {
	var text string
	pattern := safeIdentifierPattern
	if maxLength == 128 {
		pattern = safeRequestIDPattern
	}
	if json.Unmarshal(value, &text) != nil || len(text) > maxLength || !pattern.MatchString(text) {
		return nil, false
	}
	encoded, err := json.Marshal(redactString(text))
	return encoded, err == nil
}

func finiteNonnegativeNumber(value json.RawMessage) (float64, bool) {
	var number float64
	if json.Unmarshal(value, &number) != nil || math.IsNaN(number) || math.IsInf(number, 0) || number < 0 {
		return 0, false
	}
	return number, true
}

func isPayloadKey(key string) bool {
	lower := strings.ToLower(key)
	for _, marker := range []string{
		"prompt", "completion", "reasoning", "tool.arguments", "tool.result",
		"input.messages", "output.messages", "request.messages", "response.messages",
		"input.value", "output.value", "message", "content", "payload", "cf-aig-metadata",
	} {
		if lower == marker || strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

// NumericAliases maps canonical span-log numeric field names to the attribute
// keys that may carry their values and are projected as numbers.
var NumericAliases = map[string][]string{
	"input_tokens":  {"input_tokens", "gen_ai.usage.input_tokens"},
	"output_tokens": {"output_tokens", "gen_ai.usage.output_tokens"},
	"total_tokens":  {"total_tokens", "gen_ai.usage.total_tokens"},
	"cost_usd":      {"cost_usd", "gen_ai.usage.cost", "gen_ai.usage.cost_usd"},
	"duration_ms":   {"duration_ms", "gen_ai.duration_ms"},
}

var credentialPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+`),
	regexp.MustCompile(`(?i)\b(?:api[_-]?key|access[_-]?token|secret|password|credential)\s*[:=]\s*[^\s,;]+`),
	regexp.MustCompile(`\bsk-(?:proj-)?[A-Za-z0-9_-]{8,}\b`),
	regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
	regexp.MustCompile(`\b(?:ghp|gho|github_pat|xox[baprs])-[A-Za-z0-9_-]+\b`),
}

func redactString(value string) string {
	clean := value
	for _, pattern := range credentialPatterns {
		clean = pattern.ReplaceAllString(clean, "[REDACTED]")
	}
	return clean
}
