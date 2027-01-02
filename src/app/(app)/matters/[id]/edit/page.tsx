import React from 'react';
import { notFound } from 'next/navigation';
import { MatterFormClient } from '@/components/MatterFormClient';
import { loadMatterFormPageData, withOptionalPageActor } from '@/server/pageLoaders';

export const dynamic = 'force-dynamic';

export default async function EditMatterPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return withOptionalPageActor(async (actor) => {
    const data = await loadMatterFormPageData(actor.personId, { editId: id });
    if (!data || !data.existing) notFound();
    const { shell } = data;

    return (
      <MatterFormClient
        existing={data.existing}
        initialEnquiry={data.initialEnquiry}
        initialQuote={data.initialQuote}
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
        canViewCdd={shell.currentUserPermissions.includes('cdd:view')}
        canSignOffCosts={data.canSignOffCosts}
        canManageMatterRateOverrides={shell.currentUserPermissions.some((p) =>
          ['matter:costs:sign_off', 'finance:credit_control', 'admin:access'].includes(
            p,
          ),
        )}
        initialSignOffEstimateGbp={data.initialSignOffEstimateGbp}
        approvableEstimateRevision={data.approvableEstimateRevision}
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
        matterOpenBlockersBanner={data.matterOpenBlockersBanner}
        teams={shell.teams}
      />
    );
  }, `/matters/${encodeURIComponent(id)}/edit`);
}
