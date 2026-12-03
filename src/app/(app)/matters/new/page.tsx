import React from 'react';
import { MatterFormClient } from '@/components/MatterFormClient';
import { buildRouteReturnTo } from '@/domain/authReturnTo';
import { loadMatterFormPageData, withOptionalPageActor } from '@/server/pageLoaders';

export const dynamic = 'force-dynamic';

export default async function NewMatterPage({
  searchParams,
}: {
  searchParams: Promise<{
    clientId?: string;
    subcategory?: string;
    enquiryId?: string;
    fromEnquiry?: string;
    quoteId?: string;
    instructingContactId?: string;
    draftId?: string;
  }>;
}) {
  const params = await searchParams;
  return withOptionalPageActor(async (actor) => {
    const data = await loadMatterFormPageData(actor.personId, params);
    if (!data) return null;
    const { shell } = data;

    return (
      <MatterFormClient
        existing={data.existing}
        isReopenedDraft={data.isReopenedDraft}
        initialClientId={params.clientId ?? null}
        initialSubcategoryName={params.subcategory ?? null}
        initialEnquiry={data.initialEnquiry}
        initialQuote={data.initialQuote}
        initialInstructingContactId={params.instructingContactId ?? null}
        initialConflictWarnings={data.initialConflictWarnings}
        initialResolvedRates={data.initialResolvedRates}
        initialMatterRateOverrides={data.initialMatterRateOverrides}
        activeViewingRole={shell.activeViewingRole}
        people={data.people}
        organisations={data.organisations}
        links={data.links}
        matters={data.clientMatters}
        initialCddSummaries={data.initialCddSummaries}
        enquiries={data.initialEnquiry ? [data.initialEnquiry] : []}
        lists={shell.lists}
        values={shell.values}
        customFields={shell.customFields}
        employees={shell.employees}
        currentUser={shell.currentUser}
        effectiveWorkPerson={shell.effectiveWorkPerson}
        supervisingPartnerByEmployeeId={shell.supervisingPartnerByEmployeeId}
        orgStructure={shell.orgStructure}
        workTypesConfig={shell.store.workTypesConfig}
        matterPartyTaxonomy={shell.store.matterPartyTaxonomy}
        matterCostsConfig={shell.store.matterCostsConfig}
        canReassignOwnership={shell.currentUserPermissions.includes(
          'matter:reassign_ownership',
        )}
        canViewCdd={
          shell.currentUserPermissions.includes('cdd:view') &&
          !Object.values(data.initialCddSummaries).some((s) => s.visible === false)
        }
        canSignOffCosts={
          data.existing
            ? data.canSignOffCosts
            : shell.currentUserPermissions.includes('matter:costs:sign_off')
        }
        canManageMatterRateOverrides={shell.currentUserPermissions.some((p) =>
          ['matter:costs:sign_off', 'finance:credit_control', 'admin:access'].includes(
            p,
          ),
        )}
        initialSignOffEstimateGbp={data.initialSignOffEstimateGbp}
        suggestedMatterGovernanceAssignees={data.suggestedMatterGovernanceAssignees}
        eligibleBarrierApprovers={data.eligibleBarrierApprovers}
        canManageBarriers={shell.currentUserPermissions.includes('barrier:manage')}
        enableAiMatterExtraction={shell.enableAiMatterExtraction}
        aiProviderChoice={shell.aiProviderChoice}
        enableMatterCostsGovernance={shell.enableMatterCostsGovernance}
        tenantId={shell.tenantId}
        keyDatesConfig={shell.keyDatesConfig}
        keyDates={data.keyDates}
        keyDateNotApplicable={data.keyDateNotApplicable}
        keyDateReminderStates={data.keyDateReminderStates}
        keyDateCalendarSyncs={data.keyDateCalendarSyncs}
        userKeyDatePermissions={shell.currentUserKeyDatePermissions}
        canVerifyByKeyDateId={data.canVerifyByKeyDateId}
        teams={shell.teams}
      />
    );
  }, buildRouteReturnTo('/matters/new', params));
}
