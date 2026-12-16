// Turns a .docx into a stable, line-per-element outline for diffing: every
// body paragraph (style, text, hyperlink targets), every table row and cell,
// and every section break with its column count and start type. Runs of the
// same paragraph are joined, so the outline changes only when what Word
// shows (or how it lays the sections out) changes.
import JSZip from "jszip";

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === "#")
      return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

/** Minimal XML parser: elements with attributes, children and text. */
export function parseXml(xml) {
  const root = { name: "#root", attrs: {}, children: [] };
  const stack = [root];
  const re = /<\?[^>]*\?>|<!--[\s\S]*?-->|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[5] !== undefined) {
      stack.at(-1).children.push({ text: decode(m[5]) });
      continue;
    }
    if (!m[2]) continue;
    if (m[1]) {
      const open = stack.pop();
      if (open.name !== m[2]) throw new Error(`XML: </${m[2]}> closes <${open.name}>`);
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
      attrs[a[1]] = decode(a[2] ?? a[3]);
    const el = { name: m[2], attrs, children: [] };
    stack.at(-1).children.push(el);
    if (!m[4]) stack.push(el);
  }
  if (stack.length !== 1) throw new Error(`XML: unclosed <${stack.at(-1).name}>`);
  return root;
}

const kids = (el, name) => (el.children ?? []).filter((c) => c.name === name);
const kid = (el, name) => kids(el, name)[0];

function* walk(el) {
  for (const c of el.children ?? []) {
    yield c;
    yield* walk(c);
  }
}

function sectionLine(sectPr) {
  const cols = kid(sectPr, "w:cols");
  const type = kid(sectPr, "w:type");
  const num = cols?.attrs["w:num"] ?? "1";
  return `SECTION-END cols=${num} start=${type?.attrs["w:val"] ?? "nextPage(default)"}`;
}

/** Text of a paragraph, with tabs as "→" and each hyperlink as text<target>. */
function paragraphText(p, rels) {
  let out = "";
  const visit = (el) => {
    for (const c of el.children ?? []) {
      if (c.text !== undefined) continue;
      if (c.name === "w:pPr") continue;
      if (c.name === "w:hyperlink") {
        const target = rels.get(c.attrs["r:id"]) ?? c.attrs["w:anchor"] ?? "?";
        let inner = "";
        for (const t of walk(c)) {
          if (t.name === "w:t") inner += t.children.map((x) => x.text ?? "").join("");
          if (t.name === "w:tab") inner += "→";
        }
        out += `${inner}<${target}>`;
        continue;
      }
      if (c.name === "w:t") out += c.children.map((x) => x.text ?? "").join("");
      else if (c.name === "w:tab") out += "→";
      else if (c.name === "w:br") out += "↵";
      else visit(c);
    }
  };
  visit(p);
  return out;
}

function paragraphLines(p, rels, indent) {
  const pPr = kid(p, "w:pPr");
  const style = pPr ? kid(pPr, "w:pStyle")?.attrs["w:val"] : undefined;
  const numbered = pPr && kid(pPr, "w:numPr") ? " numbered" : "";
  const text = paragraphText(p, rels);
  const lines = [`${indent}P[${style ?? "-"}${numbered}] ${text === "" ? "(empty)" : text}`];
  const sectPr = pPr && kid(pPr, "w:sectPr");
  if (sectPr) lines.push(`${indent}${sectionLine(sectPr)}`);
  return lines;
}

function tableLines(tbl, rels) {
  const grid = kid(tbl, "w:tblGrid");
  const lines = [`TABLE grid=${grid ? kids(grid, "w:gridCol").length : "?"}`];
  for (const tr of kids(tbl, "w:tr")) {
    const cells = kids(tr, "w:tc").map((tc) => {
      const span = kid(kid(tc, "w:tcPr") ?? {}, "w:gridSpan")?.attrs["w:val"];
      const text = kids(tc, "w:p").map((p) => paragraphText(p, rels)).join(" ↵ ");
      return `${span ? `[span ${span}] ` : ""}${text}`;
    });
    lines.push(`  ROW | ${cells.join(" | ")}`);
  }
  return lines;
}

/** Outline lines for a .docx buffer. */
export async function docxOutline(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const documentXml = await zip.file("word/document.xml").async("string");
  const relsFile = zip.file("word/_rels/document.xml.rels");
  const rels = new Map();
  if (relsFile) {
    const relsXml = parseXml(await relsFile.async("string"));
    for (const r of walk(relsXml))
      if (r.name === "Relationship") rels.set(r.attrs.Id, r.attrs.Target);
  }
  const doc = parseXml(documentXml);
  const body = kid(kid(doc, "w:document"), "w:body");
  const lines = [];
  for (const el of body.children) {
    if (el.name === "w:p") lines.push(...paragraphLines(el, rels, ""));
    else if (el.name === "w:tbl") lines.push(...tableLines(el, rels));
    else if (el.name === "w:sectPr") lines.push(`FINAL-${sectionLine(el)}`);
    else if (el.name) lines.push(`OTHER ${el.name}`);
  }
  return { lines, documentXml };
}
