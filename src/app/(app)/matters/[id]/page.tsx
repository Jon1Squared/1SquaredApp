import React from 'react';
import { notFound } from 'next/navigation';
import { MatterFormClient } from '@/components/MatterFormClient';
import { MatterProfileClient } from '@/components/MatterProfileClient';
import { buildRouteReturnTo } from '@/domain/authReturnTo';
import { firstSearchParamValue } from '@/domain/correspondenceLabels';
import { loadMatterDetailPageData, withOptionalPageActor } from '@/server/pageLoaders';
import { recordRecentlyViewed } from '@/server/services';

export const dynamic = 'force-dynamic';

export default async function MatterProfilePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{
    tab?: string | string[];
    entry?: string | string[];
    lifecycleWarning?: string | string[];
  }>;
}) {
  const { id } = await params;
  const rawSearch = searchParams ? await searchParams : {};
  const tabParam = firstSearchParamValue(rawSearch.tab);
  const entryParam = firstSearchParamValue(rawSearch.entry);
  const lifecycleWarningParam = firstSearchParamValue(rawSearch.lifecycleWarning);
  const search = { tab: tabParam, entry: entryParam, lifecycleWarning: lifecycleWarningParam };
  return withOptionalPageActor(async (actor) => {
    const data = await loadMatterDetailPageData(actor.personId, id, tabParam, {
      highlightEntryId: entryParam,
    });
    if (!data) notFound();

    await recordRecentlyViewed(actor.personId, data.matter.id);
    const { shell } = data;

    if (data.kind === 'form') {
      return (
        <MatterFormClient
          existing={data.matter}
          initialEnquiry={data.initialEnquiry}
          initialQuote={data.initialQuote}
          isReopenedDraft={data.isReopenedDraft}
          initialResolvedRates={data.initialResolvedRates}
          initialMatterRateOverrides={data.initialMatterRateOverrides}
          activeViewingRole={shell.activeViewingRole}
          people={data.people}
          organisations={data.organisations}
          links={data.links}
          matters={data.clientMatters}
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
          canViewCdd={data.canViewClientCdd}
          canSignOffCosts={data.canSignOffCosts}
          canManageMatterRateOverrides={data.canManageMatterRateOverrides}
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
          teams={shell.teams}
        />
      );
    }

    return (
      <MatterProfileClient
        matter={data.matter}
        initialTab={tabParam}
        people={data.people}
        organisations={data.organisations}
        values={shell.values}
        tasks={data.tasks}
        teams={shell.teams}
        enquiries={data.enquiries}
        quotes={data.quotes}
        currentUserId={shell.currentUserId}
        currentUserRole={shell.currentUserRole}
        currentUser={shell.currentUser}
        employees={shell.employees}
        keyDatesConfig={shell.keyDatesConfig}
        keyDates={data.keyDates}
        keyDateNotApplicable={data.keyDateNotApplicable}
        keyDateReminderStates={data.keyDateReminderStates}
        keyDateCalendarSyncs={data.keyDateCalendarSyncs}
        userKeyDatePermissions={shell.currentUserKeyDatePermissions}
        userPermissions={shell.currentUserPermissions}
        userRoles={shell.currentUserRoles}
        registersConfig={data.registersConfig}
        registerTypes={data.registerTypes}
        matterRegisterRecords={data.matterRegisterRecords}
        matterRegisterTransitions={data.matterRegisterTransitions}
        openingGateState={data.openingGateState}
        canViewClientCdd={data.canViewClientCdd}
        canVerifyByKeyDateId={data.canVerifyByKeyDateId}
        matterOpenBlockersBanner={data.matterOpenBlockersBanner}
        initialLifecycleWarning={
          lifecycleWarningParam === '1'
            ? 'The matter was saved, but the document folder permissions could not be updated automatically. An administrator can check the Document Store jobs.'
            : null
        }
        canTakeByTaskId={data.canTakeByTaskId}
        canViewFinance={shell.finance.canViewMatter}
        canViewFeeTerms={data.canViewFeeTerms}
        estimateHistory={data.estimateHistory}
        oneSquaredBudget={data.oneSquaredBudget}
        canLiftRestriction={shell.currentUserPermissions.includes(
          'matter:restriction:lift',
        )}
        canEditMatter={shell.currentUserPermissions.includes('matter:edit')}
        canReassignOwnership={shell.currentUserPermissions.includes(
          'matter:reassign_ownership',
        )}
        supervisingPartnerByEmployeeId={shell.supervisingPartnerByEmployeeId}
        matterHandovers={data.matterHandovers}
        pmsView={data.pmsView}
        engagementDispatches={data.engagementDispatches}
        engagementChases={data.engagementChases}
        signedEngagementDownloadUrl={data.signedEngagementDownloadUrl}
        moneyOnAccountSummary={data.moneyOnAccountSummary}
        moneyOnAccountRequests={data.moneyOnAccountRequests}
        moneyOnAccountReceipts={data.moneyOnAccountReceipts}
        moneyOnAccountChases={data.moneyOnAccountChases}
        unmatchedPmsClientReceipts={data.unmatchedPmsClientReceipts}
        moaReceiptDownloadUrls={data.moaReceiptDownloadUrls}
        moneyOnAccountAgreedPence={data.moneyOnAccountAgreedPence}
        moneyOnAccountBankConfigured={data.moneyOnAccountBankConfigured}
        canViewMoneyOnAccount={data.canViewMoneyOnAccount}
        canRequestMoneyOnAccount={data.canRequestMoneyOnAccount}
        canRecordMoneyOnAccountReceipt={data.canRecordMoneyOnAccountReceipt}
        canMatchPmsClientLedgerReceipt={data.canMatchPmsClientLedgerReceipt}
        emailProviderDisabled={data.emailProviderDisabled}
        correspondenceEntries={data.correspondenceEntries}
        correspondenceHasMore={data.correspondenceHasMore}
        canDownloadCorrespondenceAttachments={data.canDownloadCorrespondenceAttachments}
        canLogCorrespondence={data.canLogCorrespondence}
        canEditCorrespondence={data.canEditCorrespondence}
        allowedCorrespondenceCategories={data.allowedCorrespondenceCategories}
        maxCorrespondenceAttachmentBytes={data.maxCorrespondenceAttachmentBytes}
        firmName={shell.firm.name}
        notes={data.notes}
        audit={data.audit}
      />
    );
  }, buildRouteReturnTo(`/matters/${encodeURIComponent(id)}`, search));
}
