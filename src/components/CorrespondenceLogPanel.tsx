'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type {
  CorrespondenceCategory,
  CorrespondenceChannel,
  CorrespondenceDirection,
} from '@platform/core';
import {
  CORRESPONDENCE_CATEGORY_LABELS,
  CORRESPONDENCE_CHANNEL_LABELS,
  CORRESPONDENCE_DIRECTION_LABELS,
  getCorrespondenceDeliveryStatusLabel,
  isCorrespondenceDeliveryFailure,
  type CorrespondencePanelEntry,
} from '@/domain/correspondenceLabels';
import {
  issueCorrespondenceAttachmentDownloadAction,
  logManualCorrespondenceAction,
  markCorrespondenceMisfiledAction,
  refileCorrespondenceEntryAction,
} from '@/app/actions';

export interface CorrespondenceRefileTargetOption {
  readonly id: string;
  readonly label: string;
}

interface CorrespondenceLogPanelProps {
  readonly entries: readonly CorrespondencePanelEntry[];
  readonly hasMore?: boolean;
  readonly emailProviderDisabled?: boolean;
  readonly canDownloadAttachments?: boolean;
  readonly emptyMessage?: string;
  readonly parentType?: 'matter' | 'enquiry' | 'quote';
  readonly parentId?: string;
  readonly canLogCorrespondence?: boolean;
  readonly canEditCorrespondence?: boolean;
  readonly allowedCategories?: readonly string[];
  readonly maxAttachmentBytes?: number;
  readonly refileMatterOptions?: readonly CorrespondenceRefileTargetOption[];
  readonly refileEnquiryOptions?: readonly CorrespondenceRefileTargetOption[];
  readonly refileQuoteOptions?: readonly CorrespondenceRefileTargetOption[];
  readonly linkablePeople?: readonly CorrespondenceRefileTargetOption[];
  readonly linkableOrganisations?: readonly CorrespondenceRefileTargetOption[];
}

const CHANNELS: readonly CorrespondenceChannel[] = [
  'email',
  'letter',
  'phone',
  'meeting',
  'portal',
  'other',
];

const DIRECTIONS: readonly CorrespondenceDirection[] = [
  'inbound',
  'outbound',
  'internal_note',
];

const MAX_FILES = 10;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;

function makeRequestKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `cor-req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatUkDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function currentUkDateTimeLocal(): string {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day}T${hour}:${map.minute}`;
}

function ukDateTimeLocalToIso(localValue: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(localValue.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0);
  if (!Number.isFinite(utcGuess)) return null;

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(utcGuess));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const londonHour = map.hour === '24' ? 0 : Number(map.hour);
  const londonAsUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    londonHour,
    Number(map.minute),
    Number(map.second),
  );
  const offsetMs = londonAsUtc - utcGuess;
  return new Date(utcGuess - offsetMs).toISOString();
}

function formatLimitMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
}

export function CorrespondenceLogPanel({
  entries,
  hasMore = false,
  emailProviderDisabled = false,
  canDownloadAttachments = false,
  emptyMessage = 'No correspondence has been logged yet.',
  parentType,
  parentId,
  canLogCorrespondence = false,
  canEditCorrespondence = false,
  allowedCategories = ['general'],
  maxAttachmentBytes = DEFAULT_MAX_FILE_BYTES,
  refileMatterOptions = [],
  refileEnquiryOptions = [],
  refileQuoteOptions = [],
  linkablePeople = [],
  linkableOrganisations = [],
}: CorrespondenceLogPanelProps) {
  const router = useRouter();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  // Log correspondence modal state
  const [logModalOpen, setLogModalOpen] = useState(false);
  const [logRequestKey, setLogRequestKey] = useState<string>('');
  const [logChannel, setLogChannel] = useState<CorrespondenceChannel>('phone');
  const [logDirection, setLogDirection] = useState<CorrespondenceDirection>('inbound');
  const [logCategory, setLogCategory] = useState<CorrespondenceCategory>(
    (allowedCategories[0] as CorrespondenceCategory) ?? 'general',
  );
  const [logOccurredAt, setLogOccurredAt] = useState<string>('');
  const [logSubject, setLogSubject] = useState('');
  const [logSummary, setLogSummary] = useState('');
  const [logBody, setLogBody] = useState('');
  const [logSender, setLogSender] = useState('');
  const [logRecipients, setLogRecipients] = useState('');
  const [logLinkedPersonIds, setLogLinkedPersonIds] = useState<string[]>([]);
  const [logLinkedOrgIds, setLogLinkedOrgIds] = useState<string[]>([]);
  const [logFiles, setLogFiles] = useState<File[]>([]);
  const [logError, setLogError] = useState<string | null>(null);
  const [logSaving, setLogSaving] = useState(false);

  // Flag misfiled dialog state
  const [misfiledTarget, setMisfiledTarget] = useState<CorrespondencePanelEntry | null>(null);
  const [misfiledReason, setMisfiledReason] = useState('');
  const [misfiledError, setMisfiledError] = useState<string | null>(null);
  const [misfiledSaving, setMisfiledSaving] = useState(false);

  // Refile dialog state
  const [refileTargetEntry, setRefileTargetEntry] = useState<CorrespondencePanelEntry | null>(null);
  const [refileRequestKey, setRefileRequestKey] = useState('');
  const [refileParentType, setRefileParentType] = useState<'matter' | 'enquiry' | 'quote'>('matter');
  const [refileParentId, setRefileParentId] = useState('');
  const [refileReason, setRefileReason] = useState('');
  const [refileError, setRefileError] = useState<string | null>(null);
  const [refileSaving, setRefileSaving] = useState(false);

  const safeCategories = (
    allowedCategories.length > 0 ? allowedCategories : ['general']
  ) as CorrespondenceCategory[];

  function openLogModal() {
    setLogRequestKey(makeRequestKey());
    setLogChannel('phone');
    setLogDirection('inbound');
    setLogCategory(safeCategories.includes('general') ? 'general' : safeCategories[0]!);
    setLogOccurredAt(currentUkDateTimeLocal());
    setLogSubject('');
    setLogSummary('');
    setLogBody('');
    setLogSender('');
    setLogRecipients('');
    setLogLinkedPersonIds([]);
    setLogLinkedOrgIds([]);
    setLogFiles([]);
    setLogError(null);
    setLogModalOpen(true);
  }

  function openMisfiledDialog(entry: CorrespondencePanelEntry) {
    setMisfiledTarget(entry);
    setMisfiledReason('');
    setMisfiledError(null);
  }

  function openRefileDialog(entry: CorrespondencePanelEntry) {
    setRefileTargetEntry(entry);
    setRefileRequestKey(makeRequestKey());
    setRefileParentType('matter');
    setRefileParentId('');
    setRefileReason('');
    setRefileError(null);
  }

  async function handleDownload(attachmentId: string) {
    setDownloadError(null);
    setDownloadingId(attachmentId);
    try {
      const res = await issueCorrespondenceAttachmentDownloadAction({
        attachmentId,
      });
      if (!res || !('ok' in res) || !res.ok) {
        setDownloadError('That attachment could not be downloaded.');
        return;
      }
      const a = document.createElement('a');
      a.href = res.downloadUrl;
      a.download = res.fileName;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      setDownloadError('That attachment could not be downloaded.');
    } finally {
      setDownloadingId(null);
    }
  }

  async function handleLogSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!parentType || !parentId) return;
    setLogError(null);

    const occurredAtIso = ukDateTimeLocalToIso(logOccurredAt);
    if (!occurredAtIso) {
      setLogError('Please enter a valid date and time.');
      return;
    }
    const recipients = logRecipients
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (logFiles.length > MAX_FILES) {
      setLogError(`You can attach up to ${MAX_FILES} files per entry.`);
      return;
    }
    let totalBytes = 0;
    for (const f of logFiles) {
      if (f.size > maxAttachmentBytes) {
        setLogError(
          `"${f.name}" is too large. The limit is ${formatLimitMb(maxAttachmentBytes)} per file.`,
        );
        return;
      }
      totalBytes += f.size;
    }
    if (totalBytes > MAX_TOTAL_BYTES) {
      setLogError('These files are too large together. The combined limit is 25 MB per entry.');
      return;
    }

    setLogSaving(true);
    try {
      if (logFiles.length > 0) {
        const fd = new FormData();
        fd.append('parentType', parentType);
        fd.append('parentId', parentId);
        fd.append('channel', logChannel);
        fd.append('direction', logDirection);
        fd.append('category', logCategory);
        fd.append('occurredAt', occurredAtIso);
        fd.append('subject', logSubject);
        fd.append('summary', logSummary);
        fd.append('bodyText', logBody);
        fd.append('senderDisplay', logSender);
        fd.append('recipients', JSON.stringify(recipients));
        fd.append('linkedPersonIds', JSON.stringify(logLinkedPersonIds));
        fd.append('linkedOrganisationIds', JSON.stringify(logLinkedOrgIds));
        fd.append('requestKey', logRequestKey);
        for (const f of logFiles) {
          fd.append('files', f);
        }
        const resp = await fetch('/api/correspondence/upload', {
          method: 'POST',
          body: fd,
        });
        const json = (await resp.json().catch(() => null)) as
          | { ok?: boolean; code?: string; error?: string }
          | null;
        if (!resp.ok || !json?.ok) {
          setLogError(json?.error ?? 'Could not save the correspondence entry. Please try again.');
          if (resp.status === 409 || json?.code === 'CONFLICT') {
            router.refresh();
          }
          return;
        }
      } else {
        const res = await logManualCorrespondenceAction({
          parentType,
          parentId,
          channel: logChannel,
          direction: logDirection,
          category: logCategory,
          occurredAt: occurredAtIso,
          subject: logSubject,
          summary: logSummary,
          bodyText: logBody,
          senderDisplay: logSender,
          recipients,
          linkedPersonIds: logLinkedPersonIds,
          linkedOrganisationIds: logLinkedOrgIds,
          requestKey: logRequestKey,
        });
        if (!res || !('ok' in res) || !res.ok) {
          const msg =
            res && 'error' in res && typeof res.error === 'string'
              ? res.error
              : res && 'message' in res && typeof res.message === 'string'
                ? res.message
                : 'Could not save the correspondence entry. Please try again.';
          setLogError(msg);
          if (res && 'code' in res && res.code === 'CONFLICT') {
            router.refresh();
          }
          return;
        }
      }
      setLogModalOpen(false);
      router.refresh();
    } catch {
      setLogError('Could not save the correspondence entry. Please try again.');
    } finally {
      setLogSaving(false);
    }
  }

  async function handleMisfiledSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!misfiledTarget) return;
    setMisfiledError(null);
    setMisfiledSaving(true);
    try {
      const res = await markCorrespondenceMisfiledAction({
        entryId: misfiledTarget.id,
        reason: misfiledReason,
      });
      if (!res || !('ok' in res) || !res.ok) {
        const msg =
          res && 'error' in res && typeof res.error === 'string'
            ? res.error
            : 'Could not mark this entry as misfiled.';
        setMisfiledError(msg);
        return;
      }
      setMisfiledTarget(null);
      router.refresh();
    } catch {
      setMisfiledError('Could not mark this entry as misfiled.');
    } finally {
      setMisfiledSaving(false);
    }
  }

  async function handleRefileSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!refileTargetEntry) return;
    setRefileError(null);
    setRefileSaving(true);
    try {
      const res = await refileCorrespondenceEntryAction({
        sourceEntryId: refileTargetEntry.id,
        targetParentType: refileParentType,
        targetParentId: refileParentId.trim(),
        ...(refileTargetEntry.isMisfiled ? {} : { reason: refileReason }),
        requestKey: refileRequestKey,
      });
      if (!res || !('ok' in res) || !res.ok) {
        const msg =
          res && 'error' in res && typeof res.error === 'string'
            ? res.error
            : 'Could not refile this entry.';
        setRefileError(msg);
        return;
      }
      setRefileTargetEntry(null);
      router.refresh();
    } catch {
      setRefileError('Could not refile this entry.');
    } finally {
      setRefileSaving(false);
    }
  }

  const activeRefileOptions =
    refileParentType === 'matter'
      ? refileMatterOptions
      : refileParentType === 'enquiry'
        ? refileEnquiryOptions
        : refileQuoteOptions;

  return (
    <section
      className="home-panel"
      data-testid="correspondence-log-panel"
      style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div className="muted" style={{ fontSize: 13, maxWidth: 680 }}>
          Automatic logging of client emails starts from deployment onwards.
          Earlier emails are not imported automatically, but you can log older
          emails, letters, calls, and meetings by hand.
        </div>
        {canLogCorrespondence && parentType && parentId ? (
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={openLogModal}
            data-testid="correspondence-log-open-btn"
          >
            Log correspondence
          </button>
        ) : null}
      </div>

      {emailProviderDisabled ? (
        <div
          role="status"
          data-testid="correspondence-email-disabled-banner"
          style={{
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid var(--border-subtle)',
            background: 'var(--bg-subtle, rgba(148,163,184,0.12))',
            fontSize: 13,
          }}
        >
          Outbound email is currently turned off in this environment. Messages
          queued here remain marked as <strong>Waiting to be sent</strong> and
          have not been sent.
        </div>
      ) : null}

      {downloadError ? (
        <div
          role="alert"
          style={{ color: 'var(--danger, #b91c1c)', fontSize: 13 }}
        >
          {downloadError}
        </div>
      ) : null}

      {entries.length === 0 ? (
        <div className="muted" style={{ fontSize: 14, padding: '16px 0' }}>
          {emptyMessage}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {entries.map((entry) => {
            const isExpanded = expandedId === entry.id;
            const statusLabel = getCorrespondenceDeliveryStatusLabel(
              entry.deliveryStatus,
            );
            const isFailure = isCorrespondenceDeliveryFailure(
              entry.deliveryStatus,
            );
            const statusTone =
              entry.deliveryStatus === 'sent'
                ? 'var(--success, #166534)'
                : isFailure
                  ? 'var(--danger, #b91c1c)'
                  : 'var(--text-muted, #475569)';

            return (
              <article
                key={entry.id}
                data-testid={`correspondence-entry-${entry.id}`}
                style={{
                  border: entry.isFromSearch
                    ? '2px solid var(--accent, #2563eb)'
                    : '1px solid var(--border-subtle)',
                  borderRadius: 8,
                  padding: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  opacity: entry.isMisfiled ? 0.72 : 1,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={{ fontWeight: 600, fontSize: 14 }}>
                        {entry.subject}
                      </span>
                      {entry.isFromSearch ? (
                        <span
                          className="status-pill status-pill--neutral"
                          data-testid={`correspondence-from-search-${entry.id}`}
                        >
                          From search
                        </span>
                      ) : null}
                      {entry.isRefiledCopy ? (
                        <span
                          className="status-pill status-pill--neutral"
                          data-testid={`correspondence-refiled-copy-${entry.id}`}
                        >
                          Refiled copy
                        </span>
                      ) : null}
                      {entry.isMisfiled ? (
                        <span
                          className="status-pill status-pill--warning"
                          data-testid={`correspondence-misfiled-badge-${entry.id}`}
                        >
                          Misfiled
                        </span>
                      ) : null}
                    </div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {CORRESPONDENCE_CHANNEL_LABELS[entry.channel]} ·{' '}
                      {CORRESPONDENCE_DIRECTION_LABELS[entry.direction]} ·{' '}
                      {CORRESPONDENCE_CATEGORY_LABELS[entry.category]} ·{' '}
                      {formatUkDateTime(entry.occurredAt)} · Logged by{' '}
                      {entry.loggedByDisplay}
                    </div>
                  </div>
                  <span
                    data-testid={`correspondence-status-${entry.id}`}
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: statusTone,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {statusLabel}
                  </span>
                </div>

                {entry.isMisfiled && entry.misfiledReason ? (
                  <div
                    data-testid={`correspondence-misfiled-reason-${entry.id}`}
                    style={{
                      fontSize: 12.5,
                      padding: '6px 10px',
                      borderRadius: 6,
                      background: 'var(--bg-subtle, rgba(245,158,11,0.1))',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <strong>Misfiled reason:</strong> {entry.misfiledReason}
                    {entry.refiledTo ? (
                      <>
                        {' · '}
                        <Link
                          href={entry.refiledTo.href}
                          data-testid={`correspondence-refiled-link-${entry.id}`}
                        >
                          View refiled copy ({entry.refiledTo.entryId})
                        </Link>
                      </>
                    ) : null}
                  </div>
                ) : null}

                {entry.summary ? (
                  <div style={{ fontSize: 13 }}>{entry.summary}</div>
                ) : null}

                <div style={{ fontSize: 12 }} className="muted">
                  From: {entry.senderDisplay}
                  {entry.recipients.length > 0
                    ? ` · To: ${entry.recipients.join(', ')}`
                    : ''}
                </div>

                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 8,
                    alignItems: 'center',
                  }}
                >
                  {entry.bodyText ? (
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() =>
                        setExpandedId(isExpanded ? null : entry.id)
                      }
                    >
                      {isExpanded ? 'Hide message' : 'Show message'}
                    </button>
                  ) : null}
                  {canEditCorrespondence && !entry.isMisfiled && !entry.isAnonymised ? (
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => openMisfiledDialog(entry)}
                      data-testid={`correspondence-flag-misfiled-${entry.id}`}
                    >
                      Flag as misfiled
                    </button>
                  ) : null}
                  {canEditCorrespondence && !entry.refiledTo && !entry.isAnonymised ? (
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => openRefileDialog(entry)}
                      data-testid={`correspondence-refile-${entry.id}`}
                    >
                      Refile
                    </button>
                  ) : null}
                </div>

                {isExpanded && entry.bodyText ? (
                  <pre
                    style={{
                      marginTop: 4,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      fontFamily: 'inherit',
                      fontSize: 13,
                      lineHeight: 1.5,
                      padding: 10,
                      borderRadius: 6,
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--bg-subtle, rgba(148,163,184,0.08))',
                    }}
                  >
                    {entry.bodyText}
                  </pre>
                ) : null}

                {entry.attachments.length > 0 ? (
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 8,
                      marginTop: 2,
                    }}
                  >
                    {entry.attachments.map((att) =>
                      canDownloadAttachments && !att.isAnonymised ? (
                        <button
                          key={att.id}
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={downloadingId === att.id}
                          onClick={() => handleDownload(att.id)}
                          data-testid={`correspondence-download-${att.id}`}
                        >
                          {downloadingId === att.id
                            ? 'Preparing download…'
                            : `Download ${att.fileName}`}
                        </button>
                      ) : (
                        <span
                          key={att.id}
                          className="muted"
                          style={{ fontSize: 12 }}
                        >
                          Attachment: {att.fileName}
                        </span>
                      ),
                    )}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}

      {hasMore ? (
        <div
          className="muted"
          data-testid="correspondence-truncated-notice"
          style={{ fontSize: 13 }}
        >
          Showing the 100 most recent entries.
        </div>
      ) : null}

      {/* MODAL: LOG CORRESPONDENCE */}
      {logModalOpen ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Log correspondence"
          onClick={() => !logSaving && setLogModalOpen(false)}
        >
          <div
            className="modal"
            style={{ maxWidth: 640, maxHeight: '90vh', overflowY: 'auto' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal__header">
              <h3 className="modal__title">Log correspondence</h3>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setLogModalOpen(false)}
                disabled={logSaving}
              >
                ✕
              </button>
            </div>
            <form
              onSubmit={handleLogSubmit}
              style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
            >
              {logError ? (
                <div role="alert" style={{ color: 'var(--danger, #b91c1c)', fontSize: 13 }}>
                  {logError}
                </div>
              ) : null}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 }}>
                <label className="field">
                  <span className="field__label">Channel</span>
                  <select
                    className="input"
                    value={logChannel}
                    onChange={(e) => setLogChannel(e.target.value as CorrespondenceChannel)}
                  >
                    {CHANNELS.map((c) => (
                      <option key={c} value={c}>
                        {CORRESPONDENCE_CHANNEL_LABELS[c]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span className="field__label">Direction</span>
                  <select
                    className="input"
                    value={logDirection}
                    onChange={(e) => setLogDirection(e.target.value as CorrespondenceDirection)}
                  >
                    {DIRECTIONS.map((d) => (
                      <option key={d} value={d}>
                        {CORRESPONDENCE_DIRECTION_LABELS[d]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span className="field__label">Category</span>
                  <select
                    className="input"
                    value={logCategory}
                    onChange={(e) => setLogCategory(e.target.value as CorrespondenceCategory)}
                  >
                    {safeCategories.map((cat) => (
                      <option key={cat} value={cat}>
                        {CORRESPONDENCE_CATEGORY_LABELS[cat]}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="field">
                <span className="field__label">Date and time (UK time)</span>
                <input
                  type="datetime-local"
                  className="input"
                  required
                  value={logOccurredAt}
                  max={currentUkDateTimeLocal()}
                  onChange={(e) => setLogOccurredAt(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field__label">Subject</span>
                <input
                  type="text"
                  className="input"
                  required
                  maxLength={300}
                  value={logSubject}
                  onChange={(e) => setLogSubject(e.target.value)}
                  placeholder="Short description of the communication"
                />
              </label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <label className="field">
                  <span className="field__label">From</span>
                  <input
                    type="text"
                    className="input"
                    value={logSender}
                    onChange={(e) => setLogSender(e.target.value)}
                    placeholder="Sender name or email"
                  />
                </label>
                <label className="field">
                  <span className="field__label">To (comma-separated)</span>
                  <input
                    type="text"
                    className="input"
                    value={logRecipients}
                    onChange={(e) => setLogRecipients(e.target.value)}
                    placeholder="client@example.test"
                  />
                </label>
              </div>
              <label className="field">
                <span className="field__label">Summary (optional, up to 2,000 characters)</span>
                <textarea
                  className="input"
                  rows={2}
                  maxLength={2000}
                  value={logSummary}
                  onChange={(e) => setLogSummary(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field__label">Message text (plain text, up to 20,000 characters)</span>
                <textarea
                  className="input"
                  rows={4}
                  maxLength={20000}
                  value={logBody}
                  onChange={(e) => setLogBody(e.target.value)}
                />
              </label>
              {linkablePeople.length > 0 || linkableOrganisations.length > 0 ? (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  {linkablePeople.length > 0 ? (
                    <label className="field">
                      <span className="field__label">Linked people (optional)</span>
                      <select
                        className="input"
                        multiple
                        size={Math.min(4, linkablePeople.length)}
                        value={logLinkedPersonIds}
                        onChange={(e) =>
                          setLogLinkedPersonIds(
                            Array.from(e.target.selectedOptions).map((o) => o.value),
                          )
                        }
                      >
                        {linkablePeople.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  {linkableOrganisations.length > 0 ? (
                    <label className="field">
                      <span className="field__label">Linked organisations (optional)</span>
                      <select
                        className="input"
                        multiple
                        size={Math.min(4, linkableOrganisations.length)}
                        value={logLinkedOrgIds}
                        onChange={(e) =>
                          setLogLinkedOrgIds(
                            Array.from(e.target.selectedOptions).map((o) => o.value),
                          )
                        }
                      >
                        {linkableOrganisations.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                </div>
              ) : null}
              <label className="field">
                <span className="field__label">Attachments (optional)</span>
                <input
                  type="file"
                  multiple
                  accept=".pdf,.jpg,.jpeg,.png,.heic,.heif,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.eml,.msg"
                  onChange={(e) => setLogFiles(Array.from(e.target.files ?? []))}
                />
                <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  Up to {MAX_FILES} files, {formatLimitMb(maxAttachmentBytes)} each, 25 MB total per entry.
                  Uploads receive a basic safety check (not antivirus); take care with files from outside the firm.
                </span>
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setLogModalOpen(false)}
                  disabled={logSaving}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn--primary btn--sm"
                  disabled={logSaving}
                  data-testid="correspondence-log-submit-btn"
                >
                  {logSaving ? 'Saving…' : 'Save entry'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* MODAL: FLAG AS MISFILED */}
      {misfiledTarget ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Flag correspondence as misfiled"
          onClick={() => !misfiledSaving && setMisfiledTarget(null)}
        >
          <div className="modal" style={{ maxWidth: 480 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal__header">
              <h3 className="modal__title">Flag as misfiled</h3>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setMisfiledTarget(null)}
                disabled={misfiledSaving}
              >
                ✕
              </button>
            </div>
            <form
              onSubmit={handleMisfiledSubmit}
              style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
            >
              {misfiledError ? (
                <div role="alert" style={{ color: 'var(--danger, #b91c1c)', fontSize: 13 }}>
                  {misfiledError}
                </div>
              ) : null}
              <label className="field">
                <span className="field__label">Reason (minimum 5 characters)</span>
                <textarea
                  className="input"
                  rows={3}
                  required
                  minLength={5}
                  maxLength={1000}
                  value={misfiledReason}
                  onChange={(e) => setMisfiledReason(e.target.value)}
                />
                <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                  Everyone who can see this entry can read this reason. The entry stays
                  visible on this record because correspondence entries cannot be deleted.
                </span>
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setMisfiledTarget(null)}
                  disabled={misfiledSaving}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn--primary btn--sm"
                  disabled={misfiledSaving}
                  data-testid="correspondence-misfiled-submit-btn"
                >
                  {misfiledSaving ? 'Saving…' : 'Flag as misfiled'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* MODAL: REFILE */}
      {refileTargetEntry ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Refile correspondence entry"
          onClick={() => !refileSaving && setRefileTargetEntry(null)}
        >
          <div className="modal" style={{ maxWidth: 500 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal__header">
              <h3 className="modal__title">Refile correspondence</h3>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setRefileTargetEntry(null)}
                disabled={refileSaving}
              >
                ✕
              </button>
            </div>
            <form
              onSubmit={handleRefileSubmit}
              style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
            >
              {refileError ? (
                <div role="alert" style={{ color: 'var(--danger, #b91c1c)', fontSize: 13 }}>
                  {refileError}
                </div>
              ) : null}
              <label className="field">
                <span className="field__label">Target record type</span>
                <select
                  className="input"
                  value={refileParentType}
                  onChange={(e) => {
                    setRefileParentType(e.target.value as 'matter' | 'enquiry' | 'quote');
                    setRefileParentId('');
                  }}
                >
                  <option value="matter">Matter</option>
                  <option value="enquiry">Enquiry</option>
                  <option value="quote">Quote</option>
                </select>
              </label>
              <label className="field">
                <span className="field__label">
                  {refileParentType === 'matter'
                    ? 'Matter number'
                    : refileParentType === 'enquiry'
                      ? 'Enquiry reference'
                      : 'Quote reference'}
                </span>
                <input
                  type="text"
                  className="input"
                  required
                  list={`refile-options-${refileParentType}`}
                  value={refileParentId}
                  onChange={(e) => setRefileParentId(e.target.value)}
                  placeholder={
                    refileParentType === 'matter'
                      ? 'Enter matter number or ID'
                      : refileParentType === 'enquiry'
                        ? 'Enter enquiry reference'
                        : 'Enter quote reference'
                  }
                />
                {activeRefileOptions.length > 0 ? (
                  <datalist id={`refile-options-${refileParentType}`}>
                    {activeRefileOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </datalist>
                ) : null}
              </label>
              {!refileTargetEntry.isMisfiled ? (
                <label className="field">
                  <span className="field__label">Reason (minimum 5 characters)</span>
                  <textarea
                    className="input"
                    rows={3}
                    required
                    minLength={5}
                    maxLength={1000}
                    value={refileReason}
                    onChange={(e) => setRefileReason(e.target.value)}
                  />
                  <span className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    Everyone who can see the original entry can read this reason.
                  </span>
                </label>
              ) : null}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setRefileTargetEntry(null)}
                  disabled={refileSaving}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn--primary btn--sm"
                  disabled={refileSaving}
                  data-testid="correspondence-refile-submit-btn"
                >
                  {refileSaving ? 'Refiling…' : 'Refile copy'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </section>
  );
}
