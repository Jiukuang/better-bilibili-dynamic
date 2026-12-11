'use strict';

importScripts('native-route.js', 'bili-api.js');

const native = globalThis.BiliSiftNative;
const api = globalThis.BiliSiftApi;
const opensByWindow = new Map();
let viewAssets;

function openStandalone() {
  return chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
}

chrome.action.onClicked.addListener(() => {
  openStandalone().catch(error => console.error('无法打开更好用的 B 站动态', error));
});

async function findOrOpenNative(windowId) {
  const tabs = await chrome.tabs.query({ windowId, url: 'https://t.bilibili.com/*' });
  const current = tabs.find(tab => tab.id !== undefined && native.isDashboard(tab.url || tab.pendingUrl));
  if (current) {
    try {
      await chrome.tabs.update(current.id, { active: true });
      return;
    } catch {
      // The matching tab may have closed after the query.
    }
  }
  await chrome.tabs.create({ windowId, url: native.dashboardUrl });
}

function openNative(windowId) {
  if (opensByWindow.has(windowId)) return opensByWindow.get(windowId);
  const work = findOrOpenNative(windowId).finally(() => opensByWindow.delete(windowId));
  opensByWindow.set(windowId, work);
  return work;
}

function loadViewAssets() {
  viewAssets ||= Promise.all(['dashboard.html', 'dashboard.css'].map(async path => {
    const response = await fetch(chrome.runtime.getURL(path));
    if (!response.ok) throw new Error('无法加载扩展页面资源。');
    return response.text();
  })).then(([html, css]) => ({ html, css })).catch(error => {
    viewAssets = null;
    throw error;
  });
  return viewAssets;
}

function isOwnSiteScript(sender) {
  return sender.id === chrome.runtime.id && sender.frameId === 0 && sender.tab?.id !== undefined;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!isOwnSiteScript(sender)) return;
  let work;
  if (message?.type === 'openBiliSiftNative' && native.isEntryPage(sender.url)) {
    work = openNative(sender.tab.windowId);
  } else if (native.isDashboard(sender.url)) {
    if (message?.type === 'loadBiliSiftAssets') work = loadViewAssets();
    if (message?.type === 'openBiliSiftStandalone') work = openStandalone();
  }
  if (!work) return;
  work.then(data => respond({ ok: true, data }), () => respond({ ok: false }));
  return true;
});

chrome.runtime.onConnect.addListener(port => {
  const sender = port.sender;
  if (port.name !== 'bilisift-native-data' || !sender || !isOwnSiteScript(sender) || !native.isDashboard(sender.url)) {
    port.disconnect();
    return;
  }
  const job = new AbortController();
  const { signal } = job;
  function update(type, data) {
    if (!signal.aborted) port.postMessage({ type, data });
  }
  async function run(message) {
    switch (message?.operation) {
      case 'account':
        return api.account(signal);
      case 'feed': {
        const { days, onlyVideos, cutoff } = message;
        if (![1, 3, 7].includes(days) || typeof onlyVideos !== 'boolean' || !Number.isFinite(cutoff)) break;
        const sent = new Set();
        const result = await api.feed({
          days, onlyVideos, cutoff, signal,
          progress: text => update('progress', text),
          onPage: items => {
            const next = items.filter(item => !sent.has(item.id));
            for (const item of next) sent.add(item.id);
            update('items', next);
          },
        });
        return { truncated: result.truncated };
      }
      case 'followings':
        return api.followings({ signal, onPage: users => update('items', users) });
      case 'historyPage': {
        const { mid, offset } = message;
        if (typeof mid !== 'string' || !/^\d{1,20}$/.test(mid) ||
            typeof offset !== 'string' || offset.length > 4096) break;
        return api.historyPage(mid, offset, signal);
      }
      case 'groups': {
        if (typeof message.mid !== 'string' || !/^\d+$/.test(message.mid)) break;
        const { labels, byMid } = await api.groups(message.mid, signal);
        return { labels: [...labels], byMid: [...byMid].map(([mid, tags]) => [mid, [...tags]]) };
      }
      case 'zones': {
        const { ids } = message;
        if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && /^BV[0-9A-Za-z]+$/.test(id))) break;
        return [...await api.zones(ids, signal, (done, total) => update('progress', [done, total]))];
      }
    }
    throw new Error('无法识别动态查询。');
  }
  function receive(message) {
    port.onMessage.removeListener(receive);
    run(message).then(result => update('result', result), error => update('error', {
      name: error?.name,
      code: error?.code,
      message: error?.message || '动态请求失败。',
    })).catch(() => job.abort());
  }
  port.onMessage.addListener(receive);
  port.onDisconnect.addListener(() => job.abort());
});
