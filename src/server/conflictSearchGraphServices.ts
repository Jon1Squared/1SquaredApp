import {
  getIntakeQuoteRepository,
  getMatterRepository,
  getPartyRepository,
} from '@/platform/tenantRuntime';
import { personDisplayName } from '@/domain/names';
import type { RbacConfiguration, TenantContext } from '@platform/core';
import type {
  Enquiry,
  Matter,
  Organisation,
  Person,
  PersonOrganisationLink,
  Team,
} from '@/domain/types';
import { hydrateViewerBarrierContextForRecords } from './informationBarrierServices';
import {
  canPersonAccessBarrierTarget,
  canPersonAccessMatter,
  getActiveActorSession,
  hasPersonPermission,
} from './rbacRuntime';

export interface ScopedConflictSignalsInput {
  readonly terms?: readonly string[];
  readonly emails?: readonly string[];
  readonly phones?: readonly string[];
  readonly postcodes?: readonly string[];
  readonly companyNumbers?: readonly string[];
  readonly linkedPersonIds?: readonly string[];
  readonly linkedOrganisationIds?: readonly string[];
  readonly excludeEnquiryId?: string | null;
}

export interface ConflictSearchGraphResult {
  people: Person[];
  organisations: Organisation[];
  links: PersonOrganisationLink[];
  matters: Matter[];
  enquiries: Enquiry[];
  canViewMatter: (m: Matter) => boolean;
  canViewEnquiry: (e: Enquiry) => boolean;
  canViewPerson: (p: Person) => boolean;
  canViewOrganisation: (o: Organisation) => boolean;
}

function dedupeItemsById<T extends { id: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function harvestPersonSignals(
  p: Person,
  termSet: Set<string>,
  emailSet: Set<string>,
  phoneSet: Set<string>,
  postcodeSet: Set<string>,
): void {
  for (const nm of [
    personDisplayName(p),
    `${p.firstName} ${p.surname}`,
    p.preferredName ? `${p.preferredName} ${p.surname}` : '',
    ...(p.otherNames ?? []).map((n) => n.name),
  ]) {
    const t = nm?.trim();
    if (t) termSet.add(t);
  }
  for (const em of p.emails ?? []) {
    const addr = em?.address?.trim().toLowerCase();
    if (addr) emailSet.add(addr);
  }
  for (const ph of p.phones ?? []) {
    const num = ph?.number?.trim();
    if (num) phoneSet.add(num);
  }
  for (const a of p.addresses ?? []) {
    const pc = a?.postcode?.trim();
    if (pc) postcodeSet.add(pc);
  }
}

function harvestOrgSignals(
  o: Organisation,
  termSet: Set<string>,
  emailSet: Set<string>,
  phoneSet: Set<string>,
  postcodeSet: Set<string>,
  companySet: Set<string>,
): void {
  for (const nm of [o.legalName, ...(o.otherNames ?? []).map((n) => n.name)]) {
    const t = nm?.trim();
    if (t) termSet.add(t);
  }
  if (o.generalEmail?.trim()) emailSet.add(o.generalEmail.trim().toLowerCase());
  if (o.mainPhone?.trim()) phoneSet.add(o.mainPhone.trim());
  for (const a of [
    o.registeredAddress,
    o.correspondenceAddress,
    o.billingAddress,
  ]) {
    const pc = a?.postcode?.trim();
    if (pc) postcodeSet.add(pc);
  }
  if (o.companyNumber?.trim()) companySet.add(o.companyNumber.trim());
}

/**
 * SQL-scoped two-pass conflict graph loader used for `R890` parity checks and
 * bounded conflict traversal outside the `B22` full-graph path.
 */
export async function loadScopedConflictSearchGraph(
  ctx: TenantContext,
  signals: ScopedConflictSignalsInput,
  viewerId: string,
  staffPeople: readonly Person[],
  teams: readonly Team[],
  rbacConfig?: RbacConfiguration,
): Promise<ConflictSearchGraphResult> {
  const partyRepo = getPartyRepository();
  const matterRepo = getMatterRepository();
  const intakeRepo = getIntakeQuoteRepository();

  const seedTermSet = new Set((signals.terms ?? []).map((t) => t.trim()).filter(Boolean));
  const seedEmailSet = new Set(
    (signals.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
  );
  const seedPhoneSet = new Set((signals.phones ?? []).map((p) => p.trim()).filter(Boolean));
  const seedPostcodeSet = new Set(
    (signals.postcodes ?? []).map((pc) => pc.trim()).filter(Boolean),
  );
  const seedCompanySet = new Set(
    (signals.companyNumbers ?? []).map((c) => c.trim()).filter(Boolean),
  );

  // Hydrate explicitly linked entities first so their otherNames, emails & company numbers seed candidate lookup.
  const [seedPeopleLoaded, seedOrgsLoaded] = await Promise.all([
    (signals.linkedPersonIds ?? []).length > 0
      ? partyRepo.listPeopleByIds<Person>(ctx, signals.linkedPersonIds ?? [], {
          includeRestricted: true, // Reason: detect direct restricted conflict matches; signals filtered by seedBarrierCtx (`R918`).
        })
      : Promise.resolve<Person[]>([]),
    (signals.linkedOrganisationIds ?? []).length > 0
      ? partyRepo.listOrganisationsByIds<Organisation>(
          ctx,
          signals.linkedOrganisationIds ?? [],
          { includeRestricted: true }, // Reason: detect direct restricted conflict matches; signals filtered by seedBarrierCtx (`R918`).
        )
      : Promise.resolve<Organisation[]>([]),
  ]);
  const seedBarrierCtx = await hydrateViewerBarrierContextForRecords(
    ctx,
    viewerId,
    {
      people: seedPeopleLoaded,
      organisations: seedOrgsLoaded,
    },
  );
  for (const p of seedPeopleLoaded) {
    if (canPersonAccessBarrierTarget('person', p.id, viewerId, seedBarrierCtx)) {
      harvestPersonSignals(p, seedTermSet, seedEmailSet, seedPhoneSet, seedPostcodeSet);
    }
  }
  for (const o of seedOrgsLoaded) {
    if (canPersonAccessBarrierTarget('organisation', o.id, viewerId, seedBarrierCtx)) {
      harvestOrgSignals(
        o,
        seedTermSet,
        seedEmailSet,
        seedPhoneSet,
        seedPostcodeSet,
        seedCompanySet,
      );
    }
  }

  const cand = await partyRepo.findSqlConflictCandidates<
    Person,
    Organisation,
    PersonOrganisationLink
  >(ctx, {
    terms: Array.from(seedTermSet),
    emails: Array.from(seedEmailSet),
    phones: Array.from(seedPhoneSet),
    postcodes: Array.from(seedPostcodeSet),
    companyNumbers: Array.from(seedCompanySet),
    linkedPersonIds: signals.linkedPersonIds,
    linkedOrganisationIds: signals.linkedOrganisationIds,
  });

  const mergedOrganisationsMap = new Map<string, Organisation>();
  for (const o of [...seedOrgsLoaded, ...cand.organisations]) {
    if (o?.id && !mergedOrganisationsMap.has(o.id)) {
      mergedOrganisationsMap.set(o.id, o);
    }
  }
  const mergedPeopleMap = new Map<string, Person>();
  for (const p of [...seedPeopleLoaded, ...cand.people]) {
    if (p?.id && !mergedPeopleMap.has(p.id)) {
      mergedPeopleMap.set(p.id, p);
    }
  }

  const pass1BarrierCtx = await hydrateViewerBarrierContextForRecords(
    ctx,
    viewerId,
    {
      people: Array.from(mergedPeopleMap.values()),
      organisations: Array.from(mergedOrganisationsMap.values()),
      personIds: signals.linkedPersonIds,
      organisationIds: signals.linkedOrganisationIds,
    },
  );
  const canSeePass1Person = (id: string) =>
    canPersonAccessBarrierTarget('person', id, viewerId, pass1BarrierCtx);
  const canSeePass1Org = (id: string) =>
    canPersonAccessBarrierTarget('organisation', id, viewerId, pass1BarrierCtx);

  const visibleDirectPersonIds = new Set<string>(
    [...(signals.linkedPersonIds ?? []), ...cand.directPersonIds].filter(
      (id) => Boolean(id) && canSeePass1Person(id),
    ),
  );
  const visibleDirectOrgIds = new Set<string>(
    [...(signals.linkedOrganisationIds ?? []), ...cand.directOrganisationIds].filter(
      (id) => Boolean(id) && canSeePass1Org(id),
    ),
  );
  for (const p of seedPeopleLoaded) {
    if (canSeePass1Person(p.id)) visibleDirectPersonIds.add(p.id);
  }
  for (const o of seedOrgsLoaded) {
    if (canSeePass1Org(o.id)) visibleDirectOrgIds.add(o.id);
  }

  // Propagate reachability strictly from visible seed/direct records so barriered parties
  // never expand into linked unbarriered organisations or people (`R918`).
  const reachableVisiblePersonIds = new Set<string>(visibleDirectPersonIds);
  const reachableVisibleOrgIds = new Set<string>(visibleDirectOrgIds);
  const childrenByParentOrgId = new Map<string, Organisation[]>();
  for (const org of mergedOrganisationsMap.values()) {
    if (!org.parentOrganisationId) continue;
    const list = childrenByParentOrgId.get(org.parentOrganisationId) ?? [];
    list.push(org);
    childrenByParentOrgId.set(org.parentOrganisationId, list);
  }
  let expandedReachable = true;
  while (expandedReachable) {
    expandedReachable = false;
    for (const o of mergedOrganisationsMap.values()) {
      if (!canSeePass1Org(o.id) || reachableVisibleOrgIds.has(o.id)) continue;
      const parentVisible =
        Boolean(o.parentOrganisationId && reachableVisibleOrgIds.has(o.parentOrganisationId));
      const childVisible = (childrenByParentOrgId.get(o.id) ?? []).some((child) =>
        reachableVisibleOrgIds.has(child.id),
      );
      if (parentVisible || childVisible) {
        reachableVisibleOrgIds.add(o.id);
        expandedReachable = true;
      }
    }
    for (const ln of cand.links) {
      if (
        ln.personId &&
        ln.organisationId &&
        reachableVisiblePersonIds.has(ln.personId) &&
        canSeePass1Org(ln.organisationId) &&
        !reachableVisibleOrgIds.has(ln.organisationId)
      ) {
        reachableVisibleOrgIds.add(ln.organisationId);
        expandedReachable = true;
      }
      if (
        ln.personId &&
        ln.organisationId &&
        reachableVisibleOrgIds.has(ln.organisationId) &&
        canSeePass1Person(ln.personId) &&
        !reachableVisiblePersonIds.has(ln.personId)
      ) {
        reachableVisiblePersonIds.add(ln.personId);
        expandedReachable = true;
      }
    }
  }

  const seedOrgIds = Array.from(reachableVisibleOrgIds);
  const corpGroupOrgs =
    seedOrgIds.length > 0
      ? await partyRepo.expandCorporateGroupOrganisationIds<Organisation>(
          ctx,
          seedOrgIds,
          { includeRestricted: true }, // Reason: detect restricted corporate-group conflict hits from visible seed orgs (`R918`).
        )
      : [];
  for (const o of corpGroupOrgs) {
    if (o?.id && !mergedOrganisationsMap.has(o.id)) {
      mergedOrganisationsMap.set(o.id, o);
    }
  }

  const afterCorpGroupBarrierCtx =
    corpGroupOrgs.length > 0
      ? await hydrateViewerBarrierContextForRecords(ctx, viewerId, {
          people: Array.from(mergedPeopleMap.values()),
          organisations: Array.from(mergedOrganisationsMap.values()),
        })
      : pass1BarrierCtx;
  for (const o of corpGroupOrgs) {
    if (
      o?.id &&
      canPersonAccessBarrierTarget('organisation', o.id, viewerId, afterCorpGroupBarrierCtx)
    ) {
      reachableVisibleOrgIds.add(o.id);
    }
  }

  const preLinkPersonIds = Array.from(reachableVisiblePersonIds);
  const preLinkOrgIds = Array.from(reachableVisibleOrgIds);
  const graphLinks =
    preLinkPersonIds.length > 0 || preLinkOrgIds.length > 0
      ? await partyRepo.listLinksForEntities<PersonOrganisationLink>(ctx, {
          personIds: preLinkPersonIds,
          organisationIds: preLinkOrgIds,
          includeRestricted: true, // Reason: detect restricted links from visible reachable entities before redaction (`R918`).
        })
      : [];

  // Hydrate counterparts for links touching visible reachable parties (plus direct barriered hits).
  const expandedPersonIdSet = new Set<string>([
    ...preLinkPersonIds,
    ...(signals.linkedPersonIds ?? []),
    ...cand.directPersonIds,
  ]);
  const expandedOrgIdSet = new Set<string>([
    ...preLinkOrgIds,
    ...(signals.linkedOrganisationIds ?? []),
    ...cand.directOrganisationIds,
  ]);
  for (const l of [...cand.links, ...graphLinks]) {
    if (!reachableVisiblePersonIds.has(l.personId) && !reachableVisibleOrgIds.has(l.organisationId)) {
      continue;
    }
    if (l.personId) expandedPersonIdSet.add(l.personId);
    if (l.organisationId) expandedOrgIdSet.add(l.organisationId);
  }
  const missingCounterpartPersonIds = Array.from(expandedPersonIdSet).filter(
    (id) => !mergedPeopleMap.has(id),
  );
  const missingCounterpartOrgIds = Array.from(expandedOrgIdSet).filter(
    (id) => !mergedOrganisationsMap.has(id),
  );
  if (
    missingCounterpartPersonIds.length > 0 ||
    missingCounterpartOrgIds.length > 0
  ) {
    const [cpPeople, cpOrgs, cpGroupOrgs] = await Promise.all([
      missingCounterpartPersonIds.length > 0
        ? partyRepo.listPeopleByIds<Person>(ctx, missingCounterpartPersonIds, {
            includeRestricted: true, // Reason: detect restricted link counterparts before redaction (`R918`).
          })
        : Promise.resolve<Person[]>([]),
      missingCounterpartOrgIds.length > 0
        ? partyRepo.listOrganisationsByIds<Organisation>(
            ctx,
            missingCounterpartOrgIds,
            { includeRestricted: true }, // Reason: detect restricted link counterparts before redaction (`R918`).
          )
        : Promise.resolve<Organisation[]>([]),
      preLinkOrgIds.length > 0 && missingCounterpartOrgIds.length > 0
        ? partyRepo.expandCorporateGroupOrganisationIds<Organisation>(
            ctx,
            missingCounterpartOrgIds.filter((id) =>
              graphLinks.some(
                (l) => l.organisationId === id && reachableVisiblePersonIds.has(l.personId),
              ),
            ),
            { includeRestricted: true }, // Reason: detect restricted corporate-group counterparts before redaction (`R918`).
          )
        : Promise.resolve<Organisation[]>([]),
    ]);
    for (const p of cpPeople) mergedPeopleMap.set(p.id, p);
    for (const o of [...cpOrgs, ...cpGroupOrgs]) {
      mergedOrganisationsMap.set(o.id, o);
      expandedOrgIdSet.add(o.id);
    }
  }

  const pass2BarrierCtx = await hydrateViewerBarrierContextForRecords(
    ctx,
    viewerId,
    {
      people: Array.from(mergedPeopleMap.values()),
      organisations: Array.from(mergedOrganisationsMap.values()),
    },
  );
  const canSeePass2Person = (id: string) =>
    canPersonAccessBarrierTarget('person', id, viewerId, pass2BarrierCtx);
  const canSeePass2Org = (id: string) =>
    canPersonAccessBarrierTarget('organisation', id, viewerId, pass2BarrierCtx);
  for (const l of graphLinks) {
    if (
      l.personId &&
      reachableVisibleOrgIds.has(l.organisationId) &&
      canSeePass2Person(l.personId)
    ) {
      reachableVisiblePersonIds.add(l.personId);
    }
    if (
      l.organisationId &&
      reachableVisiblePersonIds.has(l.personId) &&
      canSeePass2Org(l.organisationId)
    ) {
      reachableVisibleOrgIds.add(l.organisationId);
    }
  }
  for (const o of mergedOrganisationsMap.values()) {
    if (canSeePass2Org(o.id) && expandedOrgIdSet.has(o.id)) {
      if (
        (o.parentOrganisationId && reachableVisibleOrgIds.has(o.parentOrganisationId)) ||
        Array.from(reachableVisibleOrgIds).some(
          (visChildId) => mergedOrganisationsMap.get(visChildId)?.parentOrganisationId === o.id,
        )
      ) {
        reachableVisibleOrgIds.add(o.id);
      }
    }
  }

  // Second-pass signal harvest STRICTLY from visible reachable parties (`R918`).
  const expandedTermSet = new Set<string>(seedTermSet);
  const expandedEmailSet = new Set<string>(seedEmailSet);
  const expandedPhoneSet = new Set<string>(seedPhoneSet);
  const expandedPostcodeSet = new Set<string>(seedPostcodeSet);
  const expandedCompanySet = new Set<string>(seedCompanySet);
  for (const p of mergedPeopleMap.values()) {
    if (canSeePass2Person(p.id) && reachableVisiblePersonIds.has(p.id)) {
      harvestPersonSignals(
        p,
        expandedTermSet,
        expandedEmailSet,
        expandedPhoneSet,
        expandedPostcodeSet,
      );
    }
  }
  for (const o of mergedOrganisationsMap.values()) {
    if (canSeePass2Org(o.id) && reachableVisibleOrgIds.has(o.id)) {
      harvestOrgSignals(
        o,
        expandedTermSet,
        expandedEmailSet,
        expandedPhoneSet,
        expandedPostcodeSet,
        expandedCompanySet,
      );
    }
  }

  const allOrgIds = Array.from(expandedOrgIdSet);
  const allCandPersonIds = Array.from(expandedPersonIdSet);
  const expandedTerms = Array.from(expandedTermSet);
  const expandedEmails = Array.from(expandedEmailSet);
  const expandedPhones = Array.from(expandedPhoneSet);

  const [matchedMatterIds, matchedEnquiries] = await Promise.all([
    matterRepo.listMatterIdsMatchingCandidateGraph(ctx, {
      candidateEntityIds: [...allCandPersonIds, ...allOrgIds],
      candidateTerms: expandedTerms,
    }),
    intakeRepo.findSqlConflictEnquiryCandidates<Enquiry>(ctx, {
      terms: expandedTerms,
      emails: expandedEmails,
      phones: expandedPhones,
      linkedPersonIds: allCandPersonIds,
      linkedOrganisationIds: allOrgIds,
      excludeEnquiryId: signals.excludeEnquiryId,
      includeAll: true,
      viewerId,
    }),
  ]);

  // Expand links with any person/org IDs connected across matched matters/enquiries.
  const extraLinkPersonIds = new Set<string>(allCandPersonIds);
  const extraLinkOrgIds = new Set<string>(allOrgIds);
  for (const l of graphLinks) {
    if (l.personId) extraLinkPersonIds.add(l.personId);
    if (l.organisationId) extraLinkOrgIds.add(l.organisationId);
  }
  for (const e of matchedEnquiries) {
    if (e.linkedPersonId) extraLinkPersonIds.add(e.linkedPersonId);
    if (e.linkedOrganisationId) extraLinkOrgIds.add(e.linkedOrganisationId);
    if (e.referrerPersonId) extraLinkPersonIds.add(e.referrerPersonId);
  }

  const matters =
    matchedMatterIds.length > 0
      ? await matterRepo.listMattersByIds<Matter>(ctx, matchedMatterIds, {
          includeRestricted: true, // Reason: supply matched matters to redacted conflict search (`canViewMatter` gates output).
        })
      : [];
  for (const m of matters) {
    if (m.clientId) {
      extraLinkOrgIds.add(m.clientId);
      extraLinkPersonIds.add(m.clientId);
    }
    for (const ac of m.additionalClientIds ?? []) {
      if (ac) {
        extraLinkOrgIds.add(ac);
        extraLinkPersonIds.add(ac);
      }
    }
    if (m.instructingContactId) {
      extraLinkPersonIds.add(m.instructingContactId);
      extraLinkOrgIds.add(m.instructingContactId);
    }
    if (m.billingContactId) {
      extraLinkPersonIds.add(m.billingContactId);
      extraLinkOrgIds.add(m.billingContactId);
    }
    if (m.referrerContactId) {
      extraLinkPersonIds.add(m.referrerContactId);
      extraLinkOrgIds.add(m.referrerContactId);
    }
    if (m.responsiblePartnerId) extraLinkPersonIds.add(m.responsiblePartnerId);
    for (const pt of m.parties ?? []) {
      if (pt.linkedRecordId) {
        if (pt.entityType === 'person') extraLinkPersonIds.add(pt.linkedRecordId);
        else extraLinkOrgIds.add(pt.linkedRecordId);
      }
    }
  }

  const missingPersonIds = Array.from(extraLinkPersonIds).filter(
    (id) => !mergedPeopleMap.has(id),
  );
  const missingOrgIds = Array.from(extraLinkOrgIds).filter(
    (id) => !mergedOrganisationsMap.has(id),
  );
  const [missingPeople, missingOrgs] = await Promise.all([
    missingPersonIds.length > 0
      ? partyRepo.listPeopleByIds<Person>(ctx, missingPersonIds, {
          includeRestricted: true, // Reason: hydrate matter/enquiry participants so `canViewMatter`/`canViewPerson` evaluate client barriers cleanly.
        })
      : Promise.resolve<Person[]>([]),
    missingOrgIds.length > 0
      ? partyRepo.listOrganisationsByIds<Organisation>(ctx, missingOrgIds, {
          includeRestricted: true, // Reason: hydrate matter/enquiry participants so `canViewMatter`/`canViewOrganisation` evaluate client barriers cleanly.
        })
      : Promise.resolve<Organisation[]>([]),
  ]);
  for (const p of missingPeople) mergedPeopleMap.set(p.id, p);
  for (const o of missingOrgs) mergedOrganisationsMap.set(o.id, o);

  const actor = staffPeople.find((p) => p.id === viewerId) ?? null;
  const activeSession = getActiveActorSession();
  const effectiveTokenRoles =
    actor && activeSession?.personId === actor.id
      ? activeSession.tokenRoles
      : undefined;
  const hasRestrictedAccess = hasPersonPermission(
    actor,
    'matter:restricted:access',
    {
      allPeople: [...staffPeople],
      teams: [...teams],
      tokenRoles: effectiveTokenRoles,
      tokenRolesActorId: viewerId,
      ...(rbacConfig ? { config: { rbac: rbacConfig } } : {}),
    },
  );
  const [hiddenEnquiryIdList, matterBarrierCtx] = await Promise.all([
    intakeRepo.listHiddenEnquiryIds(ctx, viewerId, {
      hasRestrictedMatterAccess: hasRestrictedAccess,
    }),
    hydrateViewerBarrierContextForRecords(ctx, viewerId, {
      matters,
      enquiries: matchedEnquiries,
      people: mergedPeopleMap.size > 0 ? Array.from(mergedPeopleMap.values()) : [],
      organisations: Array.from(mergedOrganisationsMap.values()),
    }),
  ]);
  const hiddenEnquiryIds = new Set(hiddenEnquiryIdList);

  const allPeopleOut = dedupeItemsById([
    ...staffPeople,
    ...Array.from(mergedPeopleMap.values()).filter(
      (p) => expandedPersonIdSet.has(p.id) || extraLinkPersonIds.has(p.id),
    ),
  ]);
  const allOrgsOut = Array.from(mergedOrganisationsMap.values()).filter(
    (o) => expandedOrgIdSet.has(o.id) || extraLinkOrgIds.has(o.id),
  );
  const allLinksMap = new Map<string, PersonOrganisationLink>();
  for (const l of [...cand.links, ...graphLinks]) {
    if (
      !l?.id ||
      (!reachableVisiblePersonIds.has(l.personId) && !reachableVisibleOrgIds.has(l.organisationId))
    ) {
      continue;
    }
    if (!allLinksMap.has(l.id)) allLinksMap.set(l.id, l);
  }

  return {
    people: allPeopleOut,
    organisations: allOrgsOut,
    links: Array.from(allLinksMap.values()),
    matters,
    enquiries: matchedEnquiries,
    canViewMatter: (m: Matter) =>
      Boolean(viewerId) &&
      canPersonAccessMatter(
        m,
        viewerId,
        actor,
        {
          allPeople: allPeopleOut,
          teams: [...teams],
          tokenRoles: effectiveTokenRoles,
          tokenRolesActorId: viewerId,
          ...(rbacConfig ? { config: { rbac: rbacConfig } } : {}),
        },
        matterBarrierCtx,
      ),
    canViewEnquiry: (e: Enquiry) =>
      Boolean(viewerId) &&
      !hiddenEnquiryIds.has(e.id) &&
      canPersonAccessBarrierTarget('person', e.linkedPersonId, viewerId, matterBarrierCtx) &&
      canPersonAccessBarrierTarget(
        'organisation',
        e.linkedOrganisationId,
        viewerId,
        matterBarrierCtx,
      ),
    canViewPerson: (p: Person) =>
      Boolean(viewerId) &&
      canPersonAccessBarrierTarget('person', p.id, viewerId, matterBarrierCtx),
    canViewOrganisation: (o: Organisation) =>
      Boolean(viewerId) &&
      canPersonAccessBarrierTarget('organisation', o.id, viewerId, matterBarrierCtx),
  };
}

export async function loadScopedConflictSearchGraphForParity(
  ctx: TenantContext,
  signals: ScopedConflictSignalsInput,
  viewerId: string,
  staffPeople: readonly Person[],
  teams: readonly Team[],
  rbacConfig?: RbacConfiguration,
): Promise<ConflictSearchGraphResult> {
  return loadScopedConflictSearchGraph(
    ctx,
    signals,
    viewerId,
    staffPeople,
    teams,
    rbacConfig,
  );
}
