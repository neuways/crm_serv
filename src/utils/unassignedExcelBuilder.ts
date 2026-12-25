import * as xlsx from 'xlsx';
import {
  ALL_LEADS_TIMEZONE,
  dateToIstExcelSerial,
  formatIstFilenameDate,
  readZipEntries,
  readZipEntryXml,
  replaceZipEntryXml,
  sanitizeExcelText,
  setDateTimeCell,
  setNumberCell,
  setTextCell,
  writeZipEntries,
} from './styledExcelBuilder.js';

export const UNASSIGNED_SUMMARY_SHEET = 'Summary';
export const UNASSIGNED_MANUAL_SHEET = 'Manual Leads';
export const UNASSIGNED_AUTOMATION_SHEET = 'Automation Leads';

export type UnassignedExportScope = 'ALL' | 'MANUAL' | 'AUTOMATION' | 'FILTERED' | 'SELECTED';

export const MANUAL_UNASSIGNED_HEADERS: readonly string[] = [
  'Sr. No.',
  'Lead ID',
  'Customer Name',
  'Mobile Number',
  'Email',
  'Interested Project',
  'Property Requirement',
  'Preferred Location',
  'Minimum Budget',
  'Maximum Budget',
  'Preferred Contact Timing',
  'Lead Source',
  'Lead Creation Remark',
  'Latest Follow-up Remark',
  'Latest Follow-up Outcome',
  'Last Follow-up Date & Time',
  'Next Follow-up Date & Time',
  'Total Follow-up Count',
  'Created By',
  'Created Date & Time',
  'Unassigned Reason',
  'Assignment Status',
  'Lead Status',
] as const;

export const AUTOMATION_UNASSIGNED_HEADERS: readonly string[] = [
  'Sr. No.',
  'CRM Lead ID',
  'Business Name',
  'Full Mobile Number',
  'Email',
  'Business Category',
  'Full Business Address',
  'City',
  'Locality',
  'Website',
  'Google Maps Link',
  'Google Rating',
  'Total Reviews',
  'Lead Origin',
  'API Provider',
  'Search Platform',
  'Search Keyword',
  'Requested Search Location',
  'Actual Business Location',
  'Original Source URL',
  'Fetched Date & Time',
  'CRM Imported Date & Time',
  'Verification Status',
  'Property Interest Status',
  'Creation Remark',
  'Latest Follow-up Remark',
  'Assignment Status',
  'Unassigned Reason',
  'Lead Status',
] as const;

export interface ManualUnassignedExportRow {
  srNo: number;
  leadId: string;
  customerName: string;
  mobileNumber: string;
  email: string;
  interestedProject: string;
  propertyRequirement: string;
  preferredLocation: string;
  minimumBudget: number | null;
  maximumBudget: number | null;
  preferredContactTiming: string;
  leadSource: string;
  leadCreationRemark: string;
  latestFollowUpRemark: string;
  latestFollowUpOutcome: string;
  lastFollowUpAt: Date | null;
  nextFollowUpAt: Date | null;
  totalFollowUpCount: number;
  createdBy: string;
  createdAt: Date | null;
  unassignedReason: string;
  assignmentStatus: string;
  leadStatus: string;
}

export interface AutomationUnassignedExportRow {
  srNo: number;
  crmLeadId: string;
  businessName: string;
  fullMobileNumber: string;
  email: string;
  businessCategory: string;
  fullBusinessAddress: string;
  city: string;
  locality: string;
  website: string;
  googleMapsLink: string;
  googleRating: number | null;
  totalReviews: number | null;
  leadOrigin: string;
  apiProvider: string;
  searchPlatform: string;
  searchKeyword: string;
  requestedSearchLocation: string;
  actualBusinessLocation: string;
  originalSourceUrl: string;
  fetchedAt: Date | null;
  crmImportedAt: Date | null;
  verificationStatus: string;
  propertyInterestStatus: string;
  creationRemark: string;
  latestFollowUpRemark: string;
  assignmentStatus: string;
  unassignedReason: string;
  leadStatus: string;
}

export interface UnassignedSummaryMeta {
  totalExported: number;
  manualCount: number;
  automationCount: number;
  exportedBy: string;
  exportedAt: Date;
  scope: UnassignedExportScope;
  appliedFilters: string;
}

export function buildUnassignedExportFilename(
  scope: UnassignedExportScope,
  now: Date = new Date(),
): string {
  const stamp = formatIstFilenameDate(now);
  switch (scope) {
    case 'MANUAL':
      return `Neuways_Manual_Unassigned_Leads_${stamp}.xlsx`;
    case 'AUTOMATION':
      return `Neuways_Automation_Unassigned_Leads_${stamp}.xlsx`;
    case 'SELECTED':
      return `Neuways_Selected_Unassigned_Leads_${stamp}.xlsx`;
    case 'FILTERED':
      return `Neuways_Filtered_Unassigned_Leads_${stamp}.xlsx`;
    case 'ALL':
    default:
      return `Neuways_All_Unassigned_Leads_${stamp}.xlsx`;
  }
}

export function isSafeExportHttpUrl(raw?: string | null): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function setHyperlinkCell(ws: xlsx.WorkSheet, addr: string, url: string): void {
  if (!url) {
    setTextCell(ws, addr, '');
    return;
  }
  const safeDisplay = sanitizeExcelText(url);
  if (isSafeExportHttpUrl(url)) {
    ws[addr] = {
      t: 's',
      v: safeDisplay,
      l: { Target: url.trim(), Tooltip: url.trim() },
    };
  } else {
    setTextCell(ws, addr, safeDisplay);
  }
}

const MANUAL_WIDTHS = [
  8, 26, 24, 19, 26, 22, 26, 20, 15, 15, 18, 18, 36, 36, 22, 22, 22, 14, 20, 22, 30, 16, 14,
];

const AUTOMATION_WIDTHS = [
  8, 26, 28, 20, 26, 22, 38, 18, 18, 32, 32, 12, 13, 14, 14, 16, 24, 24, 24, 34, 22, 22, 18, 28, 34,
  34, 16, 30, 14,
];

const MANUAL_TEXT_COLS = new Set(['B', 'D']);
const MANUAL_CURRENCY_COLS = new Set(['I', 'J']);
const MANUAL_DATETIME_COLS = new Set(['P', 'Q', 'T']);
const MANUAL_INT_COLS = new Set(['A', 'R']);
const MANUAL_WRAP_COLS = new Set(['G', 'M', 'N', 'U']);

const AUTO_TEXT_COLS = new Set(['B', 'D']);
const AUTO_DATETIME_COLS = new Set(['U', 'V']);
const AUTO_INT_COLS = new Set(['A', 'M']);
const AUTO_FLOAT_COLS = new Set(['L']);
const AUTO_LINK_COLS = new Set(['J', 'K', 'T']);
const AUTO_WRAP_COLS = new Set(['G', 'Y', 'Z', 'AB']);

function buildManualSheet(rows: ManualUnassignedExportRow[]): xlsx.WorkSheet {
  const ws: xlsx.WorkSheet = {};
  MANUAL_UNASSIGNED_HEADERS.forEach((h, c) => {
    ws[xlsx.utils.encode_cell({ r: 0, c })] = { t: 's', v: h };
  });

  rows.forEach((row, idx) => {
    const r = idx + 1;
    setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 0 }), row.srNo, '0');
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 1 }), sanitizeExcelText(row.leadId));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 2 }), sanitizeExcelText(row.customerName));
    setTextCell(
      ws,
      xlsx.utils.encode_cell({ r, c: 3 }),
      sanitizeExcelText(row.mobileNumber, { isMobile: true }),
    );
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 4 }), sanitizeExcelText(row.email));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 5 }), sanitizeExcelText(row.interestedProject));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 6 }), sanitizeExcelText(row.propertyRequirement));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 7 }), sanitizeExcelText(row.preferredLocation));
    if (typeof row.minimumBudget === 'number' && Number.isFinite(row.minimumBudget)) {
      setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 8 }), row.minimumBudget, '#,##0');
    } else {
      setTextCell(ws, xlsx.utils.encode_cell({ r, c: 8 }), '');
    }
    if (typeof row.maximumBudget === 'number' && Number.isFinite(row.maximumBudget)) {
      setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 9 }), row.maximumBudget, '#,##0');
    } else {
      setTextCell(ws, xlsx.utils.encode_cell({ r, c: 9 }), '');
    }
    setTextCell(
      ws,
      xlsx.utils.encode_cell({ r, c: 10 }),
      sanitizeExcelText(row.preferredContactTiming),
    );
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 11 }), sanitizeExcelText(row.leadSource));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 12 }), sanitizeExcelText(row.leadCreationRemark));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 13 }), sanitizeExcelText(row.latestFollowUpRemark));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 14 }), sanitizeExcelText(row.latestFollowUpOutcome));
    setDateTimeCell(ws, xlsx.utils.encode_cell({ r, c: 15 }), row.lastFollowUpAt, '');
    setDateTimeCell(ws, xlsx.utils.encode_cell({ r, c: 16 }), row.nextFollowUpAt, '');
    setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 17 }), row.totalFollowUpCount, '0');
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 18 }), sanitizeExcelText(row.createdBy));
    setDateTimeCell(ws, xlsx.utils.encode_cell({ r, c: 19 }), row.createdAt, '');
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 20 }), sanitizeExcelText(row.unassignedReason));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 21 }), sanitizeExcelText(row.assignmentStatus));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 22 }), sanitizeExcelText(row.leadStatus));
  });

  ws['!ref'] = xlsx.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: rows.length, c: MANUAL_UNASSIGNED_HEADERS.length - 1 },
  });
  ws['!cols'] = MANUAL_WIDTHS.map((wch) => ({ wch }));
  ws['!autofilter'] = { ref: ws['!ref'] };
  return ws;
}

function buildAutomationSheet(rows: AutomationUnassignedExportRow[]): xlsx.WorkSheet {
  const ws: xlsx.WorkSheet = {};
  AUTOMATION_UNASSIGNED_HEADERS.forEach((h, c) => {
    ws[xlsx.utils.encode_cell({ r: 0, c })] = { t: 's', v: h };
  });

  rows.forEach((row, idx) => {
    const r = idx + 1;
    setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 0 }), row.srNo, '0');
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 1 }), sanitizeExcelText(row.crmLeadId));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 2 }), sanitizeExcelText(row.businessName));
    setTextCell(
      ws,
      xlsx.utils.encode_cell({ r, c: 3 }),
      sanitizeExcelText(row.fullMobileNumber, { isMobile: true }),
    );
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 4 }), sanitizeExcelText(row.email));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 5 }), sanitizeExcelText(row.businessCategory));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 6 }), sanitizeExcelText(row.fullBusinessAddress));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 7 }), sanitizeExcelText(row.city));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 8 }), sanitizeExcelText(row.locality));
    setHyperlinkCell(ws, xlsx.utils.encode_cell({ r, c: 9 }), row.website);
    setHyperlinkCell(ws, xlsx.utils.encode_cell({ r, c: 10 }), row.googleMapsLink);
    if (typeof row.googleRating === 'number' && Number.isFinite(row.googleRating)) {
      setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 11 }), row.googleRating, '0.0');
    } else {
      setTextCell(ws, xlsx.utils.encode_cell({ r, c: 11 }), '');
    }
    if (typeof row.totalReviews === 'number' && Number.isFinite(row.totalReviews)) {
      setNumberCell(ws, xlsx.utils.encode_cell({ r, c: 12 }), row.totalReviews, '#,##0');
    } else {
      setTextCell(ws, xlsx.utils.encode_cell({ r, c: 12 }), '');
    }
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 13 }), sanitizeExcelText(row.leadOrigin));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 14 }), sanitizeExcelText(row.apiProvider));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 15 }), sanitizeExcelText(row.searchPlatform));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 16 }), sanitizeExcelText(row.searchKeyword));
    setTextCell(
      ws,
      xlsx.utils.encode_cell({ r, c: 17 }),
      sanitizeExcelText(row.requestedSearchLocation),
    );
    setTextCell(
      ws,
      xlsx.utils.encode_cell({ r, c: 18 }),
      sanitizeExcelText(row.actualBusinessLocation),
    );
    setHyperlinkCell(ws, xlsx.utils.encode_cell({ r, c: 19 }), row.originalSourceUrl);
    setDateTimeCell(ws, xlsx.utils.encode_cell({ r, c: 20 }), row.fetchedAt, '');
    setDateTimeCell(ws, xlsx.utils.encode_cell({ r, c: 21 }), row.crmImportedAt, '');
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 22 }), sanitizeExcelText(row.verificationStatus));
    setTextCell(
      ws,
      xlsx.utils.encode_cell({ r, c: 23 }),
      sanitizeExcelText(row.propertyInterestStatus),
    );
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 24 }), sanitizeExcelText(row.creationRemark));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 25 }), sanitizeExcelText(row.latestFollowUpRemark));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 26 }), sanitizeExcelText(row.assignmentStatus));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 27 }), sanitizeExcelText(row.unassignedReason));
    setTextCell(ws, xlsx.utils.encode_cell({ r, c: 28 }), sanitizeExcelText(row.leadStatus));
  });

  ws['!ref'] = xlsx.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: rows.length, c: AUTOMATION_UNASSIGNED_HEADERS.length - 1 },
  });
  ws['!cols'] = AUTOMATION_WIDTHS.map((wch) => ({ wch }));
  ws['!autofilter'] = { ref: ws['!ref'] };
  return ws;
}

function buildSummarySheet(meta: UnassignedSummaryMeta): xlsx.WorkSheet {
  const ws: xlsx.WorkSheet = {};
  ws.A1 = { t: 's', v: 'Metric' };
  ws.B1 = { t: 's', v: 'Value' };

  const entries: Array<[string, string | number | Date]> = [
    ['Total Exported Unassigned Leads', meta.totalExported],
    ['Manual Unassigned Leads', meta.manualCount],
    ['Automation Unassigned Leads', meta.automationCount],
    ['Exported By', sanitizeExcelText(meta.exportedBy)],
    ['Export Date & Time (IST)', meta.exportedAt],
    ['Export Scope', meta.scope],
    ['Applied Filters', sanitizeExcelText(meta.appliedFilters || 'None')],
    ['Timezone', ALL_LEADS_TIMEZONE],
  ];

  entries.forEach(([label, val], i) => {
    const r = i + 1;
    ws[xlsx.utils.encode_cell({ r, c: 0 })] = { t: 's', v: label };
    const valAddr = xlsx.utils.encode_cell({ r, c: 1 });
    if (typeof val === 'number') {
      setNumberCell(ws, valAddr, val, '#,##0');
    } else if (val instanceof Date) {
      const serial = dateToIstExcelSerial(val);
      if (serial !== null) {
        ws[valAddr] = { t: 'n', v: serial, z: 'dd/mm/yyyy hh:mm AM/PM' };
      } else {
        setTextCell(ws, valAddr, '');
      }
    } else {
      setTextCell(ws, valAddr, val);
    }
  });

  ws['!ref'] = xlsx.utils.encode_range({
    s: { r: 0, c: 0 },
    e: { r: entries.length, c: 1 },
  });
  ws['!cols'] = [{ wch: 34 }, { wch: 46 }];
  return ws;
}

function buildUnassignedStylesXml(): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<numFmts count="3">` +
    `<numFmt numFmtId="164" formatCode="#,##0"/>` +
    `<numFmt numFmtId="165" formatCode="dd/mm/yyyy hh:mm AM/PM"/>` +
    `<numFmt numFmtId="166" formatCode="0.0"/>` +
    `</numFmts>` +
    `<fonts count="4">` +
    `<font><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>` +
    `<font><u/><sz val="10"/><color rgb="FF2563EB"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>` +
    `</fonts>` +
    `<fills count="4">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FF1E3A5F"/><bgColor indexed="64"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill>` +
    `</fills>` +
    `<borders count="3">` +
    `<border><left/><right/><top/><bottom/><diagonal/></border>` +
    `<border><left style="thin"><color rgb="FFCBD5E1"/></left><right style="thin"><color rgb="FFCBD5E1"/></right><top style="thin"><color rgb="FFCBD5E1"/></top><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>` +
    `<border><left style="thin"><color rgb="FF334D6E"/></left><right style="thin"><color rgb="FF334D6E"/></right><top style="thin"><color rgb="FF1E3A5F"/></top><bottom style="medium"><color rgb="FF0F2540"/></bottom><diagonal/></border>` +
    `</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    // Style indices:
    // 0: default
    // 1: header (dark blue bg, white bold)
    // 2: text even
    // 3: text odd
    // 4: text wrap even
    // 5: text wrap odd
    // 6: text explicit '@' even (mobiles/IDs)
    // 7: text explicit '@' odd
    // 8: currency '#,##0'
    // 9: datetime IST 'dd/mm/yyyy hh:mm AM/PM'
    // 10: integer center
    // 11: float 0.0 center
    // 12: hyperlink blue underlined
    // 13: summary label bold
    `<cellXfs count="14">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>` +
    `<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>` +
    `<xf numFmtId="49" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    `<xf numFmtId="49" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    `<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>` +
    `<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `<xf numFmtId="1" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="2" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>` +
    `</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `</styleSheet>`
  );
}

function styleSheetXml(
  sheetXml: string,
  kind: 'SUMMARY' | 'MANUAL' | 'AUTOMATION',
): string {
  const sheetViewsXml =
    `<sheetViews><sheetView workbookViewId="0">` +
    `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>` +
    `<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>` +
    `</sheetView></sheetViews>`;

  let updated = sheetXml;
  if (/<sheetViews[\s\S]*?<\/sheetViews>/.test(updated)) {
    updated = updated.replace(/<sheetViews[\s\S]*?<\/sheetViews>/, sheetViewsXml);
  } else if (/<dimension[^>]*\/>/.test(updated)) {
    updated = updated.replace(/(<dimension[^>]*\/>)/, `$1${sheetViewsXml}`);
  }

  updated = updated.replace(/<row r="1"([^>]*?)>/, (_m, attrs: string) => {
    const cleaned = attrs.replace(/\s*(?:ht|customHeight)="[^"]*"/g, '');
    return `<row r="1"${cleaned} ht="28" customHeight="1">`;
  });

  updated = updated.replace(
    /<c r="([A-Z]+)(\d+)"([^>]*?)(\/>|>[\s\S]*?<\/c>)/g,
    (_full, col: string, rowStr: string, rawAttrs: string, tail: string) => {
      const rowNum = Number(rowStr);
      const attrs = rawAttrs.replace(/\s*s="\d+"/, '');
      let s = 2;
      if (rowNum === 1) {
        s = 1;
      } else if (kind === 'SUMMARY') {
        if (col === 'A') s = 13;
        else if (rowNum === 6) s = 9;
        else if (rowNum >= 2 && rowNum <= 4) s = 8;
        else s = 2;
      } else if (kind === 'MANUAL') {
        const isOdd = rowNum % 2 === 1;
        if (MANUAL_TEXT_COLS.has(col)) s = isOdd ? 7 : 6;
        else if (MANUAL_CURRENCY_COLS.has(col)) s = 8;
        else if (MANUAL_DATETIME_COLS.has(col)) s = /\bt="(?:s|str)"/.test(attrs) ? (isOdd ? 3 : 2) : 9;
        else if (MANUAL_INT_COLS.has(col)) s = 10;
        else if (MANUAL_WRAP_COLS.has(col)) s = isOdd ? 5 : 4;
        else s = isOdd ? 3 : 2;
      } else {
        const isOdd = rowNum % 2 === 1;
        if (AUTO_TEXT_COLS.has(col)) s = isOdd ? 7 : 6;
        else if (AUTO_DATETIME_COLS.has(col)) s = /\bt="(?:s|str)"/.test(attrs) ? (isOdd ? 3 : 2) : 9;
        else if (AUTO_INT_COLS.has(col)) s = 10;
        else if (AUTO_FLOAT_COLS.has(col)) s = 11;
        else if (AUTO_LINK_COLS.has(col) && tail.includes('http')) s = 12;
        else if (AUTO_WRAP_COLS.has(col)) s = isOdd ? 5 : 4;
        else s = isOdd ? 3 : 2;
      }
      return `<c r="${col}${rowStr}" s="${s}"${attrs}${tail}`;
    },
  );
  return updated;
}

export function buildUnassignedLeadsWorkbook(params: {
  includeSummary: boolean;
  includeManual: boolean;
  includeAutomation: boolean;
  manualRows: ManualUnassignedExportRow[];
  automationRows: AutomationUnassignedExportRow[];
  summary: UnassignedSummaryMeta;
}): Buffer {
  const wb = xlsx.utils.book_new();
  const sheetKinds: Array<'SUMMARY' | 'MANUAL' | 'AUTOMATION'> = [];

  if (params.includeSummary) {
    xlsx.utils.book_append_sheet(wb, buildSummarySheet(params.summary), UNASSIGNED_SUMMARY_SHEET);
    sheetKinds.push('SUMMARY');
  }
  if (params.includeManual) {
    xlsx.utils.book_append_sheet(wb, buildManualSheet(params.manualRows), UNASSIGNED_MANUAL_SHEET);
    sheetKinds.push('MANUAL');
  }
  if (params.includeAutomation) {
    xlsx.utils.book_append_sheet(
      wb,
      buildAutomationSheet(params.automationRows),
      UNASSIGNED_AUTOMATION_SHEET,
    );
    sheetKinds.push('AUTOMATION');
  }

  const rawBuffer = xlsx.write(wb, {
    type: 'buffer',
    bookType: 'xlsx',
    compression: true,
  }) as Buffer;

  const stylesXml = buildUnassignedStylesXml();
  const entries = readZipEntries(rawBuffer).map((entry) => {
    if (entry.name === 'xl/styles.xml') {
      return replaceZipEntryXml(entry, stylesXml);
    }
    const m = /^xl\/worksheets\/sheet(\d+)\.xml$/.exec(entry.name);
    if (m) {
      const idx = Number(m[1]) - 1;
      const kind = sheetKinds[idx];
      if (kind) {
        return replaceZipEntryXml(entry, styleSheetXml(readZipEntryXml(entry), kind));
      }
    }
    return entry;
  });

  return writeZipEntries(entries);
}
