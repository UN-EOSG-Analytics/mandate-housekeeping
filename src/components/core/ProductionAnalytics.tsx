import { GoogleAnalytics } from "@next/third-parties/google";
import { connection } from "next/server";
import Script from "next/script";
import { deploymentEnvironment } from "@/lib/deployment/environment";

/**
 * Page analytics, in production only: staging's and local runs' page views
 * never reach live's figures, whatever the environment variables say.
 */
export async function ProductionAnalytics() {
  await connection();
  if (deploymentEnvironment() !== "production") return null;
  return (
    <>
      {process.env.NEXT_PUBLIC_GA_ID && (
        <GoogleAnalytics gaId={process.env.NEXT_PUBLIC_GA_ID} />
      )}
      {process.env.NEXT_PUBLIC_UMAMI_WEBSITE_ID && (
        <Script
          id="umami"
          src={
            process.env.NEXT_PUBLIC_UMAMI_SCRIPT_URL ||
            "https://cloud.umami.is/script.js"
          }
          strategy="afterInteractive"
          data-website-id={process.env.NEXT_PUBLIC_UMAMI_WEBSITE_ID}
          data-domains={process.env.NEXT_PUBLIC_UMAMI_DOMAINS || undefined}
          data-exclude-search="true"
          data-exclude-hash="true"
        />
      )}
    </>
  );
}
