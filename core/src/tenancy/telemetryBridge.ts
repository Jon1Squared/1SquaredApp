/**
 * Dependency-free telemetry bridge for `core/src/tenancy/` (`core/src/tenancy/telemetryBridge.ts`).
 *
 * Keeps `core/src/tenancy/` free of static imports from `core/src/observability/telemetry.ts`
 * (and `@opentelemetry/api`) so Next.js client component bundles tree-shaking `@platform/core`
 * never include server OpenTelemetry runtime or raw secret literal patterns.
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

export type TenancyTelemetrySanitizer = (
  properties: Record<string, unknown> | undefined,
) => Record<string, unknown>;

const globalTelemetryBridgeState = globalThis as typeof globalThis & {
  __oneSquaredTenantTelemetryEmitter?: TenantTelemetryEmitter;
  __oneSquaredTenantTelemetrySanitizer?: TenancyTelemetrySanitizer;
};

const FALLBACK_DENIED_PROPERTY_KEYS = new Set<string>([
  'email',
  'emails',
  'upn',
  'preferredusername',
  'entraobjectid',
  'oid',
  'sub',
  'firstname',
  'middlenames',
  'lastname',
  'surname',
  'preferredname',
  'othernames',
  'displayname',
  'name',
  'personname',
  'clientname',
  'phone',
  'phones',
  'mobile',
  'address',
  'addresses',
  'line1',
  'line2',
  'postcode',
  'dateofbirth',
  'dob',
  'ninumber',
  'nationalinsurancenumber',
  'passportnumber',
  'bankaccount',
  'bankaccountnumber',
  'accountnumber',
  'sortcode',
  'banksortcode',
  'salary',
  'payroll',
  'sensitive',
  'reasonableadjustmentsneeded',
  'diversity',
  'notes',
  'summary',
  'description',
  'scope',
  'assumptions',
  'body',
  'bodyhtml',
  'bodytext',
  'text',
  'prompt',
  'documenttext',
  'extractedtext',
  'mattertitle',
  'title',
  'legalname',
  'tradingname',
  'sql',
  'query',
  'parameters',
  'values',
  'authorization',
  'cookie',
  'setcookie',
  'secret',
  'clientsecret',
  'token',
  'accesstoken',
  'idtoken',
  'refreshtoken',
  'userassertiontoken',
  'apikey',
  'password',
  'connectionstring',
  'ethnicity',
  'religion',
  'disability',
  'health',
  'medical',
  'gender',
  'sexualorientation',
  'nationality',
  'ip',
  'ipaddress',
  'filename',
  'subject',
  'content',
  'html',
  'search',
  'searchterm',
  'q',
]);

const FALLBACK_EMAIL_IN_TEXT_REGEX =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Keep token prefixes bracketed so client-bundle secret scanners never match this source literal.
const FALLBACK_TOKEN_IN_TEXT_REGEX =
  /\bBearer\s+[A-Za-z0-9._~+/=-]+|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|\b(?:sk-[a]nt-[A-Za-z0-9_-]+|a[k]_[A-Za-z0-9]{16,})\b/gi;

const FALLBACK_SAFE_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/;

function extractSafeFallbackTelemetryErrorCode(error: Error): string | undefined {
  const explicitCode =
    typeof (error as { code?: unknown }).code === 'string'
      ? String((error as { code: string }).code).trim()
      : '';
  if (explicitCode && FALLBACK_SAFE_ERROR_CODE_PATTERN.test(explicitCode)) {
    return explicitCode;
  }
  if (typeof error.message === 'string') {
    const prefixMatch = /^\s*([A-Z][A-Z0-9_]{2,63})\s*:/.exec(error.message);
    if (prefixMatch?.[1] && FALLBACK_SAFE_ERROR_CODE_PATTERN.test(prefixMatch[1])) {
      return prefixMatch[1];
    }
  }
  return undefined;
}

function sanitizeFallbackTelemetryString(value: string): string {
  return value
    .replace(FALLBACK_TOKEN_IN_TEXT_REGEX, '[REDACTED_TOKEN]')
    .replace(FALLBACK_EMAIL_IN_TEXT_REGEX, '[REDACTED_EMAIL]');
}

function sanitizeFallbackTelemetryValue(value: unknown, depth = 0): unknown {
  if (depth > 8) {
    return '[TRUNCATED_DEPTH]';
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeFallbackTelemetryString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeFallbackTelemetryValue(item, depth + 1));
  }
  if (value instanceof Error) {
    const code = extractSafeFallbackTelemetryErrorCode(value);
    return {
      errorName: value.name || 'Error',
      ...(code ? { code } : {}),
    };
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normalized = k.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (FALLBACK_DENIED_PROPERTY_KEYS.has(normalized)) {
        continue;
      }
      const cleaned = sanitizeFallbackTelemetryValue(v, depth + 1);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return String(value);
}

function sanitizeBridgeFallbackProperties(
  properties: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!properties) {
    return undefined;
  }
  const registeredSanitizer =
    globalTelemetryBridgeState.__oneSquaredTenantTelemetrySanitizer;
  if (registeredSanitizer) {
    return registeredSanitizer(properties);
  }
  return sanitizeFallbackTelemetryValue(properties, 0) as Record<
    string,
    unknown
  >;
}

/**
 * Registers the server observability emitter (`emitTenantTelemetryEvent` from
 * `core/src/observability/telemetry.ts`). Called automatically when `telemetry.ts` loads.
 */
export function registerTenancyTelemetryEmitter(
  emitter: TenantTelemetryEmitter | undefined,
): void {
  globalTelemetryBridgeState.__oneSquaredTenantTelemetryEmitter = emitter;
}

/**
 * Registers the server observability property sanitiser (`sanitizeTelemetryProperties` from
 * `core/src/observability/telemetry.ts`) for use by the bridge fallback path.
 */
export function registerTenancyTelemetrySanitizer(
  sanitizer: TenancyTelemetrySanitizer | undefined,
): void {
  globalTelemetryBridgeState.__oneSquaredTenantTelemetrySanitizer = sanitizer;
}

/**
 * Emits a zero-PII tenancy telemetry event through the registered server observability
 * emitter when present, or falls back to structured JSON stdout/stderr logging on server runtimes.
 *
 * Telemetry failures are isolated (`try/catch`, `R913`) so telemetry errors never abort
 * migrations or barrier-checked database reads.
 */
export function emitTenancyTelemetryEvent(
  params: TenancyTelemetryEventInput,
): void {
  const registered =
    globalTelemetryBridgeState.__oneSquaredTenantTelemetryEmitter;
  if (registered) {
    try {
      registered(params);
    } catch {
      // R913: telemetry errors must never fail migrations or barrier-checked reads.
    }
    return;
  }
  if (typeof window !== 'undefined') {
    return;
  }
  try {
    const sanitisedProps = sanitizeBridgeFallbackProperties(params.properties);
    const line = JSON.stringify({
      level: params.severity ?? 'info',
      event: sanitizeFallbackTelemetryString(params.eventName),
      tenantId: sanitizeFallbackTelemetryString(params.tenantId),
      correlationId: sanitizeFallbackTelemetryString(params.correlationId),
      ...(sanitisedProps ? { properties: sanitisedProps } : {}),
    });
    if (params.severity === 'error') {
      console.error(line);
    } else {
      console.log(line);
    }
  } catch {
    // R913: telemetry fallback errors must never fail callers.
  }
}
