import {
  ASSIGNEE_ONLY_REVIEW_TASK_TRIGGERS,
  type DocumentLinkRecord,
  type GeneratedDocumentRecord,
  type RbacConfiguration,
  type ViewerBarrierContext,
} from '@platform/core';

const ASSIGNEE_ONLY_REVIEW_TRIGGER_SET = new Set<string>(
  ASSIGNEE_ONLY_REVIEW_TASK_TRIGGERS,
);
import {
  canPersonAccessBarrierTarget,
  canPersonAccessMatter,
} from './rbacRuntime';
import type { Enquiry, Matter, Person, Quote, Task, Team } from '@/domain/types';

export interface RecordVisibility {
  canViewMatter: (matter: Matter) => boolean;
  canViewEnquiry: (enquiry: Enquiry) => boolean;
  canViewQuote: (quote: Quote) => boolean;
  canViewDocument: (documentId: string) => boolean;
  canViewTask: (task: Task) => boolean;
  hiddenMatterIds: ReadonlySet<string>;
  hiddenMatterSourceEnquiryIds: ReadonlySet<string>;
  hiddenMatterSourceQuoteIds: ReadonlySet<string>;
  hiddenEnquiryIds: ReadonlySet<string>;
  hiddenQuoteIds: ReadonlySet<string>;
}

export const EMPTY_HIDDEN_KEY_DATE_IDS: ReadonlySet<string> = new Set<string>();

export type VisibilityDocumentRecord = Pick<
  GeneratedDocumentRecord,
  | 'id'
  | 'primaryMatterId'
  | 'primaryEnquiryId'
  | 'primaryClientId'
  | 'recipientPartyId'
  | 'isDeleted'
>;

export type VisibilityDocumentLinkRecord = Pick<
  DocumentLinkRecord,
  'documentId' | 'entityType' | 'entityId'
>;

/**
 * Builds record-visibility predicates for matters, enquiries, quotes, documents and tasks.
 *
 * Input contract: callers must supply every matter, enquiry and quote referenced by the
 * records being checked (converted matters, linked enquiries and task links), loaded via
 * unfiltered by-ID queries rather than a filtered or paginated list.
 *
 * Any linked record absent from `opts.matters`, `opts.enquiries` or `opts.quotes` is
 * treated as hidden (fail closed, R976).
 */
export function buildRecordVisibility(
  store: { teams?: readonly Team[] } | null | undefined,
  user: Person | null | undefined,
  opts: {
    tokenRoles?: readonly string[];
    hiddenKeyDateIds: ReadonlySet<string>;
    barrierContext: ViewerBarrierContext;
    teams?: readonly Team[];
    people?: readonly Person[];
    matters?: readonly Matter[];
    enquiries?: readonly Enquiry[];
    quotes?: readonly Quote[];
    documents?: readonly VisibilityDocumentRecord[];
    documentLinks?: readonly VisibilityDocumentLinkRecord[];
    rbacConfig?: RbacConfiguration;
  },
): RecordVisibility {
  const userId = user?.id ?? '';
  const allTeams = opts.teams ?? store?.teams ?? [];
  const allPeople = opts.people ?? [];
  const allMatters = opts.matters ?? [];
  const allEnquiries = opts.enquiries ?? [];
  const allQuotes = opts.quotes ?? [];
  const matterById = new Map<string, Matter>(allMatters.map((m) => [m.id, m]));
  const enquiryById = new Map<string, Enquiry>(allEnquiries.map((e) => [e.id, e]));
  const quoteById = new Map<string, Quote>(allQuotes.map((q) => [q.id, q]));
  const docById = new Map<string, VisibilityDocumentRecord>(
    (opts.documents ?? []).map((d) => [d.id, d]),
  );
  const docLinksByDocId = new Map<string, VisibilityDocumentLinkRecord[]>();
  for (const link of opts.documentLinks ?? []) {
    const bucket = docLinksByDocId.get(link.documentId);
    if (bucket) {
      bucket.push(link);
    } else {
      docLinksByDocId.set(link.documentId, [link]);
    }
  }
  const canViewMatter = (m: Matter): boolean =>
    Boolean(userId) &&
    canPersonAccessMatter(
      m,
      userId,
      user ?? null,
      {
        allPeople,
        teams: [...allTeams],
        tokenRoles: opts.tokenRoles,
        tokenRolesActorId: userId,
        ...(opts.rbacConfig ? { config: { rbac: opts.rbacConfig } } : {}),
      },
      opts.barrierContext,
    );

  const hiddenMatterIds = new Set<string>();
  const hiddenMatterSourceEnquiryIds = new Set<string>();
  const hiddenMatterSourceQuoteIds = new Set<string>();

  for (const m of allMatters) {
    if (!canViewMatter(m)) {
      hiddenMatterIds.add(m.id);
      if (m.sourceEnquiryId) hiddenMatterSourceEnquiryIds.add(m.sourceEnquiryId);
      if (m.sourceQuoteId) hiddenMatterSourceQuoteIds.add(m.sourceQuoteId);
    }
  }

  const canViewEnquiry = (e: Enquiry): boolean => {
    if (!userId) return false;
    if (
      e.status === 'Draft' &&
      e.createdById !== userId &&
      e.takenById !== userId
    ) {
      return false;
    }
    if (
      !canPersonAccessBarrierTarget(
        'person',
        e.linkedPersonId,
        userId,
        opts.barrierContext,
      ) ||
      !canPersonAccessBarrierTarget(
        'organisation',
        e.linkedOrganisationId,
        userId,
        opts.barrierContext,
      )
    ) {
      return false;
    }
    if (
      e.convertedMatterId &&
      (!matterById.has(e.convertedMatterId) ||
        hiddenMatterIds.has(e.convertedMatterId))
    ) {
      return false;
    }
    if (hiddenMatterSourceEnquiryIds.has(e.id)) {
      return false;
    }
    return true;
  };

  const hiddenEnquiryIds = new Set<string>();
  for (const e of allEnquiries) {
    if (!canViewEnquiry(e)) {
      hiddenEnquiryIds.add(e.id);
    }
  }

  const canViewQuote = (q: Quote): boolean => {
    if (!userId) return false;
    if (
      !canPersonAccessBarrierTarget(
        'person',
        q.linkedPersonId,
        userId,
        opts.barrierContext,
      ) ||
      !canPersonAccessBarrierTarget(
        'organisation',
        q.linkedOrganisationId,
        userId,
        opts.barrierContext,
      )
    ) {
      return false;
    }
    if (
      q.convertedMatterId &&
      (!matterById.has(q.convertedMatterId) ||
        hiddenMatterIds.has(q.convertedMatterId))
    ) {
      return false;
    }
    if (
      q.linkedEnquiryId &&
      (!enquiryById.has(q.linkedEnquiryId) ||
        hiddenEnquiryIds.has(q.linkedEnquiryId))
    ) {
      return false;
    }
    if (hiddenMatterSourceQuoteIds.has(q.id)) {
      return false;
    }
    return true;
  };

  const hiddenQuoteIds = new Set<string>();
  for (const q of allQuotes) {
    if (!canViewQuote(q)) {
      hiddenQuoteIds.add(q.id);
    }
  }

  const { hiddenKeyDateIds } = opts;

  const canViewDocument = (documentId: string): boolean => {
    const cleanDocId = typeof documentId === 'string' ? documentId.trim() : '';
    if (!userId || !cleanDocId) return false;
    if (
      !canPersonAccessBarrierTarget(
        'document',
        cleanDocId,
        userId,
        opts.barrierContext,
      )
    ) {
      return false;
    }
    const doc = docById.get(cleanDocId);
    if (!doc || doc.isDeleted) {
      return false;
    }
    if (
      doc.primaryMatterId &&
      (!matterById.has(doc.primaryMatterId) ||
        hiddenMatterIds.has(doc.primaryMatterId))
    ) {
      return false;
    }
    if (
      doc.primaryEnquiryId &&
      (!enquiryById.has(doc.primaryEnquiryId) ||
        hiddenEnquiryIds.has(doc.primaryEnquiryId))
    ) {
      return false;
    }
    const canViewUntypedClientId = (clientId: string | null | undefined): boolean => {
      const cleanClientId = typeof clientId === 'string' ? clientId.trim() : '';
      if (!cleanClientId) return true;
      return (
        canPersonAccessBarrierTarget(
          'person',
          cleanClientId,
          userId,
          opts.barrierContext,
        ) &&
        canPersonAccessBarrierTarget(
          'organisation',
          cleanClientId,
          userId,
          opts.barrierContext,
        )
      );
    };
    if (
      !canViewUntypedClientId(doc.primaryClientId) ||
      !canViewUntypedClientId(doc.recipientPartyId)
    ) {
      return false;
    }
    for (const link of docLinksByDocId.get(cleanDocId) ?? []) {
      if (link.entityType === 'matter') {
        if (!matterById.has(link.entityId) || hiddenMatterIds.has(link.entityId)) {
          return false;
        }
      } else if (link.entityType === 'enquiry') {
        if (
          !enquiryById.has(link.entityId) ||
          hiddenEnquiryIds.has(link.entityId)
        ) {
          return false;
        }
      } else if (
        (link.entityType === 'person' || link.entityType === 'organisation') &&
        !canPersonAccessBarrierTarget(
          link.entityType,
          link.entityId,
          userId,
          opts.barrierContext,
        )
      ) {
        return false;
      }
    }
    return true;
  };

  const canViewTask = (t: Task): boolean => {
    if (!userId) return false;
    if (t.autoTrigger && ASSIGNEE_ONLY_REVIEW_TRIGGER_SET.has(t.autoTrigger)) {
      const assigned =
        t.assignedPersonId === userId ||
        Boolean(t.assignedPersonIds?.includes(userId));
      if (!assigned) return false;
    }
    if (t.linkedKeyDateId && hiddenKeyDateIds.has(t.linkedKeyDateId)) {
      return false;
    }
    const linksToHidden = t.linkedRecords.some(
      (lr) =>
        (lr.recordType === 'matter' &&
          (!matterById.has(lr.recordId) ||
            hiddenMatterIds.has(lr.recordId))) ||
        (lr.recordType === 'enquiry' &&
          (!enquiryById.has(lr.recordId) ||
            hiddenEnquiryIds.has(lr.recordId))) ||
        (lr.recordType === 'quote' &&
          (!quoteById.has(lr.recordId) || hiddenQuoteIds.has(lr.recordId))) ||
        (lr.recordType === 'person' &&
          !canPersonAccessBarrierTarget(
            'person',
            lr.recordId,
            userId,
            opts.barrierContext,
          )) ||
        (lr.recordType === 'organisation' &&
          !canPersonAccessBarrierTarget(
            'organisation',
            lr.recordId,
            userId,
            opts.barrierContext,
          )) ||
        ((lr as { recordType: string }).recordType === 'document' &&
          !canViewDocument(lr.recordId)) ||
        ((lr as { recordType: string }).recordType === 'key_date' &&
          hiddenKeyDateIds.has(lr.recordId)),
    );
    return !linksToHidden;
  };

  return {
    canViewMatter,
    canViewEnquiry,
    canViewQuote,
    canViewDocument,
    canViewTask,
    hiddenMatterIds,
    hiddenMatterSourceEnquiryIds,
    hiddenMatterSourceQuoteIds,
    hiddenEnquiryIds,
    hiddenQuoteIds,
  };
}

/**
 * Excludes other users' personal `Draft` enquiries prior to conflict matching (`R974`),
 * while retaining barriered enquiries so conflict checks still detect them as redacted hits (`D8`).
 */
export function excludeOtherUsersDraftEnquiries<
  T extends {
    readonly status: string;
    readonly createdById?: string | null;
    readonly takenById?: string | null;
  },
>(enquiries: readonly T[], actorId: string): T[] {
  return enquiries.filter(
    (e) =>
      e.status !== 'Draft' ||
      e.createdById === actorId ||
      e.takenById === actorId,
  );
}
