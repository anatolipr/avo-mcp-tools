// read_response_body / modify_request - the two chrome.debugger-gated tools
// (Phase 4). Uses the Chrome DevTools Protocol's Network/Fetch domains
// directly via chrome.debugger.sendCommand, since that's the only way to
// read a response body or intercept/modify a request from an extension
// (webRequest is read-only for headers/metadata, never bodies, and never
// blocking without the deprecated webRequestBlocking permission this
// package doesn't request).
import { ensureDebuggerAttached } from './debugger-permission.js';

function sendCommand<T = unknown>(tabId: number, method: string, params?: object): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(result as T);
    });
  });
}

const networkEnabledTabs = new Set<number>();

async function ensureNetworkDomainEnabled(tabId: number): Promise<void> {
  await ensureDebuggerAttached(tabId);
  if (networkEnabledTabs.has(tabId)) return;
  await sendCommand(tabId, 'Network.enable');
  networkEnabledTabs.add(tabId);
}

export async function readResponseBody(tabId: number, requestId: string): Promise<{ body: string; base64Encoded: boolean }> {
  await ensureNetworkDomainEnabled(tabId);
  return sendCommand(tabId, 'Network.getResponseBody', { requestId });
}

// "Modify" a request: sets up a Fetch-domain interception matching a URL
// pattern on a tab, then continues each matched request with the caller's
// overrides applied. One registration per (tabId, urlPattern) combination -
// re-registering the same tab replaces its previous pattern/overrides
// (Fetch.enable takes one pattern set per tab) rather than stacking listeners.
export interface ModifyRequestOptions {
  urlPattern: string;
  overrideHeaders?: Record<string, string>;
  overrideMethod?: string;
  overridePostData?: string;
}

interface ModifierEntry {
  id: string;
  tabId: number;
  listener: (source: chrome.debugger.Debuggee, method: string, params: any) => void;
}

let modifierCounter = 0;
const modifiersByTab = new Map<number, ModifierEntry>();

export async function modifyRequest(tabId: number, opts: ModifyRequestOptions): Promise<string> {
  await ensureDebuggerAttached(tabId);

  const existing = modifiersByTab.get(tabId);
  if (existing) chrome.debugger.onEvent.removeListener(existing.listener);

  await sendCommand(tabId, 'Fetch.enable', { patterns: [{ urlPattern: opts.urlPattern }] });

  const id = `modifier-${++modifierCounter}`;
  const listener = (source: chrome.debugger.Debuggee, method: string, params: any) => {
    if (source.tabId !== tabId || method !== 'Fetch.requestPaused') return;
    const headers = opts.overrideHeaders
      ? Object.entries({ ...(params.request.headers ?? {}), ...opts.overrideHeaders }).map(([name, value]) => ({
          name,
          value: String(value),
        }))
      : undefined;
    chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', {
      requestId: params.requestId,
      method: opts.overrideMethod,
      postData: opts.overridePostData,
      headers,
    });
  };
  chrome.debugger.onEvent.addListener(listener);
  modifiersByTab.set(tabId, { id, tabId, listener });

  return id;
}

export async function unregisterRequestModifier(id: string): Promise<boolean> {
  const entry = [...modifiersByTab.values()].find((m) => m.id === id);
  if (!entry) return false;
  chrome.debugger.onEvent.removeListener(entry.listener);
  modifiersByTab.delete(entry.tabId);
  await sendCommand(entry.tabId, 'Fetch.disable').catch(() => undefined);
  return true;
}

// Called from debugger-permission.ts's onDetach tracking - a detached tab's
// enabled-domain/modifier bookkeeping here is no longer valid (the debugger
// session it belonged to is gone), so drop it rather than leaving stale
// entries that would silently no-op or throw on next use.
export function clearDebuggerStateForTab(tabId: number): void {
  networkEnabledTabs.delete(tabId);
  const entry = modifiersByTab.get(tabId);
  if (entry) {
    chrome.debugger.onEvent.removeListener(entry.listener);
    modifiersByTab.delete(tabId);
  }
}

// CSP-proof fallback for inject_script: CDP's Runtime.evaluate runs code the
// way the DevTools console does, so the page's script-src / 'unsafe-eval' CSP
// (header OR <meta>) does not apply. The code is wrapped as a function body to
// keep inject_script's explicit-`return` contract, and awaitPromise lets an
// async body resolve before the value is returned.
export async function evaluateInTab(tabId: number, code: string): Promise<unknown> {
  await ensureDebuggerAttached(tabId);
  const response = await sendCommand<{
    result: { value?: unknown; description?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(tabId, 'Runtime.evaluate', {
    expression: `(function () {\n${code}\n})()`,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (response.exceptionDetails) {
    const details = response.exceptionDetails;
    throw new Error(details.exception?.description ?? details.text ?? 'Runtime.evaluate threw');
  }
  return response.result.value;
}

// Publishes the variables a page function closes over as page globals, using
// the same [[Scopes]] internal property DevTools shows. This reaches state that
// no code path exports - e.g. ref()s in a production Vue <script setup>
// component, whose template is inlined into a render closure so
// instance.setupState is empty. Live objects are published (not copies), so
// writing to an exposed Vue Ref/reactive updates the page.
export interface ClosureVariable {
  name: string;
  scope: string;
  preview: string;
}

interface RemoteObject {
  objectId?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
}

interface PropertyDescriptor {
  name: string;
  value?: RemoteObject;
}

const EXPOSE_GROUP = 'mcp-expose-closure';
const SKIPPED_SCOPES = /^(Script|Global|With)/;

function toCallArgument(v: RemoteObject | undefined): object {
  if (!v) return {};
  if (v.objectId) return { objectId: v.objectId };
  if (v.unserializableValue) return { unserializableValue: v.unserializableValue };
  return { value: v.value };
}

async function getOwnProperties(tabId: number, objectId: string) {
  return sendCommand<{ result: PropertyDescriptor[]; internalProperties?: PropertyDescriptor[] }>(tabId, 'Runtime.getProperties', {
    objectId,
    ownProperties: true,
  });
}

export async function exposeClosure(
  tabId: number,
  expression: string,
  key: string,
  opts: { globalName?: string; includeModuleScope?: boolean } = {}
): Promise<{ global: string; variables: ClosureVariable[] }> {
  const globalName = opts.globalName ?? '__closures';
  await ensureDebuggerAttached(tabId);
  try {
    const evaluated = await sendCommand<{ result: RemoteObject; exceptionDetails?: { exception?: { description?: string }; text?: string } }>(
      tabId,
      'Runtime.evaluate',
      { expression, objectGroup: EXPOSE_GROUP }
    );
    if (evaluated.exceptionDetails) {
      throw new Error(evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? 'expression threw');
    }
    const fnId = evaluated.result.objectId;
    if (!fnId) throw new Error(`expression did not evaluate to a function: ${evaluated.result.description ?? String(evaluated.result.value)}`);

    const scopes = (await getOwnProperties(tabId, fnId)).internalProperties?.find((p) => p.name === '[[Scopes]]');
    if (!scopes?.value?.objectId) throw new Error('expression is not a function with closure scopes (native or bound function?)');

    const variables: ClosureVariable[] = [];
    for (const scope of (await getOwnProperties(tabId, scopes.value.objectId)).result) {
      const scopeName = scope.value?.description ?? '';
      if (!scope.value?.objectId || SKIPPED_SCOPES.test(scopeName)) continue;
      if (!opts.includeModuleScope && scopeName.startsWith('Module')) continue;
      for (const v of (await getOwnProperties(tabId, scope.value.objectId)).result) {
        // Scopes are innermost-first; an outer variable of the same name is shadowed.
        if (variables.some((x) => x.name === v.name)) continue;
        await sendCommand(tabId, 'Runtime.callFunctionOn', {
          objectId: fnId,
          functionDeclaration: 'function (g, k, n, v) { ((window[g] ??= {})[k] ??= {})[n] = v; }',
          arguments: [{ value: globalName }, { value: key }, { value: v.name }, toCallArgument(v.value)],
        });
        variables.push({ name: v.name, scope: scopeName, preview: '' });
      }
    }

    // Previews are computed in the page so Vue refs/reactives read as their values,
    // which is how minified closure names (t, n, r...) get identified.
    const previews = await sendCommand<{ result: { value?: Record<string, string> } }>(tabId, 'Runtime.callFunctionOn', {
      objectId: fnId,
      returnByValue: true,
      functionDeclaration: `function (g, k) {
        const short = (x) => { try { const s = JSON.stringify(x); return s === undefined ? String(x) : s.length > 160 ? s.slice(0, 157) + '...' : s; } catch { return '[unserializable]'; } };
        const out = {};
        for (const [n, v] of Object.entries(window[g][k])) {
          out[n] = v && v.__v_isRef ? 'ref ' + short(v.value)
            : v && v.__v_isReactive ? 'reactive ' + short(v)
            : typeof v === 'function' ? 'function ' + (v.name || '(anonymous)')
            : v instanceof Node ? '[' + v.nodeName + ']'
            : short(v);
        }
        return out;
      }`,
      arguments: [{ value: globalName }, { value: key }],
    });
    for (const v of variables) v.preview = previews.result.value?.[v.name] ?? '';
    return { global: `window.${globalName}[${JSON.stringify(key)}]`, variables };
  } finally {
    await sendCommand(tabId, 'Runtime.releaseObjectGroup', { objectGroup: EXPOSE_GROUP }).catch(() => undefined);
  }
}
