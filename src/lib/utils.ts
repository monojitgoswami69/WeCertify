/**
 * Utility functions for download, template substitution, email validation, and error reporting
 */

import type { EmailDeliveryRecord, CertificateGenerationRecord } from '../types';

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  // Defer revocation by 1.5s to ensure Safari (macOS/iOS/iPadOS) and Firefox
  // download managers finish reading the blob stream before it is unmapped
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 1500);
}

/**
 * Robust template variable substitution supporting case-insensitive,
 * space-insensitive, and underscore-insensitive matching (e.g., {{Academic Year}} -> "AcademicYear").
 *
 * A normalized lookup map is memoized per `data` object (WeakMap) so the
 * fuzzy search is O(keys) once + O(1) per {{var}}, instead of O(vars*keys).
 */
const normalizedMapCache = new WeakMap<Record<string, string>, Record<string, string>>();

function getNormalizedMap(data: Record<string, string>): Record<string, string> {
  let map = normalizedMapCache.get(data);
  if (!map) {
    map = {};
    for (const k of Object.keys(data)) {
      map[k.toLowerCase().replace(/[\s_\-]/g, '')] = k;
    }
    normalizedMapCache.set(data, map);
  }
  return map;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Substitutes {{field}} placeholders with row values. Pass `{ html: true }` when
 * the template is HTML: CSV values are untrusted and must not inject markup.
 */
export function replaceTemplateVariables(
  template: string,
  data: Record<string, string>,
  options: { html?: boolean } = {}
): string {
  if (!template) return '';
  const map = getNormalizedMap(data);
  const format = (value: string) => (options.html ? escapeHtml(String(value)) : String(value));
  return template.replace(/\{\{([^}]+)\}\}/g, (match, rawKey) => {
    const key = rawKey.trim();

    // 1. Exact key match
    if (data[key] !== undefined && data[key] !== null) return format(data[key]);

    // 2. Fuzzy case & space insensitive match
    const normalizedKey = key.toLowerCase().replace(/[\s_\-]/g, '');
    const foundKey = map[normalizedKey];

    if (foundKey && data[foundKey] !== undefined && data[foundKey] !== null) {
      return format(data[foundKey]);
    }

    return match;
  });
}

/**
 * Validates email syntax strictly and checks for common domain typos.
 */
export function validateEmailAddress(rawEmail: string): { valid: boolean; email: string; warning?: string } {
  const email = (rawEmail || '').trim();
  if (!email) {
    return { valid: false, email: '', warning: 'Email is empty' };
  }

  // RFC-5322 strict email syntax regex
  const emailRegex = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

  if (!emailRegex.test(email)) {
    return { valid: false, email, warning: 'Invalid email syntax format' };
  }

  // Domain typo detection
  const domain = email.split('@')[1]?.toLowerCase();
  const typos: Record<string, string> = {
    'gmaill.com': 'gmail.com',
    'gamil.com': 'gmail.com',
    'gmial.com': 'gmail.com',
    'gmal.com': 'gmail.com',
    'yaho.com': 'yahoo.com',
    'yaho.co.in': 'yahoo.co.in',
    'hotmial.com': 'hotmail.com',
    'outlok.com': 'outlook.com',
  };

  if (domain && typos[domain]) {
    return {
      valid: true,
      email,
      warning: `Possible email domain typo: "${domain}" (did you mean "${typos[domain]}"?)`,
    };
  }

  return { valid: true, email };
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sanitizeFilename(text: string): string {
  let safe = (text || '')
    .replace(/[/\\?%*:|"<>]/g, '')
    .replace(/[^a-zA-Z0-9\s\-_.]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[. ]+$/, ''); // Disallow trailing dot or space on Windows

  if (!safe || WINDOWS_RESERVED_NAMES.test(safe)) {
    safe = safe ? `${safe}_file` : 'certificate';
  }

  return safe.substring(0, 60) || 'certificate';
}

export interface ErrorRecord {
  rowIndex: number;
  name: string;
  email?: string;
  error: string;
}

/**
 * Escapes one CSV cell. Quote-wraps per RFC 4180 and neutralizes formula
 * injection: a leading =, +, -, @ (or tab/CR) would otherwise be executed as
 * a formula/DDE call by Excel or LibreOffice when a recipient opens the export.
 * Recipient names and emails originate from uploaded spreadsheets, so every
 * export path must run untrusted values through this helper.
 */
export function csvCell(value: string | null | undefined): string {
  const raw = String(value ?? '');
  const guarded = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${guarded.replace(/"/g, '""')}"`;
}

export function generateErrorReportCsv(
  errors: ErrorRecord[],
  type: 'email' | 'generation'
): string {
  const headers = type === 'email' ? ['Row', 'Name', 'Email', 'Error'] : ['Row', 'Name', 'Error'];

  const rows = errors.map((err) => {
    const rowNum = String(err.rowIndex);
    if (type === 'email') {
      return [rowNum, csvCell(err.name), csvCell(err.email), csvCell(err.error)];
    } else {
      return [rowNum, csvCell(err.name), csvCell(err.error)];
    }
  });

  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export function downloadErrorReport(errors: ErrorRecord[], type: 'email' | 'generation'): void {
  const csvContent = generateErrorReportCsv(errors, type);
  const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const dateStr = new Date().toISOString().split('T')[0];
  const filename = `failed_${type === 'email' ? 'emails' : 'certificates'}_${dateStr}.csv`;
  downloadBlob(blob, filename);
}

export function generateFullDeliveryReportCsv(
  records: EmailDeliveryRecord[],
  eventName?: string
): string {
  const headers = ['Row', 'Recipient Name', 'Email Address', 'Delivery Status', 'Timestamp', 'Diagnostics / Reason', 'Event'];
  const rows = records.map((rec) => [
    String(rec.rowIndex),
    csvCell(rec.name),
    csvCell(rec.email),
    csvCell(rec.status.toUpperCase()),
    csvCell(rec.timestamp || ''),
    csvCell(rec.error || (rec.status === 'sent' ? 'Accepted by Gmail' : '')),
    csvCell(eventName || ''),
  ]);

  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export function downloadFullDeliveryReport(
  records: EmailDeliveryRecord[],
  eventName?: string,
  report: 'all' | 'issues' = 'all',
): void {
  const csvContent = generateFullDeliveryReportCsv(records, eventName);
  const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const dateStr = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const safeEvent = eventName ? `${sanitizeFilename(eventName)}_` : '';
  const filename = `delivery_${report === 'issues' ? 'issues' : 'report'}_${safeEvent}${dateStr}.csv`;
  downloadBlob(blob, filename);
}

export function generateFullGenerationReportCsv(
  records: CertificateGenerationRecord[],
  eventName?: string
): string {
  const headers = [
    'Row',
    'Recipient Name',
    'Filename',
    'Generation Status',
    'Formats',
    'Certificate ID',
    'Verification URL',
    'Timestamp',
    'Diagnostics / Error',
    'Event',
  ];

  const rows = records.map((rec) => [
    String(rec.rowIndex),
    csvCell(rec.name),
    csvCell(rec.filename),
    csvCell(rec.status.toUpperCase()),
    csvCell((rec.formats || []).join('+')),
    csvCell(rec.certId || ''),
    csvCell(rec.verificationUrl || ''),
    csvCell(rec.timestamp || ''),
    csvCell(rec.error || (rec.status === 'generated' ? 'Successfully Generated' : '')),
    csvCell(eventName || ''),
  ]);

  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export function downloadFullGenerationReport(
  records: CertificateGenerationRecord[],
  eventName?: string
): void {
  const csvContent = generateFullGenerationReportCsv(records, eventName);
  const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const dateStr = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const safeEvent = eventName ? `${sanitizeFilename(eventName)}_` : '';
  const filename = `generation_report_${safeEvent}${dateStr}.csv`;
  downloadBlob(blob, filename);
}

/**
 * Resiliently resolves the text value for a certificate text box from a data row.
 * Handles exact key matches, whitespace-trimmed matches, case-insensitive matches,
 * and common aliases (e.g. 'Name' <-> 'Full Name' <-> 'recipientName').
 */
export function resolveFieldValue(
  field: string | undefined | null,
  row: Record<string, string> | undefined | null
): string {
  if (!field || !row) return '';

  // 1. Direct exact match
  if (Object.hasOwn(row, field) && row[field] !== undefined && row[field] !== null && String(row[field]).trim() !== '') {
    return String(row[field]);
  }

  // 2. Trimmed exact match
  const trimmedField = field.trim();
  if (Object.hasOwn(row, trimmedField) && row[trimmedField] !== undefined && row[trimmedField] !== null && String(row[trimmedField]).trim() !== '') {
    return String(row[trimmedField]);
  }

  // 3. Case-insensitive key match
  const lowerField = trimmedField.toLowerCase();
  const matchedKey = Object.keys(row).find(
    (k) => k.trim().toLowerCase() === lowerField
  );
  if (matchedKey && row[matchedKey] !== undefined && row[matchedKey] !== null && String(row[matchedKey]).trim() !== '') {
    return String(row[matchedKey]);
  }

  // 4. Common name aliases (handles spaces, underscores, hyphens, and case differences)
  const normalizedField = lowerField.replace(/[\s_\-]/g, '');
  const nameAliases = [
    'name',
    'fullname',
    'recipientname',
    'studentname',
    'participantname',
    'candidatename',
    'membername',
  ];
  if (nameAliases.includes(normalizedField)) {
    for (const alias of nameAliases) {
      const k = Object.keys(row).find(
        (key) => key.toLowerCase().replace(/[\s_\-]/g, '') === alias
      );
      if (k && row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') {
        return String(row[k]);
      }
    }
  }

  // 5. Common email aliases
  const emailAliases = ['email', 'emailaddress', 'recipientemail', 'mail'];
  if (emailAliases.includes(normalizedField)) {
    for (const alias of emailAliases) {
      const k = Object.keys(row).find(
        (key) => key.toLowerCase().replace(/[\s_\-]/g, '') === alias
      );
      if (k && row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') {
        return String(row[k]);
      }
    }
  }

  // 6. Common date aliases
  const dateAliases = ['date', 'issuedate', 'issuedat', 'dateofissue'];
  if (dateAliases.includes(normalizedField)) {
    for (const alias of dateAliases) {
      const k = Object.keys(row).find(
        (key) => key.toLowerCase().replace(/[\s_\-]/g, '') === alias
      );
      if (k && row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') {
        return String(row[k]);
      }
    }
  }

  return '';
}

/**
 * Reconstructs a virtual CSV File object and row records from participant data.
 * Used when auto-populating Studio from a saved event batch.
 */
export function buildVirtualCsvFile(
  eventName: string,
  participants: Array<{
    recipientName: string;
    recipientEmail?: string | null;
    rowData?: Record<string, string> | null;
  }>
): { file: File; headers: string[]; rows: Array<Record<string, string>> } {
  const headersSet = new Set<string>();
  const rows: Array<Record<string, string>> = [];

  for (const p of participants) {
    let row: Record<string, string> = {};
    if (p.rowData && typeof p.rowData === 'object' && Object.keys(p.rowData).length > 0) {
      row = { ...p.rowData };
    }

    // Check if any recipient name key exists in row
    const existingNameKey = Object.keys(row).find((k) => {
      const lower = k.trim().toLowerCase();
      return (
        lower === 'name' ||
        lower === 'full name' ||
        lower === 'fullname' ||
        lower === 'recipientname' ||
        lower === 'student name'
      );
    });

    const effectiveName = (p.recipientName || '').trim();
    if (!existingNameKey && effectiveName) {
      row['Name'] = effectiveName;
    } else if (existingNameKey && !row[existingNameKey] && effectiveName) {
      row[existingNameKey] = effectiveName;
    }

    // Check if any email key exists in row
    const existingEmailKey = Object.keys(row).find((k) => {
      const lower = k.trim().toLowerCase();
      return (
        lower === 'email' ||
        lower === 'mail' ||
        lower === 'emailaddress' ||
        lower === 'recipientemail'
      );
    });

    const effectiveEmail = (p.recipientEmail || '').trim();
    if (!existingEmailKey && effectiveEmail) {
      row['Email'] = effectiveEmail;
    } else if (existingEmailKey && !row[existingEmailKey] && effectiveEmail) {
      row[existingEmailKey] = effectiveEmail;
    }

    Object.keys(row).forEach((k) => headersSet.add(k));
    rows.push(row);
  }

  if (headersSet.size === 0) {
    headersSet.add('Name');
  }

  const headers = Array.from(headersSet);
  const csvLines = [
    headers.map((h) => `"${h.replace(/"/g, '""')}"`).join(','),
    ...rows.map((r) =>
      headers.map((h) => `"${(r[h] ?? '').toString().replace(/"/g, '""')}"`).join(',')
    ),
  ];
  const csvContent = csvLines.join('\n');
  const csvBlob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const filename = `${sanitizeFilename(eventName || 'event')}.csv`;
  const file = new File([csvBlob], filename, { type: 'text/csv' });

  return { file, headers, rows };
}

/**
 * Feature detection for File System Access API (Chromium-based browsers).
 */
export function hasFileSystemAccess(): boolean {
  return typeof window !== 'undefined' && 'showSaveFilePicker' in window;
}

/**
 * Pipes a ReadableStream directly to disk via the File System Access API.
 * Eliminates keeping giant ZIP blobs in memory.
 */
export async function streamToFile(
  stream: ReadableStream<Uint8Array>,
  filename: string
): Promise<boolean> {
  type SaveFilePicker = (opts: {
    suggestedName: string;
    types?: { description?: string; accept: Record<string, string[]> }[];
  }) => Promise<{
    createWritable: () => Promise<WritableStream<Uint8Array> & { close: () => Promise<void> }>;
  }>;

  const picker = (window as unknown as { showSaveFilePicker: SaveFilePicker }).showSaveFilePicker;
  let handle;
  try {
    handle = await picker({
      suggestedName: filename,
      types: [
        {
          description: 'ZIP archive',
          accept: { 'application/zip': ['.zip'] },
        },
      ],
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return false;
    throw err;
  }

  const writable = await handle.createWritable();
  await stream.pipeTo(writable);
  return true;
}

/**
 * Safely converts an image source (data URL, blob URL, or HTTP URL) into a Blob.
 * For data: URLs, it decodes base64 in memory without calling window.fetch,
 * avoiding CSP connect-src restrictions and browser data URL length limits.
 */
export async function imageSourceToBlob(source: string): Promise<Blob> {
  if (source.startsWith('data:')) {
    const commaIdx = source.indexOf(',');
    if (commaIdx === -1) {
      throw new Error('Invalid data URL format: missing comma separator');
    }
    const header = source.slice(0, commaIdx);
    const payload = source.slice(commaIdx + 1);
    const mimeMatch = header.match(/data:([^;,]+)/);
    const mimeType = mimeMatch ? mimeMatch[1] : 'image/png';

    if (header.includes(';base64')) {
      const binaryString = atob(payload);
      const len = binaryString.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      return new Blob([bytes], { type: mimeType });
    }

    return new Blob([decodeURIComponent(payload)], { type: mimeType });
  }

  const res = await fetch(source);
  if (!res.ok) {
    throw new Error(`Failed to load image source: ${res.statusText}`);
  }
  return await res.blob();
}

/**
 * Converts an image source (data URL or regular URL) to a File object.
 */
export async function imageSourceToFile(source: string, filename: string): Promise<File> {
  const blob = await imageSourceToBlob(source);
  return new File([blob], filename, { type: blob.type || 'image/png' });
}

