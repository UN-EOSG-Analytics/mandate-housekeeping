// Reviewer-only endpoints and the session secret: real source, stub dependencies.
// No database connection, network access or writes are involved.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import * as nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function load(file, dependencies = {}, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  new Function("exports", "require", ...Object.keys(globals), code)(
    exports,
    (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    ...Object.values(globals),
  );
  return exports;
}

const reviewer = { email: "reviewer@un.org", entity: "DA", isReviewer: true };
const member = { email: "member@un.org", entity: "DA", isReviewer: false };

class StubResponse {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.headers = init.headers ?? {};
  }
  static json(data, init = {}) {
    return new StubResponse(data, init);
  }
}

function exportRoute(file, service, exportName, user) {
  const calls = [];
  const route = load(file, {
    "next/server": { NextResponse: StubResponse },
    [service]: {
      [exportName]: async () => {
        calls.push(exportName);
        return Buffer.from("xlsx");
      },
    },
    "@/lib/utils": { getISOTimestamp: () => "2026-12-15T00-00-00" },
    "@/features/auth/auth": { getCurrentUser: async () => user },
    "@/lib/deployment/download": {
      downloadResponse: async (buffer, { contentType, fileName }) =>
        new StubResponse(buffer, {
          headers: {
            "Content-Type": contentType,
            "Content-Disposition": `attachment; filename="${fileName}"`,
          },
        }),
    },
  });
  return { route, calls };
}

const EXPORTS = [
  [
    "src/app/api/export/analysis/route.ts",
    "@/features/mandates/services/export/analysis-export",
    "exportAnalysisXlsx",
  ],
  [
    "src/app/api/export/heatmap/route.ts",
    "@/features/mandates/services/export/heatmap-export",
    "exportHeatmapXlsx",
  ],
];

test("analysis and heatmap exports refuse non-reviewers before any export work", async () => {
  for (const [file, service, exportName] of EXPORTS) {
    for (const user of [member, null]) {
      const { route, calls } = exportRoute(file, service, exportName, user);
      const response = await route.GET();
      assert.equal(response.status, 403, `${file} must refuse ${user?.email}`);
      assert.equal(calls.length, 0, `${file} must not build the export`);
    }
  }
});

test("analysis and heatmap exports serve reviewers", async () => {
  for (const [file, service, exportName] of EXPORTS) {
    const { route, calls } = exportRoute(file, service, exportName, reviewer);
    const response = await route.GET();
    assert.equal(response.status, 200, file);
    assert.deepEqual(calls, [exportName]);
    assert.match(response.headers["Content-Disposition"], /\.xlsx"$/);
  }
});

function pairMandates(user) {
  const queries = [];
  const action = load("src/features/mandates/actions/heatmap.ts", {
    "@/lib/db/db": {
      query: async (sql, params) => {
        queries.push(params);
        return [];
      },
    },
    "@/lib/db/budget-version": { excludePlanOutlineSql: () => "TRUE" },
    "@/features/mandates/services/documents/metadata": {
      fetchDocumentMetadata: async () => ({}),
    },
    "@/features/auth/auth": { getCurrentUser: async () => user },
  });
  return { fetchPairMandates: action.fetchPairMandates, queries };
}

test("heatmap pair lookups refuse non-reviewers before querying", async () => {
  for (const user of [member, null]) {
    const h = pairMandates(user);
    await assert.rejects(h.fetchPairMandates("DA", "DESA"), /Unauthorized/);
    assert.equal(h.queries.length, 0);
  }
  const h = pairMandates(reviewer);
  assert.deepEqual(await h.fetchPairMandates("DA", "DESA"), []);
  assert.equal(h.queries.length, 1);
});

// The session secret, loaded with a controlled environment. The secret's
// mark against the environment is tested in verify-deployment-environment.mjs;
// here every run is a declared local (staging) run with a marked secret.
const environmentModule = (env) =>
  load("src/lib/deployment/environment.ts", {}, { process: { env } });
const secretModule = (env) =>
  load(
    "src/features/auth/secret.ts",
    { "../../lib/deployment/environment": environmentModule(env) },
    { process: { env } },
  );

function withSecret(dependencies, env) {
  return Object.defineProperty(dependencies, "@/features/auth/secret", {
    enumerable: true,
    get: () => secretModule(env),
  });
}

function authModule(env) {
  const jar = new Map();
  const auth = load(
    "src/features/auth/auth.ts",
    withSecret(
      {
        "next/headers": {
          cookies: async () => ({
            set: (name, value) => jar.set(name, value),
            get: (name) =>
              jar.has(name) ? { value: jar.get(name) } : undefined,
            delete: (name) => jar.delete(name),
          }),
        },
        crypto: nodeCrypto,
        "../../lib/db/db": { query: async () => [] },
      },
      env,
    ),
    { process: { env } },
  );
  return { auth, jar };
}

function proxyModule(env) {
  return load(
    "src/proxy.ts",
    withSecret(
      {
        "next/server": {
          NextResponse: {
            next: () => ({ type: "next" }),
            redirect: (url) => ({ type: "redirect", url: String(url) }),
          },
        },
      },
      env,
    ),
    { process: { env } },
  );
}

const request = (pathname, token) => ({
  nextUrl: { pathname },
  url: `https://example.test${pathname}`,
  cookies: { get: () => (token ? { value: token } : undefined) },
});

function signWith(secret) {
  const payload = JSON.stringify({ userId: "u1", exp: Date.now() + 60_000 });
  const sig = createHmac("sha256", secret).update(payload).digest("hex");
  return Buffer.from(payload).toString("base64") + "." + sig;
}

const MISSING_SECRET = ["development", "production", "test"].flatMap(
  (NODE_ENV) => [
    { NODE_ENV, DEPLOYMENT_ENVIRONMENT: "staging" },
    { NODE_ENV, DEPLOYMENT_ENVIRONMENT: "staging", AUTH_SECRET: "" },
  ],
);

for (const [name, loadWith] of [
  ["auth", authModule],
  ["the proxy", proxyModule],
  ["the secret module", secretModule],
]) {
  test(`a missing or empty AUTH_SECRET stops ${name} at load`, () => {
    for (const env of MISSING_SECRET) {
      assert.throws(() => loadWith(env), /AUTH_SECRET/, env.NODE_ENV);
    }
    assert.doesNotThrow(() =>
      loadWith({
        DEPLOYMENT_ENVIRONMENT: "staging",
        AUTH_SECRET: "staging-configured",
      }),
    );
  });
}

test("the proxy admits sessions signed by auth and refuses forged or missing ones", async () => {
  const env = {
    NODE_ENV: "production",
    DEPLOYMENT_ENVIRONMENT: "staging",
    AUTH_SECRET: "staging-configured-secret",
  };
  const { auth, jar } = authModule(env);
  await auth.createSession("u1");
  const signed = jar.get("auth_session");
  assert.ok(signed);
  assert.deepEqual(auth.verifySession(signed), { userId: "u1" });

  const { proxy } = proxyModule(env);
  assert.deepEqual(await proxy(request("/analysis", signed)), { type: "next" });
  for (const token of [
    undefined,
    signWith("dev-secret-change-me"),
    signWith("another-secret"),
    signed.slice(0, -2) + "00",
  ]) {
    const response = await proxy(request("/analysis", token));
    assert.equal(response.type, "redirect");
    assert.equal(response.url, "https://example.test/about");
  }
  assert.deepEqual(await proxy(request("/login")), { type: "next" });
});
