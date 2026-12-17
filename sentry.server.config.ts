import * as Sentry from "@sentry/nextjs";
import { deploymentEnvironment } from "./src/lib/deployment/environment";

const dsn = process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN;

// Keep local compilation/HMR failures out of the shared Sentry project.
if (process.env.NODE_ENV === "production" && dsn) {
  Sentry.init({
    dsn,
    // "production" or "staging", from the same check as the database guard.
    environment: deploymentEnvironment(),
    sendDefaultPii: false,
    tracesSampleRate: 0,
  });
}
