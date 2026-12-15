// Owns CDP Fetch-domain interception for every tab: mock_response rules and the
// modify_request override share it because Fetch.enable REPLACES a tab's pattern
// set, so two features each calling it independently would silently clobber each
// other. State lives in chrome.storage.session (survives a service-worker restart,
// cleared with the browser session - same lifetime as a debugger attachment), and
// the requestPaused listener is registered synchronously at worker startup so a
// paused request can wake the worker and still be answered instead of hanging.
import { ensureDebuggerAttached } from './debugger-permission.js';
import { sendDebuggerCommand } from './debugger-tools.js';
import {
  type MockRule,
  type HeaderEntry,
  findMatchingRule,
  urlMatches,
  applyJsonMergePatch,
  buildMockResponseHeaders,
  buildPreflightHeaders,
  mergeHeaders,
  stripStaleBodyHeaders,
  utf8ToBase64,
  base64ToUtf8,
} from './mock-rules.js';

export interface RequestModifier {
  id: string;
  urlPattern: string;
  overrideHeaders?: Record<string, string>;
  overrideMethod?: string;
  overridePostData?: string;
}

interface TabInterception {
  modifier?: RequestModifier;
  mocks: MockRule[];
}

const STORAGE_PREFIX = 'fetchIntercept:';

function storageKey(tabId: number): string {
  return `${STORAGE_PREFIX}${tabId}`;
}

async function loadTab(tabId: number): Promise<TabInterception> {
  const key = storageKey(tabId);
  const result = await chrome.storage.session.get(key);
  return (result[key] as TabInterception | undefined) ?? { mocks: [] };
}

async function loadAllTabs(): Promise<Map<number, TabInterception>> {
  const all = await chrome.storage.session.get(null);
  const tabs = new Map<number, TabInterception>();
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith(STORAGE_PREFIX)) tabs.set(Number(key.slice(STORAGE_PREFIX.length)), value as TabInterception);
  }
  return tabs;
}

// Persists the tab's state and re-applies its combined pattern set to Chrome.
async function saveAndApply(tabId: number, state: TabInterception): Promise<void> {
  const patterns = [
    ...(state.modifier ? [{ urlPattern: state.modifier.urlPattern, requestStage: 'Request' }] : []),
    ...state.mocks.map((m) => ({ urlPattern: m.urlPattern, requestStage: m.jsonMergePatch !== undefined ? 'Response' : 'Request' })),
  ];
  if (patterns.length === 0) {
    await chrome.storage.session.remove(storageKey(tabId));
    await sendDebuggerCommand(tabId, 'Fetch.disable').catch(() => undefined);
    return;
  }
  await chrome.storage.session.set({ [storageKey(tabId)]: state });
  await ensureDebuggerAttached(tabId);
  await sendDebuggerCommand(tabId, 'Fetch.enable', { patterns });
}

function newId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export async function addMock(tabId: number, rule: Omit<MockRule, 'id'>): Promise<string> {
  const state = await loadTab(tabId);
  const id = newId('mock');
  state.mocks.push({ ...rule, id });
  await saveAndApply(tabId, state);
  return id;
}

export async function listMocks(tabId?: number): Promise<Array<MockRule & { tabId: number }>> {
  const tabs = typeof tabId === 'number' ? new Map([[tabId, await loadTab(tabId)]]) : await loadAllTabs();
  return [...tabs].flatMap(([id, state]) => state.mocks.map((m) => ({ ...m, tabId: id })));
}

// Removes one mock by id, or every mock on tabId when no id is given.
export async function removeMocks(opts: { id?: string; tabId?: number }): Promise<number> {
  let removed = 0;
  for (const [tabId, state] of await loadAllTabs()) {
    if (typeof opts.tabId === 'number' && opts.tabId !== tabId) continue;
    const kept = opts.id ? state.mocks.filter((m) => m.id !== opts.id) : [];
    if (kept.length === state.mocks.length) continue;
    removed += state.mocks.length - kept.length;
    await saveAndApply(tabId, { ...state, mocks: kept });
  }
  return removed;
}

// One modifier per tab - re-registering replaces the tab's previous one.
export async function modifyRequest(tabId: number, opts: Omit<RequestModifier, 'id'>): Promise<string> {
  const state = await loadTab(tabId);
  const id = newId('modifier');
  await saveAndApply(tabId, { ...state, modifier: { ...opts, id } });
  return id;
}

export async function unregisterRequestModifier(id: string): Promise<boolean> {
  for (const [tabId, state] of await loadAllTabs()) {
    if (state.modifier?.id !== id) continue;
    await saveAndApply(tabId, { ...state, modifier: undefined });
    return true;
  }
  return false;
}

// Called on debugger detach: Chrome has already dropped the Fetch patterns.
export function clearInterceptionForTab(tabId: number): void {
  void chrome.storage.session.remove(storageKey(tabId));
}

interface RequestPausedParams {
  requestId: string;
  request: { url: string; method: string; headers?: Record<string, string> };
  responseStatusCode?: number;
  responseErrorReason?: string;
  responseHeaders?: HeaderEntry[];
}

async function handleRequestPaused(tabId: number, params: RequestPausedParams): Promise<void> {
  const state = await loadTab(tabId);
  const { url, method, headers } = params.request;
  const isResponseStage = params.responseStatusCode !== undefined || params.responseErrorReason !== undefined;

  if (isResponseStage) {
    const rule = params.responseErrorReason ? undefined : findMatchingRule(state.mocks, url, method, 'response');
    if (!rule) {
      await sendDebuggerCommand(tabId, 'Fetch.continueRequest', { requestId: params.requestId });
      return;
    }
    const original = await sendDebuggerCommand<{ body: string; base64Encoded: boolean }>(tabId, 'Fetch.getResponseBody', {
      requestId: params.requestId,
    });
    const text = original.base64Encoded ? base64ToUtf8(original.body) : original.body;
    let patched: string;
    try {
      patched = JSON.stringify(applyJsonMergePatch(JSON.parse(text), rule.jsonMergePatch));
    } catch {
      console.warn(`[browser-extension] mock ${rule.id}: response of ${url} is not JSON, left unpatched`);
      await sendDebuggerCommand(tabId, 'Fetch.continueRequest', { requestId: params.requestId });
      return;
    }
    await sendDebuggerCommand(tabId, 'Fetch.fulfillRequest', {
      requestId: params.requestId,
      responseCode: rule.status ?? params.responseStatusCode,
      responseHeaders: mergeHeaders(stripStaleBodyHeaders(params.responseHeaders ?? []), rule.headers),
      body: utf8ToBase64(patched),
    });
    return;
  }

  if (method === 'OPTIONS' && headers && Object.keys(headers).some((h) => h.toLowerCase() === 'access-control-request-method')) {
    const mocked = state.mocks.some((m) => m.jsonMergePatch === undefined && m.method?.toUpperCase() !== 'OPTIONS' && urlMatches(m.urlPattern, url));
    if (mocked) {
      await sendDebuggerCommand(tabId, 'Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 204,
        responseHeaders: buildPreflightHeaders(headers),
      });
      return;
    }
  }

  const mock = findMatchingRule(state.mocks, url, method, 'request');
  if (mock) {
    await sendDebuggerCommand(tabId, 'Fetch.fulfillRequest', {
      requestId: params.requestId,
      responseCode: mock.status ?? 200,
      responseHeaders: buildMockResponseHeaders(mock, headers),
      body: utf8ToBase64(mock.body ?? ''),
    });
    return;
  }

  const modifier = state.modifier && urlMatches(state.modifier.urlPattern, url) ? state.modifier : undefined;
  await sendDebuggerCommand(tabId, 'Fetch.continueRequest', {
    requestId: params.requestId,
    ...(modifier
      ? {
          method: modifier.overrideMethod,
          postData: modifier.overridePostData === undefined ? undefined : utf8ToBase64(modifier.overridePostData),
          headers: modifier.overrideHeaders
            ? mergeHeaders(Object.entries(headers ?? {}).map(([name, value]) => ({ name, value })), modifier.overrideHeaders)
            : undefined,
        }
      : {}),
  });
}

// Must run synchronously at worker startup (see index.ts) so Chrome can deliver
// Fetch.requestPaused to a freshly woken worker.
export function startFetchInterception(): void {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (method !== 'Fetch.requestPaused' || typeof source.tabId !== 'number') return;
    const tabId = source.tabId;
    const paused = params as RequestPausedParams;
    handleRequestPaused(tabId, paused).catch((err) => {
      console.warn(`[browser-extension] Fetch interception failed for ${paused.request.url}:`, err);
      // Never leave the page's request hanging.
      void sendDebuggerCommand(tabId, 'Fetch.continueRequest', { requestId: paused.requestId }).catch(() => undefined);
    });
  });
}
