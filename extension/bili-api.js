'use strict';

globalThis.BiliSiftApi = (() => {
  const apiOrigin = 'https://api.bilibili.com';
  const pageLimits = { 1: 15, 3: 30, 7: 50 };
  const mediaHosts = ['bilibili.com', 'hdslb.com', 'biliimg.com'];

  function allowedUrl(value, hosts) {
    if (typeof value !== 'string' || !value) return '';
    try {
      const url = new URL(value.startsWith('//') ? 'https:' + value : value);
      if (url.protocol === 'http:') url.protocol = 'https:';
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        hosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return url.href;
    } catch {
      // A missing or malformed media URL can be omitted.
    }
    return '';
  }

  function apiError(message, code) {
    return Object.assign(new Error(message), { code });
  }

  function blockedRequest(detail, rateLimited) {
    const reason = rateLimited ? 'B 站限制了请求频率' : 'B 站暂时拦截了请求';
    return apiError(`${reason}，请稍后再试（${detail}）。`, 'blocked');
  }

  async function request(path, params, signal) {
    const url = new URL(path, apiOrigin);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(16000)]);
    const response = await fetch(url, {
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      signal: requestSignal,
    });
    if ([403, 412, 429].includes(response.status)) {
      throw blockedRequest('HTTP ' + response.status, response.status === 429);
    }
    if (!response.ok) throw apiError('B 站接口返回 HTTP ' + response.status + '。', 'api');
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      requestSignal.throwIfAborted();
      throw apiError('B 站接口返回了无法读取的内容。', 'api');
    }
    if (payload?.code === -101) throw apiError('请在当前浏览器登录 B 站，然后刷新这里。', 'auth');
    if ([-352, -412, -799].includes(payload?.code)) {
      throw blockedRequest('B 站错误码 ' + payload.code, payload.code === -799);
    }
    if (payload?.code !== 0) {
      throw apiError(String(payload?.message || 'B 站接口请求失败。'), 'api');
    }
    return payload.data;
  }

  async function pause(ms, signal) {
    await new Promise(resolve => setTimeout(resolve, ms));
    signal.throwIfAborted();
  }

  function majorInfo(major) {
    if (!major) return {};
    const { archive, opus, article, pgc, ugc_season, live_rcmd, live, draw } = major;
    if (archive) return { title: archive.title, cover: archive.cover, url: archive.jump_url, bvid: archive.bvid, duration: archive.duration_text };
    if (opus) return { title: opus.title || opus.summary?.text, cover: opus.pics?.[0]?.url, url: opus.jump_url };
    if (article) return { title: article.title, cover: article.covers?.[0], url: article.jump_url };
    if (pgc) return { title: pgc.title, cover: pgc.cover, url: pgc.jump_url };
    if (ugc_season) return { title: ugc_season.title, cover: ugc_season.cover, url: ugc_season.jump_url };
    if (live) return { title: live.title, cover: live.cover, url: live.jump_url };
    if (live_rcmd) {
      try {
        const info = JSON.parse(live_rcmd.content).live_play_info;
        return { title: info.title, cover: info.cover, url: info.link };
      } catch {
        return {};
      }
    }
    return { cover: draw?.items?.[0]?.src };
  }

  function typeLabel(type) {
    switch (type) {
      case 'DYNAMIC_TYPE_AV': return '视频';
      case 'DYNAMIC_TYPE_DRAW':
      case 'DYNAMIC_TYPE_WORD': return '图文';
      case 'DYNAMIC_TYPE_ARTICLE': return '专栏';
      case 'DYNAMIC_TYPE_LIVE':
      case 'DYNAMIC_TYPE_LIVE_RCMD': return '直播';
      case 'DYNAMIC_TYPE_FORWARD': return '转发';
      case 'DYNAMIC_TYPE_UGC_SEASON': return '合集';
      case 'DYNAMIC_TYPE_PGC':
      case 'DYNAMIC_TYPE_PGC_UNION': return '番剧';
      default: return '动态';
    }
  }

  function parseItem(raw) {
    const author = raw?.modules?.module_author;
    const time = Number(author?.pub_ts);
    const id = String(raw?.id_str ?? '');
    if (!/^[0-9]+$/.test(id) || !Number.isFinite(time) || time <= 0) return null;
    const dynamic = raw.modules.module_dynamic;
    const original = raw.type === 'DYNAMIC_TYPE_FORWARD' && raw.orig?.modules?.module_dynamic;
    const source = original || dynamic;
    const info = majorInfo(source?.major);
    const title = String(info.title || source?.desc?.text || '分享了动态');
    const bvid = typeof info.bvid === 'string' && /^BV[0-9A-Za-z]+$/.test(info.bvid) ? info.bvid : '';
    const dynamicUrl = 'https://t.bilibili.com/' + id;
    const mid = String(author.mid ?? '');
    return {
      id, time, bvid, mid,
      title: original ? '转发：' + title : title,
      author: String(author.name || '未知 UP 主'),
      authorUrl: /^[0-9]+$/.test(mid) ? 'https://space.bilibili.com/' + mid : '',
      url: original ? dynamicUrl : allowedUrl(info.url, ['bilibili.com']) ||
        (bvid ? 'https://www.bilibili.com/video/' + bvid : dynamicUrl),
      cover: allowedUrl(info.cover, mediaHosts),
      avatar: allowedUrl(author.face, mediaHosts),
      kind: typeLabel(raw.type),
      duration: String(info.duration || ''),
    };
  }

  async function account(signal) {
    const data = await request('/x/web-interface/nav', {}, signal);
    if (!data?.mid || data.isLogin === false) {
      throw apiError('请在当前浏览器登录 B 站，然后刷新这里。', 'auth');
    }
    return String(data.mid);
  }

  async function feed({
    days, onlyVideos, signal, progress,
    cutoff = Date.now() / 1000 - days * 86400,
    onPage = () => {},
  }) {
    const items = new Map();
    const offsets = new Set(['']);
    let offset = '';
    let truncated = false;
    let previousRequest = -Infinity;
    const sortedItems = () => [...items.values()].sort((a, b) => b.time - a.time);
    for (let page = 1; page <= pageLimits[days]; page++) {
      const wait = 250 - (performance.now() - previousRequest);
      if (wait > 0) await pause(wait, signal);
      progress('正在读取第 ' + page + ' 页…');
      previousRequest = performance.now();
      const data = await request('/x/polymer/web-dynamic/v1/feed/all', {
        type: onlyVideos ? 'video' : 'all',
        page,
        offset,
        timezone_offset: new Date().getTimezoneOffset(),
        features: 'itemOpusStyle',
      }, signal);
      const entries = Array.isArray(data?.items) ? data.items.map(parseItem).filter(Boolean) : [];
      const recent = entries.filter(item => item.time >= cutoff);
      const previousSize = items.size;
      for (const item of recent) {
        if (!items.has(item.id)) items.set(item.id, item);
      }
      if (items.size !== previousSize) onPage(sortedItems());
      if (!data?.has_more || (entries.length && !recent.length)) break;
      const next = String(data.offset ?? '');
      if (page === pageLimits[days] || !next || offsets.has(next)) {
        truncated = true;
        break;
      }
      offset = next;
      offsets.add(next);
    }
    return { items: sortedItems(), truncated };
  }

  async function groups(mid, signal) {
    let previousRequest = performance.now();
    const payload = await request('/x/relation/tags', {}, signal);
    if (!Array.isArray(payload)) throw apiError('无法识别关注分组数据。', 'api');
    const labels = new Map();
    const byMid = new Map();
    for (const tag of payload) {
      const id = String(tag.tagid);
      labels.set(id, String(tag.name || '分组 ' + id));
      if (id === '0' || !tag.count) continue;
      for (let page = 1; page <= Math.ceil(tag.count / 50); page++) {
        const wait = 180 - (performance.now() - previousRequest);
        if (wait > 0) await pause(wait, signal);
        previousRequest = performance.now();
        const users = await request('/x/relation/tag', { mid, tagid: id, pn: page, ps: 50 }, signal);
        if (!Array.isArray(users)) throw apiError('无法识别关注分组成员。', 'api');
        for (const user of users) {
          const userId = String(user.mid);
          if (!byMid.has(userId)) byMid.set(userId, new Set());
          byMid.get(userId).add(id);
        }
        if (users.length < 50) break;
      }
    }
    if (!labels.has('0')) labels.set('0', '默认分组');
    return { labels, byMid };
  }

  async function followings({ signal, onPage }) {
    const mid = await account(signal);
    const seen = new Set();
    const pageSize = 50;
    for (let pn = 1; ; pn++) {
      if (pn > 1) await pause(250, signal);
      const users = await request('/x/relation/tag', { mid, tagid: '-20', pn, ps: pageSize }, signal);
      if (!Array.isArray(users)) throw apiError('无法读取关注列表。', 'api');
      const batch = [];
      for (const user of users) {
        const id = String(user?.mid ?? '');
        const name = typeof user?.uname === 'string' ? user.uname.trim() : '';
        if (!/^\d{1,20}$/.test(id) || !name || seen.has(id)) continue;
        seen.add(id);
        batch.push({ mid: id, name, avatar: allowedUrl(user.face, mediaHosts) });
      }
      if (batch.length) onPage(batch);
      if (users.length < pageSize) return;
      if (!batch.length) throw apiError('关注列表未读完，请重新打开查询窗口重试。', 'api');
    }
  }

  async function historyPage(mid, offset, signal) {
    const data = await request('/x/polymer/web-dynamic/v1/feed/space', {
      host_mid: mid, offset,
      timezone_offset: new Date().getTimezoneOffset(), features: 'itemOpusStyle',
    }, signal);
    if (!Array.isArray(data?.items) || ![true, false, 0, 1].includes(data.has_more)) {
      throw apiError('无法识别该 UP 主的空间动态。', 'api');
    }
    const items = [];
    const regularTimes = [];
    for (const raw of data.items) {
      const item = parseItem(raw);
      if (!item) continue;
      if (raw.modules.module_tag?.text !== '置顶') regularTimes.push(item.time);
      const bodies = [raw.modules.module_dynamic, raw.orig?.modules?.module_dynamic];
      item.searchText = bodies.flatMap(dynamic => [dynamic?.desc?.text, dynamic?.major?.opus?.summary?.text])
        .filter(text => typeof text === 'string').join('\n');
      items.push(item);
    }
    return {
      items,
      next: data.has_more ? String(data.offset ?? '') : null,
      oldest: regularTimes.length ? Math.min(...regularTimes) : null,
      newest: regularTimes.length ? Math.max(...regularTimes) : null,
    };
  }

  async function zones(ids, signal, progress) {
    const labels = new Map();
    let failures = 0;
    let done = 0;
    let next = 0;
    async function worker() {
      while (next < ids.length && failures < 3) {
        const id = ids[next++];
        try {
          const video = await request('/x/web-interface/view', { bvid: id }, signal);
          labels.set(id, String(video?.tname || video?.tname_v2 || '其他'));
        } catch (error) {
          signal.throwIfAborted();
          failures++;
        }
        progress(++done, ids.length);
        await pause(200, signal);
      }
    }
    await Promise.all([worker(), worker()]);
    return labels;
  }

  return { account, feed, followings, groups, historyPage, zones };
})();
