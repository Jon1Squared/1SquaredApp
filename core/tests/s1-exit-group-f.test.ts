import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  createDirectMigrationClient,
  emitTenantTelemetryException,
  getGlobalTenantPostgresPoolManager,
  PlatformTelemetryRecorder,
  resolveTenantFromVerifiedToken,
  sanitizeTelemetryProperties,
  TenantMigrationRunner,
  TenantPmsRepository,
  type TenantContext,
} from '@platform/core';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';

function makeTenantCtx(tenantId: string, correlationId: string): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: 'P-000001',
      name: 'Partner One',
      email: `p1@${tenantId}.example`,
      tenantId,
      roles: ['partner', 'admin'],
      mfaVerified: true,
    },
    correlationId,
    environment: 'test',
    hostingMode: 'multi_tenant',
  });
}

describe('Stage 1 exit review — Group F (R965 telemetry free-text removal & R966 PMS warning log)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  it('R965: emitTenantTelemetryException and property Error serialisation drop free-text error messages and keep errorName + errorCode only', () => {
    const recorder = new PlatformTelemetryRecorder();

    const freeTextErr = new Error('Matter ABC/123 for Jane Smith');
    const entry1 = emitTenantTelemetryException({
      eventName: 'matter.save_failed',
      tenantId: 'tenant-alpha',
      correlationId: 'corr-r965-alpha-1',
      error: freeTextErr,
      properties: { matterId: 'M-000101' },
      recorder,
    });

    expect(entry1.errorName).toBe('Error');
    expect(entry1.errorCode).toBeUndefined();
    expect('errorMessage' in entry1).toBe(false);
    const json1 = JSON.stringify(entry1);
    expect(json1).not.toContain('Matter ABC/123');
    expect(json1).not.toContain('Jane Smith');

    const codedPrefixErr = new TypeError(
      'STORAGE_CONFIG_ERROR: secret C:/vault/Jane Smith token missing',
    );
    const entry2 = emitTenantTelemetryException({
      eventName: 'storage.init_failed',
      tenantId: 'tenant-bravo',
      correlationId: 'corr-r965-bravo-1',
      error: codedPrefixErr,
      recorder,
    });

    expect(entry2.errorName).toBe('TypeError');
    expect(entry2.errorCode).toBe('STORAGE_CONFIG_ERROR');
    expect('errorMessage' in entry2).toBe(false);
    const json2 = JSON.stringify(entry2);
    expect(json2).not.toContain('Jane Smith');
    expect(json2).not.toContain('vault');

    const explicitCodeErr = Object.assign(
      new Error('Confidential detail for Jane Smith'),
      { code: 'EXPLICIT_R965_CODE' },
    );
    const entry3 = emitTenantTelemetryException({
      eventName: 'pms.sync_failed',
      tenantId: 'tenant-alpha',
      correlationId: 'corr-r965-alpha-2',
      error: explicitCodeErr,
      recorder,
    });
    expect(entry3.errorCode).toBe('EXPLICIT_R965_CODE');
    expect(JSON.stringify(entry3)).not.toContain('Jane Smith');

    const cleanedProps = sanitizeTelemetryProperties({
      nestedError: new Error('DOC_LOCKED: private client text for Jane Smith'),
      nestedFreeError: new Error('Matter ABC/123 for Jane Smith'),
    });
    expect(cleanedProps).toEqual({
      nestedError: { errorName: 'Error', code: 'DOC_LOCKED' },
      nestedFreeError: { errorName: 'Error' },
    });
    expect(JSON.stringify(cleanedProps)).not.toContain('Jane Smith');
    expect(JSON.stringify(cleanedProps)).not.toContain('ABC/123');

    // Two-tenant telemetry isolation
    expect(recorder.getRecentEntries({ tenantId: 'tenant-alpha' })).toHaveLength(2);
    expect(recorder.getRecentEntries({ tenantId: 'tenant-bravo' })).toHaveLength(1);
    expect(
      () =>
        emitTenantTelemetryException({
          eventName: 'matter.save_failed',
          tenantId: '',
          correlationId: 'corr-r965',
          error: freeTextErr,
          recorder,
        }),
    ).toThrow(/TELEMETRY_TENANT_REQUIRED/);
  });

  it('R966: warnIfCorruptMoneyText emits level="warn" and correlationId without exposing raw money text across two tenants', async () => {
    const tenantAlpha = 'tenant-alpha';
    const tenantBravo = 'tenant-bravo';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantAlpha, environment: 'test' },
        { tenantId: tenantBravo, environment: 'test' },
      ],
    });

    const ctxAlpha = makeTenantCtx(tenantAlpha, 'corr-r966-alpha-001');
    const ctxBravo = makeTenantCtx(tenantBravo, 'corr-r966-bravo-001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha, CORE_TENANT_MIGRATIONS);
    await runner.applyUp(ctxBravo, CORE_TENANT_MIGRATIONS);

    const alphaDirect = await createDirectMigrationClient({ ctx: ctxAlpha });
    const bravoDirect = await createDirectMigrationClient({ ctx: ctxBravo });
    try {
      await alphaDirect.query(
        `DELETE FROM public.pms_fee_earners WHERE tenant_id = $1 AND fee_earner_id = 'FE-R966-A'`,
        [tenantAlpha],
      );
      await bravoDirect.query(
        `DELETE FROM public.pms_fee_earners WHERE tenant_id = $1 AND fee_earner_id = 'FE-R966-B'`,
        [tenantBravo],
      );

      await alphaDirect.query(
        `INSERT INTO public.pms_fee_earners (
           tenant_id, fee_earner_id, name, grade, department, office, status, charge_out_rate_pence, payload_json
         ) VALUES (
           $1, 'FE-R966-A', 'Corrupt Row', 'Partner', 'Litigation', 'London', 'Active', 30000, $2::jsonb
         )`,
        [
          tenantAlpha,
          JSON.stringify({
            initials: 'R9',
            first_name: 'Corrupt',
            last_name: 'Row',
            annual_target_fees: 'CORRUPT_SECRET_TEXT_966',
          }),
        ],
      );
      await bravoDirect.query(
        `INSERT INTO public.pms_fee_earners (
           tenant_id, fee_earner_id, name, grade, department, office, status, charge_out_rate_pence, payload_json
         ) VALUES (
           $1, 'FE-R966-B', 'Valid Row', 'Partner', 'Corporate', 'London', 'Active', 25000, $2::jsonb
         )`,
        [
          tenantBravo,
          JSON.stringify({
            initials: 'BR',
            first_name: 'Valid',
            last_name: 'Row',
            annual_target_fees: 250000,
          }),
        ],
      );

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const pmsRepo = new TenantPmsRepository();

      await pmsRepo.listFeeEarnersOnly(ctxAlpha);
      await pmsRepo.listFeeEarnersOnly(ctxBravo);

      const corruptLogs = warnSpy.mock.calls
        .map((call) => String(call[0] ?? ''))
        .filter((msg) => msg.includes('pms.corrupt_money_text'));
      expect(corruptLogs).toHaveLength(1);
      const parsed = JSON.parse(corruptLogs[0]!) as Record<string, unknown>;
      expect(parsed).toEqual({
        level: 'warn',
        event: 'pms.corrupt_money_text',
        tenantId: tenantAlpha,
        correlationId: 'corr-r966-alpha-001',
        corruptCount: 1,
      });
      expect(corruptLogs[0]).not.toContain('CORRUPT_SECRET_TEXT_966');
    } finally {
      await alphaDirect.query(
        `DELETE FROM public.pms_fee_earners WHERE tenant_id = $1 AND fee_earner_id = 'FE-R966-A'`,
        [tenantAlpha],
      ).catch(() => undefined);
      await bravoDirect.query(
        `DELETE FROM public.pms_fee_earners WHERE tenant_id = $1 AND fee_earner_id = 'FE-R966-B'`,
        [tenantBravo],
      ).catch(() => undefined);
      await alphaDirect.end();
      await bravoDirect.end();
    }
  }, 45_000);
});
