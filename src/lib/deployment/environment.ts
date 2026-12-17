/**
 * Which deployment this process is, and which database it may use.
 *
 * This is the only file that reads VERCEL_ENV or DEPLOYMENT_ENVIRONMENT
 * (scripts/verify-deployment-environment.mjs checks that). The guard in
 * src/lib/db/db.ts, the secret check in src/features/auth/secret.ts, the
 * staging rail, the titles, the sign-in email, the download names and the
 * Sentry tag all read the answer from here, so they cannot disagree.
 *
 * No imports, on purpose: next.config.ts loads this file at build time.
 */

export type DeploymentEnvironment = "production" | "staging";

/** Where the answer came from; the guard uses it for the local exception. */
export type DeploymentSource =
  | "vercel-production"
  | "vercel-preview"
  | "vercel-development"
  | "declared-local";

export interface Deployment {
  environment: DeploymentEnvironment;
  source: DeploymentSource;
}

export interface DeploymentInputs {
  VERCEL_ENV?: string;
  DEPLOYMENT_ENVIRONMENT?: string;
  NODE_ENV?: string;
}

export class DeploymentEnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeploymentEnvironmentError";
  }
}

/**
 * The rule, as a pure function of the three variables.
 *
 * - On Vercel, VERCEL_ENV decides: production is production; preview and
 *   development are staging.
 * - Off Vercel, nothing sets VERCEL_ENV, so a run must declare itself with
 *   DEPLOYMENT_ENVIRONMENT=staging. That variable has no other legal value,
 *   so it can only narrow a run to staging, never admit production.
 * - Production also needs NODE_ENV=production, which `next dev` never has, so
 *   a local dev server on a production environment file pulled from Vercel
 *   stops here instead of writing to the live database.
 *
 * Anything else throws, naming the state.
 */
export function resolveDeployment(inputs: DeploymentInputs): Deployment {
  const vercelEnv = inputs.VERCEL_ENV ?? "";
  const declared = inputs.DEPLOYMENT_ENVIRONMENT ?? "";

  if (declared !== "" && declared !== "staging") {
    throw new DeploymentEnvironmentError(
      `DEPLOYMENT_ENVIRONMENT=${JSON.stringify(declared)} is not allowed: its only value is "staging".`,
    );
  }

  switch (vercelEnv) {
    case "production":
      if (declared !== "") {
        throw new DeploymentEnvironmentError(
          "DEPLOYMENT_ENVIRONMENT is set on a production deployment (VERCEL_ENV=production). Remove it from Vercel's Production environment.",
        );
      }
      if (inputs.NODE_ENV !== "production") {
        throw new DeploymentEnvironmentError(
          `VERCEL_ENV=production outside a production build or server (NODE_ENV=${JSON.stringify(inputs.NODE_ENV ?? "")}). A local run is staging: remove VERCEL_ENV and set DEPLOYMENT_ENVIRONMENT=staging.`,
        );
      }
      return { environment: "production", source: "vercel-production" };
    case "preview":
      return { environment: "staging", source: "vercel-preview" };
    case "development":
      return { environment: "staging", source: "vercel-development" };
    case "":
      if (declared === "staging") {
        return { environment: "staging", source: "declared-local" };
      }
      throw new DeploymentEnvironmentError(
        "No deployment environment: VERCEL_ENV is unset and DEPLOYMENT_ENVIRONMENT is not set. A local run sets DEPLOYMENT_ENVIRONMENT=staging in .env.",
      );
    default:
      throw new DeploymentEnvironmentError(
        `VERCEL_ENV=${JSON.stringify(vercelEnv)} is not a known environment (production, preview or development).`,
      );
  }
}

let memo: Deployment | undefined;

/** This process's deployment, read once. Throws on any undeclared state. */
export function currentDeployment(): Deployment {
  if (!memo) {
    // Each variable is read by name: Next inlines process.env.NODE_ENV at
    // build, so the production check sees the build's own mode.
    memo = resolveDeployment({
      VERCEL_ENV: process.env.VERCEL_ENV,
      DEPLOYMENT_ENVIRONMENT: process.env.DEPLOYMENT_ENVIRONMENT,
      NODE_ENV: process.env.NODE_ENV,
    });
  }
  return memo;
}

/** "production" or "staging". Every mark of staging reads this. */
export function deploymentEnvironment(): DeploymentEnvironment {
  return currentDeployment().environment;
}

function describeSource(source: DeploymentSource): string {
  switch (source) {
    case "vercel-production":
      return "VERCEL_ENV=production";
    case "vercel-preview":
      return "VERCEL_ENV=preview";
    case "vercel-development":
      return "VERCEL_ENV=development";
    case "declared-local":
      return "DEPLOYMENT_ENVIRONMENT=staging, a local run";
  }
}

// ---------------------------------------------------------------------------
// The database each environment may use.

export const DATABASES = {
  production: { database: "postgres", role: "mandates_housekeeping_app" },
  staging: {
    database: "mandates_housekeeping_staging",
    role: "mandates_housekeeping_staging_app",
  },
} as const satisfies Record<
  DeploymentEnvironment,
  { database: string; role: string }
>;

/**
 * The one way a local run may touch the live database: an audit script
 * (scripts/capture-migration-runtime.ts) reading as the app role, inside
 * withReadOnlyDatabase, on a connection the server reports as read-only by
 * default as well as in the transaction.
 */
export const LOCAL_LIVE_READ = DATABASES.production;

/** The row the identity statement in db.ts returns. */
export interface DatabaseIdentity {
  database_name: string;
  role_name: string;
  session_role_name: string;
  read_only: string;
  default_read_only: string;
}

export class DatabaseGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseGuardError";
  }
}

/**
 * Throws unless the server's own answer matches what this deployment may use.
 * Called in every transaction before the caller's code runs.
 */
export function assertDatabaseIdentity(
  deployment: Deployment,
  identity: DatabaseIdentity,
  context: { readOnlyContext: boolean },
): void {
  const expected = DATABASES[deployment.environment];
  const connected = `${identity.database_name} as ${identity.role_name}`;

  if (identity.role_name !== identity.session_role_name) {
    throw new DatabaseGuardError(
      `Database guard: the transaction runs as ${identity.role_name} but the session signed in as ${identity.session_role_name} (a SET ROLE left on the connection). Nothing was run.`,
    );
  }
  if (
    identity.database_name === expected.database &&
    identity.role_name === expected.role
  ) {
    return;
  }
  if (
    deployment.source === "declared-local" &&
    context.readOnlyContext &&
    identity.database_name === LOCAL_LIVE_READ.database &&
    identity.role_name === LOCAL_LIVE_READ.role &&
    identity.read_only === "on" &&
    identity.default_read_only === "on"
  ) {
    return;
  }
  throw new DatabaseGuardError(
    `Database guard: this run is ${deployment.environment} (${describeSource(deployment.source)}) and must use ${expected.database} as ${expected.role}; it is connected to ${connected} (transaction read-only ${identity.read_only}, default read-only ${identity.default_read_only}). Nothing was run.`,
  );
}

// ---------------------------------------------------------------------------
// The session secret's mark.

export const STAGING_SECRET_PREFIX = "staging-";

/**
 * Staging's AUTH_SECRET must begin "staging-" and production's must not, so a
 * staging deployment still holding live's secret stops at load instead of
 * signing sessions that live would accept.
 */
export function assertSecretMarked(
  secret: string,
  environment: DeploymentEnvironment,
): void {
  const marked = secret.startsWith(STAGING_SECRET_PREFIX);
  if (environment === "staging" && !marked) {
    throw new DeploymentEnvironmentError(
      `AUTH_SECRET on staging must begin "${STAGING_SECRET_PREFIX}". This one does not, so it may be live's: set staging's own secret.`,
    );
  }
  if (environment === "production" && marked) {
    throw new DeploymentEnvironmentError(
      `AUTH_SECRET on production begins "${STAGING_SECRET_PREFIX}": that is a staging secret.`,
    );
  }
}
