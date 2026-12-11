'use strict';

globalThis.startBiliSiftDashboard = ({ root = document, api, preview = false }) => {
  const find = id => root.getElementById(id);
  const feed = find('feed');
  const feedEnd = find('feed-end');
  const facets = find('facets');
  const backToTop = find('back-to-top');
  const dayButtons = [...root.querySelectorAll('[data-days]')];
  const modeButtons = [...root.querySelectorAll('[data-mode]')];
  const preferencesKey = 'bilisift-dashboard';
  const batchSize = 36;
  const cacheLifetime = 3 * 60 * 1000;
  const styles = ['group', 'zone', 'up'];
  const all = { key: '', label: '全部关注' };
  const feedCache = new Map();
  const cardItems = new WeakMap();
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const viewEvents = new AbortController();
  const state = {
    days: 1, onlyVideos: true, mode: 'group', selected: all,
    query: '', limit: batchSize, mid: '', items: [], truncated: false,
    groups: null, zones: new Map(), facets: [], loading: false,
    checkingAccount: false, groupsStale: false,
    progress: '', error: null, facetStatus: '',
  };
  let feedJob;
  let facetJob;
  let disposed = false;
  let tiltedCard;
  let tiltFrame = 0;
  let pointer;

  async function loadPreferences() {
    if (preview) return;
    try {
      const storage = globalThis.chrome?.storage?.local;
      const stored = storage ? (await storage.get(preferencesKey))[preferencesKey] : null;
      const legacy = !stored && root === document ? JSON.parse(localStorage.getItem(preferencesKey)) : null;
      const saved = stored || legacy;
      if (typeof saved?.onlyVideos === 'boolean') state.onlyVideos = saved.onlyVideos;
      if (styles.includes(saved?.mode)) state.mode = saved.mode;
      if (storage && legacy) savePreferences();
    } catch {
      // The dashboard also works when preference storage is unavailable.
    }
  }

  function savePreferences() {
    if (preview) return;
    try {
      const { onlyVideos, mode } = state;
      const prefs = { onlyVideos, mode };
      const storage = globalThis.chrome?.storage?.local;
      if (storage) void storage.set({ [preferencesKey]: prefs }).catch(() => {});
      else if (root === document) localStorage.setItem(preferencesKey, JSON.stringify(prefs));
    } catch {
      // Settings remain available for the current tab.
    }
  }

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function link(className, url, text) {
    const el = element(url ? 'a' : 'span', className, text);
    if (url) {
      el.href = url;
      el.target = '_blank';
      el.rel = 'noopener noreferrer';
    }
    return el;
  }

  const absoluteTime = new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const monthAndDay = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' });
  const yearMonthDay = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: 'long', day: 'numeric',
  });

  function dayKey(date) {
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return date.getFullYear() + '-' + month + '-' + day;
  }

  function timestamp(seconds) {
    const date = new Date(seconds * 1000);
    const minutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60000));
    let label = '刚刚';
    if (minutes >= 1440) label = absoluteTime.format(date);
    else if (minutes >= 60) label = Math.floor(minutes / 60) + ' 小时前';
    else if (minutes) label = minutes + ' 分钟前';
    const time = element('time', '', label);
    time.dateTime = date.toISOString();
    time.title = absoluteTime.format(date);
    return time;
  }

  function image(src, className) {
    const img = element('img', className);
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.src = src;
    return img;
  }

  function renderItem(item) {
    const frame = element('li', 'item-frame');
    frame.dataset.id = item.id;
    frame.toggleAttribute('data-video', item.kind === '视频');
    cardItems.set(frame, item);
    const card = element('article', 'item');
    const copy = element('div', 'item-copy');
    const title = link('item-title', item.url, item.title);
    title.title = item.title;
    const byline = element('div', 'item-meta');
    const author = link('author', item.authorUrl);
    const initial = element('span', 'avatar-initial', [...item.author][0] || 'UP');
    initial.setAttribute('aria-hidden', 'true');
    if (item.avatar) {
      const avatar = image(item.avatar, 'avatar');
      avatar.addEventListener('error', () => avatar.replaceWith(initial), { once: true });
      author.append(avatar);
    } else {
      author.append(initial);
    }
    const authorName = element('span', 'author-name', item.author);
    authorName.title = item.author;
    author.append(authorName);
    byline.append(author, element('span', '', '·'), timestamp(item.time));
    if (item.kind !== '视频') byline.append(element('span', 'item-kind', item.kind));
    copy.append(title, byline);
    card.append(copy);
    if (item.cover) {
      const cover = link('poster', item.url);
      cover.setAttribute('aria-label', item.title);
      cover.tabIndex = -1;
      const img = image(item.cover);
      img.addEventListener('error', () => cover.remove(), { once: true });
      cover.append(img);
      if (item.duration) cover.append(element('span', 'duration', item.duration));
      card.append(cover);
    }
    frame.append(card);
    return frame;
  }

  function currentFacet() {
    return state.facets.find(facet => facet.key === state.selected.key) ||
      (state.selected.key ? { ...state.selected, items: [] } : all);
  }

  function buildFacets() {
    const facets = new Map();
    function add(key, label, item) {
      if (!facets.has(key)) facets.set(key, { key, label, items: [] });
      facets.get(key).items.push(item);
    }
    for (const item of state.items) {
      if (state.mode === 'up') add('up:' + (item.mid || item.author), item.author, item);
      else if (state.mode === 'zone') {
        const label = item.bvid ? state.zones.get(item.bvid) || '待识别分区' : item.kind;
        add('zone:' + label, label, item);
      } else if (state.groups) {
        const tags = state.groups.byMid.get(item.mid) || ['0'];
        for (const tag of tags) add('group:' + tag, state.groups.labels.get(tag) || '分组 ' + tag, item);
      }
    }
    if (state.selected.key && !facets.has(state.selected.key)) {
      const label = state.mode === 'group'
        ? state.groups?.labels.get(state.selected.key.slice('group:'.length)) || state.selected.label
        : state.selected.label;
      facets.set(state.selected.key, { ...state.selected, label, items: [] });
    }
    const sorted = [...facets.values()];
    if (state.mode === 'group' && state.groups) {
      const tags = [...state.groups.labels.keys()];
      const ranks = new Map(tags.map((id, rank) => ['group:' + id, rank]));
      sorted.sort((a, b) => (ranks.get(a.key) ?? Infinity) - (ranks.get(b.key) ?? Infinity));
    } else {
      sorted.sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label, 'zh-CN'));
    }
    state.facets = sorted;
  }

  function renderFacetStatus() {
    const node = find('facet-status');
    node.hidden = !state.facetStatus;
    node.textContent = state.facetStatus;
  }

  function reconcileChildren(container, nodes) {
    let next = container.firstElementChild;
    for (const node of nodes) {
      if (node === next) next = next.nextElementSibling;
      else container.insertBefore(node, next);
    }
    while (next) {
      const extra = next;
      next = next.nextElementSibling;
      extra.remove();
    }
  }

  function renderSidebar() {
    for (const button of modeButtons) button.setAttribute('aria-pressed', button.dataset.mode === state.mode);
    const existing = new Map([...facets.children].map(button => [button.dataset.key, button]));
    const buttons = [{ ...all, items: state.items }, ...state.facets].map(facet => {
      let button = existing.get(facet.key);
      if (!button) {
        button = element('button', 'facet');
        button.type = 'button';
        button.dataset.key = facet.key;
        button.append(element('span', 'facet-name'), element('span', 'facet-count'));
      }
      if (button.title !== facet.label) {
        button.title = facet.label;
        button.firstElementChild.textContent = facet.label;
      }
      const count = String(facet.items.length);
      if (button.lastElementChild.textContent !== count) button.lastElementChild.textContent = count;
      button.setAttribute('aria-current', state.selected.key === facet.key);
      return button;
    });
    reconcileChildren(facets, buttons);
    renderFacetStatus();
  }

  function renderProgress() {
    const inHeader = state.loading && state.items.length > 0;
    const status = find('loading-status');
    status.hidden = !inHeader;
    if (inHeader) status.textContent = state.progress;
    if (state.loading) find('empty-detail').textContent = inHeader ? '仍在读取后续动态。' : state.progress;
  }

  function renderFeed(items, list = feed, groupByDate = state.days !== 1) {
    const existing = new Map([...list.children].map(node => [node.dataset.id, node]));
    const now = new Date();
    const today = dayKey(now);
    const yesterday = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
    const nodes = [];
    let previousDay = '';
    for (const item of items) {
      if (groupByDate) {
        const date = new Date(item.time * 1000);
        const key = dayKey(date);
        if (key !== previousDay) {
          const id = 'date:' + key;
          let section = existing.get(id);
          if (!section) {
            section = element('li', 'feed-date');
            section.dataset.id = id;
            section.setAttribute('role', 'presentation');
            const heading = element('h3');
            const time = element('time');
            time.dateTime = key;
            heading.append(time);
            section.append(heading);
          }
          const label = key === today ? '今天' : key === yesterday ? '昨天' :
            (date.getFullYear() === now.getFullYear() ? monthAndDay : yearMonthDay).format(date);
          const time = section.querySelector('time');
          if (time.textContent !== label) time.textContent = label;
          nodes.push(section);
          previousDay = key;
        }
      }
      const card = existing.get(item.id);
      nodes.push(cardItems.get(card) === item ? card : renderItem(item));
    }
    reconcileChildren(list, nodes);
    if (tiltedCard && !tiltedCard.isConnected) resetTilt();
  }

  function renderResults() {
    const facet = currentFacet();
    const query = state.query.toLocaleLowerCase();
    const matches = (facet.items || state.items).filter(item =>
      !query || item.title.toLocaleLowerCase().includes(query) || item.author.toLocaleLowerCase().includes(query));
    const count = find('result-count');
    find('selection').textContent = facet.label;
    count.textContent = state.items.length || (!state.loading && !state.error) ? matches.length + ' 条' : '';
    find('results').setAttribute('aria-busy', state.loading);
    const notice = find('notice');
    const partialError = state.items.length > 0 && state.error;
    notice.hidden = !state.truncated && !partialError;
    notice.textContent = partialError ? '后续动态读取中断。' + errorMessage(state.error)
      : state.truncated ? '只加载了部分动态，可缩短时间范围后再查看。' : '';
    renderFeed(matches.slice(0, state.limit));
    const allVisible = matches.length <= state.limit;
    if (feedEnd.hidden !== allVisible) {
      feedEnd.hidden = allVisible;
      if (allVisible) feedObserver.unobserve(feedEnd);
      else feedObserver.observe(feedEnd);
    }

    const empty = find('empty');
    empty.hidden = matches.length > 0;
    find('login').hidden = state.error?.code !== 'auth';
    if (state.error) {
      find('empty-title').textContent = state.error.code === 'auth' ? '请先登录 B 站' : '暂时无法加载动态';
      find('empty-detail').textContent = errorMessage(state.error);
    } else if (state.loading) {
      find('empty-title').textContent = '正在加载动态';
    } else {
      find('empty-title').textContent = '这里还没有动态';
      find('empty-detail').textContent = query ? '换个关键词试试。' : '可以切换分组、动态类型或时间范围。';
    }
    renderProgress();
  }

  function renderCollections() {
    buildFacets();
    renderSidebar();
    renderResults();
  }

  function errorMessage(error) {
    if (error?.name === 'TimeoutError') return 'B 站接口响应超时，请刷新重试。';
    if (error?.name === 'TypeError') return '无法连接 B 站接口，请检查网络和扩展的站点访问权限。';
    return error?.message || '请求失败，请刷新重试。';
  }

  function renderSettings() {
    for (const button of dayButtons) button.setAttribute('aria-pressed', Number(button.dataset.days) === state.days);
    find('video-only').checked = state.onlyVideos;
    const range = state.days === 1 ? '今天' : '最近 ' + state.days + ' 天';
    find('scope').textContent = range + ' · ' + (state.onlyVideos ? '仅视频' : '全部类型');
  }

  function cancelFacets() {
    facetJob?.abort();
    facetJob = null;
    state.facetStatus = '';
  }

  async function loadFacets() {
    if (facetJob || !state.mid || state.checkingAccount || state.mode === 'up') return;
    const group = state.mode === 'group';
    if (group && state.groups && !state.groupsStale) return;
    if (!group && state.loading) return;
    const ids = group ? [] : [...new Set(state.items.map(item => item.bvid).filter(id => id && !state.zones.has(id)))];
    if (!group && !ids.length) return;
    const job = new AbortController();
    facetJob = job;
    try {
      if (group) {
        state.facetStatus = '正在读取关注分组…';
        renderFacetStatus();
        const groups = await api.groups(state.mid, job.signal);
        if (job.signal.aborted) return;
        state.groups = groups;
        state.groupsStale = false;
        state.facetStatus = '';
      } else {
        state.facetStatus = '正在识别视频分区…';
        renderFacetStatus();
        const zones = await api.zones(ids, job.signal, (count, total) => {
          if (job.signal.aborted) return;
          state.facetStatus = '识别视频分区 ' + count + '/' + total;
          renderFacetStatus();
        });
        if (job.signal.aborted) return;
        for (const [id, name] of zones) state.zones.set(id, name);
        state.facetStatus = ids.some(id => !state.zones.has(id))
          ? '部分分区未能读取，已归入「待识别分区」。' : '';
      }
    } catch (error) {
      if (job.signal.aborted) return;
      state.facetStatus = errorMessage(error);
    } finally {
      if (facetJob === job) {
        facetJob = null;
        renderCollections();
      }
    }
  }

  function cachedFeed(days, onlyVideos, cutoff, requestedAt) {
    let exactPartial;
    let complete;
    for (const range of [days, ...[1, 3, 7].filter(range => range > days)]) {
      const entry = feedCache.get(onlyVideos + ':' + range);
      if (!entry || requestedAt - entry.at >= cacheLifetime ||
          entry.at < cutoff * 1000 || entry.cutoff > cutoff) continue;
      if (!entry.truncated) {
        complete = entry;
        break;
      }
      if (range === days) exactPartial = entry;
    }
    const snapshot = complete || exactPartial;
    if (!snapshot) return null;
    return { items: snapshot.items.filter(item => item.time >= cutoff), truncated: snapshot.truncated };
  }

  async function reload(force = false) {
    feedJob?.abort();
    cancelFacets();
    const job = new AbortController();
    feedJob = job;
    const { days, onlyVideos } = state;
    state.items = [];
    state.facets = [];
    state.limit = batchSize;
    state.truncated = false;
    state.loading = true;
    state.checkingAccount = true;
    state.error = null;
    state.progress = '正在确认 B 站登录状态…';
    renderSettings();
    renderCollections();
    try {
      const mid = await api.account(job.signal);
      if (job.signal.aborted) return;
      if (state.mid !== mid) {
        state.selected = all;
        state.groups = null;
        feedCache.clear();
      }
      if (force) {
        state.groupsStale = true;
        feedCache.clear();
      }
      state.mid = mid;
      state.checkingAccount = false;
      if (state.mode === 'group') void loadFacets();
      const now = new Date();
      const requestedAt = now.getTime();
      const cutoff = days === 1 ? now.setHours(0, 0, 0, 0) / 1000 : requestedAt / 1000 - days * 86400;
      const cached = cachedFeed(days, onlyVideos, cutoff, requestedAt);
      const result = cached || await api.feed({
        days, onlyVideos, cutoff,
        signal: job.signal,
        progress: message => {
          if (job.signal.aborted) return;
          state.progress = message;
          renderProgress();
        },
        onPage: items => {
          if (job.signal.aborted) return;
          state.items = items;
          renderCollections();
        },
      });
      if (job.signal.aborted) return;
      state.items = result.items;
      state.truncated = result.truncated;
      if (!cached) feedCache.set(onlyVideos + ':' + days, { ...result, at: requestedAt, cutoff });
    } catch (error) {
      if (job.signal.aborted) return;
      if (error?.code === 'auth') {
        cancelFacets();
        state.mid = '';
        state.groups = null;
        state.selected = all;
        state.items = [];
        feedCache.clear();
      }
      state.error = error;
    } finally {
      if (!job.signal.aborted) {
        state.loading = false;
        state.checkingAccount = false;
        renderCollections();
        if (state.mode === 'zone' && state.items.length) void loadFacets();
      }
    }
  }

  function resetTilt() {
    if (tiltFrame) cancelAnimationFrame(tiltFrame);
    tiltFrame = 0;
    pointer = null;
    tiltedCard?.removeAttribute('data-tilting');
    tiltedCard = null;
  }

  function applyTilt() {
    tiltFrame = 0;
    const { card, clientX, clientY } = pointer;
    const { left, top, width, height } = card.getBoundingClientRect();
    if (!width || !height) return resetTilt();
    const x = 2 * (clientX - left) / width - 1;
    const y = 2 * (clientY - top) / height - 1;
    if (Math.abs(x) > 1 || Math.abs(y) > 1) return resetTilt();
    if (tiltedCard !== card) tiltedCard?.removeAttribute('data-tilting');
    tiltedCard = card;
    card.style.setProperty('--tilt-x', y * 4 + 'deg');
    card.style.setProperty('--tilt-y', -x * Math.min(4, 2400 / width) + 'deg');
    card.style.setProperty('--tilt-z', 5 + 2 * Math.max(Math.abs(x), Math.abs(y)) + 'px');
    card.setAttribute('data-tilting', '');
  }

  for (const list of [feed, find('history-feed')].filter(Boolean)) {
    list.addEventListener('pointermove', event => {
      if (event.pointerType !== 'mouse' || reducedMotion.matches) return;
      const card = event.target.closest('.item-frame[data-video]');
      if (!card) return resetTilt();
      pointer = { card, clientX: event.clientX, clientY: event.clientY };
      tiltFrame ||= requestAnimationFrame(applyTilt);
    }, { signal: viewEvents.signal });
    list.addEventListener('pointerleave', resetTilt, { signal: viewEvents.signal });
    list.addEventListener('pointercancel', resetTilt, { signal: viewEvents.signal });
  }
  reducedMotion.addEventListener('change', resetTilt, { signal: viewEvents.signal });
  window.addEventListener('blur', resetTilt, { signal: viewEvents.signal });
  function updateScroll() {
    backToTop.hidden = window.scrollY < 360;
    if (pointer || tiltedCard) resetTilt();
  }
  window.addEventListener('scroll', updateScroll, { passive: true, signal: viewEvents.signal });
  backToTop.addEventListener('click', event => {
    if (event.detail === 0) find(isHistoryVisible() ? 'history-heading' : 'page-title').focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: reducedMotion.matches ? 'instant' : 'smooth' });
  });
  updateScroll();

  function isHistoryVisible() {
    return find('history-page')?.hidden === false;
  }

  root.querySelector('.skip-link')?.addEventListener('click', event => {
    event.preventDefault();
    find(isHistoryVisible() ? 'history-results' : 'results').focus();
  });
  function setupSidebarScrollbar(list) {
    let timer;
    function reveal() {
      list.toggleAttribute('data-scroll-visible', true);
      clearTimeout(timer);
      timer = setTimeout(() => list.removeAttribute('data-scroll-visible'), 1000);
    }
    const events = { passive: true, signal: viewEvents.signal };
    const panel = list.closest('.sidebar');
    panel?.addEventListener('pointerenter', reveal, events);
    panel?.addEventListener('pointermove', reveal, events);
    list.addEventListener('scroll', reveal, events);
    list.addEventListener('focusin', reveal, events);
    viewEvents.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }
  setupSidebarScrollbar(facets);
  facets.addEventListener('click', event => {
    const button = event.target.closest('.facet');
    if (!button) return;
    state.selected = { key: button.dataset.key, label: button.title };
    state.limit = batchSize;
    for (const other of facets.children) other.setAttribute('aria-current', other === button);
    renderResults();
  });
  for (const button of modeButtons) button.addEventListener('click', () => {
    if (state.mode === button.dataset.mode) return;
    cancelFacets();
    state.mode = button.dataset.mode;
    state.selected = all;
    state.limit = batchSize;
    savePreferences();
    renderCollections();
    void loadFacets();
  });
  for (const button of dayButtons) button.addEventListener('click', () => {
    const days = Number(button.dataset.days);
    if (state.days === days) return;
    state.days = days;
    void reload();
  });
  find('search').addEventListener('input', event => {
    state.query = event.target.value.trim();
    state.limit = batchSize;
    renderResults();
  });
  find('video-only').addEventListener('change', event => {
    state.onlyVideos = event.target.checked;
    savePreferences();
    void reload();
  });
  find('refresh').addEventListener('click', () => void reload(true));
  const feedObserver = new IntersectionObserver(entries => {
    if (disposed || feedEnd.hidden || !entries.at(-1)?.isIntersecting) return;
    state.limit += batchSize;
    renderResults();
    // Check the new boundary even if the appended cards still fit in a tall viewport.
    if (!feedEnd.hidden) {
      feedObserver.unobserve(feedEnd);
      feedObserver.observe(feedEnd);
    }
  }, { rootMargin: '0px 0px 500px 0px' });
  if (find('history-entry') && api.historyPage) {
    globalThis.startBiliSiftHistory({ root, api, signal: viewEvents.signal, batchSize, renderFeed,
      describeError: errorMessage,
      recentVideoOnly: () => state.onlyVideos,
    });
  } else if (find('history-entry')) {
    find('history-entry').hidden = true;
  }
  find('preview-tag').hidden = !preview;
  void loadPreferences().then(() => {
    if (!disposed) return reload();
  });
  return () => {
    disposed = true;
    viewEvents.abort();
    feedObserver.disconnect();
    resetTilt();
    feedJob?.abort();
    cancelFacets();
  };
};

if (globalThis.BiliSiftApi || globalThis.BiliSiftPreview) {
  const preview = Boolean(globalThis.BiliSiftPreview);
  globalThis.startBiliSiftDashboard({
    api: globalThis.BiliSiftPreview || globalThis.BiliSiftApi,
    preview,
  });
}
