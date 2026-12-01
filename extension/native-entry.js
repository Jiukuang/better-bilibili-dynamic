'use strict';

(() => {
  const native = globalThis.BiliSiftNative;

  function nativeDynamicLink(target) {
    const link = target instanceof Element ? target.closest('a[href]') : null;
    if (!link?.closest(native.headerSelector) || link.closest(native.excludedHeader) || !URL.canParse(link.href)) return null;
    const url = new URL(link.href);
    if (url.origin !== 'https://t.bilibili.com' || url.pathname !== '/') return null;
    const labels = [link.getAttribute('title'), link.getAttribute('aria-label'), link.textContent];
    return labels.some(value => /^(动态|動態|Dynamics?)(\d+\+?)?$/i.test((value || '').replace(/\s+/g, '')))
      ? url.href : null;
  }

  function bewlyDynamicLink(event) {
    const elements = event.composedPath().filter(node => node instanceof Element);
    const item = elements.find(element => element.matches('[data-layout-edit-target="topbar-moments"]'));
    if (!item || item.getRootNode().host?.id !== 'bewly' || !item.closest(native.bewlyHeaderSelector)) return null;
    if (elements.some(element => element.matches('.bew-popover, .top-bar-item-editor--editing'))) return null;
    const href = item.querySelector('a[href]')?.href;
    return native.isEntryPage(href) ? href : native.homepage;
  }

  document.addEventListener('click', event => {
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const fallbackUrl = nativeDynamicLink(event.target) || bewlyDynamicLink(event);
    if (!fallbackUrl || !chrome.runtime?.id) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    if (native.isDashboard(location.href)) return;
    void (async () => {
      try {
        const response = await chrome.runtime.sendMessage({ type: 'openBiliSiftNative' });
        if (response?.ok) return;
      } catch {
        // A page left open across an extension reload may have a stale context.
      }
      location.assign(fallbackUrl);
    })();
  }, true);
})();
