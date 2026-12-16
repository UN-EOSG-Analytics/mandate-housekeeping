// Tests of the Word export bench, and of the export's grouping and options
// on the SYNTHETIC fixture. Run from the repository root:
//   node --test scripts/word-export-bench/bench.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAppLoader } from "./load-app-module.mjs";
import { createFixtureDb, loadCapture, parseCsv } from "./fixture-db.mjs";
import { docxOutline } from "./docx-outline.mjs";
import { diffLines, formatHunks, compareRuns } from "./compare-runs.mjs";
import { REPO_ROOT, runBench, loadExport } from "./run-bench.mjs";
import { SYNTHETIC_CYCLE, writeSyntheticFixture } from "./synthetic-fixture.mjs";

const fixture = writeSyntheticFixture(mkdtempSync(path.join(tmpdir(), "word-export-fixture-")));
const capture = () => loadCapture(fixture, SYNTHETIC_CYCLE);
const tmp = () => mkdtempSync(path.join(tmpdir(), "word-export-run-"));
const outline = async (buf) => (await docxOutline(buf)).lines;
const rows = (lines) => lines.filter((l) => l.startsWith("  ROW"));

test("the export cannot reach the database layer unstubbed", () => {
  const loader = createAppLoader({ repoRoot: REPO_ROOT, stubs: { "next/cache": {} } });
  assert.throws(
    () => loader.loadApp("src/features/mandates/services/export/export-docx.ts"),
    /Unexpected import .* -> src\/lib\/db\/db\.ts;/,
  );
});

test("the fixture database refuses unknown queries and capture gaps", async () => {
  const db = createFixtureDb(capture()).module;
  await assert.rejects(db.query("SELECT 1"), /0 handlers/);
  const metadataSql = readFileSync(
    path.join(REPO_ROOT, "src/features/mandates/services/documents/metadata.ts"),
    "utf8",
  ).match(/`(\s+WITH requested[\s\S]*?)`/)[1];
  await assert.rejects(db.query(metadataSql, [["NOT/A/SYMBOL/0"]]), /capture gap/);
});

test("CSV parsing keeps quoted commas, quotes and line breaks", () => {
  assert.deepEqual(parseCsv('row_json\r\n"{""a"":""x, y\nz""}"\r\n'), [["row_json"], ['{"a":"x, y\nz"}']]);
});

test("line diff reports changes at the first line and in the middle", () => {
  const ops = diffLines(["a", "b", "c", "d"], ["x", "b", "c", "e", "d"]);
  assert.deepEqual(ops.filter((o) => o[0] !== " "), [["-", "a"], ["+", "x"], ["+", "e"]]);
  assert.ok(formatHunks(ops).some((l) => l === "- a"));
});

test("a run is deterministic and the comparer sees no change", async () => {
  const a = tmp();
  const b = tmp();
  const m = await runBench({ fixtures: fixture, cycle: SYNTHETIC_CYCLE, out: a });
  await runBench({ fixtures: fixture, cycle: SYNTHETIC_CYCLE, out: b });
  assert.equal(m.synthetic, true);
  assert.deepEqual(m.queriesAnswered, ["bracket titles", "citations", "decisions", "document metadata", "entity full names"]);
  const results = await compareRuns({ before: a, after: b });
  assert.equal(results.length, 12);
  assert.ok(results.every((r) => r.xmlIdentical && r.parts.length === 0));
});

test("the outline reads the reference fascicle's chapeau and headings", async () => {
  const lines = await outline(readFileSync(path.join(REPO_ROOT, "data/references/ppb_fascicle_example.docx")));
  assert.ok(lines.some((l) => l.includes("→21.15→The list below")));
  assert.ok(lines.some((l) => l.startsWith("P[H4] General Assembly resolutions")));
});

test("decisions apply by mode: the review retains what the entity removed", async () => {
  const app = loadExport({ capture: capture(), revision: null });
  const entity = rows(await outline(await app.docx.exportEntityToDocx("SYN_ECLAC", "entity")));
  const reviewed = rows(await outline(await app.docx.exportEntityToDocx("SYN_ECLAC", "reviewed")));
  assert.ok(!entity.some((r) => r.includes("60/1<")));
  assert.ok(reviewed.some((r) => r.includes("60/1<")));
  assert.ok(reviewed.some((r) => r.includes("80/101<")) && !reviewed.some((r) => r.includes("78/138<")));
});

test("one series is one row though titles differ by a hyphen or full stop", async () => {
  const app = loadExport({ capture: capture(), revision: null });
  const oosa = rows(await outline(await app.docx.exportEntityToDocx("SYN_OOSA", "reviewed")));
  const coop = oosa.filter((r) => /co-?operation in the peaceful/.test(r));
  assert.equal(coop.length, 1);
  assert.match(coop[0], /1472 \(XIV\).*1721 \(XVI\).*2601 \(XXIV\).*79\/87.*\| International cooperation in the peaceful uses of outer space$/);
  const dppa = rows(await outline(await app.docx.exportEntityToDocx("SYN_DPPA", "reviewed")));
  assert.equal(dppa.filter((r) => r.includes("Question of Palestine")).length, 1);
});

test("title-only items and the chapeau appear only when configured", async () => {
  const app = loadExport({ capture: capture(), revision: null });
  const plain = await outline(await app.docx.exportEntityToDocx("SYN_INCB", "reviewed"));
  assert.ok(rows(plain).some((r) => r === "  ROW | Rules of Procedure of the Board | Rules of Procedure of the Board"));
  assert.ok(!plain.some((l) => l.includes("The list below")));
  const options = {
    titleOnlySymbols: ["Rules of Procedure of the Board"],
    chapeau: { text: "The list below.", paragraphNumbers: { SYN_INCB: "16.12" } },
  };
  const configured = await outline(await app.docx.exportEntityToDocx("SYN_INCB", "reviewed", options));
  assert.ok(rows(configured).includes("  ROW | [span 2] Rules of Procedure of the Board"));
  assert.ok(configured.includes("P[-] →16.12→The list below."));
});

const BASE = "db28359";
const hasBase = (() => {
  try {
    execFileSync("git", ["cat-file", "-e", `${BASE}^{commit}`], { cwd: REPO_ROOT, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

test(`against ${BASE}: every file's last section starts continuously; only title variants change rows`, { skip: !hasBase && `${BASE} not in this clone` }, async () => {
  const before = tmp();
  const after = tmp();
  await runBench({ fixtures: fixture, cycle: SYNTHETIC_CYCLE, out: before, revision: BASE });
  await runBench({ fixtures: fixture, cycle: SYNTHETIC_CYCLE, out: after });
  const rowChanges = new Set();
  for (const mode of ["entity", "reviewed"]) {
    for (const f of readdirSync(path.join(before, mode)).filter((n) => n.endsWith(".docx"))) {
      const a = await outline(readFileSync(path.join(before, mode, f)));
      const b = await outline(readFileSync(path.join(after, mode, f)));
      assert.equal(a.at(-1), "FINAL-SECTION-END cols=1 start=nextPage(default)");
      assert.equal(b.at(-1), "FINAL-SECTION-END cols=1 start=continuous");
      const changed = diffLines(a.slice(0, -1), b.slice(0, -1)).filter((o) => o[0] !== " ");
      const stray = ["P[H23] →→Legislative mandates", "P[SingleTxt] (empty)"];
      const outsideRows = changed.filter((o) => !o[1].startsWith("  ROW"));
      if (f === "SYN_UNTSO.docx" || f === "_ALL.docx")
        assert.ok(outsideRows.every((o) => o[0] === "-" && stray.includes(o[1])), `${f}: ${JSON.stringify(outsideRows)}`);
      else assert.deepEqual(outsideRows, [], `${f}: a change outside table rows`);
      if (changed.some((o) => o[1].startsWith("  ROW"))) rowChanges.add(f);
    }
  }
  assert.deepEqual([...rowChanges].sort(), ["SYN_DPPA.docx", "SYN_OOSA.docx", "_ALL.docx"]);
});

test("programme level stored with no subprogramme or component prints without a sub-heading, and is counted", async () => {
  const app = loadExport({ capture: capture(), revision: null });
  const lines = await outline(await app.docx.exportEntityToDocx("SYN_UNTSO", "reviewed"));
  assert.ok(!lines.some((l) => l.startsWith("P[H23]")));
  assert.equal(app.docx.programmeLevelRule("Legislative mandates"), "no subprogramme or component");
  assert.equal(app.docx.programmeLevelRule("All Subprogrammes"), "stored as All Subprogrammes");
  assert.equal(app.docx.programmeLevelRule("Subprogramme 1. Politics"), null);
  const m = await runBench({ fixtures: fixture, cycle: SYNTHETIC_CYCLE, out: tmp(), modes: ["reviewed"] });
  assert.deepEqual(m.modes.reviewed.programmeLevel.byEntity.SYN_UNTSO, {
    "stored as All Subprogrammes": 0,
    "no subprogramme or component": 2,
    "addition with no subprogramme key": 0,
  });
  assert.equal(app.docx.programmeLevelRule(null), "addition with no subprogramme key");
  assert.equal(m.modes.reviewed.programmeLevel.ruleInRevision, true);
});
