// Local OpenObserve operating path: credential script, Compose wiring, Make
// targets and dashboard. The fake server mirrors the response shapes of the
// OpenObserve v1.3.0 ingestion-token API.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const root = resolve(import.meta.dirname, "..");
const script = join(
  root,
  "deploy/otel/scripts/prepare-openobserve-credentials.sh",
);
const basic = (user, pass) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
const tokenValue = (fill = "a") => `o2oi_${fill.repeat(32)}`;

function tempSecrets(t) {
  const dir = mkdtempSync(join(tmpdir(), "oo-secrets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runSmokeWithTempoResponse(t, tempoResponse, options = {}) {
  const dir = tempSecrets(t);
  const traceId = "0123456789abcdef0123456789abcdef";
  const spanId = "0123456789abcdef";
  const model = `graft-acceptance-model-${traceId.slice(0, 8)}`;
  const traceSearchBodyFile = join(dir, "trace-search-body.json");
  const preload = join(dir, "fetch-mock.mjs");
  writeFileSync(
    preload,
    `
import { writeFileSync } from "node:fs";
globalThis.setTimeout = (callback, _delay, ...args) => {
  queueMicrotask(() => callback(...args));
  return 0;
};
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.endsWith("/healthz")) {
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  }
  if (url.includes("/v1/traces")) {
    return new Response(JSON.stringify({ reason: "accepted" }), { status: 200 });
  }
  if (url.includes("?type=traces")) {
    writeFileSync(${JSON.stringify(traceSearchBodyFile)}, init.body);
    return new Response(JSON.stringify({ hits: [
      { trace_id: ${JSON.stringify(traceId)}, gen_ai_response_model: ${JSON.stringify(model)} },
    ] }), { status: 200 });
  }
  if (url.includes("?type=logs")) {
    return new Response(JSON.stringify({ hits: [
      { message: ${JSON.stringify(`trace_id=${traceId} "payload_dropped":true`)} },
    ] }), { status: 200 });
  }
  if (url.includes("?type=metrics")) {
    return new Response(JSON.stringify({ hits: [
      {
        __name__: "ai_gateway_requests_total",
        model: ${JSON.stringify(model)},
        provider: "graft-acceptance-provider",
        status_code: "200",
        value: 1,
      },
    ] }), { status: 200 });
  }
  if (url.startsWith("https://tempo.synthetic.invalid/")) {
    return new Response(
      JSON.stringify(${JSON.stringify(tempoResponse.body)}),
      { status: ${tempoResponse.status} },
    );
  }
  throw new Error("unexpected synthetic test URL");
};
`,
  );

  const child = spawn(
    process.execPath,
    [
      "--import",
      preload,
      join(root, "deploy/otel/scripts/openobserve-smoke.mjs"),
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        OTEL_SMOKE_URL: "https://synthetic.invalid/v1/traces",
        OTEL_SMOKE_TOKEN: "synthetic-ingest",
        OTEL_OPENOBSERVE_URL: "https://openobserve.synthetic.invalid",
        OTEL_OPENOBSERVE_AUTHORIZATION: "Basic c3ludGhldGlj",
        OTEL_OPENOBSERVE_ROOT_EMAIL: "root@synthetic.invalid",
        OTEL_OPENOBSERVE_ROOT_PASSWORD: "synthetic-root-password",
        OTEL_SMOKE_TRACE_ID: traceId,
        OTEL_SMOKE_SPAN_ID: spanId,
        OTEL_SMOKE_TRACE_START_TIME_UNIX_NANO:
          options.traceStartTimeUnixNano ?? "",
        OTEL_SMOKE_TEMPO_URL: "https://tempo.synthetic.invalid",
        OTEL_OPENOBSERVE_STARTUP_SETTLE_SECONDS: "0",
        OTEL_OPENOBSERVE_FLUSH_WAIT_SECONDS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  const exitCode = await new Promise((resolveCode, reject) => {
    child.once("error", reject);
    child.once("close", resolveCode);
  });
  const traceSearchBody = existsSync(traceSearchBodyFile)
    ? JSON.parse(readFileSync(traceSearchBodyFile, "utf8"))
    : null;
  return { exitCode, output, traceSearchBody };
}

async function fakeOpenObserve(t, tokens = [], options = {}) {
  const state = { tokens, creates: 0 };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const reply = (status, value) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(value));
      };
      const auth = request.headers.authorization ?? "";
      if (
        request.url === "/api/default/ingestion-tokens" &&
        request.method === "GET" &&
        options.tokenListRedirect
      ) {
        response.writeHead(302, { Location: options.tokenListRedirect });
        return response.end();
      }
      if (request.url === "/healthz")
        return reply(options.healthStatus ?? 200, { status: "ok" });
      if (request.url === "/api/default/v1/traces") {
        const ok = state.tokens.some(
          (k) => k.enabled && auth === basic(k.name, k.token),
        );
        return reply(ok ? 200 : 401, {});
      }
      if (request.url === "/api/default/ingestion-tokens") {
        if (!auth.startsWith("Basic ")) return reply(401, {});
        if (request.method === "GET") return reply(200, { data: state.tokens });
        const { name } = JSON.parse(body);
        const created = {
          name,
          token: options.createdToken ?? tokenValue(String(++state.creates)),
          enabled: true,
        };
        state.tokens.push(created);
        return reply(200, { data: created });
      }
      return reply(404, {});
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  state.url = `http://127.0.0.1:${server.address().port}`;
  return state;
}

async function prepare(secrets, args, env = {}) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("OPENOBSERVE_"),
    ),
  );
  try {
    const { stdout, stderr } = await promisify(execFile)(
      "bash",
      [script, ...args],
      {
        env: {
          ...inherited,
          OPENOBSERVE_ORG: "default",
          OPENOBSERVE_HTTP_PORT: "5080",
          OPENOBSERVE_SECRETS_DIR: secrets,
          ...env,
        },
        timeout: 60_000,
      },
    );
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    return { code: error.code ?? 1, output: `${error.stdout}${error.stderr}` };
  }
}

const read = (dir, name) => readFileSync(join(dir, name), "utf8");
const rootPassword = (dir) =>
  read(dir, "openobserve.env").match(/^ZO_ROOT_USER_PASSWORD=(.+)$/m)[1];

async function runExternalSmoke(env, input) {
  const child = spawn(
    "bash",
    [join(root, "deploy/otel/scripts/observability-external-smoke.sh")],
    {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  child.stdin.end(input);
  const code = await new Promise((resolveCode, reject) => {
    child.once("error", reject);
    child.once("close", resolveCode);
  });
  return { code, output };
}

test("root credentials are generated once, mode 600, and never printed", async (t) => {
  const dir = tempSecrets(t);
  const first = await prepare(dir, ["root"]);
  assert.equal(first.code, 0, first.output);
  const generated = read(dir, "openobserve.env");
  assert.match(generated, /^ZO_ROOT_USER_EMAIL=\S+@\S+$/m);
  assert.ok(rootPassword(dir).length >= 24);
  assert.equal(statSync(join(dir, "openobserve.env")).mode & 0o777, 0o600);
  assert.ok(!first.output.includes(rootPassword(dir)));

  const second = await prepare(dir, ["root"]);
  assert.equal(second.code, 0, second.output);
  assert.equal(read(dir, "openobserve.env"), generated);
});

test("an empty existing root credential file is replaced with mode 600", async (t) => {
  const dir = tempSecrets(t);
  const file = join(dir, "openobserve.env");
  writeFileSync(file, "", { mode: 0o644 });

  const result = await prepare(dir, ["root"]);
  assert.equal(result.code, 0, result.output);
  assert.match(read(dir, "openobserve.env"), /^ZO_ROOT_USER_EMAIL=/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("first run creates a token and writes only the Authorization header", async (t) => {
  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t);
  const result = await prepare(dir, [], { OPENOBSERVE_URL: oo.url });
  assert.equal(result.code, 0, result.output);
  // No URL lines: container URLs come from Compose, the host URL stays on the host.
  assert.equal(
    read(dir, "openobserve-alloy.env"),
    `OTEL_OPENOBSERVE_AUTHORIZATION=${basic("graft-ai-alloy", tokenValue("1"))}\n`,
  );
  assert.equal(
    statSync(join(dir, "openobserve-alloy.env")).mode & 0o777,
    0o600,
  );
  for (const secret of [
    "o2oi_",
    rootPassword(dir),
    basic("graft-ai-alloy", tokenValue("1")),
  ]) {
    assert.ok(!result.output.includes(secret), "credential printed to output");
  }
});

test("rerun with a working credential changes nothing", async (t) => {
  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t);
  await prepare(dir, [], { OPENOBSERVE_URL: oo.url });
  const before = read(dir, "openobserve-alloy.env");
  const again = await prepare(dir, [], { OPENOBSERVE_URL: oo.url });
  assert.equal(again.code, 0, again.output);
  assert.equal(oo.creates, 1);
  assert.equal(read(dir, "openobserve-alloy.env"), before);
  assert.ok(!existsSync(join(dir, "openobserve-alloy.env.previous")));
});

test("a rejected existing credential is preserved and never rotated automatically", async (t) => {
  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t, [
    { name: "graft-ai-alloy", token: tokenValue("c"), enabled: true },
  ]);
  const stale = `OTEL_OPENOBSERVE_AUTHORIZATION=${basic("graft-ai-alloy", tokenValue("s"))}\n`;
  // A hand-written file may be world-readable; neither copy may stay that way.
  writeFileSync(join(dir, "openobserve-alloy.env"), stale, { mode: 0o644 });
  const result = await prepare(dir, [], { OPENOBSERVE_URL: oo.url });
  assert.notEqual(result.code, 0);
  assert.equal(oo.creates, 0);
  assert.equal(read(dir, "openobserve-alloy.env"), stale);
  assert.ok(!existsSync(join(dir, "openobserve-alloy.env.previous")));
  assert.match(result.output, /credential was not changed/i);
  assert.equal(
    statSync(join(dir, "openobserve-alloy.env")).mode & 0o777,
    0o600,
  );
});

test("a disabled token is not re-enabled or written", async (t) => {
  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t, [
    { name: "graft-ai-alloy", token: tokenValue("r"), enabled: false },
  ]);
  const result = await prepare(dir, [], { OPENOBSERVE_URL: oo.url });
  assert.notEqual(result.code, 0);
  assert.match(result.output, /disabled/);
  assert.ok(!existsSync(join(dir, "openobserve-alloy.env")));
});

test("a working replacement token is kept without repeating its name", async (t) => {
  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t, [
    { name: "graft-ai-alloy", token: tokenValue("r"), enabled: false },
  ]);
  const issued = await prepare(dir, [], {
    OPENOBSERVE_URL: oo.url,
    OPENOBSERVE_TOKEN_NAME: "graft-ai-alloy-2",
  });
  assert.equal(issued.code, 0, issued.output);
  const written = read(dir, "openobserve-alloy.env");

  const later = await prepare(dir, [], { OPENOBSERVE_URL: oo.url });
  assert.equal(later.code, 0, later.output);
  assert.equal(read(dir, "openobserve-alloy.env"), written);
});

test("a user or service account credential is preserved and rejected without rotation", async (t) => {
  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t, [
    { name: "svc@graft-ai.local", token: tokenValue("x"), enabled: true },
  ]);
  writeFileSync(
    join(dir, "openobserve-alloy.env"),
    `OTEL_OPENOBSERVE_AUTHORIZATION=${basic("svc@graft-ai.local", tokenValue("x"))}\n`,
    { mode: 0o600 },
  );
  const result = await prepare(dir, [], { OPENOBSERVE_URL: oo.url });
  assert.notEqual(result.code, 0);
  assert.match(
    read(dir, "openobserve-alloy.env"),
    new RegExp(basic("svc@graft-ai.local", tokenValue("x"))),
  );
  assert.equal(oo.creates, 0);
});

test("credential requests ignore curl proxy environment and curlrc", async (t) => {
  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t);
  let proxyRequests = 0;
  const proxy = createServer((request, response) => {
    proxyRequests += 1;
    request.resume();
    response.writeHead(502);
    response.end();
  });
  await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
  t.after(() => proxy.close());

  const curlHome = join(dir, "curl-home");
  const curlrc = join(curlHome, ".curlrc");
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  mkdirSync(curlHome);
  writeFileSync(curlrc, `proxy = "${proxyUrl}"\nlocation\n`);
  const result = await prepare(dir, [], {
    OPENOBSERVE_URL: oo.url,
    CURL_HOME: curlHome,
    HOME: curlHome,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    NO_PROXY: "",
    no_proxy: "",
    OPENOBSERVE_WAIT_SECONDS: "1",
  });

  assert.equal(result.code, 0, result.output);
  assert.equal(
    proxyRequests,
    0,
    "OpenObserve credentials or payload went through a proxy",
  );
});

test("credential requests do not follow authenticated redirects from loopback", async (t) => {
  const dir = tempSecrets(t);
  const curlHome = join(dir, "curl-home");
  mkdirSync(curlHome);
  writeFileSync(join(curlHome, ".curlrc"), "location\n");
  let redirectedRequests = 0;
  const redirectTarget = createServer((request, response) => {
    redirectedRequests += 1;
    request.resume();
    response.writeHead(200);
    response.end("ok");
  });
  await new Promise((done) => redirectTarget.listen(0, "127.0.0.1", done));
  t.after(() => redirectTarget.close());
  const redirectUrl = `http://127.0.0.1:${redirectTarget.address().port}`;

  const oo = await fakeOpenObserve(t, [], {
    tokenListRedirect: redirectUrl,
  });
  const result = await prepare(dir, [], {
    OPENOBSERVE_URL: oo.url,
    CURL_HOME: curlHome,
    HOME: curlHome,
    OPENOBSERVE_WAIT_SECONDS: "1",
  });

  assert.notEqual(
    result.code,
    0,
    "a redirected token-list request must fail setup",
  );
  assert.equal(
    oo.creates,
    0,
    "setup continued to token creation after a redirect",
  );
  assert.equal(existsSync(join(dir, "openobserve-alloy.env")), false);
  assert.equal(
    redirectedRequests,
    0,
    "credential request followed an external-origin redirect",
  );
});

test("a redirected health check is not considered ready", async (t) => {
  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t, [], { healthStatus: 302 });
  const result = await prepare(dir, [], {
    OPENOBSERVE_URL: oo.url,
    OPENOBSERVE_WAIT_SECONDS: "1",
  });

  assert.notEqual(result.code, 0);
  assert.equal(oo.creates, 0);
  assert.equal(existsSync(join(dir, "openobserve-alloy.env")), false);
});

test("credential setup rejects a token that does not match the v1.3.0 token shape", async (t) => {
  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t, [], { createdToken: "o2oi_short" });
  const result = await prepare(dir, [], {
    OPENOBSERVE_URL: oo.url,
    OPENOBSERVE_WAIT_SECONDS: "1",
  });

  assert.notEqual(result.code, 0);
  assert.match(result.output, /invalid ingestion token/);
  assert.equal(existsSync(join(dir, "openobserve-alloy.env")), false);
});

test("credential setup rejects non-ASCII token names before contacting OpenObserve", async (t) => {
  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t);
  const result = await prepare(dir, [], {
    OPENOBSERVE_URL: oo.url,
    OPENOBSERVE_TOKEN_NAME: "graft-é",
    OPENOBSERVE_WAIT_SECONDS: "1",
  });

  assert.notEqual(result.code, 0);
  assert.match(result.output, /OPENOBSERVE_TOKEN_NAME/);
  assert.equal(oo.creates, 0);
});

test("OpenObserve smoke fetches reject redirects", () => {
  const source = readFileSync(
    join(root, "deploy/otel/scripts/openobserve-smoke.mjs"),
    "utf8",
  );
  assert.match(source, /redirect:\s*"error"/);
});

test("external smoke disables curlrc, proxies, redirects and URL globbing", () => {
  const source = readFileSync(
    join(root, "deploy/otel/scripts/observability-external-smoke.sh"),
    "utf8",
  );
  assert.match(source, /curl -q/);
  assert.match(source, /--proxy '' --noproxy '\*'/);
  assert.match(source, /--globoff/);
  assert.match(source, /--proto '=https'/);
  assert.equal((source.match(/^\s*curl\b/gm) ?? []).length, 1);
  assert.doesNotMatch(source, /--location|--retry/);
});

test("OpenObserve smoke fails immediately when any search response contains a canary", () => {
  const source = readFileSync(
    join(root, "deploy/otel/scripts/openobserve-smoke.mjs"),
    "utf8",
  );
  assert.match(
    source,
    /error instanceof SyntheticCanaryLeakError\) throw error/,
  );
});

test("OpenObserve smoke reports a secondary canary leak without mislabeling OpenObserve", async (t) => {
  const promptCanary = "GRAFT_PROMPT_CANARY_0123456789abcdef0123456789abcdef";
  const { exitCode, output } = await runSmokeWithTempoResponse(t, {
    status: 200,
    body: {
      traceId: "0123456789abcdef0123456789abcdef",
      prompt: promptCanary,
    },
  });

  assert.notEqual(exitCode, 0);
  assert.match(output, /Backend openobserve-traces=PASS/);
  assert.match(output, /Backend openobserve-logs=PASS/);
  assert.match(output, /Backend openobserve-metrics=PASS/);
  assert.match(output, /Backend tempo=FAIL \(canary leak detected\)/);
  assert.doesNotMatch(output, /Backend openobserve=(?:FAIL|UNVERIFIED)/);
  assert.ok(!output.includes(promptCanary), "canary value must stay hidden");
});

test("OpenObserve smoke accepts a Base64-encoded Tempo trace ID", async (t) => {
  const traceId = "0123456789abcdef0123456789abcdef";
  const { exitCode, output } = await runSmokeWithTempoResponse(t, {
    status: 200,
    body: { traceId: Buffer.from(traceId, "hex").toString("base64") },
  });

  assert.equal(exitCode, 0, output);
  assert.match(output, /Backend tempo=PASS/);
});

test("OpenObserve smoke does not case-fold a Base64 Tempo trace ID", async (t) => {
  const traceId = "0123456789abcdef0123456789abcdef";
  const traceIdBase64 = Buffer.from(traceId, "hex").toString("base64");
  const wrongCase = [...traceIdBase64]
    .map((character) =>
      character === character.toUpperCase()
        ? character.toLowerCase()
        : character.toUpperCase(),
    )
    .join("");
  const { exitCode, output } = await runSmokeWithTempoResponse(t, {
    status: 200,
    body: { traceId: wrongCase },
  });

  assert.notEqual(exitCode, 0);
  assert.match(output, /Backend tempo=UNVERIFIED/);
});

test("OpenObserve smoke searches from the synthetic span start after a long build", async (t) => {
  const traceStartTimeUnixNano = String(
    BigInt(Date.now() - 30 * 60 * 1000) * 1_000_000n,
  );
  const { exitCode, output, traceSearchBody } = await runSmokeWithTempoResponse(
    t,
    {
      status: 200,
      body: { traceId: "0123456789abcdef0123456789abcdef" },
    },
    { traceStartTimeUnixNano },
  );
  assert.equal(exitCode, 0, output);
  assert.ok(traceSearchBody, "trace search request must be captured");
  assert.ok(
    traceSearchBody.query.start_time <=
      Number(BigInt(traceStartTimeUnixNano) / 1000n),
    "search window must include the generated span start",
  );
});

test("OpenObserve smoke keeps ordinary secondary failures attributed to their backend", async (t) => {
  const { exitCode, output } = await runSmokeWithTempoResponse(t, {
    status: 404,
    body: { status: "not found" },
  });

  assert.notEqual(exitCode, 0);
  assert.match(output, /Backend tempo=FAIL \(matching data not confirmed\)/);
  assert.doesNotMatch(output, /Backend openobserve=(?:FAIL|UNVERIFIED)/);
});

test("OpenObserve smoke does not retry a canary-bearing trace response into a PASS", async (t) => {
  const dir = tempSecrets(t);
  const traceId = "0123456789abcdef0123456789abcdef";
  const spanId = "0123456789abcdef";
  const model = `graft-acceptance-model-${traceId.slice(0, 8)}`;
  const promptCanary = `GRAFT_PROMPT_CANARY_${traceId}`;
  const countFile = join(dir, "trace-search-count");
  const preload = join(dir, "fetch-mock.mjs");
  writeFileSync(
    preload,
    `
import { writeFileSync } from "node:fs";
let traceSearches = 0;
globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.endsWith("/healthz")) {
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  }
  if (url.includes("/v1/traces")) {
    return new Response(JSON.stringify({ reason: "accepted" }), { status: 200 });
  }
  if (url.includes("?type=traces")) {
    traceSearches += 1;
    writeFileSync(${JSON.stringify(countFile)}, String(traceSearches));
    return new Response(JSON.stringify({ hits: [
      { trace_id: ${JSON.stringify(traceId)}, gen_ai_response_model: ${JSON.stringify(model)} },
      { unrelated_column: ${JSON.stringify(promptCanary)} },
    ] }), { status: 200 });
  }
  throw new Error("unexpected synthetic test URL");
};
`,
  );

  const child = spawn(
    process.execPath,
    [
      "--import",
      preload,
      join(root, "deploy/otel/scripts/openobserve-smoke.mjs"),
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        OTEL_SMOKE_URL: "https://synthetic.invalid/v1/traces",
        OTEL_SMOKE_TOKEN: "synthetic-ingest",
        OTEL_OPENOBSERVE_URL: "https://openobserve.synthetic.invalid",
        OTEL_OPENOBSERVE_AUTHORIZATION: "Basic c3ludGhldGlj",
        OTEL_OPENOBSERVE_ROOT_EMAIL: "root@synthetic.invalid",
        OTEL_OPENOBSERVE_ROOT_PASSWORD: "synthetic-root-password",
        OTEL_SMOKE_TRACE_ID: traceId,
        OTEL_SMOKE_SPAN_ID: spanId,
        OTEL_OPENOBSERVE_STARTUP_SETTLE_SECONDS: "0",
        OTEL_OPENOBSERVE_FLUSH_WAIT_SECONDS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  const exitCode = await new Promise((resolveCode, reject) => {
    child.once("error", reject);
    child.once("close", resolveCode);
  });

  assert.notEqual(exitCode, 0);
  assert.match(output, /Backend openobserve=FAIL/);
  assert.equal(
    readFileSync(countFile, "utf8"),
    "1",
    "leak observation must not be retried",
  );
  assert.ok(
    !output.includes(promptCanary),
    "canary value must not appear in diagnostics",
  );
});

test("credential and Compose smoke curl requests ignore proxies and curlrc", () => {
  for (const path of [
    "deploy/otel/scripts/prepare-openobserve-credentials.sh",
    "deploy/otel/tests/openobserve-compose-smoke.test.sh",
  ]) {
    const source = readFileSync(join(root, path), "utf8");
    assert.ok(
      (source.match(/curl -q --proxy '' --noproxy '\*'/g) ?? []).length >= 3,
      `${path} must disable curlrc and proxies on every request`,
    );
  }
});

test("external smoke sends once over verified TLS without redirect, proxy, glob, or secret output", async (t) => {
  const dir = tempSecrets(t);
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );

  const received = [];
  let receiverRequests = 0;
  let redirectTargetRequests = 0;
  const receiver = createHttpsServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (request, response) => {
      receiverRequests += 1;
      if (request.url === "/redirect") {
        response.writeHead(302, { Location: "/redirect-target" });
        return response.end();
      }
      if (request.url === "/redirect-target") redirectTargetRequests += 1;
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        received.push({
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks),
        });
        response.writeHead(200);
        response.end("response-body-must-not-print");
      });
    },
  );
  await new Promise((done) => receiver.listen(0, "127.0.0.1", done));
  t.after(() => receiver.close());

  let proxyRequests = 0;
  const proxy = createServer((request, response) => {
    proxyRequests += 1;
    request.resume();
    response.writeHead(502);
    response.end();
  });
  await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
  t.after(() => proxy.close());

  const fakeBin = join(dir, "bin");
  const curlHome = join(dir, "curl-home");
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  mkdirSync(fakeBin);
  mkdirSync(curlHome);
  writeFileSync(
    join(curlHome, ".curlrc"),
    `proxy = "${proxyUrl}"\nlocation\ninsecure\n`,
  );
  const fakeGo = join(fakeBin, "go");
  writeFileSync(
    fakeGo,
    '#!/usr/bin/env bash\noutput=\nwhile (($#)); do if [[ "$1" == --output ]]; then output="$2"; shift 2; else shift; fi; done\nprintf "synthetic payload" > "$output"\nprintf "trace_id=0123456789abcdef0123456789abcdef\\n"\n',
    { mode: 0o700 },
  );
  chmodSync(fakeGo, 0o700);

  const port = receiver.address().port;
  const endpoint = `https://127.0.0.1:${port}`;
  const secrets = [
    "CF_ID_SYNTHETIC",
    "CF_SECRET_SYNTHETIC",
    "BEARER_SYNTHETIC",
  ];
  const baseEnv = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH}`,
    HOME: curlHome,
    CURL_HOME: curlHome,
    OTEL_SMOKE_EXTERNAL_URL: `${endpoint}/v1/traces`,
    CURL_CA_BUNDLE: cert,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    NO_PROXY: "",
    no_proxy: "",
  };
  const success = await runExternalSmoke(baseEnv, `${secrets.join("\n")}\n`);
  assert.equal(success.code, 0, success.output);
  assert.equal(
    received.length,
    1,
    "exactly one synthetic request should be sent",
  );
  assert.equal(received[0].url, "/v1/traces");
  assert.equal(received[0].headers["cf-access-client-id"], secrets[0]);
  assert.equal(received[0].headers["cf-access-client-secret"], secrets[1]);
  assert.equal(received[0].headers.authorization, `Bearer ${secrets[2]}`);
  assert.equal(received[0].headers["content-type"], "application/x-protobuf");
  assert.equal(proxyRequests, 0, "request must bypass all proxy variables");
  assert.ok(secrets.every((secret) => !success.output.includes(secret)));
  assert.ok(!success.output.includes("response-body-must-not-print"));

  const beforeRedirect = received.length;
  const beforeRedirectRequests = receiverRequests;
  const redirect = await runExternalSmoke(
    { ...baseEnv, OTEL_SMOKE_EXTERNAL_URL: `${endpoint}/redirect` },
    `${secrets.join("\n")}\n`,
  );
  assert.notEqual(redirect.code, 0);
  assert.equal(
    receiverRequests,
    beforeRedirectRequests + 1,
    "redirect response must be requested once",
  );
  assert.equal(
    received.length,
    beforeRedirect,
    "redirect target must not receive the POST",
  );
  assert.equal(
    redirectTargetRequests,
    0,
    "redirect target must receive no request",
  );
  assert.ok(secrets.every((secret) => !redirect.output.includes(secret)));

  const beforeInvalid = received.length;
  const invalid = await runExternalSmoke(
    { ...baseEnv, OTEL_SMOKE_EXTERNAL_URL: `${endpoint}/v1/{traces,metrics}` },
    `${secrets.join("\n")}\n`,
  );
  assert.notEqual(invalid.code, 0);
  assert.equal(
    received.length,
    beforeInvalid,
    "invalid URL must be rejected before sending",
  );
  assert.ok(secrets.every((secret) => !invalid.output.includes(secret)));

  const beforeUntrustedTls = received.length;
  const untrustedTls = await runExternalSmoke(
    { ...baseEnv, CURL_CA_BUNDLE: "" },
    `${secrets.join("\n")}\n`,
  );
  assert.notEqual(
    untrustedTls.code,
    0,
    "untrusted certificate must fail verification",
  );
  assert.equal(received.length, beforeUntrustedTls);
  assert.ok(secrets.every((secret) => !untrustedTls.output.includes(secret)));
});

test("Compose smoke curl requests use whole-request timeouts and retry transport errors", () => {
  const source = readFileSync(
    join(root, "deploy/otel/tests/openobserve-compose-smoke.test.sh"),
    "utf8",
  );
  assert.equal(
    (source.match(/curl -q --proxy '' --noproxy '\*'/g) ?? []).length,
    3,
  );
  assert.ok((source.match(/--max-time/g) ?? []).length >= 3);
  assert.match(source, /if status="\$\(curl[\s\S]*?--max-time/);
  assert.match(source, /stable_seconds=0[\s\S]*?request failed/i);
});

test("OpenObserve token guide preserves credentials until replacement delivery is owner-verified", () => {
  for (const path of [
    "docs/openobserve-local-integration.md",
    "docs/openobserve-local-integration.ja.md",
  ]) {
    const source = readFileSync(join(root, path), "utf8");
    assert.match(source, /HOLD|保留/);
    assert.match(source, /Owner|Owner/);
    assert.match(source, /delivery|配送/);
    assert.match(source, /pre-?validat|事前検証|事前確認/i);
    assert.match(source, /IAM\s*→\s*Ingestion Tokens/);
    assert.match(source, /default/);
    assert.match(source, /Disable|無効化/);
    assert.match(source, /make openobserve-disable/);
    assert.match(
      source,
      /stops delivery; it does not disable|配送を停止するだけで、ingestion token 自体は無効化しません/,
    );
    assert.doesNotMatch(source, /curl -fsS -u .*PATCH/);
    assert.doesNotMatch(
      source,
      /&&\s*\\?\s*OPENOBSERVE_TOKEN_NAME=.*make openobserve-enable/,
    );
  }
});

test("credential subprocess ignores inherited OpenObserve settings but honors test env", async (t) => {
  const previousOrg = process.env.OPENOBSERVE_ORG;
  const previousPort = process.env.OPENOBSERVE_HTTP_PORT;
  process.env.OPENOBSERVE_ORG = "inherited-org";
  process.env.OPENOBSERVE_HTTP_PORT = "5999";
  t.after(() => {
    if (previousOrg === undefined) delete process.env.OPENOBSERVE_ORG;
    else process.env.OPENOBSERVE_ORG = previousOrg;
    if (previousPort === undefined) delete process.env.OPENOBSERVE_HTTP_PORT;
    else process.env.OPENOBSERVE_HTTP_PORT = previousPort;
  });

  const dir = tempSecrets(t);
  const oo = await fakeOpenObserve(t);
  const result = await prepare(dir, [], {
    OPENOBSERVE_URL: oo.url,
    OPENOBSERVE_WAIT_SECONDS: "1",
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(oo.creates, 1);
});

test("an unreachable OpenObserve leaves existing credentials untouched", async (t) => {
  const dir = tempSecrets(t);
  const existing = "OTEL_OPENOBSERVE_AUTHORIZATION=Basic a2VlcDptZQ==\n";
  writeFileSync(join(dir, "openobserve-alloy.env"), existing, { mode: 0o600 });
  const result = await prepare(dir, [], {
    OPENOBSERVE_URL: "http://127.0.0.1:1",
    OPENOBSERVE_WAIT_SECONDS: "1",
  });
  assert.notEqual(result.code, 0);
  assert.equal(read(dir, "openobserve-alloy.env"), existing);
});

const base = ["-f", "deploy/otel/docker-compose.yml"];
const service = ["-f", "deploy/otel/docker-compose.openobserve.yml"];
const delivery = ["-f", "deploy/otel/docker-compose.openobserve-delivery.yml"];

function composeConfig(secrets, files) {
  const output = execFileSync(
    "docker",
    [
      "compose",
      ...files,
      "--profile",
      "openobserve",
      "config",
      "--format",
      "json",
    ],
    {
      cwd: root,
      env: { ...process.env, OPENOBSERVE_SECRETS_DIR: secrets },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return JSON.parse(output);
}

function seedEnvFiles(t) {
  const dir = tempSecrets(t);
  writeFileSync(
    join(dir, "openobserve.env"),
    "ZO_ROOT_USER_EMAIL=a@b.c\nZO_ROOT_USER_PASSWORD=x\n",
  );
  writeFileSync(
    join(dir, "openobserve-alloy.env"),
    "OTEL_OPENOBSERVE_AUTHORIZATION=Basic dGVzdA==\n",
  );
  return dir;
}

test("delivery overlay wires Alloy to container URLs without any local override", (t) => {
  const alloy = composeConfig(seedEnvFiles(t), [
    ...base,
    ...service,
    ...delivery,
  ]).services.alloy;
  const prefix = "http://openobserve:5080/api/default";
  assert.equal(
    alloy.environment.OTEL_OPENOBSERVE_TRACES_URL,
    `${prefix}/v1/traces`,
  );
  assert.equal(
    alloy.environment.OTEL_OPENOBSERVE_METRICS_URL,
    `${prefix}/v1/metrics`,
  );
  assert.equal(
    alloy.environment.OTEL_OPENOBSERVE_LOGS_URL,
    `${prefix}/loki/api/v1/push`,
  );
  assert.equal(
    alloy.environment.OTEL_OPENOBSERVE_AUTHORIZATION,
    "Basic dGVzdA==",
  );
  // Existing backends stay configured.
  assert.equal(alloy.environment.OTEL_TEMPO_URL, "http://tempo:4318/v1/traces");
});

test("delivery is opt-in and fails closed without a credential", (t) => {
  const seeded = seedEnvFiles(t);
  const alloy = composeConfig(seeded, [...base, ...service]).services.alloy;
  assert.deepEqual(
    Object.keys(alloy.environment).filter((k) => k.includes("OPENOBSERVE")),
    [],
  );
  rmSync(join(seeded, "openobserve-alloy.env"));
  assert.doesNotThrow(() => composeConfig(seeded, [...base, ...service]));
  assert.throws(() =>
    composeConfig(seeded, [...base, ...service, ...delivery]),
  );
});

test("OpenObserve creates the shared network when it is missing and stays local", (t) => {
  const config = composeConfig(seedEnvFiles(t), [...base, ...service]);
  assert.ok(
    !config.networks.otel.external,
    "external network blocks first start",
  );
  assert.equal(config.networks.otel.ipam.config[0].subnet, "172.30.0.0/24");
  const env = config.services.openobserve.environment;
  assert.equal(env.ZO_TELEMETRY, "false");
  assert.equal(env.ZO_MMDB_DISABLE_DOWNLOAD, "true");
  assert.equal(env.ZO_MODEL_PRICING_ENABLED, "false");
});

test("openobserve-down stops only OpenObserve", () => {
  const plan = execFileSync("make", ["-n", "openobserve-down"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.match(plan, /rm --stop --force openobserve\s*$/m);
  assert.doesNotMatch(plan, /\sdown(\s|$)|--volumes|\s-v\s/);
});

test("observability targets expose safe setup, up, status, smoke and down flows", () => {
  const setup = execFileSync("make", ["-n", "observability-setup"], {
    cwd: root,
    encoding: "utf8",
  });
  const up = execFileSync("make", ["-n", "observability-up"], {
    cwd: root,
    encoding: "utf8",
  });
  const status = execFileSync("make", ["-n", "observability-status"], {
    cwd: root,
    encoding: "utf8",
  });
  const smoke = execFileSync("make", ["-n", "observability-smoke"], {
    cwd: root,
    encoding: "utf8",
  });
  const down = execFileSync("make", ["-n", "observability-down"], {
    cwd: root,
    encoding: "utf8",
  });

  assert.match(setup, /verify-otel-config\.mjs/);
  assert.match(setup, /verify-openobserve-compose\.mjs/);
  assert.match(setup, /prepare-openobserve-credentials\.sh root/);
  assert.match(
    setup,
    /docker compose .*docker-compose\.openobserve\.yml.*--profile openobserve up -d openobserve/,
  );
  assert.match(up, /docker-compose\.openobserve-delivery\.yml/);
  assert.match(up, /--no-recreate tempo loki prometheus/);
  assert.match(status, /ps openobserve alloy tempo loki prometheus/);
  assert.match(status, /verify-openobserve-compose\.mjs/);
  assert.match(smoke, /openobserve-compose-smoke\.test\.sh/);
  assert.match(down, /rm --stop --force openobserve/);
  assert.doesNotMatch(down, /down\s+(-v|--volumes)|volume rm/);
});

test("observability up preserves user Compose overrides before the mandatory delivery overlay", () => {
  const plan = execFileSync("make", ["-n", "observability-up"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, OTEL_COMPOSE_FLAGS: "-f operator-subnet.yml" },
  });
  const deliveryLine = plan
    .split("\n")
    .find((line) => line.includes("docker-compose.openobserve-delivery.yml"));
  assert.ok(deliveryLine, "delivery overlay must be part of Alloy recreation");
  assert.ok(
    deliveryLine.indexOf("docker-compose.openobserve.yml") <
      deliveryLine.indexOf("operator-subnet.yml") &&
      deliveryLine.indexOf("operator-subnet.yml") <
        deliveryLine.indexOf("docker-compose.openobserve-delivery.yml"),
    deliveryLine,
  );
  assert.doesNotMatch(deliveryLine, /--project-name/);
  assert.match(deliveryLine, /--profile openobserve/);
});

test("isolated OpenObserve smoke sends a generated Protobuf payload with bounded backend checks", () => {
  const composeSmoke = readFileSync(
    join(root, "deploy/otel/tests/openobserve-compose-smoke.test.sh"),
    "utf8",
  );
  const smoke = readFileSync(
    join(root, "deploy/otel/scripts/openobserve-smoke.mjs"),
    "utf8",
  );
  assert.match(composeSmoke, /go run \.\/cmd\/otel-acceptance/);
  assert.match(
    composeSmoke,
    /OTEL_SMOKE_PROTOBUF_FILE: \/tmp\/synthetic-acceptance\.pb/,
  );
  assert.match(composeSmoke, /synthetic-acceptance\.pb:ro/);
  assert.match(smoke, /application\/x-protobuf/);
  for (const backend of ["prometheus", "loki", "tempo"]) {
    assert.match(smoke, new RegExp(`OTEL_SMOKE_${backend.toUpperCase()}_URL`));
  }
  assert.match(smoke, /GRAFT_PROMPT_CANARY_/);
  assert.match(smoke, /GRAFT_COMPLETION_CANARY_/);
  assert.match(
    smoke,
    /async function runSmokeTest\(\) \{\s*const payload = protobufFile/,
  );
  assert.ok(
    composeSmoke.indexOf("provision_ingestion_token\n") <
      composeSmoke.indexOf('payload_summary="$(\n') &&
      composeSmoke.indexOf('payload_summary="$(\n') <
        composeSmoke.indexOf("# Phase 2:"),
    "fixture generation must happen after token provisioning and before Phase 2",
  );
  assert.match(
    composeSmoke,
    /OTEL_SMOKE_TRACE_START_TIME_UNIX_NANO: "\$\{trace_start_time_unix_nano\}"/,
  );
  assert.match(smoke, /metricModel/);
  assert.match(
    smoke,
    /gateway: usesAcceptanceTrace \? "graft-acceptance" : "smoke",\s+env: usesAcceptanceTrace \? "synthetic-acceptance" : "smoke",\s+model: metricModel/,
  );
  assert.match(smoke, /provider: usesAcceptanceTrace/);
  assert.match(smoke, /"smoke-provider"/);
  assert.match(smoke, /"graft-acceptance-provider"/);
  assert.match(smoke, /"smoke-response-model"/);
  assert.match(smoke, /matchesRecentSyntheticMetric\(value, backendLabels\)/);
});

test("external smoke is an explicit opt-in and keeps credentials out of argv and output", () => {
  const plan = execFileSync("make", ["-n", "observability-smoke-external"], {
    cwd: root,
    encoding: "utf8",
  });
  const source = readFileSync(
    join(root, "deploy/otel/scripts/observability-external-smoke.sh"),
    "utf8",
  );
  assert.match(plan, /observability-external-smoke\.sh/);
  assert.match(source, /read -r -s/);
  assert.match(source, /--header @-/);
  assert.match(source, /--output \/dev\/null/);
  assert.doesNotMatch(source, /--location|--verbose|set -x/);
});

test("external smoke exits before prompting when no HTTPS endpoint is configured", () => {
  const script = join(
    root,
    "deploy/otel/scripts/observability-external-smoke.sh",
  );
  assert.throws(
    () =>
      execFileSync("bash", [script], {
        cwd: root,
        env: { ...process.env, OTEL_SMOKE_EXTERNAL_URL: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    (error) =>
      error.status === 2 &&
      `${error.stdout}${error.stderr}`.includes(
        "Set OTEL_SMOKE_EXTERNAL_URL",
      ) &&
      !`${error.stdout}${error.stderr}`.includes("CF-Access-Client-Id"),
  );
});

test("dashboard is importable, auto-refreshing and free of credentials", () => {
  const raw = readFileSync(
    join(root, "deploy/otel/openobserve/dashboards/llm-overview.json"),
    "utf8",
  );
  const dashboard = JSON.parse(raw);
  assert.equal(dashboard.version, 8);
  assert.ok(dashboard.dashboardId && dashboard.title);
  assert.equal(dashboard.defaultRefreshInterval, 30);
  const panels = dashboard.tabs.flatMap((tab) => tab.panels);
  assert.equal(new Set(panels.map((panel) => panel.id)).size, panels.length);
  for (const panel of panels) {
    assert.ok(panel.queries[0].query.startsWith("SELECT "), panel.title);
  }
  assert.doesNotMatch(raw, /o2oi_|Basic |password|owner@|@graft-ai/i);
});
