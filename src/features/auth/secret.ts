import {
  assertSecretMarked,
  deploymentEnvironment,
} from "../../lib/deployment/environment";

const secret = process.env.AUTH_SECRET;
if (!secret) {
  throw new Error("AUTH_SECRET must be set");
}
// Staging's secret begins "staging-" and production's does not: a staging
// deployment still holding live's secret stops here, at load.
assertSecretMarked(secret, deploymentEnvironment());

/** Signs and verifies session cookies, in auth and in the proxy. */
export const AUTH_SECRET: string = secret;
