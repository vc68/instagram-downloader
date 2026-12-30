/**
 * inject.js —— 运行在页面「主世界」(MAIN world)
 *
 * 职责：拿到 Instagram 真正的原始媒体数据（而不是从 DOM 里猜）。
 *   1. 解析页面内嵌的 SJS JSON（<script type="application/json" data-sjs>）
 *   2. 挂钩 window.fetch / XMLHttpRequest，抓取 GraphQL 与 api/v1 接口的响应
 *   3. 递归遍历 JSON，提取任何 image_versions2 / video_versions / carousel_media 节点
 *   4. 按 media id 与 shortcode 建索引，通过 window.postMessage 推送给内容脚本
 *
 * 为什么这么做：Instagram 的 DOM class 名是构建时生成的乱码且频繁变动，
 * 靠选择器抓 <img srcset> 只能拿到展示尺寸。真正的「原图 / 最高码率视频」
 * 只存在于接口返回的 image_versions2.candidates / video_versions 里。
 */
(() => {
  'use strict';

  if (window.__IGDL_INJECTED__) return;
  window.__IGDL_INJECTED__ = true;

  /* ------------------------------------------------------------------ *
   * 存储
   * ------------------------------------------------------------------ */
  const BY_KEY = new Map();   // "id:xxx" / "code:xxx"  -> record
  const seen = new WeakSet();
  let scanning = false;

  const MAX_DEPTH = 24;
  const MAX_OBJECTS = 60000;   // 单次扫描上限，防止卡死
  let visited = 0;

  /* ------------------------------------------------------------------ *
   * 工具
   * ------------------------------------------------------------------ */
  const toStr = (v) => (v === null || v === undefined ? '' : String(v));

  function post(msg) {
    try {
      window.postMessage(Object.assign({ __igdl: true }, msg), window.location.origin);
    } catch (_) {
      try { window.postMessage(Object.assign({ __igdl: true }, msg), '*'); } catch (__) {}
    }
  }

  function areaOf(o) {
    return (Number(o && o.width) || 0) * (Number(o && o.height) || 0);
  }

  /** 候选列表里挑「面积最大」的一个，而不是盲目取 [0] */
  function pickLargest(list) {
    if (!Array.isArray(list)) return null;
    let best = null;
    for (const c of list) {
      if (!c || !c.url) continue;
      if (!best || areaOf(c) > areaOf(best)) best = c;
    }
    return best;
  }

  function normCandidates(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter((c) => c && typeof c.url === 'string' && c.url.length > 0)
      .map((c) => ({
        url: c.url,
        width: Number(c.width) || 0,
        height: Number(c.height) || 0,
        type: c.type || 0,
      }))
      .sort((a, b) => b.width * b.height - a.width * a.height);
  }

  /* ------------------------------------------------------------------ *
   * 归一化：把 Instagram 各种形态的媒体节点统一成内部结构
   * ------------------------------------------------------------------ */

  /** 单个媒体项（一张图 或 一个视频） */
  function normItem(m) {
    if (!m || typeof m !== 'object') return null;

    const imageAll = normCandidates(m.image_versions2 && m.image_versions2.candidates);
    // 某些结构把图放在 display_uri / image_versions
    if (!imageAll.length && m.display_uri) {
      imageAll.push({ url: m.display_uri, width: Number(m.original_width) || 0, height: Number(m.original_height) || 0, type: 0 });
    }
    const videoAll = normCandidates(m.video_versions);

    if (!imageAll.length && !videoAll.length) return null;

    const item = {
      id: toStr(m.pk || m.id || m.media_id),
      image: imageAll[0] || null,
      video: videoAll[0] || null,
      imageAll,
      videoAll,
      width: Number(m.original_width) || (imageAll[0] && imageAll[0].width) || 0,
      height: Number(m.original_height) || (imageAll[0] && imageAll[0].height) || 0,
      isVideo: !!(videoAll.length || Number(m.media_type) === 2),
    };

    // DASH 清单存在时记录最高分辨率（用于提示，不直接下载，需要合流）
    const dash = m.video_dash_manifest;
    if (typeof dash === 'string' && dash.indexOf('<') !== -1) {
      let maxH = 0;
      const re = /height="(\d+)"/g;
      let mt;
      while ((mt = re.exec(dash))) maxH = Math.max(maxH, parseInt(mt[1], 10) || 0);
      if (maxH) item.dashMaxHeight = maxH;
    }

    return item;
  }

  /** 一个贴文 */
  function normPost(m) {
    if (!m || typeof m !== 'object') return null;

    const code = toStr(m.code || m.shortcode || (m.node && m.node.code));
    const id = toStr(m.pk || m.id || m.media_id || (m.node && m.node.id));

    let items = [];
    const carousel = m.carousel_media || m.carousel_media_count ? m.carousel_media : null;
    if (Array.isArray(carousel) && carousel.length) {
      items = carousel.map(normItem).filter(Boolean);
    }
    if (!items.length) {
      const single = normItem(m);
      if (single) items = [single];
    }
    if (!items.length) return null;

    const user =
      (m.user && (m.user.username || m.user.pk)) ||
      (m.owner && m.owner.username) ||
      (m.node && m.node.user && m.node.user.username) ||
      '';

    const caption =
      (m.caption && (m.caption.text || m.caption)) ||
      (m.edge_media_to_caption && m.edge_media_to_caption.edges && m.edge_media_to_caption.edges[0] &&
        m.edge_media_to_caption.edges[0].node && m.edge_media_to_caption.edges[0].node.text) ||
      '';

    return {
      id,
      code,
      username: toStr(user),
      takenAt: Number(m.taken_at || m.taken_at_timestamp || m.device_timestamp) || 0,
      productType: toStr(m.product_type || ''),
      mediaType: Number(m.media_type) || 0,
      caption: toStr(caption).slice(0, 300),
      items,
    };
  }

  /* ------------------------------------------------------------------ *
   * 注册
   * ------------------------------------------------------------------ */
  function register(rec) {
    if (!rec) return;
    let isNew = false;
    const keys = [];
    if (rec.id) keys.push('id:' + rec.id);
    if (rec.code) keys.push('code:' + rec.code);
    if (!keys.length) return;

    for (const k of keys) {
      const prev = BY_KEY.get(k);
      // 新数据更完整（item 更多 / 之前没有视频）时覆盖
      if (!prev || rec.items.length > prev.items.length) {
        BY_KEY.set(k, rec);
        isNew = true;
      }
    }
    if (isNew) post({ type: 'media', rec });
  }

  /* ------------------------------------------------------------------ *
   * 递归扫描
   * ------------------------------------------------------------------ */
  function looksLikeMedia(o) {
    return !!(
      o.image_versions2 ||
      o.video_versions ||
      o.carousel_media ||
      (o.media_type !== undefined && (o.code || o.pk)) ||
      o.shortcode_media
    );
  }

  function scan(root, depth) {
    if (depth > MAX_DEPTH || !root || typeof root !== 'object') return;
    if (visited > MAX_OBJECTS) return;
    if (seen.has(root)) return;
    seen.add(root);
    visited++;

    if (looksLikeMedia(root)) {
      // 情况 A：整颗就是 shortcode_media 包装
      const candidates = [root, root.shortcode_media, root.node, root.media].filter(Boolean);
      for (const c of candidates) {
        if (c && typeof c === 'object' && (c.image_versions2 || c.video_versions || c.carousel_media)) {
          try { register(normPost(c)); } catch (_) {}
        }
      }
      // 情况 B：这是一个 items 数组里的元素
      if (root.code || root.shortcode) {
        try { register(normPost(root)); } catch (_) {}
      }
    }

    if (Array.isArray(root)) {
      for (let i = 0; i < root.length; i++) scan(root[i], depth + 1);
      return;
    }
    for (const k in root) {
      if (!Object.prototype.hasOwnProperty.call(root, k)) continue;
      const v = root[k];
      if (v && typeof v === 'object') scan(v, depth + 1);
    }
  }

  function scanText(text) {
    if (!text || typeof text !== 'string') return;
    if (text.length < 32) return;
    if (
      text.indexOf('image_versions2') === -1 &&
      text.indexOf('video_versions') === -1 &&
      text.indexOf('carousel_media') === -1 &&
      text.indexOf('shortcode_media') === -1
    ) {
      return;
    }
    visited = 0;
    try {
      scan(JSON.parse(text), 0);
    } catch (_) {
      /* 内嵌 JSON 有时带 XSSI 前缀或尾部杂质，做一次宽松兜底 */
      const s = text.indexOf('{');
      const e = text.lastIndexOf('}');
      if (s !== -1 && e > s) {
        try { scan(JSON.parse(text.slice(s, e + 1)), 0); } catch (__) {}
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * 1) 扫描页面内嵌 JSON
   * ------------------------------------------------------------------ */
  function scanEmbeddedJSON() {
    const nodes = document.querySelectorAll(
      'script[type="application/json"], script[data-sjs], script[data-content-len]'
    );
    for (const el of nodes) {
      if (el.dataset && el.dataset.igdlDone === '1') continue;
      if (el.dataset) el.dataset.igdlDone = '1';
      scanText(el.textContent);
    }
  }

  /* ------------------------------------------------------------------ *
   * 2) 挂钩 fetch
   * ------------------------------------------------------------------ */
  const API_HINT = /\/(graphql\/query|api\/v1\/|api\/graphql|graphql\/query\/?)/i;

  function shouldInspect(url) {
    if (!url || typeof url !== 'string') return false;
    if (!API_HINT.test(url)) return false;
    // 排除明显无关的埋点
    if (/\/logging_client_events|\/ajax\/bz|\/async\/|qpl|quick_promotion/i.test(url)) return false;
    return true;
  }

  try {
    const nativeFetch = window.fetch;
    if (typeof nativeFetch === 'function') {
      window.fetch = function (...args) {
        const p = nativeFetch.apply(this, args);
        try {
          let url = '';
          const a0 = args[0];
          if (typeof a0 === 'string') url = a0;
          else if (a0 && typeof a0.url === 'string') url = a0.url;

          if (shouldInspect(url)) {
            p.then((res) => {
              try {
                if (!res || !res.ok) return;
                res.clone().text().then(scanText).catch(() => {});
              } catch (_) {}
            }).catch(() => {});
          }
        } catch (_) {}
        return p;
      };
    }
  } catch (_) {}

  /* ------------------------------------------------------------------ *
   * 3) 挂钩 XMLHttpRequest
   * ------------------------------------------------------------------ */
  try {
    const XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const nativeOpen = XHR.prototype.open;
      const nativeSend = XHR.prototype.send;

      XHR.prototype.open = function (method, url, ...rest) {
        try { this.__igdl_url = typeof url === 'string' ? url : ''; } catch (_) {}
        return nativeOpen.call(this, method, url, ...rest);
      };

      XHR.prototype.send = function (...args) {
        try {
          if (shouldInspect(this.__igdl_url)) {
            this.addEventListener('load', () => {
              try {
                if (this.status !== 200) return;
                const rt = this.responseType;
                if (rt === '' || rt === 'text') scanText(this.responseText);
                else if (rt === 'json' && this.response) { visited = 0; scan(this.response, 0); }
              } catch (_) {}
            });
          }
        } catch (_) {}
        return nativeSend.apply(this, args);
      };
    }
  } catch (_) {}

  /* ------------------------------------------------------------------ *
   * 4) 页面变化后重扫（SPA 导航 / 懒加载）
   * ------------------------------------------------------------------ */
  let t = null;
  function schedule() {
    if (t) return;
    t = setTimeout(() => {
      t = null;
      try { scanEmbeddedJSON(); } catch (_) {}
      post({ type: 'scan-done' });
    }, 400);
  }

  function boot() {
    try { scanEmbeddedJSON(); } catch (_) {}
    try {
      const mo = new MutationObserver((muts) => {
        for (const m of muts) {
          for (const n of m.addedNodes) {
            if (n && n.nodeType === 1 && n.tagName === 'SCRIPT' && /json/i.test(n.type || '')) {
              schedule();
              return;
            }
          }
        }
        schedule();
      });
      mo.observe(document.documentElement || document, { childList: true, subtree: true });
    } catch (_) {}
    // 兜底轮询：Instagram 首屏数据有时在 DOMContentLoaded 之后才写入
    let n = 0;
    const iv = setInterval(() => {
      n++;
      try { scanEmbeddedJSON(); } catch (_) {}
      if (n > 20) clearInterval(iv);
    }, 500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  /* ------------------------------------------------------------------ *
   * 5) 响应内容脚本的查询请求
   * ------------------------------------------------------------------ */
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || !d.__igdl_req) return;
    const keys = Array.isArray(d.keys) ? d.keys : [d.key];
    let rec = null;
    for (const k of keys) {
      if (!k) continue;
      const hit = BY_KEY.get(k) || BY_KEY.get('code:' + k) || BY_KEY.get('id:' + k);
      if (hit && (!rec || hit.items.length > rec.items.length)) rec = hit;
    }
    post({ type: 'lookup', reqId: d.reqId, rec });
  });

  // 暴露一个只读计数，便于排查
  window.__IGDL_COUNT = () => BY_KEY.size;
})();
