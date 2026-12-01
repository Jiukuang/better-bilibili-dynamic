'use strict';

(() => {
  const native = globalThis.BiliSiftNative;
  if (!native.isDashboard(location.href)) return;

  const feedSelector = [
    '.bili-dyn-home--member', '.bili-dyn-home--visitor', '.bili-dyn-home--guest',
    '.bili-dyn-home', 'bili-dyn-home--member',
    '#app > [class^="bili-dyn-home--"]', '.bili-dyn-list',
  ].join(', ');
  const root = document.documentElement;
  let template;
  let stylesheet;
  let host;
  let originalFeed;
  let measuredHeader;
  let disposeDashboard;
  let fallback;
  let refreshTimer;
  let waitingTimer;
  let assetsFailed = false;
  let bewlyShadow;

  function visible(element) {
    return element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
  }

  function findHeader() {
    for (const selector of native.headerSelector.split(', ')) {
      const header = [...document.querySelectorAll(selector)].map(element =>
        element.querySelector('.bili-header__bar') || element).find(element =>
        !element.closest(native.excludedHeader) && visible(element) &&
        [...element.querySelectorAll('a[href]')].some(visible));
      if (header) return header;
    }
    const shadow = document.getElementById('bewly')?.shadowRoot;
    if (shadow !== bewlyShadow) {
      bewlyObserver.disconnect();
      bewlyShadow = shadow;
      if (shadow) bewlyObserver.observe(shadow, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'],
      });
    }
    const bewlyHeader = shadow?.querySelector(native.bewlyHeaderSelector);
    return bewlyHeader && visible(bewlyHeader) ? bewlyHeader : null;
  }

  function findFeed(header) {
    if (originalFeed?.isConnected && !originalFeed.contains(header)) return originalFeed;
    return [...document.querySelectorAll(feedSelector)].find(element =>
      !element.contains(header) && !header.contains(element) &&
      !element.closest(native.excludedHeader) && visible(element));
  }

  function showFallback() {
    if (fallback || !native.isDashboard(location.href)) return;
    fallback = document.createElement('aside');
    fallback.id = 'bilisift-native-fallback';
    fallback.setAttribute('role', 'status');
    fallback.append('当前页面无法打开站内动态页。');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '打开独立动态页';
    button.addEventListener('click', () => {
      void chrome.runtime.sendMessage({ type: 'openBiliSiftStandalone' }).then(result => {
        if (!result?.ok) location.assign(native.homepage);
      }).catch(() => location.assign(native.homepage));
    });
    fallback.append(button);
    document.body.append(fallback);
  }

  function clearFallback() {
    fallback?.remove();
    fallback = null;
  }

  function measureHeader() {
    if (!host?.isConnected || !measuredHeader?.isConnected) return;
    const bounds = measuredHeader.getBoundingClientRect();
    host.style.setProperty('--bilisift-native-header-height', Math.max(0, bounds.height) + 'px');
  }

  const headerObserver = new ResizeObserver(measureHeader);

  function mount(header, feed) {
    const newView = !host;
    if (newView) {
      host = document.createElement('div');
      host.id = 'bilisift-native-view';
      const shadow = host.attachShadow({ mode: 'closed' });
      shadow.adoptedStyleSheets = [stylesheet];
      shadow.append(document.importNode(template.content, true));
      const exit = document.createElement('a');
      exit.className = 'native-exit';
      exit.href = native.homepage;
      exit.textContent = '原版动态';
      shadow.querySelector('.filters').append(exit);
      disposeDashboard = globalThis.startBiliSiftDashboard({ root: shadow, api: globalThis.BiliSiftNativeProvider });
    }
    if (originalFeed !== feed || !host.isConnected) {
      originalFeed?.removeAttribute('data-bilisift-original-feed');
      feed.before(host);
      const headerBottom = header.getBoundingClientRect().bottom;
      const feedTop = host.getBoundingClientRect().top;
      host.style.paddingTop = Math.max(0, headerBottom - feedTop) + 'px';
      originalFeed = feed;
    }
    feed.setAttribute('data-bilisift-original-feed', '');
    root.setAttribute('data-bilisift-native', '');
    if (measuredHeader !== header) {
      headerObserver.disconnect();
      measuredHeader = header;
      headerObserver.observe(header);
      measureHeader();
    }
    clearTimeout(waitingTimer);
    waitingTimer = null;
    clearFallback();
  }

  function unmount() {
    disposeDashboard?.();
    disposeDashboard = null;
    headerObserver.disconnect();
    measuredHeader = null;
    originalFeed?.removeAttribute('data-bilisift-original-feed');
    originalFeed = null;
    host?.remove();
    host = null;
    root.removeAttribute('data-bilisift-native');
  }

  function synchronize() {
    refreshTimer = null;
    if (!native.isDashboard(location.href)) {
      unmount();
      clearFallback();
      clearTimeout(waitingTimer);
      waitingTimer = null;
      return;
    }
    const header = findHeader();
    const feed = header && findFeed(header);
    if (feed && template) {
      mount(header, feed);
      return;
    }
    if (host) unmount();
    if (assetsFailed) showFallback();
    else if (!waitingTimer && !fallback) waitingTimer = setTimeout(showFallback, 8500);
  }

  function schedule() {
    refreshTimer ??= setTimeout(synchronize, 100);
  }

  const observer = new MutationObserver(schedule);
  const bewlyObserver = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true });
  observer.observe(root, { attributes: true, attributeFilter: ['class'] });
  observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('popstate', schedule);
  window.addEventListener('pageshow', schedule);
  void chrome.runtime.sendMessage({ type: 'loadBiliSiftAssets' }).then(response => {
    if (!response?.ok) throw new Error('无法读取扩展页面。');
    const parsed = new DOMParser().parseFromString(response.data.html, 'text/html');
    const main = parsed.querySelector('main.shell');
    if (!main) throw new Error('扩展页面缺少内容。');
    stylesheet = new CSSStyleSheet();
    stylesheet.replaceSync(response.data.css.replace(/^:root\s*\{/m, ':host {'));
    template = document.createElement('template');
    const skipLink = parsed.querySelector('.skip-link');
    if (skipLink) template.content.append(skipLink);
    template.content.append(main);
  }).catch(() => {
    assetsFailed = true;
  }).finally(schedule);
  schedule();
})();
