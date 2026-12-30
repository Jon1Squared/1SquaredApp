import { describe, expect, it } from 'vitest';
import type { RegisterRecord } from '@platform/core-api';
import { resolveNextRegistersSelection } from '@/domain/registersSelectionState';

function rec(id: string, status = 'open'): RegisterRecord {
  return {
    id,
    tenantId: 'not-a-law-firm',
    registerTypeKey: 'undertaking',
    reference: `UND-${id}`,
    title: `Record ${id}`,
    status,
    matterId: null,
    enquiryId: null,
    personId: null,
    organisationId: null,
    ownerId: 'P-000001',
    assignedApproverId: null,
    decidedById: null,
    decidedAt: null,
    dueAt: null,
    reviewAt: null,
    reminderScheduleDays: null,
    fieldValues: {},
    rowVersion: 1,
    createdById: 'P-000001',
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedById: 'P-000001',
    updatedAt: '2026-12-01T09:00:00.000Z',
  };
}

describe('resolveNextRegistersSelection (R1044)', () => {
  it('keeps record B selected on refresh even when ?record=A is still in the URL', () => {
    const a = rec('A');
    const bRefreshed = rec('B', 'varied');
    const out = resolveNextRegistersSelection({
      prevInitialRecordId: 'A',
      nextInitialRecordId: 'A',
      currentSelectedRecordId: 'B',
      pinnedRecord: bRefreshed,
      nextInitialSelectedRecord: a,
      nextRecords: [a, bRefreshed],
    });
    expect(out.selectedRecordId).toBe('B');
    expect(out.pinnedSelectedRecord?.status).toBe('varied');
  });

  it('keeps a pinned off-page / filtered-out record selected after create, edit, or status change', () => {
    const a = rec('A');
    const bOffPage = rec('B', 'discharged');
    const out = resolveNextRegistersSelection({
      prevInitialRecordId: 'A',
      nextInitialRecordId: 'A',
      currentSelectedRecordId: 'B',
      pinnedRecord: bOffPage,
      nextInitialSelectedRecord: a,
      nextRecords: [a],
    });
    expect(out.selectedRecordId).toBe('B');
    expect(out.pinnedSelectedRecord).toBe(bOffPage);
  });

  it('follows nextInitialRecordId only when the URL prop itself changes', () => {
    const a = rec('A');
    const b = rec('B');
    const c = rec('C');
    const out = resolveNextRegistersSelection({
      prevInitialRecordId: 'A',
      nextInitialRecordId: 'C',
      currentSelectedRecordId: 'B',
      pinnedRecord: b,
      nextInitialSelectedRecord: c,
      nextRecords: [a, b],
    });
    expect(out.selectedRecordId).toBe('C');
    expect(out.pinnedSelectedRecord).toBe(c);
  });

  it('falls back to the first visible record when current selection disappears without being pinned', () => {
    const a = rec('A');
    const out = resolveNextRegistersSelection({
      prevInitialRecordId: undefined,
      nextInitialRecordId: undefined,
      currentSelectedRecordId: 'MISSING',
      pinnedRecord: null,
      nextInitialSelectedRecord: null,
      nextRecords: [a],
    });
    expect(out.selectedRecordId).toBe('A');
    expect(out.pinnedSelectedRecord).toBeNull();
  });
});
