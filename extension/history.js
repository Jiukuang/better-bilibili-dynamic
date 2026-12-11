'use strict';

function createHistoryReader(api) {
  const cacheLifetime = 5 * 60 * 1000;
  const pageInterval = 1500;
  let lastRequest = -Infinity;
  let cache;

  async function requestHistory(request, signal) {
    const delay = pageInterval - (performance.now() - lastRequest);
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    signal.throwIfAborted();
    lastRequest = performance.now();
    return request();
  }

  return async function readHistory(query, signal, onReady, onPage) {
    const { mid, start, end } = query;
    const viewer = await requestHistory(() => api.account(signal), signal);
    signal.throwIfAborted();
    if (query.viewer !== null && query.viewer !== viewer) {
      cache = undefined;
      throw Object.assign(new Error('B 站账号已切换，请重新选择 UP 主。'), { code: 'account-changed' });
    }
    if (!cache || cache.viewer !== viewer || cache.mid !== mid ||
        (query.viewer === null && cache.expires <= performance.now())) {
      cache = { viewer, mid, expires: 0, pages: new Map() };
    }
    query.viewer = viewer;
    onReady();
    while (true) {
      const offset = query.offset;
      let page = cache.pages.get(offset);
      if (page) {
        query.cachedPages++;
      } else {
        page = await requestHistory(() => api.historyPage(mid, offset, signal), signal);
        signal.throwIfAborted();
        cache.pages.set(offset, page);
        cache.expires = performance.now() + cacheLifetime;
      }
      query.pages++;
      const matches = page.items.filter(item => (start === null || item.time >= start) && (end === null || item.time < end));
      onPage(matches);
      if (start !== null && page.oldest !== null && page.oldest <= start) query.reachedStart = true;
      const pastStart = start !== null && page.newest !== null && page.newest < start;
      if (page.next === null || pastStart) return { beforeStartUnavailable: start !== null && !query.reachedStart };
      if (!page.next || query.offsets.has(page.next)) return { partial: true };
      // A refused request leaves this position and the displayed results intact.
      query.offset = page.next;
      query.offsets.add(page.next);
    }
  };
}

globalThis.startBiliSiftHistory = ({ root, api, signal, batchSize, recentVideoOnly, renderFeed, describeError }) => {
  const readHistory = createHistoryReader(api);
  const find = id => root.getElementById(id);
  const recent = find('recent-page');
  const page = find('history-page');
  const dialog = find('history-dialog');
  const form = find('history-form');
  const up = find('history-up');
  const upDropdown = find('history-up-dropdown');
  const upOptions = find('history-up-options');
  const upStatus = find('history-up-status');
  const startDate = find('history-start');
  const endDate = find('history-end');
  const search = find('history-search');
  const videoOnly = find('history-video-only');
  const feed = find('history-feed');
  const boundary = find('history-feed-end');
  const message = find('history-form-error');
  const normalizeName = name => name.normalize('NFKC').trim().toLocaleLowerCase();
  const itemTimeOrder = (a, b) => b.time - a.time || b.id.localeCompare(a.id);
  let job;
  let status;
  let currentQuery;
  let recentScroll = 0;
  let datesInitialized = false;
  let videoPreferenceInitialized = false;
  let limit = batchSize;
  let frame = 0;
  const items = new Map();
  const followed = new Map();
  let followedLoad;
  let followedState = 'idle';
  let followedError = '';
  let chosenUp;
  let showingOptions = false;
  let activeMid = '';

  function listen(node, event, fn) {
    node.addEventListener(event, fn, { signal });
  }

  function showError(text) {
    message.textContent = text;
    message.hidden = !text;
  }

  function openDialog() {
    if (!datesInitialized) {
      endDate.value = formatDate(new Date());
      datesInitialized = true;
    }
    showError('');
    dialog.showModal();
  }

  function closeUpOptions() {
    showingOptions = false;
    activeMid = '';
    upDropdown.hidden = true;
    up.setAttribute('aria-expanded', 'false');
    up.removeAttribute('aria-activedescendant');
  }

  function activateUp(mid, scroll = false) {
    activeMid = mid;
    for (const option of upOptions.children) {
      const active = option.dataset.mid === mid;
      option.setAttribute('aria-selected', String(active));
      if (active && scroll) option.scrollIntoView({ block: 'nearest' });
    }
    if (mid) up.setAttribute('aria-activedescendant', 'history-up-option-' + mid);
    else up.removeAttribute('aria-activedescendant');
  }

  function renderUpOptions() {
    const keyword = normalizeName(up.value);
    if (!showingOptions || !keyword || chosenUp || !dialog.open) return;
    const words = keyword.split(/\s+/);
    const matches = [...followed.values()]
      .filter(user => words.every(word => user.normalized.includes(word)))
      .sort((a, b) => Number(b.normalized === keyword) - Number(a.normalized === keyword) ||
        Number(b.normalized.startsWith(keyword)) - Number(a.normalized.startsWith(keyword)));
    const names = new Map();
    for (const user of matches) names.set(user.normalized, (names.get(user.normalized) || 0) + 1);
    const options = matches.slice(0, 50).map(user => {
      const option = document.createElement('li');
      option.id = 'history-up-option-' + user.mid;
      option.dataset.mid = user.mid;
      option.setAttribute('role', 'option');
      if (user.avatar) {
        const avatar = document.createElement('img');
        avatar.src = user.avatar;
        avatar.alt = '';
        avatar.loading = 'lazy';
        option.append(avatar);
      }
      const name = document.createElement('span');
      name.textContent = user.name;
      option.append(name);
      if (names.get(user.normalized) > 1) {
        const id = document.createElement('small');
        id.textContent = 'UID ' + user.mid;
        option.append(id);
      }
      return option;
    });
    const scrollTop = upOptions.scrollTop;
    upOptions.replaceChildren(...options);
    upOptions.scrollTop = scrollTop;
    const hint = followedError || (followedState === 'loading' ? '正在读取关注列表…' :
      !matches.length ? '关注列表中没有匹配的 UP 主。' :
      matches.length > options.length ? '输入更多昵称字符可缩小范围。' : '');
    upStatus.textContent = hint;
    upStatus.hidden = !hint;
    upDropdown.hidden = false;
    up.setAttribute('aria-expanded', String(options.length > 0));
    activateUp(options.some(option => option.dataset.mid === activeMid) ? activeMid : '');
  }

  async function loadFollowed() {
    const requesting = new AbortController();
    followedLoad = requesting;
    followedState = 'loading';
    renderUpOptions();
    try {
      await api.followings({
        signal: requesting.signal,
        onPage: users => {
          if (followedLoad !== requesting) return;
          for (const user of users) followed.set(user.mid, { ...user, normalized: normalizeName(user.name) });
          renderUpOptions();
        },
      });
    } catch (error) {
      if (followedLoad !== requesting) return;
      followedError = `${followed.size ? '关注列表未读完。' : '关注列表读取失败。'}${describeError(error)}`;
    } finally {
      if (followedLoad === requesting) {
        followedLoad = null;
        followedState = 'loaded';
        renderUpOptions();
      }
    }
  }

  function showUpOptions() {
    if (!up.value.trim() || chosenUp) return closeUpOptions();
    showingOptions = true;
    if (followedState === 'idle') void loadFollowed();
    else renderUpOptions();
  }

  function chooseUp(mid) {
    const user = followed.get(mid);
    if (!user) return;
    chosenUp = user;
    up.value = user.name;
    closeUpOptions();
    showError('');
    up.focus();
  }

  function clearFollowed() {
    followedLoad?.abort();
    followedLoad = null;
    followedState = 'idle';
    followedError = '';
    followed.clear();
    upOptions.replaceChildren();
    closeUpOptions();
  }

  function parseDate(value) {
    const text = value.trim().normalize('NFKC');
    if (!text) return null;
    const parts = /^(\d{4,})\/(\d{1,2})\/(\d{1,2})$/.exec(text) ||
      /^(\d{4,})-(\d{1,2})-(\d{1,2})$/.exec(text) || /^(\d{4})(\d{2})(\d{2})$/.exec(text);
    if (!parts) return undefined;
    const [, year, month, day] = parts.map(Number);
    const date = new Date(2000, 0, 1);
    date.setFullYear(year, month - 1, day);
    if (year < 1 || date.getFullYear() !== year || date.getMonth() + 1 !== month || date.getDate() !== day) return undefined;
    return date;
  }

  function formatDate(date) {
    return [String(date.getFullYear()).padStart(4, '0'),
      String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('/');
  }

  function setBoundary(visible) {
    if (boundary.hidden === !visible) return;
    boundary.hidden = !visible;
    if (visible) observer.observe(boundary);
    else observer.unobserve(boundary);
  }

  function renderResults() {
    const keyword = search.value.trim().toLocaleLowerCase();
    const matches = [...items.values()].filter(item => (!videoOnly.checked || item.kind === '视频') &&
      (!keyword || [item.title, item.author, item.searchText].some(text => text?.toLocaleLowerCase().includes(keyword))));
    const narrowed = Boolean(keyword || videoOnly.checked);
    find('history-count').textContent = narrowed ? `匹配 ${matches.length} 条 · 已找到 ${items.size} 条` : `已找到 ${items.size} 条`;
    renderFeed(matches.sort(itemTimeOrder).slice(0, limit), feed, true);
    setBoundary(matches.length > limit);
    find('history-empty').hidden = matches.length > 0;
    const emptyTitle = find('history-empty-title');
    const emptyDetail = find('history-empty-detail');
    if (items.size) {
      emptyTitle.textContent = '当前筛选下暂无匹配';
      emptyDetail.textContent = job ? '正在继续读取，后续结果会应用当前筛选条件。' : '可以调整关键词或视频筛选条件。';
    } else if (job) {
      emptyTitle.textContent = '正在查找历史动态';
      emptyDetail.textContent = '有匹配的动态后会陆续显示。';
    } else if (status.phase === 'blocked') {
      emptyTitle.textContent = 'B 站暂未返回动态';
      emptyDetail.textContent = '待 B 站恢复后，可在上方重试。';
    } else {
      emptyTitle.textContent = status.phase === 'complete' ? '已读取的历史中未找到匹配动态' : '暂未读到匹配动态';
      emptyDetail.textContent = status.phase === 'complete' ? '可以修改时间范围或查询对象。' : '请查看上方的查询状态。';
    }
  }

  function renderStatus() {
    const { phase, beforeStartUnavailable, detail } = status;
    const { mid, pages, cachedPages } = currentQuery;
    const titles = { loading: '正在查询', complete: '查询完成', partial: '查询未完全覆盖', stopped: '查询已停止',
      blocked: 'B 站请求受限', error: '查询中断' };
    find('history-status').textContent = titles[phase];
    const coverage = `已读取 ${pages} 页${cachedPages ? `（复用 ${cachedPages} 页）` : ''}`;
    const earlyEnd = beforeStartUnavailable ? 'B 站未返回早至开始日期的动态' : '';
    const running = phase === 'loading' ? (status.stage === 'account' ? '正在校验登录状态' : `正在读取第 ${pages + 1} 页`) : '';
    find('history-detail').textContent = [coverage, running, earlyEnd, detail].filter(Boolean).join(' · ');
    find('history-stop').hidden = phase !== 'loading';
    const retry = find('history-retry');
    retry.hidden = phase !== 'blocked';
    retry.textContent = pages ? '继续查询' : '重试查询';
    const original = find('history-open-space');
    original.hidden = phase !== 'blocked';
    if (!original.hidden) original.href = 'https://space.bilibili.com/' + mid + '/dynamic';
    find('history-feed').setAttribute('aria-busy', String(phase === 'loading'));
  }

  function flushResults() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    renderResults();
  }

  function cancelQuery() {
    job?.abort();
    job = null;
  }

  function addItems(batch) {
    for (const item of batch) {
      if (items.has(item.id)) continue;
      items.set(item.id, item);
    }
    if (batch.length) frame ||= requestAnimationFrame(flushResults);
  }

  function startQuery(mid, start, end, label, range) {
    cancelQuery();
    currentQuery = { mid, start, end, viewer: null, offset: '', offsets: new Set(['']),
      pages: 0, cachedPages: 0, reachedStart: false };
    items.clear();
    if (!videoPreferenceInitialized) {
      videoOnly.checked = recentVideoOnly();
      videoPreferenceInitialized = true;
    }
    limit = batchSize;
    search.value = '';
    if (page.hidden) recentScroll = window.scrollY;
    recent.hidden = true;
    page.hidden = false;
    find('history-scope').textContent = `UP 主 · ${label}　／　${range}`;
    void runQuery();
    find('history-heading').focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  async function runQuery() {
    if (job || !currentQuery) return;
    const requesting = new AbortController();
    job = requesting;
    status = { stage: 'account', phase: 'loading' };
    renderStatus();
    flushResults();
    try {
      const result = await readHistory(currentQuery, requesting.signal,
        () => {
          if (job !== requesting) return;
          status.stage = 'pages';
          renderStatus();
        },
        batch => {
          if (job !== requesting) return;
          addItems(batch);
          renderStatus();
        },
      );
      if (job !== requesting) return;
      status = { ...result, phase: result.partial ? 'partial' : 'complete',
        detail: result.partial ? 'B 站未提供可用的下一页位置。' : '' };
    } catch (error) {
      if (job !== requesting) return;
      status.phase = error?.code === 'blocked' ? 'blocked' : 'error';
      if (error?.code === 'account-changed') {
        items.clear();
        currentQuery.pages = 0;
        currentQuery.cachedPages = 0;
        chosenUp = null;
        up.value = '';
        status.detail = describeError(error);
        return;
      }
      const stage = status.stage === 'account' ? '登录状态校验失败。' : `空间动态读取失败（第 ${currentQuery.pages + 1} 页）。`;
      const retained = items.size ? ' 已保留已查到的结果。' : '';
      status.detail = `${stage}${describeError(error)}${retained}`;
    } finally {
      if (job === requesting) {
        job = null;
        renderStatus();
        flushResults();
      }
    }
  }

  const observer = new IntersectionObserver(entries => {
    if (boundary.hidden || !entries.at(-1)?.isIntersecting) return;
    limit += batchSize;
    renderResults();
    if (!boundary.hidden) {
      observer.unobserve(boundary);
      observer.observe(boundary);
    }
  }, { rootMargin: '0px 0px 500px 0px' });

  listen(find('history-entry'), 'click', openDialog);
  listen(find('edit-history'), 'click', openDialog);
  listen(find('history-close'), 'click', () => dialog.close());
  listen(dialog, 'close', clearFollowed);
  for (const input of [startDate, endDate]) {
    const control = input.parentElement;
    const picker = control.querySelector('.history-date-native');
    const calendarButton = control.querySelector('.history-date-button');
    listen(input, 'input', () => showError(''));
    listen(input, 'blur', () => {
      const date = parseDate(input.value);
      if (date) input.value = formatDate(date);
    });
    listen(calendarButton, 'click', () => {
      const date = parseDate(input.value);
      picker.value = date ? formatDate(date).replaceAll('/', '-') : '';
      picker.showPicker();
    });
    listen(picker, 'change', () => {
      input.value = picker.value.replaceAll('-', '/');
      showError('');
    });
  }
  listen(up, 'input', event => {
    chosenUp = null;
    activeMid = '';
    showError('');
    if (event.isComposing) closeUpOptions();
    else showUpOptions();
  });
  listen(up, 'compositionend', showUpOptions);
  listen(up, 'focus', showUpOptions);
  listen(up, 'blur', closeUpOptions);
  listen(up, 'keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && !upDropdown.hidden) {
      event.preventDefault();
      closeUpOptions();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      showUpOptions();
      const options = [...upOptions.children];
      if (upDropdown.hidden || !options.length) return;
      event.preventDefault();
      const current = options.findIndex(option => option.dataset.mid === activeMid);
      const next = event.key === 'ArrowDown' ? current + 1 : (current < 0 ? options.length - 1 : current - 1);
      activateUp(options[Math.max(0, Math.min(options.length - 1, next))].dataset.mid, true);
    } else if (event.key === 'Enter' && !upDropdown.hidden && activeMid) {
      event.preventDefault();
      chooseUp(activeMid);
    }
  });
  listen(upOptions, 'mousedown', event => {
    if (event.target.closest('[role="option"]')) event.preventDefault();
  });
  listen(upOptions, 'click', event => {
    const option = event.target.closest('[role="option"]');
    if (option) chooseUp(option.dataset.mid);
  });
  listen(form, 'submit', event => {
    event.preventDefault();
    const firstDate = parseDate(startDate.value);
    const lastDate = parseDate(endDate.value);
    if (firstDate === undefined || lastDate === undefined) return showError('请输入有效日期，例如 2025/01/01。');
    if (firstDate && lastDate && firstDate > lastDate) return showError('开始日期不能晚于结束日期。');
    const start = firstDate ? firstDate.getTime() / 1000 : null;
    const followingDay = lastDate && new Date(lastDate);
    const end = followingDay ? followingDay.setDate(followingDay.getDate() + 1) / 1000 : null;
    if (![start, end].every(value => value === null || Number.isSafeInteger(value))) return showError('请输入有效日期。');
    if (!chosenUp || up.value !== chosenUp.name) return showError('请输入昵称，并从下拉列表选择已关注的 UP 主。');
    if (firstDate) startDate.value = formatDate(firstDate);
    if (lastDate) endDate.value = formatDate(lastDate);
    const range = start === null ? (end === null ? '全部时间' : `截至 ${endDate.value}`) :
      (end === null ? `从 ${startDate.value} 起` : `${startDate.value} 至 ${endDate.value}`);
    dialog.close();
    startQuery(chosenUp.mid, start, end, chosenUp.name, range);
  });
  listen(search, 'input', () => { limit = batchSize; renderResults(); });
  listen(videoOnly, 'change', () => { limit = batchSize; flushResults(); });
  listen(find('history-stop'), 'click', () => {
    if (!job) return;
    cancelQuery();
    status.phase = 'stopped';
    status.detail = '已保留本次找到的结果。';
    renderStatus();
    flushResults();
  });
  listen(find('history-retry'), 'click', () => {
    if (status?.phase === 'blocked') void runQuery();
  });
  listen(find('back-to-recent'), 'click', () => {
    cancelQuery();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    setBoundary(false);
    page.hidden = true;
    recent.hidden = false;
    currentQuery = null;
    items.clear();
    feed.replaceChildren();
    find('history-entry').focus({ preventScroll: true });
    window.scrollTo({ top: recentScroll, behavior: 'instant' });
  });
  signal.addEventListener('abort', () => {
    cancelQuery();
    clearFollowed();
    if (frame) cancelAnimationFrame(frame);
    observer.disconnect();
    if (dialog.open) dialog.close();
  }, { once: true });
};
