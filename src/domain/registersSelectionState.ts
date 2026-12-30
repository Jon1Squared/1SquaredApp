import type { RegisterRecord } from '@platform/core-api';

export interface ResolveNextRegistersSelectionInput {
  readonly prevInitialRecordId: string | null | undefined;
  readonly nextInitialRecordId: string | null | undefined;
  readonly currentSelectedRecordId: string | null;
  readonly pinnedRecord: RegisterRecord | null;
  readonly nextInitialSelectedRecord: RegisterRecord | null;
  readonly nextRecords: readonly RegisterRecord[];
}

export interface ResolveNextRegistersSelectionOutput {
  readonly selectedRecordId: string | null;
  readonly pinnedSelectedRecord: RegisterRecord | null;
}

/**
 * Pure selection-preservation rule for the Registers workspace (`R1044`).
 *
 * - Follows `nextInitialRecordId` ONLY when that URL prop itself changed and
 *   matches a visible record (on the page or fetched as `nextInitialSelectedRecord`).
 * - On any other refresh (for example `router.refresh()` after clicking a different
 *   record, creating a record, editing details, or changing status while `?record=A`
 *   is still in the URL), keeps the user's current selection — preserving a pinned
 *   record even if it no longer matches the active filter or sits on another page.
 */
export function resolveNextRegistersSelection(
  input: ResolveNextRegistersSelectionInput,
): ResolveNextRegistersSelectionOutput {
  const {
    prevInitialRecordId,
    nextInitialRecordId,
    currentSelectedRecordId,
    pinnedRecord,
    nextInitialSelectedRecord,
    nextRecords,
  } = input;

  const findInPage = (id: string | null | undefined): RegisterRecord | undefined =>
    id ? nextRecords.find((r) => r.id === id) : undefined;

  if (prevInitialRecordId !== nextInitialRecordId) {
    if (nextInitialRecordId) {
      const fromPage = findInPage(nextInitialRecordId);
      if (fromPage) {
        return {
          selectedRecordId: fromPage.id,
          pinnedSelectedRecord: null,
        };
      }
      if (nextInitialSelectedRecord?.id === nextInitialRecordId) {
        return {
          selectedRecordId: nextInitialSelectedRecord.id,
          pinnedSelectedRecord: nextInitialSelectedRecord,
        };
      }
    }
    return {
      selectedRecordId: nextInitialSelectedRecord?.id ?? nextRecords[0]?.id ?? null,
      pinnedSelectedRecord: nextInitialSelectedRecord ?? null,
    };
  }

  // URL `?record=` prop did not change: preserve the active selection across refreshes.
  if (currentSelectedRecordId) {
    const refreshedOnPage = findInPage(currentSelectedRecordId);
    if (refreshedOnPage) {
      return {
        selectedRecordId: refreshedOnPage.id,
        pinnedSelectedRecord:
          pinnedRecord?.id === refreshedOnPage.id ? refreshedOnPage : null,
      };
    }
    if (pinnedRecord?.id === currentSelectedRecordId) {
      return {
        selectedRecordId: pinnedRecord.id,
        pinnedSelectedRecord: pinnedRecord,
      };
    }
    if (nextInitialSelectedRecord?.id === currentSelectedRecordId) {
      return {
        selectedRecordId: nextInitialSelectedRecord.id,
        pinnedSelectedRecord: nextInitialSelectedRecord,
      };
    }
  }

  return {
    selectedRecordId: nextInitialSelectedRecord?.id ?? nextRecords[0]?.id ?? null,
    pinnedSelectedRecord: nextInitialSelectedRecord ?? null,
  };
}
