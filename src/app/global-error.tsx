"use client";

import * as Sentry from "@sentry/nextjs";
import NextError from "next/error";
import { useEffect } from "react";
import { STAGING_RAIL_TEXT } from "@/lib/deployment/marks";

// The root error page replaces the layout, rail included; it is marked here
// from the value next.config.ts inlines at build.
const staging = process.env.NEXT_PUBLIC_DEPLOYMENT_ENVIRONMENT === "staging";

export default function GlobalError({
  error,
}: {
  error: Error & { digest?: string };
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <html lang="en">
      <body>
        {staging && (
          <div
            role="region"
            aria-label="Staging notice"
            style={{
              background: "#fbbf24",
              color: "#000000",
              padding: "6px 12px",
              textAlign: "center",
              fontFamily: "sans-serif",
            }}
          >
            {STAGING_RAIL_TEXT}
          </div>
        )}
        <NextError statusCode={0} />
      </body>
    </html>
  );
}
