// Shared RBAC test helpers extracted verbatim from core/tests/rbac.test.ts (S2-03).
import { loadAndValidateTenantConfig, type TenantConfiguration } from '../src/index';
import notALawFirmBaseConfig from '../../client-not-a-law-firm/config/base.json';
import { auditEntriesWrittenSince } from '../../src/server/testSupport/auditTestSupport';
import type { Person } from '../../src/domain/types';

export function makeBaseTenantConfig(tenantId = 'tenant-alpha'): TenantConfiguration {
  return loadAndValidateTenantConfig({
    ...(notALawFirmBaseConfig as Record<string, unknown>),
    tenantId,
  });
}

export function makeTestPerson(overrides: Partial<Person> = {}): Person {
  return {
    id: 'P-TEST-01',
    recordType: 'person',
    recordOwnerId: 'P-000001',
    recordStatusId: 'person_record_status.active',
    createdById: 'P-000001',
    createdAt: '2026-01-01T00:00:00Z',
    updatedById: 'P-000001',
    updatedAt: '2026-01-01T00:00:00Z',
    sourceId: 'data_source.manual_entry',
    lastVerifiedAt: '2026-01-01',
    tags: [],
    duplicateStatusId: 'duplicate_status.none',
    notDuplicateOf: [],
    possibleMatchIds: [],
    mergedIntoId: null,
    lastInteractionAt: null,
    customFields: {},
    titleId: null,
    firstName: 'Test',
    middleNames: '',
    surname: 'Employee',
    preferredName: '',
    dateOfBirth: '1990-01-01',
    otherNames: [],
    jobTitle: 'Solicitor',
    emails: [
      {
        id: 'em-1',
        typeId: null,
        address: 'test@notalawfirm.example',
        isPrimary: true,
      },
    ],
    phones: [],
    preferredContactMethodId: null,
    preferredLanguageId: 'language.english',
    addresses: [],
    website: '',
    relationshipOwnerId: 'P-000001',
    relationshipStatusId: 'relationship_status.active',
    relationshipStandingId: null,
    relationshipRoleIds: [],
    originId: null,
    firstKnownAt: '2026-01-01',
    engagementLevelId: null,
    interests: '',
    relationshipNotes: '',
    marketingConsentId: 'marketing_consent.not_asked',
    consentRecord: '',
    verificationStatusId: 'verification_status.not_required',
    verifiedAt: null,
    verificationMethodId: null,
    verificationReviewerId: null,
    riskReferences: '',
    isEmployee: true,
    employeeRoleId: 'employee_role.fee_earner',
    departmentId: 'DEPT-CORP',
    roles: ['fee_earner'],
    createdFromEnquiryId: null,
    ...overrides,
  };
}


export function createRbacAuditTracker() {
  let rbacAuditMark = 0;
  return {
    reset() {
      rbacAuditMark = Date.now();
    },
    auditSinceTestStart: () => auditEntriesWrittenSince(rbacAuditMark),
    auditSinceIds: (at: string) => Date.parse(at) >= rbacAuditMark,
  };
}
