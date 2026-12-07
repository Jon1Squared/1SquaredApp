import { describe, expect, it } from 'vitest';
import { createViewerBarrierContextInternal } from '@platform/core';
import type { Enquiry, Matter, Quote, Task } from '@/domain/types';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import {
  buildRecordVisibility,
  EMPTY_HIDDEN_KEY_DATE_IDS,
} from '@/server/visibility';

describe('R976: buildRecordVisibility fails closed when linked matter, enquiry, or quote is unsupplied', () => {
  const seed = createSeedStore(new Date('2026-11-15T10:00:00.000Z'));
  const actor = seed.people.find((p) => p.id === 'P-000001')!;
  const openMatter: Matter = {
    ...structuredClone(seed.matters[0]!),
    id: 'M-R976-OPEN',
    additionalClientIds: [],
    sourceEnquiryId: null,
    sourceQuoteId: null,
    isStaffMatter: false,
    hasEthicalWall: false,
    restrictedAccessUserIds: [],
  };
  const openEnquiry: Enquiry = {
    ...structuredClone(seed.enquiries[0]!),
    id: 'ENQ-R976-OPEN',
    status: 'New',
    linkedPersonId: null,
    linkedOrganisationId: null,
    convertedMatterId: null,
  };
  const openQuote: Quote = {
    ...structuredClone(seed.quotes[0]!),
    id: 'Q-R976-OPEN',
    linkedPersonId: null,
    linkedOrganisationId: null,
    linkedEnquiryId: null,
    convertedMatterId: null,
  };
  const baseBarrierCtx = createViewerBarrierContextInternal({
    tenantId: 'not-a-law-firm',
    viewerId: actor.id,
    coveredTargetKeys: [
      `matter:${openMatter.id}`,
      'matter:M-X',
      `organisation:${openMatter.clientId}`,
      `person:${openMatter.clientId}`,
    ],
  });

  it('returns false from canViewTask when a linked matter M-X, enquiry ENQ-X, or quote Q-X is absent from opts', () => {
    const taskLinkedToMissingMatter: Task = {
      ...structuredClone(seed.tasks[0]!),
      id: 'T-R976-MISSING-MATTER',
      linkedKeyDateId: null,
      linkedRecords: [{ recordType: 'matter', recordId: 'M-X' }],
    };
    const taskLinkedToPresentMatter: Task = {
      ...structuredClone(seed.tasks[0]!),
      id: 'T-R976-PRESENT-MATTER',
      linkedKeyDateId: null,
      linkedRecords: [{ recordType: 'matter', recordId: openMatter.id }],
    };
    const taskLinkedToMissingEnquiry: Task = {
      ...structuredClone(seed.tasks[0]!),
      id: 'T-R976-MISSING-ENQ',
      linkedKeyDateId: null,
      linkedRecords: [{ recordType: 'enquiry', recordId: 'ENQ-X' }],
    };
    const taskLinkedToPresentEnquiry: Task = {
      ...structuredClone(seed.tasks[0]!),
      id: 'T-R976-PRESENT-ENQ',
      linkedKeyDateId: null,
      linkedRecords: [{ recordType: 'enquiry', recordId: openEnquiry.id }],
    };
    const taskLinkedToMissingQuote: Task = {
      ...structuredClone(seed.tasks[0]!),
      id: 'T-R976-MISSING-QUOTE',
      linkedKeyDateId: null,
      linkedRecords: [{ recordType: 'quote', recordId: 'Q-X' }],
    };
    const taskLinkedToPresentQuote: Task = {
      ...structuredClone(seed.tasks[0]!),
      id: 'T-R976-PRESENT-QUOTE',
      linkedKeyDateId: null,
      linkedRecords: [{ recordType: 'quote', recordId: openQuote.id }],
    };

    const vis = buildRecordVisibility(seed, actor, {
      people: seed.people,
      teams: seed.teams,
      matters: [openMatter],
      enquiries: [openEnquiry],
      quotes: [openQuote],
      hiddenKeyDateIds: EMPTY_HIDDEN_KEY_DATE_IDS,
      barrierContext: baseBarrierCtx,
    });

    expect(vis.canViewTask(taskLinkedToMissingMatter)).toBe(false);
    expect(vis.canViewTask(taskLinkedToPresentMatter)).toBe(true);
    expect(vis.canViewTask(taskLinkedToMissingEnquiry)).toBe(false);
    expect(vis.canViewTask(taskLinkedToPresentEnquiry)).toBe(true);
    expect(vis.canViewTask(taskLinkedToMissingQuote)).toBe(false);
    expect(vis.canViewTask(taskLinkedToPresentQuote)).toBe(true);
  });

  it('returns false from canViewEnquiry and canViewQuote when convertedMatterId or linkedEnquiryId is absent from opts', () => {
    const enqWithMissingMatter: Enquiry = {
      ...openEnquiry,
      id: 'ENQ-R976-MISSING-M',
      convertedMatterId: 'M-X',
    };
    const enqWithPresentMatter: Enquiry = {
      ...openEnquiry,
      id: 'ENQ-R976-PRESENT-M',
      convertedMatterId: openMatter.id,
    };
    const quoteWithMissingMatter: Quote = {
      ...openQuote,
      id: 'Q-R976-MISSING-M',
      convertedMatterId: 'M-X',
    };
    const quoteWithMissingEnquiry: Quote = {
      ...openQuote,
      id: 'Q-R976-MISSING-E',
      linkedEnquiryId: 'ENQ-X',
    };
    const quoteWithPresentLinks: Quote = {
      ...openQuote,
      id: 'Q-R976-PRESENT-LINKS',
      convertedMatterId: openMatter.id,
      linkedEnquiryId: openEnquiry.id,
    };

    const vis = buildRecordVisibility(seed, actor, {
      people: seed.people,
      teams: seed.teams,
      matters: [openMatter],
      enquiries: [openEnquiry],
      quotes: [
        quoteWithMissingMatter,
        quoteWithMissingEnquiry,
        quoteWithPresentLinks,
      ],
      hiddenKeyDateIds: EMPTY_HIDDEN_KEY_DATE_IDS,
      barrierContext: baseBarrierCtx,
    });

    expect(vis.canViewEnquiry(enqWithMissingMatter)).toBe(false);
    expect(vis.canViewEnquiry(enqWithPresentMatter)).toBe(true);
    expect(vis.canViewQuote(quoteWithMissingMatter)).toBe(false);
    expect(vis.canViewQuote(quoteWithMissingEnquiry)).toBe(false);
    expect(vis.canViewQuote(quoteWithPresentLinks)).toBe(true);
  });
});
