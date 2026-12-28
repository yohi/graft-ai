package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadConfig_parses_sampling_rate_as_integer_ppm(t *testing.T) {
	t.Setenv("OTEL_INGEST_TOKEN", "ingest-token")
	t.Setenv("OTEL_TRUSTED_PROXY_CIDRS", "127.0.0.1/32")
	t.Setenv("OTEL_RATE_LIMIT_HMAC_KEY", "hmac-key")
	t.Setenv("OTEL_SAMPLING_RATE", "0.5")

	cfg, err := loadConfig()
	if err != nil {
		t.Fatalf("loadConfig: %v", err)
	}
	if cfg.samplingRatePPM != 500_000 {
		t.Fatalf("sampling rate ppm = %d, want 500000", cfg.samplingRatePPM)
	}

	t.Setenv("OTEL_SAMPLING_RATE", "1.000001")
	if _, err := loadConfig(); err == nil {
		t.Fatal("invalid sampling rate was accepted")
	}
}

func TestLoadConfig_reads_ingest_token_from_secret_file(t *testing.T) {
	t.Setenv("OTEL_INGEST_TOKEN", "")
	t.Setenv("OTEL_TRUSTED_PROXY_CIDRS", "127.0.0.1/32")
	t.Setenv("OTEL_RATE_LIMIT_HMAC_KEY", "hmac-key")
	secretPath := filepath.Join(t.TempDir(), "ingest-token")
	if err := os.WriteFile(secretPath, []byte("file-token\n"), 0o600); err != nil {
		t.Fatalf("write secret file: %v", err)
	}
	t.Setenv("OTEL_INGEST_TOKEN_FILE", secretPath)

	cfg, err := loadConfig()
	if err != nil {
		t.Fatalf("loadConfig: %v", err)
	}
	if cfg.proxySecret != "file-token" {
		t.Fatalf("proxy secret = %q, want file-token", cfg.proxySecret)
	}
}

func TestLoadConfig_rejects_backend_url_with_embedded_credentials(t *testing.T) {
	t.Setenv("OTEL_INGEST_TOKEN", "ingest-token")
	t.Setenv("OTEL_TRUSTED_PROXY_CIDRS", "127.0.0.1/32")
	t.Setenv("OTEL_RATE_LIMIT_HMAC_KEY", "hmac-key")
	t.Setenv("OTEL_TEMPO_URL", "http://user:password@tempo:4318/v1/traces")

	if _, err := loadConfig(); err == nil {
		t.Fatal("loadConfig accepted backend URL with embedded credentials")
	}
}

func TestLoadConfig_reads_openobserve_optional_backends(t *testing.T) {
	t.Setenv("OTEL_INGEST_TOKEN", "ingest-token")
	t.Setenv("OTEL_TRUSTED_PROXY_CIDRS", "127.0.0.1/32")
	t.Setenv("OTEL_RATE_LIMIT_HMAC_KEY", "hmac-key")
	t.Setenv("OTEL_OPENOBSERVE_TRACES_URL", "http://openobserve:5080/api/default/v1/traces")
	t.Setenv("OTEL_OPENOBSERVE_METRICS_URL", "http://openobserve:5080/api/default/v1/metrics")
	t.Setenv("OTEL_OPENOBSERVE_LOGS_URL", "http://openobserve:5080/api/default/loki/api/v1/push")
	t.Setenv("OTEL_OPENOBSERVE_AUTHORIZATION", testOpenObserveAuthorization("graft-ai-alloy", validTestOpenObserveToken()))

	cfg, err := loadConfig()
	if err != nil {
		t.Fatalf("loadConfig: %v", err)
	}
	if cfg.openobserveTracesURL != "http://openobserve:5080/api/default/v1/traces" {
		t.Fatalf("openobserve traces URL = %q", cfg.openobserveTracesURL)
	}
	if cfg.openobserveMetricsURL != "http://openobserve:5080/api/default/v1/metrics" {
		t.Fatalf("openobserve metrics URL = %q", cfg.openobserveMetricsURL)
	}
	if cfg.openobserveLogsURL != "http://openobserve:5080/api/default/loki/api/v1/push" {
		t.Fatalf("openobserve logs URL = %q", cfg.openobserveLogsURL)
	}
	if cfg.openobserveAuth != testOpenObserveAuthorization("graft-ai-alloy", validTestOpenObserveToken()) {
		t.Fatal("valid OpenObserve ingestion authorization was not retained")
	}
}

func TestLoadConfig_disablesOnlyOpenObserveForMissingOrInvalidAuth(t *testing.T) {
	for _, test := range []struct {
		name          string
		auth          string
		disableReason string
	}{
		{name: "missing", disableReason: "auth_missing"},
		{name: "root login", auth: testOpenObserveAuthorization("root@graft-ai.local", validTestOpenObserveToken()), disableReason: "auth_invalid"},
		{name: "service account", auth: testOpenObserveAuthorization("alloy@graft-ai.local", validTestOpenObserveToken()), disableReason: "auth_invalid"},
		{name: "wrong scheme", auth: "Bearer o2oi_test-token", disableReason: "auth_invalid"},
		{name: "not ingestion token", auth: testOpenObserveAuthorization("graft-ai-alloy", "ordinary-password"), disableReason: "auth_invalid"},
		{name: "malformed basic", auth: "Basic not-base64", disableReason: "auth_invalid"},
		{name: "empty token suffix", auth: testOpenObserveAuthorization("graft-ai-alloy", "o2oi_"), disableReason: "auth_invalid"},
		{name: "short token suffix", auth: testOpenObserveAuthorization("graft-ai-alloy", "o2oi_short"), disableReason: "auth_invalid"},
		{name: "long token suffix", auth: testOpenObserveAuthorization("graft-ai-alloy", "o2oi_"+strings.Repeat("a", 33)), disableReason: "auth_invalid"},
		{name: "non-alphanumeric token suffix", auth: testOpenObserveAuthorization("graft-ai-alloy", "o2oi_"+strings.Repeat("a", 31)+"!"), disableReason: "auth_invalid"},
		{name: "token name exceeds maximum", auth: testOpenObserveAuthorization(strings.Repeat("a", 257), validTestOpenObserveToken()), disableReason: "auth_invalid"},
		{name: "non-ASCII token name", auth: testOpenObserveAuthorization("graft-é", validTestOpenObserveToken()), disableReason: "auth_invalid"},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("OTEL_INGEST_TOKEN", "ingest-token")
			t.Setenv("OTEL_TRUSTED_PROXY_CIDRS", "127.0.0.1/32")
			t.Setenv("OTEL_RATE_LIMIT_HMAC_KEY", "hmac-key")
			t.Setenv("OTEL_OPENOBSERVE_TRACES_URL", "http://openobserve:5080/api/default/v1/traces")
			t.Setenv("OTEL_OPENOBSERVE_METRICS_URL", "")
			t.Setenv("OTEL_OPENOBSERVE_LOGS_URL", "")
			t.Setenv("OTEL_OPENOBSERVE_AUTHORIZATION", test.auth)

			cfg, err := loadConfig()
			if err != nil {
				t.Fatalf("loadConfig: %v", err)
			}
			if cfg.openobserveTracesURL != "" || cfg.openobserveMetricsURL != "" || cfg.openobserveLogsURL != "" {
				t.Fatal("OpenObserve remained enabled without a valid ingestion token")
			}
			if cfg.openobserveDisableReason != test.disableReason || cfg.openobserveAuth != "" {
				t.Fatal("disabled OpenObserve config retained authorization or an unexpected reason")
			}
			if cfg.tempoURL == "" || cfg.lokiURL == "" || cfg.prometheusURL == "" {
				t.Fatal("disabling OpenObserve also disabled an existing backend")
			}
		})
	}
}

func validTestOpenObserveToken() string {
	return "o2oi_" + strings.Repeat("a", 32)
}

func testOpenObserveAuthorization(username, password string) string {
	value := base64.StdEncoding.EncodeToString([]byte(username + ":" + password))
	return "Basic " + value
}

func TestLoadConfig_disablesOpenObserveAuthorizationWithEmbeddedNewline(t *testing.T) {
	t.Setenv("OTEL_INGEST_TOKEN", "ingest-token")
	t.Setenv("OTEL_TRUSTED_PROXY_CIDRS", "127.0.0.1/32")
	t.Setenv("OTEL_RATE_LIMIT_HMAC_KEY", "hmac-key")
	t.Setenv("OTEL_OPENOBSERVE_TRACES_URL", "http://openobserve:5080/api/default/v1/traces")
	encoded := strings.TrimPrefix(testOpenObserveAuthorization("graft-ai-alloy", validTestOpenObserveToken()), "Basic ")
	t.Setenv("OTEL_OPENOBSERVE_AUTHORIZATION", "Basic "+encoded[:4]+"\r\n"+encoded[4:])

	cfg, err := loadConfig()
	if err != nil {
		t.Fatalf("loadConfig: %v", err)
	}
	if cfg.openobserveTracesURL != "" || cfg.openobserveDisableReason != "auth_invalid" {
		t.Fatalf("OpenObserve authorization with an embedded newline was accepted: %#v", cfg)
	}
}

func TestLoadConfig_disablesOnlyOpenObserveForMalformedEndpoint(t *testing.T) {
	for _, endpoint := range []string{
		"http://user:password@openobserve:5080/api/default/v1/traces",
		"https://remote.example/api/default/v1/traces",
		"http://remote.example/api/default/v1/traces",
	} {
		t.Run(endpoint, func(t *testing.T) {
			t.Setenv("OTEL_INGEST_TOKEN", "ingest-token")
			t.Setenv("OTEL_TRUSTED_PROXY_CIDRS", "127.0.0.1/32")
			t.Setenv("OTEL_RATE_LIMIT_HMAC_KEY", "hmac-key")
			t.Setenv("OTEL_OPENOBSERVE_TRACES_URL", endpoint)
			t.Setenv("OTEL_OPENOBSERVE_AUTHORIZATION", testOpenObserveAuthorization("graft-ai-alloy", "o2oi_test-token"))

			cfg, err := loadConfig()
			if err != nil {
				t.Fatalf("loadConfig: %v", err)
			}
			if cfg.openobserveTracesURL != "" || cfg.openobserveAuth != "" || cfg.openobserveDisableReason != "endpoint_invalid" || cfg.tempoURL == "" || cfg.lokiURL == "" || cfg.prometheusURL == "" {
				t.Fatal("unsafe optional OpenObserve endpoint should be disabled without stopping existing backends")
			}
		})
	}
}

func TestLoadConfig_openobserve_backend_disabled_by_default(t *testing.T) {
	t.Setenv("OTEL_INGEST_TOKEN", "ingest-token")
	t.Setenv("OTEL_TRUSTED_PROXY_CIDRS", "127.0.0.1/32")
	t.Setenv("OTEL_RATE_LIMIT_HMAC_KEY", "hmac-key")

	cfg, err := loadConfig()
	if err != nil {
		t.Fatalf("loadConfig: %v", err)
	}
	if cfg.openobserveTracesURL != "" || cfg.openobserveMetricsURL != "" || cfg.openobserveLogsURL != "" {
		t.Fatal("OpenObserve URLs should be empty by default")
	}
	if cfg.openobserveAuth != "" {
		t.Fatal("OpenObserve auth should be empty by default")
	}
}
