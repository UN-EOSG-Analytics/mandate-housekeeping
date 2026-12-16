// A stand-in for src/lib/db/db.ts that answers the Word export's queries from
// captured result sets instead of a database. Each query the export runs is
// recognised by its text and answered from the matching capture; any other
// query, and any symbol the capture does not cover, throws.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";

/** Parse RFC 4180 CSV (quoted fields, doubled quotes, CRLF or LF). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

/** Read a capture file whose single column, row_json, holds one row as JSON. */
export function readJsonRowsCsv(file) {
  const text = readFileSync(file, "utf8").replace(/^﻿/, "");
  const [header, ...body] = parseCsv(text);
  if (header.length !== 1 || header[0] !== "row_json")
    throw new Error(`${path.basename(file)}: expected a single row_json column, found ${header.join(",")}`);
  return body.map((r, i) => {
    if (r.length !== 1) throw new Error(`${path.basename(file)} row ${i + 2}: ${r.length} fields`);
    return JSON.parse(r[0]);
  });
}

function findOne(dir, suffix) {
  const matches = readdirSync(dir).filter((f) => f.endsWith(suffix));
  if (matches.length !== 1)
    throw new Error(`${dir}: expected one file ending ${suffix}, found ${matches.length} (${matches.join(", ")})`);
  return path.join(dir, matches[0]);
}

/** Load one cycle's capture: four cycle files and two shared files. */
export function loadCapture(dir, cycle) {
  const files = {
    citations: findOne(dir, `_${cycle}_citations.csv`),
    metadata: findOne(dir, `_${cycle}_document-metadata.csv`),
    decisions: findOne(dir, `_${cycle}_decisions.csv`),
    entities: findOne(dir, `_entity-full-names.csv`),
    brackets: findOne(dir, `_bracket-titles.csv`),
  };
  const capture = Object.fromEntries(
    Object.entries(files).map(([k, f]) => [k, readJsonRowsCsv(f)]),
  );
  for (const d of capture.decisions) {
    if (d.budget_version !== cycle)
      throw new Error(`decision ${d.id} belongs to ${d.budget_version}, not ${cycle}`);
    // node-postgres returns timestamptz as Date; row_to_json gives ISO text.
    d.created_at = new Date(d.created_at);
    if (d.approved_at !== null) d.approved_at = new Date(d.approved_at);
  }
  const metadataBySymbol = new Map();
  for (const m of capture.metadata) {
    if (metadataBySymbol.has(m.symbol)) throw new Error(`metadata capture repeats ${m.symbol}`);
    metadataBySymbol.set(m.symbol, m);
  }
  return {
    cycle,
    files,
    synthetic: existsSync(path.join(dir, "SYNTHETIC.md")),
    ...capture,
    metadataBySymbol,
  };
}

const QUERIES = [
  {
    name: "citations",
    test: (sql) => /FROM ppb2026\.source_document_citations c\s+LEFT JOIN systemchart\.entities e/.test(sql),
    run: (capture, params) => {
      if (params !== undefined) throw new Error("citations query with an entity filter is not captured");
      return capture.citations;
    },
  },
  {
    name: "document metadata",
    test: (sql) => sql.includes("FROM unnest($1::text[]) AS symbol") && sql.includes("public.unified_documents"),
    run: (capture, params) => {
      const symbols = [...new Set(params[0])];
      const missing = symbols.filter((s) => !capture.metadataBySymbol.has(s));
      if (missing.length)
        throw new Error(`capture gap: no metadata row for ${missing.length} symbol(s): ${missing.slice(0, 5).join("; ")}`);
      return symbols.map((s) => capture.metadataBySymbol.get(s));
    },
  },
  {
    name: "decisions",
    test: (sql) => sql.includes("FROM mandates_housekeeping.mandate_decisions d") && sql.includes("DISTINCT ON (d.entity, d.document_symbol, d.subprogramme, d.decision_track)"),
    run: (capture, params) => {
      const entity = params?.[0] ?? null;
      return capture.decisions.filter((d) => entity === null || d.entity === entity);
    },
  },
  {
    name: "entity full names",
    test: (sql) => /SELECT entity, entity_long FROM systemchart\.entities WHERE entity_long IS NOT NULL/.test(sql),
    run: (capture) => capture.entities,
  },
  {
    name: "bracket titles",
    test: (sql) => sql.includes("export_bracket_title") && sql.includes("document_metadata_fallback"),
    run: (capture) => capture.brackets,
  },
];

/** Build stubs for src/lib/db/db.ts that answer from one capture. */
export function createFixtureDb(capture) {
  const log = [];
  const txQuery = async (text, params) => {
    const match = QUERIES.filter((q) => q.test(text));
    if (match.length !== 1)
      throw new Error(`fixture database: ${match.length} handlers for query:\n${text.slice(0, 400)}`);
    log.push(match[0].name);
    // Copies, so code that mutates rows cannot change the capture.
    return structuredClone(match[0].run(capture, params));
  };
  return {
    log,
    module: {
      query: (text, params) => txQuery(text, params),
      transaction: (fn) => fn(txQuery),
      withReadOnlyDatabase: (fn) => fn(),
      pool: null,
      default: null,
    },
  };
}
