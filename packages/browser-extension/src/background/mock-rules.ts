// Pure helpers behind mock_response / modify_request (no chrome.* access, so
// they can be exercised in plain Node). fetch-interception.ts owns the CDP side.

export interface MockRule {
  id: string;
  urlPattern: string;
  method?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  // Present => patch the REAL response (Response-stage interception) instead
  // of answering without contacting the server.
  jsonMergePatch?: unknown;
}

export interface HeaderEntry {
  name: string;
  value: string;
}

// Same wildcard syntax as CDP Fetch.RequestPattern.urlPattern: '*' = any run of
// characters, '?' = exactly one, backslash escapes. Must stay in sync with
// what Chrome matches, or a paused request would find no rule and be passed on.
export function urlPatternToRegExp(pattern: string): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern.charAt(i);
    if (ch === '\\' && i + 1 < pattern.length) {
      source += escapeRegExp(pattern.charAt(++i));
    } else if (ch === '*') {
      source += '.*';
    } else if (ch === '?') {
      source += '.';
    } else {
      source += escapeRegExp(ch);
    }
  }
  return new RegExp(`^${source}$`);
}

function escapeRegExp(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

export function urlMatches(pattern: string, url: string): boolean {
  return urlPatternToRegExp(pattern).test(url);
}

// Last-added rule wins, so a later, more specific mock overrides an earlier one.
export function findMatchingRule(
  rules: MockRule[],
  url: string,
  method: string,
  stage: 'request' | 'response'
): MockRule | undefined {
  for (const rule of [...rules].reverse()) {
    const isPatch = rule.jsonMergePatch !== undefined;
    if (isPatch !== (stage === 'response')) continue;
    if (rule.method && rule.method.toUpperCase() !== method.toUpperCase()) continue;
    if (urlMatches(rule.urlPattern, url)) return rule;
  }
  return undefined;
}

// RFC 7386 JSON Merge Patch: objects merge recursively, null deletes a key,
// anything else (arrays included) replaces.
export function applyJsonMergePatch(target: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return patch;
  const result: Record<string, unknown> = isPlainObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = applyJsonMergePatch(result[key], value);
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getHeader(headers: Record<string, string> | HeaderEntry[] | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  if (Array.isArray(headers)) return headers.find((h) => h.name.toLowerCase() === lower)?.value;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === lower);
  return key === undefined ? undefined : headers[key];
}

// Merges overrides into a header list case-insensitively (override wins).
export function mergeHeaders(base: HeaderEntry[], overrides: Record<string, string> | undefined): HeaderEntry[] {
  if (!overrides) return base;
  const overrideNames = new Set(Object.keys(overrides).map((k) => k.toLowerCase()));
  return [
    ...base.filter((h) => !overrideNames.has(h.name.toLowerCase())),
    ...Object.entries(overrides).map(([name, value]) => ({ name, value: String(value) })),
  ];
}

// Headers for a fully mocked response. A cross-origin fetch still goes through
// CORS checks against the fulfilled headers, so echo the request Origin unless
// the rule sets its own Access-Control-Allow-Origin.
export function buildMockResponseHeaders(rule: MockRule, requestHeaders: Record<string, string> | undefined): HeaderEntry[] {
  const base: HeaderEntry[] = [];
  if (rule.body !== undefined && !getHeader(rule.headers, 'content-type')) {
    base.push({ name: 'Content-Type', value: looksLikeJson(rule.body) ? 'application/json' : 'text/plain' });
  }
  const origin = getHeader(requestHeaders, 'origin');
  if (origin && !getHeader(rule.headers, 'access-control-allow-origin')) {
    base.push({ name: 'Access-Control-Allow-Origin', value: origin });
    base.push({ name: 'Access-Control-Allow-Credentials', value: 'true' });
  }
  return mergeHeaders(base, rule.headers);
}

// CORS preflight for a mocked URL: the mocked endpoint may not exist (or not
// allow the page's origin), so answer the OPTIONS request ourselves.
export function buildPreflightHeaders(requestHeaders: Record<string, string> | undefined): HeaderEntry[] {
  const headers: HeaderEntry[] = [
    { name: 'Access-Control-Allow-Origin', value: getHeader(requestHeaders, 'origin') ?? '*' },
    { name: 'Access-Control-Allow-Credentials', value: 'true' },
    { name: 'Access-Control-Allow-Methods', value: getHeader(requestHeaders, 'access-control-request-method') ?? 'GET, POST, PUT, PATCH, DELETE' },
    { name: 'Access-Control-Max-Age', value: '600' },
  ];
  const requested = getHeader(requestHeaders, 'access-control-request-headers');
  if (requested) headers.push({ name: 'Access-Control-Allow-Headers', value: requested });
  return headers;
}

// The real response's body is re-encoded after patching, so its original
// length/encoding headers no longer describe it.
export function stripStaleBodyHeaders(headers: HeaderEntry[]): HeaderEntry[] {
  return headers.filter((h) => !['content-length', 'content-encoding'].includes(h.name.toLowerCase()));
}

function looksLikeJson(body: string): boolean {
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64ToUtf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
