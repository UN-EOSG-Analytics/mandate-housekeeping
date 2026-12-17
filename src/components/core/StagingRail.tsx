import { connection } from "next/server";
import { deploymentEnvironment } from "@/lib/deployment/environment";
import { STAGING_RAIL_TEXT } from "@/lib/deployment/marks";
import { StagingRailInfo } from "./StagingRailInfo";

/**
 * The amber rail on every staging page. Rendered per request, from the
 * running deployment's own environment, never from a build's.
 */
export async function StagingRail() {
  await connection();
  if (deploymentEnvironment() !== "staging") return null;
  return (
    <>
      {/* The sticky header and every row offset by the header's height sit
          below the rail; unset in production, so both fall back to 0px. */}
      <style href="staging-rail" precedence="default">
        {":root{--staging-rail-height:2rem}"}
      </style>
      <div
        role="region"
        aria-label="Staging notice"
        className="sticky top-0 z-50 flex h-8 w-full items-center justify-center gap-2 bg-amber-400 px-3 text-sm font-medium text-black"
      >
        <span>{STAGING_RAIL_TEXT}</span>
        <StagingRailInfo />
      </div>
    </>
  );
}
