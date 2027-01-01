'use client';

import { useState } from 'react';
import {
  CORRESPONDENCE_CATEGORY_LABELS,
  CORRESPONDENCE_CHANNEL_LABELS,
  CORRESPONDENCE_DIRECTION_LABELS,
  getCorrespondenceDeliveryStatusLabel,
  isCorrespondenceDeliveryFailure,
  type CorrespondencePanelEntry,
} from '@/domain/correspondenceLabels';
import { issueCorrespondenceAttachmentDownloadAction } from '@/app/actions';
import { formatDateTime } from '@/domain/dates';

interface CorrespondenceLogPanelProps {
  readonly entries: readonly CorrespondencePanelEntry[];
  readonly hasMore?: boolean;
  readonly emailProviderDisabled?: boolean;
  readonly canDownloadAttachments?: boolean;
  readonly emptyMessage?: string;
}

export function CorrespondenceLogPanel({
  entries,
  hasMore = false,
  emailProviderDisabled = false,
  canDownloadAttachments = false,
  emptyMessage = 'No correspondence has been logged yet.',
}: CorrespondenceLogPanelProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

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

  return (
    <section
      className="home-panel"
      data-testid="correspondence-log-panel"
      style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
    >
      <div className="muted" style={{ fontSize: 13 }}>
        Automatic correspondence logging starts from deployment onwards. Emails
        sent before this feature was switched on are not imported here.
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
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 8,
                  padding: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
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
                    <div style={{ fontWeight: 600, fontSize: 14 }}>
                      {entry.subject}
                    </div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {CORRESPONDENCE_CHANNEL_LABELS[entry.channel]} ·{' '}
                      {CORRESPONDENCE_DIRECTION_LABELS[entry.direction]} ·{' '}
                      {CORRESPONDENCE_CATEGORY_LABELS[entry.category]} ·{' '}
                      {formatDateTime(entry.occurredAt)}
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

                <div style={{ fontSize: 12 }} className="muted">
                  From: {entry.senderDisplay}
                  {entry.recipients.length > 0
                    ? ` · To: ${entry.recipients.join(', ')}`
                    : ''}
                </div>

                {entry.bodyText ? (
                  <div>
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() =>
                        setExpandedId(isExpanded ? null : entry.id)
                      }
                    >
                      {isExpanded ? 'Hide message' : 'Show message'}
                    </button>
                    {isExpanded ? (
                      <pre
                        style={{
                          marginTop: 8,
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
                  </div>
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
    </section>
  );
}
