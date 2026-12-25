import zlib from 'node:zlib';
import * as xlsx from 'xlsx';
import { getZonedDateTimeParts } from './followUpSchedule.js';

export const ALL_LEADS_SHEET_NAME = 'All Leads';
export const ALL_LEADS_TIMEZONE = 'Asia/Kolkata';

export const ALL_LEADS_HEADERS: readonly string[] = [
  'Sr. No.',
  'Lead ID',
  'Lead Name',
  'Mobile Number',
  'Email Address',
  'Lead Source',
  'Interested Project',
  'Requirement / Specification',
  'Minimum Budget',
  'Maximum Budget',
  'Preferred Location',
  'Created By',
  'Created Date & Time',
  'Assigned Agent',
  'Assigned By',
  'Team Leader',
  'Reporting Manager',
  'Current Stage',
  'Lead Status',
  'Lead Creation Remark',
  'Latest Follow-up Outcome',
  'Latest Follow-up Remark',
  'Last Follow-up Date & Time',
  'Next Follow-up Date & Time',
  'Total Follow-up Count',
  'Meeting Status',
  'Site Visit Status',
  'Rejection / Deal Lost Reason',
  'Last Updated By',
  'Last Updated Date & Time',
] as const;

export type LeadExportStatus =
  | 'ACTIVE'
  | 'PENDING'
  | 'REJECTED'
  | 'DEAL LOST'
  | 'DEAL DONE'
  | 'INACTIVE'
  | 'DNC'
  | 'JUNK'
  | 'BOOKED OUTSIDE';

export interface AllLeadsExcelRow {
  srNo: number;
  leadId: string;
  leadName: string;
  mobileNumber: string;
  emailAddress: string;
  leadSource: string;
  interestedProject: string;
  requirement: string;
  minimumBudget: number | null;
  maximumBudget: number | null;
  preferredLocation: string;
  createdBy: string;
  createdAt: Date | null;
  assignedAgent: string;
  assignedBy: string;
  teamLeader: string;
  reportingManager: string;
  currentStage: string;
  leadStatus: LeadExportStatus;
  leadCreationRemark: string;
  latestFollowUpOutcome: string;
  latestFollowUpRemark: string;
  lastFollowUpAt: Date | null;
  nextFollowUpAt: Date | null;
  totalFollowUpCount: number;
  meetingStatus: string;
  siteVisitStatus: string;
  rejectionReason: string;
  lastUpdatedBy: string;
  lastUpdatedAt: Date | null;
}

/**
 * Neutralizes spreadsheet formula injection for exported text cells.
 * When `isMobile` is true, explicit text cells keep valid phone characters (including leading '+')
 * without adding a visible apostrophe, while still guarding against formula starters ('=', '@', etc.).
 */
export function sanitizeExcelText(
  rawValue: unknown,
  options?: { isMobile?: boolean },
): string {
  if (rawValue === null || rawValue === undefined) return '';
  const str = String(rawValue);
  if (!str) return '';

  // Remove illegal XML 1.0 control chars (preserve \n and \t handling safely)
  const xmlSafe = str.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  const trimmedStart = xmlSafe.trimStart();
  if (!trimmedStart) return '';

  if (options?.isMobile) {
    // Valid international numbers like "+919876543210" stored in explicit text cells (t="s")
    // are safe in Excel and must NOT be prefixed with "'" (which would alter the displayed number).
    if (/^\+?[\d\s\-()•X*]+$/i.test(xmlSafe)) {
      return xmlSafe;
    }
    if (/^[=+\-@\t\r]/.test(trimmedStart)) {
      return `'${xmlSafe}`;
    }
    return xmlSafe;
  }

  if (/^[=+\-@\t\r]/.test(trimmedStart)) {
    return `'${xmlSafe}`;
  }
  return xmlSafe;
}

/**
 * Converts a UTC Date (or ISO string) into an Excel serial date representing the
 * exact wall-clock date & time in Asia/Kolkata timezone (Excel dates carry no timezone).
 */
export function dateToIstExcelSerial(
  value: Date | string | null | undefined,
  timeZone: string = ALL_LEADS_TIMEZONE,
): number | null {
  if (!value) return null;
  const dt = value instanceof Date ? value : new Date(value);
  if (isNaN(dt.getTime())) return null;

  const p = getZonedDateTimeParts(dt, timeZone);
  const pseudoUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
  // Excel epoch offset (1899-12-30 -> 1970-01-01 = 25569 days)
  return pseudoUtcMs / 86_400_000 + 25_569;
}

/**
 * Formats an IST filename date stamp as DD-MM-YYYY.
 */
export function formatIstFilenameDate(now: Date = new Date()): string {
  const p = getZonedDateTimeParts(now, ALL_LEADS_TIMEZONE);
  const dd = String(p.day).padStart(2, '0');
  const mm = String(p.month).padStart(2, '0');
  return `${dd}-${mm}-${p.year}`;
}

export function buildAllLeadsFilename(now: Date = new Date()): string {
  return `Neuways_All_Leads_${formatIstFilenameDate(now)}.xlsx`;
}

// Column widths tailored to each of the 30 columns in exact order
const COLUMN_WIDTHS: number[] = [
  8,  // 01. Sr. No.
  26, // 02. Lead ID
  24, // 03. Lead Name
  19, // 04. Mobile Number
  28, // 05. Email Address
  18, // 06. Lead Source
  24, // 07. Interested Project
  30, // 08. Requirement / Specification
  16, // 09. Minimum Budget
  16, // 10. Maximum Budget
  22, // 11. Preferred Location
  20, // 12. Created By
  23, // 13. Created Date & Time
  22, // 14. Assigned Agent
  22, // 15. Assigned By
  20, // 16. Team Leader
  20, // 17. Reporting Manager
  22, // 18. Current Stage
  16, // 19. Lead Status
  42, // 20. Lead Creation Remark
  24, // 21. Latest Follow-up Outcome
  42, // 22. Latest Follow-up Remark
  23, // 23. Last Follow-up Date & Time
  23, // 24. Next Follow-up Date & Time
  14, // 25. Total Follow-up Count
  26, // 26. Meeting Status
  26, // 27. Site Visit Status
  30, // 28. Rejection / Deal Lost Reason
  20, // 29. Last Updated By
  23, // 30. Last Updated Date & Time
];

const WRAP_COLS = new Set<string>(['H', 'T', 'V', 'Z', 'AA', 'AB']);
const CENTER_COLS = new Set<string>(['A', 'S', 'Y']);
const TEXT_FORMAT_COLS = new Set<string>(['B', 'D']);
const CURRENCY_COLS = new Set<string>(['I', 'J']);
const DATETIME_COLS = new Set<string>(['M', 'W', 'X', 'AD']);

// ---------------------------------------------------------------------------
// Minimal zero-dependency ZIP post-processor (for styles.xml & freeze panes)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  nameBuf: Buffer;
  method: number;
  compressed: Buffer;
  uncompressedSize: number;
  crc: number;
  modTime: number;
  modDate: number;
  externalAttrs: number;
}

export function readZipEntries(zipBuf: Buffer): ZipEntry[] {
  // Locate End of Central Directory (signature 0x06054b50)
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid XLSX archive: End of Central Directory not found.');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const entries: ZipEntry[] = [];

  for (let i = 0; i < totalEntries; i += 1) {
    if (zipBuf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error('Invalid XLSX archive: Corrupt Central Directory header.');
    }
    const method = zipBuf.readUInt16LE(cdOffset + 10);
    const modTime = zipBuf.readUInt16LE(cdOffset + 12);
    const modDate = zipBuf.readUInt16LE(cdOffset + 14);
    const crc = zipBuf.readUInt32LE(cdOffset + 16);
    const compressedSize = zipBuf.readUInt32LE(cdOffset + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cdOffset + 24);
    const nameLen = zipBuf.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuf.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuf.readUInt16LE(cdOffset + 32);
    const externalAttrs = zipBuf.readUInt32LE(cdOffset + 38);
    const localHeaderOffset = zipBuf.readUInt32LE(cdOffset + 42);

    const nameBuf = zipBuf.subarray(cdOffset + 46, cdOffset + 46 + nameLen);
    const name = nameBuf.toString('utf8');

    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressed = zipBuf.subarray(dataOffset, dataOffset + compressedSize);

    entries.push({
      name,
      nameBuf: Buffer.from(nameBuf),
      method,
      compressed: Buffer.from(compressed),
      uncompressedSize,
      crc,
      modTime,
      modDate,
      externalAttrs,
    });

    cdOffset += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

export function writeZipEntries(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags (no data descriptor)
    localHeader.writeUInt16LE(entry.method, 8);
    localHeader.writeUInt16LE(entry.modTime, 10);
    localHeader.writeUInt16LE(entry.modDate, 12);
    localHeader.writeUInt32LE(entry.crc >>> 0, 14);
    localHeader.writeUInt32LE(entry.compressed.length, 18);
    localHeader.writeUInt32LE(entry.uncompressedSize, 22);
    localHeader.writeUInt16LE(entry.nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, entry.nameBuf, entry.compressed);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4); // version made by
    cdHeader.writeUInt16LE(20, 6); // version needed
    cdHeader.writeUInt16LE(0, 8); // flags
    cdHeader.writeUInt16LE(entry.method, 10);
    cdHeader.writeUInt16LE(entry.modTime, 12);
    cdHeader.writeUInt16LE(entry.modDate, 14);
    cdHeader.writeUInt32LE(entry.crc >>> 0, 16);
    cdHeader.writeUInt32LE(entry.compressed.length, 20);
    cdHeader.writeUInt32LE(entry.uncompressedSize, 24);
    cdHeader.writeUInt16LE(entry.nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30); // extra len
    cdHeader.writeUInt16LE(0, 32); // comment len
    cdHeader.writeUInt16LE(0, 34); // disk start
    cdHeader.writeUInt16LE(0, 36); // internal attrs
    cdHeader.writeUInt32LE(entry.externalAttrs, 38);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, entry.nameBuf);
    offset += localHeader.length + entry.nameBuf.length + entry.compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

export function replaceZipEntryXml(entry: ZipEntry, xml: string): ZipEntry {
  const raw = Buffer.from(xml, 'utf8');
  const deflated = zlib.deflateRawSync(raw);
  return {
    ...entry,
    method: 8,
    compressed: deflated,
    uncompressedSize: raw.length,
    crc: crc32(raw),
  };
}

export function readZipEntryXml(entry: ZipEntry): string {
  if (entry.method === 0) return entry.compressed.toString('utf8');
  return zlib.inflateRawSync(entry.compressed).toString('utf8');
}

// ---------------------------------------------------------------------------
// OOXML Stylesheet Builder
// ---------------------------------------------------------------------------

interface StyleRegistry {
  xml: string;
  headerXf: number;
  textEvenXf: number;
  textOddXf: number;
  textWrapEvenXf: number;
  textWrapOddXf: number;
  centerEvenXf: number;
  centerOddXf: number;
  idMobileEvenXf: number;
  idMobileOddXf: number;
  currencyEvenXf: number;
  currencyOddXf: number;
  dateTimeEvenXf: number;
  dateTimeOddXf: number;
  intEvenXf: number;
  intOddXf: number;
  statusXf: Record<LeadExportStatus, number>;
}

function buildStylesXmlAndIndices(): StyleRegistry {
  const numFmts = [
    `<numFmt numFmtId="164" formatCode="#,##0"/>`,
    `<numFmt numFmtId="165" formatCode="dd/mm/yyyy hh:mm AM/PM"/>`,
  ];

  // Fonts
  const fonts = [
    // 0: default data
    `<font><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>`,
    // 1: header white bold
    `<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>`,
    // 2: ACTIVE dark green bold
    `<font><b/><sz val="10"/><color rgb="FF166534"/><name val="Calibri"/></font>`,
    // 3: PENDING dark orange bold
    `<font><b/><sz val="10"/><color rgb="FF9A3412"/><name val="Calibri"/></font>`,
    // 4: REJECTED / DEAL LOST dark red bold
    `<font><b/><sz val="10"/><color rgb="FF991B1B"/><name val="Calibri"/></font>`,
    // 5: DEAL DONE / DNC white bold
    `<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>`,
    // 6: INACTIVE slate bold
    `<font><b/><sz val="10"/><color rgb="FF334155"/><name val="Calibri"/></font>`,
    // 7: JUNK dark grey bold
    `<font><b/><sz val="10"/><color rgb="FF475569"/><name val="Calibri"/></font>`,
    // 8: BOOKED OUTSIDE brown bold
    `<font><b/><sz val="10"/><color rgb="FF92400E"/><name val="Calibri"/></font>`,
  ];

  // Fills (0 = none, 1 = gray125 required by OOXML spec)
  const fills = [
    `<fill><patternFill patternType="none"/></fill>`,
    `<fill><patternFill patternType="gray125"/></fill>`,
    // 2: header dark blue
    `<fill><patternFill patternType="solid"><fgColor rgb="FF1E3A5F"/><bgColor indexed="64"/></patternFill></fill>`,
    // 3: zebra odd row
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill>`,
    // 4: even row white
    `<fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/><bgColor indexed="64"/></patternFill></fill>`,
    // 5: ACTIVE light green
    `<fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/><bgColor indexed="64"/></patternFill></fill>`,
    // 6: PENDING light orange
    `<fill><patternFill patternType="solid"><fgColor rgb="FFFFEDD5"/><bgColor indexed="64"/></patternFill></fill>`,
    // 7: REJECTED / DEAL LOST light red
    `<fill><patternFill patternType="solid"><fgColor rgb="FFFEE2E2"/><bgColor indexed="64"/></patternFill></fill>`,
    // 8: DEAL DONE dark green
    `<fill><patternFill patternType="solid"><fgColor rgb="FF166534"/><bgColor indexed="64"/></patternFill></fill>`,
    // 9: INACTIVE / JUNK grey
    `<fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/><bgColor indexed="64"/></patternFill></fill>`,
    // 10: DNC dark red
    `<fill><patternFill patternType="solid"><fgColor rgb="FF991B1B"/><bgColor indexed="64"/></patternFill></fill>`,
    // 11: BOOKED OUTSIDE soft amber
    `<fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/><bgColor indexed="64"/></patternFill></fill>`,
  ];

  // Borders
  const borders = [
    // 0: none
    `<border><left/><right/><top/><bottom/><diagonal/></border>`,
    // 1: thin light grey data cell border
    `<border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>`,
    // 2: header border
    `<border><left style="thin"><color rgb="FF334D6E"/></left><right style="thin"><color rgb="FF334D6E"/></right><top style="thin"><color rgb="FF1E3A5F"/></top><bottom style="medium"><color rgb="FF0F2540"/></bottom><diagonal/></border>`,
  ];

  const cellXfs: string[] = [];
  const addXf = (xf: string): number => {
    const idx = cellXfs.length;
    cellXfs.push(xf);
    return idx;
  };

  // 0: default required base xf
  addXf(`<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`);

  const headerXf = addXf(
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>`,
  );
  const textEvenXf = addXf(
    `<xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
  );
  const textOddXf = addXf(
    `<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
  );
  const textWrapEvenXf = addXf(
    `<xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>`,
  );
  const textWrapOddXf = addXf(
    `<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>`,
  );
  const centerEvenXf = addXf(
    `<xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>`,
  );
  const centerOddXf = addXf(
    `<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>`,
  );
  const idMobileEvenXf = addXf(
    `<xf numFmtId="49" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
  );
  const idMobileOddXf = addXf(
    `<xf numFmtId="49" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
  );
  const currencyEvenXf = addXf(
    `<xf numFmtId="164" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>`,
  );
  const currencyOddXf = addXf(
    `<xf numFmtId="164" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>`,
  );
  const dateTimeEvenXf = addXf(
    `<xf numFmtId="165" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>`,
  );
  const dateTimeOddXf = addXf(
    `<xf numFmtId="165" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>`,
  );
  const intEvenXf = addXf(
    `<xf numFmtId="1" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>`,
  );
  const intOddXf = addXf(
    `<xf numFmtId="1" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>`,
  );

  const addStatusXf = (fontId: number, fillId: number): number =>
    addXf(
      `<xf numFmtId="0" fontId="${fontId}" fillId="${fillId}" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>`,
    );

  const statusXf: Record<LeadExportStatus, number> = {
    ACTIVE: addStatusXf(2, 5),
    PENDING: addStatusXf(3, 6),
    REJECTED: addStatusXf(4, 7),
    'DEAL LOST': addStatusXf(4, 7),
    'DEAL DONE': addStatusXf(5, 8),
    INACTIVE: addStatusXf(6, 9),
    DNC: addStatusXf(5, 10),
    JUNK: addStatusXf(7, 9),
    'BOOKED OUTSIDE': addStatusXf(8, 11),
  };

  const xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<numFmts count="${numFmts.length}">${numFmts.join('')}</numFmts>` +
    `<fonts count="${fonts.length}">${fonts.join('')}</fonts>` +
    `<fills count="${fills.length}">${fills.join('')}</fills>` +
    `<borders count="${borders.length}">${borders.join('')}</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="${cellXfs.length}">${cellXfs.join('')}</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `</styleSheet>`;

  return {
    xml,
    headerXf,
    textEvenXf,
    textOddXf,
    textWrapEvenXf,
    textWrapOddXf,
    centerEvenXf,
    centerOddXf,
    idMobileEvenXf,
    idMobileOddXf,
    currencyEvenXf,
    currencyOddXf,
    dateTimeEvenXf,
    dateTimeOddXf,
    intEvenXf,
    intOddXf,
    statusXf,
  };
}

function applyStylesAndFreezeToSheetXml(
  sheetXml: string,
  styles: StyleRegistry,
  statusByRowNumber: Map<number, LeadExportStatus>,
): string {
  // 1. Inject frozen header row (<sheetViews>) in valid OOXML position right after <dimension .../>
  const sheetViewsXml =
    `<sheetViews><sheetView tabSelected="1" workbookViewId="0">` +
    `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>` +
    `<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>` +
    `</sheetView></sheetViews>`;

  let updated = sheetXml;
  if (/<sheetViews[\s\S]*?<\/sheetViews>/.test(updated)) {
    updated = updated.replace(/<sheetViews[\s\S]*?<\/sheetViews>/, sheetViewsXml);
  } else if (/<dimension[^>]*\/>/.test(updated)) {
    updated = updated.replace(/(<dimension[^>]*\/>)/, `$1${sheetViewsXml}`);
  } else {
    updated = updated.replace(/(<worksheet[^>]*>)/, `$1${sheetViewsXml}`);
  }

  // 2. Increase header row height & apply comfortable default row height
  updated = updated.replace(
    /<row r="1"([^>]*?)>/,
    (_m, attrs: string) => {
      const cleaned = attrs.replace(/\s*(?:ht|customHeight)="[^"]*"/g, '');
      return `<row r="1"${cleaned} ht="28" customHeight="1">`;
    },
  );

  // 3. Apply explicit cell style index (s="...") to every cell based on row/column/status
  updated = updated.replace(
    /<c r="([A-Z]+)(\d+)"([^>]*?)(\/>|>[\s\S]*?<\/c>)/g,
    (_full, col: string, rowStr: string, rawAttrs: string, tail: string) => {
      const rowNum = Number(rowStr);
      const attrs = rawAttrs.replace(/\s*s="\d+"/, '');
      let styleIdx = styles.textEvenXf;

      if (rowNum === 1) {
        styleIdx = styles.headerXf;
      } else {
        const isOdd = rowNum % 2 === 1;
        if (col === 'S') {
          const st = statusByRowNumber.get(rowNum) || 'ACTIVE';
          styleIdx = styles.statusXf[st] ?? styles.statusXf.ACTIVE;
        } else if (TEXT_FORMAT_COLS.has(col)) {
          styleIdx = isOdd ? styles.idMobileOddXf : styles.idMobileEvenXf;
        } else if (CURRENCY_COLS.has(col)) {
          styleIdx = isOdd ? styles.currencyOddXf : styles.currencyEvenXf;
        } else if (DATETIME_COLS.has(col)) {
          // If cell is text (e.g. "Not Scheduled"), style as centered text
          if (/\bt="(?:s|str)"/.test(attrs)) {
            styleIdx = isOdd ? styles.centerOddXf : styles.centerEvenXf;
          } else {
            styleIdx = isOdd ? styles.dateTimeOddXf : styles.dateTimeEvenXf;
          }
        } else if (col === 'A' || col === 'Y') {
          styleIdx = isOdd ? styles.intOddXf : styles.intEvenXf;
        } else if (CENTER_COLS.has(col)) {
          styleIdx = isOdd ? styles.centerOddXf : styles.centerEvenXf;
        } else if (WRAP_COLS.has(col)) {
          styleIdx = isOdd ? styles.textWrapOddXf : styles.textWrapEvenXf;
        } else {
          styleIdx = isOdd ? styles.textOddXf : styles.textEvenXf;
        }
      }

      return `<c r="${col}${rowStr}" s="${styleIdx}"${attrs}${tail}`;
    },
  );

  return updated;
}

export function setTextCell(ws: xlsx.WorkSheet, addr: string, value: string): void {
  ws[addr] = { t: 's', v: value, z: '@' };
}

export function setNumberCell(ws: xlsx.WorkSheet, addr: string, value: number, z: string): void {
  ws[addr] = { t: 'n', v: value, z };
}

export function setDateTimeCell(
  ws: xlsx.WorkSheet,
  addr: string,
  value: Date | null,
  emptyLabel = '',
): void {
  const serial = dateToIstExcelSerial(value);
  if (serial === null) {
    ws[addr] = { t: 's', v: emptyLabel };
    return;
  }
  ws[addr] = { t: 'n', v: serial, z: 'dd/mm/yyyy hh:mm AM/PM' };
}

/**
 * Generates a genuinely styled, Excel-compatible .xlsx workbook containing a single
 * worksheet named "All Leads" with exact 30-column order, frozen header, auto-filter,
 * INR numeric budgets, IST Excel date cells, text-formatted Lead IDs/mobile numbers,
 * formula-injection protection, alternating row shading, and status-based colors.
 */
export function buildStyledAllLeadsWorkbook(rows: AllLeadsExcelRow[]): Buffer {
  const ws: xlsx.WorkSheet = {};
  const statusByRowNumber = new Map<number, LeadExportStatus>();

  // Header row (Row 1)
  ALL_LEADS_HEADERS.forEach((header, colIdx) => {
    const addr = xlsx.utils.encode_cell({ r: 0, c: colIdx });
    ws[addr] = { t: 's', v: header };
  });

  // Data rows (Row 2..N+1)
  rows.forEach((row, idx) => {
    const r = idx + 1;
    const excelRowNum = r + 1;
    statusByRowNumber.set(excelRowNum, row.leadStatus);

    setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 0 }), row.srNo, '0');
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 1 }), sanitizeExcelText(row.leadId));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 2 }), sanitizeExcelText(row.leadName));
    setTextCell(
      ws,
      xlsx.utils.encode_cell({ r, c: 3 }),
      sanitizeExcelText(row.mobileNumber, { isMobile: true }),
    );
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 4 }), sanitizeExcelText(row.emailAddress));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 5 }), sanitizeExcelText(row.leadSource));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 6 }), sanitizeExcelText(row.interestedProject));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 7 }), sanitizeExcelText(row.requirement));

    if (typeof row.minimumBudget === 'number' && Number.isFinite(row.minimumBudget)) {
      setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 8 }), row.minimumBudget, '#,##0');
    } else {
      ws[xlsx.utils.encode_cell({ r, c: 8 })] = { t: 's', v: '' };
    }
    if (typeof row.maximumBudget === 'number' && Number.isFinite(row.maximumBudget)) {
      setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 9 }), row.maximumBudget, '#,##0');
    } else {
      ws[xlsx.utils.encode_cell({ r, c: 9 })] = { t: 's', v: '' };
    }

    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 10 }), sanitizeExcelText(row.preferredLocation));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 11 }), sanitizeExcelText(row.createdBy));
    setDateTimeCell(ws, xlsx.utils.encode_cell({ r, c: 12 }), row.createdAt, '');
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 13 }), sanitizeExcelText(row.assignedAgent));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 14 }), sanitizeExcelText(row.assignedBy));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 15 }), sanitizeExcelText(row.teamLeader));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 16 }), sanitizeExcelText(row.reportingManager));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 17 }), sanitizeExcelText(row.currentStage));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 18 }), sanitizeExcelText(row.leadStatus));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 19 }), sanitizeExcelText(row.leadCreationRemark));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 20 }), sanitizeExcelText(row.latestFollowUpOutcome));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 21 }), sanitizeExcelText(row.latestFollowUpRemark));
    setDateTimeCell(ws, xlsx.utils.encode_cell({ r, c: 22 }), row.lastFollowUpAt, '');
    setDateTimeCell(ws, xlsx.utils.encode_cell({ r, c: 23 }), row.nextFollowUpAt, 'Not Scheduled');
    setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 24 }), row.totalFollowUpCount, '0');
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 25 }), sanitizeExcelText(row.meetingStatus));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 26 }), sanitizeExcelText(row.siteVisitStatus));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 27 }), sanitizeExcelText(row.rejectionReason));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 28 }), sanitizeExcelText(row.lastUpdatedBy));
    setDateTimeCell(ws, xlsx.utils.encode_cell({ r, c: 29 }), row.lastUpdatedAt, '');
  });

  const lastRowIdx = rows.length;
  const lastColIdx = ALL_LEADS_HEADERS.length - 1;
  ws['!ref'] = xlsx.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: lastRowIdx, c: lastColIdx },
  });
  ws['!cols'] = COLUMN_WIDTHS.map((wch) => ({ wch }));
  ws['!autofilter'] = { ref: ws['!ref'] };

  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, ALL_LEADS_SHEET_NAME);

  const rawBuffer = xlsx.write(wb, {
    type: 'buffer',
    bookType: 'xlsx',
    compression: true,
  }) as Buffer;

  // Inject professional xl/styles.xml, freeze pane, and per-cell style indices
  const styles = buildStylesXmlAndIndices();
  const entries = readZipEntries(rawBuffer).map((entry) => {
    if (entry.name === 'xl/styles.xml') {
      return replaceZipEntryXml(entry, styles.xml);
    }
    if (entry.name === 'xl/worksheets/sheet1.xml') {
      const originalXml = readZipEntryXml(entry);
      const styledXml = applyStylesAndFreezeToSheetXml(
        originalXml,
        styles,
        statusByRowNumber,
      );
      return replaceZipEntryXml(entry, styledXml);
    }
    return entry;
  });

  return writeZipEntries(entries);
}
