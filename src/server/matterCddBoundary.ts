import 'server-only';

import {
  redactMatterCddFields,
  REDACTED_MATTER_CDD_STATUS,
} from '@platform/core';
import type { Matter } from '@/domain/types';

export { REDACTED_MATTER_CDD_STATUS };

/**
 * Redacts matter-level CDD outcome fields (`amlStatus`, `amlCompletedAt`, and
 * `fieldValues.matterOpeningSnapshot.complianceOnboarding.amlStatus`) on a single
 * `Matter` before returning it to a viewer without `cdd:view` (or restricted by
 * employee-client CDD rules).
 */
export function redactMatterCddForUnpermittedViewer(matter: Matter): Matter {
  return redactMatterCddFields(matter);
}

function isMatterLikeRecord(
  value: Record<string, unknown>,
): value is Record<string, unknown> & {
  amlStatus: string;
  amlCompletedAt: string | null;
  fieldValues?: Record<string, unknown>;
} {
  if (value.recordType === 'matter') {
    return typeof value.amlStatus === 'string';
  }
  return (
    typeof value.amlStatus === 'string' &&
    'amlCompletedAt' in value &&
    typeof value.matterStatusId === 'string'
  );
}

function isClientPriorMatterSummaryLike(value: Record<string, unknown>): boolean {
  return (
    typeof value.id === 'string' &&
    typeof value.clientId === 'string' &&
    value.recordType === undefined &&
    'amlStatus' in value &&
    !('matterStatusId' in value)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isShellSubtree(key: string, value: unknown): boolean {
  if (key === 'ctx' || key === 'store') {
    return true;
  }
  return (
    key === 'shell' &&
    typeof value === 'object' &&
    value !== null &&
    'staffPeopleRaw' in value
  );
}

/**
 * Shared browser-boundary choke point (`R812`): walks any page loader or server
 * action payload returned to a caller without `cdd:view` and guarantees no
 * `Matter` or `ClientPriorMatterSummary` leaks matter-level CDD outcomes.
 */
export function redactMatterCddInBrowserPayload<T>(
  payload: T,
  canViewCdd: boolean,
): T {
  if (canViewCdd || payload === null || typeof payload !== 'object') {
    return payload;
  }

  const visited = new WeakMap<object, unknown>();

  const visit = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (visited.has(value)) {
      return visited.get(value);
    }
    if (
      value instanceof Date ||
      value instanceof RegExp ||
      value instanceof Error ||
      ArrayBuffer.isView(value) ||
      value instanceof Map ||
      value instanceof Set
    ) {
      return value;
    }

    if (Array.isArray(value)) {
      let changed = false;
      const mapped = new Array<unknown>(value.length);
      visited.set(value, mapped);
      for (let i = 0; i < value.length; i += 1) {
        const prevItem = value[i];
        const nextItem = visit(prevItem);
        mapped[i] = nextItem;
        if (nextItem !== prevItem) {
          changed = true;
        }
      }
      const resolved = changed ? mapped : value;
      visited.set(value, resolved);
      return resolved;
    }

    if (!isPlainObject(value)) {
      return value;
    }

    if (isMatterLikeRecord(value)) {
      const redacted = redactMatterCddFields(value);
      visited.set(value, redacted);
      return redacted;
    }

    if (isClientPriorMatterSummaryLike(value)) {
      const rest = { ...value };
      delete rest.amlStatus;
      visited.set(value, rest);
      return rest;
    }

    let changed = false;
    const out: Record<string, unknown> = {};
    visited.set(value, out);
    for (const [k, prevChild] of Object.entries(value)) {
      const nextChild = isShellSubtree(k, prevChild)
        ? prevChild
        : visit(prevChild);
      out[k] = nextChild;
      if (nextChild !== prevChild) {
        changed = true;
      }
    }
    const resolved = changed ? out : value;
    visited.set(value, resolved);
    return resolved;
  };

  return visit(payload) as T;
}

/**
 * Separate, unconditional browser-boundary choke point (`R1176`): strips
 * server-only `excludedPersonIds` from every task-like plain object returned
 * by page loaders or server actions, regardless of `cdd:view` or any other
 * permission. Never returns early based on permissions.
 */
export function stripExcludedPersonIdsInBrowserPayload<T>(payload: T): T {
  if (payload === null || typeof payload !== 'object') {
    return payload;
  }

  const visited = new WeakMap<object, unknown>();

  const visit = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (visited.has(value)) {
      return visited.get(value);
    }
    if (
      value instanceof Date ||
      value instanceof RegExp ||
      value instanceof Error ||
      ArrayBuffer.isView(value) ||
      value instanceof Map ||
      value instanceof Set
    ) {
      return value;
    }

    if (Array.isArray(value)) {
      let changed = false;
      const mapped = new Array<unknown>(value.length);
      visited.set(value, mapped);
      for (let i = 0; i < value.length; i += 1) {
        const prevItem = value[i];
        const nextItem = visit(prevItem);
        mapped[i] = nextItem;
        if (nextItem !== prevItem) {
          changed = true;
        }
      }
      const resolved = changed ? mapped : value;
      visited.set(value, resolved);
      return resolved;
    }

    if (!isPlainObject(value)) {
      return value;
    }

    let changed = false;
    const out: Record<string, unknown> = {};
    visited.set(value, out);
    for (const [k, prevChild] of Object.entries(value)) {
      if (k === 'excludedPersonIds') {
        changed = true;
        continue;
      }
      const nextChild = isShellSubtree(k, prevChild)
        ? prevChild
        : visit(prevChild);
      out[k] = nextChild;
      if (nextChild !== prevChild) {
        changed = true;
      }
    }
    const resolved = changed ? out : value;
    visited.set(value, resolved);
    return resolved;
  };

  return visit(payload) as T;
}

const FINANCE_PERFORMANCE_PAYLOAD_KEYS = new Set([
  'pmsSummaryByMatterId',
  'allMatterFins',
  'pmsAgedDebt',
  'pmsInvoices',
  'pmsAllDisbursements',
  'pmsClientAccountByMatterCode',
  'oneSquaredBudgetByMatterId',
  'oneSquaredFinancialsByMatterId',
]);

function isMatterForFinancialRedaction(value: Record<string, unknown>): boolean {
  // R1223: Recognise matters by stable matter fields, NEVER by amlStatus, and NEVER touch quotes.
  if (value.recordType === 'matter') return true;
  if (
    typeof value.matterStatusId === 'string' &&
    ('feeEstimateGbp' in value ||
      'agreedFeeCapGbp' in value ||
      'matterNumber' in value)
  ) {
    return true;
  }
  return false;
}

function redactMatterFeeFields(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...value };
  delete out.feeEstimateGbp;
  delete out.agreedFeeCapGbp;
  delete out.feeEstimatePence;
  delete out.agreedFeeCapPence;
  delete out.retainerMoniesOnAccountGbp;
  delete out.retainerMoniesOnAccountPence;
  delete out.estimateView;
  delete out.estimateHistory;
  if (isPlainObject(value.fieldValues)) {
    const fv = { ...(value.fieldValues as Record<string, unknown>) };
    delete fv.matterCosts;
    delete fv.matterCostsSnapshot;
    delete fv.matterCostsGovernance;
    delete fv.partnerCostSignOff;
    delete fv.partnerCostSignOffCompleted;
    delete fv.initialSignOffEstimateGbp;
    if (isPlainObject(fv.matterOpeningGate)) {
      const gate = { ...(fv.matterOpeningGate as Record<string, unknown>) };
      delete gate.estimatedFeeGbp;
      fv.matterOpeningGate = gate;
    }
    if (isPlainObject(fv.matterOpeningSnapshot)) {
      const snap = { ...(fv.matterOpeningSnapshot as Record<string, unknown>) };
      delete snap.billingAndFinancials;
      fv.matterOpeningSnapshot = snap;
    }
    out.fieldValues = fv;
  }
  return out;
}

const MOA_AMOUNT_PAYLOAD_KEYS = new Set([
  'moneyOnAccountAgreedPence',
  'agreedAmountPence',
  'requestedPence',
  'receivedPence',
  'outstandingPence',
]);

function stripMoaCurrencyFromText(text: string): string {
  return text
    .replace(/\s*\([^)]*£[^)]*\bagreed\b[^)]*\)/gi, '')
    .replace(/£\s?\d[\d,]*(?:\.\d{1,2})?/g, 'an agreed amount');
}

function redactOpeningGateEvaluation(value: Record<string, unknown>): Record<string, unknown> {
  let changed = false;
  const out: Record<string, unknown> = { ...value };
  if (Array.isArray(value.preconditions)) {
    const nextPre = value.preconditions.map((p) => {
      if (!isPlainObject(p) || p.key !== 'funds_on_account') return p;
      const summary = typeof p.statusSummary === 'string' ? stripMoaCurrencyFromText(p.statusSummary) : p.statusSummary;
      if (summary === p.statusSummary) return p;
      changed = true;
      return { ...p, statusSummary: summary };
    });
    if (changed) out.preconditions = nextPre;
  }
  if (Array.isArray(value.blockingReasons)) {
    const prevReasons = value.blockingReasons;
    const nextReasons = prevReasons.map((r) =>
      typeof r === 'string' && /£/.test(r) && /(funds on account|request|received|agreed)/i.test(r)
        ? stripMoaCurrencyFromText(r)
        : r,
    );
    if (nextReasons.some((r, i) => r !== prevReasons[i])) {
      changed = true;
      out.blockingReasons = nextReasons;
    }
  }
  return changed ? out : value;
}

/**
 * Shared browser-boundary financial redaction choke point (`R1223`):
 * - Group 1 (matter fee terms): hidden unless the actor holds `matter:create`, `matter:edit`, or `finance:view_matter`.
 *   Quotes are never altered here (they follow `quote:view`).
 * - Group 2 (PMS financial performance): hidden unless the actor holds `finance:view_matter`.
 */
export function redactMatterFinancialsInBrowserPayload<T>(
  payload: T,
  permissions: {
    readonly canViewFeeTerms: boolean;
    readonly canViewFinanceMatter: boolean;
  },
): T {
  if (
    (permissions.canViewFeeTerms && permissions.canViewFinanceMatter) ||
    payload === null ||
    typeof payload !== 'object'
  ) {
    return payload;
  }

  const visited = new WeakMap<object, unknown>();

  const visit = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    const obj = value as object;
    if (visited.has(obj)) return visited.get(obj);
    if (
      obj instanceof Date ||
      obj instanceof RegExp ||
      obj instanceof Error ||
      ArrayBuffer.isView(obj) ||
      obj instanceof Map ||
      obj instanceof Set
    ) {
      return obj;
    }
    if (Array.isArray(obj)) {
      let changed = false;
      const mapped = new Array<unknown>(obj.length);
      visited.set(obj, mapped);
      for (let i = 0; i < obj.length; i += 1) {
        const prev = obj[i];
        const next = visit(prev);
        mapped[i] = next;
        if (next !== prev) changed = true;
      }
      const resolved = changed ? mapped : obj;
      visited.set(obj, resolved);
      return resolved;
    }
    if (!isPlainObject(obj)) return obj;

    const base0 = !permissions.canViewFeeTerms && isMatterForFinancialRedaction(obj)
      ? redactMatterFeeFields(obj)
      : obj;
    const base =
      !permissions.canViewFeeTerms &&
      (Array.isArray(base0.preconditions) || Array.isArray(base0.blockingReasons))
        ? redactOpeningGateEvaluation(base0)
        : base0;
    let changed = base !== obj;
    const out: Record<string, unknown> = {};
    visited.set(obj, out);
    for (const [k, prevChild] of Object.entries(base)) {
      if (!permissions.canViewFinanceMatter && FINANCE_PERFORMANCE_PAYLOAD_KEYS.has(k)) {
        changed = true;
        continue;
      }
      if (
        !permissions.canViewFeeTerms &&
        (k === 'estimateHistory' || k === 'estimateView' || MOA_AMOUNT_PAYLOAD_KEYS.has(k))
      ) {
        changed = true;
        continue;
      }
      const nextChild = isShellSubtree(k, prevChild) ? prevChild : visit(prevChild);
      out[k] = nextChild;
      if (nextChild !== prevChild) changed = true;
    }
    const resolved = changed ? out : base;
    visited.set(value, resolved);
    return resolved;
  };

  return visit(payload) as T;
}

/**
 * Shared predicate for matter fee/estimate audit entries (`R1223`), kept here to
 * avoid growing `informationBarrierServices.ts` past its line-count ratchet.
 */
export function isMatterFeeAuditEntry(entry: {
  readonly recordType?: string | null;
  readonly field?: string | null;
}): boolean {
  const rt = (entry.recordType ?? '').toLowerCase();
  if (rt === 'money_on_account_request' || rt === 'money_on_account_receipt') {
    return true;
  }
  if (rt !== 'matter') return false;
  const f = (entry.field ?? '').toLowerCase();
  return (
    f.startsWith('estimate_revision') ||
    f === 'estimate_client_response' ||
    f.includes('partner cost sign-off') ||
    f.includes('fee arrangement') ||
    f.includes('mattercosts') ||
    f.includes('feeestimate') ||
    f.includes('agreedfeecap') ||
    f.includes('fee estimate') ||
    f.includes('agreed fee cap') ||
    f.includes('retainer') ||
    f.includes('monies on account') ||
    f.includes('money on account')
  );
}
