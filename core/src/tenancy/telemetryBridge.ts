/**
 * Dependency-free telemetry bridge for `core/src/tenancy/` (`core/src/tenancy/telemetryBridge.ts`).
 *
 * Keeps `core/src/tenancy/` free of static imports from `core/src/observability/telemetry.ts`
 * (and `@opentelemetry/api`) so Next.js client component bundles tree-shaking `@platform/core`
 * never include server OpenTelemetry runtime or token-redaction patterns.
 */

export type TenancyTelemetrySeverity = 'info' | 'warn' | 'error';

export interface TenancyTelemetryEventInput {
  readonly eventName: string;
  readonly tenantId: string;
  readonly correlationId: string;
  readonly severity?: TenancyTelemetrySeverity;
  readonly properties?: Record<string, unknown>;
}

export type TenantTelemetryEmitter = (
  params: TenancyTelemetryEventInput,
) => void;

const globalTelemetryBridgeState = globalThis as typeof globalThis & {
  __oneSquaredTenantTelemetryEmitter?: TenantTelemetryEmitter;
};

/**
 * Registers the server observability emitter (`emitTenantTelemetryEvent` from
 * `core/src/observability/telemetry.ts`). Called automatically when `telemetry.ts` loads.
 */
export function registerTenancyTelemetryEmitter(
  emitter: TenantTelemetryEmitter,
): void {
  globalTelemetryBridgeState.__oneSquaredTenantTelemetryEmitter = emitter;
}

/**
 * Emits a zero-PII tenancy telemetry event through the registered server observability
 * emitter when present, or falls back to structured JSON stdout/stderr logging on server runtimes.
 */
export function emitTenancyTelemetryEvent(
  params: TenancyTelemetryEventInput,
): void {
  const registered =
    globalTelemetryBridgeState.__oneSquaredTenantTelemetryEmitter;
  if (registered) {
    registered(params);
    return;
  }
  if (typeof window !== 'undefined') {
    return;
  }
  const line = JSON.stringify({
    level: params.severity ?? 'info',
    event: params.eventName,
    tenantId: params.tenantId,
    correlationId: params.correlationId,
    ...(params.properties ? { properties: params.properties } : {}),
  });
  if (params.severity === 'error') {
    console.error(line);
  } else {
    console.log(line);
  }
}
