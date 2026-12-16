#!/usr/bin/env node
// Runs the Word export offline on captured query results and writes one .docx
// per entity and mode, an outline of each, the all-entities file, a manifest,
// and a census of titles that differ only by the variants the export may
// merge. See README.md in this folder.
//
//   node scripts/word-export-bench/run-bench.mjs --fixtures <dir> --cycle ppb2026 --out <dir>
//        [--rev <git revision>] [--modes entity,reviewed] [--entities A,B] [--options <json file>]
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createAppLoader, nextCacheStub } from "./load-app-module.mjs";
import { createFixtureDb, loadCapture } from "./fixture-db.mjs";
import { docxOutline } from "./docx-outline.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, "..", "..");
const MODES = ["entity", "reviewed"];

/** Title key used only by the census: the variants observed in the deck. */
export function censusTitleKey(title) {
  return title
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(\p{L})[-‐‑](\p{L})/gu, "$1$2")
    .replace(/\.+$/, "");
}

function safeName(entity) {
  return entity.replace(/[^A-Za-z0-9._-]/g, "_");
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/** Load the export once per capture, with the database replaced. */
export function loadExport({ capture, revision }) {
  const db = createFixtureDb(capture);
  const loader = createAppLoader({
    repoRoot: REPO_ROOT,
    revision,
    stubs: {
      "@/lib/db/db": db.module,
      "src/lib/db/db.ts": db.module,
      "next/cache": nextCacheStub,
    },
  });
  return {
    db,
    docx: loader.loadApp("src/features/mandates/services/export/export-docx.ts"),
    applied: loader.loadApp("src/features/mandates/services/export/applied-state.ts"),
    groups: loader.loadApp("src/features/mandates/services/citation-groups.ts"),
    identity: loader.loadApp("src/features/mandates/services/citation-identity.ts"),
  };
}

function entitiesIn(capture) {
  const set = new Set();
  for (const c of capture.citations) if (c.entity) set.add(c.entity);
  for (const d of capture.decisions) set.add(d.entity);
  return [...set].sort();
}

async function titleVariantCensus(app, mode, fullNames) {
  const { rows } = await app.applied.getAppliedExportData(undefined, mode);
  const groups = new Map();
  for (const r of rows) {
    const sub = r.subprogramme || "All Subprogrammes";
    const [heading] = app.groups.groupCitations([{ symbol: r.symbol, body: r.body, docType: r.docType }], fullNames);
    const key = JSON.stringify([r.entity, sub, heading.key, censusTitleKey(r.title)]);
    if (!r.title.trim()) continue;
    if (!groups.has(key)) groups.set(key, { entity: r.entity, sub, heading: heading.label, titles: new Map() });
    const g = groups.get(key);
    if (!g.titles.has(r.title)) g.titles.set(r.title, []);
    g.titles.get(r.title).push(r.symbol);
  }
  return [...groups.values()].filter((g) => g.titles.size > 1);
}

/**
 * Programme-level rows by how they are stored, counted from the applied rows
 * independently of the export, and whether this revision's export applies a
 * named programme-level rule.
 */
async function programmeLevelCount(app, mode) {
  const { rows } = await app.applied.getAppliedExportData(undefined, mode);
  const noSubprogrammeKey = app.identity.citationSubprogramme(null, null, "Legislative mandates");
  const byEntity = {};
  const forms = ["stored as All Subprogrammes", "no subprogramme or component", "addition with no subprogramme key"];
  const totals = Object.fromEntries(forms.map((f) => [f, 0]));
  for (const r of rows) {
    const form =
      r.subprogramme === null
        ? forms[2]
        : r.subprogramme.toLowerCase().includes("all subprogrammes")
          ? forms[0]
          : r.subprogramme === noSubprogrammeKey
            ? forms[1]
            : null;
    if (!form) continue;
    totals[form]++;
    byEntity[r.entity] ??= Object.fromEntries(forms.map((f) => [f, 0]));
    byEntity[r.entity][form]++;
  }
  return { ruleInRevision: typeof app.docx.programmeLevelRule === "function", totals, byEntity };
}

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function runBench({ fixtures, cycle, out, revision = null, modes = MODES, entities = null, options = undefined, includeAll = true }) {
  const capture = loadCapture(fixtures, cycle);
  const app = loadExport({ capture, revision });
  const fullNames = Object.fromEntries(capture.entities.map((e) => [e.entity, e.entity_long]));
  const list = entities ?? entitiesIn(capture);
  const manifest = {
    synthetic: capture.synthetic,
    cycle,
    revision: revision ?? "working tree",
    fixtures: path.resolve(fixtures),
    fixtureFiles: Object.fromEntries(Object.entries(capture.files).map(([k, f]) => [k, { file: path.basename(f), sha256: sha256(readFileSync(f)) }])),
    options: options ?? null,
    modes: {},
  };
  for (const mode of modes) {
    const dir = path.join(out, mode);
    mkdirSync(dir, { recursive: true });
    const results = {};
    for (const entity of list) {
      try {
        const buf = await app.docx.exportEntityToDocx(entity, mode, options);
        const { lines, documentXml } = await docxOutline(buf);
        const name = safeName(entity);
        writeFileSync(path.join(dir, `${name}.docx`), buf);
        writeFileSync(path.join(dir, `${name}.outline.txt`), lines.join("\n") + "\n");
        results[entity] = { status: "written", file: `${name}.docx`, documentXmlSha256: sha256(documentXml), outlineLines: lines.length };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes("No legislative mandates found")) throw error;
        results[entity] = { status: "no legislative mandates" };
      }
    }
    if (includeAll && !entities) {
      const buf = await app.docx.exportAllToDocx(mode, options);
      const { lines, documentXml } = await docxOutline(buf);
      writeFileSync(path.join(dir, "_ALL.docx"), buf);
      writeFileSync(path.join(dir, "_ALL.outline.txt"), lines.join("\n") + "\n");
      results._ALL = { status: "written", file: "_ALL.docx", documentXmlSha256: sha256(documentXml), outlineLines: lines.length };
    }
    const variants = await titleVariantCensus(app, mode, fullNames);
    const csv = ["entity,subprogramme,heading,title,symbols"];
    for (const g of variants)
      for (const [title, symbols] of g.titles)
        csv.push([g.entity, g.sub, g.heading, title, symbols.join("; ")].map(csvCell).join(","));
    writeFileSync(path.join(dir, "_title-variants.csv"), csv.join("\n") + "\n");
    const programmeLevel = await programmeLevelCount(app, mode);
    const plCsv = ["entity,stored_as_all_subprogrammes,no_subprogramme_or_component,addition_with_no_subprogramme_key"];
    for (const [e, c] of Object.entries(programmeLevel.byEntity).sort())
      plCsv.push([e, ...Object.values(c)].map(csvCell).join(","));
    writeFileSync(path.join(dir, "_programme-level.csv"), plCsv.join("\n") + "\n");
    manifest.modes[mode] = {
      entities: results,
      written: Object.values(results).filter((r) => r.status === "written").length,
      titleVariantGroups: variants.length,
      programmeLevel,
    };
  }
  manifest.queriesAnswered = [...new Set(app.db.log)].sort();
  writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

async function main() {
  const { values } = parseArgs({
    options: {
      fixtures: { type: "string" },
      cycle: { type: "string" },
      out: { type: "string" },
      rev: { type: "string" },
      modes: { type: "string" },
      entities: { type: "string" },
      options: { type: "string" },
    },
  });
  for (const k of ["fixtures", "cycle", "out"])
    if (!values[k]) throw new Error(`--${k} is required`);
  if (!["ppb2026", "ppb2027"].includes(values.cycle)) throw new Error(`unknown cycle ${values.cycle}`);
  if (existsSync(values.out) && readdirSync(values.out).length)
    throw new Error(`${values.out} is not empty; choose a new output folder`);
  const modes = values.modes ? values.modes.split(",") : MODES;
  for (const m of modes) if (!MODES.includes(m)) throw new Error(`unknown mode ${m}`);
  const manifest = await runBench({
    fixtures: values.fixtures,
    cycle: values.cycle,
    out: values.out,
    revision: values.rev ?? null,
    modes,
    entities: values.entities ? values.entities.split(",") : null,
    options: values.options ? JSON.parse(readFileSync(values.options, "utf8")) : undefined,
  });
  const tag = manifest.synthetic ? "SYNTHETIC fixture" : "captured fixture";
  for (const [mode, m] of Object.entries(manifest.modes))
    console.log(
      `${tag} ${manifest.cycle} ${mode}: ${m.written} files written, ${m.titleVariantGroups} title-variant groups; ` +
        `programme-level rows: ${m.programmeLevel.totals["stored as All Subprogrammes"]} stored as All Subprogrammes, ` +
        `${m.programmeLevel.totals["no subprogramme or component"]} with no subprogramme or component, ` +
        `${m.programmeLevel.totals["addition with no subprogramme key"]} additions with no subprogramme key ` +
        `(named rule ${m.programmeLevel.ruleInRevision ? "applied" : m.programmeLevel.totals["no subprogramme or component"] ? "absent: rows with no subprogramme or component print under a stray sub-heading" : "absent"})`,
    );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
