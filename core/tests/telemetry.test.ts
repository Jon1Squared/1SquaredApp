import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManagedIdentityCredential } from '@azure/identity';
import {
  emitPlatformStartupTelemetry,
  emitTenantTelemetryEvent,
  emitTenantTelemetryException,
  initializeAzureMonitorTelemetry,
  PlatformTelemetryRecorder,
  sanitizeTelemetryProperties,
  shutdownAzureMonitorTelemetry,
} from '@platform/core';
import { executeCliJobRunner } from '../../scripts/run-job';

describe('S0-13b: Core Application Insights / OpenTelemetry telemetry emitter & PII scrubber', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('requires non-empty tenantId and validated correlationId on request/job events and rejects missing or platform tenantId', () => {
    const recorder = new PlatformTelemetryRecorder();

    expect(() =>
      emitTenantTelemetryEvent({
        eventName: 'matter.opened',
        tenantId: '',
        correlationId: 'corr-valid-123',
        recorder,
      }),
    ).toThrow(/TELEMETRY_TENANT_REQUIRED/);

    expect(() =>
      emitTenantTelemetryEvent({
        eventName: 'matter.opened',
        tenantId: 'platform',
        correlationId: 'corr-valid-123',
        recorder,
      }),
    ).toThrow(/TELEMETRY_TENANT_REQUIRED/);

    expect(() =>
      emitTenantTelemetryEvent({
        eventName: 'matter.opened',
        tenantId: 'not-a-law-firm',
        correlationId: 'bad header with spaces <script>',
        recorder,
      }),
    ).toThrow(/TELEMETRY_CORRELATION_REQUIRED/);

    const valid = emitTenantTelemetryEvent({
      eventName: 'matter.opened',
      tenantId: 'not-a-law-firm',
      correlationId: 'corr-valid-001',
      properties: {
        matterId: 'M-000001',
        durationMs: 42,
      },
      recorder,
    });

    expect(valid.tenantId).toBe('not-a-law-firm');
    expect(valid.correlationId).toBe('corr-valid-001');
    expect(valid.properties).toEqual({
      matterId: 'M-000001',
      durationMs: 42,
    });
  });

  it('recursively strips personal data, client content, SQL queries/parameters, and tokens across nested objects, arrays, and Error.message while preserving operational metadata', () => {
    const recorder = new PlatformTelemetryRecorder();

    const eventEntry = emitTenantTelemetryEvent({
      eventName: 'request.completed',
      tenantId: 'not-a-law-firm',
      correlationId: 'corr-scrub-001',
      properties: {
        route: '/api/matters/extract',
        statusCode: 200,
        durationMs: 118,
        recordId: 'M-000009',
        // Top-level deny-list fields
        email: 'client@notalawfirm.example',
        upn: 'rhian@notalawfirm.example',
        preferred_username: 'rhian@notalawfirm.example',
        entraObjectId: '11111111-2222-3333-4444-555555555555',
        oid: '11111111-2222-3333-4444-555555555555',
        sub: 'sub-user-001',
        firstName: 'Carys',
        surname: 'Jenkins',
        displayName: 'Dr Carys Jenkins',
        phone: '+44 7700 900123',
        postcode: 'CF10 1AA',
        dateOfBirth: '1980-04-12',
        niNumber: 'QQ123456C',
        salary: 95000,
        matterTitle: 'Confidential Share Purchase',
        legalName: 'Fictional Holdings Ltd',
        sql: 'SELECT * FROM people WHERE email = $1',
        parameters: ['client@notalawfirm.example'],
        authorization: 'Bearer secret-jwt-value',
        cookie: 'onesquared_session=secret',
        apiKey: 'sk-ant-api03-supersecretvalue',
        // Nested object & array
        nested: {
          step: 'conflict_check',
          matchCount: 2,
          addresses: [{ line1: '10 Cathedral Road', postcode: 'CF11 9LJ' }],
          notes: 'Sensitive attendance note body',
          extractedText: 'Privileged letter instructions',
        },
        items: [
          {
            itemId: 'IT-1',
            name: 'Mr Evan Price',
            bankAccountNumber: '12345678',
            sortCode: '12-34-56',
            status: 'ok',
          },
        ],
        freeTextStatus:
          'Contacted user client@notalawfirm.example with Bearer abc.def.ghi and key sk-ant-secret12345',
      },
      recorder,
    });

    expect(eventEntry.properties).toEqual({
      route: '/api/matters/extract',
      statusCode: 200,
      durationMs: 118,
      recordId: 'M-000009',
      nested: {
        step: 'conflict_check',
        matchCount: 2,
      },
      items: [
        {
          itemId: 'IT-1',
          status: 'ok',
        },
      ],
      freeTextStatus:
        'Contacted user [REDACTED_EMAIL] with [REDACTED_TOKEN] and key [REDACTED_TOKEN]',
    });

    const rawError = Object.assign(
      new Error(
        'Auth failed for partner@notalawfirm.example using Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123456789',
      ),
      { code: 'AUTH_TOKEN_REJECTED' },
    );
    const exceptionEntry = emitTenantTelemetryException({
      eventName: 'auth.callback.failed',
      tenantId: 'not-a-law-firm',
      correlationId: 'corr-scrub-002',
      error: rawError,
      properties: {
        provider: 'entra_oidc',
        clientSecret: 'top-secret',
      },
      recorder,
    });

    expect(exceptionEntry.errorName).toBe('Error');
    expect(exceptionEntry.errorCode).toBe('AUTH_TOKEN_REJECTED');
    expect('errorMessage' in exceptionEntry).toBe(false);
    expect(JSON.stringify(exceptionEntry)).not.toContain('Auth failed');
    expect(JSON.stringify(exceptionEntry)).not.toContain('notalawfirm.example');
    expect(JSON.stringify(exceptionEntry)).not.toContain('eyJ');
    expect(exceptionEntry.properties).toEqual({
      provider: 'entra_oidc',
    });

    expect(
      sanitizeTelemetryProperties({
        prompt: 'Summarise client instructions',
        safeCount: 3,
      }),
    ).toEqual({ safeCount: 3 });
  });

  it('strips special-category HR, network identifier, file/message content and search input keys at every depth (R427)', () => {
    const newlyDeniedKeys = {
      ethnicity: 'invented-value',
      religion: 'invented-value',
      disability: 'invented-value',
      health: 'invented-value',
      medical: 'invented-value',
      gender: 'invented-value',
      sexualOrientation: 'invented-value',
      nationality: 'invented-value',
      ip: '203.0.113.7',
      ipAddress: '203.0.113.7',
      fileName: 'Invented Client Letter.docx',
      filename: 'Invented Client Letter.docx',
      subject: 'Invented email subject',
      content: 'Invented message content',
      html: '<p>Invented body</p>',
      search: 'invented search',
      searchTerm: 'invented search',
      q: 'invented query',
    };
    for (const [key, value] of Object.entries(newlyDeniedKeys)) {
      expect(
        sanitizeTelemetryProperties({ [key]: value, safeCount: 1 }),
        key,
      ).toEqual({ safeCount: 1 });
      expect(
        sanitizeTelemetryProperties({ nested: [{ [key]: value, step: 'ok' }] }),
        `nested ${key}`,
      ).toEqual({ nested: [{ step: 'ok' }] });
    }
  });

  it('handles start-up lifecycle events without a user request via emitPlatformStartupTelemetry and performs zero network calls when APPLICATIONINSIGHTS_CONNECTION_STRING is unset (R413)', async () => {
    const recorder = new PlatformTelemetryRecorder();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const initRes = await initializeAzureMonitorTelemetry({
      connectionString: '',
      recorder,
    });
    expect(initRes.enabled).toBe(false);
    expect(recorder.isAzureMonitorInitialised()).toBe(false);

    const multiTenantStartup = emitPlatformStartupTelemetry({
      eventName: 'platform.runtime.started',
      hostingMode: 'multi_tenant',
      configuredTenantId: 'not-a-law-firm',
      properties: {
        environment: 'test',
        secret: 'never-logged',
      },
      recorder,
    });
    expect(multiTenantStartup.kind).toBe('startup');
    expect(multiTenantStartup.tenantId).toBe('platform');
    expect(multiTenantStartup.correlationId).toMatch(/^startup-[0-9a-f-]{36}$/i);
    expect(multiTenantStartup.properties).toEqual({
      environment: 'test',
      scope: 'platform_startup',
      lifecycleScope: 'platform_startup',
      hostingMode: 'multi_tenant',
    });

    const singleTenantStartup = emitPlatformStartupTelemetry({
      eventName: 'platform.runtime.started',
      hostingMode: 'single_tenant',
      configuredTenantId: 'not-a-law-firm',
      correlationId: 'startup-custom-001',
      recorder,
    });
    expect(singleTenantStartup.tenantId).toBe('not-a-law-firm');
    expect(singleTenantStartup.correlationId).toBe('startup-custom-001');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe('Azure Monitor loader options (R422, R423)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function captureLoader() {
      const useAzureMonitor = vi.fn();
      const loadAzureMonitor = async () =>
        ({ useAzureMonitor }) as unknown as typeof import('@azure/monitor-opentelemetry');
      return { useAzureMonitor, loadAzureMonitor };
    }

    it('passes a ManagedIdentityCredential for AZURE_CLIENT_ID and disables every auto-instrumentation', async () => {
      vi.stubEnv('AZURE_CLIENT_ID', '00000000-0000-0000-0000-00000000c1d0');
      vi.stubEnv('PLATFORM_ENVIRONMENT', 'test');
      const { useAzureMonitor, loadAzureMonitor } = captureLoader();
      const recorder = new PlatformTelemetryRecorder();

      const res = await initializeAzureMonitorTelemetry({
        connectionString: 'InstrumentationKey=00000000-0000-0000-0000-000000000000',
        recorder,
        loadAzureMonitor,
      });

      expect(res.enabled).toBe(true);
      expect(useAzureMonitor).toHaveBeenCalledTimes(1);
      const opts = useAzureMonitor.mock.calls[0][0];
      expect(opts.azureMonitorExporterOptions.credential).toBeInstanceOf(
        ManagedIdentityCredential,
      );
      for (const key of [
        'http',
        'postgreSql',
        'mongoDb',
        'mySql',
        'redis',
        'redis4',
        'azureSdk',
      ]) {
        expect(opts.instrumentationOptions[key], key).toEqual({ enabled: false });
      }
    });

    it('fails closed when telemetry is enabled outside dev without AZURE_CLIENT_ID', async () => {
      vi.stubEnv('AZURE_CLIENT_ID', '');
      vi.stubEnv('PLATFORM_ENVIRONMENT', 'live');
      const { useAzureMonitor, loadAzureMonitor } = captureLoader();
      const recorder = new PlatformTelemetryRecorder();

      const err = await initializeAzureMonitorTelemetry({
        connectionString: 'InstrumentationKey=00000000-0000-0000-0000-000000000000',
        recorder,
        loadAzureMonitor,
      }).catch((e: unknown) => e as Error);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message.split(':')[0]).toBe(
        'TELEMETRY_MANAGED_IDENTITY_REQUIRED',
      );
      expect((err as Error).message).toBe(
        'TELEMETRY_MANAGED_IDENTITY_REQUIRED: AZURE_CLIENT_ID must name the managed identity used to export telemetry outside dev.',
      );
      expect(useAzureMonitor).not.toHaveBeenCalled();
      expect(recorder.isAzureMonitorInitialised()).toBe(false);
    });

    it('flushes and shuts down Azure Monitor only when initialised, swallowing flush errors and timeouts (R485)', async () => {
      vi.stubEnv('AZURE_CLIENT_ID', '00000000-0000-0000-0000-00000000c1d0');
      vi.stubEnv('PLATFORM_ENVIRONMENT', 'test');
      const useAzureMonitor = vi.fn();
      const shutdownAzureMonitor = vi.fn(async () => {});
      const loadAzureMonitor = vi.fn(
        async () =>
          ({
            useAzureMonitor,
            shutdownAzureMonitor,
          }) as unknown as typeof import('@azure/monitor-opentelemetry'),
      );
      const recorder = new PlatformTelemetryRecorder();

      // Not initialised yet -> zero calls
      const beforeInit = await shutdownAzureMonitorTelemetry({
        recorder,
        loadAzureMonitor,
      });
      expect(beforeInit).toEqual({ flushed: false });
      expect(loadAzureMonitor).not.toHaveBeenCalled();

      await initializeAzureMonitorTelemetry({
        connectionString: 'InstrumentationKey=00000000-0000-0000-0000-000000000000',
        recorder,
        loadAzureMonitor,
      });
      expect(recorder.isAzureMonitorInitialised()).toBe(true);

      const afterInit = await shutdownAzureMonitorTelemetry({
        recorder,
        loadAzureMonitor,
      });
      expect(afterInit).toEqual({ flushed: true });
      expect(shutdownAzureMonitor).toHaveBeenCalledTimes(1);
      expect(recorder.isAzureMonitorInitialised()).toBe(false);

      // Rejection in shutdownAzureMonitor is swallowed and flag still resets
      await initializeAzureMonitorTelemetry({
        connectionString: 'InstrumentationKey=00000000-0000-0000-0000-000000000000',
        recorder,
        loadAzureMonitor: async () =>
          ({
            useAzureMonitor,
            shutdownAzureMonitor: async () => {
              throw new Error('flush failed');
            },
          }) as unknown as typeof import('@azure/monitor-opentelemetry'),
      });
      const failedFlush = await shutdownAzureMonitorTelemetry({
        recorder,
        loadAzureMonitor: async () =>
          ({
            useAzureMonitor,
            shutdownAzureMonitor: async () => {
              throw new Error('flush failed');
            },
          }) as unknown as typeof import('@azure/monitor-opentelemetry'),
      });
      expect(failedFlush).toEqual({ flushed: false });
      expect(recorder.isAzureMonitorInitialised()).toBe(false);

      // Timeout is bounded and resets initialised flag
      await initializeAzureMonitorTelemetry({
        connectionString: 'InstrumentationKey=00000000-0000-0000-0000-000000000000',
        recorder,
        loadAzureMonitor,
      });
      const timedOutFlush = await shutdownAzureMonitorTelemetry({
        recorder,
        timeoutMs: 50,
        loadAzureMonitor: async () =>
          ({
            useAzureMonitor,
            shutdownAzureMonitor: () => new Promise<void>(() => {}),
          }) as unknown as typeof import('@azure/monitor-opentelemetry'),
      });
      expect(timedOutFlush).toEqual({ flushed: false });
      expect(recorder.isAzureMonitorInitialised()).toBe(false);
    });

    it('initialises and flushes Azure Monitor around real CLI jobs in executeCliJobRunner whilst skipping --list, and still flushes on fatal errors (R485)', async () => {
      vi.stubEnv('AZURE_CLIENT_ID', '00000000-0000-0000-0000-00000000c1d0');
      vi.stubEnv('PLATFORM_ENVIRONMENT', 'test');

      const events: string[] = [];
      const useAzureMonitor = vi.fn(() => {
        events.push('useAzureMonitor');
      });
      const shutdownAzureMonitor = vi.fn(async () => {
        events.push('shutdownAzureMonitor');
      });
      const loadAzureMonitor = async () =>
        ({
          useAzureMonitor,
          shutdownAzureMonitor,
        }) as unknown as typeof import('@azure/monitor-opentelemetry');
      const recorder = new PlatformTelemetryRecorder();

      const stdoutLines: string[] = [];
      const listExit = await executeCliJobRunner(
        ['node', 'dist/jobs/run-job.mjs', '--list'],
        {
          stdout: (line) => stdoutLines.push(line),
          telemetryInitOptions: {
            connectionString: 'InstrumentationKey=00000000-0000-0000-0000-000000000000',
            recorder,
            loadAzureMonitor,
          },
          telemetryShutdownOptions: {
            recorder,
            loadAzureMonitor,
          },
        },
      );
      expect(listExit).toBe(0);
      expect(events).toEqual([]);

      // Normal registered job invocation (`outbox-drain` against a disabled invented tenant registry)
      vi.stubEnv(
        'PLATFORM_TENANT_REGISTRY_JSON',
        JSON.stringify({
          schemaVersion: '1.0.0',
          environment: 'test',
          hostingMode: 'multi_tenant',
          tenants: [
            {
              tenantId: 'invented-disabled-firm',
              slug: 'invented_disabled_firm',
              environment: 'test',
              enabled: false,
              postgresHost: '127.0.0.1',
              postgresDatabaseName: 'pg_tenant_invented_disabled_firm_test',
              postgresRoleName: 'role_tenant_invented_disabled_firm_test',
              keyVaultUri: 'https://kv-inventeddisabled-test.vault.azure.net/',
              packageDir: 'client-not-a-law-firm',
              timeZone: 'Europe/London',
            },
          ],
        }),
      );

      stdoutLines.length = 0;
      const runExit = await executeCliJobRunner(
        ['node', 'dist/jobs/run-job.mjs', 'outbox-drain'],
        {
          stdout: (line) => {
            events.push('stdout');
            stdoutLines.push(line);
          },
          telemetryInitOptions: {
            connectionString: 'InstrumentationKey=00000000-0000-0000-0000-000000000000',
            recorder,
            loadAzureMonitor,
          },
          telemetryShutdownOptions: {
            recorder,
            loadAzureMonitor,
          },
        },
      );
      expect(runExit).toBe(0);
      expect(events).toEqual(['useAzureMonitor', 'stdout', 'shutdownAzureMonitor']);
      expect(JSON.parse(stdoutLines[0]!)).toMatchObject({
        event: 'job.outbox-drain.completed',
        succeededCount: 0,
        skippedCount: 0,
        failedCount: 0,
        failedPermanentCount: 0,
      });
      expect(recorder.isAzureMonitorInitialised()).toBe(false);

      // Fatal runner error still flushes before rejecting
      events.length = 0;
      vi.stubEnv('PLATFORM_TENANT_REGISTRY_JSON', '{invalid-json');
      await expect(
        executeCliJobRunner(['node', 'dist/jobs/run-job.mjs', 'migrate'], {
          telemetryInitOptions: {
            connectionString: 'InstrumentationKey=00000000-0000-0000-0000-000000000000',
            recorder,
            loadAzureMonitor,
          },
          telemetryShutdownOptions: {
            recorder,
            loadAzureMonitor,
          },
        }),
      ).rejects.toThrow(/TENANT_REGISTRY_ERROR/);
      expect(events).toEqual(['useAzureMonitor', 'shutdownAzureMonitor']);
      expect(recorder.isAzureMonitorInitialised()).toBe(false);
    });
  });
});
