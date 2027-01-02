import { notFound } from 'next/navigation';
import { QuoteDetailClient } from '@/components/QuoteDetailClient';
import { buildRouteReturnTo } from '@/domain/authReturnTo';
import { firstSearchParamValue } from '@/domain/correspondenceLabels';
import { loadQuoteDetailPageData, withOptionalPageActor } from '@/server/pageLoaders';
import { recordRecentlyViewed } from '@/server/services';

export const dynamic = 'force-dynamic';

export default async function QuoteDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    action?: string | string[];
    tab?: string | string[];
    entry?: string | string[];
  }>;
}) {
  const { id } = await params;
  const rawSp = await searchParams;
  const actionParam = firstSearchParamValue(rawSp.action);
  const tabParam = firstSearchParamValue(rawSp.tab);
  const entryParam = firstSearchParamValue(rawSp.entry);
  const sp = { action: actionParam, tab: tabParam, entry: entryParam };
  return withOptionalPageActor(async (actor) => {
    const data = await loadQuoteDetailPageData(actor.personId, id, {
      highlightEntryId: entryParam,
    });
    if (!data) notFound();

    const { shell, quote } = data;
    await recordRecentlyViewed(actor.personId, quote.id);

    return (
      <QuoteDetailClient
        quote={quote}
        initialResolvedRates={data.initialResolvedRates}
        enquiries={data.enquiries}
        matters={data.matters}
        people={data.people}
        organisations={data.organisations}
        links={data.links}
        values={shell.values}
        orgStructure={shell.orgStructure}
        currentUserId={shell.currentUserId}
        tenantId={shell.tenantId}
        tenantVatRatePercent={shell.store.matterCostsConfig.vatRatePercent}
        workTypesConfig={shell.store.workTypesConfig}
        firmFeeArrangementCaps={shell.store.matterCostsConfig.feeArrangementCaps}
        initialAction={actionParam ?? null}
        initialTab={tabParam ?? null}
        quoteChases={data.quoteChases}
        emailProviderDisabled={data.emailProviderDisabled}
        correspondenceEntries={data.correspondenceEntries}
        correspondenceHasMore={data.correspondenceHasMore}
        canDownloadCorrespondenceAttachments={data.canDownloadCorrespondenceAttachments}
        canLogCorrespondence={data.canLogCorrespondence}
        canEditCorrespondence={data.canEditCorrespondence}
        allowedCorrespondenceCategories={data.allowedCorrespondenceCategories}
        maxCorrespondenceAttachmentBytes={data.maxCorrespondenceAttachmentBytes}
      />
    );
  }, buildRouteReturnTo(`/quotes/${encodeURIComponent(id)}`, sp));
}
