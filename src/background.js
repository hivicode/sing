const OFFSCREEN_URL = 'offscreen.html';
let creating = null;

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (!creating) {
    creating = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['WORKERS', 'BLOBS'],
      justification: 'Runs the on-device vocal separation model and plays the processed audio in sync with the video.',
    }).catch((e) => {
      if (!String(e).includes('Only a single offscreen document')) throw e;
    }).finally(() => { creating = null; });
  }
  await creating;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'ensure-offscreen') {
    ensureOffscreenDocument().then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'close-offscreen') {
    chrome.offscreen.closeDocument().then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
});

const helperTabs = new Map();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'open-helper') {
    const opener = sender.tab;
    chrome.tabs.create({ url: msg.url, active: false, index: opener ? opener.index + 1 : undefined, windowId: opener ? opener.windowId : undefined })
      .then(async (tab) => {
        helperTabs.set(tab.id, opener ? opener.id : null);
        try { await chrome.tabs.update(tab.id, { muted: true }); } catch (e) {  }
        sendResponse({ ok: true, tabId: tab.id });
      }, (e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'close-helper') {
    helperTabs.delete(msg.tabId);
    chrome.tabs.remove(msg.tabId).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (helperTabs.has(tabId)) { helperTabs.delete(tabId); return; }
  for (const [helperId, openerId] of helperTabs) {
    if (openerId === tabId) { helperTabs.delete(helperId); chrome.tabs.remove(helperId).catch(() => {}); }
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  chrome.runtime.sendMessage({ type: 'global-settings', settings: changes.settings.newValue || {} }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'popup-clear-cache') {
    ensureOffscreenDocument()
      .then(() => chrome.runtime.sendMessage({ type: 'clear-all-cache' }))
      .then((res) => sendResponse(res || { ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'popup-get-status') {
    hasOffscreenDocument()
      .then((exists) => {
        if (!exists) return { ok: true, state: null };
        return chrome.runtime.sendMessage({ type: 'get-engine-status' });
      })
      .then((res) => sendResponse(res || { ok: true, state: null }))
      .catch(() => sendResponse({ ok: false, state: null }));
    return true;
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get('settings').then(({ settings }) => {
    if (!settings) {
      chrome.storage.local.set({ settings: { enabled: false, vocalLevel: 0, semitones: 0, modelId: 'inst_hq_5', quality: 'balanced' } });
    }
  });
});
