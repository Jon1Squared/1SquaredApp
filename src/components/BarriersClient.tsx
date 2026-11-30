'use client';

import React, { useMemo, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Lock, Plus, ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import type { InformationBarrierTargetRef } from '@platform/core';
import type {
  BarriersManagementBootstrapData,
  InformationBarrierTargetView,
  InformationBarrierView,
} from '@/server/informationBarrierServices';
import {
  createInformationBarrierAction,
  liftInformationBarrierAction,
  updateInformationBarrierAction,
} from '@/app/actions';
import { isActionDenied } from '@/domain/actionResult';
import { formatDateTime } from '@/domain/dates';
import { StatusPill } from './SearchBox';
import { useToast } from './Toast';

const MASKED_TARGET_LABEL = 'Restricted target — outside your allow-list';
const MIGRATED_NO_APPROVER_TEXT = 'Migrated, no approver recorded';
const NON_CONFIDENTIAL_REMINDER =
  'Do not include confidential client or party names in the barrier name or lift reason.';
const MATTER_ONLY_SCOPE_NOTE =
  'Information barriers apply to matters only in this release. Client (person or organisation) and document barriers are not enabled yet.';

type StatusFilter = 'all' | 'active' | 'lifted';

interface BarriersClientProps {
  initialBarriers: readonly InformationBarrierView[];
  activeEmployees: BarriersManagementBootstrapData['activeEmployees'];
  eligibleApprovers: BarriersManagementBootstrapData['eligibleApprovers'];
  accessibleMatters: BarriersManagementBootstrapData['accessibleMatters'];
  canManage: boolean;
  mfaVerified: boolean;
  currentUserId: string;
}

function sourceKindLabel(sourceKind: InformationBarrierView['sourceKind']): string {
  switch (sourceKind) {
    case 'conflict_decision':
      return 'Conflict decision';
    case 'migrated_ethical_wall':
      return 'Migrated ethical wall';
    case 'manual':
    default:
      return 'Manual';
  }
}

export function BarriersClient({
  initialBarriers,
  activeEmployees,
  eligibleApprovers,
  accessibleMatters,
  canManage,
  mfaVerified,
  currentUserId,
}: BarriersClientProps) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();

  const [barriers, setBarriers] = useState<readonly InformationBarrierView[]>(initialBarriers);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Create / edit drawer state
  const [formOpen, setFormOpen] = useState(false);
  const [editingBarrier, setEditingBarrier] = useState<InformationBarrierView | null>(null);
  const [nameInput, setNameInput] = useState('');
  const [reasonInput, setReasonInput] = useState('');
  const [approverIdInput, setApproverIdInput] = useState('');
  const [selectedMatterIds, setSelectedMatterIds] = useState<string[]>([]);
  const [maskedTargetsToPreserve, setMaskedTargetsToPreserve] = useState<
    readonly InformationBarrierTargetView[]
  >([]);
  const [matterToAdd, setMatterToAdd] = useState('');
  const [allowPersonIds, setAllowPersonIds] = useState<string[]>([]);
  const [denyPersonIds, setDenyPersonIds] = useState<string[]>([]);
  const [allowToAdd, setAllowToAdd] = useState('');
  const [denyToAdd, setDenyToAdd] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  // Lift drawer state
  const [liftingBarrier, setLiftingBarrier] = useState<InformationBarrierView | null>(null);
  const [liftReasonInput, setLiftReasonInput] = useState('');
  const [liftError, setLiftError] = useState<string | null>(null);

  const defaultApproverId = useMemo(() => {
    if (eligibleApprovers.some((a) => a.id === currentUserId)) {
      return currentUserId;
    }
    return eligibleApprovers[0]?.id ?? '';
  }, [eligibleApprovers, currentUserId]);

  const employeeNameById = useMemo(
    () => new Map(activeEmployees.map((e) => [e.id, e.displayName])),
    [activeEmployees],
  );
  const matterById = useMemo(
    () => new Map(accessibleMatters.map((m) => [m.id, m])),
    [accessibleMatters],
  );

  const counts = useMemo(() => {
    let active = 0;
    let lifted = 0;
    for (const b of barriers) {
      if (b.status === 'active') active += 1;
      else lifted += 1;
    }
    return { total: barriers.length, active, lifted };
  }, [barriers]);

  const filteredBarriers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return barriers.filter((b) => {
      if (statusFilter !== 'all' && b.status !== statusFilter) return false;
      if (!q) return true;
      if (b.id.toLowerCase().includes(q)) return true;
      if (b.name.toLowerCase().includes(q)) return true;
      if (b.reason.toLowerCase().includes(q)) return true;
      if (b.approvedByDisplayName.toLowerCase().includes(q)) return true;
      if (b.principals.some((p) => p.displayName.toLowerCase().includes(q))) return true;
      if (
        b.targets.some(
          (t) => t.isAccessible && t.displayLabel.toLowerCase().includes(q),
        )
      ) {
        return true;
      }
      return false;
    });
  }, [barriers, statusFilter, searchQuery]);

  const availableMattersToAdd = useMemo(() => {
    const selectedSet = new Set(selectedMatterIds);
    return accessibleMatters.filter((m) => !selectedSet.has(m.id));
  }, [accessibleMatters, selectedMatterIds]);

  const availableAllowEmployees = useMemo(() => {
    const selectedSet = new Set([...allowPersonIds, ...denyPersonIds]);
    return activeEmployees.filter((e) => !selectedSet.has(e.id));
  }, [activeEmployees, allowPersonIds, denyPersonIds]);

  const availableDenyEmployees = useMemo(() => {
    const selectedSet = new Set([...allowPersonIds, ...denyPersonIds]);
    return activeEmployees.filter((e) => !selectedSet.has(e.id));
  }, [activeEmployees, allowPersonIds, denyPersonIds]);

  function openCreateDrawer() {
    setLiftingBarrier(null);
    setLiftError(null);
    setEditingBarrier(null);
    setNameInput('');
    setReasonInput('');
    setApproverIdInput(defaultApproverId);
    setSelectedMatterIds([]);
    setMaskedTargetsToPreserve([]);
    setMatterToAdd('');
    setAllowPersonIds([currentUserId].filter((id) => employeeNameById.has(id)));
    setDenyPersonIds([]);
    setAllowToAdd('');
    setDenyToAdd('');
    setFormError(null);
    setFormOpen(true);
  }

  function openEditDrawer(barrier: InformationBarrierView) {
    setLiftingBarrier(null);
    setLiftError(null);
    setEditingBarrier(barrier);
    setNameInput(barrier.name);
    setReasonInput(barrier.reason);
    setApproverIdInput(
      barrier.approvedByPersonId ??
        (barrier.sourceKind === 'migrated_ethical_wall' ? '' : defaultApproverId),
    );
    setSelectedMatterIds(
      barrier.targets
        .filter((t) => t.isAccessible && t.targetType === 'matter')
        .map((t) => t.targetId),
    );
    setMaskedTargetsToPreserve(barrier.targets.filter((t) => !t.isAccessible));
    setMatterToAdd('');
    setAllowPersonIds(
      barrier.principals.filter((p) => p.effect === 'allow').map((p) => p.personId),
    );
    setDenyPersonIds(
      barrier.principals.filter((p) => p.effect === 'deny').map((p) => p.personId),
    );
    setAllowToAdd('');
    setDenyToAdd('');
    setFormError(null);
    setFormOpen(true);
  }

  function openLiftDrawer(barrier: InformationBarrierView) {
    setFormOpen(false);
    setFormError(null);
    setLiftingBarrier(barrier);
    setLiftReasonInput('');
    setLiftError(null);
  }

  function addAllowPerson(personId: string) {
    if (!personId) return;
    setAllowPersonIds((prev) => (prev.includes(personId) ? prev : [...prev, personId]));
    setDenyPersonIds((prev) => prev.filter((id) => id !== personId));
    setAllowToAdd('');
  }

  function addDenyPerson(personId: string) {
    if (!personId) return;
    setDenyPersonIds((prev) => (prev.includes(personId) ? prev : [...prev, personId]));
    setAllowPersonIds((prev) => prev.filter((id) => id !== personId));
    setDenyToAdd('');
  }

  function handleSaveBarrier(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);

    const cleanName = nameInput.trim();
    const cleanReason = reasonInput.trim();
    if (!cleanName || !cleanReason) {
      setFormError('Please provide both a barrier name and a compliance reason.');
      return;
    }

    const targets: InformationBarrierTargetRef[] = [
      ...selectedMatterIds.map(
        (id): InformationBarrierTargetRef => ({ targetType: 'matter', targetId: id }),
      ),
      ...maskedTargetsToPreserve.map(
        (t): InformationBarrierTargetRef => ({
          targetType: t.targetType,
          targetId: t.targetId,
        }),
      ),
    ];

    if (targets.length === 0) {
      setFormError('Select at least one matter to protect under this information barrier.');
      return;
    }

    const allowSet = new Set(allowPersonIds);
    const denySet = new Set(denyPersonIds);
    const principals = [
      ...Array.from(allowSet).map((personId) => ({
        personId,
        effect: 'allow' as const,
      })),
      ...Array.from(denySet).map((personId) => ({
        personId,
        effect: 'deny' as const,
      })),
    ];

    startTransition(async () => {
      if (editingBarrier) {
        const res = await updateInformationBarrierAction({
          barrierId: editingBarrier.id,
          expectedRowVersion: editingBarrier.rowVersion,
          name: cleanName,
          reason: cleanReason,
          approvedByPersonId: approverIdInput.trim() || null,
          targets,
          principals,
        });
        if (isActionDenied(res) || !res.ok) {
          const msg = res.message || 'Unable to update the information barrier.';
          setFormError(msg);
          showToast(msg);
          return;
        }
        setBarriers((prev) =>
          prev.map((item) => (item.id === res.barrier.id ? res.barrier : item)),
        );
        setFormOpen(false);
        setEditingBarrier(null);
        showToast(
          res.calendarSyncWarning
            ? `Updated ${res.barrier.id} (${res.calendarSyncWarning})`
            : `Updated information barrier ${res.barrier.id}`,
        );
        router.refresh();
      } else {
        if (!approverIdInput.trim()) {
          setFormError('Select an eligible compliance approver.');
          return;
        }
        const res = await createInformationBarrierAction({
          name: cleanName,
          reason: cleanReason,
          approvedByPersonId: approverIdInput.trim(),
          targets,
          principals,
        });
        if (isActionDenied(res) || !res.ok) {
          const msg = res.message || 'Unable to create the information barrier.';
          setFormError(msg);
          showToast(msg);
          return;
        }
        setBarriers((prev) => [res.barrier, ...prev]);
        setFormOpen(false);
        showToast(
          res.calendarSyncWarning
            ? `Created ${res.barrier.id} (${res.calendarSyncWarning})`
            : `Created information barrier ${res.barrier.id}`,
        );
        router.refresh();
      }
    });
  }

  function handleConfirmLift(e: React.FormEvent) {
    e.preventDefault();
    if (!liftingBarrier) return;
    setLiftError(null);
    const cleanReason = liftReasonInput.trim();
    if (!cleanReason) {
      setLiftError('Provide a compliance reason before lifting this information barrier.');
      return;
    }

    startTransition(async () => {
      const res = await liftInformationBarrierAction({
        barrierId: liftingBarrier.id,
        expectedRowVersion: liftingBarrier.rowVersion,
        liftReason: cleanReason,
      });
      if (isActionDenied(res) || !res.ok) {
        const msg = res.message || 'Unable to lift this information barrier.';
        setLiftError(msg);
        showToast(msg);
        return;
      }
      setBarriers((prev) =>
        prev.map((item) => (item.id === res.barrier.id ? res.barrier : item)),
      );
      setLiftingBarrier(null);
      setLiftReasonInput('');
      showToast(`Lifted information barrier ${res.barrier.id}`);
      router.refresh();
    });
  }

  return (
    <div className="page-wide">
      <div className="page-header" style={{ alignItems: 'flex-start' }}>
        <div>
          <h1 style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Lock size={22} aria-hidden="true" />
            <span>Information barriers</span>
          </h1>
          <p className="muted" style={{ marginTop: 6, maxWidth: 760 }}>
            Manage ethical walls and information barriers restricting access to confidential
            matters. Everyone outside the allow-list is excluded, and explicit deny entries block
            access everywhere.
          </p>
        </div>

        {canManage ? (
          <button
            type="button"
            className="btn btn--primary"
            data-testid="new-barrier-button"
            onClick={openCreateDrawer}
          >
            <Plus size={16} aria-hidden="true" />
            <span>New information barrier</span>
          </button>
        ) : null}
      </div>

      {canManage && !mfaVerified ? (
        <div
          className="subcard"
          role="status"
          style={{
            marginBottom: 16,
            borderLeft: '4px solid var(--status-warning, #d97706)',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <ShieldAlert size={18} aria-hidden="true" />
          <span style={{ fontSize: 13 }}>
            Multi-factor authentication (MFA) is required before creating, updating, or lifting an
            information barrier.
          </span>
        </div>
      ) : null}

      {/* Create / Edit Barrier Drawer */}
      {formOpen && canManage ? (
        <section
          className="home-panel"
          aria-label={editingBarrier ? 'Edit information barrier' : 'Create information barrier'}
          data-testid="barrier-form-drawer"
          style={{ marginBottom: 20 }}
        >
          <div className="panel-header">
            <h2 className="panel-title">
              {editingBarrier
                ? `Edit information barrier ${editingBarrier.id}`
                : 'New information barrier'}
            </h2>
          </div>
          <form onSubmit={handleSaveBarrier} className="panel-body padded">
            <div
              className="subcard"
              role="note"
              style={{
                marginBottom: 14,
                background: 'var(--bg-subtle)',
                fontSize: 13,
              }}
            >
              <div>
                <strong>Non-confidentiality reminder:</strong> {NON_CONFIDENTIAL_REMINDER}
              </div>
              <div className="muted" style={{ marginTop: 4 }}>
                {MATTER_ONLY_SCOPE_NOTE}
              </div>
            </div>

            {formError ? (
              <div
                role="alert"
                style={{
                  marginBottom: 14,
                  padding: '10px 12px',
                  borderRadius: 6,
                  background: 'rgba(220, 38, 38, 0.08)',
                  border: '1px solid var(--status-alert, #dc2626)',
                  color: 'var(--status-alert, #dc2626)',
                  fontSize: 13,
                }}
              >
                {formError}
              </div>
            ) : null}

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                gap: 14,
                marginBottom: 14,
              }}
            >
              <div className="field-group" style={{ marginBottom: 0 }}>
                <label className="field-label" htmlFor="barrier-name-input">
                  Barrier name <span className="field-required">*</span>
                </label>
                <input
                  id="barrier-name-input"
                  type="text"
                  className="field-input"
                  placeholder="e.g. Project Harbour conflict screen"
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                />
              </div>

              <div className="field-group" style={{ marginBottom: 0 }}>
                <label className="field-label" htmlFor="barrier-approver-select">
                  Compliance approver{' '}
                  {editingBarrier?.sourceKind === 'migrated_ethical_wall' &&
                  !editingBarrier.approvedByPersonId ? (
                    ''
                  ) : (
                    <span className="field-required">*</span>
                  )}
                </label>
                <select
                  id="barrier-approver-select"
                  className="field-select"
                  value={approverIdInput}
                  onChange={(e) => setApproverIdInput(e.target.value)}
                >
                  {editingBarrier?.sourceKind === 'migrated_ethical_wall' &&
                  editingBarrier.approvedByPersonId === null ? (
                    <option value="">Keep unrecorded ({MIGRATED_NO_APPROVER_TEXT})</option>
                  ) : null}
                  {eligibleApprovers.map((app) => (
                    <option key={app.id} value={app.id}>
                      {app.displayName}
                      {app.jobTitle ? ` (${app.jobTitle})` : ''}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="field-group" style={{ marginBottom: 14 }}>
              <label className="field-label" htmlFor="barrier-reason-input">
                Compliance reason <span className="field-required">*</span>
              </label>
              <textarea
                id="barrier-reason-input"
                rows={2}
                className="field-textarea"
                placeholder="Record the conflict screen or compliance reason without confidential client or party names…"
                value={reasonInput}
                onChange={(e) => setReasonInput(e.target.value)}
              />
            </div>

            {/* Protected matter targets */}
            <div className="subcard" style={{ marginBottom: 14 }}>
              <div className="section-label" style={{ marginBottom: 8 }}>
                Protected matters (matter target only)
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                {selectedMatterIds.map((mId) => {
                  const m = matterById.get(mId);
                  return (
                    <span
                      key={mId}
                      className="pill"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        padding: '4px 10px',
                        borderRadius: 999,
                        background: 'var(--bg-subtle)',
                        border: '1px solid var(--border-subtle)',
                        fontSize: 12.5,
                      }}
                    >
                      <span>{m ? `${m.matterNumber} — ${m.title}` : mId}</span>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        aria-label={`Remove ${m ? m.matterNumber : mId}`}
                        style={{ padding: '0 4px', fontSize: 12 }}
                        onClick={() =>
                          setSelectedMatterIds((prev) => prev.filter((id) => id !== mId))
                        }
                      >
                        ×
                      </button>
                    </span>
                  );
                })}
                {maskedTargetsToPreserve.map((_, idx) => (
                  <span
                    key={`masked-target-${idx}`}
                    className="pill"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '4px 10px',
                      borderRadius: 999,
                      background: 'var(--bg-subtle)',
                      border: '1px solid var(--border-subtle)',
                      fontSize: 12.5,
                    }}
                  >
                    <Lock size={12} aria-hidden="true" />
                    <span>{MASKED_TARGET_LABEL}</span>
                  </span>
                ))}
                {selectedMatterIds.length === 0 && maskedTargetsToPreserve.length === 0 ? (
                  <span className="muted" style={{ fontSize: 12.5 }}>
                    No matters selected yet.
                  </span>
                ) : null}
              </div>

              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <select
                  aria-label="Select a matter to protect"
                  className="field-select"
                  style={{ minWidth: 280, maxWidth: 480 }}
                  value={matterToAdd}
                  onChange={(e) => setMatterToAdd(e.target.value)}
                >
                  <option value="">Add accessible matter…</option>
                  {availableMattersToAdd.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.matterNumber} — {m.title}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={!matterToAdd}
                  onClick={() => {
                    if (!matterToAdd) return;
                    setSelectedMatterIds((prev) =>
                      prev.includes(matterToAdd) ? prev : [...prev, matterToAdd],
                    );
                    setMatterToAdd('');
                  }}
                >
                  Add matter
                </button>
              </div>
            </div>

            {/* Allow-list & Explicit deny-list */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
                gap: 14,
                marginBottom: 14,
              }}
            >
              <div className="subcard">
                <div className="section-label" style={{ marginBottom: 8 }}>
                  Allow-list ({allowPersonIds.length})
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
                  {allowPersonIds.length === 0 ? (
                    <span className="muted" style={{ fontSize: 12.5 }}>
                      Empty allow-list (nobody permitted).
                    </span>
                  ) : (
                    allowPersonIds.map((pid) => (
                      <span
                        key={pid}
                        className="pill"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '3px 9px',
                          borderRadius: 999,
                          background: 'var(--bg-subtle)',
                          border: '1px solid var(--border-subtle)',
                          fontSize: 12.5,
                        }}
                      >
                        <span>{employeeNameById.get(pid) ?? pid}</span>
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          aria-label={`Remove ${employeeNameById.get(pid) ?? pid} from allow-list`}
                          style={{ padding: '0 4px' }}
                          onClick={() =>
                            setAllowPersonIds((prev) => prev.filter((id) => id !== pid))
                          }
                        >
                          ×
                        </button>
                      </span>
                    ))
                  )}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <select
                    aria-label="Add colleague to allow-list"
                    className="field-select"
                    value={allowToAdd}
                    onChange={(e) => setAllowToAdd(e.target.value)}
                  >
                    <option value="">Select colleague…</option>
                    {availableAllowEmployees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.displayName}
                        {emp.jobTitle ? ` — ${emp.jobTitle}` : ''}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={!allowToAdd}
                    onClick={() => addAllowPerson(allowToAdd)}
                  >
                    Allow
                  </button>
                </div>
              </div>

              <div className="subcard">
                <div className="section-label" style={{ marginBottom: 8 }}>
                  Explicit deny-list ({denyPersonIds.length})
                </div>
                <p className="muted" style={{ fontSize: 12, marginTop: 0, marginBottom: 8 }}>
                  Explicit deny overrides allow and blocks access everywhere, including Risk &amp;
                  Compliance and Managing Partners.
                </p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
                  {denyPersonIds.length === 0 ? (
                    <span className="muted" style={{ fontSize: 12.5 }}>
                      No explicit denials.
                    </span>
                  ) : (
                    denyPersonIds.map((pid) => (
                      <span
                        key={pid}
                        className="pill"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '3px 9px',
                          borderRadius: 999,
                          background: 'rgba(220, 38, 38, 0.08)',
                          border: '1px solid rgba(220, 38, 38, 0.35)',
                          fontSize: 12.5,
                        }}
                      >
                        <span>{employeeNameById.get(pid) ?? pid}</span>
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          aria-label={`Remove ${employeeNameById.get(pid) ?? pid} from deny-list`}
                          style={{ padding: '0 4px' }}
                          onClick={() =>
                            setDenyPersonIds((prev) => prev.filter((id) => id !== pid))
                          }
                        >
                          ×
                        </button>
                      </span>
                    ))
                  )}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <select
                    aria-label="Add colleague to deny-list"
                    className="field-select"
                    value={denyToAdd}
                    onChange={(e) => setDenyToAdd(e.target.value)}
                  >
                    <option value="">Select colleague…</option>
                    {availableDenyEmployees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.displayName}
                        {emp.jobTitle ? ` — ${emp.jobTitle}` : ''}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={!denyToAdd}
                    onClick={() => addDenyPerson(denyToAdd)}
                  >
                    Deny
                  </button>
                </div>
                {denyPersonIds.includes(currentUserId) ? (
                  <p
                    role="status"
                    style={{
                      marginTop: 8,
                      marginBottom: 0,
                      fontSize: 12,
                      color: 'var(--status-alert, #dc2626)',
                    }}
                  >
                    Warning: Placing yourself on the explicit deny-list will prevent you from
                    viewing or administering this barrier once saved.
                  </p>
                ) : null}
              </div>
            </div>

            <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn--ghost"
                disabled={pending}
                onClick={() => {
                  setFormOpen(false);
                  setEditingBarrier(null);
                  setFormError(null);
                }}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn--primary" disabled={pending}>
                {pending
                  ? 'Saving…'
                  : editingBarrier
                    ? 'Save barrier changes'
                    : 'Create information barrier'}
              </button>
            </div>
          </form>
        </section>
      ) : null}

      {/* Lift Barrier Drawer */}
      {liftingBarrier && canManage ? (
        <section
          className="home-panel"
          aria-label={`Lift barrier ${liftingBarrier.id}`}
          data-testid="barrier-lift-drawer"
          style={{ marginBottom: 20 }}
        >
          <div className="panel-header">
            <h2 className="panel-title">
              Lift information barrier {liftingBarrier.id} — {liftingBarrier.name}
            </h2>
          </div>
          <form onSubmit={handleConfirmLift} className="panel-body padded">
            <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>
              {NON_CONFIDENTIAL_REMINDER}
            </p>
            {liftError ? (
              <div
                role="alert"
                style={{
                  marginBottom: 12,
                  padding: '10px 12px',
                  borderRadius: 6,
                  background: 'rgba(220, 38, 38, 0.08)',
                  border: '1px solid var(--status-alert, #dc2626)',
                  color: 'var(--status-alert, #dc2626)',
                  fontSize: 13,
                }}
              >
                {liftError}
              </div>
            ) : null}
            <div className="field-group" style={{ marginBottom: 12 }}>
              <label className="field-label" htmlFor="barrier-lift-reason-input">
                Compliance reason for lifting <span className="field-required">*</span>
              </label>
              <textarea
                id="barrier-lift-reason-input"
                rows={2}
                className="field-textarea"
                placeholder="Record the compliance decision for lifting this barrier…"
                value={liftReasonInput}
                onChange={(e) => setLiftReasonInput(e.target.value)}
              />
            </div>
            <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn--ghost"
                disabled={pending}
                onClick={() => {
                  setLiftingBarrier(null);
                  setLiftError(null);
                }}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn--primary" disabled={pending}>
                {pending ? 'Lifting…' : 'Confirm lift barrier'}
              </button>
            </div>
          </form>
        </section>
      ) : null}

      {/* Filters & Search */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          marginBottom: 16,
        }}
      >
        <div className="tabs-bar" role="tablist" aria-label="Filter barriers by status">
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === 'all'}
            className={`tab-btn ${statusFilter === 'all' ? 'tab-btn--active' : ''}`}
            onClick={() => setStatusFilter('all')}
          >
            All ({counts.total})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === 'active'}
            className={`tab-btn ${statusFilter === 'active' ? 'tab-btn--active' : ''}`}
            onClick={() => setStatusFilter('active')}
          >
            Active ({counts.active})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === 'lifted'}
            className={`tab-btn ${statusFilter === 'lifted' ? 'tab-btn--active' : ''}`}
            onClick={() => setStatusFilter('lifted')}
          >
            Lifted ({counts.lifted})
          </button>
        </div>

        <input
          type="search"
          aria-label="Filter information barriers"
          className="field-input"
          style={{ maxWidth: 340 }}
          placeholder="Search barrier ID, name, reason, approver, or colleague…"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
      </div>

      {/* Barrier list */}
      {filteredBarriers.length === 0 ? (
        <section className="home-panel">
          <div className="panel-body padded">
            <p className="muted" style={{ margin: 0 }}>
              {barriers.length === 0
                ? 'No information barriers are recorded for you to view.'
                : 'No information barriers match the current filter.'}
            </p>
          </div>
        </section>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {filteredBarriers.map((b) => (
            <section
              key={b.id}
              className="home-panel"
              data-testid={`barrier-card-${b.id}`}
              aria-label={`Information barrier ${b.id}`}
            >
              <div className="panel-body padded">
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span
                        style={{
                          fontFamily: 'var(--font-mono, monospace)',
                          fontSize: 12.5,
                          fontWeight: 700,
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {b.id}
                      </span>
                      <strong style={{ fontSize: 15 }}>{b.name}</strong>
                      <StatusPill
                        label={b.status === 'active' ? 'Active' : 'Lifted'}
                        tone={b.status === 'active' ? 'warning' : 'neutral'}
                      />
                      <StatusPill label={sourceKindLabel(b.sourceKind)} tone="neutral" />
                    </div>

                    <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>
                      {b.approvedByPersonId ? (
                        <>
                          Approved by <strong>{b.approvedByDisplayName}</strong>
                          {b.approvedAt ? ` · ${formatDateTime(b.approvedAt)}` : ''}
                        </>
                      ) : (
                        <span>{MIGRATED_NO_APPROVER_TEXT}</span>
                      )}
                      {' · '}
                      Updated {formatDateTime(b.updatedAt)}
                    </div>
                  </div>

                  {b.status === 'active' && canManage ? (
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        onClick={() => openEditDrawer(b)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => openLiftDrawer(b)}
                      >
                        <ShieldOff size={14} aria-hidden="true" />
                        <span>Lift barrier</span>
                      </button>
                    </div>
                  ) : null}
                </div>

                <p style={{ margin: '10px 0', fontSize: 13.5 }}>{b.reason}</p>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                    gap: 12,
                    marginTop: 10,
                  }}
                >
                  <div className="subcard">
                    <div className="section-label" style={{ marginBottom: 6 }}>
                      Targets ({b.targetCount})
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {b.targets.map((t, idx) =>
                        t.isAccessible ? (
                          <Link
                            key={`${b.id}-t-${t.targetId}`}
                            href={`/matters/${t.targetId}`}
                            className="btn btn--secondary btn--sm"
                            style={{ fontSize: 12 }}
                          >
                            {t.displayLabel}
                          </Link>
                        ) : (
                          <span
                            key={`${b.id}-masked-${idx}`}
                            className="pill"
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              padding: '3px 9px',
                              borderRadius: 999,
                              background: 'var(--bg-subtle)',
                              border: '1px solid var(--border-subtle)',
                              fontSize: 12,
                            }}
                          >
                            <Lock size={11} aria-hidden="true" />
                            <span>{MASKED_TARGET_LABEL}</span>
                          </span>
                        ),
                      )}
                    </div>
                  </div>

                  <div className="subcard">
                    <div className="section-label" style={{ marginBottom: 6 }}>
                      Allow-list ({b.allowCount})
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {b.allowCount === 0 ? (
                        <span className="muted" style={{ fontSize: 12.5 }}>
                          Empty allow-list
                        </span>
                      ) : (
                        b.principals
                          .filter((p) => p.effect === 'allow')
                          .map((p) => (
                            <span
                              key={`${b.id}-allow-${p.personId}`}
                              className="pill"
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                padding: '2px 8px',
                                borderRadius: 999,
                                background: 'var(--bg-subtle)',
                                border: '1px solid var(--border-subtle)',
                                fontSize: 12,
                              }}
                            >
                              <ShieldCheck size={11} aria-hidden="true" />
                              <span>{p.displayName}</span>
                            </span>
                          ))
                      )}
                    </div>
                  </div>

                  <div className="subcard">
                    <div className="section-label" style={{ marginBottom: 6 }}>
                      Explicit deny-list ({b.denyCount})
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {b.denyCount === 0 ? (
                        <span className="muted" style={{ fontSize: 12.5 }}>
                          None
                        </span>
                      ) : (
                        b.principals
                          .filter((p) => p.effect === 'deny')
                          .map((p) => (
                            <span
                              key={`${b.id}-deny-${p.personId}`}
                              className="pill"
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                padding: '2px 8px',
                                borderRadius: 999,
                                background: 'rgba(220, 38, 38, 0.08)',
                                border: '1px solid rgba(220, 38, 38, 0.35)',
                                fontSize: 12,
                              }}
                            >
                              <span>{p.displayName}</span>
                            </span>
                          ))
                      )}
                    </div>
                  </div>
                </div>

                {b.status === 'lifted' ? (
                  <div
                    className="subcard"
                    style={{ marginTop: 12, background: 'var(--bg-subtle)', fontSize: 13 }}
                  >
                    <div>
                      <strong>Lifted by {b.liftedByDisplayName || 'Colleague'}</strong>
                      {b.liftedAt ? ` · ${formatDateTime(b.liftedAt)}` : ''}
                    </div>
                    {b.liftReason ? (
                      <div className="muted" style={{ marginTop: 4 }}>
                        Lift reason: {b.liftReason}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
