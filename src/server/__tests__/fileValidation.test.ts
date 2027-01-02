import { describe, expect, it } from 'vitest';
import {
  ALLOWED_CORRESPONDENCE_MIMES,
  ALLOWED_EVIDENCE_MIMES,
  ALLOWED_SIGNED_ENGAGEMENT_MIMES,
  validateCorrespondenceAttachmentFile,
  verifyEvidenceMagicBytes,
} from '../fileValidation';

const PDF_BYTES = new TextEncoder().encode('%PDF-1.4\n1 0 obj<<>>endobj\n');
const OLE2_MSG_BYTES = new Uint8Array([
  0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00, 0x00, 0x00,
]);
const EML_BYTES = new TextEncoder().encode(
  'From: sender@example.test\r\nTo: client@example.test\r\nSubject: Hello\r\n\r\nPlain text body.\r\n',
);
const TXT_BYTES = new TextEncoder().encode('Notes from phone call.\n');
const MAX_10MB = 10 * 1024 * 1024;

describe('fileValidation: evidence unchanged (11 types) and correspondence rules (R1198)', () => {
  it('keeps ALLOWED_EVIDENCE_MIMES strictly at 11 types (no .txt, .eml, .msg)', () => {
    expect(ALLOWED_EVIDENCE_MIMES.size).toBe(11);
    expect(ALLOWED_EVIDENCE_MIMES.has('text/plain')).toBe(false);
    expect(ALLOWED_EVIDENCE_MIMES.has('message/rfc822')).toBe(false);
    expect(ALLOWED_EVIDENCE_MIMES.has('application/vnd.ms-outlook')).toBe(false);
    expect(ALLOWED_SIGNED_ENGAGEMENT_MIMES.size).toBe(3);
    expect(ALLOWED_CORRESPONDENCE_MIMES.size).toBe(14);
    expect(verifyEvidenceMagicBytes(PDF_BYTES, 'application/pdf')).toBe(true);
    expect(verifyEvidenceMagicBytes(TXT_BYTES, 'text/plain')).toBe(false);
  });

  it('R1198: infers MIME from extension when browser sends empty type or application/octet-stream', () => {
    const msgEmpty = validateCorrespondenceAttachmentFile({
      fileName: 'email.msg',
      declaredContentType: '',
      bytes: OLE2_MSG_BYTES,
      maxBytes: MAX_10MB,
    });
    expect(msgEmpty).toEqual({
      ok: true,
      fileName: 'email.msg',
      mimeType: 'application/vnd.ms-outlook',
    });

    const msgOctet = validateCorrespondenceAttachmentFile({
      fileName: 'email.msg',
      declaredContentType: 'application/octet-stream',
      bytes: OLE2_MSG_BYTES,
      maxBytes: MAX_10MB,
    });
    expect(msgOctet.ok).toBe(true);

    const emlEmpty = validateCorrespondenceAttachmentFile({
      fileName: 'thread.eml',
      declaredContentType: '',
      bytes: EML_BYTES,
      maxBytes: MAX_10MB,
    });
    expect(emlEmpty).toEqual({
      ok: true,
      fileName: 'thread.eml',
      mimeType: 'message/rfc822',
    });

    const emlOctet = validateCorrespondenceAttachmentFile({
      fileName: 'thread.eml',
      declaredContentType: 'application/octet-stream',
      bytes: EML_BYTES,
      maxBytes: MAX_10MB,
    });
    expect(emlOctet.ok).toBe(true);

    const txtOk = validateCorrespondenceAttachmentFile({
      fileName: 'notes.txt',
      declaredContentType: 'text/plain; charset=utf-8',
      bytes: TXT_BYTES,
      maxBytes: MAX_10MB,
    });
    expect(txtOk).toEqual({
      ok: true,
      fileName: 'notes.txt',
      mimeType: 'text/plain',
    });
  });

  it('requires extension, declared type, and content to agree', () => {
    // Mismatched declared MIME
    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'fake.pdf',
        declaredContentType: 'text/plain',
        bytes: PDF_BYTES,
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' });

    // .eml without email headers
    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'bad.eml',
        declaredContentType: 'message/rfc822',
        bytes: TXT_BYTES,
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' });

    // .msg without OLE2 signature
    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'bad.msg',
        declaredContentType: 'application/vnd.ms-outlook',
        bytes: TXT_BYTES,
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' });

    // .txt containing binary null bytes
    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'binary.txt',
        declaredContentType: 'text/plain',
        bytes: new Uint8Array([0x41, 0x00, 0x42]),
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' });
  });

  it('rejects macro-enabled Office files, HTML, SVG, JS, executables, empty files, oversize files, and malware payloads', () => {
    for (const name of ['a.docm', 'a.xlsm', 'a.pptm', 'a.html', 'a.svg', 'a.js', 'a.exe']) {
      expect(
        validateCorrespondenceAttachmentFile({
          fileName: name,
          declaredContentType: '',
          bytes: TXT_BYTES,
          maxBytes: MAX_10MB,
        }),
      ).toMatchObject({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' });
    }

    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'empty.txt',
        declaredContentType: 'text/plain',
        bytes: new Uint8Array(),
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });

    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'big.txt',
        declaredContentType: 'text/plain',
        bytes: new Uint8Array(2048).fill(0x61),
        maxBytes: 1024,
      }),
    ).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });

    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'bad.txt',
        declaredContentType: 'text/plain',
        bytes: new TextEncoder().encode('MALWARE_TEST_PAYLOAD'),
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: false, code: 'CORRESPONDENCE_MALWARE_DETECTED' });
  });

  it('R1213: accepts Windows-1252 (£, curly quotes), UTF-16LE/BE with BOM, and .eml headers without space after colon; still rejects binary', () => {
    // Windows-1252: "Fee £500 “agreed”\r\n"
    const win1252Bytes = new Uint8Array([
      0x46, 0x65, 0x65, 0x20, 0xa3, 0x35, 0x30, 0x30, 0x20,
      0x93, 0x61, 0x67, 0x72, 0x65, 0x65, 0x64, 0x94, 0x0d, 0x0a,
    ]);
    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'win1252.txt',
        declaredContentType: 'text/plain',
        bytes: win1252Bytes,
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: true, mimeType: 'text/plain' });

    // UTF-16LE with BOM: "Hi £"
    const utf16LeBytes = new Uint8Array([
      0xff, 0xfe, 0x48, 0x00, 0x69, 0x00, 0x20, 0x00, 0xa3, 0x00,
    ]);
    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'utf16le.txt',
        declaredContentType: 'text/plain',
        bytes: utf16LeBytes,
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: true, mimeType: 'text/plain' });

    // UTF-16BE with BOM: "Hi £"
    const utf16BeBytes = new Uint8Array([
      0xfe, 0xff, 0x00, 0x48, 0x00, 0x69, 0x00, 0x20, 0x00, 0xa3,
    ]);
    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'utf16be.txt',
        declaredContentType: 'text/plain',
        bytes: utf16BeBytes,
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: true, mimeType: 'text/plain' });

    // Undefined Windows-1252 control byte (0x81) still rejected
    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'bad-win1252.txt',
        declaredContentType: 'text/plain',
        bytes: new Uint8Array([0x41, 0x81, 0x42]),
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' });

    // .eml header with no space after colon
    const noSpaceEml = new TextEncoder().encode(
      'Subject:Hello\r\nFrom:a@example.test\r\n\r\nBody text.\r\n',
    );
    expect(
      validateCorrespondenceAttachmentFile({
        fileName: 'nospace.eml',
        declaredContentType: 'message/rfc822',
        bytes: noSpaceEml,
        maxBytes: MAX_10MB,
      }),
    ).toMatchObject({ ok: true, mimeType: 'message/rfc822' });
  });
});
