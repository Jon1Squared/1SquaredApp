'use client';

import React, { useMemo, useState } from 'react';
import { reassignLeaverOwnedRecordsAction } from '@/app/actions';
import { isActionDenied } from '@/domain/actionResult';
import { personDisplayName } from '@/domain/names';
import type { Person } from '@/domain/types';
import type {
  LeaverHandoverPreviewSummary,
  LeaverHrChecklistItem,
} from '@/server/leaverHandoverServices';
import { useToast } from './Toast';

interface Props {
  leaverId: string;
  leaverName: string;
  activeEmployees: Person[];
  preview: LeaverHandoverPreviewSummary;
  canRunHandover: boolean;
}

const HR_CATEGORY_LABELS: Record<LeaverHrChecklistItem['category'], string> = {
  line_manager: 'Line manager',
  supervising_partner: 'Supervising partner',
  timesheet_approver: 'Timesheet approver',
  holiday_approver: 'Holiday approver',
  onboarding_buddy: 'Onboarding buddy',
  person_supervisor: 'Supervisor',
  shows_work_of: 'Shows work of',
  supports: 'Supports',
  team_lead: 'Team lead',
  team_member: 'Team member',
};

export function LeaverHandoverPanel({
  leaverId,
  leaverName,
  activeEmployees,
  preview,
  canRunHandover,
}: Props) {
  const { showToast } = useToast();
  const [toEmployeeId, setToEmployeeId] = useState('');
  const [undertakingsToEmployeeId, setUndertakingsToEmployeeId] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [completedResult, setCompletedResult] = useState<{
    reassignedCount: number;
    notice: string;
    hrChecklist?: readonly LeaverHrChecklistItem[];
  } | null>(null);

  const candidates = useMemo(
    () =>
      activeEmployees
        .filter((p) => p.id !== leaverId && p.isEmployee && !p.mergedIntoId)
        .sort((a, b) => personDisplayName(a).localeCompare(personDisplayName(b))),
    [activeEmployees, leaverId],
  );

  const selectedReplacementName = useMemo(() => {
    const found = candidates.find((p) => p.id === toEmployeeId);
    return found ? personDisplayName(found) : toEmployeeId;
  }, [candidates, toEmployeeId]);

  const selectedUndertakingsName = useMemo(() => {
    if (!undertakingsToEmployeeId) return '';
    const found = candidates.find((p) => p.id === undertakingsToEmployeeId);
    return found ? personDisplayName(found) : undertakingsToEmployeeId;
  }, [candidates, undertakingsToEmployeeId]);

  const handleConfirmRun = async () => {
    if (!toEmployeeId) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await reassignLeaverOwnedRecordsAction(
        leaverId,
        toEmployeeId,
        undertakingsToEmployeeId
          ? { undertakingsToEmployeeId }
          : undefined,
      );
      if (isActionDenied(res)) {
        setErrorMsg(res.message);
        setConfirming(false);
        return;
      }
      if (res.errors && Object.keys(res.errors).length > 0) {
        const firstErr = Object.values(res.errors)[0] ?? 'Handover could not be completed.';
        setErrorMsg(firstErr);
        setConfirming(false);
        return;
      }
      setCompletedResult({
        reassignedCount: res.reassignedCount,
        notice: res.notice ?? "Records you can't view may also have moved",
        hrChecklist: res.hrChecklist,
      });
      setConfirming(false);
      showToast('Leaver handover completed.');
    } finally {
      setBusy(false);
    }
  };

  const c = preview.counts;
  const activeHrChecklist =
    preview.hrChecklist !== null
      ? (completedResult?.hrChecklist ?? preview.hrChecklist)
      : null;

  return (
    <div className="subcard" data-testid="leaver-handover-panel">
      <div className="list-section__header">
        <span className="section-label">Leaver handover</span>
      </div>

      <p style={{ fontSize: 13.5, color: 'var(--text-secondary)', margin: '8px 0 12px' }}>
        {completedResult
          ? `Handover completed for ${leaverName}. ${completedResult.reassignedCount} visible record role(s) moved.`
          : c.total === 0
            ? `No open records that you can view remain assigned to ${leaverName}.`
            : `${c.total} open record(s) you can view are still assigned to ${leaverName}.`}
      </p>

      <div
        role="note"
        data-testid="leaver-handover-hidden-notice"
        style={{
          marginBottom: 12,
          padding: '8px 12px',
          borderRadius: 6,
          background: '#f8fafc',
          border: '1px solid var(--border-subtle)',
          fontSize: 13,
        }}
      >
        {completedResult?.notice ?? preview.notice}
      </div>

      {!completedResult ? (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
            gap: 8,
            marginBottom: 14,
            fontSize: 13,
          }}
        >
          <div data-testid="leaver-count-matters">Matters: <strong>{c.matters}</strong></div>
          <div data-testid="leaver-count-tasks">Tasks: <strong>{c.tasks}</strong></div>
          <div data-testid="leaver-count-enquiries">Enquiries: <strong>{c.enquiries}</strong></div>
          <div data-testid="leaver-count-quotes">Quotes: <strong>{c.quotes}</strong></div>
          <div data-testid="leaver-count-key-dates">Key dates: <strong>{c.keyDates}</strong></div>
          <div data-testid="leaver-count-registers">Registers: <strong>{c.registerRecords}</strong></div>
          <div data-testid="leaver-count-people">People: <strong>{c.people}</strong></div>
          <div data-testid="leaver-count-organisations">Organisations: <strong>{c.organisations}</strong></div>
        </div>
      ) : null}

      {!completedResult && (preview.flaggedManualCount ?? 0) > 0 ? (
        <div
          data-testid="leaver-flagged-manual-count"
          style={{
            marginBottom: 12,
            padding: '8px 12px',
            borderRadius: 6,
            background: '#fffbeb',
            border: '1px solid var(--border-subtle)',
            fontSize: 13,
          }}
        >
          <div>
            <strong>{preview.flaggedManualCount}</strong> visible record(s) from a previous handover are flagged for manual follow-up and are not included in the transferable counts above.
          </div>
          {preview.flaggedManualItems && preview.flaggedManualItems.length > 0 ? (
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {preview.flaggedManualItems.slice(0, 10).map((item) => (
                <li key={`${item.recordType}:${item.recordId}`}>
                  {item.recordType === 'register_record'
                    ? `Register record ${item.recordId}`
                    : `${item.recordType.replace(/_/g, ' ')} ${item.recordId}`}
                </li>
              ))}
              {preview.flaggedManualItems.length > 10 ? (
                <li>and {preview.flaggedManualItems.length - 10} more</li>
              ) : null}
            </ul>
          ) : null}
        </div>
      ) : null}

      {errorMsg ? (
        <div
          role="alert"
          data-testid="leaver-handover-error"
          style={{
            color: 'var(--status-alert)',
            fontSize: 13,
            marginBottom: 10,
          }}
        >
          {errorMsg}
        </div>
      ) : null}

      {canRunHandover && !completedResult ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div>
            <label htmlFor={`lh-recipient-${leaverId}`} style={{ fontSize: 13, fontWeight: 500 }}>
              Replacement colleague
            </label>
            <select
              id={`lh-recipient-${leaverId}`}
              data-testid="leaver-handover-recipient"
              className="input"
              style={{ marginTop: 4, maxWidth: 360 }}
              value={toEmployeeId}
              disabled={busy}
              onChange={(e) => {
                setToEmployeeId(e.target.value);
                setConfirming(false);
              }}
            >
              <option value="">Select an active colleague…</option>
              {candidates.map((p) => (
                <option key={p.id} value={p.id}>
                  {personDisplayName(p)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor={`lh-und-recipient-${leaverId}`} style={{ fontSize: 13, fontWeight: 500 }}>
              Separate undertakings recipient (optional)
            </label>
            <select
              id={`lh-und-recipient-${leaverId}`}
              data-testid="leaver-handover-undertakings-recipient"
              className="input"
              style={{ marginTop: 4, maxWidth: 360 }}
              value={undertakingsToEmployeeId}
              disabled={busy}
              onChange={(e) => {
                setUndertakingsToEmployeeId(e.target.value);
                setConfirming(false);
              }}
            >
              <option value="">Same as replacement colleague</option>
              {candidates.map((p) => (
                <option key={p.id} value={p.id}>
                  {personDisplayName(p)}
                </option>
              ))}
            </select>
            {preview.hasVisibleOpenUndertakings ? (
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                Open undertakings must go to a colleague permitted to manage undertakings.
              </div>
            ) : null}
          </div>

          {!confirming ? (
            <div>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                data-testid="leaver-handover-review-btn"
                disabled={!toEmployeeId || busy}
                onClick={() => setConfirming(true)}
              >
                Review and confirm
              </button>
            </div>
          ) : (
            <div
              data-testid="leaver-handover-confirm-box"
              style={{
                padding: 12,
                borderRadius: 6,
                border: '1px solid var(--border-subtle)',
                background: '#fffbeb',
                fontSize: 13,
              }}
            >
              <p style={{ margin: '0 0 8px' }}>
                Hand over open records from <strong>{leaverName}</strong> to{' '}
                <strong>{selectedReplacementName}</strong>
                {selectedUndertakingsName ? (
                  <>
                    {' '}
                    (with open undertakings going to{' '}
                    <strong>{selectedUndertakingsName}</strong>)
                  </>
                ) : null}
                ? Closed, archived and aborted matters stay unchanged.
              </p>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  data-testid="leaver-handover-run-btn"
                  disabled={busy}
                  onClick={handleConfirmRun}
                >
                  {busy ? 'Running handover…' : 'Confirm and run handover'}
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={busy}
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {activeHrChecklist !== null && activeHrChecklist.length > 0 ? (
        <div
          data-testid="leaver-hr-checklist"
          style={{
            marginTop: 14,
            paddingTop: 12,
            borderTop: '1px solid var(--border-subtle)',
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>
            Remaining HR checklist ({activeHrChecklist.length})
          </div>
          <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', margin: '0 0 8px' }}>
            These reporting lines, approvals and team memberships are never moved automatically and must be updated by HR.
          </p>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
            {activeHrChecklist.map((item, idx) => (
              <li key={`${item.category}-${item.recordId}-${idx}`}>
                <strong>{HR_CATEGORY_LABELS[item.category]}</strong>: {item.recordLabel}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
