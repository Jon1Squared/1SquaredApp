'use client';

import React, { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Lock, Plus, Search, ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import type { InformationBarrierTargetType } from '@platform/core';
import type {
  BarrierTargetSearchItem,
  BarriersManagementBootstrapData,
  InformationBarrierTargetSubmission,
  InformationBarrierTargetView,
  InformationBarrierView,
} from '@/server/informationBarrierServices';
import {
  createInformationBarrierAction,
  liftInformationBarrierAction,
  previewClientBarrierImpactAction,
  searchBarrierTargetsAction,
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
const MULTI_TARGET_SCOPE_NOTE =
  'Barriers can protect matters, individual clients, client organisations, or generated documents. Firm employees (current or former) cannot be set as person barrier targets — use their HR staff matter instead.';
const DOCUMENT_SHAREPOINT_BOUNDARY_NOTE =
  'Document barriers protect generated documents in 1Squared. To restrict a single file uploaded to SharePoint, place a barrier on the matter.';

const TARGET_TYPE_OPTIONS: ReadonlyArray<{
  readonly value: InformationBarrierTargetType;
  readonly label: string;
}> = [
  { value: 'matter', label: 'Matter' },
  { value: 'person', label: 'Client (person)' },
  { value: 'organisation', label: 'Client (organisation)' },
  { value: 'document', label: 'Generated document' },
];

function targetTypeBadgeLabel(targetType: InformationBarrierTargetType): string {
  switch (targetType) {
    case 'person':
      return 'Person';
    case 'organisation':
      return 'Organisation';
    case 'document':
      return 'Document';
    case 'matter':
    default:
      return 'Matter';
  }
}

interface SelectedBarrierTargetChip {
  readonly targetType: InformationBarrierTargetType;
  readonly targetId: string;
  readonly label: string;
}

interface CombinedClientCascadePreview {
  readonly matterCount: number;
  readonly enquiryCount: number;
  readonly quoteCount: number;
}

type StatusFilter = 'all' | 'active' | 'lifted';

interface BarriersClientProps {
  initialBarriers: readonly InformationBarrierView[];
  activeEmployees: BarriersManagementBootstrapData['activeEmployees'];
  eligibleApprovers: BarriersManagementBootstrapData['eligibleApprovers'];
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
  const [selectedTargets, setSelectedTargets] = useState<readonly SelectedBarrierTargetChip[]>([]);
  const [maskedTargetsToPreserve, setMaskedTargetsToPreserve] = useState<
    readonly InformationBarrierTargetView[]
  >([]);
  const [targetTypeToAdd, setTargetTypeToAdd] = useState<InformationBarrierTargetType>('matter');
  const [targetSearchQuery, setTargetSearchQuery] = useState('');
  const [targetSearchResults, setTargetSearchResults] = useState<
    readonly BarrierTargetSearchItem[]
  >([]);
  const [targetSearchLoading, setTargetSearchLoading] = useState(false);
  const [targetSearchError, setTargetSearchError] = useState<string | null>(null);
  const [cascadePreview, setCascadePreview] = useState<CombinedClientCascadePreview | null>(null);
  const [cascadePreviewLoading, setCascadePreviewLoading] = useState(false);
  const [allowPersonIds, setAllowPersonIds] = useState<string[]>([]);
  const [denyPersonIds, setDenyPersonIds] = useState<string[]>([]);
  const [allowToAdd, setAllowToAdd] = useState('');
  const [denyToAdd, setDenyToAdd] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const prefilledClientKeyRef = useRef<string>('');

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

  const availableSearchResults = useMemo(() => {
    const selectedKeys = new Set(
      selectedTargets.map((t) => `${t.targetType}:${t.targetId}`),
    );
    return targetSearchResults.filter(
      (item) => !selectedKeys.has(`${item.targetType}:${item.targetId}`),
    );
  }, [targetSearchResults, selectedTargets]);

  const availableAllowEmployees = useMemo(() => {
    const selectedSet = new Set([...allowPersonIds, ...denyPersonIds]);
    return activeEmployees.filter((e) => !selectedSet.has(e.id));
  }, [activeEmployees, allowPersonIds, denyPersonIds]);

  const availableDenyEmployees = useMemo(() => {
    const selectedSet = new Set([...allowPersonIds, ...denyPersonIds]);
    return activeEmployees.filter((e) => !selectedSet.has(e.id));
  }, [activeEmployees, allowPersonIds, denyPersonIds]);

  const selectedClientTargetKey = useMemo(() => {
    const personIds = selectedTargets
      .filter((t) => t.targetType === 'person')
      .map((t) => t.targetId)
      .sort();
    const orgIds = selectedTargets
      .filter((t) => t.targetType === 'organisation')
      .map((t) => t.targetId)
      .sort();
    if (personIds.length === 0 && orgIds.length === 0) return '';
    return `p:${personIds.join(',')}|o:${orgIds.join(',')}`;
  }, [selectedTargets]);

  useEffect(() => {
    if (!formOpen || !canManage) return;
    let cancelled = false;
    const handle = setTimeout(() => {
      void (async () => {
        setTargetSearchLoading(true);
        setTargetSearchError(null);
        const res = await searchBarrierTargetsAction({
          targetType: targetTypeToAdd,
          query: targetSearchQuery,
          limit: 20,
        });
        if (cancelled) return;
        setTargetSearchLoading(false);
        if (isActionDenied(res) || !res.ok) {
          setTargetSearchResults([]);
          setTargetSearchError(
            res.message || 'Unable to search accessible barrier targets.',
          );
          return;
        }
        setTargetSearchResults(res.items);
      })();
    }, targetSearchQuery.trim() ? 200 : 0);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [formOpen, canManage, targetTypeToAdd, targetSearchQuery]);

  useEffect(() => {
    if (!formOpen || !canManage || !selectedClientTargetKey) {
      return;
    }
    const personIds = selectedTargets
      .filter((t) => t.targetType === 'person')
      .map((t) => t.targetId);
    const orgIds = selectedTargets
      .filter((t) => t.targetType === 'organisation')
      .map((t) => t.targetId);

    let cancelled = false;
    const handle = setTimeout(() => {
      void (async () => {
        setCascadePreviewLoading(true);
        const requests = [
          ...(personIds.length > 0
            ? [
                previewClientBarrierImpactAction({
                  targetType: 'person',
                  targetIds: personIds,
                  excludeDenyPersonIds: denyPersonIds,
                }),
              ]
            : []),
          ...(orgIds.length > 0
            ? [
                previewClientBarrierImpactAction({
                  targetType: 'organisation',
                  targetIds: orgIds,
                  excludeDenyPersonIds: denyPersonIds,
                }),
              ]
            : []),
        ];
        const results = await Promise.all(requests);
        if (cancelled) return;
        setCascadePreviewLoading(false);

        let matterCount = 0;
        let enquiryCount = 0;
        let quoteCount = 0;
        const suggestedIds = new Set<string>();
        let hadSuccess = false;
        for (const r of results) {
          if (!isActionDenied(r) && r.ok) {
            hadSuccess = true;
            matterCount += r.matterCount;
            enquiryCount += r.enquiryCount;
            quoteCount += r.quoteCount;
            for (const pid of r.suggestAllowPersonIds) {
              suggestedIds.add(pid);
            }
          }
        }
        if (!hadSuccess) {
          setCascadePreview(null);
          return;
        }
        setCascadePreview({ matterCount, enquiryCount, quoteCount });
        if (
          !editingBarrier &&
          prefilledClientKeyRef.current !== selectedClientTargetKey
        ) {
          prefilledClientKeyRef.current = selectedClientTargetKey;
          const denySet = new Set(denyPersonIds);
          setAllowPersonIds((prev) => {
            const next = new Set(prev);
            for (const pid of suggestedIds) {
              if (!denySet.has(pid) && employeeNameById.has(pid)) {
                next.add(pid);
              }
            }
            return Array.from(next);
          });
        }
      })();
    }, 0);

    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [
    formOpen,
    canManage,
    selectedClientTargetKey,
    selectedTargets,
    denyPersonIds,
    editingBarrier,
    employeeNameById,
  ]);

  function openCreateDrawer() {
    prefilledClientKeyRef.current = '';
    setLiftingBarrier(null);
    setLiftError(null);
    setEditingBarrier(null);
    setNameInput('');
    setReasonInput('');
    setApproverIdInput(defaultApproverId);
    setSelectedTargets([]);
    setMaskedTargetsToPreserve([]);
    setTargetTypeToAdd('matter');
    setTargetSearchQuery('');
    setTargetSearchResults([]);
    setTargetSearchError(null);
    setCascadePreview(null);
    setAllowPersonIds([currentUserId].filter((id) => employeeNameById.has(id)));
    setDenyPersonIds([]);
    setAllowToAdd('');
    setDenyToAdd('');
    setFormError(null);
    setFormOpen(true);
  }

  function openEditDrawer(barrier: InformationBarrierView) {
    prefilledClientKeyRef.current = '';
    setLiftingBarrier(null);
    setLiftError(null);
    setEditingBarrier(barrier);
    setNameInput(barrier.name);
    setReasonInput(barrier.reason);
    setApproverIdInput(
      barrier.approvedByPersonId ??
        (barrier.sourceKind === 'migrated_ethical_wall' ? '' : defaultApproverId),
    );
    setSelectedTargets(
      barrier.targets
        .filter(
          (t): t is InformationBarrierTargetView & { targetId: string } =>
            t.isAccessible && typeof t.targetId === 'string' && t.targetId.length > 0,
        )
        .map((t) => ({
          targetType: t.targetType,
          targetId: t.targetId,
          label: t.displayLabel,
        })),
    );
    setMaskedTargetsToPreserve(barrier.targets.filter((t) => !t.isAccessible));
    setTargetTypeToAdd('matter');
    setTargetSearchQuery('');
    setTargetSearchResults([]);
    setTargetSearchError(null);
    setCascadePreview(null);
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

  function addSelectedTarget(item: BarrierTargetSearchItem) {
    const key = `${item.targetType}:${item.targetId}`;
    setSelectedTargets((prev) =>
      prev.some((t) => `${t.targetType}:${t.targetId}` === key)
        ? prev
        : [
            ...prev,
            {
              targetType: item.targetType,
              targetId: item.targetId,
              label: item.label,
            },
          ],
    );
  }

  function removeSelectedTarget(targetType: InformationBarrierTargetType, targetId: string) {
    setSelectedTargets((prev) => {
      const next = prev.filter(
        (t) => !(t.targetType === targetType && t.targetId === targetId),
      );
      if (
        !next.some(
          (t) => t.targetType === 'person' || t.targetType === 'organisation',
        )
      ) {
        setCascadePreview(null);
      }
      return next;
    });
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

    const totalTargets = selectedTargets.length + maskedTargetsToPreserve.length;
    if (totalTargets === 0) {
      setFormError(
        'Select at least one matter, client, organisation, or generated document to protect under this information barrier.',
      );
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
        const updateTargets: InformationBarrierTargetSubmission[] = [
          ...selectedTargets.map((t) => ({
            targetType: t.targetType,
            targetId: t.targetId,
          })),
          ...maskedTargetsToPreserve
            .filter(
              (t): t is InformationBarrierTargetView & { maskedToken: string } =>
                typeof t.maskedToken === 'string' && t.maskedToken.length > 0,
            )
            .map((t) => ({
              targetType: t.targetType,
              maskedToken: t.maskedToken,
            })),
        ];
        const res = await updateInformationBarrierAction({
          barrierId: editingBarrier.id,
          expectedRowVersion: editingBarrier.rowVersion,
          name: cleanName,
          reason: cleanReason,
          approvedByPersonId: approverIdInput.trim() || null,
          targets: updateTargets,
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
          targets: selectedTargets.map((t) => ({
            targetType: t.targetType,
            targetId: t.targetId,
          })),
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
            matters, clients, organisations, and generated documents. Everyone outside the
            allow-list is excluded, and explicit deny entries block access everywhere.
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
                {MULTI_TARGET_SCOPE_NOTE}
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

            {/* Protected targets (Matter, Client Person, Client Organisation, Generated Document) */}
            <div className="subcard" style={{ marginBottom: 14 }}>
              <div className="section-label" style={{ marginBottom: 6 }}>
                Protected targets
              </div>
              <p
                className="muted"
                data-testid="barrier-protected-targets-guidance"
                style={{ fontSize: 12.5, marginTop: 0, marginBottom: 6 }}
              >
                You can protect a matter, a client (person or organisation) or a generated
                document. A barrier on a client also covers their matters, enquiries and quotes.
              </p>
              <p
                className="muted"
                data-testid="barrier-document-scope-note"
                style={{ fontSize: 12.5, marginTop: 0, marginBottom: 10 }}
              >
                {DOCUMENT_SHAREPOINT_BOUNDARY_NOTE}
              </p>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                {selectedTargets.map((t) => (
                  <span
                    key={`${t.targetType}:${t.targetId}`}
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
                    <span className="muted" style={{ fontSize: 11, fontWeight: 600 }}>
                      {targetTypeBadgeLabel(t.targetType)}:
                    </span>
                    <span>{t.label}</span>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      aria-label={`Remove ${t.label}`}
                      style={{ padding: '0 4px', fontSize: 12 }}
                      onClick={() => removeSelectedTarget(t.targetType, t.targetId)}
                    >
                      ×
                    </button>
                  </span>
                ))}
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
                {selectedTargets.length === 0 && maskedTargetsToPreserve.length === 0 ? (
                  <span className="muted" style={{ fontSize: 12.5 }}>
                    No targets selected yet.
                  </span>
                ) : null}
              </div>

              {selectedClientTargetKey && (cascadePreview || cascadePreviewLoading) ? (
                <div
                  className="subcard"
                  role="status"
                  data-testid="client-cascade-preview-banner"
                  style={{
                    marginBottom: 10,
                    background: 'rgba(37, 99, 235, 0.06)',
                    borderLeft: '4px solid var(--brand-primary, #2563eb)',
                    fontSize: 12.5,
                  }}
                >
                  {cascadePreviewLoading && !cascadePreview ? (
                    <span>Calculating client barrier cascade impact…</span>
                  ) : cascadePreview ? (
                    <span>
                      Placing this client barrier will cascade to{' '}
                      <strong>{cascadePreview.matterCount}</strong>{' '}
                      {cascadePreview.matterCount === 1 ? 'matter' : 'matters'},{' '}
                      <strong>{cascadePreview.enquiryCount}</strong>{' '}
                      {cascadePreview.enquiryCount === 1 ? 'enquiry' : 'enquiries'}, and{' '}
                      <strong>{cascadePreview.quoteCount}</strong>{' '}
                      {cascadePreview.quoteCount === 1 ? 'quote' : 'quotes'}. Existing matter team
                      members have been pre-selected on the allow-list below — review and remove
                      anyone who should be excluded.
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div
                style={{
                  display: 'flex',
                  gap: 8,
                  alignItems: 'flex-end',
                  flexWrap: 'wrap',
                  marginBottom: 8,
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label className="field-label" htmlFor="barrier-target-type-select">
                    What do you want to protect?
                  </label>
                  <select
                    id="barrier-target-type-select"
                    data-testid="barrier-target-type-select"
                    className="field-select"
                    style={{ minWidth: 190 }}
                    value={targetTypeToAdd}
                    onChange={(e) => {
                      setTargetTypeToAdd(e.target.value as InformationBarrierTargetType);
                      setTargetSearchQuery('');
                    }}
                  >
                    {TARGET_TYPE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div style={{ position: 'relative', flex: '1 1 260px', maxWidth: 420 }}>
                  <input
                    type="search"
                    aria-label="Search accessible targets to protect"
                    data-testid="barrier-target-search-input"
                    className="field-input"
                    placeholder={`Search accessible ${targetTypeBadgeLabel(targetTypeToAdd).toLowerCase()}s…`}
                    value={targetSearchQuery}
                    onChange={(e) => setTargetSearchQuery(e.target.value)}
                  />
                </div>
              </div>

              {targetSearchError ? (
                <p
                  role="alert"
                  style={{ margin: '4px 0', fontSize: 12.5, color: 'var(--status-alert, #dc2626)' }}
                >
                  {targetSearchError}
                </p>
              ) : targetSearchLoading && targetSearchResults.length === 0 ? (
                <p className="muted" style={{ margin: '4px 0', fontSize: 12.5 }}>
                  Searching…
                </p>
              ) : availableSearchResults.length > 0 ? (
                <div
                  data-testid="barrier-target-search-results"
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 6,
                    marginTop: 6,
                  }}
                >
                  {availableSearchResults.map((item) => (
                    <button
                      key={`${item.targetType}:${item.targetId}`}
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => addSelectedTarget(item)}
                      style={{ fontSize: 12 }}
                    >
                      <Search size={11} aria-hidden="true" />
                      <span>
                        + {item.label}
                        {item.subtitle ? ` (${item.subtitle})` : ''}
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="muted" style={{ margin: '4px 0', fontSize: 12.5 }}>
                  No matching accessible targets found.
                </p>
              )}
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
                        t.isAccessible && t.targetId ? (
                          t.targetType === 'document' ? (
                            <a
                              key={`${b.id}-t-${t.targetType}-${t.targetId}`}
                              href={`/api/documents/download?documentId=${encodeURIComponent(t.targetId)}`}
                              className="btn btn--secondary btn--sm"
                              style={{ fontSize: 12 }}
                            >
                              {targetTypeBadgeLabel(t.targetType)}: {t.displayLabel}
                            </a>
                          ) : (
                            <Link
                              key={`${b.id}-t-${t.targetType}-${t.targetId}`}
                              href={
                                t.targetType === 'person'
                                  ? `/people/${t.targetId}`
                                  : t.targetType === 'organisation'
                                    ? `/organisations/${t.targetId}`
                                    : `/matters/${t.targetId}`
                              }
                              className="btn btn--secondary btn--sm"
                              style={{ fontSize: 12 }}
                            >
                              {targetTypeBadgeLabel(t.targetType)}: {t.displayLabel}
                            </Link>
                          )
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
