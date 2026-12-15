// Registers the extension's ship-with-the-package tools at startup -
// source: 'host', NOT registered via the reserved register_page_tool_by_*
// calls (those exist for an AGENT to create a new tool remotely). Host tools
// can never be remotely unregistered (unregister_page_tool's existing safety
// guarantee, see mcp-tenant-lib/src/manifest-tools.ts), so an agent cannot
// accidentally strip the extension's own built-in capabilities. See the plan
// (section 3) for why this is a separate category from agent-created dynamic
// tools rather than a shared mechanism.
import type { ExtensionTool } from './extension-tool-bus.js';
import { registerHostTools, unregisterHostTools } from './host-tools.js';
import { startNetworkLogCapture, getNetworkLog } from './network-log.js';
import { startConsoleLogCapture, getConsoleLog } from './console-log.js';
import { injectScriptOnce, injectPersistentScript, unregisterPersistentScript } from './script-injection.js';
import {
  isDebuggerApiAvailable,
  requestDebuggerApproval,
  ensureDebuggerAttached,
  isDebuggerAttached,
  startDebuggerDetachTracking,
} from './debugger-permission.js';
import { readResponseBody, clearDebuggerStateForTab, evaluateInTab, exposeClosure } from './debugger-tools.js';
import {
  modifyRequest,
  unregisterRequestModifier,
  addMock,
  listMocks,
  removeMocks,
  clearInterceptionForTab,
} from './fetch-interception.js';
import { findConnectedTabs, listConnectedTabs } from './connected-tabs.js';
import { setCspBypass, listCspBypasses } from './csp-bypass.js';
import { tabAlreadyConnected } from './connect-tab.js';

const DEBUGGER_GATED_TOOL_NAMES = ['read_response_body', 'modify_request', 'unregister_request_modifier'];

async function resolveTabId(explicitTabId?: number): Promise<number> {
  if (typeof explicitTabId === 'number') return explicitTabId;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active tab found and no tabId was given.');
  return tab.id;
}

export async function registerBuiltinTools(): Promise<void> {
  startNetworkLogCapture();
  await startConsoleLogCapture();

  const tools: Omit<ExtensionTool, 'source'>[] = [
    {
      name: 'list_tabs',
      description:
        'Lists every open browser tab (id, url, title, active/pinned state) regardless of whether it has any js-bridge-mcp ' +
        'connection — unlike find_tab_by_connection, this also surfaces tabs the extension never connected. Use a returned ' +
        '`id` as the `tabId` argument to get_network_log/get_console_log/inject_script/enable_debugger_tools to target that ' +
        'tab directly, with no prior connection required. Each entry also includes `connectedChannel`/`connectedAppLabel` ' +
        'when the tab happens to already be connected as a named channel.',
      params: {},
      fn: async () => {
        const tabs = await chrome.tabs.query({});
        const connected = new Map(listConnectedTabs().map((c) => [c.tabId, c]));
        return {
          tabs: tabs
            .filter((tab): tab is chrome.tabs.Tab & { id: number } => typeof tab.id === 'number')
            .map((tab) => {
              const conn = connected.get(tab.id);
              return {
                id: tab.id,
                url: tab.url,
                title: tab.title,
                active: tab.active,
                pinned: tab.pinned,
                windowId: tab.windowId,
                ...(conn ? { connectedChannel: conn.channel, connectedAppLabel: conn.appLabel } : {}),
              };
            }),
        };
      },
    },
    {
      name: 'find_tab_by_connection',
      description:
        'Resolves a js-bridge-mcp channel name or connection label (e.g. "example", the name shown in describe_tools\' ' +
        '`connections` array or the dashboard) to the Chrome tabId of the tab it\'s actually running in — pass that tabId ' +
        'to get_network_log/get_console_log/inject_script/enable_debugger_tools\'s own `tabId` argument to target that ' +
        'specific tab instead of whichever one happens to be active. Only finds tabs THIS EXTENSION connected (via its ' +
        'popup, a channel switch, or silent auto-reconnect) — a page with its own hand-authored connect snippet is ' +
        'invisible here even though describe_tools can still see it. Omit `query` to list every tab this extension ' +
        'currently knows about. Returns an empty `matches` array (not an error) if nothing matches or the match is stale ' +
        '(tab closed/navigated away since connecting) — check `matches.length` before assuming the connection is live.',
      params: {
        query: {
          type: 'string',
          description: 'Channel name or connection label to look up, e.g. "example". Omit to list all known tabs.',
          optional: true,
        },
      },
      fn: async (args) => {
        const { query } = (args ?? {}) as { query?: string };
        const candidates = query ? findConnectedTabs(query) : listConnectedTabs();
        const matches = [];
        for (const c of candidates) {
          if (await tabAlreadyConnected(c.tabId)) matches.push(c);
        }
        return { matches };
      },
    },
    {
      name: 'get_network_log',
      description:
        'Recent network requests/responses (URL, method, status, response headers, timing) observed for a browser tab. ' +
        'responseHeaders includes Set-Cookie and other headers Chrome/Firefox normally hide from extensions, so cookie-' +
        'setting behavior is visible here. Read-only — does not intercept or modify traffic. Defaults to the active tab ' +
        'if tabId is omitted.',
      params: { tabId: { type: 'number', description: 'Tab id to read. Omit for the active tab.', optional: true } },
      fn: async (args) => {
        const { tabId } = (args ?? {}) as { tabId?: number };
        return getNetworkLog(await resolveTabId(tabId));
      },
    },
    {
      name: 'get_console_log',
      description:
        'Recent console.log/info/warn/error/debug calls captured from a browser tab. Defaults to the active tab if tabId is omitted.',
      params: { tabId: { type: 'number', description: 'Tab id to read. Omit for the active tab.', optional: true } },
      fn: async (args) => {
        const { tabId } = (args ?? {}) as { tabId?: number };
        return getConsoleLog(await resolveTabId(tabId));
      },
    },
    {
      name: 'inject_script',
      description:
        'Runs JavaScript once in a browser tab, with the same window/document access as that tab\'s own DevTools console. ' +
        'Unlike pasting into DevTools, a bare expression is NOT auto-printed — the code runs as a function body ' +
        '(new Function(code)), so it must contain an explicit top-level `return` statement to produce a result ' +
        '(e.g. "return 1+1;", not "1+1"); otherwise this resolves to undefined with no error. ' +
        'If the page CSP blocks eval, Chrome falls back to the debugger (CSP-exempt; the human approves the first attach per tab). ' +
        'Defaults to the active tab if tabId is omitted.',
      params: {
        code: {
          type: 'string',
          description: 'JavaScript source to run as a function body — same signature as new Function(code). Must use an explicit `return` to produce a result.',
        },
        tabId: { type: 'number', description: 'Tab id to run in. Omit for the active tab.', optional: true },
      },
      fn: async (args) => {
        const { code, tabId } = args as { code: string; tabId?: number };
        const resolvedTabId = await resolveTabId(tabId);
        try {
          return await injectScriptOnce(resolvedTabId, code);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!/EvalError|unsafe-eval|Content Security Policy/i.test(message)) throw err;
          // Page CSP blocks eval. On Chrome, retry through the debugger's
          // Runtime.evaluate, which CSP does not apply to. The human approves
          // the first attach to a tab (same gate as enable_debugger_tools).
          if (isDebuggerApiAvailable()) {
            const approved =
              isDebuggerAttached(resolvedTabId) ||
              (await requestDebuggerApproval(
                `Tab ${resolvedTabId}'s Content-Security-Policy blocks inject_script. Approve to run the agent's code through Chrome's debugger instead.`
              ));
            if (approved) return evaluateInTab(resolvedTabId, code);
          }
          throw new Error(`${message} (page CSP blocks eval: run bypass_csp on this tab, then retry)`);
        }
      },
    },
    {
      name: 'bypass_csp',
      description:
        'Strips Content-Security-Policy (and -Report-Only) response headers for one tab or all tabs, so inject_script works ' +
        'on pages whose CSP blocks eval or inline script. Applies to page loads AFTER it is set, so it reloads the tab by ' +
        'default. Lasts until disabled or browser restart. A CSP set by a <meta> tag in the page is not removed. ' +
        'Returns the active bypasses (tab ids, or "all").',
      params: {
        enabled: { type: 'boolean', description: 'true to strip CSP, false to restore it. Default true.', optional: true },
        tabId: { type: 'number', description: 'Tab id. Omit for the active tab.', optional: true },
        allTabs: { type: 'boolean', description: 'Apply to every tab instead of one. Default false.', optional: true },
        reload: { type: 'boolean', description: 'Reload the tab so the change takes effect. Default true.', optional: true },
      },
      fn: async (args) => {
        const { enabled = true, tabId, allTabs = false, reload = true } = (args ?? {}) as {
          enabled?: boolean;
          tabId?: number;
          allTabs?: boolean;
          reload?: boolean;
        };
        const resolvedTabId = allTabs && tabId === undefined ? undefined : await resolveTabId(tabId);
        await setCspBypass(enabled, allTabs ? undefined : resolvedTabId);
        if (reload && resolvedTabId !== undefined) await chrome.tabs.reload(resolvedTabId);
        return { active: await listCspBypasses(), reloaded: reload && resolvedTabId !== undefined ? resolvedTabId : null };
      },
    },
    {
      name: 'human_devtool',
      description:
        'Fallback for when inject_script fails even after bypass_csp and its debugger fallback (e.g. a <meta> CSP on Firefox), or cannot reach a tab at all (most commonly: the page\'s Content-Security-Policy ' +
        'blocks \'unsafe-eval\', so inject_script\'s new Function(code) throws an EvalError no matter what code is passed — ' +
        'this happens on sites like claude.ai). Returns a ready-to-paste DevTools Console snippet that runs YOUR code directly ' +
        'in the human\'s own Console session, which is exempt from the page\'s script-src CSP the same way hand-typing in ' +
        'DevTools always has been. Give the returned `snippet` to the human and ask them to: open DevTools on that tab, go to ' +
        'Console, paste it, hit Enter, then paste the printed output back to you. Every call to this tool produces one fresh ' +
        'snippet for one round of code — there is no persistent bridge installed, so if you need to run more JS afterward, ' +
        'call this again with the new code and repeat the paste. This only works when a human is present to do the pasting; ' +
        'it cannot be automated by the extension (that would just be inject_script again, which is exactly what CSP blocks).',
      params: {
        code: {
          type: 'string',
          description: 'JavaScript source to run as a function body in the human\'s Console — same `return`-to-produce-a-result contract as inject_script\'s code param.',
        },
      },
      fn: async (args) => {
        const { code } = args as { code: string };
        const snippet = `(() => {\n  const __result = (function() {\n${code}\n})();\n  const __out = typeof __result === 'string' ? __result : JSON.stringify(__result, null, 2);\n  console.log(__out);\n  return __out;\n})();`;
        return {
          snippet,
          instructions:
            'Ask the human to open DevTools on the target tab (Cmd+Option+I / F12), go to the Console tab, paste this ' +
            'snippet verbatim, press Enter, then copy the logged output back to you.',
        };
      },
    },
    {
      name: 'screenshot',
      description:
        'NOT PREFERRED — last resort. Captures the visible viewport of a tab as an image (expensive in tokens, ' +
        'unsearchable). Use it ONLY for visual/style checks: comparing rendered UI against a mock/design, spacing, ' +
        'colors, layout breakage. For text, state, DOM structure, values or errors use inject_script / get_console_log ' +
        'instead. The tab must be the active tab in its window (pass activate:true to switch to it first). Viewport only, ' +
        'no full page; scroll via inject_script to capture other regions.',
      params: {
        tabId: { type: 'number', description: 'Tab id to capture. Omit for the active tab.', optional: true },
        activate: { type: 'boolean', description: 'Bring the tab to the front first if it is not active. Default false.', optional: true },
        format: { type: 'string', description: '"jpeg" (default, smaller) or "png" (lossless, for pixel-exact checks).', optional: true },
        quality: { type: 'number', description: 'JPEG quality 1-100. Default 70.', optional: true },
      },
      fn: async (args) => {
        const { tabId, activate, format, quality } = (args ?? {}) as {
          tabId?: number;
          activate?: boolean;
          format?: string;
          quality?: number;
        };
        const tab = await chrome.tabs.get(await resolveTabId(tabId));
        if (!tab.active) {
          if (!activate) {
            throw new Error(`Tab ${tab.id} is not the active tab in its window; pass activate:true to switch to it first.`);
          }
          await chrome.tabs.update(tab.id!, { active: true });
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        const imageFormat = format === 'png' ? 'png' : 'jpeg';
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
          format: imageFormat,
          ...(imageFormat === 'jpeg' ? { quality: Math.min(100, Math.max(1, Math.round(quality ?? 70))) } : {}),
        });
        const data = dataUrl.slice(dataUrl.indexOf(',') + 1);
        return {
          content: [
            { type: 'image', data, mimeType: `image/${imageFormat}` },
            { type: 'text', text: `Viewport of tab ${tab.id} (${tab.url}).` },
          ],
        };
      },
    },
    {
      name: 'inject_persistent_script',
      description:
        'Registers JavaScript that re-runs automatically at the start of every future page load matching matchOrigin ' +
        '(a URL match pattern, e.g. "https://example.com/*" or "<all_urls>"), until unregister_persistent_script is called ' +
        'with the returned id. Use this for something that needs to survive navigations, unlike inject_script\'s one-shot run.',
      params: {
        matchOrigin: { type: 'string', description: 'URL match pattern, e.g. "https://example.com/*" or "<all_urls>".' },
        code: { type: 'string', description: 'JavaScript source to run on each matching page load.' },
      },
      fn: async (args) => {
        const { matchOrigin, code } = args as { matchOrigin: string; code: string };
        const id = await injectPersistentScript(matchOrigin, code);
        return { id };
      },
    },
    {
      name: 'unregister_persistent_script',
      description: 'Removes a persistent script previously registered via inject_persistent_script, by its returned id.',
      params: { id: { type: 'string', description: 'id returned by inject_persistent_script.' } },
      fn: async (args) => {
        const { id } = args as { id: string };
        const removed = await unregisterPersistentScript(id);
        return removed ? `unregistered "${id}"` : `"${id}" was not a registered persistent script`;
      },
    },
  ];

  if (isDebuggerApiAvailable()) {
    tools.push({
      name: 'enable_debugger_tools',
      description:
        'Chrome-only. Asks the human to approve attaching chrome\'s debugger to a tab, which unlocks read_response_body and ' +
        'modify_request (not available until this succeeds). Shows a browser notification the human must click "Approve" — ' +
        'this call blocks until they respond. Once approved, attaches to the given (or active) tab; Chrome then shows a ' +
        'visible "extension is debugging this browser" banner on that tab for as long as it stays attached. Not available ' +
        'on Firefox (no chrome.debugger equivalent).',
      params: { tabId: { type: 'number', description: 'Tab id to attach to. Omit for the active tab.', optional: true } },
      fn: async (args) => {
        const { tabId } = (args ?? {}) as { tabId?: number };
        const resolvedTabId = await resolveTabId(tabId);
        const approved = await requestDebuggerApproval(
          `A connected agent wants to read/modify network traffic on tab ${resolvedTabId} using Chrome's debugger.`
        );
        if (!approved) {
          return { approved: false, message: 'Not approved (declined or dismissed).' };
        }
        await ensureDebuggerAttached(resolvedTabId);
        registerDebuggerGatedTools();
        return { approved: true, tabId: resolvedTabId, message: 'read_response_body and modify_request are now available.' };
      },
    });
    tools.push({
      name: 'expose_closure',
      description:
        'Chrome-only. Publishes the variables a page function closes over (its [[Scopes]], as DevTools shows them) as live ' +
        'page globals at window[globalName][key][varName], so inject_script can read or write state no code exports — e.g. ' +
        'ref()/reactive()/computed in a production Vue <script setup> component: pass its render closure, ' +
        '"__vue.find(\'MyComp\')[0].render" after running the Vue locator. Objects are published by reference, so writing ' +
        'exposedRef.value updates the page. Names in minified bundles are short (t, n, r); use the returned previews to tell ' +
        'them apart. Variables a closure never references may be optimized away by V8. Uses Chrome\'s debugger: the human ' +
        'approves the first attach per tab.',
      params: {
        expression: { type: 'string', description: 'Page JS expression that evaluates to a function, e.g. "__vue.find(\'App\')[0].render".' },
        key: { type: 'string', description: 'Name to publish under, e.g. the component name.' },
        tabId: { type: 'number', description: 'Tab id. Omit for the active tab.', optional: true },
        globalName: { type: 'string', description: 'Page global to publish into. Default "__closures".', optional: true },
        includeModuleScope: {
          type: 'boolean',
          description: 'Also publish ES-module top-level variables (can be large). Default false.',
          optional: true,
        },
      },
      fn: async (args) => {
        const { expression, key, tabId, globalName, includeModuleScope } = args as {
          expression: string;
          key: string;
          tabId?: number;
          globalName?: string;
          includeModuleScope?: boolean;
        };
        const resolvedTabId = await resolveTabId(tabId);
        const approved =
          isDebuggerAttached(resolvedTabId) ||
          (await requestDebuggerApproval(`A connected agent wants to read closure variables on tab ${resolvedTabId} using Chrome's debugger.`));
        if (!approved) return { approved: false, message: 'Not approved (declined or dismissed).' };
        return exposeClosure(resolvedTabId, expression, key, { globalName, includeModuleScope });
      },
    });
    tools.push({
      name: 'mock_response',
      description:
        'Chrome-only. Mocks responses on a tab for requests whose URL matches urlPattern (CDP wildcards: * any run, ? one ' +
        'char), for every later request incl. reloads, until unregister_mock or the debugger detaches. Two modes: ' +
        '(1) body/status/headers answers without contacting the server (Content-Type defaults to JSON when body parses, ' +
        'CORS headers and preflights are handled); (2) jsonMergePatch lets the real request through and RFC 7386-merges ' +
        'the patch into its JSON response (null deletes a key, arrays replace), optionally overriding status/headers. ' +
        'The newest matching mock wins. Mocks are per tab and kept across extension worker restarts. Uses Chrome\'s ' +
        'debugger: the human approves the first attach per tab. Returns an id.',
      params: {
        urlPattern: { type: 'string', description: 'e.g. "*/api/campaigns*" or "https://host/path?id=*".' },
        tabId: { type: 'number', description: 'Tab id. Omit for the active tab.', optional: true },
        method: { type: 'string', description: 'Only mock this HTTP method. Omit for any.', optional: true },
        status: { type: 'number', description: 'Response status. Default 200 (mode 1) or the real one (mode 2).', optional: true },
        headers: { type: 'string', description: 'JSON object of response headers to set.', optional: true },
        body: { type: 'string', description: 'Mode 1 response body (JSON text or anything else).', optional: true },
        jsonMergePatch: { type: 'string', description: 'Mode 2: JSON merge patch applied to the real response.', optional: true },
      },
      fn: async (args) => {
        const { urlPattern, tabId, method, status, headers, body, jsonMergePatch } = args as {
          urlPattern: string;
          tabId?: number;
          method?: string;
          status?: number;
          headers?: string;
          body?: string;
          jsonMergePatch?: string;
        };
        if (body !== undefined && jsonMergePatch !== undefined) {
          throw new Error('Pass either body (replace the response) or jsonMergePatch (patch the real one), not both.');
        }
        const resolvedTabId = await resolveTabId(tabId);
        const approved =
          isDebuggerAttached(resolvedTabId) ||
          (await requestDebuggerApproval(`A connected agent wants to mock network responses on tab ${resolvedTabId} using Chrome's debugger.`));
        if (!approved) return { approved: false, message: 'Not approved (declined or dismissed).' };
        const id = await addMock(resolvedTabId, {
          urlPattern,
          method,
          status,
          headers: headers ? (JSON.parse(headers) as Record<string, string>) : undefined,
          body,
          jsonMergePatch: jsonMergePatch === undefined ? undefined : JSON.parse(jsonMergePatch),
        });
        return { id, tabId: resolvedTabId };
      },
    });
    tools.push({
      name: 'list_mocks',
      description: 'Lists active mock_response rules (with ids), for one tab or all tabs.',
      params: { tabId: { type: 'number', description: 'Tab id. Omit for all tabs.', optional: true } },
      fn: async (args) => {
        const { tabId } = (args ?? {}) as { tabId?: number };
        return { mocks: await listMocks(tabId) };
      },
    });
    tools.push({
      name: 'unregister_mock',
      description: 'Removes a mock_response rule by id, or every mock on tabId when id is omitted.',
      params: {
        id: { type: 'string', description: 'id returned by mock_response.', optional: true },
        tabId: { type: 'number', description: 'Restrict to this tab; with no id, clears all its mocks.', optional: true },
      },
      fn: async (args) => {
        const { id, tabId } = (args ?? {}) as { id?: string; tabId?: number };
        if (!id && typeof tabId !== 'number') throw new Error('Pass id, tabId, or both.');
        return { removed: await removeMocks({ id, tabId }) };
      },
    });
  }

  registerHostTools(tools);

  if (isDebuggerApiAvailable()) {
    startDebuggerDetachTracking((tabId) => {
      clearDebuggerStateForTab(tabId);
      clearInterceptionForTab(tabId);
      unregisterHostTools(DEBUGGER_GATED_TOOL_NAMES);
    });
  }
}

// Called once enable_debugger_tools succeeds - adds the two gated tools to
// the host manifest (triggers a register_tools resend via
// host-tools.ts's onHostToolsChange, wired in extension-connection.ts).
// Removed again on debugger detach (see startDebuggerDetachTracking above),
// so describe_tools never advertises a tool that would immediately fail.
function registerDebuggerGatedTools(): void {
  registerHostTools([
    {
      name: 'read_response_body',
      description:
        'Reads the response body of a network request by its CDP requestId (from get_network_log\'s entries, once ' +
        'chrome.debugger has Network domain access) on a tab enable_debugger_tools was already run against.',
      params: {
        tabId: { type: 'number', description: 'Tab id — must already have debugger tools enabled via enable_debugger_tools.' },
        requestId: { type: 'string', description: 'Request id, e.g. from get_network_log.' },
      },
      fn: async (args) => {
        const { tabId, requestId } = args as { tabId: number; requestId: string };
        return readResponseBody(tabId, requestId);
      },
    },
    {
      name: 'modify_request',
      description:
        'Intercepts future requests on a tab matching urlPattern and continues them with overridden headers/method/body. ' +
        'Requires enable_debugger_tools to have been run against the same tab first. Returns an id — pass it to ' +
        'unregister_request_modifier to stop intercepting.',
      params: {
        tabId: { type: 'number', description: 'Tab id — must already have debugger tools enabled via enable_debugger_tools.' },
        urlPattern: { type: 'string', description: 'URL match pattern, e.g. "https://example.com/api/*".' },
        overrideHeaders: { type: 'string', description: 'JSON object of header name -> value overrides.', optional: true },
        overrideMethod: { type: 'string', description: 'HTTP method override.', optional: true },
        overridePostData: { type: 'string', description: 'Request body override.', optional: true },
      },
      fn: async (args) => {
        const { tabId, urlPattern, overrideHeaders, overrideMethod, overridePostData } = args as {
          tabId: number;
          urlPattern: string;
          overrideHeaders?: string;
          overrideMethod?: string;
          overridePostData?: string;
        };
        const id = await modifyRequest(tabId, {
          urlPattern,
          overrideHeaders: overrideHeaders ? JSON.parse(overrideHeaders) : undefined,
          overrideMethod,
          overridePostData,
        });
        return { id };
      },
    },
    {
      name: 'unregister_request_modifier',
      description: 'Stops a request interception previously registered via modify_request, by its returned id.',
      params: { id: { type: 'string', description: 'id returned by modify_request.' } },
      fn: async (args) => {
        const { id } = args as { id: string };
        const removed = await unregisterRequestModifier(id);
        return removed ? `unregistered "${id}"` : `"${id}" was not a registered request modifier`;
      },
    },
  ]);
}
