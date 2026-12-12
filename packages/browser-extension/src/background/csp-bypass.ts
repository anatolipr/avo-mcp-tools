// Backs the bypass_csp tool: strips Content-Security-Policy response headers
// via declarativeNetRequest SESSION rules (cleared on browser restart, so a
// forgotten bypass never outlives the session). Works on Chrome and Firefox
// MV3 alike (both need the "declarativeNetRequest" permission plus host
// access, which <all_urls> already grants). Only HTTP headers are touched -
// a <meta http-equiv="Content-Security-Policy"> tag in the page itself still
// applies, since DNR cannot rewrite response bodies.
//
// Rule identity: one rule per tab (condition.tabIds = [tabId]) or one global
// rule (no tabIds). Existing rules are found by inspecting getSessionRules()
// rather than keeping an in-memory map, because session rules survive a
// service worker restart while module state does not.
const STRIPPED_HEADERS = ['content-security-policy', 'content-security-policy-report-only'];
const GLOBAL_KEY = 'all';

type Rule = chrome.declarativeNetRequest.Rule;

function isCspRule(rule: Rule): boolean {
  return (
    rule.action.type === chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS &&
    (rule.action.responseHeaders ?? []).some((h) => STRIPPED_HEADERS.includes(h.header.toLowerCase()))
  );
}

function ruleKey(rule: Rule): string {
  const tabIds = rule.condition.tabIds;
  return tabIds && tabIds.length === 1 ? String(tabIds[0]) : GLOBAL_KEY;
}

export async function listCspBypasses(): Promise<string[]> {
  const rules = await chrome.declarativeNetRequest.getSessionRules();
  return rules.filter(isCspRule).map(ruleKey);
}

// tabId undefined = every tab.
export async function setCspBypass(enabled: boolean, tabId?: number): Promise<void> {
  const key = tabId === undefined ? GLOBAL_KEY : String(tabId);
  const rules = await chrome.declarativeNetRequest.getSessionRules();
  const existing = rules.filter((r) => isCspRule(r) && ruleKey(r) === key).map((r) => r.id);

  const addRules: Rule[] = [];
  if (enabled) {
    const nextId = rules.reduce((max, r) => Math.max(max, r.id), 0) + 1;
    addRules.push({
      id: nextId,
      priority: 1,
      action: {
        type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
        responseHeaders: STRIPPED_HEADERS.map((header) => ({
          header,
          operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE,
        })),
      },
      condition: {
        resourceTypes: [
          chrome.declarativeNetRequest.ResourceType.MAIN_FRAME,
          chrome.declarativeNetRequest.ResourceType.SUB_FRAME,
        ],
        ...(tabId === undefined ? {} : { tabIds: [tabId] }),
      },
    });
  }

  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: existing, addRules });
}
