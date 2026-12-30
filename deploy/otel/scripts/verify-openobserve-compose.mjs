import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function verifyOpenObserveCompose(
  config,
  { expectedLanAddress = "", expectedTrustedProxyAddress = "" } = {},
) {
  const alloy = config?.services?.alloy;
  const cloudflared = config?.services?.cloudflared;
  if (!alloy) {
    throw new Error("OpenObserve Compose must define Alloy");
  }

  const trustedProxyCidrs = String(
    alloy.environment?.OTEL_TRUSTED_PROXY_CIDRS ?? "",
  )
    .split(",")
    .map((cidr) => cidr.trim());
  const renderedTunnelAddress = cloudflared?.networks?.otel?.ipv4_address;
  if (
    renderedTunnelAddress &&
    expectedTrustedProxyAddress &&
    renderedTunnelAddress !== expectedTrustedProxyAddress
  ) {
    throw new Error(
      "cloudflared address does not match OTEL_EXPECTED_TRUSTED_PROXY_ADDRESS",
    );
  }
  const tunnelAddress = renderedTunnelAddress || expectedTrustedProxyAddress;
  let trustedProxyResult;
  if (!tunnelAddress) {
    trustedProxyResult =
      "trusted-proxy=UNVERIFIED (set OTEL_EXPECTED_TRUSTED_PROXY_ADDRESS to verify an override)";
  } else if (!trustedProxyCidrs.includes(`${tunnelAddress}/32`)) {
    throw new Error(
      "Alloy trusted proxy CIDRs must include the expected cloudflared address as /32",
    );
  } else {
    trustedProxyResult = "trusted-proxy=PASS";
  }
  const results = [trustedProxyResult];

  const ports = alloy.ports ?? [];
  if (ports.length === 0) {
    if (expectedLanAddress) {
      throw new Error(
        "OTEL_EXPECTED_LAN_ADDRESS is set but Alloy has no host-published listener",
      );
    }
    results.push("alloy-listener=SKIP (no host-published listener)");
    return results;
  }
  if (ports.length !== 1) {
    throw new Error("Alloy must have exactly one host-published listener");
  }

  const [port] = ports;
  const hostAddress = String(port.host_ip ?? "");
  if (!hostAddress || hostAddress === "0.0.0.0" || hostAddress === "::") {
    throw new Error("Alloy listener must not bind to a wildcard host address");
  }
  if (
    Number(port.target) !== 4318 ||
    Number(port.published) !== 4318 ||
    (port.protocol ?? "tcp") !== "tcp"
  ) {
    throw new Error("Alloy listener must publish OTLP/HTTP port 4318 only");
  }
  if (expectedLanAddress && hostAddress !== expectedLanAddress) {
    throw new Error(
      "Alloy listener address does not match OTEL_EXPECTED_LAN_ADDRESS",
    );
  }
  results.push(
    expectedLanAddress
      ? `alloy-listener=PASS (${hostAddress}:4318)`
      : `alloy-listener=UNVERIFIED (${hostAddress}:4318; set OTEL_EXPECTED_LAN_ADDRESS to verify)`,
  );
  return results;
}

function main() {
  const raw = readFileSync(0, "utf8");
  const results = verifyOpenObserveCompose(JSON.parse(raw), {
    expectedLanAddress: process.env.OTEL_EXPECTED_LAN_ADDRESS ?? "",
    expectedTrustedProxyAddress:
      process.env.OTEL_EXPECTED_TRUSTED_PROXY_ADDRESS ?? "",
  });
  for (const result of results) process.stdout.write(`${result}\n`);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
