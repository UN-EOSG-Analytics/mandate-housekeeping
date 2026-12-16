# Word export bench

Runs the Word export (`src/features/mandates/services/export/export-docx.ts`)
offline, on captured query results instead of the database, for every entity,
and compares two runs file by file. It shows every change a code change makes
to every entity's export before the change is merged.

## How it works

The export reads the database through five queries: the cycle's citations,
document metadata for their symbols, the latest decision per track, entity
full names and bracket titles. A capture is the result of those queries, one
CSV per query, each row as JSON in a single `row_json` column so that NULLs,
types and nested JSON survive. `fixture-db.mjs` stands in for
`src/lib/db/db.ts` and answers each query from the capture; an unknown query,
or a symbol the capture does not cover, throws.

`load-app-module.mjs` transpiles the application's own modules with the
TypeScript compiler, as the `verify-*` scripts do, so the code that runs is the
code that ships. Imports outside `src/` must be stubbed or allowed explicitly.
With `--rev`, modules and the Word template are read from that git revision,
so the export as it was at any commit can be run without a checkout.

## Files a capture needs

In one folder, for cycle `<cycle>` (`ppb2026` or `ppb2027`):

| File name ends with | Query |
|---|---|
| `_<cycle>_citations.csv` | citations of the cycle (`data-service.ts`, `fetchRecords`) |
| `_<cycle>_document-metadata.csv` | metadata for every symbol cited or named by a decision (`documents/metadata.ts`) |
| `_<cycle>_decisions.csv` | latest decision per track (`applied-state.ts`, `fetchDecisionHistories`), with a `budget_version` column |
| `_entity-full-names.csv` | `systemchart.entities` full names (`reference-data.ts`) |
| `_bracket-titles.csv` | bracket titles (`export-docx.ts`, `fetchBracketDescriptions`) |

A folder containing `SYNTHETIC.md` is marked synthetic in every manifest.

## Commands

From the repository root:

```bash
# A synthetic capture, for trying the bench without data
node scripts/word-export-bench/synthetic-fixture.mjs --out /tmp/bench/fixture

# Run the export at a revision and at the working tree
node scripts/word-export-bench/run-bench.mjs --fixtures /tmp/bench/fixture --cycle ppb2026 --out /tmp/bench/before --rev main
node scripts/word-export-bench/run-bench.mjs --fixtures /tmp/bench/fixture --cycle ppb2026 --out /tmp/bench/after

# Compare: document.xml identity and an outline diff per file
node scripts/word-export-bench/compare-runs.mjs --before /tmp/bench/before --after /tmp/bench/after --report /tmp/bench/report.md

# Tests
node --test scripts/word-export-bench/bench.test.mjs
```

`run-bench.mjs` writes, per mode (`entity`, `reviewed`), one `.docx` and one
`.outline.txt` per entity, `_ALL.docx` (the all-entities export),
`_title-variants.csv` (titles in one heading that differ only by spacing, a
hyphen inside a word or a final full stop), `_programme-level.csv`
(programme-level rows per entity by how they are stored: "All Subprogrammes",
or no subprogramme and no component), and `manifest.json` (fixture hashes,
revision, options, per entity whether a file was written, and the
programme-level counts with whether the revision applies the named rule).
The comparison report repeats those counts for both runs.
`--options <file.json>` passes export options (see `DocxExportOptions`).

To check the bench against the live site, download an export, save it beside
the run, and compare with a map from the downloaded file to the bench file:

```bash
node scripts/word-export-bench/compare-runs.mjs --before <downloads> --after <run> --map map.json --report report.md
# map.json: { "downloaded.docx": "reviewed/ENTITY.docx" }
```

A download from the site and an offline run of the same code and data are
identical in every part of the .docx (checked on downloads from both cycles
and both modes); the comparer reports any part that differs.
