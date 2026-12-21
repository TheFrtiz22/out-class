import { deflateRawSync } from "node:zlib"

/**
 * Minimal Excel (.xlsx) writer for club exports. A table sheet has a bold, lightly filled, frozen header
 * row with a filter, a width per column, wrapped text where a column asks for it, text as inline
 * strings, numbers as numbers and dates as real dates. A notes sheet (the Summary) is plain rows with
 * a title and section headings. No formulas are ever written, so a cell that starts with = + - @
 * stays text (no apostrophe needed, unlike CSV). Written here instead of adding a dependency: an
 * .xlsx file is a ZIP of a few XML files (ECMA-376), and Node has the compression built in.
 */
/** A Date is written as a date serial; only its UTC fields are read (Excel has no time zones). */
export type WorkbookCell = string | number | Date | null | undefined
/** `width` in characters; `wrap` wraps long text; `format` says how a Date in the column is shown. */
export type WorkbookColumn = { width?: number; wrap?: boolean; format?: "date" | "dateTime" }
export type WorkbookSheet = {
  name: string; rows: WorkbookCell[][]; columns?: WorkbookColumn[]
  /** A table's header row. Leave out for a notes sheet. */
  header?: string[]
  /** Notes sheet only: the row holding the title, and the rows styled as section headings. */
  titleRow?: number; headingRows?: number[]
}

/** Excel's own limit for one cell. Longer text is cut and says so. */
export const XLSX_CELL_LIMIT = 32767
const TRUNCATED = "… [cut: longer than Excel allows; open it in OutClass]"
// Cell styles (cellXfs in styles.xml), by index.
const STYLE = { body: 0, header: 1, date: 2, dateTime: 3, wrap: 4, title: 5 } as const

// XML 1.0 forbids most control characters; a stray one would make Excel refuse the file.
const invalidXml = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g
const xml = (value: string) => value.replace(invalidXml, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

function cellText(value: string) {
  return value.length > XLSX_CELL_LIMIT ? value.slice(0, XLSX_CELL_LIMIT - TRUNCATED.length) + TRUNCATED : value
}
function columnName(index: number) {
  let name = ""
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name
  return name
}
/** Days since Excel's day zero (Dec 30, 1899), with the time of day as the fraction. */
export const excelSerial = (value: Date) => Math.round((value.getTime() / 86400000 + 25569) * 1e10) / 1e10
function cell(ref: string, value: WorkbookCell, style: number, dateStyle: number = STYLE.date) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? `<c r="${ref}" s="${dateStyle}"><v>${excelSerial(value)}</v></c>` : ""
  const s = style ? ` s="${style}"` : ""
  if (typeof value === "number" && Number.isFinite(value)) return `<c r="${ref}"${s}><v>${value}</v></c>`
  const text = value == null ? "" : String(value)
  if (!text) return ""
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${xml(cellText(text))}</t></is></c>`
}
function sheetXml(sheet: WorkbookSheet) {
  const table = !!sheet.header
  const all = sheet.header ? [sheet.header, ...sheet.rows] : sheet.rows
  const width = Math.max(1, ...all.map(row => row.length), sheet.columns?.length ?? 0)
  const rows = all.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => {
    const column = sheet.columns?.[c]
    const style = table ? (r === 0 ? STYLE.header : column?.wrap ? STYLE.wrap : STYLE.body)
      : r === sheet.titleRow ? STYLE.title : sheet.headingRows?.includes(r) ? STYLE.header : STYLE.body
    return cell(`${columnName(c)}${r + 1}`, value, style, column?.format === "dateTime" ? STYLE.dateTime : STYLE.date)
  }).join("")}</row>`).join("")
  const cols = sheet.columns?.length ? `<cols>${sheet.columns.map((column, c) =>
    `<col min="${c + 1}" max="${c + 1}" width="${Math.min(255, Math.max(1, column.width ?? 12))}" customWidth="1"/>`).join("")}</cols>` : ""
  const range = `A1:${columnName(width - 1)}${Math.max(1, all.length)}`
  const view = table ? `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>` : ""
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="${range}"/><sheetViews><sheetView workbookViewId="0">${view}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${rows}</sheetData>${table ? `<autoFilter ref="${range}"/>` : ""}</worksheet>`
}

/** Sheet names: at most 31 characters, none of : \ / ? * [ ], unique ignoring case. */
export function sheetNames(names: string[]) {
  const used = new Set<string>()
  return names.map(raw => {
    const base = (raw.replace(/[:\\/?*[\]]/g, " ").replace(/\s+/g, " ").trim() || "Sheet").slice(0, 31)
    let name = base
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 31 - ` (${n})`.length)} (${n})`
    used.add(name.toLowerCase())
    return name
  })
}

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
function crc32(data: Uint8Array) { let c = 0xffffffff; for (const byte of data) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }

/** A ZIP archive (deflate, no ZIP64: exports stay far below 4 GB). */
function zip(files: { name: string; data: Uint8Array }[]) {
  const parts: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8"), packed = deflateRawSync(file.data), crc = crc32(file.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8)
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(file.data.length, 22)
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8); entry.writeUInt16LE(8, 10)
    entry.writeUInt32LE(0, 12); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(file.data.length, 24)
    entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42)
    parts.push(local, name, packed); central.push(entry, name)
    offset += local.length + name.length + packed.length
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, directory, end])
}

export function buildWorkbook(sheets: WorkbookSheet[]): Buffer {
  if (!sheets.length) throw new Error("A workbook needs at least one sheet")
  const names = sheetNames(sheets.map(s => s.name))
  const text = (s: string) => new Uint8Array(Buffer.from(s, "utf8"))
  const files = [
    { name: "[Content_Types].xml", data: text(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`) },
    { name: "_rels/.rels", data: text(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`) },
    { name: "xl/workbook.xml", data: text(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${names.map((name, i) => `<sheet name="${xml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`) },
    { name: "xl/_rels/workbook.xml.rels", data: text(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`) },
    { name: "xl/styles.xml", data: text(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm"/></numFmts><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8EDF4"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color rgb="FF9AA5B5"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="6"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`) },
    ...sheets.map((sheet, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: text(sheetXml(sheet)) })),
  ]
  return zip(files)
}
