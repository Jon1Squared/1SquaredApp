import { formatDate } from './dates';
import { personDisplayName } from './names';
import type {
  ConflictCheckMatch,
  ConflictCheckParty,
  Enquiry,
  Matter,
  MatterParty,
  Organisation,
  Person,
  PersonOrganisationLink,
} from './types';

export const CONFLICT_SEARCHED_SOURCES = [
  'matter clients',
  'additional clients',
  'parties',
  'instructing contacts',
  'billing contacts',
  'referrer contacts',
  'person–organisation links',
  'parent organisations',
  'enquiries',
  'directory',
] as const;

export interface MatterConflictSearchInput {
  currentMatterId?: string | null;
  sourceEnquiryId?: string | null;
  parties: ConflictCheckParty[];
  previousMatches?: ConflictCheckMatch[];
  canReviewConditions?: boolean;
  reviewerUserId?: string | null;
  reviewerDisplayName?: string | null;
  reviewedAtIso?: string | null;
}

export interface MatterConflictSearchDeps {
  matters: Matter[];
  enquiries: Enquiry[];
  people: Person[];
  organisations: Organisation[];
  links?: PersonOrganisationLink[];
  tenantId: string;
  canView: (matter: Matter) => boolean;
  canViewEnquiry: (enquiry: Enquiry) => boolean;
  canViewPerson?: (person: Person) => boolean;
  canViewOrganisation?: (organisation: Organisation) => boolean;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Returns the first 16 lowercase hex characters of SHA-256 over `${tenantId}:${recordId}`.
 * Uses standard FIPS 180-4 SHA-256 so it produces identical results to `node:crypto`
 * `createHash('sha256')` while remaining safe for client-bundled domain modules (R290).
 */
export function redactRecordId(tenantId: string, recordId: string): string {
  const bytes = new TextEncoder().encode(`${tenantId}:${recordId}`);
  const bitLen = bytes.length * 8;
  const totalLen = (((bytes.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(totalLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return (
    (h0 >>> 0).toString(16).padStart(8, '0') +
    (h1 >>> 0).toString(16).padStart(8, '0')
  );
}

/**
 * Generates an opaque per-run cryptographic token so restricted conflict hits cannot be
 * reversed, correlated across conflict check runs, or dictionary-probed (`R917`).
 */
function generateOpaqueRestrictedTokenHex(): string {
  const bytes = new Uint8Array(16);
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
    throw new Error('CSPRNG_UNAVAILABLE: globalThis.crypto.getRandomValues is required.');
  }
  cryptoApi.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, '0');
  }
  return hex;
}

function namesMatch(aLower: string, bLower: string): boolean {
  if (!aLower || !bLower) return false;
  return aLower === bLower || aLower.includes(bLower) || bLower.includes(aLower);
}

/**
 * Ensures all matter clients and matter parties are present in the conflict check party list
 * so a caller cannot omit a party from `conflictCheckRecord.parties` to evade server-side checks.
 */
export function buildEffectiveConflictParties(params: {
  submittedParties?: ConflictCheckParty[];
  clientId?: string | null;
  additionalClientIds?: string[];
  instructingContactId?: string | null;
  billingContactId?: string | null;
  referrerContactId?: string | null;
  matterParties?: MatterParty[];
  people: Person[];
  organisations: Organisation[];
}): ConflictCheckParty[] {
  const result: ConflictCheckParty[] = [...(params.submittedParties ?? [])];
  const hasPartyForRecord = (recordId: string | null | undefined, nameLower: string) =>
    result.some(
      (p) =>
        (recordId && p.linkedRecordId === recordId) ||
        (nameLower && p.name.trim().toLowerCase() === nameLower),
    );

  const resolveRecordNameAndType = (
    id: string,
  ): { name: string; entityType: 'person' | 'organisation' } | null => {
    const org = params.organisations.find((o) => o.id === id);
    if (org) return { name: org.legalName, entityType: 'organisation' };
    const person = params.people.find((p) => p.id === id);
    if (person) return { name: personDisplayName(person), entityType: 'person' };
    return null;
  };

  const clientIds = Array.from(
    new Set([params.clientId, ...(params.additionalClientIds ?? [])].filter(Boolean) as string[]),
  );
  clientIds.forEach((cid, idx) => {
    const info = resolveRecordNameAndType(cid);
    const name = info?.name ?? cid;
    if (!hasPartyForRecord(cid, name.trim().toLowerCase())) {
      result.push({
        id: idx === 0 ? 'cp-client-1' : `cp-client-${idx + 1}`,
        name,
        entityType: info?.entityType ?? (cid.startsWith('P-') ? 'person' : 'organisation'),
        role: idx === 0 ? 'Client' : 'Joint client',
        linkedRecordId: cid,
        isClientFixed: true,
      });
    }
  });

  if (params.instructingContactId) {
    const info = resolveRecordNameAndType(params.instructingContactId);
    if (info && !hasPartyForRecord(params.instructingContactId, info.name.trim().toLowerCase())) {
      result.push({
        id: 'cp-instructing-1',
        name: info.name,
        entityType: 'person',
        role: 'Client contact',
        linkedRecordId: params.instructingContactId,
        isClientFixed: true,
      });
    }
  }

  if (params.billingContactId) {
    const info = resolveRecordNameAndType(params.billingContactId);
    if (info && !hasPartyForRecord(params.billingContactId, info.name.trim().toLowerCase())) {
      result.push({
        id: 'cp-billing-1',
        name: info.name,
        entityType: 'person',
        role: 'Client contact',
        linkedRecordId: params.billingContactId,
        isClientFixed: true,
      });
    }
  }

  if (params.referrerContactId) {
    const info = resolveRecordNameAndType(params.referrerContactId);
    if (info && !hasPartyForRecord(params.referrerContactId, info.name.trim().toLowerCase())) {
      result.push({
        id: 'cp-referrer-1',
        name: info.name,
        entityType: info.entityType,
        role: 'Related party',
        linkedRecordId: params.referrerContactId,
      });
    }
  }

  for (const mp of params.matterParties ?? []) {
    const nameLower = mp.name.trim().toLowerCase();
    if (!nameLower && !mp.linkedRecordId) continue;
    if (!hasPartyForRecord(mp.linkedRecordId, nameLower)) {
      result.push({
        id: mp.id || `cp-party-${result.length + 1}`,
        name: mp.name,
        entityType:
          mp.entityType ??
          (mp.linkedRecordId?.startsWith('P-') ? 'person' : 'organisation'),
        role: (mp.role as ConflictCheckParty['role']) || 'Opponent',
        linkedRecordId: mp.linkedRecordId ?? null,
        ...(mp.relationshipCode ? { relationshipCode: mp.relationshipCode } : {}),
        ...(mp.capacityCodes ? { capacityCodes: mp.capacityCodes } : {}),
        ...(mp.alignment ? { alignment: mp.alignment } : {}),
        ...(mp.connectedToPartyId !== undefined
          ? { connectedToPartyId: mp.connectedToPartyId }
          : {}),
        ...(mp.identifiers ? { identifiers: mp.identifiers } : {}),
      });
    }
  }

  return result;
}

/**
 * Pure server-side conflict search across all tenant matters, enquiries, people, organisations,
 * and person–organisation links.
 * When a match occurs on a matter that fails `deps.canView(m)`, returns a redacted match with
 * `restricted: true` and no matter number, client name, or partner name.
 */
export function searchMatterConflicts(
  input: MatterConflictSearchInput,
  deps: MatterConflictSearchDeps,
): ConflictCheckMatch[] {
  const prevById = new Map<string, ConflictCheckMatch>();
  const prevByKey = new Map<string, ConflictCheckMatch>();
  for (const m of input.previousMatches ?? []) {
    prevById.set(m.id, m);
    prevByKey.set(
      `${m.partyName.toLowerCase()}__${m.matchedRecordName.toLowerCase()}__${m.whereFound.toLowerCase()}`,
      m,
    );
  }

  const applyPreviousDecision = (
    base: ConflictCheckMatch,
    prev: ConflictCheckMatch | undefined,
  ): ConflictCheckMatch => {
    if (base.restricted) {
      return {
        ...base,
        disposition: 'potential_conflict',
        note: prev?.note ?? base.note,
        ...(input.canReviewConditions && prev?.reviewerDecision
          ? {
              reviewerDecision: prev.reviewerDecision,
              reviewerConditionType:
                prev.reviewerDecision === 'approve_with_conditions'
                  ? prev.reviewerConditionType ?? 'consent_obtained'
                  : null,
              reviewerNote: prev.reviewerNote,
              reviewedById: input.reviewerUserId ?? prev.reviewedById ?? null,
              reviewedByName: input.reviewerDisplayName ?? prev.reviewedByName ?? null,
              reviewedAt: input.reviewedAtIso ?? prev.reviewedAt ?? null,
              ...extractBarrierConditionFields(prev),
            }
          : {}),
      };
    }
    if (!prev) return base;
    return {
      ...base,
      disposition: prev.disposition ?? base.disposition,
      note: prev.note ?? base.note,
      ...(input.canReviewConditions && prev.reviewerDecision
        ? {
            reviewerDecision: prev.reviewerDecision,
            reviewerConditionType:
              prev.reviewerDecision === 'approve_with_conditions'
                ? prev.reviewerConditionType ?? 'consent_obtained'
                : null,
            reviewerNote: prev.reviewerNote,
            reviewedById: input.reviewerUserId ?? prev.reviewedById ?? null,
            reviewedByName: input.reviewerDisplayName ?? prev.reviewedByName ?? null,
            reviewedAt: input.reviewedAtIso ?? prev.reviewedAt ?? null,
            ...extractBarrierConditionFields(prev),
          }
        : {}),
    };
  };

  const generated: ConflictCheckMatch[] = [];
  const emittedIds = new Set<string>();
  const pushMatch = (match: ConflictCheckMatch, fallbackKey?: string): ConflictCheckMatch | null => {
    if (emittedIds.has(match.id)) return null;
    emittedIds.add(match.id);
    const prev =
      prevById.get(match.id) ?? (fallbackKey ? prevByKey.get(fallbackKey) : undefined);
    const stored = applyPreviousDecision(match, prev);
    generated.push(stored);
    return stored;
  };

  const personById = new Map<string, Person>();
  for (const p of deps.people) {
    personById.set(p.id, p);
  }
  const orgById = new Map<string, Organisation>();
  const childrenByParentId = new Map<string, Organisation[]>();
  for (const o of deps.organisations) {
    orgById.set(o.id, o);
    if (!o.mergedIntoId && o.parentOrganisationId) {
      const siblings = childrenByParentId.get(o.parentOrganisationId) ?? [];
      siblings.push(o);
      childrenByParentId.set(o.parentOrganisationId, siblings);
    }
  }

  const getCorporateGroupRelatives = (orgId: string): Array<{ org: Organisation; relation: 'Parent organisation' | 'Subsidiary organisation' | 'Group organisation' }> => {
    const visited = new Set<string>([orgId]);
    const out: Array<{ org: Organisation; relation: 'Parent organisation' | 'Subsidiary organisation' | 'Group organisation' }> = [];

    // Walk ancestor chain via parentOrganisationId
    let curr = orgById.get(orgId);
    let depth = 0;
    while (curr?.parentOrganisationId && depth < 10) {
      const parent = orgById.get(curr.parentOrganisationId);
      if (!parent || parent.mergedIntoId || visited.has(parent.id)) break;
      visited.add(parent.id);
      out.push({ org: parent, relation: depth === 0 ? 'Parent organisation' : 'Group organisation' });
      curr = parent;
      depth += 1;
    }

    // Walk direct & indirect subsidiaries
    const queue: Array<{ id: string; direct: boolean }> = [{ id: orgId, direct: true }];
    while (queue.length > 0 && out.length < 25) {
      const next = queue.shift()!;
      for (const child of childrenByParentId.get(next.id) ?? []) {
        if (child.mergedIntoId || visited.has(child.id)) continue;
        visited.add(child.id);
        out.push({ org: child, relation: next.direct ? 'Subsidiary organisation' : 'Group organisation' });
        queue.push({ id: child.id, direct: false });
      }
    }

    return out;
  };

  const resolveRecord = (
    id: string,
  ): { id: string; name: string; type: 'person' | 'organisation' } | null => {
    const org = orgById.get(id);
    if (org) return { id: org.id, name: org.legalName, type: 'organisation' };
    const person = personById.get(id);
    if (person) return { id: person.id, name: personDisplayName(person), type: 'person' };
    return null;
  };

  const extractPersonNamesLower = (p: Person): string[] => {
    const candidates = [
      personDisplayName(p),
      `${p.firstName} ${p.surname}`,
      p.preferredName ? `${p.preferredName} ${p.surname}` : '',
      ...(p.otherNames ?? []).map((n) => n.name),
    ];
    return Array.from(new Set(candidates.map((s) => s.trim().toLowerCase()).filter(Boolean)));
  };

  const extractPersonEmailsLower = (p: Person): string[] =>
    Array.from(
      new Set((p.emails ?? []).map((e) => e.address.trim().toLowerCase()).filter(Boolean)),
    );

  const extractOrgNamesLower = (o: Organisation): string[] =>
    Array.from(
      new Set(
        [o.legalName, ...(o.otherNames ?? []).map((n) => n.name)]
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      ),
    );

  const extractOrgEmailsLower = (o: Organisation): string[] =>
    o.generalEmail?.trim() ? [o.generalEmail.trim().toLowerCase()] : [];

  const normCompanyNo = (s: string | undefined | null): string =>
    (s ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  const canViewPerson = deps.canViewPerson ?? (() => true);
  const canViewOrganisation = deps.canViewOrganisation ?? (() => true);

  const formatMatterPartyLabel = (mp: MatterParty): string => {
    if (mp.role && mp.role.trim()) return mp.role.trim();
    const caps = (mp.capacityCodes ?? []).join(', ');
    if (mp.relationshipCode && caps) return `${mp.relationshipCode} (${caps})`;
    return mp.relationshipCode || caps || 'Party';
  };

  for (const party of input.parties) {
    const lower = party.name.trim().toLowerCase();
    if (!lower && !party.linkedRecordId) continue;

    const queryLinkedPersonRaw = party.linkedRecordId ? personById.get(party.linkedRecordId) : undefined;
    const queryLinkedOrgRaw = party.linkedRecordId ? orgById.get(party.linkedRecordId) : undefined;
    // Never harvest private aliases, emails, or company numbers from a barriered linked party (`R918`).
    const queryLinkedPerson =
      queryLinkedPersonRaw && canViewPerson(queryLinkedPersonRaw) ? queryLinkedPersonRaw : undefined;
    const queryLinkedOrg =
      queryLinkedOrgRaw && canViewOrganisation(queryLinkedOrgRaw) ? queryLinkedOrgRaw : undefined;
    const extraPrevNames = (party.identifiers?.previousNames ?? '')
      .split(/[,;/\n]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const queryTermsLower = Array.from(
      new Set([
        lower,
        ...extraPrevNames,
        ...(queryLinkedPerson ? extractPersonNamesLower(queryLinkedPerson) : []),
        ...(queryLinkedOrg ? extractOrgNamesLower(queryLinkedOrg) : []),
      ].filter(Boolean)),
    );
    const queryEmailsLower = new Set<string>([
      ...(lower.includes('@') ? [lower] : []),
      ...((party.subtitle ?? '').trim().toLowerCase().includes('@')
        ? [(party.subtitle ?? '').trim().toLowerCase()]
        : []),
      ...(queryLinkedPerson ? extractPersonEmailsLower(queryLinkedPerson) : []),
      ...(queryLinkedOrg ? extractOrgEmailsLower(queryLinkedOrg) : []),
    ]);
    const queryCompanyNo = normCompanyNo(party.identifiers?.companyNumber || queryLinkedOrg?.companyNumber);

    type MatchHitResult = {
      matched: boolean;
      exact: boolean;
      via: 'id' | 'name' | 'other_name' | 'email' | 'company_number';
    };

    const matchNameCandidates = (
      primaryNamesLower: string[],
      otherNamesLower: string[],
    ): MatchHitResult | null => {
      for (const pn of primaryNamesLower) {
        if (queryTermsLower.includes(pn)) {
          return { matched: true, exact: true, via: 'name' };
        }
      }
      for (const on of otherNamesLower) {
        if (queryTermsLower.includes(on)) {
          return { matched: true, exact: true, via: 'other_name' };
        }
      }
      for (const q of queryTermsLower) {
        for (const pn of primaryNamesLower) {
          if (namesMatch(pn, q)) {
            return { matched: true, exact: pn === q, via: 'name' };
          }
        }
        for (const on of otherNamesLower) {
          if (namesMatch(on, q)) {
            return { matched: true, exact: on === q, via: 'other_name' };
          }
        }
      }
      return null;
    };

    const matchesPerson = (p: Person): MatchHitResult => {
      if (party.linkedRecordId && party.linkedRecordId === p.id) {
        return { matched: true, exact: true, via: 'id' };
      }
      if (queryEmailsLower.size > 0) {
        for (const em of extractPersonEmailsLower(p)) {
          if (queryEmailsLower.has(em)) {
            return { matched: true, exact: true, via: 'email' };
          }
        }
      }
      const primaryNames = [
        personDisplayName(p).trim().toLowerCase(),
        `${p.firstName} ${p.surname}`.trim().toLowerCase(),
        ...(p.preferredName ? [`${p.preferredName} ${p.surname}`.trim().toLowerCase()] : []),
      ].filter(Boolean);
      const otherNames = (p.otherNames ?? [])
        .map((n) => n.name.trim().toLowerCase())
        .filter(Boolean);
      return matchNameCandidates(primaryNames, otherNames) ?? { matched: false, exact: false, via: 'name' };
    };

    const matchesOrg = (o: Organisation): MatchHitResult => {
      if (party.linkedRecordId && party.linkedRecordId === o.id) {
        return { matched: true, exact: true, via: 'id' };
      }
      if (queryEmailsLower.size > 0) {
        for (const em of extractOrgEmailsLower(o)) {
          if (queryEmailsLower.has(em)) {
            return { matched: true, exact: true, via: 'email' };
          }
        }
      }
      if (queryCompanyNo && normCompanyNo(o.companyNumber) === queryCompanyNo) {
        return { matched: true, exact: true, via: 'company_number' };
      }
      const primaryNames = o.legalName.trim() ? [o.legalName.trim().toLowerCase()] : [];
      const otherNames = (o.otherNames ?? [])
        .map((n) => n.name.trim().toLowerCase())
        .filter(Boolean);
      return matchNameCandidates(primaryNames, otherNames) ?? { matched: false, exact: false, via: 'name' };
    };

    const matchesRecordOrName = (
      recordId: string | null | undefined,
      displayName: string,
    ): MatchHitResult => {
      if (recordId) {
        const recPerson = personById.get(recordId);
        if (recPerson) {
          const hit = matchesPerson(recPerson);
          if (hit.matched) return hit;
        }
        const recOrg = orgById.get(recordId);
        if (recOrg) {
          const hit = matchesOrg(recOrg);
          if (hit.matched) return hit;
        }
      }
      const dLower = displayName.trim().toLowerCase();
      if (dLower) {
        const hit = matchNameCandidates([dLower], []);
        if (hit) return hit;
      }
      return { matched: false, exact: false, via: 'name' };
    };

    const emittedRestrictedByCategory = new Map<
      'matter' | 'client' | 'enquiry',
      ConflictCheckMatch
    >();

    const emitRestrictedCategoryHit = (
      category: 'matter' | 'client' | 'enquiry',
      exact: boolean,
    ) => {
      const existingRestricted = emittedRestrictedByCategory.get(category);
      if (existingRestricted) {
        if (exact && existingRestricted.strength !== 'Exact') {
          existingRestricted.strength = 'Exact';
        }
        return;
      }
      const token = generateOpaqueRestrictedTokenHex();
      const idPrefix =
        category === 'matter'
          ? 'match-restricted'
          : category === 'client'
            ? 'match-restricted-client'
            : 'match-restricted-enq';
      const redactedId = `${idPrefix}-${party.id}-${token}`;
      const matchedRecordName =
        category === 'matter'
          ? 'Match on a restricted matter'
          : category === 'client'
            ? 'Match on a restricted client'
            : 'Match on a restricted enquiry';
      const whereFound =
        category === 'matter'
          ? 'Restricted matter: refer to Risk'
          : category === 'client'
            ? 'Restricted client: refer to Risk'
            : 'Restricted enquiry: refer to Risk';
      const note =
        category === 'matter'
          ? 'Match on a restricted matter — must be referred to Risk & Compliance.'
          : category === 'client'
            ? 'Match on a restricted client — must be referred to Risk & Compliance.'
            : 'Match on a restricted enquiry — must be referred to Risk & Compliance.';
      const fallbackKey = `${lower}__${matchedRecordName.toLowerCase()}__${whereFound.toLowerCase()}`;
      const inserted = pushMatch(
        {
          id: redactedId,
          partyId: party.id,
          partyName: party.name,
          matchedRecordId: '',
          matchedRecordName,
          matchedRecordType: 'matter',
          strength: exact ? 'Exact' : 'Close',
          whereFound,
          matterId: null,
          matterNumber: null,
          responsiblePartnerId: null,
          responsiblePartnerName: '',
          dateLabel: '',
          matchedOn: whereFound,
          restricted: true,
          disposition: 'potential_conflict',
          note,
        },
        fallbackKey,
      );
      if (inserted) {
        emittedRestrictedByCategory.set(category, inserted);
      }
    };

    const emitRestrictedMatterHit = (_m: Matter, exact: boolean) => {
      emitRestrictedCategoryHit('matter', exact);
    };

    const emitRestrictedClientHit = (_recordKey: string, exact: boolean) => {
      emitRestrictedCategoryHit('client', exact);
    };

    const emitRestrictedEnquiryHit = (exact: boolean) => {
      emitRestrictedCategoryHit('enquiry', exact);
    };

    const isClientVisible = (recordId: string | null | undefined): boolean => {
      if (!recordId) return true;
      const p = personById.get(recordId);
      if (p) return canViewPerson(p);
      const o = orgById.get(recordId);
      if (o) return canViewOrganisation(o);
      return true;
    };

    const isOrgPresentOnMatter = (m: Matter, orgId: string, org: Organisation): boolean => {
      const allMatterClientIds = [m.clientId, ...(m.additionalClientIds ?? [])].filter(Boolean);
      if (allMatterClientIds.includes(orgId)) return true;
      if (
        m.instructingContactId === orgId ||
        m.billingContactId === orgId ||
        m.referrerContactId === orgId
      ) {
        return true;
      }
      const orgNames = extractOrgNamesLower(org);
      return m.parties.some((mp) => {
        if (mp.linkedRecordId === orgId) return true;
        const mpLower = mp.name.trim().toLowerCase();
        return Boolean(mpLower) && orgNames.some((n) => namesMatch(mpLower, n));
      });
    };

    // 1. Check all matters in the tenant store (including restricted matters)
    for (const m of deps.matters) {
      if (input.currentMatterId && m.id === input.currentMatterId) continue;

      const allMatterClientIds = Array.from(
        new Set([m.clientId, ...(m.additionalClientIds ?? [])].filter(Boolean)),
      );
      let matchedClientRecord: {
        id: string;
        name: string;
        type: 'person' | 'organisation';
        exact: boolean;
      } | null = null;

      for (const cid of allMatterClientIds) {
        const cOrg = orgById.get(cid);
        const cPerson = personById.get(cid);
        const cName = cOrg?.legalName || (cPerson ? personDisplayName(cPerson) : '');
        const hit = matchesRecordOrName(cid, cName);
        if (hit.matched) {
          matchedClientRecord = {
            id: cid,
            name: cName || cid,
            type: cPerson ? 'person' : 'organisation',
            exact: hit.exact,
          };
          break;
        }
      }

      const matchingMatterParties = m.parties
        .map((mp) => {
          const mpName = mp.name.trim() || resolveRecord(mp.linkedRecordId ?? '')?.name || '';
          const hit = matchesRecordOrName(mp.linkedRecordId, mpName);
          return { mp, mpName, hit };
        })
        .filter((entry) => entry.hit.matched);

      const matchingMatterContacts: Array<{
        id: string;
        name: string;
        type: 'person' | 'organisation';
        exact: boolean;
        key: 'instructing' | 'billing' | 'referrer';
        label: 'Instructing contact' | 'Billing contact' | 'Referrer contact';
      }> = [];
      const contactSlots: Array<{
        id: string | null | undefined;
        key: 'instructing' | 'billing' | 'referrer';
        label: 'Instructing contact' | 'Billing contact' | 'Referrer contact';
      }> = [
        { id: m.instructingContactId, key: 'instructing', label: 'Instructing contact' },
        { id: m.billingContactId, key: 'billing', label: 'Billing contact' },
        { id: m.referrerContactId, key: 'referrer', label: 'Referrer contact' },
      ];
      for (const slot of contactSlots) {
        if (!slot.id) continue;
        const resolved = resolveRecord(slot.id);
        const cName = resolved?.name ?? '';
        const hit = matchesRecordOrName(slot.id, cName);
        if (hit.matched) {
          matchingMatterContacts.push({
            id: slot.id,
            name: cName || slot.id,
            type: resolved?.type ?? 'person',
            exact: hit.exact,
            key: slot.key,
            label: slot.label,
          });
        }
      }

      const hasAnyMatchOnMatter =
        matchedClientRecord !== null ||
        matchingMatterParties.length > 0 ||
        matchingMatterContacts.length > 0;
      if (!hasAnyMatchOnMatter) continue;

      const isVisible = deps.canView(m);
      if (!isVisible) {
        // Redacted match for restricted matter (Rule 4 / R162)
        const exact =
          Boolean(matchedClientRecord?.exact) ||
          matchingMatterParties.some((entry) => entry.hit.exact) ||
          matchingMatterContacts.some((mc) => mc.exact);
        emitRestrictedMatterHit(m, exact);
        continue;
      }

      const respPartner = m.responsiblePartnerId
        ? personById.get(m.responsiblePartnerId)
        : undefined;
      const respPartnerName = respPartner ? personDisplayName(respPartner) : '';
      const dateLabel = formatDate(m.openedAt || m.createdAt) || '';

      if (matchedClientRecord && !party.isClientFixed) {
        if (!isClientVisible(matchedClientRecord.id)) {
          emitRestrictedClientHit(`client:${matchedClientRecord.id}`, matchedClientRecord.exact);
        } else {
          const matchId = `match-${party.id}-${m.id}`;
          const whereFound = `Client on ${m.matterNumber} (${m.title})`;
          const fallbackKey = `${lower}__${matchedClientRecord.name.toLowerCase()}__${whereFound.toLowerCase()}`;
          pushMatch(
            {
              id: matchId,
              partyId: party.id,
              partyName: party.name,
              matchedRecordId: matchedClientRecord.id,
              matchedRecordName: matchedClientRecord.name,
              matchedRecordType: matchedClientRecord.type,
              strength: matchedClientRecord.exact ? 'Exact' : 'Close',
              whereFound,
              matterId: m.id,
              matterNumber: m.matterNumber,
              responsiblePartnerId: m.responsiblePartnerId || null,
              responsiblePartnerName: respPartnerName,
              dateLabel,
              matchedOn: matchedClientRecord.exact
                ? 'Exact client name on matter'
                : 'Similar client name on matter',
              disposition: null,
              note: '',
            },
            fallbackKey,
          );
        }
      }

      for (const { mp: matchedParty, mpName, hit } of matchingMatterParties) {
        if (matchedParty.linkedRecordId && !isClientVisible(matchedParty.linkedRecordId)) {
          emitRestrictedClientHit(`party:${matchedParty.linkedRecordId}`, hit.exact);
          continue;
        }
        const isClientSideParty =
          matchedParty.relationshipCode === 'CL' ||
          matchedParty.relationshipCode === 'JC' ||
          matchedParty.role === 'Client' ||
          matchedParty.role === 'Joint client';
        if (
          party.isClientFixed &&
          isClientSideParty &&
          matchedParty.linkedRecordId &&
          matchedParty.linkedRecordId === party.linkedRecordId
        ) {
          continue;
        }
        const displayName = mpName || matchedParty.name;
        const roleLabel = formatMatterPartyLabel(matchedParty);
        const mpExact = hit.exact;
        const matchId = `match-${party.id}-${m.id}-${matchedParty.id}`;
        const whereFound = `${roleLabel} on ${m.matterNumber} (${m.title})`;
        const fallbackKey = `${lower}__${displayName.toLowerCase()}__${whereFound.toLowerCase()}`;
        pushMatch(
          {
            id: matchId,
            partyId: party.id,
            partyName: party.name,
            matchedRecordId: matchedParty.linkedRecordId ?? m.id,
            matchedRecordName: displayName,
            matchedRecordType:
              matchedParty.entityType === 'person' ? 'person' : 'organisation',
            strength: mpExact ? 'Exact' : 'Close',
            whereFound,
            matterId: m.id,
            matterNumber: m.matterNumber,
            responsiblePartnerId: m.responsiblePartnerId || null,
            responsiblePartnerName: respPartnerName,
            dateLabel,
            matchedOn: mpExact
              ? `Exact ${roleLabel.toLowerCase()} name on matter`
              : `Similar ${roleLabel.toLowerCase()} name on matter`,
            disposition: null,
            note: '',
          },
          fallbackKey,
        );
      }

      const sameClientOnInput = allMatterClientIds.some((cid) =>
        input.parties.some(
          (ip) =>
            ip.isClientFixed &&
            (ip.relationshipCode === 'CL' ||
              ip.relationshipCode === 'JC' ||
              ip.role === 'Client' ||
              ip.role === 'Joint client') &&
            ip.linkedRecordId === cid,
        ),
      );
      for (const mc of matchingMatterContacts) {
        if (!isClientVisible(mc.id)) {
          emitRestrictedClientHit(`contact:${mc.id}`, mc.exact);
          continue;
        }
        if (
          mc.key !== 'referrer' &&
          party.isClientFixed &&
          (party.relationshipCode === 'CC' || party.role === 'Client contact') &&
          sameClientOnInput &&
          party.linkedRecordId === mc.id
        ) {
          continue;
        }
        const matchId = `match-${party.id}-${m.id}-${mc.key}`;
        const whereFound = `${mc.label} on ${m.matterNumber} (${m.title})`;
        const fallbackKey = `${lower}__${mc.name.toLowerCase()}__${whereFound.toLowerCase()}`;
        pushMatch(
          {
            id: matchId,
            partyId: party.id,
            partyName: party.name,
            matchedRecordId: mc.id,
            matchedRecordName: mc.name,
            matchedRecordType: mc.type,
            strength: mc.exact ? 'Exact' : 'Close',
            whereFound,
            matterId: m.id,
            matterNumber: m.matterNumber,
            responsiblePartnerId: m.responsiblePartnerId || null,
            responsiblePartnerName: respPartnerName,
            dateLabel,
            matchedOn: mc.exact
              ? `Exact ${mc.label.toLowerCase()} name on matter`
              : `Similar ${mc.label.toLowerCase()} name on matter`,
            disposition: null,
            note: '',
          },
          fallbackKey,
        );
      }
    }

    // 1b. Check person–organisation links, including historical links (B7, R259, ADR 0033 §2)
    for (const link of deps.links ?? []) {
      const linkPerson = personById.get(link.personId);
      if (!linkPerson || linkPerson.mergedIntoId || linkPerson.demo) continue;
      const linkOrg = orgById.get(link.organisationId);
      if (!linkOrg || linkOrg.mergedIntoId) continue;

      const pName = personDisplayName(linkPerson);
      const oName = linkOrg.legalName;

      const personHit = matchesPerson(linkPerson);
      const orgHit = personHit.matched ? { matched: false, exact: false, via: 'name' as const } : matchesOrg(linkOrg);
      if (!personHit.matched && !orgHit.matched) continue;

      const personMatched = personHit.matched;
      const bothFixedInInput =
        input.parties.some((ip) => ip.isClientFixed && ip.linkedRecordId === linkPerson.id) &&
        input.parties.some((ip) => ip.isClientFixed && ip.linkedRecordId === linkOrg.id);

      const counterpartId = personMatched ? linkOrg.id : linkPerson.id;
      const counterpartName = personMatched ? oName : pName;
      const counterpartLower = counterpartName.toLowerCase();
      const counterpartNamesLower = personMatched
        ? extractOrgNamesLower(linkOrg)
        : extractPersonNamesLower(linkPerson);
      const counterpartType: 'person' | 'organisation' = personMatched
        ? 'organisation'
        : 'person';
      const isExact = personMatched ? personHit.exact : orgHit.exact;
      const historicalTag = link.isCurrent === false ? 'Historical ' : '';

      for (const m of deps.matters) {
        if (input.currentMatterId && m.id === input.currentMatterId) continue;
        const allMatterClientIds = [m.clientId, ...(m.additionalClientIds ?? [])].filter(Boolean);
        const counterpartOnMatter =
          allMatterClientIds.includes(counterpartId) ||
          m.instructingContactId === counterpartId ||
          m.billingContactId === counterpartId ||
          m.referrerContactId === counterpartId ||
          m.parties.some(
            (mp) =>
              mp.linkedRecordId === counterpartId ||
              counterpartNamesLower.some((cn) => namesMatch(mp.name.trim().toLowerCase(), cn)),
          );
        if (!counterpartOnMatter) continue;

        if (!deps.canView(m)) {
          emitRestrictedMatterHit(m, isExact);
          continue;
        }

        if (!canViewPerson(linkPerson) || !canViewOrganisation(linkOrg)) {
          emitRestrictedClientHit(
            !canViewPerson(linkPerson) ? `person:${linkPerson.id}` : `org:${linkOrg.id}`,
            isExact,
          );
          continue;
        }

        const sameClientOnMatter =
          (bothFixedInInput && allMatterClientIds.includes(linkOrg.id)) ||
          Boolean(
            party.isClientFixed &&
              (party.relationshipCode === 'CL' ||
                party.relationshipCode === 'JC' ||
                party.role === 'Client' ||
                party.role === 'Joint client') &&
              party.linkedRecordId &&
              allMatterClientIds.includes(party.linkedRecordId) &&
              (m.instructingContactId === counterpartId ||
                m.billingContactId === counterpartId),
          );
        if (sameClientOnMatter) continue;

        const respPartner = m.responsiblePartnerId
          ? personById.get(m.responsiblePartnerId)
          : undefined;
        const respPartnerName = respPartner ? personDisplayName(respPartner) : '';
        const dateLabel = formatDate(m.openedAt || m.createdAt) || '';
        const matchId = `match-${party.id}-link-${link.id}-${m.id}`;
        const whereFound = `${historicalTag}Linked ${counterpartType} (${counterpartName}) on ${m.matterNumber} (${m.title})`;
        const fallbackKey = `${lower}__${counterpartLower}__${whereFound.toLowerCase()}`;
        pushMatch(
          {
            id: matchId,
            partyId: party.id,
            partyName: party.name,
            matchedRecordId: counterpartId,
            matchedRecordName: counterpartName,
            matchedRecordType: counterpartType,
            strength: isExact ? 'Exact' : 'Close',
            whereFound,
            matterId: m.id,
            matterNumber: m.matterNumber,
            responsiblePartnerId: m.responsiblePartnerId || null,
            responsiblePartnerName: respPartnerName,
            dateLabel,
            matchedOn:
              link.isCurrent === false
                ? 'Historical person–organisation link on matter'
                : 'Person–organisation link on matter',
            disposition: null,
            note: '',
          },
          fallbackKey,
        );
      }

      // Check parent/subsidiary corporate group of linkOrg against matters when personMatched
      if (personMatched) {
        for (const { org: groupOrg, relation } of getCorporateGroupRelatives(linkOrg.id)) {
          for (const m of deps.matters) {
            if (input.currentMatterId && m.id === input.currentMatterId) continue;
            if (!isOrgPresentOnMatter(m, groupOrg.id, groupOrg)) continue;
            if (!deps.canView(m)) {
              emitRestrictedMatterHit(m, isExact);
              continue;
            }
            if (!canViewPerson(linkPerson) || !canViewOrganisation(linkOrg) || !canViewOrganisation(groupOrg)) {
              emitRestrictedClientHit(
                !canViewPerson(linkPerson)
                  ? `person:${linkPerson.id}`
                  : !canViewOrganisation(linkOrg)
                    ? `org:${linkOrg.id}`
                    : `org:${groupOrg.id}`,
                isExact,
              );
              continue;
            }
            const respPartner = m.responsiblePartnerId
              ? personById.get(m.responsiblePartnerId)
              : undefined;
            const respPartnerName = respPartner ? personDisplayName(respPartner) : '';
            const dateLabel = formatDate(m.openedAt || m.createdAt) || '';
            const matchId = `match-${party.id}-link-${link.id}-group-${groupOrg.id}-${m.id}`;
            const whereFound = `${historicalTag}${relation} (${groupOrg.legalName}) of linked ${oName} on ${m.matterNumber} (${m.title})`;
            const fallbackKey = `${lower}__${groupOrg.legalName.toLowerCase()}__${whereFound.toLowerCase()}`;
            pushMatch(
              {
                id: matchId,
                partyId: party.id,
                partyName: party.name,
                matchedRecordId: groupOrg.id,
                matchedRecordName: groupOrg.legalName,
                matchedRecordType: 'organisation',
                strength: isExact ? 'Exact' : 'Close',
                whereFound,
                matterId: m.id,
                matterNumber: m.matterNumber,
                responsiblePartnerId: m.responsiblePartnerId || null,
                responsiblePartnerName: respPartnerName,
                dateLabel,
                matchedOn: 'Corporate group relationship via person–organisation link',
                disposition: null,
                note: '',
              },
              fallbackKey,
            );
          }
        }
      }

      if (!bothFixedInInput) {
        if (!canViewPerson(linkPerson) || !canViewOrganisation(linkOrg)) {
          emitRestrictedClientHit(
            !canViewPerson(linkPerson) ? `person:${linkPerson.id}` : `org:${linkOrg.id}`,
            isExact,
          );
          continue;
        }
        const ownerCandidateId = personMatched
          ? linkOrg.relationshipPartnerId || linkOrg.recordOwnerId
          : linkPerson.relationshipOwnerId || linkPerson.recordOwnerId;
        const ownerPerson = ownerCandidateId ? personById.get(ownerCandidateId) : undefined;
        const ownerName = ownerPerson ? personDisplayName(ownerPerson) : '';
        const ownerId =
          ownerPerson?.id ??
          (personMatched
            ? linkOrg.relationshipPartnerId ?? linkOrg.recordOwnerId
            : linkPerson.relationshipOwnerId ?? linkPerson.recordOwnerId) ??
          null;
        const dateLabel = formatDate(link.startDate || linkOrg.createdAt) || '';
        const matchId = `match-${party.id}-link-${link.id}`;
        const whereFound = personMatched
          ? `${historicalTag}Linked to ${oName} (${link.roleWithinOrganisation || 'Contact link'})`
          : `${historicalTag}Linked person ${pName} at ${oName}`;
        const fallbackKey = `${lower}__${counterpartLower}__${whereFound.toLowerCase()}`;
        pushMatch(
          {
            id: matchId,
            partyId: party.id,
            partyName: party.name,
            matchedRecordId: counterpartId,
            matchedRecordName: counterpartName,
            matchedRecordType: counterpartType,
            strength: isExact ? 'Exact' : 'Close',
            whereFound,
            matterId: null,
            matterNumber: null,
            responsiblePartnerId: ownerId,
            responsiblePartnerName: ownerName,
            dateLabel,
            matchedOn:
              link.isCurrent === false
                ? 'Historical person–organisation link'
                : 'Person–organisation link',
            disposition: null,
            note: '',
          },
          fallbackKey,
        );
      }
    }

    // 1c. Check parent / subsidiary corporate group organisations via parentOrganisationId (ADR 0033 §2)
    for (const org of deps.organisations) {
      if (org.mergedIntoId) continue;
      const orgHit = matchesOrg(org);
      if (!orgHit.matched) continue;
      for (const { org: relatedOrg, relation } of getCorporateGroupRelatives(org.id)) {
        const relNameLower = relatedOrg.legalName.toLowerCase();
        for (const m of deps.matters) {
          if (input.currentMatterId && m.id === input.currentMatterId) continue;
          if (!isOrgPresentOnMatter(m, relatedOrg.id, relatedOrg)) continue;
          if (!deps.canView(m)) {
            emitRestrictedMatterHit(m, orgHit.exact);
            continue;
          }
          if (!canViewOrganisation(org) || !canViewOrganisation(relatedOrg)) {
            emitRestrictedClientHit(
              !canViewOrganisation(org) ? `org:${org.id}` : `org:${relatedOrg.id}`,
              orgHit.exact,
            );
            continue;
          }
          const respPartner = m.responsiblePartnerId
            ? personById.get(m.responsiblePartnerId)
            : undefined;
          const respPartnerName = respPartner ? personDisplayName(respPartner) : '';
          const dateLabel = formatDate(m.openedAt || m.createdAt) || '';
          const matchId = `match-${party.id}-group-${org.id}-${relatedOrg.id}-${m.id}`;
          const whereFound = `${relation} (${relatedOrg.legalName}) of ${org.legalName} on ${m.matterNumber} (${m.title})`;
          const fallbackKey = `${lower}__${relNameLower}__${whereFound.toLowerCase()}`;
          pushMatch(
            {
              id: matchId,
              partyId: party.id,
              partyName: party.name,
              matchedRecordId: relatedOrg.id,
              matchedRecordName: relatedOrg.legalName,
              matchedRecordType: 'organisation',
              strength: orgHit.exact ? 'Exact' : 'Close',
              whereFound,
              matterId: m.id,
              matterNumber: m.matterNumber,
              responsiblePartnerId: m.responsiblePartnerId || null,
              responsiblePartnerName: respPartnerName,
              dateLabel,
              matchedOn: `${relation} on matter`,
              disposition: null,
              note: '',
            },
            fallbackKey,
          );
        }

        const bothFixedGroup =
          party.isClientFixed &&
          input.parties.some((ip) => ip.isClientFixed && ip.linkedRecordId === relatedOrg.id);
        if (!bothFixedGroup) {
          if (!canViewOrganisation(org) || !canViewOrganisation(relatedOrg)) {
            emitRestrictedClientHit(
              !canViewOrganisation(org) ? `org:${org.id}` : `org:${relatedOrg.id}`,
              orgHit.exact,
            );
            continue;
          }
          const ownerCandidateId = relatedOrg.relationshipPartnerId || relatedOrg.recordOwnerId;
          const ownerPerson = ownerCandidateId ? personById.get(ownerCandidateId) : undefined;
          const ownerName = ownerPerson ? personDisplayName(ownerPerson) : '';
          const ownerId =
            ownerPerson?.id ??
            (relatedOrg.relationshipPartnerId ?? relatedOrg.recordOwnerId ?? null);
          const dateLabel =
            formatDate(relatedOrg.relationshipStartedAt || relatedOrg.createdAt) || '';
          const matchId = `match-${party.id}-group-${org.id}-${relatedOrg.id}`;
          const whereFound = `${relation} of ${org.legalName} (${relatedOrg.legalName})`;
          const fallbackKey = `${lower}__${relNameLower}__${whereFound.toLowerCase()}`;
          pushMatch(
            {
              id: matchId,
              partyId: party.id,
              partyName: party.name,
              matchedRecordId: relatedOrg.id,
              matchedRecordName: relatedOrg.legalName,
              matchedRecordType: 'organisation',
              strength: orgHit.exact ? 'Exact' : 'Close',
              whereFound,
              matterId: null,
              matterNumber: null,
              responsiblePartnerId: ownerId,
              responsiblePartnerName: ownerName,
              dateLabel,
              matchedOn: `${relation} in Organisations directory`,
              disposition: null,
              note: '',
            },
            fallbackKey,
          );
        }
      }
    }

    // 2. Check enquiries
    if (party.isClientFixed) {
      for (const enq of deps.enquiries) {
        if (enq.anonymisedAt) continue;
        if (input.sourceEnquiryId && enq.id === input.sourceEnquiryId) continue;
        const ownerPerson = personById.get(
          (enq.assignedToId ?? enq.takenById ?? enq.createdById) || '',
        );
        const ownerName = ownerPerson ? personDisplayName(ownerPerson) : '';
        const ownerId =
          ownerPerson?.id ?? enq.assignedToId ?? enq.takenById ?? enq.createdById ?? null;
        const dateLabel = formatDate(enq.receivedAt || enq.createdAt) || '';

        const enqOtherEntries = (enq.otherPartiesNamed ?? '')
          .split(/[,;/\n]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const matchedOther = enqOtherEntries.find((op) =>
          queryTermsLower.some((q) => namesMatch(op.toLowerCase(), q)),
        );
        if (matchedOther) {
          const isExact = queryTermsLower.includes(matchedOther.toLowerCase());
          if (!deps.canViewEnquiry(enq)) {
            emitRestrictedEnquiryHit(isExact);
            continue;
          }
          if (!isClientVisible(enq.linkedPersonId) || !isClientVisible(enq.linkedOrganisationId)) {
            emitRestrictedClientHit(
              `enq:${enq.id}`,
              isExact,
            );
            continue;
          }
          const matchId = `match-client-enq-other-${party.id}-${enq.id}`;
          const whereFound = `Other party on Enquiry ${enq.reference} (${enq.summary})`;
          const fallbackKey = `${lower}__${matchedOther.toLowerCase()}__${whereFound.toLowerCase()}`;
          pushMatch(
            {
              id: matchId,
              partyId: party.id,
              partyName: party.name,
              matchedRecordId: enq.id,
              matchedRecordName: matchedOther,
              matchedRecordType: party.entityType,
              strength: isExact ? 'Exact' : 'Close',
              whereFound,
              matterId: null,
              matterNumber: enq.reference,
              responsiblePartnerId: ownerId,
              responsiblePartnerName: ownerName,
              dateLabel,
              matchedOn: isExact
                ? 'Prospective client named as other party on enquiry'
                : 'Similar name to other party on enquiry',
              disposition: null,
              note: '',
            },
            fallbackKey,
          );
        }
      }
      continue;
    }

    for (const enq of deps.enquiries) {
      if (enq.anonymisedAt) continue;
      if (input.sourceEnquiryId && enq.id === input.sourceEnquiryId) continue;
      const callerName = [enq.firstName, enq.lastName].filter(Boolean).join(' ').trim();
      const callerLower = callerName.toLowerCase();
      const behalfName = (enq.callingOnBehalfOf || '').trim();
      const behalfLower = behalfName.toLowerCase();
      const enqEmailLower = (enq.email || '').trim().toLowerCase();
      const ownerPerson = personById.get(
        (enq.assignedToId ?? enq.takenById ?? enq.createdById) || '',
      );
      const ownerName = ownerPerson ? personDisplayName(ownerPerson) : '';
      const ownerId =
        ownerPerson?.id ?? enq.assignedToId ?? enq.takenById ?? enq.createdById ?? null;
      const dateLabel = formatDate(enq.receivedAt || enq.createdAt) || '';

      const callerHit =
        (enq.linkedPersonId ? matchesRecordOrName(enq.linkedPersonId, callerName) : null) ??
        (matchNameCandidates(callerLower ? [callerLower] : [], []) ?? { matched: false, exact: false, via: 'name' as const });
      const callerEmailMatched = Boolean(enqEmailLower && queryEmailsLower.has(enqEmailLower));
      const callerMatched = callerHit.matched || callerEmailMatched;

      const behalfHit =
        !callerMatched &&
        ((enq.linkedOrganisationId ? matchesRecordOrName(enq.linkedOrganisationId, behalfName) : null) ??
          (matchNameCandidates(behalfLower ? [behalfLower] : [], []) ?? { matched: false, exact: false, via: 'name' as const }));
      const behalfMatched = !callerMatched && Boolean(behalfHit && behalfHit.matched);

      const enqOtherEntries =
        !callerMatched && !behalfMatched
          ? (enq.otherPartiesNamed ?? '')
              .split(/[,;/\n]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const matchedOther =
        !callerMatched && !behalfMatched
          ? enqOtherEntries.find((op) => queryTermsLower.some((q) => namesMatch(op.toLowerCase(), q)))
          : undefined;

      if (!callerMatched && !behalfMatched && !matchedOther) continue;

      if (!deps.canViewEnquiry(enq)) {
        const isExact =
          (callerMatched && (callerHit.exact || callerEmailMatched)) ||
          (behalfMatched && Boolean(behalfHit && behalfHit.exact)) ||
          (matchedOther !== undefined && queryTermsLower.includes(matchedOther.toLowerCase()));
        emitRestrictedEnquiryHit(isExact);
        continue;
      }

      if (!isClientVisible(enq.linkedPersonId) || !isClientVisible(enq.linkedOrganisationId)) {
        const isExact =
          (callerMatched && (callerHit.exact || callerEmailMatched)) ||
          (behalfMatched && Boolean(behalfHit && behalfHit.exact)) ||
          (matchedOther !== undefined && queryTermsLower.includes(matchedOther.toLowerCase()));
        emitRestrictedClientHit(`enq:${enq.id}`, isExact);
        continue;
      }

      if (callerMatched) {
        const isExact = callerHit.exact || callerEmailMatched;
        const matchId = `match-${party.id}-${enq.id}-caller`;
        const whereFound = `Enquirer on ${enq.reference} (${enq.summary})`;
        const fallbackKey = `${lower}__${callerLower || enqEmailLower}__${whereFound.toLowerCase()}`;
        pushMatch(
          {
            id: matchId,
            partyId: party.id,
            partyName: party.name,
            matchedRecordId: enq.linkedPersonId ?? enq.id,
            matchedRecordName: callerName || enqEmailLower,
            matchedRecordType: 'person',
            strength: isExact ? 'Exact' : 'Close',
            whereFound,
            matterId: null,
            matterNumber: enq.reference,
            responsiblePartnerId: ownerId,
            responsiblePartnerName: ownerName,
            dateLabel,
            matchedOn: callerEmailMatched
              ? 'Email match on enquiry'
              : isExact
                ? 'Exact enquirer name on enquiry'
                : 'Similar enquirer name on enquiry',
            disposition: null,
            note: '',
          },
          fallbackKey,
        );
      } else if (behalfMatched) {
        const isExact = Boolean(behalfHit && behalfHit.exact);
        const matchId = `match-${party.id}-${enq.id}-behalf`;
        const whereFound = `Prospective client on ${enq.reference} (${enq.summary})`;
        const fallbackKey = `${lower}__${behalfLower}__${whereFound.toLowerCase()}`;
        pushMatch(
          {
            id: matchId,
            partyId: party.id,
            partyName: party.name,
            matchedRecordId: enq.linkedOrganisationId ?? enq.id,
            matchedRecordName: behalfName,
            matchedRecordType: 'organisation',
            strength: isExact ? 'Exact' : 'Close',
            whereFound,
            matterId: null,
            matterNumber: enq.reference,
            responsiblePartnerId: ownerId,
            responsiblePartnerName: ownerName,
            dateLabel,
            matchedOn: isExact
              ? 'Exact organisation name on enquiry'
              : 'Similar organisation name on enquiry',
            disposition: null,
            note: '',
          },
          fallbackKey,
        );
      } else if (matchedOther) {
        const isExact = queryTermsLower.includes(matchedOther.toLowerCase());
        const matchId = `match-${party.id}-${enq.id}-other`;
        const whereFound = `Other party on ${enq.reference} (${enq.summary})`;
        const fallbackKey = `${lower}__${matchedOther.toLowerCase()}__${whereFound.toLowerCase()}`;
        pushMatch(
          {
            id: matchId,
            partyId: party.id,
            partyName: party.name,
            matchedRecordId: enq.id,
            matchedRecordName: matchedOther,
            matchedRecordType: party.entityType,
            strength: isExact ? 'Exact' : 'Close',
            whereFound,
            matterId: null,
            matterNumber: enq.reference,
            responsiblePartnerId: ownerId,
            responsiblePartnerName: ownerName,
            dateLabel,
            matchedOn: isExact
              ? 'Exact other party name on enquiry'
              : 'Similar other party name on enquiry',
            disposition: null,
            note: '',
          },
          fallbackKey,
        );
      }
    }

    // 3. Check standalone people and organisations (including secondary emails, otherNames, company numbers)
    for (const matchedPerson of deps.people) {
      if (matchedPerson.demo || matchedPerson.mergedIntoId) continue;
      const pHit = matchesPerson(matchedPerson);
      if (!pHit.matched) continue;
      if (!canViewPerson(matchedPerson)) {
        emitRestrictedClientHit(`person:${matchedPerson.id}`, pHit.exact);
        continue;
      }
      if (
        generated.some(
          (g) => g.partyId === party.id && g.matchedRecordId === matchedPerson.id,
        )
      ) {
        continue;
      }
      const pDisplay = personDisplayName(matchedPerson);
      const ownerPerson = personById.get(
        (matchedPerson.relationshipOwnerId || matchedPerson.recordOwnerId) || '',
      );
      const ownerName = ownerPerson ? personDisplayName(ownerPerson) : '';
      const ownerId =
        ownerPerson?.id ??
        matchedPerson.relationshipOwnerId ??
        matchedPerson.recordOwnerId ??
        null;
      const dateLabel =
        formatDate(matchedPerson.firstKnownAt || matchedPerson.createdAt) || '';
      const matchId = `match-${party.id}-${matchedPerson.id}`;
      const whereFound = matchedPerson.isEmployee
        ? `Employee record (${matchedPerson.jobTitle || 'Staff'})`
        : 'Person directory record';
      const fallbackKey = `${lower}__${pDisplay.toLowerCase()}__${whereFound.toLowerCase()}`;
      pushMatch(
        {
          id: matchId,
          partyId: party.id,
          partyName: party.name,
          matchedRecordId: matchedPerson.id,
          matchedRecordName: pDisplay,
          matchedRecordType: 'person',
          strength: pHit.exact ? 'Exact' : 'Close',
          whereFound,
          matterId: null,
          matterNumber: null,
          responsiblePartnerId: ownerId,
          responsiblePartnerName: ownerName,
          dateLabel,
          matchedOn:
            pHit.via === 'email'
              ? 'Email match in People directory'
              : pHit.via === 'other_name'
                ? 'Former/other name match in People directory'
                : pHit.exact
                  ? 'Exact name match in People directory'
                  : 'Partial name match in People directory',
          disposition: null,
          note: '',
        },
        fallbackKey,
      );
    }

    for (const matchedOrg of deps.organisations) {
      if (matchedOrg.mergedIntoId) continue;
      const oHit = matchesOrg(matchedOrg);
      if (!oHit.matched) continue;
      if (!canViewOrganisation(matchedOrg)) {
        emitRestrictedClientHit(`org:${matchedOrg.id}`, oHit.exact);
        continue;
      }
      if (
        generated.some(
          (g) => g.partyId === party.id && g.matchedRecordId === matchedOrg.id,
        )
      ) {
        continue;
      }
      const ownerPerson = personById.get(
        (matchedOrg.relationshipPartnerId || matchedOrg.recordOwnerId) || '',
      );
      const ownerName = ownerPerson ? personDisplayName(ownerPerson) : '';
      const ownerId =
        ownerPerson?.id ??
        matchedOrg.relationshipPartnerId ??
        matchedOrg.recordOwnerId ??
        null;
      const dateLabel =
        formatDate(matchedOrg.relationshipStartedAt || matchedOrg.createdAt) || '';
      const matchId = `match-${party.id}-${matchedOrg.id}`;
      const whereFound = 'Organisation directory record';
      const fallbackKey = `${lower}__${matchedOrg.legalName.toLowerCase()}__${whereFound.toLowerCase()}`;
      pushMatch(
        {
          id: matchId,
          partyId: party.id,
          partyName: party.name,
          matchedRecordId: matchedOrg.id,
          matchedRecordName: matchedOrg.legalName,
          matchedRecordType: 'organisation',
          strength: oHit.exact ? 'Exact' : 'Close',
          whereFound,
          matterId: null,
          matterNumber: null,
          responsiblePartnerId: ownerId,
          responsiblePartnerName: ownerName,
          dateLabel,
          matchedOn:
            oHit.via === 'email'
              ? 'Email match in Organisations directory'
              : oHit.via === 'company_number'
                ? 'Company number match in Organisations directory'
                : oHit.via === 'other_name'
                  ? 'Trading/other name match in Organisations directory'
                  : oHit.exact
                    ? 'Exact legal name in Organisations directory'
                    : 'Partial legal name in Organisations directory',
          disposition: null,
          note: '',
        },
        fallbackKey,
      );
    }
  }

  return generated;
}

function extractBarrierConditionFields(
  match: ConflictCheckMatch | undefined,
): Partial<
  Pick<
    ConflictCheckMatch,
    | 'barrierName'
    | 'barrierApprovedByPersonId'
    | 'barrierAllowPersonIds'
    | 'barrierDenyPersonIds'
    | 'barrierTargets'
  >
> {
  if (
    !match ||
    match.reviewerDecision !== 'approve_with_conditions' ||
    match.reviewerConditionType !== 'information_barrier'
  ) {
    return {};
  }
  return {
    ...(match.barrierName !== undefined ? { barrierName: match.barrierName } : {}),
    ...(match.barrierApprovedByPersonId !== undefined
      ? { barrierApprovedByPersonId: match.barrierApprovedByPersonId }
      : {}),
    ...(Array.isArray(match.barrierAllowPersonIds)
      ? { barrierAllowPersonIds: [...match.barrierAllowPersonIds] }
      : {}),
    ...(Array.isArray(match.barrierDenyPersonIds)
      ? { barrierDenyPersonIds: [...match.barrierDenyPersonIds] }
      : {}),
    ...(Array.isArray(match.barrierTargets)
      ? { barrierTargets: match.barrierTargets.map((t) => ({ ...t })) }
      : {}),
  };
}

function restrictedDecisionRestrictivenessRank(
  decision: ConflictCheckMatch['reviewerDecision'],
): number {
  if (decision === 'decline') return 3;
  if (!decision) return 2;
  if (decision === 'approve_with_conditions') return 1;
  return 0;
}

function pickMoreRestrictiveMatch(
  existing: ConflictCheckMatch | undefined,
  candidate: ConflictCheckMatch | undefined,
): ConflictCheckMatch | undefined {
  if (!existing) return candidate;
  if (!candidate) return existing;
  return restrictedDecisionRestrictivenessRank(candidate.reviewerDecision) >
    restrictedDecisionRestrictivenessRank(existing.reviewerDecision)
    ? candidate
    : existing;
}

function submittedDecisionRestrictivenessRank(
  decision: ConflictCheckMatch['reviewerDecision'],
): number {
  if (decision === 'decline') return 3;
  if (decision === 'approve_with_conditions') return 2;
  if (decision === 'approve') return 1;
  return 0; // undecided never overrides an explicit reviewer decision
}

function pickMoreRestrictiveSubmittedDecision(
  existing: ConflictCheckMatch | undefined,
  candidate: ConflictCheckMatch | undefined,
): ConflictCheckMatch | undefined {
  if (!existing) return candidate;
  if (!candidate) return existing;
  return submittedDecisionRestrictivenessRank(candidate.reviewerDecision) >
    submittedDecisionRestrictivenessRank(existing.reviewerDecision)
    ? candidate
    : existing;
}

/**
 * Reconciles server-computed conflict matches with client-submitted and previously stored matches:
 * - Server-computed matches are authoritative and cannot be omitted by the client.
 * - Restricted matches (`restricted: true`) always keep `disposition: 'potential_conflict'` and redacted fields.
 * - Reviewer fields (`reviewerDecision`, `reviewerConditionType`, `reviewerNote`, and `barrier*` metadata)
 *   are accepted from `submittedMatches` only when `canReviewConditions` (`risk:view`) is true; otherwise only
 *   pre-existing reviewer decisions from `existingStoredMatches` are preserved.
 */
export function reconcileServerConflictMatches(params: {
  serverMatches: ConflictCheckMatch[];
  submittedMatches?: ConflictCheckMatch[];
  existingStoredMatches?: ConflictCheckMatch[];
  canReviewConditions: boolean;
  reviewerUserId?: string | null;
  reviewerDisplayName?: string | null;
  reviewedAtIso?: string | null;
}): ConflictCheckMatch[] {
  const restrictedStrictKey = (m: Pick<ConflictCheckMatch, 'partyId' | 'partyName' | 'matchedRecordName'>) =>
    `${m.partyId}__${m.partyName.trim().toLowerCase()}__${(m.matchedRecordName || '').trim().toLowerCase()}`;
  const restrictedLooseKey = (m: Pick<ConflictCheckMatch, 'partyId' | 'matchedRecordName'>) =>
    `${m.partyId}__${(m.matchedRecordName || '').trim().toLowerCase()}`;

  const storedById = new Map<string, ConflictCheckMatch>();
  const storedRestrictedByStrictKey = new Map<string, ConflictCheckMatch>();
  const storedRestrictedByLooseKey = new Map<string, ConflictCheckMatch>();
  for (const sm of params.existingStoredMatches ?? []) {
    storedById.set(sm.id, sm);
    if (sm.restricted) {
      const strictK = restrictedStrictKey(sm);
      const looseK = restrictedLooseKey(sm);
      storedRestrictedByStrictKey.set(
        strictK,
        pickMoreRestrictiveMatch(storedRestrictedByStrictKey.get(strictK), sm)!,
      );
      storedRestrictedByLooseKey.set(
        looseK,
        pickMoreRestrictiveMatch(storedRestrictedByLooseKey.get(looseK), sm)!,
      );
    }
  }
  const submittedById = new Map<string, ConflictCheckMatch>();
  const submittedRestrictedByStrictKey = new Map<string, ConflictCheckMatch>();
  const submittedRestrictedByLooseKey = new Map<string, ConflictCheckMatch>();
  for (const sub of params.submittedMatches ?? []) {
    submittedById.set(sub.id, sub);
    if (sub.restricted) {
      const strictK = restrictedStrictKey(sub);
      const looseK = restrictedLooseKey(sub);
      submittedRestrictedByStrictKey.set(
        strictK,
        pickMoreRestrictiveSubmittedDecision(submittedRestrictedByStrictKey.get(strictK), sub)!,
      );
      submittedRestrictedByLooseKey.set(
        looseK,
        pickMoreRestrictiveSubmittedDecision(submittedRestrictedByLooseKey.get(looseK), sub)!,
      );
    }
  }

  const clearBarrierConditionFields = (match: ConflictCheckMatch) => {
    delete match.barrierName;
    delete match.barrierApprovedByPersonId;
    delete match.barrierAllowPersonIds;
    delete match.barrierDenyPersonIds;
    delete match.barrierTargets;
  };

  const seenRestrictedKeys = new Set<string>();
  const reconciled: ConflictCheckMatch[] = params.serverMatches.map((m) => {
    const priorById = storedById.get(m.id);
    const prior = m.restricted
      ? pickMoreRestrictiveMatch(
          pickMoreRestrictiveMatch(
            priorById,
            storedRestrictedByStrictKey.get(restrictedStrictKey(m)),
          ),
          storedRestrictedByLooseKey.get(restrictedLooseKey(m)),
        )
      : priorById;
    const submittedByMatchId = submittedById.get(m.id);
    const submitted = m.restricted
      ? pickMoreRestrictiveSubmittedDecision(
          pickMoreRestrictiveSubmittedDecision(
            submittedByMatchId,
            submittedRestrictedByStrictKey.get(restrictedStrictKey(m)),
          ),
          submittedRestrictedByLooseKey.get(restrictedLooseKey(m)),
        )
      : undefined;
    const stableRestrictedId = prior?.id ?? (params.canReviewConditions ? submitted?.id : undefined) ?? m.id;
    const fixed: ConflictCheckMatch = m.restricted
      ? {
          ...m,
          id: stableRestrictedId,
          matchedRecordId: '',
          matchedRecordName: m.matchedRecordName || 'Match on a restricted matter',
          matchedRecordType: 'matter',
          whereFound: m.whereFound || 'Restricted matter: refer to Risk',
          matterId: null,
          matterNumber: null,
          responsiblePartnerId: null,
          responsiblePartnerName: '',
          dateLabel: '',
          matchedOn: m.matchedOn || 'Restricted matter: refer to Risk',
          restricted: true,
          disposition: 'potential_conflict',
        }
      : { ...m };

    if (fixed.restricted) {
      seenRestrictedKeys.add(restrictedStrictKey(fixed));
      seenRestrictedKeys.add(restrictedLooseKey(fixed));
    }

    if (!params.canReviewConditions) {
      clearBarrierConditionFields(fixed);
      if (prior?.reviewerDecision) {
        fixed.reviewerDecision = prior.reviewerDecision;
        fixed.reviewerConditionType = prior.reviewerConditionType ?? null;
        fixed.reviewerNote = prior.reviewerNote;
        fixed.reviewedById = prior.reviewedById ?? null;
        fixed.reviewedByName = prior.reviewedByName ?? null;
        fixed.reviewedAt = prior.reviewedAt ?? null;
        Object.assign(fixed, extractBarrierConditionFields(prior));
      } else {
        delete fixed.reviewerDecision;
        delete fixed.reviewerConditionType;
        delete fixed.reviewerNote;
        delete fixed.reviewedById;
        delete fixed.reviewedByName;
        delete fixed.reviewedAt;
      }
    } else if (fixed.restricted && submitted?.reviewerDecision) {
      fixed.reviewerDecision = submitted.reviewerDecision;
      fixed.reviewerConditionType =
        submitted.reviewerDecision === 'approve_with_conditions'
          ? submitted.reviewerConditionType ?? 'consent_obtained'
          : null;
      fixed.reviewerNote = submitted.reviewerNote;
      fixed.reviewedById = params.reviewerUserId ?? submitted.reviewedById ?? null;
      fixed.reviewedByName = params.reviewerDisplayName ?? submitted.reviewedByName ?? null;
      fixed.reviewedAt = params.reviewedAtIso ?? submitted.reviewedAt ?? null;
      Object.assign(fixed, extractBarrierConditionFields(submitted));
    }
    return fixed;
  });

  const seenIds = new Set(reconciled.map((m) => m.id));
  for (const sub of params.submittedMatches ?? []) {
    if (seenIds.has(sub.id)) continue;
    if (
      sub.restricted &&
      (seenRestrictedKeys.has(restrictedStrictKey(sub)) ||
        seenRestrictedKeys.has(restrictedLooseKey(sub)))
    ) {
      continue;
    }
    const prior = sub.restricted
      ? pickMoreRestrictiveMatch(
          pickMoreRestrictiveMatch(
            storedById.get(sub.id),
            storedRestrictedByStrictKey.get(restrictedStrictKey(sub)),
          ),
          storedRestrictedByLooseKey.get(restrictedLooseKey(sub)),
        )
      : storedById.get(sub.id);
    if (!prior && !params.canReviewConditions) {
      continue;
    }
    seenIds.add(sub.id);
    if (sub.restricted) {
      seenRestrictedKeys.add(restrictedStrictKey(sub));
      seenRestrictedKeys.add(restrictedLooseKey(sub));
    }
    const effectiveSubmitted = sub.restricted
      ? pickMoreRestrictiveSubmittedDecision(
          pickMoreRestrictiveSubmittedDecision(
            sub,
            submittedRestrictedByStrictKey.get(restrictedStrictKey(sub)),
          ),
          submittedRestrictedByLooseKey.get(restrictedLooseKey(sub)),
        ) ?? sub
      : sub;
    const extra: ConflictCheckMatch = {
      ...sub,
      barrierName: undefined,
      barrierApprovedByPersonId: undefined,
      barrierAllowPersonIds: undefined,
      barrierDenyPersonIds: undefined,
      barrierTargets: undefined,
      ...(params.canReviewConditions && effectiveSubmitted.reviewerDecision
        ? {
            reviewerDecision: effectiveSubmitted.reviewerDecision,
            reviewerConditionType:
              effectiveSubmitted.reviewerDecision === 'approve_with_conditions'
                ? effectiveSubmitted.reviewerConditionType ?? 'consent_obtained'
                : null,
            reviewerNote: effectiveSubmitted.reviewerNote,
            reviewedById: params.reviewerUserId ?? effectiveSubmitted.reviewedById ?? null,
            reviewedByName: params.reviewerDisplayName ?? effectiveSubmitted.reviewedByName ?? null,
            reviewedAt: params.reviewedAtIso ?? effectiveSubmitted.reviewedAt ?? null,
            ...extractBarrierConditionFields(effectiveSubmitted),
          }
        : prior?.reviewerDecision
          ? {
              reviewerDecision: prior.reviewerDecision,
              reviewerConditionType: prior.reviewerConditionType ?? null,
              reviewerNote: prior.reviewerNote,
              reviewedById: prior.reviewedById ?? null,
              reviewedByName: prior.reviewedByName ?? null,
              reviewedAt: prior.reviewedAt ?? null,
              ...extractBarrierConditionFields(prior),
            }
          : {
              reviewerDecision: undefined,
              reviewerConditionType: undefined,
              reviewerNote: undefined,
              reviewedById: undefined,
              reviewedByName: undefined,
              reviewedAt: undefined,
            }),
    };
    reconciled.push(extra);
  }

  return reconciled;
}

export function hasUnapprovedRestrictedMatches(
  matches: readonly ConflictCheckMatch[],
  approvedIds: Iterable<string> | undefined | null,
): boolean {
  const approved = new Set(approvedIds ?? []);
  return matches.some((m) => m.restricted && !approved.has(m.id));
}

/**
 * Normalises a list of non-blocking conflict warnings returned by `prepareEnquiryConversion`
 * or `prepareQuoteConversionRecord`, stripping blanks and duplicates.
 */
export function normaliseConversionConflictWarnings(
  conflictWarnings: readonly string[] | string | undefined | null,
): string[] {
  if (!conflictWarnings) return [];
  const rawList = Array.isArray(conflictWarnings)
    ? conflictWarnings
    : [conflictWarnings];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Turns non-blocking conversion `conflictWarnings` into a single plain-English notice string
 * for toast notifications and the new-matter conversion warning banner (R311).
 * Returns `null` when there are no warnings.
 */
export function formatConversionConflictWarningsNotice(
  conflictWarnings: readonly string[] | string | undefined | null,
): string | null {
  const warnings = normaliseConversionConflictWarnings(conflictWarnings);
  if (warnings.length === 0) return null;
  return `Conflict warning: ${warnings.join(' · ')}`;
}

