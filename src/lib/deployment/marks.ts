/**
 * How staging is marked, as pure functions of the environment's value.
 * No process.env and no Node imports, so client components may import this;
 * they receive the value as a prop from a server component.
 */
import type { DeploymentEnvironment } from "./environment";

const TITLE_PREFIX: Record<DeploymentEnvironment, string> = {
  production: "",
  staging: "[Staging] ",
};

const DOWNLOAD_PREFIX: Record<DeploymentEnvironment, string> = {
  production: "",
  staging: "staging-",
};

/** A page title, email subject or sender name; production's is unchanged. */
export function markTitle(env: DeploymentEnvironment, title: string): string {
  return TITLE_PREFIX[env] + title;
}

/** A downloaded file's name; production's is unchanged. */
export function markDownloadName(
  env: DeploymentEnvironment,
  name: string,
): string {
  return DOWNLOAD_PREFIX[env] + name;
}

export const STAGING_RAIL_TEXT = "Staging: not the live platform";

export const STAGING_POPOVER_TEXT =
  "This is a staging copy of the Mandate Housekeeping Platform, used to try changes before they go live. Decisions, comments and reviews made here stay here: they never reach entities' records on the live platform or PPBD's exports. Citations and documents are copied from the live platform and may be a few weeks old. Questions: UN80 data team.";

/** A staging Excel file's title property; the line inside begins with it. */
export const STAGING_DOCUMENT_TITLE = "TEST COPY";

/** The line printed inside a staging Word or Excel file (Matt, 17 Dec 2026). */
export function stagingDocumentLine(exportedAt: Date): string {
  const at = exportedAt.toISOString().slice(0, 16).replace("T", " ");
  return `${STAGING_DOCUMENT_TITLE} from the staging platform. Not live data; do not circulate. Exported ${at} UTC.`;
}
