'use strict';

globalThis.BiliSiftNativeProvider = (() => {
  function request(operation, data, signal, update = () => {}) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const port = chrome.runtime.connect({ name: 'bilisift-native-data' });
      function finish(callback, result) {
        signal.removeEventListener('abort', onAbort);
        port.disconnect();
        callback(result);
      }
      function onAbort() {
        finish(reject, signal.reason);
      }
      signal.addEventListener('abort', onAbort, { once: true });
      port.onDisconnect.addListener(() => {
        signal.removeEventListener('abort', onAbort);
        reject(new Error('与动态页扩展的连接已中断，请刷新页面。'));
      });
      port.onMessage.addListener(({ type, data: result }) => {
        if (type === 'result') finish(resolve, result);
        else if (type === 'error') {
          const error = Object.assign(new Error(result.message), { name: result.name, code: result.code });
          finish(reject, error);
        } else {
          update(type, result);
        }
      });
      port.postMessage({ operation, ...data });
    });
  }

  return {
    account: signal => request('account', {}, signal),
    async feed({ days, onlyVideos, cutoff, signal, progress, onPage }) {
      const items = [];
      const result = await request('feed', { days, onlyVideos, cutoff }, signal, (type, data) => {
        if (type === 'progress') progress(data);
        if (type === 'items') {
          items.push(...data);
          items.sort((a, b) => b.time - a.time);
          onPage(items.slice());
        }
      });
      return { items, truncated: result.truncated };
    },
    async groups(mid, signal) {
      const { labels, byMid } = await request('groups', { mid }, signal);
      return { labels: new Map(labels), byMid: new Map(byMid.map(([key, values]) => [key, new Set(values)])) };
    },
    followings({ signal, onPage }) {
      return request('followings', {}, signal, (type, data) => {
        if (type === 'items') onPage(data);
      });
    },
    historyPage: (mid, offset, signal) => request('historyPage', { mid, offset }, signal),
    async zones(ids, signal, progress) {
      const values = await request('zones', { ids }, signal, (type, data) => {
        if (type === 'progress') progress(...data);
      });
      return new Map(values);
    },
  };
})();
