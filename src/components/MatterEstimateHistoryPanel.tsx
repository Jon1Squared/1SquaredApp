'use client';

/**
 * Matter Estimate History Panel (`src/components/MatterEstimateHistoryPanel.tsx`, `S2-07`, `R1228`, ADR 0047).
 *
 * Shows:
 * - Current active estimate / cap / authoritative budget and rolling-deploy drift notice.
 * - Separate waiting states: "Awaiting approval" and "Awaiting client agreement".
 * - "Awaiting client confirmation" badge on active estimates awaiting client acknowledgement.
 * - Revise estimate form (reason mandatory from v2; explicit notice that everyone with fee-term access reads it).
 * - Chronological revision history table without billed time, % used, or PMS figures (those stay behind `finance:view_matter`).
 */

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  approveMatterEstimateRevisionAction,
  recordMatterEstimateClientResponseAction,
  rejectMatterEstimateRevisionAction,
  reviseMatterEstimateAction,
  withdrawMatterEstimateRevisionAction,
} from '@/app/actions';
import { isActionDenied } from '@/domain/actionResult';
import type {
  EstimateRevisionDto,
  MatterEstimateHistoryView,
} from '@/server/estimateRevisionServices';

interface MatterEstimateHistoryPanelProps {
  readonly matterId: string;
  readonly rowVersion: number;
  readonly history: MatterEstimateHistoryView;
  readonly showToast?: (msg: string) => void;
}

const BASIS_LABELS: Record<string, string> = {
  hourly_rates: 'Hourly rates',
  fixed_fee: 'Fixed fee',
  capped: 'Capped fee',
  conditional_fee_agreement: 'Conditional fee agreement (CFA)',
  damages_based_agreement: 'Damages-based agreement (DBA)',
};

const REASON_CATEGORY_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'scope_change', label: 'Scope change' },
  { value: 'complexity', label: 'Complexity' },
  { value: 'court_or_tribunal', label: 'Court or tribunal directions' },
  { value: 'counterparty_conduct', label: 'Counterparty conduct' },
  { value: 'client_instruction', label: 'Client instruction' },
  { value: 'correction', label: 'Correction' },
  { value: 'other', label: 'Other' },
];

const STATUS_BADGES: Record<string, { label: string; bg: string; fg: string }> = {
  active: { label: 'Active', bg: '#e6f4ea', fg: '#137333' },
  pending_approval: { label: 'Awaiting approval', bg: '#fef7e0', fg: '#b06000' },
  pending_client_agreement: { label: 'Awaiting client agreement', bg: '#e8f0fe', fg: '#1967d2' },
  superseded: { label: 'Superseded', bg: '#f1f3f4', fg: '#5f6368' },
  withdrawn: { label: 'Withdrawn', bg: '#f1f3f4', fg: '#5f6368' },
  rejected: { label: 'Rejected', bg: '#fce8e6', fg: '#c5221f' },
};

function fmtPence(pence: string | null): string {
  if (pence === null || pence === undefined) return '—';
  const num = Number(pence) / 100;
  if (!Number.isFinite(num)) return '—';
  return `£${num.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function StatusChip({ status }: { status: string }) {
  const cfg = STATUS_BADGES[status] ?? { label: status, bg: '#f1f3f4', fg: '#3c4043' };
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '2px 8px',
        borderRadius: 999,
        fontSize: 11.5,
        fontWeight: 600,
        backgroundColor: cfg.bg,
        color: cfg.fg,
        whiteSpace: 'nowrap',
      }}
    >
      {cfg.label}
    </span>
  );
}

export function MatterEstimateHistoryPanel({
  matterId,
  rowVersion,
  history,
  showToast,
}: MatterEstimateHistoryPanelProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  const [showReviseForm, setShowReviseForm] = useState(false);
  const [workBasis, setWorkBasis] = useState<string>(
    history.activeRevision?.workBasis ??
      history.activeRevision?.effectiveWorkBasis ??
      'hourly_rates',
  );
  const [feeEstimate, setFeeEstimate] = useState<string>(
    history.activeRevision?.feeEstimateExVatPence
      ? String(Number(history.activeRevision.feeEstimateExVatPence) / 100)
      : '',
  );
  const [agreedCap, setAgreedCap] = useState<string>(
    history.activeRevision?.agreedCapExVatPence
      ? String(Number(history.activeRevision.agreedCapExVatPence) / 100)
      : '',
  );
  const [reasonCategory, setReasonCategory] = useState('scope_change');
  const [reason, setReason] = useState('');

  const [approvalNote, setApprovalNote] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [clientDate, setClientDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [clientNote, setClientNote] = useState('');

  const notify = (msg: string) => {
    setInfoMsg(msg);
    setErrorMsg(null);
    showToast?.(msg);
  };

  const handleError = (msg: string) => {
    setErrorMsg(msg);
    setInfoMsg(null);
  };

  const active = history.activeRevision;
  const pendingApproval = history.pendingApprovalRevision;
  const pendingClient = history.pendingClientAgreementRevision;

  const submitRevise = (e: React.FormEvent) => {
    e.preventDefault();
    const estNum = feeEstimate.trim() === '' ? null : Number(feeEstimate);
    const capNum = agreedCap.trim() === '' ? null : Number(agreedCap);
    startTransition(async () => {
      const res = await reviseMatterEstimateAction({
        matterId,
        expectedRowVersion: rowVersion,
        workBasis: workBasis as
          | 'hourly_rates'
          | 'fixed_fee'
          | 'capped'
          | 'conditional_fee_agreement'
          | 'damages_based_agreement',
        feeEstimateGbp: estNum,
        agreedCapGbp: capNum,
        reason,
        reasonCategory,
      });
      if (isActionDenied(res)) {
        handleError(res.message);
        return;
      }
      if (!res.ok) {
        handleError(res.error);
        return;
      }
      setShowReviseForm(false);
      setReason('');
      if (res.pendingApproval) {
        notify('Saved. The new estimate is awaiting partner approval and is not in use yet.');
      } else if (res.pendingClientAgreement) {
        notify('Saved. The new figure is awaiting client agreement and is not in use yet.');
      } else if (res.awaitingClientConfirmation) {
        notify('Estimate updated. Marked as awaiting client confirmation.');
      } else {
        notify('Estimate updated.');
      }
      router.refresh();
    });
  };

  const handleApprove = (rev: EstimateRevisionDto) => {
    startTransition(async () => {
      const res = await approveMatterEstimateRevisionAction({
        matterId,
        expectedRevisionId: rev.id,
        expectedRowVersion: rowVersion,
        note: approvalNote,
      });
      if (isActionDenied(res)) {
        handleError(res.message);
        return;
      }
      if (!res.ok) {
        handleError(res.error);
        return;
      }
      setApprovalNote('');
      notify(
        res.pendingClientAgreement
          ? `Version ${res.versionNumber} approved. It now awaits client agreement before taking effect.`
          : `Version ${res.versionNumber} approved and now active.`,
      );
      router.refresh();
    });
  };

  const handleReject = (rev: EstimateRevisionDto) => {
    startTransition(async () => {
      const res = await rejectMatterEstimateRevisionAction({
        matterId,
        expectedRevisionId: rev.id,
        reason: rejectReason,
      });
      if (isActionDenied(res)) {
        handleError(res.message);
        return;
      }
      if (!res.ok) {
        handleError(res.error);
        return;
      }
      setRejectReason('');
      notify(`Version ${res.versionNumber} rejected.`);
      router.refresh();
    });
  };

  const handleClientDecision = (rev: EstimateRevisionDto, decision: 'accepted' | 'declined') => {
    startTransition(async () => {
      const res = await recordMatterEstimateClientResponseAction({
        matterId,
        expectedRevisionId: rev.id,
        decision,
        respondedAt: clientDate,
        note: clientNote,
      });
      if (isActionDenied(res)) {
        handleError(res.message);
        return;
      }
      if (!res.ok) {
        handleError(res.error);
        return;
      }
      setClientNote('');
      notify(
        decision === 'accepted'
          ? `Client agreement recorded for version ${res.versionNumber}.`
          : `Client refusal recorded for version ${res.versionNumber}.`,
      );
      router.refresh();
    });
  };

  const handleWithdraw = (rev: EstimateRevisionDto) => {
    startTransition(async () => {
      const res = await withdrawMatterEstimateRevisionAction({
        matterId,
        expectedRevisionId: rev.id,
      });
      if (isActionDenied(res)) {
        handleError(res.message);
        return;
      }
      if (!res.ok) {
        handleError(res.error);
        return;
      }
      notify(`Version ${res.versionNumber} withdrawn.`);
      router.refresh();
    });
  };

  return (
    <section
      className="card"
      data-testid="estimate-history-panel"
      style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h3 style={{ margin: 0, fontSize: 16 }}>Estimate history</h3>
          <p className="muted" style={{ margin: '2px 0 0', fontSize: 12.5 }}>
            Active fee terms and version history (ex-VAT).
          </p>
        </div>
        {history.canRevise && (
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => setShowReviseForm((v) => !v)}
            disabled={isPending}
          >
            {showReviseForm ? 'Cancel' : 'Revise estimate'}
          </button>
        )}
      </div>

      {history.driftedFromHistory && history.driftNotice && (
        <div
          role="status"
          style={{
            padding: '10px 12px',
            borderRadius: 6,
            backgroundColor: '#fef7e0',
            color: '#7a4f01',
            fontSize: 13,
          }}
        >
          {history.driftNotice}
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          style={{
            padding: '10px 12px',
            borderRadius: 6,
            backgroundColor: '#fce8e6',
            color: '#c5221f',
            fontSize: 13,
          }}
        >
          {errorMsg}
        </div>
      )}

      {infoMsg && (
        <div
          role="status"
          style={{
            padding: '10px 12px',
            borderRadius: 6,
            backgroundColor: '#e6f4ea',
            color: '#137333',
            fontSize: 13,
          }}
        >
          {infoMsg}
        </div>
      )}

      {active && (
        <div
          style={{
            display: 'flex',
            gap: 20,
            flexWrap: 'wrap',
            padding: '12px 14px',
            borderRadius: 8,
            backgroundColor: 'var(--surface-subtle, #f8f9fa)',
            fontSize: 13,
          }}
        >
          <div>
            <div className="muted" style={{ fontSize: 11.5 }}>Active version</div>
            <strong>v{active.versionNumber}</strong>{' '}
            <StatusChip status={active.status} />
            {active.clientAcceptanceStatus === 'pending' && (
              <span
                data-testid="estimate-active-awaiting-confirmation"
                style={{
                  marginLeft: 6,
                  padding: '2px 7px',
                  borderRadius: 999,
                  fontSize: 11,
                  backgroundColor: '#e8f0fe',
                  color: '#1967d2',
                  fontWeight: 600,
                }}
              >
                Awaiting client confirmation
              </span>
            )}
            {active.clientAcceptanceStatus === 'declined' && (
              <span
                data-testid="estimate-active-client-declined"
                style={{
                  marginLeft: 6,
                  padding: '2px 7px',
                  borderRadius: 999,
                  fontSize: 11,
                  backgroundColor: '#fce8e6',
                  color: '#c5221f',
                  fontWeight: 600,
                }}
              >
                Client declined (figure remains in use)
              </span>
            )}
            {active.clientAcceptanceStatus === 'pending' &&
              !pendingClient &&
              history.canRecordClientResponse && (
                <div
                  data-testid="estimate-active-client-controls"
                  style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginTop: 6 }}
                >
                  <input
                    type="date"
                    value={clientDate}
                    onChange={(e) => setClientDate(e.target.value)}
                    className="input"
                    style={{ maxWidth: 145 }}
                    aria-label="Client response date"
                  />
                  <input
                    type="text"
                    placeholder="Client response note"
                    value={clientNote}
                    onChange={(e) => setClientNote(e.target.value)}
                    className="input"
                    style={{ maxWidth: 185 }}
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={isPending}
                    onClick={() => handleClientDecision(active, 'accepted')}
                  >
                    Record client agreement
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={isPending}
                    onClick={() => handleClientDecision(active, 'declined')}
                  >
                    Record refusal
                  </button>
                </div>
              )}
          </div>
          <div>
            <div className="muted" style={{ fontSize: 11.5 }}>Effective basis</div>
            <strong>{BASIS_LABELS[active.effectiveWorkBasis] ?? active.effectiveWorkBasis}</strong>
          </div>
          <div>
            <div className="muted" style={{ fontSize: 11.5 }}>Estimate (ex-VAT)</div>
            <strong>{fmtPence(active.feeEstimateExVatPence)}</strong>
          </div>
          <div>
            <div className="muted" style={{ fontSize: 11.5 }}>Agreed cap / fixed fee</div>
            <strong>{fmtPence(active.agreedCapExVatPence)}</strong>
          </div>
          <div>
            <div className="muted" style={{ fontSize: 11.5 }}>Budget</div>
            <strong>{fmtPence(active.authoritativeBudgetExVatPence)}</strong>
          </div>
        </div>
      )}

      {pendingApproval && (
        <div
          data-testid="estimate-awaiting-approval"
          style={{
            padding: 14,
            borderRadius: 8,
            border: '1px solid #f29900',
            backgroundColor: '#fef7e0',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            fontSize: 13,
          }}
        >
          <div>
            <StatusChip status="pending_approval" />{' '}
            <strong>
              v{pendingApproval.versionNumber}: {fmtPence(pendingApproval.feeEstimateExVatPence)}
              {pendingApproval.agreedCapExVatPence
                ? ` / Cap ${fmtPence(pendingApproval.agreedCapExVatPence)}`
                : ''}
            </strong>{' '}
            — submitted {fmtDate(pendingApproval.recordedAt)}
            {pendingApproval.recordedByName ? ` by ${pendingApproval.recordedByName}` : ''}.
            {pendingApproval.reason ? ` Reason: ${pendingApproval.reason}` : ''}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {history.canSignOff && (
              <>
                <input
                  type="text"
                  placeholder="Approval note (optional)"
                  value={approvalNote}
                  onChange={(e) => setApprovalNote(e.target.value)}
                  className="input"
                  style={{ maxWidth: 220 }}
                />
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={isPending}
                  onClick={() => handleApprove(pendingApproval)}
                >
                  Approve estimate
                </button>
                <input
                  type="text"
                  placeholder="Rejection reason (min 5 chars)"
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  className="input"
                  style={{ maxWidth: 240 }}
                />
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={isPending}
                  onClick={() => handleReject(pendingApproval)}
                >
                  Reject
                </button>
              </>
            )}
            {history.canRevise && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={isPending}
                onClick={() => handleWithdraw(pendingApproval)}
              >
                Withdraw
              </button>
            )}
          </div>
        </div>
      )}

      {pendingClient && (
        <div
          data-testid="estimate-awaiting-client"
          style={{
            padding: 14,
            borderRadius: 8,
            border: '1px solid #4285f4',
            backgroundColor: '#e8f0fe',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            fontSize: 13,
          }}
        >
          <div>
            <StatusChip status="pending_client_agreement" />{' '}
            <strong>
              v{pendingClient.versionNumber}: {fmtPence(pendingClient.feeEstimateExVatPence)}
              {pendingClient.agreedCapExVatPence
                ? ` / Cap ${fmtPence(pendingClient.agreedCapExVatPence)}`
                : ''}
            </strong>{' '}
            — not in use until the client agrees.
          </div>
          {history.canRecordClientResponse && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                type="date"
                value={clientDate}
                onChange={(e) => setClientDate(e.target.value)}
                className="input"
              />
              <input
                type="text"
                placeholder="Client response note"
                value={clientNote}
                onChange={(e) => setClientNote(e.target.value)}
                className="input"
                style={{ maxWidth: 240 }}
              />
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={isPending}
                onClick={() => handleClientDecision(pendingClient, 'accepted')}
              >
                Record client agreement
              </button>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={isPending}
                onClick={() => handleClientDecision(pendingClient, 'declined')}
              >
                Record refusal
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={isPending}
                onClick={() => handleWithdraw(pendingClient)}
              >
                Withdraw
              </button>
            </div>
          )}
        </div>
      )}

      {showReviseForm && (
        <form
          onSubmit={submitRevise}
          style={{
            padding: 14,
            borderRadius: 8,
            border: '1px solid var(--border-subtle, #dadce0)',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
            gap: 12,
          }}
        >
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
            Fee basis
            <select
              className="input"
              value={workBasis}
              onChange={(e) => setWorkBasis(e.target.value)}
            >
              {Object.entries(BASIS_LABELS).map(([k, lbl]) => (
                <option key={k} value={k}>
                  {lbl}
                </option>
              ))}
            </select>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
            Fee estimate ex-VAT (£)
            <input
              type="number"
              step="0.01"
              min="0"
              className="input"
              value={feeEstimate}
              onChange={(e) => setFeeEstimate(e.target.value)}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
            Agreed cap / fixed fee ex-VAT (£)
            <input
              type="number"
              step="0.01"
              min="0"
              className="input"
              value={agreedCap}
              onChange={(e) => setAgreedCap(e.target.value)}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
            Reason category
            <select
              className="input"
              value={reasonCategory}
              onChange={(e) => setReasonCategory(e.target.value)}
            >
              {REASON_CATEGORY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
          <label
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              fontSize: 12.5,
              gridColumn: '1 / -1',
            }}
          >
            Reason for change (required, at least 5 characters)
            <textarea
              className="input"
              rows={2}
              required
              minLength={5}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Explain why the fee estimate or cap is changing"
            />
            <span className="muted" style={{ fontSize: 11.5 }}>
              Everyone who can view this matter&apos;s fee terms can read this reason.
            </span>
          </label>
          <div style={{ gridColumn: '1 / -1', display: 'flex', gap: 8 }}>
            <button type="submit" className="btn btn--primary btn--sm" disabled={isPending}>
              Save revised estimate
            </button>
          </div>
        </form>
      )}

      {history.revisions.length === 0 ? (
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          No estimate versions recorded yet.
        </p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table" style={{ width: '100%', fontSize: 12.5 }}>
            <thead>
              <tr>
                <th>Version</th>
                <th>Status</th>
                <th>Date</th>
                <th>Recorded by</th>
                <th>Basis</th>
                <th style={{ textAlign: 'right' }}>Estimate</th>
                <th style={{ textAlign: 'right' }}>Cap / fixed</th>
                <th style={{ textAlign: 'right' }}>Budget</th>
                <th>Reason &amp; approval</th>
              </tr>
            </thead>
            <tbody>
              {history.revisions.map((rev) => (
                <tr key={rev.id}>
                  <td>v{rev.versionNumber}</td>
                  <td>
                    <StatusChip status={rev.status} />
                  </td>
                  <td>{fmtDate(rev.recordedAt)}</td>
                  <td>{rev.recordedByName ?? (rev.sourceKind === 'migrated' ? 'Migrated' : 'System')}</td>
                  <td>{BASIS_LABELS[rev.effectiveWorkBasis] ?? rev.effectiveWorkBasis}</td>
                  <td style={{ textAlign: 'right' }}>{fmtPence(rev.feeEstimateExVatPence)}</td>
                  <td style={{ textAlign: 'right' }}>{fmtPence(rev.agreedCapExVatPence)}</td>
                  <td style={{ textAlign: 'right' }}>{fmtPence(rev.authoritativeBudgetExVatPence)}</td>
                  <td>
                    {rev.reason || rev.migrationNote || '—'}
                    {rev.approvedByName && (
                      <div className="muted" style={{ fontSize: 11 }}>
                        {rev.approvalStatus === 'rejected' ? 'Rejected' : 'Approved'} by{' '}
                        {rev.approvedByName} ({fmtDate(rev.approvedAt)})
                      </div>
                    )}
                    {rev.clientAcceptanceStatus === 'declined' && (
                      <div className="muted" style={{ fontSize: 11 }}>
                        Client declined ({fmtDate(rev.clientRespondedAt)})
                      </div>
                    )}
                    {rev.clientAcceptanceStatus === 'accepted' && (
                      <div className="muted" style={{ fontSize: 11 }}>
                        Client agreed ({fmtDate(rev.clientRespondedAt)})
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
