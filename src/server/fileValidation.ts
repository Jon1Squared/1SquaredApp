/**
 * Shared file type, magic-byte, and safety validation helpers (`src/server/fileValidation.ts`).
 *
 * Keeps evidence upload rules strictly unchanged at 11 MIME types while adding
 * correspondence-specific validation for `.txt`, `.eml`, and `.msg` (`R1198`).
 */

import { scanBytesForMalwareAndMacros } from '@platform/core';

/**
 * Strictly unchanged 11 MIME types for evidence uploads (PDF, JPEG, PNG, HEIC/HEIF,
 * Word `.doc`/`.docx`, Excel `.xls`/`.xlsx`, PowerPoint `.ppt`/`.pptx`).
 */
export const ALLOWED_EVIDENCE_MIMES: ReadonlySet<string> = new Set<string>([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/heic',
  'image/heif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

export const ALLOWED_SIGNED_ENGAGEMENT_MIMES: ReadonlySet<string> = new Set<string>([
  'application/pdf',
  'image/jpeg',
  'image/png',
]);

/**
 * Correspondence attachment allow-list: the 11 evidence types plus `.txt`, `.eml`, and `.msg`.
 */
export const ALLOWED_CORRESPONDENCE_MIMES: ReadonlySet<string> = new Set<string>([
  ...ALLOWED_EVIDENCE_MIMES,
  'text/plain',
  'message/rfc822',
  'application/vnd.ms-outlook',
]);

export const CORRESPONDENCE_MAX_ATTACHMENTS_PER_ENTRY = 10;
export const CORRESPONDENCE_DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const CORRESPONDENCE_MIN_ATTACHMENT_BYTES = 1024;
export const CORRESPONDENCE_MAX_CONFIGURABLE_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const CORRESPONDENCE_MAX_TOTAL_UPLOAD_BYTES = 25 * 1024 * 1024;

const HEIF_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'mif1',
  'msf1',
  'heif',
]);

const EXTENSION_TO_MIME: Readonly<Record<string, string>> = Object.freeze({
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.eml': 'message/rfc822',
  '.msg': 'application/vnd.ms-outlook',
});

const BLOCKED_EXTENSIONS = new Set([
  '.docm',
  '.dotm',
  '.xlsm',
  '.xltm',
  '.pptm',
  '.potm',
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.svgz',
  '.js',
  '.mjs',
  '.cjs',
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.ps1',
  '.sh',
  '.vbs',
  '.scr',
  '.com',
  '.msi',
]);

const OLE2_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

const RECOGNISED_EMAIL_HEADERS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'date',
  'message-id',
  'received',
  'return-path',
  'delivered-to',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'reply-to',
  'sender',
  'in-reply-to',
  'references',
  'dkim-signature',
  'authentication-results',
  'arc-seal',
  'arc-message-signature',
  'arc-authentication-results',
  'received-spf',
  'thread-topic',
  'thread-index',
  'x-mailer',
  'x-originating-ip',
  'x-sender',
]);

function hasOle2Signature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < OLE2_SIGNATURE.length) return false;
  for (let i = 0; i < OLE2_SIGNATURE.length; i += 1) {
    if (bytes[i] !== OLE2_SIGNATURE[i]) return false;
  }
  return true;
}

export function verifyEvidenceMagicBytes(
  bytes: Uint8Array,
  declaredMime: string,
): boolean {
  switch (declaredMime) {
    case 'application/pdf':
      return (
        bytes.byteLength >= 5 &&
        bytes[0] === 0x25 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x44 &&
        bytes[3] === 0x46 &&
        bytes[4] === 0x2d
      );
    case 'image/jpeg':
      return (
        bytes.byteLength >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff
      );
    case 'image/png':
      return (
        bytes.byteLength >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
      );
    case 'image/heic':
    case 'image/heif': {
      if (bytes.byteLength < 12) return false;
      const box = String.fromCharCode(
        bytes[4]!,
        bytes[5]!,
        bytes[6]!,
        bytes[7]!,
      );
      if (box !== 'ftyp') return false;
      const brand = String.fromCharCode(
        bytes[8]!,
        bytes[9]!,
        bytes[10]!,
        bytes[11]!,
      ).toLowerCase();
      return HEIF_BRANDS.has(brand);
    }
    case 'application/msword':
    case 'application/vnd.ms-excel':
    case 'application/vnd.ms-powerpoint':
      return hasOle2Signature(bytes);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation':
      return (
        bytes.byteLength >= 4 &&
        bytes[0] === 0x50 &&
        bytes[1] === 0x4b &&
        bytes[2] === 0x03 &&
        bytes[3] === 0x04
      );
    default:
      return false;
  }
}

function normalizeDeclaredMime(raw: string | null | undefined): string {
  return (raw ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

function extractExtension(fileName: string): string {
  const base = fileName.replace(/\\/g, '/').split('/').pop() ?? '';
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return '';
  return base.slice(dotIdx).toLowerCase();
}

export function sanitiseUploadFileName(rawFileName: string): string {
  const base = (rawFileName ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = base
    .replace(/[\r\n\0]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim();
  return (cleaned || 'attachment').slice(0, 180);
}

function hasBinaryControlBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!;
    if (b === 0x00) return true;
    // Disallow control bytes other than TAB (0x09), LF (0x0A), CR (0x0D), FF (0x0C)
    if (b < 0x09 || b === 0x0b || (b >= 0x0e && b < 0x20)) {
      return true;
    }
  }
  return false;
}

const UNDEFINED_WIN1252_BYTES = new Set<number>([0x81, 0x8d, 0x8f, 0x90, 0x9d]);

function hasKnownBinaryMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 4) {
    // PDF, PNG, ZIP/Office, OLE2, ELF, Mach-O
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return true;
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return true;
    if (hasOle2Signature(bytes)) return true;
    if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return true;
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true; // JPEG
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    return true; // MZ / PE executable
  }
  return false;
}

function hasDisallowedDecodedControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x00) return true;
    if (code < 0x09 || code === 0x0b || (code >= 0x0e && code < 0x20) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isValidPlainTextBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;

  // R1213: Accept UTF-16LE / UTF-16BE when a byte order mark is present.
  if (
    bytes.byteLength >= 2 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (bytes[0] === 0xfe && bytes[1] === 0xff))
  ) {
    if (bytes.byteLength % 2 !== 0) return false;
    const encoding = bytes[0] === 0xff ? 'utf-16le' : 'utf-16be';
    try {
      const decoded = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      return !hasDisallowedDecodedControlChars(decoded);
    } catch {
      return false;
    }
  }

  if (hasBinaryControlBytes(bytes)) return false;
  if (hasKnownBinaryMagic(bytes)) return false;

  // Strict UTF-8 check first.
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return !hasDisallowedDecodedControlChars(decoded);
  } catch {
    // R1213: Fall back to Windows-1252 (handles £, curly quotes, em-dashes, etc.).
    for (let i = 0; i < bytes.byteLength; i += 1) {
      const b = bytes[i]!;
      if (b === 0x7f || UNDEFINED_WIN1252_BYTES.has(b)) {
        return false;
      }
    }
    try {
      const decoded = new TextDecoder('windows-1252', { fatal: true }).decode(bytes);
      return !hasDisallowedDecodedControlChars(decoded);
    } catch {
      return false;
    }
  }
}

function isValidEmlBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  const sample = bytes.subarray(0, Math.min(bytes.byteLength, 32 * 1024));
  if (hasBinaryControlBytes(sample)) return false;

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: false }).decode(sample);
  } catch {
    return false;
  }

  // Strip optional UTF-8 BOM.
  if (text.startsWith('\uFEFF')) {
    text = text.slice(1);
  }

  const lines = text.split(/\r?\n/);
  let recognisedHeaderCount = 0;
  let seenHeader = false;
  for (const line of lines.slice(0, 120)) {
    if (line.trim() === '') {
      break;
    }
    // RFC 5322 folded continuation line
    if (/^[ \t]+/.test(line)) {
      if (!seenHeader) return false;
      continue;
    }
    const headerMatch = /^([A-Za-z][A-Za-z0-9-]*):/.exec(line);
    if (!headerMatch) {
      // Allow optional mbox "From " envelope line only as the very first line
      if (!seenHeader && /^From \S+/.test(line)) {
        continue;
      }
      return false;
    }
    seenHeader = true;
    const headerName = headerMatch[1]!.toLowerCase();
    if (RECOGNISED_EMAIL_HEADERS.has(headerName) || headerName.startsWith('x-')) {
      recognisedHeaderCount += 1;
    }
  }
  return recognisedHeaderCount >= 1;
}

export type CorrespondenceFileValidationResult =
  | {
      readonly ok: true;
      readonly fileName: string;
      readonly mimeType: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | 'VALIDATION_ERROR'
        | 'UNSUPPORTED_MEDIA_TYPE'
        | 'PAYLOAD_TOO_LARGE'
        | 'CORRESPONDENCE_MALWARE_DETECTED';
      readonly error: string;
    };

/**
 * Validates a correspondence attachment (`R1198`):
 * - Infers canonical MIME type from the extension when browsers send an empty type
 *   or `application/octet-stream` (common for `.msg` and `.eml` on Windows).
 * - Requires extension, resolved MIME type, and file contents to agree.
 * - Runs `scanBytesForMalwareAndMacros` (basic check of the first 256 KB; does not
 *   change the scanner).
 */
export function validateCorrespondenceAttachmentFile(input: {
  readonly fileName: string;
  readonly declaredContentType: string | null | undefined;
  readonly bytes: Uint8Array;
  readonly maxBytes: number;
}): CorrespondenceFileValidationResult {
  const safeName = sanitiseUploadFileName(input.fileName);
  const ext = extractExtension(safeName);

  if (!ext || BLOCKED_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: `The file type for "${safeName}" is not supported.`,
    };
  }

  const canonicalMime = EXTENSION_TO_MIME[ext];
  if (!canonicalMime || !ALLOWED_CORRESPONDENCE_MIMES.has(canonicalMime)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: `The file type for "${safeName}" is not supported.`,
    };
  }

  if (input.bytes.byteLength === 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      error: `"${safeName}" is empty and cannot be attached.`,
    };
  }

  if (input.bytes.byteLength > input.maxBytes) {
    const mb = (input.maxBytes / (1024 * 1024)).toFixed(
      input.maxBytes % (1024 * 1024) === 0 ? 0 : 1,
    );
    return {
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
      error: `"${safeName}" is too large. The limit is ${mb} MB per file.`,
    };
  }

  const declared = normalizeDeclaredMime(input.declaredContentType);
  // R1198: Infer from extension when browser sends empty or generic application/octet-stream.
  const effectiveMime =
    !declared || declared === 'application/octet-stream'
      ? canonicalMime
      : declared;

  if (effectiveMime !== canonicalMime) {
    return {
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: `The file extension and content type for "${safeName}" do not match.`,
    };
  }

  let contentMatches = false;
  if (canonicalMime === 'text/plain') {
    contentMatches = isValidPlainTextBytes(input.bytes);
  } else if (canonicalMime === 'message/rfc822') {
    contentMatches = isValidEmlBytes(input.bytes);
  } else if (canonicalMime === 'application/vnd.ms-outlook') {
    contentMatches = hasOle2Signature(input.bytes);
  } else {
    contentMatches = verifyEvidenceMagicBytes(input.bytes, canonicalMime);
  }

  if (!contentMatches) {
    return {
      ok: false,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: `The contents of "${safeName}" do not match its file type.`,
    };
  }

  if (scanBytesForMalwareAndMacros(input.bytes, safeName) !== 'clean') {
    return {
      ok: false,
      code: 'CORRESPONDENCE_MALWARE_DETECTED',
      error: `"${safeName}" failed a basic safety check and cannot be attached.`,
    };
  }

  return {
    ok: true,
    fileName: safeName,
    mimeType: canonicalMime,
  };
}
