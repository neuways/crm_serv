import * as xlsx from 'xlsx';
import {
  readZipEntries,
  readZipEntryXml,
  replaceZipEntryXml,
  sanitizeExcelText,
  setNumberCell,
  setTextCell,
  writeZipEntries,
} from './styledExcelBuilder.js';

export const BULK_UPLOAD_TEMPLATE_XLSX_FILENAME = 'Neuways_Leads_Template.xlsx';
export const BULK_UPLOAD_TEMPLATE_CSV_FILENAME = 'Neuways_Leads_Template.csv';
export const BULK_UPLOAD_LEADS_SHEET_NAME = 'Leads Template';
export const BULK_UPLOAD_INSTRUCTIONS_SHEET_NAME = 'Instructions';

const STRICT_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeAssignToEmail(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim().toLowerCase();
}

export function isValidAssignToEmailFormat(normalized: string): boolean {
  return Boolean(normalized) && STRICT_EMAIL_REGEX.test(normalized);
}

export interface BulkUploadTemplateColumn {
  key:
    | 'name'
    | 'mobile'
    | 'email'
    | 'projectName'
    | 'preferredLocation'
    | 'requirement'
    | 'budgetMin'
    | 'budgetMax'
    | 'description'
    | 'source'
    | 'preferredContactMethod'
    | 'preferredContactTiming'
    | 'assignTo';
  header: string;
  required: boolean;
  excelCol: string;
  width: number;
}

/**
 * Single authoritative 13-column bulk upload template definition (A–M).
 * Preserves existing 12 columns in exact order and appends optional `Assign To` (email only).
 */
export const BULK_UPLOAD_TEMPLATE_COLUMNS: readonly BulkUploadTemplateColumn[] = [
  { key: 'name', header: 'Customer Name', required: true, excelCol: 'A', width: 22 },
  { key: 'mobile', header: 'Mobile Number', required: true, excelCol: 'B', width: 18 },
  { key: 'email', header: 'Email Address', required: false, excelCol: 'C', width: 28 },
  { key: 'projectName', header: 'Project Name', required: false, excelCol: 'D', width: 22 },
  { key: 'preferredLocation', header: 'Preferred Location', required: false, excelCol: 'E', width: 24 },
  { key: 'requirement', header: 'Requirement', required: false, excelCol: 'F', width: 20 },
  { key: 'budgetMin', header: 'Budget Min', required: false, excelCol: 'G', width: 15 },
  { key: 'budgetMax', header: 'Budget Max', required: false, excelCol: 'H', width: 15 },
  { key: 'description', header: 'Remarks / Notes', required: false, excelCol: 'I', width: 36 },
  { key: 'source', header: 'Lead Source', required: false, excelCol: 'J', width: 18 },
  { key: 'preferredContactMethod', header: 'Preferred Contact Method', required: false, excelCol: 'K', width: 24 },
  { key: 'preferredContactTiming', header: 'Preferred Contact Timing', required: false, excelCol: 'L', width: 26 },
  { key: 'assignTo', header: 'Assign To', required: false, excelCol: 'M', width: 28 },
] as const;

export interface BulkUploadTemplateSampleRow {
  name: string;
  mobile: string;
  email: string;
  projectName: string;
  preferredLocation: string;
  requirement: string;
  budgetMin: number;
  budgetMax: number;
  description: string;
  source: string;
  preferredContactMethod: 'CALL' | 'WHATSAPP' | 'EMAIL';
  preferredContactTiming: string;
  assignTo: string;
}

/**
 * Strictly synthetic sample rows (no real customer or employee data).
 * Demonstrates both populated registered email assignment and blank (Unassigned Pool) rows,
 * plus international (+91) and leading-zero mobile numbers stored safely as text.
 */
export const BULK_UPLOAD_TEMPLATE_SAMPLE_ROWS: readonly BulkUploadTemplateSampleRow[] = [
  {
    name: 'Rajesh Sharma',
    mobile: '+919876543210',
    email: 'rajesh.sharma@example.com',
    projectName: 'Emerald Heights',
    preferredLocation: 'Whitefield, Bangalore',
    requirement: '3 BHK',
    budgetMin: 8500000,
    budgetMax: 12000000,
    description: 'Looking for park-facing high-floor unit',
    source: 'WEBSITE',
    preferredContactMethod: 'CALL',
    preferredContactTiming: 'Morning (10 AM - 12 PM)',
    assignTo: 'agent@example.com',
  },
  {
    name: 'Priya Patel',
    mobile: '09823456789',
    email: 'priya.p@samplemail.com',
    projectName: 'Skyline Residency',
    preferredLocation: 'Electronic City, Bangalore',
    requirement: '2 BHK',
    budgetMin: 5500000,
    budgetMax: 7500000,
    description: 'Interested in ready possession tower B',
    source: 'HOUSING.COM',
    preferredContactMethod: 'WHATSAPP',
    preferredContactTiming: 'Afternoon (2 PM - 5 PM)',
    assignTo: '',
  },
  {
    name: 'Amit Verma',
    mobile: '+919811223344',
    email: 'amit.verma@domain.org',
    projectName: 'Sapphire Towers',
    preferredLocation: 'Indiranagar, Bangalore',
    requirement: '4 BHK Penthouse',
    budgetMin: 20000000,
    budgetMax: 30000000,
    description: 'Investor looking for high ROI luxury properties',
    source: 'CAMPAIGN_99ACRES',
    preferredContactMethod: 'CALL',
    preferredContactTiming: 'Evening (6 PM - 8 PM)',
    assignTo: 'advisor@example.com',
  },
  {
    name: 'Sneha Kulkarni',
    mobile: '+919870011223',
    email: 'sneha.k@company.in',
    projectName: 'Skyline Residency',
    preferredLocation: 'HSR Layout, Bangalore',
    requirement: '2 BHK',
    budgetMin: 6000000,
    budgetMax: 8000000,
    description: 'First-time home buyer with pre-approved loan',
    source: 'DIRECT_WALKIN',
    preferredContactMethod: 'WHATSAPP',
    preferredContactTiming: 'Weekend (Anytime)',
    assignTo: '',
  },
  {
    name: 'Vikram Malhotra',
    mobile: '+919934567812',
    email: 'vikram.m@investments.co',
    projectName: 'Emerald Heights',
    preferredLocation: 'Sarjapur Road, Bangalore',
    requirement: '3 BHK Luxury',
    budgetMin: 11000000,
    budgetMax: 15000000,
    description: 'Requires two covered car parking slots',
    source: 'FACEBOOK_ADS',
    preferredContactMethod: 'EMAIL',
    preferredContactTiming: 'Morning (9 AM - 11 AM)',
    assignTo: 'agent@example.com',
  },
  {
    name: 'Ananya Roy',
    mobile: '+919845098765',
    email: 'ananya.roy@outlook.com',
    projectName: 'Palm Meadows',
    preferredLocation: 'Koramangala, Bangalore',
    requirement: 'Studio Apartment',
    budgetMin: 3500000,
    budgetMax: 4500000,
    description: 'Looking for rental yield investment',
    source: 'MAGICBRICKS',
    preferredContactMethod: 'CALL',
    preferredContactTiming: 'Afternoon (1 PM - 3 PM)',
    assignTo: '',
  },
  {
    name: 'Sunita Aggarwal',
    mobile: '+919765432198',
    email: 'sunita.aggarwal@example.net',
    projectName: 'Skyline Residency',
    preferredLocation: 'Bellandur, Bangalore',
    requirement: '3 BHK',
    budgetMin: 9500000,
    budgetMax: 13000000,
    description: 'Corner apartment preference with balcony',
    source: 'GOOGLE_ADS',
    preferredContactMethod: 'WHATSAPP',
    preferredContactTiming: 'Evening (5 PM - 7 PM)',
    assignTo: 'advisor@example.com',
  },
] as const;

function escapeRfc4180CsvCell(val: unknown, options?: { isMobile?: boolean }): string {
  if (val === null || val === undefined) return '';
  let str = String(val);
  // Protect CSV formula execution while keeping valid phone numbers (including leading '+') intact
  const trimmedStart = str.trimStart();
  if (options?.isMobile) {
    if (!/^\+?[\d\s\-()]+$/.test(str) && /^[=+\-@\t\r]/.test(trimmedStart)) {
      str = `'${str}`;
    }
  } else if (/^[=+\-@\t\r]/.test(trimmedStart)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Generates valid UTF-8 RFC 4180 CSV template (with UTF-8 BOM for clean Excel opening).
 */
export function buildBulkUploadTemplateCsv(): string {
  const headerLine = BULK_UPLOAD_TEMPLATE_COLUMNS.map((c) => escapeRfc4180CsvCell(c.header)).join(',');
  const dataLines = BULK_UPLOAD_TEMPLATE_SAMPLE_ROWS.map((row) =>
    BULK_UPLOAD_TEMPLATE_COLUMNS.map((col) =>
      escapeRfc4180CsvCell(row[col.key], { isMobile: col.key === 'mobile' }),
    ).join(','),
  );
  return `\uFEFF${[headerLine, ...dataLines].join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------------
// Minimal OOXML styles & freeze pane helpers for the downloadable template
// ---------------------------------------------------------------------------

interface TemplateStyleIndices {
  xml: string;
  headerOptionalXf: number;
  headerRequiredXf: number;
  headerAssignToXf: number;
  textEvenXf: number;
  textOddXf: number;
  mobileEvenXf: number;
  mobileOddXf: number;
  numberEvenXf: number;
  numberOddXf: number;
  emailEvenXf: number;
  emailOddXf: number;
  instTitleXf: number;
  instHeaderXf: number;
  instBodyXf: number;
}

function buildTemplateStylesXml(): TemplateStyleIndices {
  const numFmts = [
    `<numFmt numFmtId="164" formatCode="#,##0"/>`,
    `<numFmt numFmtId="165" formatCode="@"/>`,
  ];

  // Fonts:
  // 0: default body 10pt Calibri (#0F172A)
  // 1: bold white 10pt Calibri (headers)
  // 2: monospace/regular 10pt Calibri (#1E293B)
  // 3: bold title 13pt Calibri (#0F172A)
  // 4: bold emerald 10pt Calibri (#065F46) for Assign To email
  const fonts = [
    `<font><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>`,
    `<font><sz val="10"/><color rgb="FF1E293B"/><name val="Consolas"/></font>`,
    `<font><b/><sz val="13"/><color rgb="FF0F172A"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="10"/><color rgb="FF065F46"/><name val="Calibri"/></font>`,
  ];

  // Fills:
  // 0: none, 1: gray125 (required by OOXML)
  // 2: slate navy #1E293B (optional headers)
  // 3: rose #9F1239 (required headers)
  // 4: emerald #065F46 (Assign To header)
  // 5: zebra #F8FAFC (odd data rows)
  // 6: soft white #FFFFFF (even data rows)
  // 7: soft emerald #ECFDF5 (Assign To hint column subtle tint)
  // 8: soft slate #EFF6FF (instructions title band)
  const fills = [
    `<fill><patternFill patternType="none"/></fill>`,
    `<fill><patternFill patternType="gray125"/></fill>`,
    `<fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/><bgColor indexed="64"/></patternFill></fill>`,
    `<fill><patternFill patternType="solid"><fgColor rgb="FF9F1239"/><bgColor indexed="64"/></patternFill></fill>`,
    `<fill><patternFill patternType="solid"><fgColor rgb="FF065F46"/><bgColor indexed="64"/></patternFill></fill>`,
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill>`,
    `<fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/><bgColor indexed="64"/></patternFill></fill>`,
    `<fill><patternFill patternType="solid"><fgColor rgb="FFECFDF5"/><bgColor indexed="64"/></patternFill></fill>`,
    `<fill><patternFill patternType="solid"><fgColor rgb="FFEFF6FF"/><bgColor indexed="64"/></patternFill></fill>`,
  ];

  // Borders: 0 = none, 1 = thin #CBD5E1
  const borders = [
    `<border><left/><right/><top/><bottom/><diagonal/></border>`,
    `<border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>`,
  ];

  const cellXfs = [
    // 0: default
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`,
    // 1: optional header
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>`,
    // 2: required header (Customer Name, Mobile Number)
    `<xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>`,
    // 3: Assign To header
    `<xf numFmtId="0" fontId="1" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>`,
    // 4: text even
    `<xf numFmtId="0" fontId="0" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
    // 5: text odd
    `<xf numFmtId="0" fontId="0" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
    // 6: mobile text @ even
    `<xf numFmtId="165" fontId="2" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
    // 7: mobile text @ odd
    `<xf numFmtId="165" fontId="2" fillId="5" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
    // 8: number even
    `<xf numFmtId="164" fontId="0" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>`,
    // 9: number odd
    `<xf numFmtId="164" fontId="0" fillId="5" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>`,
    // 10: Assign To email even
    `<xf numFmtId="165" fontId="4" fillId="7" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
    // 11: Assign To email odd
    `<xf numFmtId="165" fontId="4" fillId="7" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
    // 12: instructions title
    `<xf numFmtId="0" fontId="3" fillId="8" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
    // 13: instructions header
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>`,
    // 14: instructions body wrap
    `<xf numFmtId="0" fontId="0" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>`,
  ];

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
    headerOptionalXf: 1,
    headerRequiredXf: 2,
    headerAssignToXf: 3,
    textEvenXf: 4,
    textOddXf: 5,
    mobileEvenXf: 6,
    mobileOddXf: 7,
    numberEvenXf: 8,
    numberOddXf: 9,
    emailEvenXf: 10,
    emailOddXf: 11,
    instTitleXf: 12,
    instHeaderXf: 13,
    instBodyXf: 14,
  };
}

function injectFreezePane(sheetXml: string): string {
  const freezeXml =
    `<sheetViews><sheetView workbookViewId="0">` +
    `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>` +
    `<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>` +
    `</sheetView></sheetViews>`;
  if (/<sheetViews>[\s\S]*?<\/sheetViews>/.test(sheetXml)) {
    return sheetXml.replace(/<sheetViews>[\s\S]*?<\/sheetViews>/, freezeXml);
  }
  return sheetXml.replace(/<sheetData>/, `${freezeXml}<sheetData>`);
}

function applyTemplateStylesToLeadsSheet(sheetXml: string, styles: TemplateStyleIndices): string {
  let updated = injectFreezePane(sheetXml);

  updated = updated.replace(
    /<row r="1"([^>]*?)>/,
    (_m, attrs: string) => {
      const cleaned = attrs.replace(/\s*(?:ht|customHeight)="[^"]*"/g, '');
      return `<row r="1"${cleaned} ht="28" customHeight="1">`;
    },
  );

  updated = updated.replace(
    /<c r="([A-Z]+)(\d+)"([^>]*?)(\/>|>[\s\S]*?<\/c>)/g,
    (_full, col: string, rowStr: string, rawAttrs: string, tail: string) => {
      const rowNum = Number(rowStr);
      const attrs = rawAttrs.replace(/\s*s="\d+"/, '');
      let styleIdx = styles.textEvenXf;

      if (rowNum === 1) {
        if (col === 'A' || col === 'B') styleIdx = styles.headerRequiredXf;
        else if (col === 'M') styleIdx = styles.headerAssignToXf;
        else styleIdx = styles.headerOptionalXf;
      } else {
        const isOdd = rowNum % 2 === 1;
        if (col === 'B') {
          styleIdx = isOdd ? styles.mobileOddXf : styles.mobileEvenXf;
        } else if (col === 'G' || col === 'H') {
          styleIdx = isOdd ? styles.numberOddXf : styles.numberEvenXf;
        } else if (col === 'M') {
          styleIdx = isOdd ? styles.emailOddXf : styles.emailEvenXf;
        } else {
          styleIdx = isOdd ? styles.textOddXf : styles.textEvenXf;
        }
      }

      return `<c r="${col}${rowStr}" s="${styleIdx}"${attrs}${tail}`;
    },
  );

  return updated;
}

function applyStylesToInstructionsSheet(sheetXml: string, styles: TemplateStyleIndices): string {
  let updated = sheetXml.replace(
    /<row r="1"([^>]*?)>/,
    (_m, attrs: string) => {
      const cleaned = attrs.replace(/\s*(?:ht|customHeight)="[^"]*"/g, '');
      return `<row r="1"${cleaned} ht="28" customHeight="1">`;
    },
  );

  updated = updated.replace(
    /<c r="([A-Z]+)(\d+)"([^>]*?)(\/>|>[\s\S]*?<\/c>)/g,
    (_full, col: string, rowStr: string, rawAttrs: string, tail: string) => {
      const rowNum = Number(rowStr);
      const attrs = rawAttrs.replace(/\s*s="\d+"/, '');
      let styleIdx = styles.instBodyXf;
      if (rowNum === 1) styleIdx = styles.instTitleXf;
      else if (rowNum === 3) styleIdx = styles.instHeaderXf;
      return `<c r="${col}${rowStr}" s="${styleIdx}"${attrs}${tail}`;
    },
  );

  return updated;
}

/**
 * Generates a genuinely styled Excel (.xlsx) workbook (`Neuways_Leads_Template.xlsx`).
 * Sheet 1 (`Leads Template`) is the ONLY sheet read by `parseAndStageFile()`.
 * Sheet 2 (`Instructions`) documents mandatory fields and strict email-only `Assign To` rules.
 */
export function buildBulkUploadTemplateXlsx(): Buffer {
  // Sheet 1: Leads Template (no merged data cells, frozen header, autofilter, text mobiles)
  const leadsWs: xlsx.WorkSheet = {};

  BULK_UPLOAD_TEMPLATE_COLUMNS.forEach((col, colIdx) => {
    const addr = xlsx.utils.encode_cell({ r: 0, c: colIdx });
    leadsWs[addr] = { t: 's', v: col.header };
  });

  BULK_UPLOAD_TEMPLATE_SAMPLE_ROWS.forEach((row, idx) => {
    const r = idx + 1;
    BULK_UPLOAD_TEMPLATE_COLUMNS.forEach((col, c) => {
      const addr = xlsx.utils.encode_cell({ r, c });
      if (col.key === 'budgetMin' || col.key === 'budgetMax') {
        setNumberCell(leadsWs, addr, row[col.key], '#,##0');
      } else if (col.key === 'mobile') {
        setTextCell(leadsWs, addr, sanitizeExcelText(row.mobile, { isMobile: true }));
      } else {
        setTextCell(leadsWs, addr, sanitizeExcelText(row[col.key]));
      }
    });
  });

  const lastRowIdx = BULK_UPLOAD_TEMPLATE_SAMPLE_ROWS.length;
  const lastColIdx = BULK_UPLOAD_TEMPLATE_COLUMNS.length - 1;
  leadsWs['!ref'] = xlsx.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: lastRowIdx, c: lastColIdx },
  });
  leadsWs['!cols'] = BULK_UPLOAD_TEMPLATE_COLUMNS.map((c) => ({ wch: c.width }));
  leadsWs['!autofilter'] = { ref: leadsWs['!ref'] };

  // Sheet 2: Instructions (ignored during import since importer reads Sheet 1 only)
  const instructionsRows: Array<[string, string, string]> = [
    ['Neuways CRM — Bulk Lead Upload Instructions', '', ''],
    ['', '', ''],
    ['Column', 'Requirement', 'Formatting & Business Rules'],
    ['Customer Name (A)', 'Required (*)', 'Full customer name. Empty names are rejected as Invalid.'],
    ['Mobile Number (B)', 'Required (*)', '10-digit Indian mobile number or +91 format. Stored as Text to preserve leading zeros and country codes. Duplicates are skipped automatically.'],
    ['Email Address (C)', 'Optional', 'Customer email address. Used alongside mobile number for duplicate detection.'],
    ['Project Name (D)', 'Optional', 'Interested project or property name.'],
    ['Preferred Location (E)', 'Optional', 'Preferred micro-market, locality, or city area.'],
    ['Requirement (F)', 'Optional', 'Configuration or unit type (e.g., 2 BHK, 3 BHK, Commercial Shop).'],
    ['Budget Min (G)', 'Optional', 'Plain numeric minimum budget in INR (e.g., 5500000).'],
    ['Budget Max (H)', 'Optional', 'Plain numeric maximum budget in INR (e.g., 8500000).'],
    ['Remarks / Notes (I)', 'Optional', 'Additional context or inquiry remarks.'],
    ['Lead Source (J)', 'Optional', 'Source channel (e.g., WEBSITE, HOUSING.COM, GOOGLE_ADS, DIRECT_WALKIN).'],
    ['Preferred Contact Method (K)', 'Optional', 'Accepted values: CALL, WHATSAPP, or EMAIL.'],
    ['Preferred Contact Timing (L)', 'Optional', 'Preferred callback window (e.g., Morning 10 AM - 12 PM).'],
    [
      'Assign To (M)',
      'Optional (Email Only)',
      'Enter the EXACT registered CRM employee email address (e.g., agent@example.com). Employee NAMES are NOT supported and will be rejected to prevent duplicate-name conflicts. Leave blank to place the lead into the Unassigned Pool. Invalid, inactive, or unauthorized emails are rejected as Invalid rows.',
    ],
    [
      'Before Uploading',
      'Important',
      'Delete or replace the synthetic sample rows on the "Leads Template" sheet before uploading your real leads. Maximum 500 rows and 5 MB per file. Only the first sheet ("Leads Template") is imported.',
    ],
  ];

  const instWs = xlsx.utils.aoa_to_sheet(instructionsRows);
  instWs['!cols'] = [{ wch: 30 }, { wch: 22 }, { wch: 92 }];

  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, leadsWs, BULK_UPLOAD_LEADS_SHEET_NAME);
  xlsx.utils.book_append_sheet(wb, instWs, BULK_UPLOAD_INSTRUCTIONS_SHEET_NAME);

  const rawBuffer = xlsx.write(wb, {
    type: 'buffer',
    bookType: 'xlsx',
    compression: true,
  }) as Buffer;

  const styles = buildTemplateStylesXml();
  const entries = readZipEntries(rawBuffer).map((entry) => {
    if (entry.name === 'xl/styles.xml') {
      return replaceZipEntryXml(entry, styles.xml);
    }
    if (entry.name === 'xl/worksheets/sheet1.xml') {
      return replaceZipEntryXml(entry, applyTemplateStylesToLeadsSheet(readZipEntryXml(entry), styles));
    }
    if (entry.name === 'xl/worksheets/sheet2.xml') {
      return replaceZipEntryXml(entry, applyStylesToInstructionsSheet(readZipEntryXml(entry), styles));
    }
    return entry;
  });

  return writeZipEntries(entries);
}
