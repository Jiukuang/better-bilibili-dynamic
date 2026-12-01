'use strict';

globalThis.BiliSiftNative = (() => {
  const homepage = 'https://t.bilibili.com/';
  const dashboardUrl = homepage + '?bilisift=1';
  const entryOrigins = new Set([
    'https://www.bilibili.com', 'https://t.bilibili.com',
    'https://search.bilibili.com', 'https://space.bilibili.com',
  ]);
  const headerSelector = [
    '.bili-header__bar', '#biliMainHeader', '#bili-header-container',
    '#internationalHeader', '.international-header', '.bili-header', '.link-navbar',
  ].join(', ');
  const excludedHeader = '#bewly, .custom-navbar';
  const bewlyHeaderSelector = 'header.top-bar[data-layout-edit-target="topbar-component"]';

  function isDashboard(value) {
    const url = URL.canParse(value) ? new URL(value) : null;
    return Boolean(url && url.origin === 'https://t.bilibili.com' &&
      url.pathname === '/' && url.searchParams.get('bilisift') === '1');
  }

  function isEntryPage(value) {
    return URL.canParse(value) && entryOrigins.has(new URL(value).origin);
  }

  return { homepage, dashboardUrl, headerSelector, excludedHeader, bewlyHeaderSelector, isDashboard, isEntryPage };
})();
