package main

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/yohi/graft-ai/deploy/otel/alloy/internal/dispatcher"
	"github.com/yohi/graft-ai/deploy/otel/alloy/internal/ingress"
	"github.com/yohi/graft-ai/deploy/otel/alloy/internal/sampling"
)

type config struct {
	address                  string
	trustedCIDRs             []string
	proxySecret              string
	hmacKeySource            ingress.SecretSource
	samplingRatePPM          uint32
	tempoURL                 string
	lokiURL                  string
	lokiPayloadEnabled       bool
	lokiPayloadDisableReason string
	prometheusURL            string
	openobserveTracesURL     string
	openobserveMetricsURL    string
	openobserveLogsURL       string
	openobserveDisableReason string
	tempoAuth                string
	lokiAuth                 string
	prometheusAuth           string
	openobserveAuth          string
}

func loadConfig() (config, error) {
	proxySecret, err := requiredSecret("OTEL_INGEST_TOKEN", "OTEL_INGEST_TOKEN_FILE")
	if err != nil {
		return config{}, err
	}
	trustedCIDRs, err := splitRequiredEnv("OTEL_TRUSTED_PROXY_CIDRS")
	if err != nil {
		return config{}, err
	}
	hmacKeySource := ingress.SecretSource{
		FilePath:        strings.TrimSpace(os.Getenv("OTEL_RATE_LIMIT_HMAC_KEY_FILE")),
		EnvironmentName: "OTEL_RATE_LIMIT_HMAC_KEY",
	}
	if strings.TrimSpace(hmacKeySource.FilePath) == "" && strings.TrimSpace(os.Getenv(hmacKeySource.EnvironmentName)) == "" {
		return config{}, errors.New("OTEL_RATE_LIMIT_HMAC_KEY_FILE or OTEL_RATE_LIMIT_HMAC_KEY is required")
	}
	samplingRatePPM, err := sampling.ParseRatePPM(envOrDefault("OTEL_SAMPLING_RATE", defaultSamplingRate))
	if err != nil {
		return config{}, fmt.Errorf("parse OTEL_SAMPLING_RATE: %w", err)
	}
	tempoURL, err := endpointEnv("OTEL_TEMPO_URL", defaultTempoURL)
	if err != nil {
		return config{}, err
	}
	lokiURL, err := endpointEnv("OTEL_LOKI_URL", defaultLokiURL)
	if err != nil {
		return config{}, err
	}
	prometheusURL, err := endpointEnv("OTEL_PROMETHEUS_URL", defaultPrometheusURL)
	if err != nil {
		return config{}, err
	}
	openobserveTracesURL, err := optionalEndpointEnv("OTEL_OPENOBSERVE_TRACES_URL")
	openobserveEndpointInvalid := err != nil
	if err != nil {
		openobserveTracesURL = ""
	}
	openobserveMetricsURL, err := optionalEndpointEnv("OTEL_OPENOBSERVE_METRICS_URL")
	if err != nil {
		openobserveEndpointInvalid = true
		openobserveMetricsURL = ""
	}
	openobserveLogsURL, err := optionalEndpointEnv("OTEL_OPENOBSERVE_LOGS_URL")
	if err != nil {
		openobserveEndpointInvalid = true
		openobserveLogsURL = ""
	}
	openobserveDisableReason := ""
	openobserveEndpointRequested := strings.TrimSpace(os.Getenv("OTEL_OPENOBSERVE_TRACES_URL")) != "" ||
		strings.TrimSpace(os.Getenv("OTEL_OPENOBSERVE_METRICS_URL")) != "" ||
		strings.TrimSpace(os.Getenv("OTEL_OPENOBSERVE_LOGS_URL")) != ""
	openobserveAuth := strings.TrimSpace(os.Getenv("OTEL_OPENOBSERVE_AUTHORIZATION"))
	if openobserveEndpointRequested {
		switch {
		case openobserveEndpointInvalid:
			openobserveDisableReason = "endpoint_invalid"
		case !validOpenObserveIngestionAuthorization(openobserveAuth):
			if openobserveAuth == "" {
				openobserveDisableReason = "auth_missing"
			} else {
				openobserveDisableReason = "auth_invalid"
			}
		}
	}
	if openobserveDisableReason != "" {
		openobserveTracesURL, openobserveMetricsURL, openobserveLogsURL = "", "", ""
		openobserveAuth = ""
	}
	lokiPayloadEnabled, lokiPayloadDisableReason := cloudLogsPayloadDecision(lokiURL)
	return config{
		address:                  envOrDefault("OTEL_HTTP_ADDR", defaultAddress),
		trustedCIDRs:             trustedCIDRs,
		proxySecret:              proxySecret,
		hmacKeySource:            hmacKeySource,
		samplingRatePPM:          samplingRatePPM,
		tempoURL:                 tempoURL,
		lokiURL:                  lokiURL,
		lokiPayloadEnabled:       lokiPayloadEnabled,
		lokiPayloadDisableReason: lokiPayloadDisableReason,
		prometheusURL:            prometheusURL,
		openobserveTracesURL:     openobserveTracesURL,
		openobserveMetricsURL:    openobserveMetricsURL,
		openobserveLogsURL:       openobserveLogsURL,
		openobserveDisableReason: openobserveDisableReason,
		tempoAuth:                strings.TrimSpace(os.Getenv("OTEL_TEMPO_AUTHORIZATION")),
		lokiAuth:                 strings.TrimSpace(os.Getenv("OTEL_LOKI_AUTHORIZATION")),
		prometheusAuth:           strings.TrimSpace(os.Getenv("OTEL_PROMETHEUS_AUTHORIZATION")),
		openobserveAuth:          openobserveAuth,
	}, nil
}

func validOpenObserveIngestionAuthorization(value string) bool {
	value = strings.TrimSpace(value)
	if !strings.HasPrefix(value, "Basic ") {
		return false
	}
	encoded := strings.TrimPrefix(value, "Basic ")
	if strings.ContainsAny(encoded, "\r\n") {
		return false
	}
	decoded, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil {
		return false
	}
	username, token, ok := strings.Cut(string(decoded), ":")
	if !ok || len(username) == 0 || len(username) > 256 ||
		len(token) != len("o2oi_")+32 || !strings.HasPrefix(token, "o2oi_") {
		return false
	}
	for _, character := range username {
		if !(character >= 'a' && character <= 'z') &&
			!(character >= 'A' && character <= 'Z') &&
			!(character >= '0' && character <= '9') &&
			character != '-' && character != '_' {
			return false
		}
	}
	for _, character := range token[len("o2oi_"):] {
		if !(character >= 'a' && character <= 'z') &&
			!(character >= 'A' && character <= 'Z') &&
			!(character >= '0' && character <= '9') {
			return false
		}
	}
	return true
}

func requiredSecret(environmentName, fileEnvironmentName string) (string, error) {
	if value := strings.TrimSpace(os.Getenv(environmentName)); value != "" {
		return value, nil
	}
	filePath := strings.TrimSpace(os.Getenv(fileEnvironmentName))
	if filePath != "" {
		value, err := os.ReadFile(filePath)
		if err != nil {
			return "", fmt.Errorf("read %s: %w", fileEnvironmentName, err)
		}
		if secret := strings.TrimSpace(string(value)); secret != "" {
			return secret, nil
		}
	}
	return "", fmt.Errorf("%s or %s is required", environmentName, fileEnvironmentName)
}

func endpointEnv(name, fallback string) (string, error) {
	value := envOrDefault(name, fallback)
	parsed, err := url.Parse(value)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.User != nil {
		return "", fmt.Errorf("%s must be an HTTP(S) URL without embedded credentials", name)
	}
	return value, nil
}

func optionalEndpointEnv(name string) (string, error) {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return "", nil
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Host == "" || parsed.Scheme != "http" || parsed.User != nil || !isLocalOpenObserveHost(parsed.Hostname()) {
		return "", fmt.Errorf("%s must use the local OpenObserve HTTP endpoint without embedded credentials or empty", name)
	}
	return value, nil
}

func isLocalOpenObserveHost(host string) bool {
	if host == "openobserve" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func authHeader(value string) map[string]string {
	if value == "" {
		return nil
	}
	return map[string]string{"Authorization": value}
}

func tempoRetryPolicy() dispatcher.RetryPolicy {
	policy := dispatcher.DefaultRetryPolicy()
	policy.Backoff = []time.Duration{time.Second, 2 * time.Second}
	return policy
}

func requiredEnv(name string) (string, error) {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return "", fmt.Errorf("%s is required", name)
	}
	return value, nil
}

func splitRequiredEnv(name string) ([]string, error) {
	value, err := requiredEnv(name)
	if err != nil {
		return nil, err
	}
	parts := strings.Split(value, ",")
	for index := range parts {
		parts[index] = strings.TrimSpace(parts[index])
		if parts[index] == "" {
			return nil, fmt.Errorf("%s contains an empty CIDR", name)
		}
	}
	return parts, nil
}

func envOrDefault(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}
