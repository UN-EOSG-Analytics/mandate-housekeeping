// The deployment environment, the database guard, the session secret's mark
// and every mark of staging: real source transpiled, every dependency
// stubbed. No database, network or file outside the repository is touched,
// but for fixtures and renders written to the system's temporary folder.
// Where LibreOffice and pdftotext are installed, staged Word files are also
// rendered to PDF and read page by page; elsewhere that one test is skipped.
//
// Run from the repository root:
//   node --test scripts/verify-deployment-environment.mjs
//
// Two directions are tested as hard as each other: staging must never reach
// live, and production must never refuse its own traffic or change what it
// sends. Where production's behaviour is compared, it is compared with the
// same file at 0c622e5 (before this change), loaded from git.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { createFixtureDb, loadCapture } from "./word-export-bench/fixture-db.mjs";
import { createAppLoader, nextCacheStub } from "./word-export-bench/load-app-module.mjs";
import { docxOutline } from "./word-export-bench/docx-outline.mjs";
import { loadExport } from "./word-export-bench/run-bench.mjs";
import {
  SYNTHETIC_CYCLE,
  writeSyntheticFixture,
} from "./word-export-bench/synthetic-fixture.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireRepo = createRequire(path.join(REPO, "package.json"));
const BEFORE = "0c622e5";

const React = requireRepo("react");
const jsxRuntime = requireRepo("react/jsx-runtime");
const { renderToStaticMarkup } = requireRepo("react-dom/server");
const ExcelJS = requireRepo("exceljs");
const JSZip = requireRepo("jszip");
const PgQuery = requireRepo("pg/lib/query");

// ---------------------------------------------------------------------------
// Loading real source.

function gitShow(file) {
  return execFileSync("git", ["show", `${BEFORE}:${file}`], {
    cwd: REPO,
    encoding: "utf8",
  });
}

function load(file, deps = {}, globals = {}, { source } = {}) {
  const text = source ?? readFileSync(path.join(REPO, file), "utf8");
  const code = ts.transpileModule(text, {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;
  const loaded = { exports: {} };
  new Function("exports", "require", "module", ...Object.keys(globals), code)(
    loaded.exports,
    (name) => {
      if (Object.hasOwn(deps, name)) return deps[name];
      throw new Error(`Unexpected dependency "${name}" in ${file}`);
    },
    loaded,
    ...Object.values(globals),
  );
  return loaded.exports;
}

const PRODUCTION = Object.freeze({
  VERCEL_ENV: "production",
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://u:p@offline.invalid:6432/postgres",
  AUTH_SECRET: "a-live-secret-without-the-staging-mark",
  SMTP_FROM: "platform@example.test",
});
const PREVIEW = Object.freeze({
  VERCEL_ENV: "preview",
  NODE_ENV: "production",
  DATABASE_URL:
    "postgresql://u:p@offline.invalid:6432/mandates_housekeeping_staging",
  AUTH_SECRET: "staging-0123456789abcdef",
  SMTP_FROM: "platform@example.test",
});
const LOCAL = Object.freeze({
  DEPLOYMENT_ENVIRONMENT: "staging",
  NODE_ENV: "development",
  DATABASE_URL:
    "postgresql://u:p@offline.invalid:6432/mandates_housekeeping_staging",
  AUTH_SECRET: "staging-0123456789abcdef",
  SMTP_FROM: "platform@example.test",
});

const envModule = (env) =>
  load("src/lib/deployment/environment.ts", {}, { process: { env } });
const marks = load("src/lib/deployment/marks.ts");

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
const nextServer = { NextResponse: StubResponse, connection: async () => {} };

const downloadModule = (env, { source } = {}) =>
  load("src/lib/deployment/download.ts", {
    "next/server": nextServer,
    exceljs: ExcelJS,
    jszip: JSZip,
    "./environment": envModule(env),
    "./marks": marks,
  }, {}, { source });

// ---------------------------------------------------------------------------
// A stand-in for pg: records every call and answers the identity statement.

const IDENTITY = {
  production: {
    database_name: "postgres",
    role_name: "mandates_housekeeping_app",
    session_role_name: "mandates_housekeeping_app",
    read_only: "off",
    default_read_only: "off",
  },
  staging: {
    database_name: "mandates_housekeeping_staging",
    role_name: "mandates_housekeeping_staging_app",
    session_role_name: "mandates_housekeeping_staging_app",
    read_only: "off",
    default_read_only: "off",
  },
};

function fakePg(identity, answer = () => []) {
  const log = [];
  const client = {
    async query(arg, params) {
      const simple = typeof arg === "string";
      const text = simple ? arg : arg.text;
      const entry = {
        text,
        values: simple ? params : arg.values,
        queryMode: simple ? undefined : arg.queryMode,
        simple,
      };
      log.push(entry);
      if (/^(BEGIN|BEGIN READ ONLY|COMMIT|ROLLBACK)$/.test(text)) {
        return { rows: [] };
      }
      if (/set_config\('app\.budget_version'/.test(text)) {
        // Today's statement returns set_config only; the guard's adds the
        // server's identity.
        return /current_database\(\)/.test(text)
          ? { rows: [{ budget_version: entry.values[0], ...identity }] }
          : { rows: [{ set_config: entry.values[0] }] };
      }
      return { rows: answer(text, entry.values) };
    },
    release() {},
  };
  class Pool {
    constructor(config) {
      this.config = config;
    }
    async connect() {
      return client;
    }
  }
  return { pg: { Pool }, log };
}

function dbModule(env, pg, { source, sentry } = {}) {
  return load(
    "src/lib/db/db.ts",
    {
      "node:async_hooks": requireRepo("node:async_hooks"),
      "@sentry/nextjs": sentry ?? { captureException() {} },
      pg,
      "./review-cycle": {
        getBudgetVersion: async () => "ppb2027",
        isReviewEnabled: (v) => v === "ppb2027",
      },
      "./budget-version": { KNOWN_BUDGET_VERSIONS: ["ppb2026", "ppb2027"] },
      "../deployment/environment": envModule(env),
    },
    { process: { env }, global: {} },
    { source },
  );
}

const isIdentity = (e) => /current_database\(\)/.test(e.text);

// ---------------------------------------------------------------------------
// 1. The resolver.

test("the resolver gives each declared state its environment and source", () => {
  const { resolveDeployment } = envModule({});
  const cases = [
    [{ VERCEL_ENV: "production", NODE_ENV: "production" }, "production", "vercel-production"],
    [{ VERCEL_ENV: "preview", NODE_ENV: "production" }, "staging", "vercel-preview"],
    [{ VERCEL_ENV: "preview", DEPLOYMENT_ENVIRONMENT: "staging" }, "staging", "vercel-preview"],
    [{ VERCEL_ENV: "development", NODE_ENV: "development" }, "staging", "vercel-development"],
    [{ DEPLOYMENT_ENVIRONMENT: "staging", NODE_ENV: "development" }, "staging", "declared-local"],
    [{ DEPLOYMENT_ENVIRONMENT: "staging", NODE_ENV: "production" }, "staging", "declared-local"],
    [{ VERCEL_ENV: "", DEPLOYMENT_ENVIRONMENT: "staging" }, "staging", "declared-local"],
  ];
  for (const [inputs, environment, source] of cases) {
    assert.deepEqual(resolveDeployment(inputs), { environment, source }, JSON.stringify(inputs));
  }
});

test("the resolver refuses every undeclared or contradictory state, naming it", () => {
  const { resolveDeployment } = envModule({});
  const refused = [
    [{}, /No deployment environment/],
    [{ NODE_ENV: "production" }, /No deployment environment/],
    [{ NODE_ENV: "development" }, /No deployment environment/],
    [{ VERCEL_ENV: "production", NODE_ENV: "development" }, /outside a production build/],
    [{ VERCEL_ENV: "production" }, /outside a production build/],
    [{ VERCEL_ENV: "production", NODE_ENV: "production", DEPLOYMENT_ENVIRONMENT: "staging" }, /set on a production deployment/],
    [{ DEPLOYMENT_ENVIRONMENT: "production" }, /only value is "staging"/],
    [{ DEPLOYMENT_ENVIRONMENT: "Staging" }, /only value is "staging"/],
    [{ VERCEL_ENV: "preview", DEPLOYMENT_ENVIRONMENT: "production" }, /only value is "staging"/],
    [{ VERCEL_ENV: "staging" }, /"staging" is not a known environment/],
    [{ VERCEL_ENV: "Production", NODE_ENV: "production" }, /"Production" is not a known/],
    [{ VERCEL_ENV: " preview" }, /" preview" is not a known/],
    [{ VERCEL_ENV: "dev" }, /"dev" is not a known/],
  ];
  for (const [inputs, message] of refused) {
    assert.throws(() => resolveDeployment(inputs), message, JSON.stringify(inputs));
  }
});

test("the environment is read from process.env once, by name", () => {
  const env = { ...PREVIEW };
  const m = envModule(env);
  assert.equal(m.deploymentEnvironment(), "staging");
  env.VERCEL_ENV = "production";
  assert.equal(m.deploymentEnvironment(), "staging", "memoised for the process");
  assert.throws(() => envModule({}).deploymentEnvironment(), /No deployment environment/);
});

// ---------------------------------------------------------------------------
// 2. The guard's rule.

test("the guard admits exactly the allowed pairs", () => {
  const { assertDatabaseIdentity } = envModule({});
  const prod = { environment: "production", source: "vercel-production" };
  const preview = { environment: "staging", source: "vercel-preview" };
  const local = { environment: "staging", source: "declared-local" };
  const ro = { read_only: "on", default_read_only: "on" };
  const ok = [
    [prod, IDENTITY.production, false],
    [prod, { ...IDENTITY.production, ...ro }, false],
    [prod, IDENTITY.production, true],
    [preview, IDENTITY.staging, false],
    [local, IDENTITY.staging, false],
    [{ environment: "staging", source: "vercel-development" }, IDENTITY.staging, false],
    [local, { ...IDENTITY.production, ...ro }, true],
  ];
  for (const [deployment, identity, readOnlyContext] of ok) {
    assert.doesNotThrow(
      () => assertDatabaseIdentity(deployment, identity, { readOnlyContext }),
      JSON.stringify({ deployment, identity, readOnlyContext }),
    );
  }
});

test("the guard refuses every wrong pairing", () => {
  const { assertDatabaseIdentity, DatabaseGuardError } = envModule({});
  const prod = { environment: "production", source: "vercel-production" };
  const preview = { environment: "staging", source: "vercel-preview" };
  const local = { environment: "staging", source: "declared-local" };
  const as = (database_name, role, extra = {}) => ({
    database_name,
    role_name: role,
    session_role_name: role,
    read_only: "off",
    default_read_only: "off",
    ...extra,
  });
  const ro = { read_only: "on", default_read_only: "on" };
  const refused = [
    ["production on staging's database", prod, IDENTITY.staging, false],
    ["production on postgres as the administrator", prod, as("postgres", "un80devpgadmin80"), false],
    ["production on postgres as matthew", prod, as("postgres", "matthew"), false],
    ["production on postgres as the staging role", prod, as("postgres", "mandates_housekeeping_staging_app"), false],
    ["production on another database", prod, as("webtv", "mandates_housekeeping_app"), false],
    ["Preview on live, read-write", preview, IDENTITY.production, false],
    ["Preview on live, read-only, in the context", preview, { ...IDENTITY.production, ...ro }, true],
    ["staging as the live role on its own database", preview, as("mandates_housekeeping_staging", "mandates_housekeeping_app"), false],
    ["local on live, read-write, in the context", local, IDENTITY.production, true],
    ["local on live, read-only, outside the context", local, { ...IDENTITY.production, ...ro }, false],
    ["local on live, read-only in the transaction only", local, { ...IDENTITY.production, read_only: "on" }, true],
    ["local on live, read-only, as the administrator", local, as("postgres", "un80devpgadmin80", ro), true],
    ["local on live, read-only, as analysis_readonly", local, as("postgres", "analysis_readonly", ro), true],
    ["a SET ROLE left on the connection", prod, { ...IDENTITY.production, session_role_name: "un80devpgadmin80" }, false],
    ["a SET ROLE to the app role from another login", prod, { ...IDENTITY.production, session_role_name: "matthew" }, false],
  ];
  for (const [name, deployment, identity, readOnlyContext] of refused) {
    assert.throws(
      () => assertDatabaseIdentity(deployment, identity, { readOnlyContext }),
      (e) => e instanceof DatabaseGuardError && /Nothing was run/.test(e.message),
      name,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. db.ts against a stubbed pg.

async function runRefused(db, log) {
  let called = false;
  await assert.rejects(
    db.transaction(async (tx) => {
      called = true;
      await tx("INSERT INTO mandates_housekeeping.mandate_comments (id) VALUES ($1)", ["x"]);
    }),
    /Database guard/,
  );
  assert.equal(called, false, "the caller's code must not run");
  assert.deepEqual(
    log.map((e) => (isIdentity(e) ? "IDENTITY" : e.text)),
    ["BEGIN", "IDENTITY", "ROLLBACK"],
  );
}

test("db.ts refuses each wrong pairing before the caller's code runs", async () => {
  const cases = [
    [PREVIEW, IDENTITY.production],
    [LOCAL, IDENTITY.production],
    [PRODUCTION, IDENTITY.staging],
    [PRODUCTION, { ...IDENTITY.production, role_name: "un80devpgadmin80", session_role_name: "un80devpgadmin80" }],
  ];
  for (const [env, identity] of cases) {
    const { pg, log } = fakePg(identity);
    const reported = [];
    const db = dbModule(env, pg, { sentry: { captureException: (e) => reported.push(e) } });
    await runRefused(db, log);
    assert.equal(reported.length, 1, "every refusal is reported");
    assert.match(reported[0].message, new RegExp(identity.database_name));
  }
});

test("db.ts lets an audit script read live only read-only, as the app role", async () => {
  const ro = { ...IDENTITY.production, read_only: "on", default_read_only: "on" };
  const { pg, log } = fakePg(ro, () => [{ n: 1 }]);
  const db = dbModule(LOCAL, pg);
  const rows = await db.withReadOnlyDatabase(() => db.query("SELECT 1 AS n"));
  assert.deepEqual(rows, [{ n: 1 }]);
  assert.equal(log[0].text, "BEGIN READ ONLY");
  const outside = fakePg(ro);
  await runRefused(dbModule(LOCAL, outside.pg), outside.log);
});

test("db.ts stops at load when the environment is undeclared", () => {
  const { pg } = fakePg(IDENTITY.staging);
  const { DEPLOYMENT_ENVIRONMENT, ...undeclared } = LOCAL;
  assert.ok(DEPLOYMENT_ENVIRONMENT);
  assert.throws(() => dbModule(undeclared, pg), /No deployment environment/);
});

test("db.ts sends each caller statement alone, by the extended protocol", async () => {
  const { pg, log } = fakePg(IDENTITY.staging, () => []);
  const db = dbModule(PREVIEW, pg);
  await db.transaction(async (tx) => {
    await tx("SELECT clock_timestamp()");
    await tx("SELECT 1 WHERE $1::text IS NOT NULL", ["x"]);
  });
  const caller = log.filter((e) => !e.simple);
  assert.equal(caller.length, 2);
  for (const e of caller) {
    assert.equal(e.queryMode, "extended");
    assert.ok(Array.isArray(e.values));
    // pg sends Parse/Bind/Execute for this config, and Postgres refuses a
    // Parse holding more than one statement.
    assert.equal(new PgQuery({ text: e.text, values: e.values, queryMode: "extended" }).requiresPreparation(), true);
  }
  assert.deepEqual(caller[0].values, []);
  // A config without queryMode and without values goes by the simple
  // protocol, which runs several statements: that is what changed.
  assert.equal(new PgQuery({ text: "SELECT 1; SELECT 2" }).requiresPreparation(), false);
});

test("transaction and session control is refused inside a checked transaction", async () => {
  const statements = [
    "COMMIT",
    "commit",
    "  END",
    "ROLLBACK",
    "BEGIN",
    "START TRANSACTION READ WRITE",
    "SAVEPOINT a",
    "RELEASE SAVEPOINT a",
    "PREPARE TRANSACTION 'x'",
    "SET ROLE un80devpgadmin80",
    "SET LOCAL ROLE mandates_housekeeping_app",
    "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
    "SET SESSION AUTHORIZATION un80devpgadmin80",
    "set transaction read write",
    "RESET ROLE",
    "DISCARD ALL",
    "-- a comment first\nCOMMIT",
    "/* a comment */ SET ROLE x",
  ];
  for (const env of [PRODUCTION, LOCAL]) {
    for (const statement of statements) {
      const identity = env === LOCAL ? { ...IDENTITY.production, read_only: "on", default_read_only: "on" } : IDENTITY.production;
      const { pg, log } = fakePg(identity);
      const reported = [];
      const db = dbModule(env, pg, { sentry: { captureException: (e) => reported.push(e) } });
      const run = () => db.transaction(async (tx) => tx(statement));
      await assert.rejects(env === LOCAL ? db.withReadOnlyDatabase(run) : run(), /is transaction or session control/, statement);
      assert.equal(log.filter((e) => !e.simple).length, 0, `${statement} was not sent`);
      assert.equal(log.at(-1).text, "ROLLBACK");
      assert.equal(reported.length, 1);
    }
  }
  // Ordinary statements that merely contain these words pass.
  const { pg, log } = fakePg(IDENTITY.production, () => []);
  const db = dbModule(PRODUCTION, pg);
  await db.transaction(async (tx) => {
    await tx("SELECT set_config('app.user_email', $1, true)", ["a@un.org"]);
    await tx("UPDATE mandates_housekeeping.users SET entity = $1 WHERE id = $2", ["DA", "u"]);
    await tx("SELECT 1 AS settled, 'COMMIT' AS word");
    await tx("WITH started AS (SELECT 1) SELECT * FROM started");
    await tx("SELECT * FROM mandates_housekeeping.review_sessions WHERE ended_at IS NULL");
  });
  assert.equal(log.filter((e) => !e.simple).length, 5);
});

test("the harness sees absence: today's db.ts fails the refusal test", async () => {
  const { pg, log } = fakePg(IDENTITY.production);
  const before = dbModule(PREVIEW, pg, { source: gitShow("src/lib/db/db.ts") });
  await assert.rejects(runRefused(before, log), assert.AssertionError);
});

// ---------------------------------------------------------------------------
// 4. Production's own traffic passes: reads, writes, sign-in, exports.

test("production reads and writes pass the guard, once per transaction", async () => {
  const { pg, log } = fakePg(IDENTITY.production, (text) =>
    /RETURNING id/.test(text) ? [{ id: "d-1" }] : [{ count: "3" }],
  );
  const db = dbModule(PRODUCTION, pg);
  assert.deepEqual(await db.query("SELECT COUNT(*) AS count FROM mandates_housekeeping.users"), [{ count: "3" }]);
  const inserted = await db.transaction(async (tx) => {
    const rows = await tx(
      "INSERT INTO mandates_housekeeping.mandate_decisions (document_symbol) VALUES ($1) RETURNING id",
      ["A/RES/1/1"],
    );
    await tx("UPDATE mandates_housekeeping.mandate_decisions SET decision = $1 WHERE id = $2", ["keep", rows[0].id]);
    return rows[0].id;
  });
  assert.equal(inserted, "d-1");
  assert.equal(log.filter(isIdentity).length, 2);
  assert.equal(log.filter((e) => e.text === "COMMIT").length, 2);
  assert.equal(log.filter((e) => e.text === "ROLLBACK").length, 0);
});

test("production keeps today's pool settings", () => {
  const { pg } = fakePg(IDENTITY.production);
  const now = dbModule(PRODUCTION, pg);
  const before = dbModule(PRODUCTION, fakePg(IDENTITY.production).pg, { source: gitShow("src/lib/db/db.ts") });
  assert.deepEqual(now.pool.config, before.pool.config);
  assert.equal(now.default, undefined, "no default export of the pool");
});

function secretModule(env) {
  return load(
    "src/features/auth/secret.ts",
    { "../../lib/deployment/environment": envModule(env) },
    { process: { env } },
  );
}

function signInStack(env, identity) {
  const users = new Map();
  const { pg, log } = fakePg(identity, (text, values) => {
    if (/FROM mandates_housekeeping\.allowed_domains/.test(text)) return [{ count: "1" }];
    if (/COUNT\(\*\) as count FROM mandates_housekeeping\.magic_tokens/.test(text)) return [{ count: "0" }];
    if (/INSERT INTO mandates_housekeeping\.magic_tokens/.test(text)) return [];
    if (/UPDATE mandates_housekeeping\.magic_tokens/.test(text)) return [{ email: "someone@un.org" }];
    if (/INSERT INTO mandates_housekeeping\.users/.test(text)) {
      users.set("u-1", values[0]);
      return [{ id: "u-1" }];
    }
    if (/FROM mandates_housekeeping\.users u/.test(text)) {
      return [{ id: values[0], email: users.get(values[0]), entity: "DA", is_allowed_reviewer: false }];
    }
    throw new Error(`unexpected statement: ${text}`);
  });
  const db = dbModule(env, pg);
  const jar = new Map();
  const secret = secretModule(env);
  const auth = load(
    "src/features/auth/auth.ts",
    {
      "next/headers": {
        cookies: async () => ({
          set: (name, value) => jar.set(name, value),
          get: (name) => (jar.has(name) ? { value: jar.get(name) } : undefined),
          delete: (name) => jar.delete(name),
        }),
      },
      crypto: requireRepo("node:crypto"),
      "../../lib/db/db": db,
      "@/features/auth/secret": secret,
    },
    { process: { env } },
  );
  const mailed = [];
  const actions = load("src/features/auth/actions.ts", {
    "next/navigation": { redirect() {} },
    "next/cache": { revalidatePath() {} },
    "../auth/auth": auth,
    "../auth/mail": { sendMagicLink: async (email, token) => mailed.push({ email, token }) },
    "../../lib/db/db": db,
  });
  const proxy = load("src/proxy.ts", {
    "next/server": {
      NextResponse: {
        next: () => ({ type: "next" }),
        redirect: (url) => ({ type: "redirect", url: String(url) }),
      },
    },
    "@/features/auth/secret": secret,
  }, { process: { env } });
  return { actions, auth, proxy, jar, log, mailed };
}

test("production's sign-in flow passes end to end", async () => {
  const s = signInStack(PRODUCTION, IDENTITY.production);
  assert.deepEqual(await s.actions.requestMagicLinkAction("someone@un.org"), { success: true });
  assert.equal(s.mailed.length, 1);
  assert.deepEqual(await s.actions.verifyMagicTokenAction(s.mailed[0].token), { success: true });
  const cookie = s.jar.get("auth_session");
  assert.ok(cookie);
  const request = {
    nextUrl: { pathname: "/entity/DA/" },
    url: "https://example.test/entity/DA/",
    cookies: { get: () => ({ value: cookie }) },
  };
  assert.deepEqual(await s.proxy.proxy(request), { type: "next" });
  assert.equal((await s.auth.getCurrentUser()).email, "someone@un.org");
  const transactions = s.log.filter(isIdentity).length;
  assert.equal(transactions, 6, "allowed domain, recent token, token, verify, upsert, current user");
  assert.equal(s.log.filter((e) => e.text === "COMMIT").length, transactions);
  assert.ok(s.log.filter((e) => !e.simple).every((e) => e.queryMode === "extended"));
});

test("a sign-in on staging against live's database is refused, and reported", async () => {
  const s = signInStack(PREVIEW, IDENTITY.production);
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    assert.deepEqual(await s.actions.requestMagicLinkAction("someone@un.org"), {
      success: false,
      error: "Failed to send email. Please try again.",
    });
  } finally {
    console.error = original;
  }
  assert.equal(s.mailed.length, 0, "no email is sent");
  assert.ok(errors.some((e) => /Database guard/.test(e)), "the refusal is logged where it happens");
});

// ---------------------------------------------------------------------------
// 5. The session secret's mark.

test("the secret's mark must agree with the environment", () => {
  assert.equal(secretModule(PRODUCTION).AUTH_SECRET, PRODUCTION.AUTH_SECRET);
  assert.equal(secretModule(PREVIEW).AUTH_SECRET, PREVIEW.AUTH_SECRET);
  assert.equal(secretModule(LOCAL).AUTH_SECRET, LOCAL.AUTH_SECRET);
  assert.throws(() => secretModule({ ...PREVIEW, AUTH_SECRET: PRODUCTION.AUTH_SECRET }), /must begin "staging-"/);
  assert.throws(() => secretModule({ ...LOCAL, AUTH_SECRET: "dev-secret" }), /must begin "staging-"/);
  assert.throws(() => secretModule({ ...PRODUCTION, AUTH_SECRET: "staging-abc" }), /that is a staging secret/);
  assert.throws(() => secretModule({ ...PRODUCTION, AUTH_SECRET: "" }), /AUTH_SECRET must be set/);
  const { DEPLOYMENT_ENVIRONMENT, ...undeclared } = LOCAL;
  assert.ok(DEPLOYMENT_ENVIRONMENT);
  assert.throws(() => secretModule(undeclared), /No deployment environment/);
});

// ---------------------------------------------------------------------------
// 6. Titles and the sign-in email.

function layoutModule(env, source) {
  return load(
    "src/app/layout.tsx",
    {
      react: React,
      "react/jsx-runtime": jsxRuntime,
      "@/components/core/Footer": { default: () => null },
      "@/components/core/Header": { SITE_TITLE: "Mandate Housekeeping Platform", SITE_SUBTITLE: "Mandate submissions" },
      "@/components/AuthenticatedFeedbackButton": { AuthenticatedFeedbackButton: () => null },
      "@/components/AnimatedLogo": { AnimatedLogo: () => null },
      "@/components/core/ProductionAnalytics": { ProductionAnalytics: () => null },
      "@/components/core/StagingRail": { StagingRail: () => null },
      "@/lib/deployment/environment": envModule(env),
      "@/lib/deployment/marks": marks,
      "@next/third-parties/google": { GoogleAnalytics: () => null },
      "next/font/google": { Roboto: () => ({ className: "roboto" }) },
      "next/script": { default: () => null },
      "next/server": nextServer,
      "./globals.css": {},
    },
    { process: { env } },
    { source },
  );
}

test("production's titles are today's; staging's carry the mark", async () => {
  const before = layoutModule(PRODUCTION, gitShow("src/app/layout.tsx")).metadata;
  const production = layoutModule(PRODUCTION).metadata;
  assert.equal(layoutModule(PRODUCTION).generateMetadata, undefined, "static, so the head is not streamed");
  assert.deepEqual(production.title, { template: "%s", default: before.title });
  assert.deepEqual(production.openGraph, before.openGraph);
  assert.equal(production.description, before.description);
  const staging = layoutModule(PREVIEW).metadata;
  assert.deepEqual(staging.title, {
    template: "[Staging] %s",
    default: "[Staging] Mandate Housekeeping Platform",
  });
  assert.equal(staging.openGraph.title, "[Staging] Mandate Housekeeping Platform");
});

function mailModule(env, source) {
  const sent = [];
  const deps = {
    "@/components/core/Header": { SITE_TITLE: "Mandate Housekeeping Platform" },
    "@/lib/get-base-url": { getBaseUrl: async () => "https://example.test" },
    "@/lib/deployment/environment": envModule(env),
    "@/lib/deployment/marks": marks,
    nodemailer: { createTransport: () => ({ sendMail: async (m) => sent.push(m) }) },
  };
  return { mail: load("src/features/auth/mail.ts", deps, { process: { env } }, { source }), sent };
}

test("production's sign-in email is today's, character for character", async () => {
  const now = mailModule(PRODUCTION);
  const before = mailModule(PRODUCTION, gitShow("src/features/auth/mail.ts"));
  await now.mail.sendMagicLink("someone@un.org", "t0k3n");
  await before.mail.sendMagicLink("someone@un.org", "t0k3n");
  assert.deepEqual(now.sent, before.sent);
});

test("staging's sign-in email is marked in sender, subject and both bodies", async () => {
  const { mail, sent } = mailModule(PREVIEW);
  await mail.sendMagicLink("someone@un.org", "t0k3n");
  const [m] = sent;
  assert.equal(m.from, '"[Staging] Mandate Housekeeping Platform" <platform@example.test>');
  assert.equal(m.subject, "[Staging] Sign in to Mandate Housekeeping Platform");
  assert.ok(m.text.startsWith("[Staging] Mandate Housekeeping Platform\n"));
  assert.match(m.html, />\[Staging\] Mandate Housekeeping Platform</);
});

// ---------------------------------------------------------------------------
// 7. The rail, analytics and the Sentry tag.

function globalErrorModule(env, source) {
  return load("src/app/global-error.tsx", {
    "react/jsx-runtime": jsxRuntime,
    react: React,
    "@sentry/nextjs": { captureException() {} },
    "next/error": { __esModule: true, default: () => React.createElement("p", null, "error") },
    "@/lib/deployment/marks": marks,
  }, { process: { env } }, { source });
}

test("the root error page is today's in production and marked on staging", () => {
  const render = (m) => renderToStaticMarkup(React.createElement(m.default, { error: new Error("x") }));
  const production = { ...PRODUCTION, NEXT_PUBLIC_DEPLOYMENT_ENVIRONMENT: "production" };
  const staging = { ...PREVIEW, NEXT_PUBLIC_DEPLOYMENT_ENVIRONMENT: "staging" };
  assert.equal(render(globalErrorModule(production)), render(globalErrorModule(production, gitShow("src/app/global-error.tsx"))));
  assert.match(render(globalErrorModule(staging)), /aria-label="Staging notice"[^>]*>Staging: not the live platform</);
});

function railModule(env) {
  return load("src/components/core/StagingRail.tsx", {
    "react/jsx-runtime": jsxRuntime,
    "next/server": nextServer,
    "@/lib/deployment/environment": envModule(env),
    "@/lib/deployment/marks": marks,
    "./StagingRailInfo": { StagingRailInfo: () => React.createElement("button", { "aria-label": "About this staging site" }) },
  });
}

test("production shows no rail; staging shows it on every page", async () => {
  assert.equal(await railModule(PRODUCTION).StagingRail(), null);
  for (const env of [PREVIEW, LOCAL, { VERCEL_ENV: "development" }]) {
    const html = renderToStaticMarkup(await railModule(env).StagingRail());
    assert.match(html, /role="region"/);
    assert.match(html, /aria-label="Staging notice"/);
    assert.match(html, /Staging: not the live platform/);
    assert.match(html, /bg-amber-400/);
    assert.match(html, /--staging-rail-height:2rem/);
  }
  // The negative controls: each check above fails on the wrong output.
  assert.throws(() => assert.equal(renderToStaticMarkup(React.createElement("div")), ""));
});

test("the rail's button is labelled and opens a popover naming the contact", () => {
  const utils = load("src/lib/utils.ts", { clsx: requireRepo("clsx"), "tailwind-merge": requireRepo("tailwind-merge") });
  const popover = load("src/components/ui/popover.tsx", {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@radix-ui/react-popover": requireRepo("@radix-ui/react-popover"),
    "@/lib/utils": utils,
  });
  const info = load("src/components/core/StagingRailInfo.tsx", {
    "react/jsx-runtime": jsxRuntime,
    "lucide-react": requireRepo("lucide-react"),
    "@/components/ui/popover": popover,
    "@/lib/deployment/marks": marks,
  });
  const html = renderToStaticMarkup(React.createElement(info.StagingRailInfo));
  assert.match(html, /aria-label="About this staging site"/);
  assert.match(html, /aria-haspopup="dialog"/);
  assert.match(marks.STAGING_POPOVER_TEXT, /Questions: UN80 data team\.$/);
});

test("analytics render in production only", async () => {
  const analytics = (env) =>
    load("src/components/core/ProductionAnalytics.tsx", {
      "react/jsx-runtime": jsxRuntime,
      "@next/third-parties/google": { GoogleAnalytics: () => null },
      "next/server": nextServer,
      "next/script": { default: () => null },
      "@/lib/deployment/environment": envModule(env),
    }, { process: { env } });
  const ids = { NEXT_PUBLIC_GA_ID: "G-1", NEXT_PUBLIC_UMAMI_WEBSITE_ID: "u-1" };
  const production = await analytics({ ...PRODUCTION, ...ids }).ProductionAnalytics();
  assert.ok(production, "production renders its analytics");
  assert.equal(production.props.children.filter(Boolean).length, 2);
  for (const env of [PREVIEW, LOCAL]) {
    assert.equal(await analytics({ ...env, ...ids }).ProductionAnalytics(), null);
  }
});

test("Sentry is tagged from the same environment, server, edge and browser", () => {
  for (const file of ["sentry.server.config.ts", "sentry.edge.config.ts"]) {
    for (const [env, tag] of [[PRODUCTION, "production"], [PREVIEW, "staging"]]) {
      const inits = [];
      load(file, {
        "@sentry/nextjs": { init: (o) => inits.push(o) },
        "./src/lib/deployment/environment": envModule(env),
      }, { process: { env: { ...env, SENTRY_DSN: "https://dsn.example.test/1" } } });
      assert.equal(inits[0].environment, tag, file);
    }
  }
  const config = (env) =>
    load("next.config.ts", {
      "@sentry/nextjs/config": { withSentryConfig: (c) => c },
      "./src/lib/deployment/environment": envModule(env),
    }, { process: { env } }).default;
  assert.equal(config(PRODUCTION).env.NEXT_PUBLIC_DEPLOYMENT_ENVIRONMENT, "production");
  assert.equal(config(PREVIEW).env.NEXT_PUBLIC_DEPLOYMENT_ENVIRONMENT, "staging");
  assert.throws(() => config({ NODE_ENV: "production" }), /No deployment environment/);
  const before = load("next.config.ts", { "@sentry/nextjs/config": { withSentryConfig: (c) => c } }, { process: { env: {} } }, { source: gitShow("next.config.ts") }).default;
  const { env: added, ...rest } = config(PRODUCTION);
  assert.ok(added);
  assert.deepEqual(rest, before, "nothing else in the config changed");
});

// ---------------------------------------------------------------------------
// 8. Downloads.

const fixture = writeSyntheticFixture(mkdtempSync(path.join(tmpdir(), "deployment-env-fixture-")));
const exportApp = loadExport({ capture: loadCapture(fixture, SYNTHETIC_CYCLE), revision: null });
const realDocx = () => exportApp.docx.exportEntityToDocx("SYN_ECLAC", "reviewed");
const realAllDocx = () => exportApp.docx.exportAllToDocx("reviewed");

async function sampleXlsx({ cover = true } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "UN Mandates Housekeeping";
  if (cover) {
    const c = wb.addWorksheet("Cover");
    c.getCell("A1").value = "Mandates for DA";
    c.getCell("A1").font = { bold: true, size: 16 };
    c.getCell("A4").value = "Source:";
    c.getCell("B4").value = { text: "https://example.test/entity/DA/", hyperlink: "https://example.test/entity/DA/" };
  }
  const data = wb.addWorksheet("Mandates");
  data.addRow(["Symbol", "Title", "Decision"]);
  data.addRow(["A/RES/1/1", "Résolution & titre", "keep"]);
  data.addRow(["E/2020/1", null, 3]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function routeModule(file, env, buffers, { source } = {}) {
  return load(file, {
    "@/features/mandates/services/export/applied-state": { getExportFallbackCount: async () => 0 },
    "@/lib/db/budget-version": { SUBMISSION_CYCLES: { ppb2026: { year: 2027 }, ppb2027: { year: 2028 } } },
    "@/lib/db/review-cycle": { getBudgetVersion: async () => "ppb2027" },
    "next/server": nextServer,
    "@/features/mandates/services/export/export-docx": {
      exportEntityToDocx: async () => buffers.docx,
      exportAllToDocx: async () => buffers.docx,
    },
    "@/features/mandates/services/export/export-excel": {
      exportToXlsx: async () => buffers.xlsx,
      exportToCsv: async () => buffers.csv,
    },
    "@/features/mandates/services/export/analysis-export": { exportAnalysisXlsx: async () => buffers.xlsx },
    "@/features/mandates/services/export/heatmap-export": { exportHeatmapXlsx: async () => buffers.xlsx },
    "@/features/auth/auth": { getCurrentUser: async () => ({ email: "r@un.org", isReviewer: true }) },
    "@/lib/utils": { getISOTimestamp: () => "2026-12-16T00-00-00" },
    "@/lib/deployment/download": downloadModule(env),
  }, { process: { env } }, { source });
}

const ROUTES = [
  ["src/app/api/export/[entity]/[format]/route.ts", ["docx", "xlsx", "csv"]],
  ["src/app/api/export/all/[format]/route.ts", ["docx", "xlsx", "csv"]],
  ["src/app/api/export/analysis/route.ts", ["xlsx"]],
  ["src/app/api/export/heatmap/route.ts", ["xlsx"]],
];

async function callRoute(route, file, format, mode) {
  const request = { url: `https://example.test/api/export/x/${format}?mode=${mode}` };
  const params = { params: Promise.resolve({ entity: "SYN_ECLAC", format }) };
  return /analysis|heatmap/.test(file) ? route.GET() : route.GET(request, params);
}

test("production's downloads are today's: same status, headers and bytes", async () => {
  // Not-a-zip bytes as the Word and Excel files: production must send them
  // untouched, since any transform would fail on them.
  const garbage = { docx: Buffer.from("not a zip at all"), xlsx: Buffer.from("not a workbook"), csv: Buffer.from("a,b\n1,2\n") };
  const real = { docx: await realDocx(), xlsx: await sampleXlsx(), csv: Buffer.from("symbol\nA/RES/1/1\n") };
  for (const buffers of [garbage, real]) {
    for (const [file, formats] of ROUTES) {
      const now = routeModule(file, PRODUCTION, buffers);
      const before = routeModule(file, PRODUCTION, buffers, { source: gitShow(file) });
      for (const format of formats) {
        for (const mode of ["reviewed", "entity"]) {
          const a = await callRoute(now, file, format, mode);
          const b = await callRoute(before, file, format, mode);
          assert.equal(a.status, b.status, `${file} ${format}`);
          assert.deepEqual(a.headers, b.headers, `${file} ${format}`);
          assert.equal(Buffer.compare(Buffer.from(a.body), Buffer.from(b.body)), 0, `${file} ${format} bytes`);
          assert.equal(Buffer.compare(Buffer.from(a.body), buffers[format]), 0, `${file} ${format} is the export's own buffer`);
        }
      }
    }
  }
});

async function partsOf(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const parts = {};
  for (const name of Object.keys(zip.files)) {
    if (!zip.files[name].dir) parts[name] = await zip.file(name).async("string");
  }
  return parts;
}

// The line inside staged files, as ruled by Matt on 17 Dec 2026.
const STAGED_LINE = /TEST COPY from the staging platform\. Not live data; do not circulate\. Exported \d{4}-\d\d-\d\d \d\d:\d\d UTC\./;
const STAGED_AT = new Date("2026-12-17T09:05:00Z");

test("the line inside staged files is the ruled wording, from marks.ts alone", () => {
  assert.equal(
    marks.stagingDocumentLine(STAGED_AT),
    "TEST COPY from the staging platform. Not live data; do not circulate. Exported 2026-12-17 09:05 UTC.",
  );
  assert.equal(marks.STAGING_DOCUMENT_TITLE, "TEST COPY");
  // The rail and popover keep their wording.
  assert.equal(marks.STAGING_RAIL_TEXT, "Staging: not the live platform");
  assert.match(marks.STAGING_POPOVER_TEXT, /^This is a staging copy of the Mandate Housekeeping Platform/);
  // No other source file spells the line or the old one.
  assert.deepEqual(files(grep("TEST COPY|STAGING COPY|not from the live Mandate", ["src"])), ["src/lib/deployment/marks.ts"]);
});

// Every kind of header, each its own part: Word shows "default" on odd pages
// only when settings.xml has evenAndOddHeaders (the template has), "even" on
// even pages, and "first" on a title page.
const STAGING_HEADERS = [
  ["default", "rIdStagingHeader", "header-staging.xml"],
  ["even", "rIdStagingHeaderEven", "header-staging-even.xml"],
  ["first", "rIdStagingHeaderFirst", "header-staging-first.xml"],
];
const stagingReference = (type, id) => `<w:headerReference w:type="${type}" r:id="${id}"/>`;
const sectionsIn = (xml) => xml.match(/<w:sectPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:sectPr>)/g) ?? [];

/** Every section carries each kind of staging header exactly once. */
function assertEverySectionMarked(xml, label) {
  const sections = sectionsIn(xml);
  assert.ok(sections.length > 0, `${label}: has sections`);
  sections.forEach((section, i) => {
    for (const [type, id] of STAGING_HEADERS) {
      assert.equal(section.split(stagingReference(type, id)).length - 1, 1, `${label}: section ${i + 1} has the ${type} header`);
    }
  });
  return sections.length;
}

/**
 * A DESA-sized document from the real export: the synthetic all-entities
 * body repeated, so it runs past ten pages and a hundred sections, with
 * optional edits to its section breaks and settings.
 */
async function desaSized(buffer, { copies = 5, document = (x) => x, settings = (x) => x } = {}) {
  const zip = await JSZip.loadAsync(buffer);
  const xml = await zip.file("word/document.xml").async("string");
  const start = xml.indexOf("<w:body>") + "<w:body>".length;
  const last = xml.lastIndexOf("<w:sectPr");
  assert.ok(start > 8 && last > start, "the body and its final section are found");
  zip.file("word/document.xml", document(xml.slice(0, start) + xml.slice(start, last).repeat(copies) + xml.slice(last)));
  zip.file("word/settings.xml", settings(await zip.file("word/settings.xml").async("string")));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

const SECTION_VARIANTS = {
  "as exported (continuous breaks)": {},
  "new-page breaks": { document: (x) => x.replaceAll('<w:type w:val="continuous"/>', '<w:type w:val="nextPage"/>') },
  "new-page breaks and a title page in every section": {
    document: (x) => x.replaceAll('<w:type w:val="continuous"/>', '<w:type w:val="nextPage"/>').replace(/<\/w:sectPr>/g, "<w:titlePg/></w:sectPr>"),
  },
  "no odd-and-even setting": { settings: (x) => x.replace("<w:evenAndOddHeaders/>", "") },
};

test("staging's Word files carry every kind of header on every section, content unchanged", async () => {
  for (const original of [await realDocx(), await realAllDocx()]) {
    const route = routeModule(ROUTES[0][0], PREVIEW, { docx: original });
    const response = await callRoute(route, ROUTES[0][0], "docx", "reviewed");
    assert.equal(response.status, 200);
    assert.match(response.headers["Content-Disposition"], /^attachment; filename="staging-2026-12-16T00-00-00_submissions_ppb2028_SYN_ECLAC_reviewed_outcome_legislative_mandates\.docx"$/);
    const marked = Buffer.from(response.body);
    const before = await partsOf(original);
    const after = await partsOf(marked);
    // Why "default" alone was not enough: the template shows it on odd pages only.
    assert.match(before["word/settings.xml"], /<w:evenAndOddHeaders\/>/);
    const sections = (before["word/document.xml"].match(/<w:sectPr[\s>/]/g) ?? []).length;
    assert.ok(sections >= 2, "the export writes several sections");
    assert.equal(assertEverySectionMarked(after["word/document.xml"], "export"), sections);
    for (const [, id, part] of STAGING_HEADERS) {
      assert.match(after[`word/${part}`], STAGED_LINE);
      assert.match(after["word/_rels/document.xml.rels"], new RegExp(`Id="${id}" Type="[^"]+/header" Target="${part.replace(".", "\\.")}"`));
      assert.match(after["[Content_Types].xml"], new RegExp(`PartName="/word/${part.replace(".", "\\.")}" ContentType="application/vnd\\.openxmlformats-officedocument\\.wordprocessingml\\.header\\+xml"`));
    }
    for (const name of Object.keys(before)) {
      if (!["word/document.xml", "word/_rels/document.xml.rels", "[Content_Types].xml"].includes(name)) {
        assert.equal(after[name], before[name], `${name} untouched`);
      }
    }
    assert.deepEqual(
      Object.keys(after).filter((n) => !(n in before)).sort(),
      STAGING_HEADERS.map(([, , part]) => `word/${part}`).sort(),
      "the only new parts are the three headers",
    );
    assert.equal(
      after["word/document.xml"].replace(/<w:headerReference w:type="(?:default|even|first)" r:id="rIdStagingHeader(?:Even|First)?"\/>/g, ""),
      before["word/document.xml"],
      "the only change to the document is the header references",
    );
    assert.deepEqual((await docxOutline(marked)).lines, (await docxOutline(original)).lines);
  }
});

test("a DESA-sized Word file is marked on every section, whatever its breaks and settings", async () => {
  const { markExportFile } = downloadModule(PREVIEW);
  for (const [name, edits] of Object.entries(SECTION_VARIANTS)) {
    const document = (await partsOf(await markExportFile("docx", await desaSized(await realAllDocx(), edits), STAGED_AT)))["word/document.xml"];
    assert.ok(assertEverySectionMarked(document, name) > 100, `${name}: over a hundred sections`);
  }
});

// Rendering, where LibreOffice and pdftotext are installed: every page of the
// DESA-sized file, in each variant, shows the line. The transform as first
// deployed (d040ecf) is rendered too, as the control that the check sees an
// unmarked page.
function onPath(name) {
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}
const SOFFICE = [process.env.SOFFICE, "C:/Program Files/LibreOffice/program/soffice.exe", "/Applications/LibreOffice.app/Contents/MacOS/soffice"]
  .find((p) => p && existsSync(p)) ?? onPath("soffice");
const PDFTOTEXT = onPath("pdftotext");

/** Renders the files to PDF in one LibreOffice run; for each, which pages lack the line. */
function pagesWithout(dir, names, line) {
  execFileSync(SOFFICE, [
    `-env:UserInstallation=${pathToFileURL(path.join(dir, "profile")).href}`,
    "--headless", "--convert-to", "pdf", "--outdir", dir,
    ...names.map((n) => path.join(dir, `${n}.docx`)),
  ], { stdio: "ignore", timeout: 900_000 });
  const squash = (s) => s.replace(/\s+/g, "");
  return Object.fromEntries(names.map((n) => {
    const text = execFileSync(PDFTOTEXT, ["-enc", "UTF-8", "-layout", path.join(dir, `${n}.pdf`), "-"], { encoding: "utf8", maxBuffer: 1 << 28 });
    const pages = text.split("\f");
    if (!pages.at(-1).trim()) pages.pop();
    const missing = pages.flatMap((p, i) => (squash(p).includes(squash(line)) ? [] : [i + 1]));
    return [n, { pages: pages.length, missing }];
  }));
}

test(
  "rendered by LibreOffice, every page of a DESA-sized staged Word file shows the line",
  { skip: SOFFICE && PDFTOTEXT ? false : "LibreOffice (soffice) or pdftotext not found", timeout: 900_000 },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "staging-mark-render-"));
    const now = downloadModule(PREVIEW);
    const first = downloadModule(PREVIEW, {
      source: execFileSync("git", ["show", "d040ecf:src/lib/deployment/download.ts"], { cwd: REPO, encoding: "utf8" }),
    });
    const names = [];
    for (const [i, [name, edits]] of Object.entries(SECTION_VARIANTS).entries()) {
      writeFileSync(path.join(dir, `variant-${i}.docx`), await now.markExportFile("docx", await desaSized(await realAllDocx(), edits), STAGED_AT));
      names.push([`variant-${i}`, name]);
    }
    writeFileSync(path.join(dir, "control.docx"), await first.markExportFile("docx", await desaSized(await realAllDocx()), STAGED_AT));
    const result = pagesWithout(dir, [...names.map(([n]) => n), "control"], marks.stagingDocumentLine(STAGED_AT));
    for (const [file, name] of names) t.diagnostic(`${name}: ${result[file].pages} pages, unmarked ${JSON.stringify(result[file].missing)}`);
    t.diagnostic(`control (d040ecf): ${result.control.pages} pages, unmarked ${JSON.stringify(result.control.missing)}`);
    for (const [file, name] of names) {
      assert.ok(result[file].pages >= 10, `${name}: ${result[file].pages} pages, DESA-sized`);
      assert.deepEqual(result[file].missing, [], `${name}: every page of ${result[file].pages} shows the line`);
    }
    assert.ok(result.control.missing.length > 0, "the control: the first transform leaves pages unmarked");
    assert.deepEqual(result.control.missing, result.control.missing.filter((p) => p % 2 === 0), "and they are the even pages");
  },
);

test("the Word mark refuses what it does not understand, and the route fails closed", async () => {
  const { markExportFile } = downloadModule(PREVIEW);
  const zip = await JSZip.loadAsync(await realDocx());
  const noSection = (await zip.file("word/document.xml").async("string")).replace(/<w:sectPr[\s\S]*?<\/w:sectPr>/g, "");
  zip.file("word/document.xml", noSection);
  await assert.rejects(markExportFile("docx", await zip.generateAsync({ type: "nodebuffer" }), new Date()), /no section/);
  const twice = await markExportFile("docx", await realDocx(), new Date());
  await assert.rejects(markExportFile("docx", twice, new Date()), /already has a page header/);
  // A self-closing sectPr is marked too.
  const selfClosing = await JSZip.loadAsync(await realDocx());
  const xml = await selfClosing.file("word/document.xml").async("string");
  selfClosing.file("word/document.xml", xml.replace("<w:sectPr>", '<w:sectPr w:rsidR="1"/><w:sectPr>'));
  const marked = await partsOf(await markExportFile("docx", await selfClosing.generateAsync({ type: "nodebuffer" }), new Date()));
  assert.match(marked["word/document.xml"], /<w:sectPr w:rsidR="1">(?:<w:headerReference[^>]*\/>){3}<\/w:sectPr>/);
  // A file already carrying any one of the staging parts is refused.
  for (const [, , part] of STAGING_HEADERS) {
    const partOnly = await JSZip.loadAsync(await realDocx());
    partOnly.file(`word/${part}`, "<w:hdr/>");
    await assert.rejects(markExportFile("docx", await partOnly.generateAsync({ type: "nodebuffer" }), new Date()), /already marked/);
  }

  const route = routeModule(ROUTES[0][0], PREVIEW, { docx: Buffer.from("not a zip") });
  const original = console.error;
  console.error = () => {};
  try {
    assert.equal((await callRoute(route, ROUTES[0][0], "docx", "reviewed")).status, 500);
  } finally {
    console.error = original;
  }
});

/**
 * The Cover's first row: one amber, wrapped cell across the used columns,
 * tall enough for the line, on a sheet with a view (Excel reads a custom
 * height at two thirds on a sheet with none).
 */
function assertCoverLine(cover, columns) {
  const last = String.fromCharCode(64 + columns);
  const merges = cover.model.merges.filter((m) => /^[A-Z]+1:/.test(m));
  assert.deepEqual(merges, columns > 1 ? [`A1:${last}1`] : [], "row 1's merge spans the used columns");
  for (let c = 1; c <= columns; c++) {
    const cell = cover.getCell(1, c);
    assert.equal(cell.master.address, "A1", `${cell.address} belongs to A1`);
  }
  const a1 = cover.getCell("A1");
  assert.equal(a1.fill.fgColor.argb, "FFFBBF24");
  assert.equal(a1.alignment.wrapText, true);
  assert.equal(a1.font.bold, true);
  let width = 0;
  for (let c = 1; c <= columns; c++) width += cover.getColumn(c).width ?? 8.43;
  const lines = Math.ceil((String(a1.value).length * 1.15) / width);
  assert.equal(cover.getRow(1).height, 16 * lines + 4);
  assert.ok(cover.views.length >= 1, "the Cover has a view");
}

test("a one-column Cover gets the line unmerged, its height for one line", async () => {
  const wb = new ExcelJS.Workbook();
  const c = wb.addWorksheet("Cover");
  c.getCell("A1").value = "Overlapping mandate citations";
  c.getCell("A5").value = "A long note.";
  c.getColumn(1).width = 120;
  wb.addWorksheet("Matrix").addRow(["x"]);
  const { markExportFile } = downloadModule(PREVIEW);
  const after = new ExcelJS.Workbook();
  await after.xlsx.load(await markExportFile("xlsx", Buffer.from(await wb.xlsx.writeBuffer()), STAGED_AT));
  const cover = after.getWorksheet("Cover");
  assertCoverLine(cover, 1);
  assert.equal(cover.getRow(1).height, 20);
  assert.equal(cover.getCell("A2").value, "Overlapping mandate citations");
  assert.equal(cover.getColumn(1).width, 120);
});

test("staging's Excel files carry the line on Cover and a printed mark on every sheet", async () => {
  const original = await sampleXlsx();
  const route = routeModule(ROUTES[3][0], PREVIEW, { xlsx: original });
  const response = await callRoute(route, ROUTES[3][0], "xlsx", "reviewed");
  assert.equal(response.headers["Content-Disposition"], 'attachment; filename="staging-2026-12-16T00-00-00_cocitation_2026_vs_2027.xlsx"');
  const read = async (buf) => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    return wb;
  };
  const before = await read(original);
  const after = await read(Buffer.from(response.body));
  const cover = after.getWorksheet("Cover");
  assert.match(cover.getCell("A1").value, new RegExp(`^${STAGED_LINE.source}$`));
  assert.equal(cover.getCell("A2").value, "Mandates for DA");
  assert.deepEqual(cover.getCell("B5").value, before.getWorksheet("Cover").getCell("B4").value);
  assertCoverLine(cover, 2);
  const values = (ws) => ws.getSheetValues().map((r) => (r ? JSON.stringify(r) : null));
  assert.deepEqual(values(after.getWorksheet("Mandates")), values(before.getWorksheet("Mandates")));
  after.eachSheet((ws) => {
    for (const kind of ["oddHeader", "oddFooter", "evenHeader", "evenFooter", "firstHeader", "firstFooter"]) {
      assert.match(ws.headerFooter[kind], new RegExp(`^&C${STAGED_LINE.source}$`), `${ws.name} ${kind}`);
    }
    assert.equal(ws.properties.tabColor.argb, "FFFBBF24");
  });
  assert.equal(after.title, "TEST COPY");
  const noCover = routeModule(ROUTES[3][0], PREVIEW, { xlsx: await sampleXlsx({ cover: false }) });
  const err = console.error;
  console.error = () => {};
  try {
    assert.equal((await callRoute(noCover, ROUTES[3][0], "xlsx", "reviewed")).status, 500, "fails closed");
  } finally {
    console.error = err;
  }
});

test("the Excel mark keeps a real export's sheets, filters, frozen panes and links", async () => {
  const db = createFixtureDb(loadCapture(fixture, SYNTHETIC_CYCLE));
  const loader = createAppLoader({
    repoRoot: REPO,
    stubs: {
      "@/lib/db/db": db.module,
      "src/lib/db/db.ts": db.module,
      "next/cache": nextCacheStub,
      exceljs: ExcelJS,
      "@/lib/get-base-url": { getBaseUrl: async () => "https://example.test" },
      "src/lib/get-base-url.ts": { getBaseUrl: async () => "https://example.test" },
    },
  });
  const excel = loader.loadApp("src/features/mandates/services/export/export-excel.ts");
  const { markExportFile } = downloadModule(PREVIEW);
  for (const entity of ["SYN_ECLAC", undefined]) {
    const original = await excel.exportToXlsx(entity, "reviewed");
    const read = async (buf) => {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf);
      return wb;
    };
    const before = await read(original);
    const after = await read(await markExportFile("xlsx", original, new Date()));
    assert.deepEqual(after.worksheets.map((w) => w.name), before.worksheets.map((w) => w.name));
    const coverBefore = before.getWorksheet("Cover");
    const coverAfter = after.getWorksheet("Cover");
    assert.match(String(coverAfter.getCell("A1").value), new RegExp(`^${STAGED_LINE.source}$`));
    assertCoverLine(coverAfter, 2);
    coverBefore.eachRow({ includeEmpty: true }, (row, n) => {
      const moved = coverAfter.getRow(n + 1);
      assert.deepEqual(moved.values, row.values, `Cover row ${n}`);
      assert.equal(moved.height, row.height, `Cover row ${n} height`);
      row.eachCell({ includeEmpty: true }, (cell, c) => {
        assert.deepEqual(moved.getCell(c).style, cell.style, `Cover ${cell.address} style`);
        assert.equal(moved.getCell(c).isMerged, false, `Cover ${cell.address} not merged`);
      });
    });
    assert.equal(coverAfter.getCell("B5").hyperlink, coverBefore.getCell("B4").hyperlink, "the source link moved with its row");
    assert.deepEqual(coverAfter.columns.map((c) => c.width), coverBefore.columns.map((c) => c.width), "Cover widths");
    assert.equal(coverAfter.autoFilter, coverBefore.autoFilter, "Cover filter");
    assert.deepEqual(coverAfter.model.merges, ["A1:B1"], "the only merge on the Cover is the line's");
    for (const ws of before.worksheets.filter((w) => w.name !== "Cover")) {
      const marked = after.getWorksheet(ws.name);
      assert.deepEqual(marked.getSheetValues(), ws.getSheetValues(), ws.name);
      assert.deepEqual(marked.autoFilter, ws.autoFilter, `${ws.name} filter`);
      assert.deepEqual(marked.views.map((v) => [v.state, v.xSplit, v.ySplit]), ws.views.map((v) => [v.state, v.xSplit, v.ySplit]), `${ws.name} panes`);
      assert.deepEqual(marked.columns.map((c) => c.width), ws.columns.map((c) => c.width), `${ws.name} widths`);
    }
  }
});

test("staging's CSV keeps its bytes and is marked by name; unknown formats are refused", async () => {
  const csv = Buffer.from("symbol\nA/RES/1/1\n");
  const route = routeModule(ROUTES[0][0], LOCAL, { csv });
  const response = await callRoute(route, ROUTES[0][0], "csv", "entity");
  assert.equal(Buffer.compare(Buffer.from(response.body), csv), 0);
  assert.match(response.headers["Content-Disposition"], /filename="staging-.*_entity_submission_legislative_mandates\.csv"$/);
  const { downloadResponse } = downloadModule(PRODUCTION);
  await assert.rejects(downloadResponse(Buffer.from("x"), { contentType: "text/plain", fileName: "x.txt", format: "txt" }), /not known/);
});

test("the heatmap's SVG download is named and titled by the same marks", () => {
  assert.equal(marks.markDownloadName("production", "cocitation_v2026.svg"), "cocitation_v2026.svg");
  assert.equal(marks.markDownloadName("staging", "cocitation_v2026.svg"), "staging-cocitation_v2026.svg");
  assert.equal(marks.markTitle("production", "T"), "T");
  assert.equal(marks.markTitle("staging", "T"), "[Staging] T");
  const source = readFileSync(path.join(REPO, "src/app/analysis/heatmap/HeatmapMatrix.tsx"), "utf8");
  assert.match(source, /link\.download = markDownloadName\(environment, `cocitation_\$\{layerId\}\.svg`\)/);
  assert.match(source, /title: markTitle\(\s*environment,/);
});

// ---------------------------------------------------------------------------
// 9. One source for each fact, and no side doors (git grep over the tree,
// untracked files included).

function grep(pattern, paths, { fixed = false } = {}) {
  try {
    return execFileSync(
      "git",
      ["grep", "--untracked", "-n", fixed ? "-F" : "-E", "-e", pattern, "--", ...paths],
      { cwd: REPO, encoding: "utf8" },
    ).trim().split("\n").filter(Boolean);
  } catch (e) {
    if (e.status === 1) return [];
    throw e;
  }
}
function grepI(pattern, paths) {
  try {
    return execFileSync("git", ["grep", "--untracked", "-n", "-i", "-E", "-e", pattern, "--", ...paths], { cwd: REPO, encoding: "utf8" })
      .trim().split("\n").filter(Boolean);
  } catch (e) {
    if (e.status === 1) return [];
    throw e;
  }
}
const files = (lines) => [...new Set(lines.map((l) => l.split(":")[0]))].sort();
const CODE = ["src", "next.config.ts", "sentry.server.config.ts", "sentry.edge.config.ts"];

test("VERCEL_ENV and DEPLOYMENT_ENVIRONMENT are read in one file", () => {
  assert.deepEqual(files(grep("\\b(VERCEL_ENV|DEPLOYMENT_ENVIRONMENT)\\b", CODE)), ["src/lib/deployment/environment.ts"]);
  assert.deepEqual(grep("NEXT_PUBLIC_SENTRY_ENVIRONMENT", [...CODE, "src/instrumentation-client.ts"]), []);
  assert.deepEqual(grep("getEnvironment|isVercel", ["src"]), []);
  // The build-inlined copy of the same answer, for code that runs in the
  // browser: defined by next.config.ts, read by the browser's Sentry tag and
  // the root error page only.
  assert.deepEqual(files(grep("NEXT_PUBLIC_DEPLOYMENT_ENVIRONMENT", [...CODE, "src/instrumentation-client.ts"])), [
    "next.config.ts",
    "src/app/global-error.tsx",
    "src/instrumentation-client.ts",
  ]);
});

test("only db.ts opens connections, and nothing in src reaches the pool", () => {
  assert.deepEqual(files(grep("from\\s*[\"']pg(-pool)?[\"']|require\\(\\s*[\"']pg(-pool)?[\"']|import\\(\\s*[\"']pg(-pool)?[\"']", ["src"])), ["src/lib/db/db.ts"]);
  assert.deepEqual(grep("export default pool", ["src"]), []);
  const dbImports = grep("(from|import\\()\\s*[\"'](@/lib/db/db|(\\.\\./)+lib/db/db|\\./db)[\"']", ["src"]);
  assert.ok(dbImports.length > 20, "the census found the importers");
  for (const line of dbImports) {
    assert.doesNotMatch(line, /import\s*\(/, `dynamic import: ${line}`);
    assert.doesNotMatch(line, /import\s+\*\s+as/, `namespace import: ${line}`);
    assert.doesNotMatch(line, /import\s+[A-Za-z_$][\w$]*\s*(,|from)/, `default import: ${line}`);
  }
  // Multi-line named imports: read each importer's import block.
  for (const file of files(dbImports)) {
    const text = readFileSync(path.join(REPO, file), "utf8");
    for (const m of text.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*["'][^"']*\/db\/db["']/g)) {
      const names = m[2].split(",").map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]).filter(Boolean);
      for (const name of names) {
        assert.ok(!["pool", "withReadOnlyDatabase"].includes(name), `${file} imports ${name}`);
      }
    }
  }
  // A call or the definition; imports are checked by name above.
  assert.deepEqual(files(grep("withReadOnlyDatabase\\s*[(<]", ["src"])), ["src/lib/db/db.ts"]);
});

test("every download is named in one place", () => {
  assert.deepEqual(files(grepI("content-disposition", ["src"])), ["src/lib/deployment/download.ts"]);
  for (const line of grep("\\.download\\s*=|setAttribute\\(\\s*[\"']download|\\bdownload=[\"'{]", ["src"])) {
    assert.match(line, /markDownloadName\(/, line);
  }
  for (const [file] of ROUTES) {
    assert.match(readFileSync(path.join(REPO, file), "utf8"), /return await downloadResponse\(/, file);
  }
});

test("no client component imports the environment module's values", () => {
  for (const file of files(grep("^[\"']use client[\"']", ["src"]))) {
    const text = readFileSync(path.join(REPO, file), "utf8");
    for (const m of text.matchAll(/import\s+(type\s+)?[^;]*?from\s*["'][^"']*deployment\/(environment|download)["']/g)) {
      assert.ok(m[1] && m[2] === "environment", `${file}: ${m[0]}`);
    }
  }
});
