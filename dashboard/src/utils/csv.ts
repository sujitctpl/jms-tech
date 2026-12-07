export type CsvCell = string | number | boolean | null | undefined;

/** Quote a CSV field per RFC 4180 when it contains a delimiter, quote or newline. */
const escapeCell = (value: CsvCell): string => {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * Build a CSV and trigger a browser download.
 *
 * Uses a Blob URL rather than a `data:` URI: with `encodeURI`, any `#` in the
 * data (e.g. "Tracker #12" in visitor notes) is treated as a URL fragment and
 * everything after it is silently dropped from the file.
 */
export const downloadCsv = (filename: string, headers: string[], rows: CsvCell[][]): void => {
  const csv = [headers, ...rows].map((row) => row.map(escapeCell).join(',')).join('\r\n');
  // BOM so Excel opens UTF-8 correctly.
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 0);
};
