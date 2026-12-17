import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";
import { deploymentEnvironment } from "./src/lib/deployment/environment";

const nextConfig: NextConfig = {
  // The browser's Sentry tag: "production" or "staging", resolved by the same
  // rule as the database guard, at build. An undeclared environment stops the
  // build here.
  env: { NEXT_PUBLIC_DEPLOYMENT_ENVIRONMENT: deploymentEnvironment() },
  transpilePackages: ["@un-eosg/ui"],
  trailingSlash: true,
  reactStrictMode: true,
  poweredByHeader: false,
  images: { unoptimized: true },
};

export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  silent: !process.env.CI,
  sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN },
});
