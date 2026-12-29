import 'server-only';

/**
 * Scheduled per-tenant Task Reminders job (`src/server/taskReminderServices.ts`, S2-01).
 *
 * Extracted S2-01 module: obeys the one-way dependency rule (never imports `./services`
 * or `@/server/services`).
 *
 * Design (ADR 0035 amendment / R1030):
 * - Evaluates open tasks (`To do`, `In progress`, `Waiting`) with `linked_key_date_id IS NULL`
 *   so key-date tasks can never trigger a duplicate reminder email alongside key-date reminders.
 * - Uses `public.tenant_reminder_rollout` to suppress day-one overdue bursts for tasks whose
 *   due date predates the tenant's recorded `rollout_start_date`.
 * - Resolves recipients strictly: eligible assigned people -> team leads (for unassigned team
 *   tasks) -> eligible creator (for completely unassigned tasks), checking every recipient
 *   through `canRecipientReceiveNotification`.
 * - Records `(tenant_id, task_id, reminder_kind, recipient_person_id, due_at_snapshot)` via
 *   `ON CONFLICT DO NOTHING` and enqueues notification + email + Teams rows inside the job
 *   transaction (`drainImmediately: false`).
 * - Drains outboxes strictly post-commit after `executeControlledTenantJobRun` resolves.
 */

import {
  type ControlledJobRunOutcome,
  type EmailSender,
  type TeamsNotifier,
  type TenantConfiguration,
  type TenantContext,
} from '@platform/core';
import { addDays } from '@/domain/dates';
import type {
  Enquiry,
  Matter,
  NotificationItem,
  Person,
  Quote,
  Task,
  Team,
} from '@/domain/types';
import {
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getJobRunRepository,
  getMatterRepository,
  getTaskWorkflowRepository,
  resolveVerifiedTenantConfiguration,
} from '@/platform/tenantRuntime';
import {
  buildNotificationAccessContext,
  canRecipientReceiveNotification,
  drainNotificationOutboxesBestEffort,
  enqueueNotificationInTx,
  isEligibleNotificationRecipient,
} from './notificationDeliveryServices';
import { loadEffectiveTenantRbacConfig, loadStaffPeople } from './serviceSupport';

export interface TaskRemindersJobSummary extends Record<string, number> {
  readonly candidatesEvaluated: number;
  readonly notificationsCreated: number;
  readonly skippedPreRolloutOverdue: number;
  readonly skippedAlreadyNotified: number;
  readonly skippedNoEligibleRecipients: number;
}

export interface ExecuteTaskRemindersForTenantOptions {
  readonly triggerSource: 'scheduled' | 'manual';
  readonly triggeredById: string;
  readonly timeZone?: string;
  readonly defaultRunHourLocal?: number;
  readonly localDateOverride?: string;
  readonly statementTimeoutMs?: number;
  readonly tenantConfig?: TenantConfiguration;
  readonly emailSender?: EmailSender;
  readonly teamsNotifier?: TeamsNotifier;
  readonly signal?: AbortSignal;
}

export interface ScheduledTaskRemindersSweepSummary {
  readonly exitCode: 0 | 1;
  readonly succeededTenants: string[];
  readonly skippedTenants: Array<{
    readonly tenantId: string;
    readonly status: 'skipped' | 'already_running';
    readonly reason?: string;
  }>;
  readonly failedTenants: Array<{
    readonly tenantId: string;
    readonly errorCode?: string;
  }>;
}

function resolveTaskDueSoonDays(tenantConfig: TenantConfiguration): number {
  const raw = tenantConfig.notifications?.reminderDueSoonDays;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 14) {
    return raw;
  }
  return 2;
}

function extractTaskLinkIds(task: Task): {
  readonly matterIds: string[];
  readonly enquiryIds: string[];
  readonly quoteIds: string[];
} {
  const matterIds = new Set<string>();
  const enquiryIds = new Set<string>();
  const quoteIds = new Set<string>();
  for (const lr of task.linkedRecords ?? []) {
    if (!lr?.recordId?.trim()) continue;
    const id = lr.recordId.trim();
    if (lr.recordType === 'matter') matterIds.add(id);
    else if (lr.recordType === 'enquiry') enquiryIds.add(id);
    else if (lr.recordType === 'quote') quoteIds.add(id);
  }
  return {
    matterIds: Array.from(matterIds),
    enquiryIds: Array.from(enquiryIds),
    quoteIds: Array.from(quoteIds),
  };
}

function resolveCandidateRecipientIds(
  task: Task,
  personById: ReadonlyMap<string, Person>,
  teamById: ReadonlyMap<string, Team>,
): string[] {
  const explicitIds = Array.from(
    new Set(
      [
        ...(task.assignedPersonIds ?? []),
        ...(task.assignedPersonId ? [task.assignedPersonId] : []),
      ]
        .map((id) => id?.trim())
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const eligibleExplicit = explicitIds.filter((id) =>
    isEligibleNotificationRecipient(personById.get(id)),
  );
  if (eligibleExplicit.length > 0) {
    return eligibleExplicit;
  }

  const teamId = task.assignedTeamId?.trim() || '';
  if (teamId) {
    const team = teamById.get(teamId);
    const leadIds = Array.from(
      new Set((team?.leadIds ?? []).map((id) => id.trim()).filter(Boolean)),
    );
    return leadIds.filter((id) =>
      isEligibleNotificationRecipient(personById.get(id)),
    );
  }

  const creatorId = task.createdById?.trim() || '';
  if (creatorId && isEligibleNotificationRecipient(personById.get(creatorId))) {
    return [creatorId];
  }
  return [];
}

/**
 * Single-transaction per-tenant task reminder job execution.
 * Drains email and Teams outboxes strictly AFTER `executeControlledTenantJobRun` commits.
 */
export async function executeTaskRemindersForTenant(
  ctx: TenantContext,
  options: ExecuteTaskRemindersForTenantOptions,
): Promise<ControlledJobRunOutcome<{ summary: TaskRemindersJobSummary }>> {
  const tenantConfig = resolveVerifiedTenantConfiguration(ctx, options.tenantConfig);
  const effectiveTimeZone =
    options.timeZone?.trim() || tenantConfig.timeZone || 'Europe/London';
  const dueSoonDays = resolveTaskDueSoonDays(tenantConfig);
  const now = new Date();

  const jobOutcome = await getJobRunRepository().executeControlledTenantJobRun(ctx, {
    jobKey: 'task-reminders',
    triggerSource: options.triggerSource,
    triggeredById: options.triggeredById,
    timeZone: effectiveTimeZone,
    targetLocalHour: options.defaultRunHourLocal ?? 7,
    localDateOverride: options.localDateOverride,
    now,
    statementTimeoutMs: options.statementTimeoutMs,
    signal: options.signal,
    work: async ({ tx, localDate, nowIso }) => {
      const taskRepo = getTaskWorkflowRepository();
      const matterRepo = getMatterRepository();
      const intakeRepo = getIntakeQuoteRepository();
      const hrRepo = getHrAndRbacRepository();

      const rolloutStartDate = await taskRepo.getOrInitReminderRolloutDate(
        ctx,
        localDate,
      );
      const dueSoonUpperIso = addDays(
        new Date(`${localDate}T00:00:00.000Z`),
        dueSoonDays,
      )
        .toISOString()
        .slice(0, 10);
      const rawTasks = await taskRepo.listOpenTasksDueForReminders<Task>(ctx, {
        dueSoonUpperIso,
      });
      const candidateTasks = rawTasks.filter((t) => !t.linkedKeyDateId);

      let candidatesEvaluated = 0;
      let notificationsCreated = 0;
      let skippedPreRolloutOverdue = 0;
      let skippedAlreadyNotified = 0;
      let skippedNoEligibleRecipients = 0;

      if (candidateTasks.length > 0) {
        const [people, teams, effectiveRbac, matters, enquiries, quotes] =
          await Promise.all([
            loadStaffPeople(ctx),
            hrRepo.listAllTeams<Team>(ctx),
            loadEffectiveTenantRbacConfig(ctx, undefined, tenantConfig),
            matterRepo.listAllMattersUnfiltered<Matter>(ctx),
            intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctx),
            intakeRepo.listAllQuotesUnfiltered<Quote>(ctx),
          ]);
        const personById = new Map(people.map((p) => [p.id, p]));
        const teamById = new Map(teams.map((t) => [t.id, t]));
        const preloaded = buildNotificationAccessContext({
          people,
          teams,
          effectiveRbac,
          matters,
          enquiries,
          quotes,
        });

        for (const task of candidateTasks) {
          const dueDate = (task.dueAt ?? '').slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) continue;

          let reminderKind: 'task_due_soon' | 'task_overdue';
          if (dueDate < localDate) {
            if (dueDate < rolloutStartDate) {
              skippedPreRolloutOverdue += 1;
              continue;
            }
            reminderKind = 'task_overdue';
          } else {
            reminderKind = 'task_due_soon';
          }

          candidatesEvaluated += 1;
          const candidateIds = resolveCandidateRecipientIds(
            task,
            personById,
            teamById,
          );
          if (candidateIds.length === 0) {
            skippedNoEligibleRecipients += 1;
            continue;
          }

          const links = extractTaskLinkIds(task);
          const singleMatterId =
            links.matterIds.length === 1 ? links.matterIds[0] : null;
          const singleEnquiryId =
            links.enquiryIds.length === 1 ? links.enquiryIds[0] : null;
          const titlePrefix =
            reminderKind === 'task_overdue' ? 'Task overdue' : 'Task due soon';
          const detailText =
            reminderKind === 'task_overdue'
              ? `Task "${task.title}" was due on ${dueDate} and is still open.`
              : `Task "${task.title}" is due on ${dueDate}.`;

          let sentForTask = 0;
          for (const recipientId of candidateIds) {
            const candidateNotif: NotificationItem = {
              id: 'NTF-CHECK',
              recipientId,
              kind: reminderKind,
              title: `${titlePrefix}: ${task.title}`,
              detail: detailText,
              href: '/tasks',
              recordId: task.id,
              ...(singleMatterId ? { matterId: singleMatterId } : {}),
              ...(singleEnquiryId ? { enquiryId: singleEnquiryId } : {}),
              createdAt: nowIso,
              read: false,
              byId: options.triggeredById,
            };
            const access = await canRecipientReceiveNotification(
              ctx,
              candidateNotif,
              {
                tenantConfig,
                knownMatterIds:
                  links.matterIds.length > 0 ? links.matterIds : undefined,
                knownTask: task,
                preloaded,
                suppressLog: true,
              },
            );
            if (!access.allowed) {
              continue;
            }

            const inserted = await taskRepo.recordTaskReminderState(ctx, {
              taskId: task.id,
              reminderKind,
              recipientPersonId: recipientId,
              dueAtSnapshot: dueDate,
              notifiedAtIso: nowIso,
            });
            if (!inserted) {
              skippedAlreadyNotified += 1;
              continue;
            }

            const notifId = await taskRepo.allocateNextNotificationId(ctx);
            const finalNotif: NotificationItem = {
              ...candidateNotif,
              id: notifId,
            };
            const queued = await enqueueNotificationInTx(tx, ctx, finalNotif, {
              byId: options.triggeredById,
              tenantConfig,
              knownMatterIds:
                access.matterIds && access.matterIds.length > 0
                  ? access.matterIds
                  : links.matterIds,
              knownTask: task,
              preloaded,
              recipientPerson: access.recipient,
              accessAlreadyVerified: true,
              targetPersonId: access.targetPersonId ?? null,
              targetOrganisationId: access.targetOrganisationId ?? null,
            });
            if (queued) {
              notificationsCreated += 1;
              sentForTask += 1;
            }
          }

          if (sentForTask === 0 && skippedAlreadyNotified === 0) {
            skippedNoEligibleRecipients += 1;
          }
        }
      }

      const summary: TaskRemindersJobSummary = {
        candidatesEvaluated,
        notificationsCreated,
        skippedPreRolloutOverdue,
        skippedAlreadyNotified,
        skippedNoEligibleRecipients,
      };
      console.info(
        JSON.stringify({
          level: 'info',
          event: 'task_reminders.completed',
          tenantId: ctx.tenantId,
          correlationId: ctx.correlationId,
          localDate,
          rolloutStartDate,
          candidatesEvaluated,
          notificationsCreated,
          skippedPreRolloutOverdue,
          skippedAlreadyNotified,
          skippedNoEligibleRecipients,
        }),
      );
      return {
        result: { summary },
        summary,
      };
    },
  });

  if (
    jobOutcome.outcome === 'executed' &&
    jobOutcome.result.summary.notificationsCreated > 0
  ) {
    await drainNotificationOutboxesBestEffort(
      ctx,
      tenantConfig,
      options.triggeredById,
      {
        emailSender: options.emailSender,
        teamsNotifier: options.teamsNotifier,
      },
    );
  }

  return jobOutcome;
}
