import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { deploymentEnvironment, type DeploymentEnvironment } from "./environment";
import { markDownloadName, stagingDocumentLine } from "./marks";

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
// Word: a page header on every section.

const HEADER_PART = "word/header-staging.xml";
const HEADER_REL_ID = "rIdStagingHeader";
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
  if (rels.includes(`Id="${HEADER_REL_ID}"`) || zip.file(HEADER_PART)) {
    throw new Error("Staging mark: the Word file is already marked");
  }

  const reference = `<w:headerReference w:type="default" r:id="${HEADER_REL_ID}"/>`;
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
  zip.file(HEADER_PART, header);
  zip.file(
    "word/_rels/document.xml.rels",
    rels.replace(
      "</Relationships>",
      `  <Relationship Id="${HEADER_REL_ID}" Type="${HEADER_REL_TYPE}" Target="header-staging.xml"/>\n</Relationships>`,
    ),
  );
  zip.file(
    "[Content_Types].xml",
    types.replace(
      "</Types>",
      `<Override PartName="/${HEADER_PART}" ContentType="${HEADER_CONTENT_TYPE}"/></Types>`,
    ),
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

// ---------------------------------------------------------------------------
// Excel: a line at the top of the Cover sheet, and on every sheet a printed
// header and footer and an amber tab.

async function markXlsx(buffer: Buffer, line: string): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  // ExcelJS's types name an older Buffer; the bytes are what it reads.
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const cover = workbook.getWorksheet("Cover");
  if (!cover) {
    throw new Error("Staging mark: the workbook has no Cover sheet");
  }
  cover.spliceRows(1, 0, [line]);
  const cell = cover.getCell("A1");
  cell.font = { bold: true, size: 12 };
  cell.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: `FF${AMBER}` },
  };
  // In a header or footer "&" starts a code; the line has none, but a
  // literal ampersand would print as "&&".
  const printed = `&C${line.replace(/&/g, "&&")}`;
  workbook.eachSheet((sheet) => {
    // A loaded sheet with no header or footer has headerFooter null, and
    // properties may lack fields; both are replaced whole, keeping the rest.
    sheet.headerFooter = {
      ...(sheet.headerFooter ?? {}),
      oddHeader: printed,
      oddFooter: printed,
    };
    sheet.properties = {
      ...sheet.properties,
      tabColor: { argb: `FF${AMBER}` },
    };
  });
  workbook.title = "STAGING COPY";
  workbook.subject = line;
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
