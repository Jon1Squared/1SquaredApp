import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as addressLookupRoute from '@/app/api/address-lookup/route';
import {
  clearAddressLookupCaches,
  resolveAddressSuggestion,
  searchAddressSuggestions,
} from '@/domain/addressLookup';
import { resetAddressLookupNotConfiguredWarningForTests } from '@/server/addressLookupService';
import { setTestEntraSessionOverride } from '@/server/entraAuth';

const ORIGINAL_IDEAL_KEY = process.env.IDEAL_POSTCODES_API_KEY;
const ORIGINAL_FETCH = globalThis.fetch;

const TEST_SESSION = {
  personId: 'P-000002',
  tenantId: 'not-a-law-firm',
  oid: '00000000-0000-4000-8000-000000000002',
  tid: '00000000-0000-4000-8000-000000000099',
  sub: 'P-000002',
  email: 'dafydd.evans@notalawfirm.example',
  displayName: 'Dafydd Evans',
  entraRoles: [],
  mappedRoles: ['fee_earner'],
  entraGroups: [],
  mfaVerified: true,
  amr: ['pwd', 'mfa'],
  authenticatedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
};

function getPostHandler(): (req: Request) => Promise<Response> {
  const post = (
    addressLookupRoute as unknown as {
      POST?: (req: Request) => Promise<Response>;
    }
  ).POST;
  expect(typeof post).toBe('function');
  return post!;
}

function makePostRequest(
  body: unknown,
  options?: { url?: string; headers?: Record<string, string> },
): Request {
  return new Request(options?.url ?? 'http://localhost:3000/api/address-lookup', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers ?? {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('S0-01 & S1-01 (R371): /api/address-lookup POST route, GET 405 stub, and addressLookup client helper', () => {
  beforeEach(() => {
    clearAddressLookupCaches();
    resetAddressLookupNotConfiguredWarningForTests();
    setTestEntraSessionOverride(TEST_SESSION);
    delete process.env.IDEAL_POSTCODES_API_KEY;
  });

  afterEach(() => {
    clearAddressLookupCaches();
    resetAddressLookupNotConfiguredWarningForTests();
    setTestEntraSessionOverride(null);
    if (ORIGINAL_IDEAL_KEY === undefined) {
      delete process.env.IDEAL_POSTCODES_API_KEY;
    } else {
      process.env.IDEAL_POSTCODES_API_KEY = ORIGINAL_IDEAL_KEY;
    }
    globalThis.fetch = ORIGINAL_FETCH;
    vi.restoreAllMocks();
  });

  it('returns 401 without a session on POST (setTestEntraSessionOverride(undefined))', async () => {
    const post = getPostHandler();
    setTestEntraSessionOverride(undefined);
    const res = await post(makePostRequest({ q: 'CF10' }));
    expect(res.status).toBe(401);
  });

  it('rejects GET with HTTP 405 and Allow: POST without reading query params or calling Ideal Postcodes', async () => {
    process.env.IDEAL_POSTCODES_API_KEY = 'test-ideal-postcodes-key-placeholder';
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const res = await addressLookupRoute.GET(
      new Request('http://localhost:3000/api/address-lookup?q=CF10%201AA'),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
    const json = (await res.json()) as { code?: string };
    expect(json.code).toBe('METHOD_NOT_ALLOWED');
    expect(fetchSpy).not.toHaveBeenCalled();

    const idRes = await addressLookupRoute.GET(
      new Request('http://localhost:3000/api/address-lookup?id=paf_1001'),
    );
    expect(idRes.status).toBe(405);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ignores URL query params on POST and validates JSON bodies cleanly', async () => {
    const post = getPostHandler();
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const queryOnlyRes = await post(
      makePostRequest({}, { url: 'http://localhost:3000/api/address-lookup?q=CF11%209LJ' }),
    );
    expect(queryOnlyRes.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();

    const badJsonRes = await post(makePostRequest('{invalid json'));
    expect(badJsonRes.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns 503 with "Address lookup isn\'t configured" when the key is unset or an unresolved Key Vault reference, logs tenantId and correlationId without query text (R230), and searchAddressSuggestions sends POST JSON', async () => {
    const post = getPostHandler();
    delete process.env.IDEAL_POSTCODES_API_KEY;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const unsetRes = await post(makePostRequest({ q: 'CF10 1AA' }));
    expect(unsetRes.status).toBe(503);
    const unsetJson = (await unsetRes.json()) as {
      code?: string;
      message?: string;
    };
    expect(unsetJson.code).toBe('NOT_CONFIGURED');
    expect(unsetJson.message).toBe("Address lookup isn't configured");

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const rawWarnPayload = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(rawWarnPayload).not.toContain('CF10');
    expect(rawWarnPayload).not.toContain('1AA');
    const parsedWarn = JSON.parse(rawWarnPayload) as {
      event?: string;
      tenantId?: string;
      correlationId?: string;
    };
    expect(parsedWarn.event).toBe('address_lookup.not_configured');
    expect(parsedWarn.tenantId).toBe('not-a-law-firm');
    expect(parsedWarn.correlationId).toMatch(/^corr-addr-[0-9a-f-]{36}$/i);

    process.env.IDEAL_POSTCODES_API_KEY =
      '@Microsoft.KeyVault(SecretUri=https://kv-test.vault.azure.net/secrets/ideal-postcodes-api-key/)';

    const kvRes = await post(makePostRequest({ q: 'CF10 1AA' }));
    expect(kvRes.status).toBe(503);
    const kvJson = (await kvRes.json()) as {
      code?: string;
      message?: string;
    };
    expect(kvJson.code).toBe('NOT_CONFIGURED');
    expect(kvJson.message).toBe("Address lookup isn't configured");

    // Wire fetch to the POST route handler and assert client helper uses POST with JSON body and no query string
    const clientRequests: Array<{ url: string; method?: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const pathStr = typeof input === 'string' ? input : input.toString();
      clientRequests.push({
        url: pathStr,
        method: init?.method,
        body: init?.body,
      });
      return post(
        new Request(`http://localhost:3000${pathStr}`, {
          method: init?.method,
          headers: init?.headers,
          body: init?.body,
        }),
      );
    }) as unknown as typeof fetch;

    const clientResult = await searchAddressSuggestions('CF10 1AA');
    expect(clientResult.suggestions).toEqual([]);
    expect(clientResult.error).toBe("Address lookup isn't configured");
    expect(clientRequests).toHaveLength(1);
    expect(clientRequests[0]!.url).toBe('/api/address-lookup');
    expect(clientRequests[0]!.method).toBe('POST');
    expect(JSON.parse(String(clientRequests[0]!.body))).toEqual({ q: 'CF10 1AA' });
  });

  it('validates client-supplied x-correlation-id and replaces unsafe or over-long values with corr-addr-… (R237)', async () => {
    const post = getPostHandler();
    delete process.env.IDEAL_POSTCODES_API_KEY;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1. Valid bounded header is preserved
    resetAddressLookupNotConfiguredWarningForTests();
    await post(
      makePostRequest(
        { q: 'CF10 1AA' },
        { headers: { 'x-correlation-id': 'client-req:12345_ok.1' } },
      ),
    );
    const validWarn = JSON.parse(String(warnSpy.mock.calls[0]?.[0] ?? '')) as {
      correlationId?: string;
    };
    expect(validWarn.correlationId).toBe('client-req:12345_ok.1');

    // 2. Header containing unsafe characters or a newline is replaced
    warnSpy.mockClear();
    resetAddressLookupNotConfiguredWarningForTests();
    await post(
      {
        url: 'http://localhost:3000/api/address-lookup',
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'x-correlation-id'
              ? 'corr-injected\n{"event":"forged"}'
              : null,
        },
        json: async () => ({ q: 'CF10 1AA' }),
      } as unknown as Request,
    );
    const newlineWarn = JSON.parse(
      String(warnSpy.mock.calls[0]?.[0] ?? ''),
    ) as {
      correlationId?: string;
    };
    expect(newlineWarn.correlationId).toMatch(/^corr-addr-[0-9a-f-]{36}$/i);

    // 3. Header longer than 128 characters is replaced
    warnSpy.mockClear();
    resetAddressLookupNotConfiguredWarningForTests();
    await post(
      makePostRequest(
        { q: 'CF10 1AA' },
        { headers: { 'x-correlation-id': 'a'.repeat(129) } },
      ),
    );
    const overlongWarn = JSON.parse(
      String(warnSpy.mock.calls[0]?.[0] ?? ''),
    ) as {
      correlationId?: string;
    };
    expect(overlongWarn.correlationId).toMatch(/^corr-addr-[0-9a-f-]{36}$/i);
  });

  it('with the key set and fetch mocked, the outbound URL carries the server key and the response body contains no key', async () => {
    const post = getPostHandler();
    const serverKey = 'test-ideal-postcodes-key-placeholder';
    process.env.IDEAL_POSTCODES_API_KEY = serverKey;

    const outboundUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      outboundUrls.push(urlStr);
      return new Response(
        JSON.stringify({
          result: {
            hits: [
              {
                id: 'paf_1001',
                suggestion: '10 Cathedral Road, Cardiff, CF11 9LJ',
                udprn: 1001,
              },
              {
                id: 'paf_1002',
                suggestion: '12 Cathedral Road, Cardiff, CF11 9LJ',
                udprn: 1002,
              },
            ],
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }) as unknown as typeof fetch;

    const res = await post(makePostRequest({ q: 'CF11 9LJ' }));
    expect(res.status).toBe(200);
    expect(outboundUrls).toHaveLength(1);
    expect(outboundUrls[0]).toContain(
      `api_key=${encodeURIComponent(serverKey)}`,
    );

    const rawBody = await res.text();
    expect(rawBody).not.toContain(serverKey);
    const parsed = JSON.parse(rawBody) as {
      suggestions: Array<{ id: string; suggestion: string; udprn?: number }>;
    };
    expect(parsed.suggestions).toEqual([
      {
        id: 'paf_1001',
        suggestion: '10 Cathedral Road, Cardiff, CF11 9LJ',
        udprn: 1001,
      },
      {
        id: 'paf_1002',
        suggestion: '12 Cathedral Road, Cardiff, CF11 9LJ',
        udprn: 1002,
      },
    ]);
  });

  it('a query that is too short returns an empty list without calling fetch', async () => {
    const post = getPostHandler();
    process.env.IDEAL_POSTCODES_API_KEY = 'test-ideal-postcodes-key-placeholder';
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const res = await post(makePostRequest({ q: 'ab' }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { suggestions: unknown[] };
    expect(body.suggestions).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    const clientShort = await searchAddressSuggestions('a');
    expect(clientShort.suggestions).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('resolves an address ID via POST JSON and rejects invalid IDs without calling fetch', async () => {
    const post = getPostHandler();
    const serverKey = 'test-ideal-postcodes-key-placeholder';
    process.env.IDEAL_POSTCODES_API_KEY = serverKey;

    const fetchSpy = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          result: {
            line_1: '10 Cathedral Road',
            line_2: 'Pontcanna',
            line_3: '',
            post_town: 'Cardiff',
            county: 'South Glamorgan',
            postcode: 'CF11 9LJ',
            country: 'Wales',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const badRes = await post(makePostRequest({ id: '../bad/id' }));
    expect(badRes.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();

    const okRes = await post(makePostRequest({ id: 'paf_1001' }));
    expect(okRes.status).toBe(200);
    const rawText = await okRes.text();
    expect(rawText).not.toContain(serverKey);

    const resolveCalls: Array<{ url: string; method?: string; body?: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const pathStr = typeof input === 'string' ? input : input.toString();
      resolveCalls.push({
        url: pathStr,
        method: init?.method,
        body: init?.body,
      });
      if (pathStr === '/api/address-lookup' && init?.method === 'POST') {
        return new Response(rawText, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${pathStr}`);
    }) as unknown as typeof fetch;

    const resolved = await resolveAddressSuggestion('paf_1001');
    expect(resolved.error).toBeUndefined();
    expect(resolved.address).toEqual({
      line1: '10 Cathedral Road',
      line2: 'Pontcanna',
      town: 'Cardiff',
      county: 'South Glamorgan',
      postcode: 'CF11 9LJ',
      country: 'Wales',
    });
    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0]!.url).toBe('/api/address-lookup');
    expect(resolveCalls[0]!.method).toBe('POST');
    expect(JSON.parse(String(resolveCalls[0]!.body))).toEqual({ id: 'paf_1001' });
  });

  it('S1-11 regression (Item 34): PersonFormClient and EnquiryFormClient use POST address-lookup pickers without auto-selecting suggestions[0] or scanning in-memory records', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const personSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/components/PersonFormClient.tsx'),
      'utf8',
    );
    const enquirySrc = fs.readFileSync(
      path.join(process.cwd(), 'src/components/EnquiryFormClient.tsx'),
      'utf8',
    );

    for (const [name, src] of [
      ['PersonFormClient.tsx', personSrc],
      ['EnquiryFormClient.tsx', enquirySrc],
    ] as const) {
      expect(src, `${name} should call searchAddressSuggestions`).toContain(
        'searchAddressSuggestions(',
      );
      expect(src, `${name} should resolve chosen suggestion via resolveAddressSuggestion`).toContain(
        'resolveAddressSuggestion(',
      );
      // Never auto-select the first returned premise (`suggestions[0]`) without user interaction
      expect(src, `${name} must not auto-select suggestions[0]`).not.toMatch(
        /suggestions\s*\[\s*0\s*\]|suggestions\.at\(\s*0\s*\)/,
      );
      // Never copy addresses by scanning in-memory people/organisations on postcode lookup
      expect(src, `${name} must not scan in-memory people on postcode lookup`).not.toMatch(
        /people\.find\([^)]*postcode/i,
      );
      expect(src, `${name} must not scan in-memory organisations on postcode lookup`).not.toMatch(
        /organisations\.find\([^)]*postcode/i,
      );
    }

    // Both forms render multiple selectable premises (`listbox` / `option` or dropdown list) for explicit user choice
    expect(personSrc).toContain('aria-label="Matching UK addresses"');
    expect(personSrc).toContain('modalAddressSuggestions.map(');
    expect(enquirySrc).toContain('aria-label="Address suggestions"');
    expect(enquirySrc).toContain('addressSuggestions.map(');
  });
});
