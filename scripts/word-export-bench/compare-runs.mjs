#!/usr/bin/env node
// Compares two bench runs (or a bench run and a folder of real downloads),
// entity by entity: whether word/document.xml is byte-identical, and a line
// diff of the outlines. Writes a Markdown report and one .diff per changed file.
//
//   node scripts/word-export-bench/compare-runs.mjs --before <dir> --after <dir> --report <file.md>
//
// Each folder holds <name>.docx files (mode subfolders are compared in turn
// when both sides have them). Real downloads may be compared by giving
// --map <json> that names, for each downloaded file, the bench file it should
// equal: {"download.docx": "reviewed/UNEP.docx"}.
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import JSZip from "jszip";
import { docxOutline } from "./docx-outline.mjs";

/** Myers' O(ND) line diff; returns [op, line] with op in " ", "-", "+". */
export function diffLines(a, b) {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const v = new Map([[1, 0]]);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1))
          ? v.get(k + 1)
          : v.get(k - 1) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v.set(k, x);
      if (x >= n && y >= m) return backtrack(trace, a, b);
    }
  }
  throw new Error("diff did not converge");
}

function backtrack(trace, a, b) {
  const out = [];
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d];
    const k = x - y;
    const prevK =
      k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? k + 1 : k - 1;
    const prevX = v.get(prevK) ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push([" ", a[--x]]);
      y--;
    }
    if (d > 0) {
      if (x === prevX) out.push(["+", b[--y]]);
      else out.push(["-", a[--x]]);
    }
  }
  return out.reverse();
}

/** Unified-style hunks with `context` lines around each change. */
export function formatHunks(ops, context = 2) {
  const lines = [];
  let last = -Infinity;
  ops.forEach((op, i) => {
    if (op[0] === " ") return;
    const from = Math.max(i - context, last + 1, 0);
    if (from > last + 1 && lines.length) lines.push("@@");
    for (let j = from; j < i; j++) lines.push(`${ops[j][0]} ${ops[j][1]}`);
    lines.push(`${op[0]} ${op[1]}`);
    let end = i;
    for (let j = i + 1; j <= Math.min(i + context, ops.length - 1) && ops[j][0] === " "; j++) {
      lines.push(`  ${ops[j][1]}`);
      end = j;
    }
    last = end;
  });
  return lines;
}

function docxFiles(dir) {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".docx")).sort() : [];
}

/** Names of zip parts whose bytes differ (or exist on one side only). */
async function differingParts(beforeBuf, afterBuf) {
  const [a, b] = await Promise.all([JSZip.loadAsync(beforeBuf), JSZip.loadAsync(afterBuf)]);
  const names = [...new Set([...Object.keys(a.files), ...Object.keys(b.files)])].filter((n) => !n.endsWith("/")).sort();
  const out = [];
  for (const n of names) {
    if (!a.files[n] || !b.files[n]) out.push(n);
    else if (Buffer.compare(await a.files[n].async("nodebuffer"), await b.files[n].async("nodebuffer")) !== 0) out.push(n);
  }
  return out;
}

export async function comparePair(beforeFile, afterFile) {
  const [beforeBuf, afterBuf] = [readFileSync(beforeFile), readFileSync(afterFile)];
  const [a, b] = await Promise.all([docxOutline(beforeBuf), docxOutline(afterBuf)]);
  const parts = await differingParts(beforeBuf, afterBuf);
  const xmlIdentical = a.documentXml === b.documentXml;
  const ops = xmlIdentical ? [] : diffLines(a.lines, b.lines);
  const added = ops.filter((o) => o[0] === "+").length;
  const removed = ops.filter((o) => o[0] === "-").length;
  return { xmlIdentical, parts, added, removed, hunks: added || removed ? formatHunks(ops) : [] };
}

export async function compareRuns({ before, after, map = null }) {
  const pairs = [];
  if (map) {
    for (const [b, a] of Object.entries(map)) pairs.push([b, path.join(before, b), path.join(after, a)]);
  } else {
    const sub = (d) => readdirSync(d).filter((f) => statSync(path.join(d, f)).isDirectory()).sort();
    const modes = sub(before).filter((m) => sub(after).includes(m));
    const scopes = modes.length ? modes : ["."];
    for (const scope of scopes) {
      const names = [...new Set([...docxFiles(path.join(before, scope)), ...docxFiles(path.join(after, scope))])].sort();
      for (const n of names) pairs.push([path.join(scope, n), path.join(before, scope, n), path.join(after, scope, n)]);
    }
  }
  const results = [];
  for (const [name, bf, af] of pairs) {
    if (!existsSync(bf) || !existsSync(af)) {
      results.push({ name, missing: !existsSync(bf) ? "before" : "after" });
      continue;
    }
    results.push({ name, ...(await comparePair(bf, af)) });
  }
  return results;
}

/** Programme-level counts from each run's manifest, when both are bench runs. */
function programmeLevelSection(before, after) {
  const read = (dir) => {
    const file = path.join(dir, "manifest.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  };
  const [a, b] = [read(before), read(after)];
  if (!a || !b) return [];
  const lines = [
    "## Programme level",
    "",
    "| Run | Mode | Stored as All Subprogrammes | No subprogramme or component | Addition with no subprogramme key | Named rule |",
    "|---|---|---:|---:|---:|---|",
  ];
  for (const [label, m] of [["before", a], ["after", b]])
    for (const [mode, v] of Object.entries(m.modes)) {
      if (!v.programmeLevel) {
        lines.push(`| ${label} | ${mode} | | | | not counted by this bench version |`);
        continue;
      }
      const t = v.programmeLevel.totals;
      lines.push(
        `| ${label} | ${mode} | ${t["stored as All Subprogrammes"]} | ${t["no subprogramme or component"]} | ${t["addition with no subprogramme key"] ?? ""} | ${v.programmeLevel.ruleInRevision ? "applied" : "absent"} |`,
      );
    }
  return [...lines, ""];
}

export function reportMarkdown(results, { before, after }) {
  const changed = results.filter((r) => r.missing || r.parts.length);
  const lines = [
    `# Word export comparison`,
    ``,
    `- Before: \`${before}\``,
    `- After: \`${after}\``,
    `- Files compared: ${results.length}; every part identical: ${results.filter((r) => !r.missing && !r.parts.length).length}; changed or missing: ${changed.length}`,
    ``,
    `| File | document.xml | Other parts that differ | Outline lines removed | added |`,
    `|---|---|---|---:|---:|`,
    ...results.map((r) =>
      r.missing
        ? `| ${r.name} | missing ${r.missing} | | | |`
        : `| ${r.name} | ${r.xmlIdentical ? "identical" : "differs"} | ${r.parts.filter((p) => p !== "word/document.xml").join(", ") || "none"} | ${r.removed} | ${r.added} |`,
    ),
    ``,
    ...programmeLevelSection(before, after),
  ];
  for (const r of changed.filter((r) => !r.missing && !r.xmlIdentical)) {
    lines.push(`## ${r.name}`, "", r.hunks.length ? "```diff" : "", ...r.hunks, r.hunks.length ? "```" : "(document.xml differs; outline identical: the change is in markup the outline does not show)", "");
  }
  return lines.join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: { before: { type: "string" }, after: { type: "string" }, report: { type: "string" }, map: { type: "string" } },
  });
  for (const k of ["before", "after", "report"]) if (!values[k]) throw new Error(`--${k} is required`);
  const map = values.map ? JSON.parse(readFileSync(values.map, "utf8")) : null;
  const results = await compareRuns({ before: values.before, after: values.after, map });
  mkdirSync(path.dirname(path.resolve(values.report)), { recursive: true });
  writeFileSync(values.report, reportMarkdown(results, values) + "\n");
  const changed = results.filter((r) => r.missing || r.parts.length).length;
  console.log(`${results.length} files compared; ${changed} changed or missing; report ${values.report}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
