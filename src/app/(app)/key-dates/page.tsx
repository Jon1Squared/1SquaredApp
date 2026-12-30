import { KeyDatesDiaryWorkspace } from '@/components/KeyDatesDiaryWorkspace';
import { buildRouteReturnTo } from '@/domain/authReturnTo';
import type { KeyDateExceptionKind } from '@/domain/keyDates.types';
import { parseKeyDateMultiParam } from '@/domain/keyDateUrlParams';
import { loadKeyDatesPageData, withOptionalPageActor } from '@/server/pageLoaders';

export const dynamic = 'force-dynamic';

function parseCsvParam(val?: string): string[] | undefined {
  if (!val || !val.trim()) return undefined;
  const parts = val
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.length > 0 ? parts : undefined;
}

export default async function KeyDatesPage({
  searchParams,
}: {
  searchParams: Promise<{
    tab?: string;
    view?: string;
    month?: string;
    week?: string;
    teams?: string;
    from?: string;
    to?: string;
    categories?: string;
    statuses?: string;
    criticalOnly?: string;
    awaitingVerificationOnly?: string;
    overdueOnly?: string;
    page?: string;
    excTeams?: string;
    excKinds?: string;
  }>;
}) {
  const sp = await searchParams;
  const parsedPage = sp.page ? Number.parseInt(sp.page, 10) : undefined;
  const safePage =
    parsedPage !== undefined && Number.isFinite(parsedPage) && parsedPage > 0
      ? parsedPage
      : undefined;
  const view =
    sp.view === 'month' || sp.view === 'week' ? sp.view : 'list';
  const todayIso = new Date().toISOString().slice(0, 10);
  const parsedTeams = parseKeyDateMultiParam(sp.teams);
  const parsedStatuses = parseKeyDateMultiParam(sp.statuses);

  return withOptionalPageActor(async (actor) => {
    const data = await loadKeyDatesPageData(actor.personId, {
      view,
      month: sp.month,
      week: sp.week,
      teamIds: parsedTeams.mode === 'selected' ? parsedTeams.values : undefined,
      allTeams: parsedTeams.mode === 'all',
      from: sp.from,
      to: sp.to,
      categories: parseCsvParam(sp.categories),
      statuses: parsedStatuses.mode === 'selected' ? parsedStatuses.values : undefined,
      allStatuses: parsedStatuses.mode === 'all',
      criticalOnly: sp.criticalOnly === 'true',
      awaitingVerificationOnly: sp.awaitingVerificationOnly === 'true',
      overdueOnly: sp.overdueOnly === 'true',
      page: safePage,
      excTeamIds: parseCsvParam(sp.excTeams),
      excKinds: parseCsvParam(sp.excKinds) as KeyDateExceptionKind[] | undefined,
      todayIso,
    });
    const { shell } = data;

    return (
      <KeyDatesDiaryWorkspace
        currentUserId={shell.currentUserId}
        userPermissions={shell.currentUserKeyDatePermissions}
        keyDatesConfig={shell.keyDatesConfig}
        initialDiaryEntries={data.initialDiaryEntries}
        diaryPage={data.diaryPage}
        initialExceptions={data.initialExceptions}
        exceptionsPage={data.exceptionsPage}
        teams={shell.teams}
        userDefaultTeamIds={data.userDefaultTeamIds}
        matters={data.matters}
        enquiries={data.enquiries}
        people={data.people}
        todayIso={data.todayIso}
        initialTab={sp.tab === 'exceptions' ? 'exceptions' : 'diary'}
        initialView={data.activeView}
        initialMonth={data.activeMonth}
        initialWeekStart={data.activeWeekStart}
        initialTeamIds={data.effectiveTeamIds}
        initialFrom={data.effectiveFrom}
        initialTo={data.effectiveTo}
        initialCategories={parseCsvParam(sp.categories) ?? []}
        initialStatuses={data.effectiveStatuses}
        initialCriticalOnly={sp.criticalOnly === 'true'}
        initialAwaitingVerificationOnly={sp.awaitingVerificationOnly === 'true'}
        initialOverdueOnly={sp.overdueOnly === 'true'}
        initialExcTeamIds={parseCsvParam(sp.excTeams) ?? []}
        initialExcKinds={(parseCsvParam(sp.excKinds) ?? []) as KeyDateExceptionKind[]}
      />
    );
  }, buildRouteReturnTo('/key-dates', sp));
}
