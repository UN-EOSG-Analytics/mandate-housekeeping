import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { deploymentEnvironment, type DeploymentEnvironment } from "./environment";
import {
  markDownloadName,
  STAGING_DOCUMENT_TITLE,
  stagingDocumentLine,
} from "./marks";

/**
 * The one place a server download is named and sent. Every export route
 * calls it, so the staging marks cannot be missed by a route. In production
 * the body is the export's own buffer and the headers are exactly the
 * routes' former ones; nothing is transformed.
 */

export type DownloadFormat = "docx" | "xlsx" | "csv";

const FORMATS: readonly DownloadFormat[] = ["docx", "xlsx", "csv"];

/** A format no transform knows is refused, never sent unmarked. */
export function parseDownloadFormat(format: string): DownloadFormat {
  if (!(FORMATS as readonly string[]).includes(format)) {
    throw new Error(`Download format ${JSON.stringify(format)} is not known`);
  }
  return format as DownloadFormat;
}

export async function downloadResponse(
  buffer: Buffer,
  options: { contentType: string; fileName: string; format: string },
): Promise<NextResponse> {
  const env = deploymentEnvironment();
  const format = parseDownloadFormat(options.format);
  const body = MARK_INSIDE_FILES[env]
    ? await markExportFile(format, buffer, new Date())
    : buffer;
  return new NextResponse(new Uint8Array(body), {
    headers: {
      "Content-Type": options.contentType,
      "Content-Disposition": `attachment; filename="${markDownloadName(env, options.fileName)}"`,
    },
  });
}

const MARK_INSIDE_FILES: Record<DeploymentEnvironment, boolean> = {
  production: false,
  staging: true,
};

/**
 * Every format has an entry, so a new one cannot pass unmarked without the
 * compiler saying so. CSV is marked by its name only: a line inside would
 * change the shape of the data for whatever reads it.
 */
const TRANSFORMS: Record<
  DownloadFormat,
  (buffer: Buffer, line: string) => Promise<Buffer>
> = {
  docx: markDocx,
  xlsx: markXlsx,
  csv: async (buffer) => buffer,
};

export function markExportFile(
  format: DownloadFormat,
  buffer: Buffer,
  exportedAt: Date,
): Promise<Buffer> {
  return TRANSFORMS[format](buffer, stagingDocumentLine(exportedAt));
}

// ---------------------------------------------------------------------------
// Word: a page header of every kind on every section.
//
// Which header a page shows is not the section's alone. With
// <w:evenAndOddHeaders/> in settings.xml (the export's template has it) Word
// and LibreOffice show the "default" header on odd pages only and the "even"
// one on even pages; with <w:titlePg/> in a section, its first page shows the
// "first" header. A kind a section does not reference is inherited from the
// previous section, and the first section has none to inherit. So every
// section references all three kinds, each its own part with the same line:
// the mark then appears on every page whatever the settings, the section
// breaks or the title-page flags.

const HEADERS = [
  { type: "default", part: "header-staging.xml", relId: "rIdStagingHeader" },
  { type: "even", part: "header-staging-even.xml", relId: "rIdStagingHeaderEven" },
  { type: "first", part: "header-staging-first.xml", relId: "rIdStagingHeaderFirst" },
] as const;
const HEADER_REL_TYPE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/header";
const HEADER_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml";
const AMBER = "FBBF24";

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function readPart(zip: JSZip, name: string): Promise<string> {
  const file = zip.file(name);
  if (!file) throw new Error(`Staging mark: the Word file has no ${name}`);
  return file.async("string");
}

async function markDocx(buffer: Buffer, line: string): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer);
  const document = await readPart(zip, "word/document.xml");
  const rels = await readPart(zip, "word/_rels/document.xml.rels");
  const types = await readPart(zip, "[Content_Types].xml");

  if (document.includes("<w:headerReference")) {
    throw new Error("Staging mark: the Word file already has a page header");
  }
  if (!/<w:document\b[^>]*\sxmlns:r=/.test(document)) {
    throw new Error("Staging mark: word/document.xml does not declare r:");
  }
  if (
    HEADERS.some(
      (h) => rels.includes(`Id="${h.relId}"`) || zip.file(`word/${h.part}`),
    )
  ) {
    throw new Error("Staging mark: the Word file is already marked");
  }

  const reference = HEADERS.map(
    (h) => `<w:headerReference w:type="${h.type}" r:id="${h.relId}"/>`,
  ).join("");
  let sections = 0;
  // Every section, including those closed by a paragraph's sectPr, shows the
  // header; headerReference is the first child of sectPr in the schema.
  const marked = document.replace(
    /<w:sectPr(\s[^>]*?)?(\/?)>/g,
    (_match, attributes: string | undefined, selfClosing: string) => {
      sections++;
      const open = `<w:sectPr${attributes ?? ""}>`;
      return selfClosing ? `${open}${reference}</w:sectPr>` : open + reference;
    },
  );
  if (sections === 0) {
    throw new Error("Staging mark: word/document.xml has no section");
  }

  const header =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="${AMBER}"/><w:jc w:val="center"/></w:pPr>` +
    `<w:r><w:rPr><w:b/><w:color w:val="000000"/></w:rPr><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>` +
    `</w:hdr>`;

  if (!rels.includes("</Relationships>") || !types.includes("</Types>")) {
    throw new Error("Staging mark: the Word file's package parts are malformed");
  }
  zip.file("word/document.xml", marked);
  for (const h of HEADERS) zip.file(`word/${h.part}`, header);
  zip.file(
    "word/_rels/document.xml.rels",
    rels.replace(
      "</Relationships>",
      HEADERS.map(
        (h) =>
          `  <Relationship Id="${h.relId}" Type="${HEADER_REL_TYPE}" Target="${h.part}"/>\n`,
      ).join("") + "</Relationships>",
    ),
  );
  zip.file(
    "[Content_Types].xml",
    types.replace(
      "</Types>",
      HEADERS.map(
        (h) =>
          `<Override PartName="/word/${h.part}" ContentType="${HEADER_CONTENT_TYPE}"/>`,
      ).join("") + "</Types>",
    ),
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

// ---------------------------------------------------------------------------
// Excel: a line at the top of the Cover sheet, and on every sheet a printed
// header and footer and an amber tab.

/** Excel's width of a column with none set, in its character units. */
const EXCEL_DEFAULT_COLUMN_WIDTH = 8.43;
/**
 * Width units one character of the line takes in bold 12 point, against the
 * 11 point digit the units are measured in. Deliberately generous: a row a
 * little tall is harmless, a line cut off is not.
 */
const EXCEL_BOLD_12_CHAR = 1.15;
/** Points per wrapped line of 12 point text, and the row's margin. */
const EXCEL_LINE_HEIGHT = 16;
const EXCEL_ROW_PADDING = 4;

async function markXlsx(buffer: Buffer, line: string): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  // ExcelJS's types name an older Buffer; the bytes are what it reads.
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const cover = workbook.getWorksheet("Cover");
  if (!cover) {
    throw new Error("Staging mark: the workbook has no Cover sheet");
  }
  cover.spliceRows(1, 0, [line]);
  // The line spans the Cover's used columns as one merged cell, wrapped, so
  // the amber covers the whole line and the text never runs past it into
  // unfilled cells. A fill on each cell without a merge would leave the text
  // overflowing beyond the last used column whenever it is the wider. Excel
  // does not fit a row's height to a merged cell, so the height is set here
  // from the line's length and the columns' widths.
  const last = Math.max(1, cover.columnCount);
  if (last > 1) cover.mergeCells(1, 1, 1, last);
  const cell = cover.getCell(1, 1);
  cell.font = { bold: true, size: 12 };
  cell.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: `FF${AMBER}` },
  };
  cell.alignment = { wrapText: true, vertical: "middle" };
  let width = 0;
  for (let c = 1; c <= last; c++) {
    width += cover.getColumn(c).width ?? EXCEL_DEFAULT_COLUMN_WIDTH;
  }
  const lines = Math.ceil((line.length * EXCEL_BOLD_12_CHAR) / width);
  cover.getRow(1).height = EXCEL_LINE_HEIGHT * lines + EXCEL_ROW_PADDING;
  // Excel (16.0, observed 17 Dec 2026) reads a custom row height at two
  // thirds of its value on a sheet with no <sheetViews>, which is how ExcelJS
  // writes a sheet whose views were never set, so the line would be cut off.
  // A plain view is what Excel assumes for such a sheet anyway. A loaded
  // sheet with none has views null, whatever ExcelJS's types say.
  if ((cover.views ?? []).length === 0) cover.views = [{ state: "normal" }];
  // In a header or footer "&" starts a code; the line has none, but a
  // literal ampersand would print as "&&". Every kind of printed header and
  // footer carries it, as in Word, so no page prints unmarked whatever the
  // sheet's odd-and-even or first-page settings.
  const printed = `&C${line.replace(/&/g, "&&")}`;
  workbook.eachSheet((sheet) => {
    // A loaded sheet with no header or footer has headerFooter null, and
    // properties may lack fields; both are replaced whole, keeping the rest.
    sheet.headerFooter = {
      ...(sheet.headerFooter ?? {}),
      oddHeader: printed,
      oddFooter: printed,
      evenHeader: printed,
      evenFooter: printed,
      firstHeader: printed,
      firstFooter: printed,
    };
    sheet.properties = {
      ...sheet.properties,
      tabColor: { argb: `FF${AMBER}` },
    };
  });
  workbook.title = STAGING_DOCUMENT_TITLE;
  workbook.subject = line;
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
