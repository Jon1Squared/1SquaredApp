'use client';

import React, { useEffect, useMemo, useState } from 'react';
import type { MatterHandoverRoleKey } from '@platform/core';
import {
  previewMatterHandoverAction,
  proposeMatterHandoverAction,
} from '@/app/actions';
import { isActionDenied } from '@/domain/actionResult';
import { filterEmployeesForMatterDepartment, isLeaverPerson } from '@/domain/employment';
import { personDisplayName } from '@/domain/names';
import { MATTER_HANDOVER_ROLE_LABELS } from '@/domain/matterHandoverLabels';
import type { ChoiceValue, Matter, Person } from '@/domain/types';

const HIDDEN_ITEMS_NOTICE = "Open items you can't view may also move";

interface MatterHandoverDrawerProps {
  readonly matter: Matter;
  readonly employees: readonly Person[];
  readonly values: readonly ChoiceValue[];
  readonly supervisingPartnerByEmployeeId?: Readonly<Record<string, string>>;
  readonly onClose: () => void;
  readonly onProposed: () => void;
}

export function MatterHandoverDrawer({
  matter,
  employees,
  values,
  supervisingPartnerByEmployeeId,
  onClose,
  onProposed,
}: MatterHandoverDrawerProps) {
  const availableRoles = useMemo(() => {
    const out: Array<{ key: MatterHandoverRoleKey; personId: string }> = [];
    if (matter.leadFeeEarnerId) {
      out.push({ key: 'leadFeeEarner', personId: matter.leadFeeEarnerId });
    }
    if (matter.responsiblePartnerId) {
      out.push({ key: 'responsiblePartner', personId: matter.responsiblePartnerId });
    }
    if (matter.supervisingPartnerId) {
      out.push({ key: 'supervisingPartner', personId: matter.supervisingPartnerId });
    }
    return out;
  }, [matter.leadFeeEarnerId, matter.responsiblePartnerId, matter.supervisingPartnerId]);

  const [selectedRoles, setSelectedRoles] = useState<MatterHandoverRoleKey[]>(() =>
    availableRoles[0] ? [availableRoles[0].key] : [],
  );
  const [toPersonId, setToPersonId] = useState('');
  const [moveTeamMembership, setMoveTeamMembership] = useState(false);
  const [handoverNote, setHandoverNote] = useState('');
  const [previewCounts, setPreviewCounts] = useState<{
    tasks: number;
    quotes: number;
    keyDates: number;
    registerRecords: number;
    undertakings: number;
  } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const selectedFromPersonId = useMemo(() => {
    if (selectedRoles.length === 0) return null;
    const owners = new Set(
      selectedRoles
        .map((rk) => availableRoles.find((r) => r.key === rk)?.personId)
        .filter((id): id is string => Boolean(id)),
    );
    return owners.size === 1 ? Array.from(owners)[0]! : null;
  }, [availableRoles, selectedRoles]);

  const practiceAreas = useMemo(
    () => values.filter((v) => v.listKey === 'practice_area'),
    [values],
  );

  const candidateRecipients = useMemo(() => {
    const active = employees.filter(
      (e) =>
        e.isEmployee &&
        !e.mergedIntoId &&
        e.recordStatusId !== 'record_status.archived' &&
        !isLeaverPerson(e) &&
        e.id !== selectedFromPersonId,
    );
    const includeSupervising = selectedRoles.some(
      (r) => r === 'responsiblePartner' || r === 'supervisingPartner',
    );
    return filterEmployeesForMatterDepartment({
      employees: active,
      practiceAreaId: matter.practiceAreaId,
      practiceAreas,
      includeSupervisingPartners: includeSupervising,
      supervisingPartnerByEmployeeId,
    });
  }, [
    employees,
    matter.practiceAreaId,
    practiceAreas,
    selectedFromPersonId,
    selectedRoles,
    supervisingPartnerByEmployeeId,
  ]);

  useEffect(() => {
    if (selectedRoles.length === 0 || !selectedFromPersonId) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await previewMatterHandoverAction({
        matterId: matter.id,
        roles: selectedRoles,
      });
      if (cancelled) return;
      if (isActionDenied(res)) {
        setPreviewCounts(null);
        setPreviewError(res.message);
        return;
      }
      if (!res.ok) {
        setPreviewCounts(null);
        setPreviewError(res.message);
        return;
      }
      setPreviewError(null);
      setPreviewCounts(res.visibleCounts);
    })();
    return () => {
      cancelled = true;
    };
  }, [matter.id, selectedFromPersonId, selectedRoles]);

  const toggleRole = (roleKey: MatterHandoverRoleKey) => {
    setSubmitError(null);
    setPreviewCounts(null);
    setPreviewError(null);
    setSelectedRoles((prev) =>
      prev.includes(roleKey)
        ? prev.filter((r) => r !== roleKey)
        : [...prev, roleKey],
    );
  };

  const showPreview = selectedRoles.length > 0 && Boolean(selectedFromPersonId);

  const nameOf = (personId: string | null) => {
    if (!personId) return '—';
    const found = employees.find((e) => e.id === personId);
    return found ? personDisplayName(found) : personId;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFromPersonId) {
      setSubmitError('All selected roles in one handover must belong to the same outgoing person.');
      return;
    }
    if (!toPersonId) {
      setSubmitError('Choose the incoming colleague for this handover.');
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await proposeMatterHandoverAction({
        matterId: matter.id,
        roles: selectedRoles,
        toPersonId,
        moveTeamMembership,
        handoverNote: handoverNote.trim() || null,
      });
      if (isActionDenied(res)) {
        setSubmitError(res.message);
        return;
      }
      if (!res.ok) {
        setSubmitError(res.message);
        return;
      }
      onProposed();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      className="card"
      data-testid="matter-handover-drawer"
      style={{ marginBottom: 18, padding: 18, border: '1px solid var(--border-subtle)' }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <h3 style={{ margin: 0, fontSize: 16 }}>Hand over matter</h3>
        <button type="button" className="btn btn--secondary btn--sm" onClick={onClose}>
          Close
        </button>
      </div>
      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div>
          <div className="field-label" style={{ marginBottom: 6 }}>
            Roles to transfer
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {availableRoles.map((r) => (
              <label key={r.key} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13.5 }}>
                <input
                  type="checkbox"
                  data-testid={`handover-role-${r.key}`}
                  checked={selectedRoles.includes(r.key)}
                  onChange={() => toggleRole(r.key)}
                />
                <span>
                  <strong>{MATTER_HANDOVER_ROLE_LABELS[r.key]}</strong> — currently {nameOf(r.personId)}
                </span>
              </label>
            ))}
          </div>
          {selectedRoles.length > 0 && !selectedFromPersonId ? (
            <div style={{ color: 'var(--status-alert)', fontSize: 12.5, marginTop: 4 }}>
              Select roles held by the same outgoing colleague for one handover.
            </div>
          ) : null}
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="handover-recipient">
            Incoming colleague *
          </label>
          <select
            id="handover-recipient"
            data-testid="handover-recipient-select"
            className="field-select"
            value={toPersonId}
            onChange={(e) => {
              setSubmitError(null);
              setToPersonId(e.target.value);
            }}
          >
            <option value="">Select colleague…</option>
            {candidateRecipients.map((emp) => (
              <option key={emp.id} value={emp.id}>
                {personDisplayName(emp)} ({emp.jobTitle})
              </option>
            ))}
          </select>
        </div>

        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13.5 }}>
          <input
            type="checkbox"
            data-testid="handover-move-team-checkbox"
            checked={moveTeamMembership}
            onChange={(e) => setMoveTeamMembership(e.target.checked)}
          />
          <span>Swap outgoing colleague for incoming colleague in matter team members</span>
        </label>

        <div className="field-group">
          <label className="field-label" htmlFor="handover-note">
            Handover note (visible only to colleagues permitted to view this matter)
          </label>
          <textarea
            id="handover-note"
            data-testid="handover-note-input"
            className="field-textarea"
            rows={3}
            value={handoverNote}
            onChange={(e) => setHandoverNote(e.target.value)}
            placeholder="Key context, upcoming deadlines, or open actions…"
          />
        </div>

        <div
          data-testid="handover-preview-box"
          style={{
            padding: '10px 12px',
            borderRadius: 6,
            background: 'var(--bg-subtle, #f8fafc)',
            fontSize: 12.5,
          }}
        >
          {showPreview && previewCounts ? (
            <div style={{ marginBottom: 4 }}>
              Visible open items for {nameOf(selectedFromPersonId)}:{' '}
              <strong>{previewCounts.tasks}</strong> task(s),{' '}
              <strong>{previewCounts.quotes}</strong> quote(s),{' '}
              <strong>{previewCounts.keyDates}</strong> key date(s),{' '}
              <strong>{previewCounts.registerRecords}</strong> register item(s)
              {previewCounts.undertakings > 0
                ? ` (including ${previewCounts.undertakings} undertaking(s))`
                : ''}
              .
            </div>
          ) : null}
          {showPreview && previewError ? (
            <div style={{ color: 'var(--status-alert)', marginBottom: 4 }}>{previewError}</div>
          ) : null}
          <div data-testid="handover-hidden-items-notice" style={{ color: 'var(--text-muted)' }}>
            {HIDDEN_ITEMS_NOTICE}
          </div>
          <div style={{ color: 'var(--text-muted)', marginTop: 4 }}>
            Interactive handovers never change restricted access lists or information barrier membership.
          </div>
        </div>

        {submitError ? (
          <div
            role="alert"
            data-testid="handover-error-banner"
            style={{ color: 'var(--status-alert)', fontSize: 13 }}
          >
            {submitError}
          </div>
        ) : null}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button type="button" className="btn btn--secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            data-testid="handover-submit-btn"
            disabled={submitting || selectedRoles.length === 0 || !selectedFromPersonId || !toPersonId}
          >
            {submitting ? 'Proposing…' : 'Propose handover'}
          </button>
        </div>
      </form>
    </section>
  );
}
