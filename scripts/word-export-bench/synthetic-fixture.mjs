#!/usr/bin/env node
// Writes a small SYNTHETIC capture, in the same files and shape as a real
// capture, for proving the bench before real data exists. Entities carry a
// SYN_ prefix. Rows are modelled on the reference fascicle
// (data/references/ppb_fascicle_example.docx) and on cases where the export
// is known to differ from the printed fascicle: a series split by a hyphen or
// full stop, items whose "symbol" is their name, a trailing list.
//
//   node scripts/word-export-bench/synthetic-fixture.mjs --out <dir>
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const SYNTHETIC_CYCLE = "ppb2026";

const ENTITIES = {
  SYN_ECLAC: "Synthetic Economic Commission for Latin America and the Caribbean",
  SYN_OOSA: "Synthetic Office for Outer Space Affairs",
  SYN_DPPA: "Synthetic Department of Political and Peacebuilding Affairs",
  SYN_INCB: "Synthetic International Narcotics Control Board secretariat",
  SYN_UNTSO: "Synthetic United Nations Truce Supervision Organization",
};

const GA = "GA";
const r = (symbol, title, body = GA, docType = "Resolution") => ({ symbol, title, body, docType });

// [entity, subprogramme, document]; programme level is stored as "All Subprogrammes".
const ALL = "All Subprogrammes";
const CITATIONS = [
  ["SYN_ECLAC", ALL, r("A/RES/58/269", "Strengthening of the United Nations: an agenda for further change")],
  ["SYN_ECLAC", ALL, r("A/RES/60/1", "2005 World Summit Outcome")],
  ["SYN_ECLAC", ALL, r("A/RES/64/172", "The right to development")],
  ["SYN_ECLAC", ALL, r("A/RES/66/155", "The right to development")],
  ["SYN_ECLAC", ALL, r("E/RES/2008/18", "Promoting full employment and decent work for all", "ECOSOC")],
  ["SYN_ECLAC", ALL, r("E/DEC/2004/310", "Implementation of and follow-up to major United Nations conferences and summits", "ECOSOC", "Decision")],
  ["SYN_ECLAC", ALL, r("E/CEPAL/RES/552(XXVI)", "Strengthening sustainable development in Latin America and the Caribbean", "ECLAC")],
  ["SYN_ECLAC", "Subprogramme 1: International trade, integration and infrastructure", r("A/RES/64/255", "Improving global road safety")],
  ["SYN_ECLAC", "Subprogramme 1: International trade, integration and infrastructure", r("A/RES/74/299", "Improving global road safety")],
  ["SYN_ECLAC", "Subprogramme 1: International trade, integration and infrastructure", r("A/RES/78/138", "Commodities")],
  ["SYN_OOSA", ALL, r("A/RES/1472(XIV)", "International co-operation in the peaceful uses of outer space.")],
  ["SYN_OOSA", ALL, r("A/RES/1721(XVI)", "International co-operation in the peaceful uses of outer space.")],
  ["SYN_OOSA", ALL, r("A/RES/2601(XXIV)", "International cooperation in the peaceful uses of outer space")],
  ["SYN_OOSA", ALL, r("A/RES/79/87", "International cooperation in the peaceful uses of outer space")],
  ["SYN_OOSA", ALL, r("A/RES/2222(XXI)", "Treaty on Principles Governing the Activities of States in the Exploration and Use of Outer Space, including the Moon and Other Celestial Bodies")],
  ["SYN_OOSA", ALL, r("A/RES/49/37", "Comprehensive review of the whole question of peace-keeping operations in all their aspects")],
  ["SYN_OOSA", ALL, r("A/RES/79/296", "Comprehensive review of the whole question of peacekeeping operations in all their aspects")],
  ["SYN_DPPA", "Subprogramme 5: Question of Palestine", r("A/RES/3376(XXX)", "Question of Palestine.")],
  ["SYN_DPPA", "Subprogramme 5: Question of Palestine", r("A/RES/38/58", "Question of Palestine.")],
  ["SYN_DPPA", "Subprogramme 5: Question of Palestine", r("A/RES/32/40", "Question of Palestine")],
  ["SYN_DPPA", "Subprogramme 5: Question of Palestine", r("A/RES/50/84", "Question of Palestine")],
  ["SYN_DPPA", "Subprogramme 5: Question of Palestine", r("A/RES/64/17", "Division for Palestinian Rights of the Secretariat")],
  ["SYN_DPPA", "Subprogramme 5: Question of Palestine", r("A/RES/79/82", "Division for Palestinian Rights of the Secretariat")],
  ["SYN_DPPA", "Subprogramme 6: Peacebuilding Support Office", r("A/RES/60/180", "The Peacebuilding Commission")],
  ["SYN_DPPA", "Subprogramme 6: Peacebuilding Support Office", r("A/RES/63/282", "The Peacebuilding Fund")],
  ...["2282(2016)", "2594(2021)", "2634(2022)", "2753(2024)", "2754(2024)", "2800(2025)", "2805(2025)"].map(
    (s) => ["SYN_DPPA", "Subprogramme 6: Peacebuilding Support Office", r(`S/RES/${s}`, `Resolution ${s.replace("(", " (")}`, "SC")],
  ),
  ["SYN_INCB", ALL, r("Convention on Psychotropic Substances of 1971", "Convention on Psychotropic Substances of 1971", "INCB", null)],
  ["SYN_INCB", ALL, r("Single Convention on Narcotic Drugs of 1961, article 11", "Single Convention on Narcotic Drugs of 1961, article 11", "INCB", null)],
  ["SYN_INCB", ALL, r("Rules of Procedure of the Board", "Rules of Procedure of the Board", "INCB", null)],
  // Programme level stored with neither subprogramme nor component.
  ["SYN_UNTSO", null, r("S/RES/50(1948)", "Resolution 50 (1948)", "SC")],
  ["SYN_UNTSO", null, r("A/RES/1/1", "Establishment of a Commission to deal with the problems raised by the discovery of atomic energy")],
  ["SYN_INCB", ALL, r("XX", "Ministerial Declaration on Strengthening Our Actions at the National, Regional and International Levels", "CND", null)],
];

// Documents named only by decisions (updates and additions).
const DECISION_DOCUMENTS = [r("A/RES/80/101", "Commodities"), r("A/RES/79/233", "Programme of Action for Landlocked Developing Countries for the Decade 2024-2034")];

const SP1 = "Subprogramme 1: International trade, integration and infrastructure";
const t = (iso) => `${iso}T10:00:00.000000+00:00`;
const decision = (over) => ({
  has_addition: false,
  review_session_id: null,
  reviewed_submission_id: null,
  new_symbol: null,
  manual_metadata: null,
  decision_reason: null,
  other_reason: null,
  user_email: null,
  user_entity: null,
  approved_by: null,
  approved_by_entity: null,
  approved_at: null,
  budget_version: SYNTHETIC_CYCLE,
  ...over,
});
const DECISIONS = [
  // The entity removes 60/1; the reviewer, having seen that, retains it.
  decision({ id: "00000000-0000-4000-8000-000000000001", document_symbol: "A/RES/60/1", entity: "SYN_ECLAC", subprogramme: ALL, decision: "remove", decision_track: "entity", created_at: t("2026-02-01") }),
  decision({ id: "00000000-0000-4000-8000-000000000002", document_symbol: "A/RES/60/1", entity: "SYN_ECLAC", subprogramme: ALL, decision: "retain", decision_track: "review", reviewed_submission_id: "00000000-0000-4000-8000-000000000001", created_at: t("2026-03-01") }),
  // An update to a later resolution in the same series.
  decision({ id: "00000000-0000-4000-8000-000000000003", document_symbol: "A/RES/78/138", entity: "SYN_ECLAC", subprogramme: SP1, decision: "update", decision_track: "entity", new_symbol: "A/RES/80/101", created_at: t("2026-02-02") }),
  // An addition with metadata typed by the entity.
  decision({ id: "00000000-0000-4000-8000-000000000004", document_symbol: "A/RES/79/233", entity: "SYN_ECLAC", subprogramme: SP1, decision: "add", decision_track: "entity", has_addition: true, manual_metadata: { title: "Programme of Action for Landlocked Developing Countries for the Decade 2024-2034", body: "GA" }, created_at: t("2026-02-03") }),
];

function csv(rows) {
  const cell = (v) => `"${JSON.stringify(v).replace(/"/g, '""')}"`;
  return ["row_json", ...rows.map(cell)].join("\r\n") + "\r\n";
}

export function writeSyntheticFixture(dir) {
  mkdirSync(dir, { recursive: true });
  const citations = CITATIONS.map(([entity, sub, doc], i) => ({
    id: `syn-${String(i + 1).padStart(3, "0")}`,
    sub_programme_number: sub === ALL || sub === null ? null : Number(sub.match(/\d+/)[0]),
    ppb_full_document_symbol: doc.symbol,
    entity,
    entity_long: ENTITIES[entity],
    origin_document: "A/81/6 (synthetic)",
    part_in_document: "Legislative mandates",
    section: null,
    section_title: null,
    priority_area: null,
    sub_programme: sub,
    pillar: null,
    budget_part: null,
    programme: null,
    programme_title: null,
    component: null,
    symbol: doc.symbol,
  })).sort((a, b) => (a.ppb_full_document_symbol < b.ppb_full_document_symbol ? -1 : a.ppb_full_document_symbol > b.ppb_full_document_symbol ? 1 : a.entity < b.entity ? -1 : 1));
  const docs = new Map([...CITATIONS.map(([, , d]) => d), ...DECISION_DOCUMENTS].map((d) => [d.symbol, d]));
  const metadata = [...docs.values()].map((d) => ({
    symbol: d.symbol,
    title: d.title,
    year: null,
    body: d.body,
    docType: d.docType,
    link: d.symbol.includes("/") ? `https://docs.un.org/en/${d.symbol}` : null,
    hasDbMetadata: true,
  }));
  const files = {
    [`wf-11_${SYNTHETIC_CYCLE}_citations.csv`]: csv(citations),
    [`wf-12_${SYNTHETIC_CYCLE}_document-metadata.csv`]: csv(metadata),
    [`wf-13_${SYNTHETIC_CYCLE}_decisions.csv`]: csv(DECISIONS),
    "wf-01_entity-full-names.csv": csv(Object.entries(ENTITIES).map(([entity, entity_long]) => ({ entity, entity_long }))),
    "wf-02_bracket-titles.csv": csv([{ symbol: "S/RES/2282(2016)", title: "Resolution 2282 (2016) [on post-conflict peacebuilding]" }]),
    "SYNTHETIC.md": "SYNTHETIC fixture written by synthetic-fixture.mjs. Not captured data: every result from it is synthetic.\n",
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
  return dir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  if (!values.out) throw new Error("--out is required");
  console.log(`SYNTHETIC fixture written to ${writeSyntheticFixture(values.out)}`);
}
