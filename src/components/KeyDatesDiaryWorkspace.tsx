'use client';

import React, { useMemo, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  exportKeyDateExceptionsReportAction,
  rejectProposedKeyDateAction,
  runKeyDateReminderSchedulerAction,
  verifyProposedKeyDateAction,
} from '@/app/actions';
import type { TeamDiaryEntry } from '@/domain/keyDateDiary';
import type {
  KeyDateCategory,
  KeyDateException,
  KeyDateExceptionKind,
  KeyDatePermission,
  KeyDatesConfig,
  KeyDateStatus,
} from '@/domain/keyDates.types';
import { personDisplayName } from '@/domain/names';
import type { Enquiry, Matter, Person, Team } from '@/domain/types';
import {
  KEY_DATE_FILTER_ALL,
  serializeKeyDateMultiParam,
} from '@/domain/keyDateUrlParams';
import { buildServerListUrl, DataListPagination } from './DataList';
import { StatusPill } from './SearchBox';
import { useToast } from './Toast';

export interface DiaryPaginationSummary {
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  truncated: boolean;
  overdueCount: number;
  outsideWindowBeforeCount: number;
  outsideWindowAfterCount: number;
  awaitingVerificationCount: number;
}

export interface ExceptionsPaginationSummary {
  totalCount: number;
  missingRequiredTotal: number;
  closedOpenDatesTotal: number;
  otherTotal: number;
  truncated: boolean;
}

interface KeyDatesDiaryWorkspaceProps {
  currentUserId: string;
  userPermissions: KeyDatePermission[];
  keyDatesConfig: KeyDatesConfig;
  initialDiaryEntries: TeamDiaryEntry[];
  diaryPage?: DiaryPaginationSummary;
  initialExceptions: KeyDateException[];
  exceptionsPage?: ExceptionsPaginationSummary;
  teams: Team[];
  userDefaultTeamIds: string[];
  matters: Matter[];
  enquiries: Enquiry[];
  people: Person[];
  todayIso: string;
  initialTab?: 'diary' | 'exceptions';
  initialView?: 'list' | 'month' | 'week';
  initialMonth?: string;
  initialWeekStart?: string;
  initialTeamIds?: string[];
  initialFrom?: string;
  initialTo?: string;
  initialCategories?: string[];
  initialStatuses?: string[];
  initialCriticalOnly?: boolean;
  initialAwaitingVerificationOnly?: boolean;
  initialOverdueOnly?: boolean;
  initialExcTeamIds?: string[];
  initialExcKinds?: KeyDateExceptionKind[];
}

const CATEGORY_OPTIONS: { value: KeyDateCategory; label: string }[] = [
  { value: 'limitation', label: 'Limitation' },
  { value: 'court_deadline', label: 'Court deadline' },
  { value: 'contractual', label: 'Contractual' },
  { value: 'undertaking', label: 'Undertaking' },
  { value: 'compliance', label: 'Compliance' },
  { value: 'internal_milestone', label: 'Internal milestone' },
];

const STATUS_OPTIONS: { value: KeyDateStatus; label: string }[] = [
  { value: 'provisional', label: 'Provisional' },
  { value: 'awaiting_verification', label: 'Awaiting verification' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'met', label: 'Met' },
  { value: 'missed', label: 'Missed' },
  { value: 'waived', label: 'Waived' },
  { value: 'superseded', label: 'Superseded' },
];

const EXCEPTION_KIND_LABELS: Record<KeyDateExceptionKind, string> = {
  matter_missing_required_date: 'Open matter missing required key date',
  verification_overdue: 'Verification overdue',
  critical_date_no_recent_activity: 'Critical date with no recent matter activity',
  closed_matter_open_dates: 'Closed matter with open key dates',
  calculated_from_unreviewed_rules: 'Calculated from unreviewed rule set',
  reminder_escalated_unacknowledged: 'Reminder escalated without acknowledgement',
  restricted_matter_no_permitted_assignee:
    'Restricted matter key date has no permitted assignee',
  orphan_key_date_missing_matter:
    'Orphan key date (missing matter record)',
  calendar_sync_failed: 'Outlook calendar sync failed',
  past_due_unresolved: 'Past due and unresolved',
};

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function getStartOfWeekIso(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + diffToMon);
  return dt.toISOString().slice(0, 10);
}

function getMonthGridDays(yearMonth: string): { dateIso: string; inMonth: boolean }[] {
  const [y, m] = yearMonth.split('-').map(Number);
  const firstDay = new Date(Date.UTC(y, m - 1, 1));
  const startDow = firstDay.getUTCDay();
  const offset = startDow === 0 ? -6 : 1 - startDow;
  const cells: { dateIso: string; inMonth: boolean }[] = [];
  for (let i = 0; i < 42; i++) {
    const dt = new Date(Date.UTC(y, m - 1, 1 + offset + i));
    const dateIso = dt.toISOString().slice(0, 10);
    cells.push({ dateIso, inMonth: dt.getUTCMonth() === m - 1 });
  }
  return cells;
}

export function KeyDatesDiaryWorkspace({
  userPermissions,
  keyDatesConfig,
  initialDiaryEntries,
  diaryPage,
  initialExceptions,
  exceptionsPage,
  teams,
  userDefaultTeamIds,
  matters,
  enquiries,
  people,
  todayIso,
  initialTab = 'diary',
  initialView = 'list',
  initialMonth,
  initialWeekStart,
  initialTeamIds,
  initialFrom = '',
  initialTo = '',
  initialCategories = [],
  initialStatuses,
  initialCriticalOnly = false,
  initialAwaitingVerificationOnly = false,
  initialOverdueOnly = false,
  initialExcTeamIds = [],
  initialExcKinds = [],
}: KeyDatesDiaryWorkspaceProps) {
  const router = useRouter();
  const isServerPaged = Boolean(diaryPage);
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();

  const verificationOverdueDays = keyDatesConfig?.exceptions?.verificationOverdueDays ?? 3;
  const exceptionKindLabels = useMemo<Record<KeyDateExceptionKind, string>>(
    () => ({
      ...EXCEPTION_KIND_LABELS,
      verification_overdue: `Verification overdue (${verificationOverdueDays} days or more)`,
    }),
    [verificationOverdueDays],
  );

  const canViewAnyTeam = userPermissions.includes('keydate:view_any_team');
  const canVerify = userPermissions.includes('keydate:verify');

  const defaultTeamIds =
    userDefaultTeamIds.length > 0 ? userDefaultTeamIds : teams.map((t) => t.id);
  const defaultStatuses: KeyDateStatus[] = [
    'provisional',
    'awaiting_verification',
    'confirmed',
  ];

  const [workspaceTab, setWorkspaceTab] = useState<'diary' | 'exceptions'>(initialTab);
  const [viewMode, setViewMode] = useState<'list' | 'month' | 'week'>(initialView);

  // Diary Filters (R1046: explicit empty array [] means "cleared / all permitted",
  // only undefined falls back to defaults)
  const [selectedTeamIds, setSelectedTeamIds] = useState<string[]>(
    initialTeamIds !== undefined ? initialTeamIds : defaultTeamIds,
  );
  const [fromDate, setFromDate] = useState<string>(initialFrom);
  const [toDate, setToDate] = useState<string>(initialTo);
  const [selectedCategories, setSelectedCategories] = useState<KeyDateCategory[]>(
    initialCategories as KeyDateCategory[],
  );
  const [selectedStatuses, setSelectedStatuses] = useState<KeyDateStatus[]>(
    initialStatuses !== undefined
      ? (initialStatuses as KeyDateStatus[])
      : defaultStatuses,
  );
  const [criticalOnly, setCriticalOnly] = useState<boolean>(initialCriticalOnly);
  const [awaitingVerificationOnly, setAwaitingVerificationOnly] = useState<boolean>(
    initialAwaitingVerificationOnly,
  );
  const [overdueOnly, setOverdueOnly] = useState<boolean>(initialOverdueOnly);

  // Calendar navigation state
  const [activeMonth, setActiveMonth] = useState<string>(initialMonth ?? todayIso.slice(0, 7));
  const [activeWeekStart, setActiveWeekStart] = useState<string>(
    initialWeekStart ?? getStartOfWeekIso(todayIso),
  );

  // Sync URL-backed props via React's render-phase prop-change adjustment (preserves open reject modal)
  const [prevInitialView, setPrevInitialView] = useState(initialView);
  if (isServerPaged && prevInitialView !== initialView) {
    setPrevInitialView(initialView);
    setViewMode(initialView);
  }
  const [prevInitialMonth, setPrevInitialMonth] = useState(initialMonth);
  if (isServerPaged && prevInitialMonth !== initialMonth && initialMonth) {
    setPrevInitialMonth(initialMonth);
    setActiveMonth(initialMonth);
  }
  const [prevInitialWeek, setPrevInitialWeek] = useState(initialWeekStart);
  if (isServerPaged && prevInitialWeek !== initialWeekStart && initialWeekStart) {
    setPrevInitialWeek(initialWeekStart);
    setActiveWeekStart(initialWeekStart);
  }
  const [prevInitialFrom, setPrevInitialFrom] = useState(initialFrom);
  if (isServerPaged && prevInitialFrom !== initialFrom) {
    setPrevInitialFrom(initialFrom);
    setFromDate(initialFrom);
  }
  const [prevInitialTo, setPrevInitialTo] = useState(initialTo);
  if (isServerPaged && prevInitialTo !== initialTo) {
    setPrevInitialTo(initialTo);
    setToDate(initialTo);
  }
  const [prevInitialCritical, setPrevInitialCritical] = useState(initialCriticalOnly);
  if (isServerPaged && prevInitialCritical !== initialCriticalOnly) {
    setPrevInitialCritical(initialCriticalOnly);
    setCriticalOnly(initialCriticalOnly);
  }
  const [prevInitialAwaiting, setPrevInitialAwaiting] = useState(initialAwaitingVerificationOnly);
  if (isServerPaged && prevInitialAwaiting !== initialAwaitingVerificationOnly) {
    setPrevInitialAwaiting(initialAwaitingVerificationOnly);
    setAwaitingVerificationOnly(initialAwaitingVerificationOnly);
  }
  const [prevInitialOverdue, setPrevInitialOverdue] = useState(initialOverdueOnly);
  if (isServerPaged && prevInitialOverdue !== initialOverdueOnly) {
    setPrevInitialOverdue(initialOverdueOnly);
    setOverdueOnly(initialOverdueOnly);
  }
  const teamIdsKey =
    initialTeamIds === undefined
      ? '__default__'
      : initialTeamIds.length === 0
        ? KEY_DATE_FILTER_ALL
        : initialTeamIds.join(',');
  const [prevTeamIdsKey, setPrevTeamIdsKey] = useState(teamIdsKey);
  if (isServerPaged && prevTeamIdsKey !== teamIdsKey) {
    setPrevTeamIdsKey(teamIdsKey);
    setSelectedTeamIds(
      initialTeamIds !== undefined ? initialTeamIds : defaultTeamIds,
    );
  }
  const categoriesKey = initialCategories.join(',');
  const [prevCategoriesKey, setPrevCategoriesKey] = useState(categoriesKey);
  if (isServerPaged && prevCategoriesKey !== categoriesKey) {
    setPrevCategoriesKey(categoriesKey);
    setSelectedCategories(initialCategories as KeyDateCategory[]);
  }
  const statusesKey =
    initialStatuses === undefined
      ? '__default__'
      : initialStatuses.length === 0
        ? KEY_DATE_FILTER_ALL
        : initialStatuses.join(',');
  const [prevStatusesKey, setPrevStatusesKey] = useState(statusesKey);
  if (isServerPaged && prevStatusesKey !== statusesKey) {
    setPrevStatusesKey(statusesKey);
    setSelectedStatuses(
      initialStatuses !== undefined
        ? (initialStatuses as KeyDateStatus[])
        : defaultStatuses,
    );
  }

  // Reject modal state
  const [rejectingDateId, setRejectingDateId] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState<string>('');

  // Exceptions Filters
  const [excTeamIds, setExcTeamIds] = useState<string[]>(initialExcTeamIds);
  const [excKinds, setExcKinds] = useState<KeyDateExceptionKind[]>(initialExcKinds);

  const excTeamIdsKey = initialExcTeamIds.join(',');
  const [prevExcTeamIdsKey, setPrevExcTeamIdsKey] = useState(excTeamIdsKey);
  if (isServerPaged && prevExcTeamIdsKey !== excTeamIdsKey) {
    setPrevExcTeamIdsKey(excTeamIdsKey);
    setExcTeamIds(initialExcTeamIds);
  }
  const excKindsKey = initialExcKinds.join(',');
  const [prevExcKindsKey, setPrevExcKindsKey] = useState(excKindsKey);
  if (isServerPaged && prevExcKindsKey !== excKindsKey) {
    setPrevExcKindsKey(excKindsKey);
    setExcKinds(initialExcKinds);
  }

  const navigateDiaryUrl = (overrides: {
    tab?: 'diary' | 'exceptions';
    view?: 'list' | 'month' | 'week';
    month?: string;
    week?: string;
    teams?: string[];
    from?: string;
    to?: string;
    categories?: KeyDateCategory[];
    statuses?: KeyDateStatus[];
    criticalOnly?: boolean;
    awaitingVerificationOnly?: boolean;
    overdueOnly?: boolean;
    excTeams?: string[];
    excKinds?: KeyDateExceptionKind[];
    page?: number;
  }) => {
    if (!isServerPaged) return;
    const nextTeams = overrides.teams ?? selectedTeamIds;
    const nextCats = overrides.categories ?? selectedCategories;
    const nextStatuses = overrides.statuses ?? selectedStatuses;
    const nextFrom = overrides.from !== undefined ? overrides.from : fromDate;
    const nextTo = overrides.to !== undefined ? overrides.to : toDate;
    const nextView = overrides.view ?? viewMode;
    const nextExcTeams = overrides.excTeams ?? excTeamIds;
    const nextExcKinds = overrides.excKinds ?? excKinds;
    const url = buildServerListUrl(
      '/key-dates',
      {
        tab: overrides.tab ?? workspaceTab,
        view: nextView,
        month: nextView === 'month' ? (overrides.month ?? activeMonth) : '',
        week: nextView === 'week' ? (overrides.week ?? activeWeekStart) : '',
        teams: serializeKeyDateMultiParam(nextTeams, defaultTeamIds),
        from: nextView === 'list' ? nextFrom : '',
        to: nextView === 'list' ? nextTo : '',
        categories: nextCats.join(','),
        statuses: serializeKeyDateMultiParam(nextStatuses, defaultStatuses),
        criticalOnly: (overrides.criticalOnly ?? criticalOnly) ? 'true' : '',
        awaitingVerificationOnly: (
          overrides.awaitingVerificationOnly ?? awaitingVerificationOnly
        )
          ? 'true'
          : '',
        overdueOnly: (overrides.overdueOnly ?? overdueOnly) ? 'true' : '',
        excTeams: nextExcTeams.join(','),
        excKinds: nextExcKinds.join(','),
        page: overrides.page ?? 1,
      },
      {
        tab: 'diary',
        view: 'list',
        month: '',
        week: '',
        teams: '',
        from: '',
        to: '',
        categories: '',
        statuses: '',
        criticalOnly: '',
        awaitingVerificationOnly: '',
        overdueOnly: '',
        excTeams: '',
        excKinds: '',
        page: 1,
      },
    );
    router.replace(url, { scroll: false });
  };

  const teamMap = useMemo(() => new Map(teams.map((t) => [t.id, t])), [teams]);
  const matterMap = useMemo(() => new Map(matters.map((m) => [m.id, m])), [matters]);
  const enquiryMap = useMemo(() => new Map(enquiries.map((e) => [e.id, e])), [enquiries]);
  const personMap = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);

  const selectableTeams = useMemo(() => {
    if (canViewAnyTeam) return teams;
    return teams.filter((t) => userDefaultTeamIds.includes(t.id));
  }, [canViewAnyTeam, teams, userDefaultTeamIds]);

  const filteredDiaryEntries = useMemo(() => {
    if (isServerPaged) {
      return initialDiaryEntries;
    }
    return initialDiaryEntries.filter((entry) => {
      if (selectedTeamIds.length > 0 && !selectedTeamIds.includes(entry.teamId)) {
        return false;
      }
      if (fromDate && entry.dueDate < fromDate) return false;
      if (toDate && entry.dueDate > toDate) return false;
      if (selectedCategories.length > 0 && !selectedCategories.includes(entry.category)) {
        return false;
      }
      if (awaitingVerificationOnly) {
        if (entry.status !== 'awaiting_verification') return false;
      } else if (selectedStatuses.length > 0 && !selectedStatuses.includes(entry.status)) {
        return false;
      }
      if (criticalOnly && !entry.isCritical) return false;
      if (
        overdueOnly &&
        !(
          entry.dueDate < todayIso &&
          (entry.status === 'provisional' ||
            entry.status === 'awaiting_verification' ||
            entry.status === 'confirmed')
        )
      ) {
        return false;
      }
      return true;
    });
  }, [
    isServerPaged,
    initialDiaryEntries,
    selectedTeamIds,
    fromDate,
    toDate,
    selectedCategories,
    selectedStatuses,
    criticalOnly,
    awaitingVerificationOnly,
    overdueOnly,
    todayIso,
  ]);

  const awaitingVerificationQueueCount = useMemo(
    () =>
      isServerPaged && diaryPage
        ? diaryPage.awaitingVerificationCount
        : initialDiaryEntries.filter(
            (e) =>
              e.status === 'awaiting_verification' &&
              (selectedTeamIds.length === 0 || selectedTeamIds.includes(e.teamId)),
          ).length,
    [isServerPaged, diaryPage, initialDiaryEntries, selectedTeamIds],
  );

  const overdueCount = isServerPaged && diaryPage
    ? diaryPage.overdueCount
    : initialDiaryEntries.filter(
        (e) =>
          e.dueDate < todayIso &&
          (e.status === 'provisional' ||
            e.status === 'awaiting_verification' ||
            e.status === 'confirmed'),
      ).length;

  const totalDiaryCount = isServerPaged && diaryPage
    ? diaryPage.totalCount
    : filteredDiaryEntries.length;

  const filteredExceptions = useMemo(() => {
    if (exceptionsPage) {
      return initialExceptions;
    }
    return initialExceptions.filter((ex) => {
      if (excTeamIds.length > 0 && (!ex.teamId || !excTeamIds.includes(ex.teamId))) {
        return false;
      }
      if (excKinds.length > 0 && !excKinds.includes(ex.kind)) {
        return false;
      }
      return true;
    });
  }, [exceptionsPage, initialExceptions, excTeamIds, excKinds]);

  const totalExceptionsCount = exceptionsPage
    ? exceptionsPage.totalCount
    : filteredExceptions.length;

  const toggleTeamFilter = (teamId: string) => {
    const next = selectedTeamIds.includes(teamId)
      ? selectedTeamIds.filter((id) => id !== teamId)
      : [...selectedTeamIds, teamId];
    setSelectedTeamIds(next);
    navigateDiaryUrl({ teams: next, page: 1 });
  };

  const toggleCategoryFilter = (cat: KeyDateCategory) => {
    const next = selectedCategories.includes(cat)
      ? selectedCategories.filter((c) => c !== cat)
      : [...selectedCategories, cat];
    setSelectedCategories(next);
    navigateDiaryUrl({ categories: next, page: 1 });
  };

  const toggleStatusFilter = (st: KeyDateStatus) => {
    const next = selectedStatuses.includes(st)
      ? selectedStatuses.filter((s) => s !== st)
      : [...selectedStatuses, st];
    setSelectedStatuses(next);
    navigateDiaryUrl({ statuses: next, page: 1 });
  };

  const handleVerify = (keyDateId: string) => {
    startTransition(async () => {
      const res = await verifyProposedKeyDateAction(keyDateId);
      if (!res.ok) {
        showToast(res.error ?? 'Failed to verify key date.');
        return;
      }
      const warningSuffix =
        'calendarSyncWarning' in res && res.calendarSyncWarning
          ? ` (${res.calendarSyncWarning})`
          : '';
      showToast(`Key date verified and confirmed${warningSuffix}`);
      if (isServerPaged) router.refresh();
    });
  };

  const handleRejectSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectingDateId || !rejectionReason.trim()) return;
    startTransition(async () => {
      const res = await rejectProposedKeyDateAction(rejectingDateId, rejectionReason.trim());
      if (!res.ok) {
        showToast(res.error ?? 'Failed to reject key date.');
        return;
      }
      setRejectingDateId(null);
      setRejectionReason('');
      showToast('Key date rejected and returned to provisional');
      if (isServerPaged) router.refresh();
    });
  };

  const handleRunScheduler = () => {
    startTransition(async () => {
      const res = await runKeyDateReminderSchedulerAction();
      if (!res.ok || !res.result) {
        showToast(res.error ?? 'Failed to run reminder scheduler.');
        return;
      }
      showToast(
        `Reminder scheduler completed (${res.result.stagesAdvancedCount} stage advances, ${res.result.escalationsTriggeredCount} escalations, ${res.result.notificationsSentCount} notifications)`,
      );
      if (isServerPaged) router.refresh();
    });
  };

  const handleExportExceptions = (format: 'csv' | 'json') => {
    startTransition(async () => {
      // R1043 / Correction 6: Pass BOTH teamIds AND kinds so exports match the screen.
      const res = await exportKeyDateExceptionsReportAction({
        teamIds: excTeamIds.length > 0 ? excTeamIds : undefined,
        kinds: excKinds.length > 0 ? excKinds : undefined,
        format,
      });
      if (!res.ok) {
        showToast(res.error ?? 'Failed to export exceptions.');
        return;
      }
      if (typeof window !== 'undefined' && res.content && res.filename) {
        const blob = new Blob([res.content], {
          type: format === 'csv' ? 'text/csv;charset=utf-8;' : 'application/json',
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = res.filename;
        a.click();
        URL.revokeObjectURL(url);
      }
      showToast(`Exported ${res.count ?? 0} compliance exceptions (${format.toUpperCase()})`);
    });
  };

  const monthCells = useMemo(() => getMonthGridDays(activeMonth), [activeMonth]);
  const weekDays = useMemo(
    () => Array.from({ length: 7 }, (_, idx) => addDaysIso(activeWeekStart, idx)),
    [activeWeekStart],
  );

  return (
    <div className="page-wide">
      <div
        className="page-header"
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: 16,
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h1>Key Dates &amp; Limitation Diary</h1>
          <p className="muted" style={{ marginTop: 4 }}>
            Team diary, two-step verification queue, and limitation oversight. Every key date belongs
            to a team diary as its backup owner.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Link href="/docs/key-dates-team-diary" className="btn btn--ghost btn--sm">
            Diary guide
          </Link>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={pending}
            onClick={handleRunScheduler}
          >
            Run daily reminder check
          </button>
        </div>
      </div>

      {/* Top-level Workspace Tabs */}
      <div className="tabs-bar" role="tablist" aria-label="Key dates workspace views">
        <button
          type="button"
          role="tab"
          aria-selected={workspaceTab === 'diary'}
          className={`tab-btn ${workspaceTab === 'diary' ? 'tab-btn--active' : ''}`}
          onClick={() => setWorkspaceTab('diary')}
        >
          Team diary ({totalDiaryCount})
          {awaitingVerificationQueueCount > 0
            ? ` · ${awaitingVerificationQueueCount} awaiting verification`
            : ''}
          {overdueCount > 0 ? ` · ${overdueCount} overdue` : ''}
        </button>
        {canViewAnyTeam ? (
          <button
            type="button"
            role="tab"
            aria-selected={workspaceTab === 'exceptions'}
            className={`tab-btn ${workspaceTab === 'exceptions' ? 'tab-btn--active' : ''}`}
            onClick={() => setWorkspaceTab('exceptions')}
          >
            Compliance exceptions ({totalExceptionsCount})
          </button>
        ) : null}
      </div>

      {workspaceTab === 'diary' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 }}>
          {/* Filters Panel */}
          <div className="card" style={{ padding: 16 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 12,
                marginBottom: 12,
              }}
            >
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <span className="field-label" style={{ margin: 0 }}>
                  View:
                </span>
                <button
                  type="button"
                  className={`btn btn--sm ${viewMode === 'list' ? 'btn--primary' : 'btn--secondary'}`}
                  onClick={() => {
                    setViewMode('list');
                    navigateDiaryUrl({ view: 'list', page: 1 });
                  }}
                >
                  List
                </button>
                <button
                  type="button"
                  className={`btn btn--sm ${viewMode === 'month' ? 'btn--primary' : 'btn--secondary'}`}
                  onClick={() => {
                    setViewMode('month');
                    navigateDiaryUrl({ view: 'month', month: activeMonth, page: 1 });
                  }}
                >
                  Month calendar
                </button>
                <button
                  type="button"
                  className={`btn btn--sm ${viewMode === 'week' ? 'btn--primary' : 'btn--secondary'}`}
                  onClick={() => {
                    setViewMode('week');
                    navigateDiaryUrl({ view: 'week', week: activeWeekStart, page: 1 });
                  }}
                >
                  Week calendar
                </button>
              </div>

              <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={criticalOnly}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setCriticalOnly(next);
                      navigateDiaryUrl({ criticalOnly: next, page: 1 });
                    }}
                  />
                  <span>Critical only</span>
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={awaitingVerificationOnly}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setAwaitingVerificationOnly(next);
                      navigateDiaryUrl({ awaitingVerificationOnly: next, page: 1 });
                    }}
                  />
                  <span>Awaiting verification queue ({awaitingVerificationQueueCount})</span>
                </label>
                <button
                  type="button"
                  className={`btn btn--sm ${overdueOnly ? 'btn--primary' : 'btn--ghost'}`}
                  onClick={() => {
                    const next = !overdueOnly;
                    setOverdueOnly(next);
                    setViewMode('list');
                    navigateDiaryUrl({
                      overdueOnly: next,
                      view: 'list',
                      from: next ? '' : fromDate,
                      to: next ? '' : toDate,
                      page: 1,
                    });
                  }}
                >
                  {overdueOnly ? 'Showing overdue only' : `View overdue (${overdueCount})`}
                </button>
              </div>
            </div>

            {isServerPaged &&
            diaryPage &&
            viewMode === 'list' &&
            (diaryPage.outsideWindowBeforeCount > 0 || diaryPage.outsideWindowAfterCount > 0) ? (
              <div
                style={{
                  display: 'flex',
                  gap: 10,
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  padding: '8px 12px',
                  marginBottom: 12,
                  borderRadius: 6,
                  background: 'var(--bg-subtle, #f8fafc)',
                  border: '1px solid var(--border-subtle, #e2e8f0)',
                  fontSize: 13,
                }}
              >
                <span>
                  {diaryPage.outsideWindowBeforeCount > 0 && fromDate
                    ? `${diaryPage.outsideWindowBeforeCount} earlier before ${fromDate}`
                    : null}
                  {diaryPage.outsideWindowBeforeCount > 0 &&
                  fromDate &&
                  diaryPage.outsideWindowAfterCount > 0 &&
                  toDate
                    ? ' · '
                    : null}
                  {diaryPage.outsideWindowAfterCount > 0 && toDate
                    ? `${diaryPage.outsideWindowAfterCount} more after ${toDate}`
                    : null}
                </span>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => {
                    setFromDate('');
                    setToDate('');
                    navigateDiaryUrl({ from: '', to: '', page: 1 });
                  }}
                >
                  Show all dates
                </button>
              </div>
            ) : null}

            {/* Team Selector */}
            <div style={{ marginBottom: 12 }}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: 6,
                }}
              >
                <span className="field-label" style={{ margin: 0 }}>
                  Team diaries{' '}
                  {canViewAnyTeam
                    ? '(All-team compliance selector enabled)'
                    : '(Your teams)'}
                </span>
                {canViewAnyTeam ? (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => {
                        const allIds = teams.map((t) => t.id);
                        setSelectedTeamIds(allIds);
                        navigateDiaryUrl({ teams: allIds, page: 1 });
                      }}
                    >
                      Select all teams
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => {
                        const mine =
                          userDefaultTeamIds.length > 0
                            ? userDefaultTeamIds
                            : teams.map((t) => t.id);
                        setSelectedTeamIds(mine);
                        navigateDiaryUrl({ teams: mine, page: 1 });
                      }}
                    >
                      My teams only
                    </button>
                  </div>
                ) : null}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {selectableTeams.map((tm) => {
                  const active = selectedTeamIds.includes(tm.id);
                  return (
                    <button
                      key={tm.id}
                      type="button"
                      className={`btn btn--sm ${active ? 'btn--primary' : 'btn--secondary'}`}
                      onClick={() => toggleTeamFilter(tm.id)}
                    >
                      {tm.name}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Date range, Category, Status filters */}
            <div
              className="form-grid"
              style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}
            >
              <div className="field-group">
                <label className="field-label" htmlFor="diary-from-date">
                  Due from
                </label>
                <input
                  id="diary-from-date"
                  type="date"
                  className="field-input"
                  value={fromDate}
                  onChange={(e) => {
                    const next = e.target.value;
                    setFromDate(next);
                    navigateDiaryUrl({ from: next, page: 1 });
                  }}
                />
              </div>
              <div className="field-group">
                <label className="field-label" htmlFor="diary-to-date">
                  Due to
                </label>
                <input
                  id="diary-to-date"
                  type="date"
                  className="field-input"
                  value={toDate}
                  onChange={(e) => {
                    const next = e.target.value;
                    setToDate(next);
                    navigateDiaryUrl({ to: next, page: 1 });
                  }}
                />
              </div>
              <div className="field-group">
                <span className="field-label">Quick windows</span>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {[
                    { label: 'All dates', days: null },
                    { label: 'Next 30 days', days: 30 },
                    { label: 'Next 90 days', days: 90 },
                    { label: 'Next 365 days', days: 365 },
                  ].map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      className={`btn btn--sm ${
                        preset.days === null && !fromDate && !toDate
                          ? 'btn--primary'
                          : preset.days !== null &&
                              fromDate === todayIso &&
                              toDate === addDaysIso(todayIso, preset.days)
                            ? 'btn--primary'
                            : 'btn--ghost'
                      }`}
                      onClick={() => {
                        const nextFrom = preset.days === null ? '' : todayIso;
                        const nextTo =
                          preset.days === null ? '' : addDaysIso(todayIso, preset.days);
                        setFromDate(nextFrom);
                        setToDate(nextTo);
                        setViewMode('list');
                        navigateDiaryUrl({
                          view: 'list',
                          from: nextFrom,
                          to: nextTo,
                          page: 1,
                        });
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="field-group">
                <span className="field-label">Categories</span>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {CATEGORY_OPTIONS.map((c) => {
                    const active = selectedCategories.includes(c.value);
                    return (
                      <button
                        key={c.value}
                        type="button"
                        className={`btn btn--sm ${active ? 'btn--primary' : 'btn--ghost'}`}
                        onClick={() => toggleCategoryFilter(c.value)}
                      >
                        {c.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="field-group">
                <span className="field-label">Statuses</span>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {STATUS_OPTIONS.map((s) => {
                    const active = selectedStatuses.includes(s.value);
                    return (
                      <button
                        key={s.value}
                        type="button"
                        className={`btn btn--sm ${active ? 'btn--primary' : 'btn--ghost'}`}
                        disabled={awaitingVerificationOnly}
                        onClick={() => toggleStatusFilter(s.value)}
                      >
                        {s.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Reject Modal */}
          {rejectingDateId ? (
            <form
              onSubmit={handleRejectSubmit}
              className="card"
              style={{ padding: 16, borderLeft: '4px solid var(--danger, #c62828)' }}
            >
              <h3 style={{ marginTop: 0 }}>Reject proposed key date</h3>
              <p className="muted" style={{ fontSize: 13 }}>
                Provide a reason why this key date cannot be verified. The date will return to
                provisional status and the proposer will be notified.
              </p>
              <div className="field-group" style={{ marginTop: 8 }}>
                <label className="field-label" htmlFor="diary-reject-reason">
                  Reason for rejection (required)
                </label>
                <input
                  id="diary-reject-reason"
                  type="text"
                  required
                  className="field-input"
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  placeholder="e.g. Trigger date should be date of knowledge rather than incident date"
                />
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                <button type="submit" className="btn btn--primary btn--sm" disabled={pending}>
                  Confirm rejection
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => {
                    setRejectingDateId(null);
                    setRejectionReason('');
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : null}

          {/* View 1: List View */}
          {viewMode === 'list' ? (
            <div className="card" style={{ padding: 16 }}>
              {filteredDiaryEntries.length === 0 ? (
                <p className="muted">No key dates match the current diary filters.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {filteredDiaryEntries.map((entry) => {
                    const team = teamMap.get(entry.teamId);
                    const matter = entry.matterId ? matterMap.get(entry.matterId) : undefined;
                    const enquiry = entry.enquiryId ? enquiryMap.get(entry.enquiryId) : undefined;
                    const isOverdue =
                      entry.status === 'confirmed' && entry.dueDate < todayIso;
                    const canVerifyThis =
                      canVerify && entry.status === 'awaiting_verification';

                    return (
                      <div
                        key={entry.keyDateId}
                        className="list-row"
                        style={{
                          padding: 12,
                          border: '1px solid var(--border-subtle, #e2e8f0)',
                          borderRadius: 8,
                          borderLeft: entry.isCritical
                            ? '4px solid var(--danger, #c62828)'
                            : '4px solid var(--accent, #2563eb)',
                        }}
                      >
                        <div className="list-row__main" style={{ flex: 1 }}>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                              flexWrap: 'wrap',
                            }}
                          >
                            <strong>{entry.title}</strong>
                            <StatusPill
                              label={
                                isOverdue
                                  ? 'Past due, unresolved'
                                  : entry.status.replace(/_/g, ' ')
                              }
                              tone={
                                isOverdue || entry.status === 'missed'
                                  ? 'alert'
                                  : entry.status === 'confirmed' || entry.status === 'met'
                                    ? 'positive'
                                    : entry.status === 'awaiting_verification'
                                      ? 'warning'
                                      : 'neutral'
                              }
                            />
                            {entry.isCritical ? (
                              <StatusPill label="Critical" tone="alert" />
                            ) : null}
                            <StatusPill label={entry.category} tone="neutral" />
                          </div>
                          <div className="list-row__meta" style={{ marginTop: 4 }}>
                            <strong>Due: {entry.dueDate}</strong> · Team diary:{' '}
                            {team ? team.name : entry.teamId}
                            {matter ? (
                              <>
                                {' '}
                                · Matter:{' '}
                                <Link href={`/matters/${matter.id}`}>
                                  {matter.matterNumber} — {matter.title}
                                </Link>
                              </>
                            ) : null}
                            {enquiry ? (
                              <>
                                {' '}
                                · Enquiry:{' '}
                                <Link href={`/enquiries/${enquiry.id}`}>
                                  {enquiry.reference} — {enquiry.summary}
                                </Link>
                              </>
                            ) : null}
                          </div>
                          <div className="list-row__meta" style={{ marginTop: 2 }}>
                            Responsible:{' '}
                            {entry.responsiblePersonIds
                              .map((pid: string) => {
                                const p = personMap.get(pid);
                                return p ? personDisplayName(p) : pid;
                              })
                              .join(', ')}
                            {entry.reminderStageDaysBefore !== undefined
                              ? ` · Reminder stage: ${entry.reminderStageDaysBefore}d (${
                                  entry.reminderAcknowledged ? 'Acknowledged' : 'Unacknowledged'
                                })`
                              : ''}
                          </div>
                        </div>
                        <div className="list-row__aside" style={{ display: 'flex', gap: 6 }}>
                          {canVerifyThis ? (
                            <>
                              <button
                                type="button"
                                className="btn btn--primary btn--sm"
                                disabled={pending}
                                onClick={() => handleVerify(entry.keyDateId)}
                              >
                                Verify
                              </button>
                              <button
                                type="button"
                                className="btn btn--secondary btn--sm"
                                disabled={pending}
                                onClick={() => setRejectingDateId(entry.keyDateId)}
                              >
                                Reject
                              </button>
                            </>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {isServerPaged && diaryPage && diaryPage.totalCount > 0 ? (
                <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border-subtle, #e2e8f0)' }}>
                  <DataListPagination
                    page={diaryPage.page}
                    pageSize={diaryPage.pageSize}
                    totalCount={diaryPage.totalCount}
                    itemLabel="key dates"
                    onPageChange={(nextPage) => navigateDiaryUrl({ page: nextPage })}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {/* View 2: Month Calendar View */}
          {viewMode === 'month' ? (
            <div className="card" style={{ padding: 16 }}>
              {diaryPage?.truncated ? (
                <div
                  style={{
                    padding: '8px 12px',
                    marginBottom: 12,
                    borderRadius: 6,
                    background: 'var(--bg-warning-subtle, #fef3c7)',
                    border: '1px solid var(--border-warning, #f59e0b)',
                    fontSize: 13,
                    display: 'flex',
                    gap: 10,
                    alignItems: 'center',
                    flexWrap: 'wrap',
                  }}
                >
                  <span>
                    Showing first {filteredDiaryEntries.length} of {diaryPage.totalCount} key dates in this month view.
                  </span>
                  <Link
                    className="btn btn--secondary btn--sm"
                    href={buildServerListUrl(
                      '/key-dates',
                      {
                        view: 'list',
                        from: monthCells[0]?.dateIso ?? '',
                        to: monthCells[monthCells.length - 1]?.dateIso ?? '',
                        teams: serializeKeyDateMultiParam(selectedTeamIds, defaultTeamIds),
                        categories: selectedCategories.join(','),
                        statuses: serializeKeyDateMultiParam(selectedStatuses, defaultStatuses),
                        criticalOnly: criticalOnly ? 'true' : '',
                        awaitingVerificationOnly: awaitingVerificationOnly ? 'true' : '',
                        overdueOnly: overdueOnly ? 'true' : '',
                        page: 1,
                      },
                      { view: 'list', page: 1, teams: '', statuses: '' },
                    )}
                  >
                    Open full list for this date range
                  </Link>
                </div>
              ) : null}
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: 12,
                }}
              >
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <label className="field-label" htmlFor="diary-month-picker" style={{ margin: 0 }}>
                    Month:
                  </label>
                  <input
                    id="diary-month-picker"
                    type="month"
                    className="field-input"
                    value={activeMonth}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (!next) return;
                      setActiveMonth(next);
                      navigateDiaryUrl({ view: 'month', month: next, page: 1 });
                    }}
                  />
                </div>
                <span className="muted" style={{ fontSize: 13 }}>
                  Showing {filteredDiaryEntries.length}
                  {diaryPage?.truncated ? ` of ${diaryPage.totalCount}` : ''} filtered key dates
                </span>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
                  gap: 6,
                }}
              >
                {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => (
                  <div
                    key={d}
                    style={{
                      fontWeight: 600,
                      fontSize: 12,
                      padding: '4px 6px',
                      textAlign: 'center',
                    }}
                  >
                    {d}
                  </div>
                ))}
                {monthCells.map((cell) => {
                  const dayEntries = filteredDiaryEntries.filter(
                    (e) => e.dueDate === cell.dateIso,
                  );
                  return (
                    <div
                      key={cell.dateIso}
                      style={{
                        minHeight: 88,
                        padding: 6,
                        border: '1px solid var(--border-subtle, #e2e8f0)',
                        borderRadius: 6,
                        opacity: cell.inMonth ? 1 : 0.45,
                        background:
                          cell.dateIso === todayIso
                            ? 'var(--surface-subtle, rgba(37, 99, 235, 0.06))'
                            : undefined,
                      }}
                    >
                      <div
                        style={{
                          fontSize: 11,
                          fontWeight: cell.dateIso === todayIso ? 700 : 500,
                          marginBottom: 4,
                        }}
                      >
                        {cell.dateIso.slice(8, 10)}
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {dayEntries.map((entry) => (
                          <div
                            key={entry.keyDateId}
                            style={{
                              fontSize: 11,
                              padding: '2px 4px',
                              borderRadius: 4,
                              background: entry.isCritical
                                ? 'rgba(198, 40, 40, 0.12)'
                                : 'rgba(37, 99, 235, 0.1)',
                              borderLeft: entry.isCritical
                                ? '3px solid #c62828'
                                : '3px solid #2563eb',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={`${entry.title} (${entry.status})`}
                          >
                            {entry.matterId ? (
                              <Link href={`/matters/${entry.matterId}`}>{entry.title}</Link>
                            ) : entry.enquiryId ? (
                              <Link href={`/enquiries/${entry.enquiryId}`}>{entry.title}</Link>
                            ) : (
                              entry.title
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* View 3: Week Calendar View */}
          {viewMode === 'week' ? (
            <div className="card" style={{ padding: 16 }}>
              {diaryPage?.truncated ? (
                <div
                  style={{
                    padding: '8px 12px',
                    marginBottom: 12,
                    borderRadius: 6,
                    background: 'var(--bg-warning-subtle, #fef3c7)',
                    border: '1px solid var(--border-warning, #f59e0b)',
                    fontSize: 13,
                    display: 'flex',
                    gap: 10,
                    alignItems: 'center',
                    flexWrap: 'wrap',
                  }}
                >
                  <span>
                    Showing first {filteredDiaryEntries.length} of {diaryPage.totalCount} key dates in this week view.
                  </span>
                  <Link
                    className="btn btn--secondary btn--sm"
                    href={buildServerListUrl(
                      '/key-dates',
                      {
                        view: 'list',
                        from: activeWeekStart,
                        to: addDaysIso(activeWeekStart, 6),
                        teams: serializeKeyDateMultiParam(selectedTeamIds, defaultTeamIds),
                        categories: selectedCategories.join(','),
                        statuses: serializeKeyDateMultiParam(selectedStatuses, defaultStatuses),
                        criticalOnly: criticalOnly ? 'true' : '',
                        awaitingVerificationOnly: awaitingVerificationOnly ? 'true' : '',
                        overdueOnly: overdueOnly ? 'true' : '',
                        page: 1,
                      },
                      { view: 'list', page: 1, teams: '', statuses: '' },
                    )}
                  >
                    Open full list for this date range
                  </Link>
                </div>
              ) : null}
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: 12,
                }}
              >
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => {
                      const prev = addDaysIso(activeWeekStart, -7);
                      setActiveWeekStart(prev);
                      navigateDiaryUrl({ view: 'week', week: prev, page: 1 });
                    }}
                  >
                    ← Previous week
                  </button>
                  <strong>
                    Week of {activeWeekStart} to {addDaysIso(activeWeekStart, 6)}
                  </strong>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => {
                      const next = addDaysIso(activeWeekStart, 7);
                      setActiveWeekStart(next);
                      navigateDiaryUrl({ view: 'week', week: next, page: 1 });
                    }}
                  >
                    Next week →
                  </button>
                </div>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
                  gap: 8,
                }}
              >
                {weekDays.map((dayIso) => {
                  const dayEntries = filteredDiaryEntries.filter(
                    (e) => e.dueDate === dayIso,
                  );
                  return (
                    <div
                      key={dayIso}
                      style={{
                        minHeight: 160,
                        padding: 8,
                        border: '1px solid var(--border-subtle, #e2e8f0)',
                        borderRadius: 6,
                      }}
                    >
                      <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 8 }}>
                        {dayIso}
                      </div>
                      {dayEntries.length === 0 ? (
                        <span className="muted" style={{ fontSize: 11 }}>
                          No dates
                        </span>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {dayEntries.map((entry) => (
                            <div
                              key={entry.keyDateId}
                              style={{
                                fontSize: 12,
                                padding: 6,
                                borderRadius: 4,
                                border: '1px solid var(--border-subtle, #cbd5e1)',
                                borderLeft: entry.isCritical
                                  ? '3px solid #c62828'
                                  : '3px solid #2563eb',
                              }}
                            >
                              <div style={{ fontWeight: 600 }}>{entry.title}</div>
                              <div className="muted" style={{ fontSize: 11 }}>
                                {teamMap.get(entry.teamId)?.name ?? entry.teamId}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Compliance Exceptions View */}
      {workspaceTab === 'exceptions' && canViewAnyTeam ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 }}>
          <div className="card" style={{ padding: 16 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 12,
                marginBottom: 12,
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: 18 }}>Compliance Exceptions Report</h2>
                <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
                  Covers all {Object.keys(EXCEPTION_KIND_LABELS).length} statutory &amp;
                  operational key date exception kinds across teams. Exports are recorded in the
                  immutable audit log.
                </p>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={pending}
                  onClick={() => handleExportExceptions('csv')}
                >
                  Export CSV (Audited)
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={pending}
                  onClick={() => handleExportExceptions('json')}
                >
                  Export JSON (Audited)
                </button>
              </div>
            </div>

            {/* Filter by Team */}
            <div style={{ marginBottom: 12 }}>
              <span className="field-label">Filter by team (leave unselected for all teams)</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                {teams.map((tm) => {
                  const active = excTeamIds.includes(tm.id);
                  return (
                    <button
                      key={tm.id}
                      type="button"
                      className={`btn btn--sm ${active ? 'btn--primary' : 'btn--ghost'}`}
                      onClick={() => {
                        const next = excTeamIds.includes(tm.id)
                          ? excTeamIds.filter((id) => id !== tm.id)
                          : [...excTeamIds, tm.id];
                        setExcTeamIds(next);
                        navigateDiaryUrl({ tab: 'exceptions', excTeams: next });
                      }}
                    >
                      {tm.name}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Filter by Exception Kind */}
            <div>
              <span className="field-label">Filter by exception kind</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                {(Object.keys(exceptionKindLabels) as KeyDateExceptionKind[]).map((kind) => {
                  const active = excKinds.includes(kind);
                  return (
                    <button
                      key={kind}
                      type="button"
                      className={`btn btn--sm ${active ? 'btn--primary' : 'btn--ghost'}`}
                      onClick={() => {
                        const next = excKinds.includes(kind)
                          ? excKinds.filter((k) => k !== kind)
                          : [...excKinds, kind];
                        setExcKinds(next);
                        navigateDiaryUrl({ tab: 'exceptions', excKinds: next });
                      }}
                    >
                      {exceptionKindLabels[kind]}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="card" style={{ padding: 16 }}>
            {exceptionsPage?.truncated ? (
              <div
                style={{
                  padding: '8px 12px',
                  marginBottom: 12,
                  borderRadius: 6,
                  background: 'var(--bg-warning-subtle, #fef3c7)',
                  border: '1px solid var(--border-warning, #f59e0b)',
                  fontSize: 13,
                }}
              >
                Showing first {filteredExceptions.length} of {exceptionsPage.totalCount} matching
                exceptions — narrow filters or export CSV for the full report.
              </div>
            ) : null}
            {filteredExceptions.length === 0 ? (
              <p className="muted">No compliance exceptions match the current filters.</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {filteredExceptions.map((ex, idx) => {
                  const team = ex.teamId ? teamMap.get(ex.teamId) : undefined;
                  const matter = ex.matterId ? matterMap.get(ex.matterId) : undefined;
                  return (
                    <div
                      key={`${ex.kind}-${ex.keyDateId ?? ex.matterId ?? idx}`}
                      className="list-row"
                      style={{
                        padding: 12,
                        border: '1px solid var(--border-subtle, #e2e8f0)',
                        borderRadius: 8,
                        borderLeft: '4px solid var(--danger, #c62828)',
                      }}
                    >
                      <div className="list-row__main">
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          <StatusPill label={exceptionKindLabels[ex.kind]} tone="alert" />
                          {team ? <StatusPill label={team.name} tone="neutral" /> : null}
                        </div>
                        <div style={{ marginTop: 6, fontWeight: 500 }}>{ex.detail}</div>
                        <div className="list-row__meta" style={{ marginTop: 4 }}>
                          Detected: {ex.detectedAt.slice(0, 10)}
                          {matter ? (
                            <>
                              {' '}
                              · Matter:{' '}
                              <Link href={`/matters/${matter.id}`}>
                                {matter.matterNumber} — {matter.title}
                              </Link>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
