/**
 * Archway CRM Manifest V3 Background Service Worker (ES Module).
 * Registers Side Panel behavior and routes extension messages.
 */

import { detectPageContext } from './src/extractors.js';
import { ArchwayCrmExtensionClient, DEFAULT_BASE_URL } from './src/api-client.js';

const STORAGE_KEY = 'archwayCrmConfig';

const DEFAULT_CONFIG = Object.freeze({
  baseUrl: DEFAULT_BASE_URL,
  bearerToken: '',
  orgId: '',
});

async function loadConfig() {
  if (!chrome?.storage?.local) return { ...DEFAULT_CONFIG };
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const raw = stored?.[STORAGE_KEY];
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_CONFIG };
  return {
    baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? raw.baseUrl.trim() : DEFAULT_BASE_URL,
    bearerToken: typeof raw.bearerToken === 'string' ? raw.bearerToken.trim() : '',
    orgId: typeof raw.orgId === 'string' ? raw.orgId.trim() : '',
  };
}

async function saveConfig(next) {
  const normalized = {
    baseUrl: typeof next?.baseUrl === 'string' && next.baseUrl.trim() ? next.baseUrl.trim() : DEFAULT_BASE_URL,
    bearerToken: typeof next?.bearerToken === 'string' ? next.bearerToken.trim() : '',
    orgId: typeof next?.orgId === 'string' ? next.orgId.trim() : '',
  };
  if (chrome?.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
  }
  return normalized;
}

async function getActiveTabContext() {
  if (!chrome?.tabs?.query) {
    return { ok: false, error: 'Tabs API unavailable' };
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url) {
    return {
      ok: true,
      tab: tab ? { id: tab.id, title: tab.title ?? '', url: '', windowId: tab.windowId } : null,
      context: null,
    };
  }

  const virtualDoc = {
    title: tab.title ?? '',
    URL: tab.url,
    location: { href: tab.url },
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const context = detectPageContext(virtualDoc, tab.url);
  return {
    ok: true,
    tab: {
      id: tab.id,
      windowId: tab.windowId,
      title: tab.title ?? '',
      url: tab.url,
    },
    context,
  };
}

function configureSidePanel() {
  if (chrome?.sidePanel?.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: false })
      .catch(() => {});
  }
}

if (chrome?.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    configureSidePanel();
  });
}

if (chrome?.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    configureSidePanel();
  });
}

configureSidePanel();

if (chrome?.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    chrome.runtime.sendMessage({ type: 'ARCHWAY_TAB_CHANGED', tabId, windowId }).catch(() => {});
  });
}

if (chrome?.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === 'complete' && tab?.active) {
      chrome.runtime
        .sendMessage({ type: 'ARCHWAY_TAB_CHANGED', tabId, windowId: tab.windowId })
        .catch(() => {});
    }
  });
}

if (chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message?.type;
    if (!type || typeof type !== 'string') return false;

    const handleAsync = async () => {
      switch (type) {
        case 'ARCHWAY_GET_ACTIVE_CONTEXT':
          return getActiveTabContext();

        case 'ARCHWAY_OPEN_SIDEPANEL': {
          if (!chrome?.sidePanel?.open) {
            return { ok: false, error: 'Side Panel API is not supported in this browser version.' };
          }
          let windowId = message.windowId ?? sender?.tab?.windowId;
          if (!windowId && chrome?.windows?.getCurrent) {
            const win = await chrome.windows.getCurrent();
            windowId = win?.id;
          }
          if (!windowId) {
            return { ok: false, error: 'Unable to determine browser window for side panel.' };
          }
          await chrome.sidePanel.open({ windowId });
          return { ok: true };
        }

        case 'ARCHWAY_GET_CONFIG': {
          const config = await loadConfig();
          return { ok: true, config };
        }

        case 'ARCHWAY_SET_CONFIG': {
          const config = await saveConfig(message.config);
          return { ok: true, config };
        }

        case 'ARCHWAY_CLIP_UPSERT': {
          const config = await loadConfig();
          if (!config.bearerToken) {
            return { ok: false, error: 'Add your own token in Archway CRM Settings first. Agent keys cannot save records.' };
          }
          const client = new ArchwayCrmExtensionClient(config);
          const result = await client.upsertClip(message.payload, {
            idempotencyKey: message.idempotencyKey,
          });
          return { ok: true, result };
        }

        default:
          return { ok: false, error: `Unknown message type: ${type}` };
      }
    };

    handleAsync()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unexpected background error' }));

    return true;
  });
}
