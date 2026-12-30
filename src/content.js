/**
 * content.js —— 运行在隔离世界 (ISOLATED world)
 *
 * 职责：
 *   1. 与主世界的 inject.js 通过 postMessage 交换「贴文原始媒体数据」
 *   2. 在每个贴文的操作栏注入「全部下载」按钮
 *   3. 贴文详情页右下角提供浮动面板（可逐项下载）
 *   4. 收集待下载项，交给后台执行，并显示进度
 */
(() => {
  'use strict';

  if (window.__IGDL_CONTENT__) return;
  window.__IGDL_CONTENT__ = true;

  /* ================================================================== *
   * 0. 常量
   * ================================================================== */

  // Instagram 的 aria-label 会跟随界面语言变化，这里做多语言匹配。
  // 匹配对象是 <svg aria-label="..."> 上的无障碍标签。
  //
  // 注意：**不要给这些正则加 ^ 锚定**。同一个按钮在「已赞 / 未赞」两种状态下
  // 标签完全不同（Like ↔ Unlike、赞 ↔ 取消赞），而「取消赞」并不以「赞」开头。
  // 一旦漏判，操作栏会被认为"没有点赞按钮"，定位就会一路往上退到包含评论的容器，
  // 最终点到评论区的爱心上 —— 这是最严重的误操作。
  const RE_LIKE_ON = /(like|赞|讚|いいね|좋아요|me gusta|j'aime|gefällt mir|curtir|нравится|إعجاب|thích|beğen|suka|mi piace|vind ik leuk|lubię|gilla)/i;
  const RE_LIKE_OFF =
    /(取消|收回|取り消|취소|unlike|ya no|n'aime plus|nicht mehr|descurtir|убрать|إلغاء|batal|vazgeç|ยกเลิก|เลิก|bỏ thích|bo thich|non mi piace|niet meer|nie lubię|sluta gilla|न करें)/i;
  const RE_COMMENT = /(comment|评论|評論|留言|コメント|댓글|comentar|commenter|kommentar|comentário|коммент|تعليق|yorum|komentar)/i;
  const RE_SHARE = /(share|分享|シェア|공유|compartir|partager|teilen|compartilhar|поделиться|مشاركة|paylaş|bagikan)/i;
  const RE_SAVE = /(save|remove|收藏|保存|儲存|保存する|저장|guardar|enregistrer|speichern|salvar|сохранить|حفظ|kaydet|simpan)/i;

  /**
   * 把 aria-label 归类成操作栏按钮类型。
   *
   * 判定顺序很关键：先判「分享 / 收藏」，再判「点赞」。
   * 因为「取消收藏」里含「取消」，如果先判点赞，收藏按钮会被误认成点赞按钮。
   */
  function classifyLabel(label) {
    const l = String(label || '').trim();
    if (!l) return null;
    if (RE_SHARE.test(l)) return 'share';
    if (RE_SAVE.test(l)) return 'save';
    if (RE_LIKE_OFF.test(l)) return 'like';   // 已点赞：取消赞 / Unlike / 좋아요 취소 …
    if (RE_LIKE_ON.test(l)) return 'like';
    if (RE_COMMENT.test(l)) return 'comment';
    return null;
  }

  const DEFAULTS = {
    enabled: true,
    png: true,              // 图片转 PNG（无损转码）
    tryOriginal: true,      // 尝试剥离 stp 参数获取原图
    autoLike: true,         // 点「全部下载」时顺便点赞
    folder: 'Instagram/{username}',
    template: '{shortcode}_{index}',
    showPanel: true,
    concurrency: 3,
  };

  let settings = Object.assign({}, DEFAULTS);

  /* ================================================================== *
   * 1. 与主世界的数据桥
   * ================================================================== */

  const RECS = new Map();              // "code:xxx" / "id:xxx" -> record
  const pending = new Map();
  let seq = 0;

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || !d.__igdl) return;

    if (d.type === 'media' && d.rec) {
      indexRec(d.rec);
      scheduleScan();
    } else if (d.type === 'lookup') {
      const fn = pending.get(d.reqId);
      if (fn) { pending.delete(d.reqId); fn(d.rec || null); }
    } else if (d.type === 'scan-done') {
      scheduleScan();
    }
  });

  function indexRec(rec) {
    if (!rec) return;
    if (rec.id) RECS.set('id:' + rec.id, rec);
    if (rec.code) RECS.set('code:' + rec.code, rec);
  }

  function lookupMain(keys, timeout = 2500) {
    return new Promise((resolve) => {
      const reqId = 'q' + (++seq) + '_' + Date.now();
      const timer = setTimeout(() => { pending.delete(reqId); resolve(null); }, timeout);
      pending.set(reqId, (rec) => { clearTimeout(timer); resolve(rec); });
      try {
        window.postMessage({ __igdl_req: true, reqId, keys }, location.origin);
      } catch (_) {
        clearTimeout(timer); pending.delete(reqId); resolve(null);
      }
    });
  }

  /* ================================================================== *
   * 2. 设置
   * ================================================================== */

  async function loadSettings() {
    try {
      const got = await chrome.storage.sync.get(DEFAULTS);
      settings = Object.assign({}, DEFAULTS, got || {});
    } catch (_) {
      settings = Object.assign({}, DEFAULTS);
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    let touched = false;
    for (const k of Object.keys(changes)) {
      if (k in DEFAULTS) { settings[k] = changes[k].newValue; touched = true; }
    }
    if (!touched) return;
    if (!settings.enabled) removeAllUI();
    else { scheduleScan(); }
  });

  /* ================================================================== *
   * 3. DOM 探测
   * ================================================================== */

  const labelOf = (el) => String((el && el.getAttribute && el.getAttribute('aria-label')) || '').trim();

  function actionKinds(el) {
    const kinds = new Set();
    let svgs;
    try { svgs = el.querySelectorAll('svg[aria-label]'); } catch (_) { return kinds; }
    for (const s of svgs) {
      const k = classifyLabel(labelOf(s));
      if (k) kinds.add(k);
    }
    return kinds;
  }

  /** 容器里有几个点赞按钮（真正的操作栏只有一个；多了说明定位跑进了评论列表） */
  function countLikeButtons(el) {
    let n = 0;
    try {
      for (const s of el.querySelectorAll('svg[aria-label]')) {
        if (classifyLabel(labelOf(s)) === 'like') n++;
      }
    } catch (_) {}
    return n;
  }

  /**
   * 从锚点按钮往上，找到贴文的操作栏容器。
   *
   * 特征用「分享 + (评论 或 收藏)」，**不要求含点赞**：
   * 自己的贴文没有点赞按钮，若要求含点赞就找不到操作栏了。
   * 而分享/收藏按钮不会出现在评论区里，所以从它们出发往上走，
   * 第一个满足条件的容器必然就是操作栏（或它的左组），不会跑进评论列表。
   */
  function actionBarFrom(anchorSvg) {
    let node = anchorSvg;
    let depth = 0;
    while (node && depth < 8) {
      const k = actionKinds(node);
      if (k.has('share') && (k.has('comment') || k.has('save'))) return node;
      node = node.parentElement;
      depth++;
    }
    return null;
  }

  /**
   * 定位贴文「操作栏」（点赞 / 评论 / 分享 / 收藏 那一排）。
   *
   * 为什么锚点要用「分享」或「收藏」按钮，而不是「点赞」：
   * 贴文详情页的评论区里，每条评论都有一个 aria-label="Like" 的小心心，
   * 而且操作栏在 DOM 顺序上排在评论**后面**。所以从「点赞按钮」往上找，
   * 会先撞上评论列表，最后定位到整个右栏（包含所有评论），插入点就错了。
   * 「分享」和「收藏」只在操作栏里出现，是唯一可靠的锚点。
   */
  function findActionBarsIn(root) {
    const bars = new Set();
    let svgs;
    try { svgs = root.querySelectorAll('svg[aria-label]'); } catch (_) { return bars; }

    for (const s of svgs) {
      const l = labelOf(s);
      if (!RE_SHARE.test(l) && !RE_SAVE.test(l)) continue;
      const bar = actionBarFrom(s);
      if (bar) bars.add(bar);
    }
    return bars;
  }

  function findActionBar(root) {
    for (const bar of findActionBarsIn(root)) {
      // 硬性校验：操作栏最多只有 1 个点赞按钮。
      // 出现多个说明这一层已经把评论列表包进来了 —— 宁可放弃，
      // 也不能返回一个会让后续误点评论爱心的容器。
      if (countLikeButtons(bar) <= 1) return bar;
    }
    return null;
  }

  /** 操作栏里的点赞按钮（不是评论里的小心心） */
  function findLikeButton(root) {
    const bar = findActionBar(root);
    if (!bar) return null;

    let svgs;
    try { svgs = bar.querySelectorAll('svg[aria-label]'); } catch (_) { return null; }

    for (const s of svgs) {
      if (classifyLabel(labelOf(s)) !== 'like') continue;
      const btn =
        s.closest('button') || s.closest('[role="button"]') || s.closest('div[tabindex]') || s.parentElement;
      if (btn) return { btn, svg: s, label: labelOf(s) };
    }
    return null;
  }

  function containsMedia(el) {
    try {
      if (el.querySelector('video')) return true;
      return !!el.querySelector('img[srcset], img[src*="cdninstagram"], img[src*="fbcdn"]');
    } catch (_) { return false; }
  }

  /** 从操作栏往上找到整个贴文容器 */
  function findPostRoot(bar) {
    let node = bar;
    let depth = 0;
    let fallback = null;
    while (node && node !== document.body && depth < 16) {
      if (node.tagName === 'ARTICLE') return node;
      if (!fallback && containsMedia(node)) fallback = node;
      node = node.parentElement;
      depth++;
    }
    return fallback;
  }

  /** 找出页面上所有贴文容器 */
  function findPostRoots() {
    const roots = new Set();

    // A. 直接找 article
    try {
      document.querySelectorAll('article').forEach((a) => roots.add(a));
    } catch (_) {}

    // B. 从「分享 / 收藏」按钮反推（应对 Instagram 用 div 而非 article 的情况）
    try {
      for (const bar of findActionBarsIn(document)) {
        const root = findPostRoot(bar);
        if (root) roots.add(root);
      }
    } catch (_) {}

    // 过滤掉嵌套的重复项（保留最外层）
    const arr = [...roots];
    return arr.filter((el) => !arr.some((other) => other !== el && other.contains(el)));
  }

  function findShareButton(bar) {
    const svgs = bar.querySelectorAll('svg[aria-label]');
    for (const s of svgs) {
      if (RE_SHARE.test(labelOf(s))) {
        return s.closest('button') || s.closest('[role="button"]') || s.closest('div[tabindex]') || s;
      }
    }
    return null;
  }

  function postCodeFrom(root) {
    try {
      const a = root.querySelector('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]');
      if (a) {
        const m = String(a.getAttribute('href') || '').match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/);
        if (m) return m[1];
      }
    } catch (_) {}
    const m2 = location.pathname.match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/);
    return m2 ? m2[1] : null;
  }

  /* ================================================================== *
   * 4. 注入操作栏按钮
   * ================================================================== */

  const ICON_DL =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M12 3.5v11.2" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>' +
    '<path d="m7.2 10.4 4.8 4.8 4.8-4.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M4.8 20.2h14.4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>' +
    '</svg>';

  function makeBarButton(root) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'igdl-bar-btn';
    btn.setAttribute('data-igdl', 'bar');
    btn.title = '下载该贴文的全部媒体（最高画质 · 图片转 PNG）';
    btn.innerHTML = ICON_DL + '<span class="igdl-bar-label">全部下载</span>';
    btn.addEventListener(
      'click',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleDownloadPost(root, btn);
      },
      true
    );
    // 阻止 mousedown 冒泡，避免触发 Instagram 自己的交互
    btn.addEventListener('mousedown', (e) => e.stopPropagation(), true);
    btn.addEventListener('mouseup', (e) => e.stopPropagation(), true);
    return btn;
  }

  function injectBarButton(root) {
    if (!settings.enabled) return;
    if (root.querySelector('.igdl-bar-btn')) return;

    const bar = findActionBar(root);
    if (!bar) return;

    const btn = makeBarButton(root);
    const share = findShareButton(bar);
    try {
      if (share && share.parentElement && share.parentElement !== bar) {
        share.parentElement.insertAdjacentElement('afterend', btn);
      } else if (share && share.parentElement === bar) {
        share.insertAdjacentElement('afterend', btn);
      } else {
        bar.appendChild(btn);
      }
    } catch (_) {
      try { bar.appendChild(btn); } catch (__) {}
    }
  }

  function setBtnBusy(btn, busy) {
    if (!btn) return;
    btn.classList.toggle('igdl-busy', !!busy);
    btn.disabled = !!busy;
  }

  /* ================================================================== *
   * 4.5 自动点赞
   * ================================================================== */

  /** 已点赞时，Instagram 会把心形填充成红色；作为标签判定之外的兜底信号 */
  function looksLikedByFill(svg) {
    let nodes;
    try { nodes = svg.querySelectorAll('[fill]'); } catch (_) { return false; }
    for (const n of nodes) {
      const m = String(n.getAttribute('fill') || '').trim().match(/^#([0-9a-f]{6})$/i);
      if (!m) continue;
      const v = parseInt(m[1], 16);
      const r = (v >> 16) & 255;
      const g = (v >> 8) & 255;
      const b = v & 255;
      if (r > 180 && g < 120 && b < 130) return true; // 明显的红/玫红
    }
    return false;
  }

  /**
   * 判断当前是否已点赞。
   * 顺序：aria-pressed（最权威）> aria-label 否定词 > 心形填充色。
   * 判错的代价是**把已点赞的贴文取消赞**，所以这里宁可信其已赞。
   */
  function isLiked(btn, svg, label) {
    const pressed = (btn && btn.getAttribute('aria-pressed')) || (svg && svg.getAttribute('aria-pressed'));
    if (pressed === 'true') return true;
    if (pressed === 'false') return false;
    if (RE_LIKE_OFF.test(label || '')) return true;
    return looksLikedByFill(svg);
  }

  function waitFor(fn, timeout) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        let hit = false;
        try { hit = !!fn(); } catch (_) {}
        if (hit) return resolve(true);
        if (Date.now() - t0 >= timeout) return resolve(false);
        setTimeout(tick, 120);
      };
      tick();
    });
  }

  /**
   * 给贴文点赞。返回：
   *   liked       本次成功点赞
   *   already     之前已经赞过，无需操作
   *   no-button   没找到点赞按钮（自己的贴文 / 结构变化）
   *   failed      点击动作本身失败
   *   unconfirmed 点了但状态没变化，无法确认
   */
  async function autoLike(root) {
    const hit = findLikeButton(root);
    if (!hit) return { status: 'no-button' };

    const { btn, svg, label } = hit;
    if (isLiked(btn, svg, label)) return { status: 'already' };

    try {
      // React 的事件挂在根容器上，原生 click 会正常冒泡被处理
      btn.click();
    } catch (_) {
      return { status: 'failed' };
    }

    // 等 aria-label 从「赞」切到「取消赞」，确认真的生效
    const changed = await waitFor(() => {
      const now = findLikeButton(root);
      if (!now) return false;
      const l = now.label || labelOf(now.svg);
      return l && l !== label;
    }, 1800);

    if (!changed) return { status: 'unconfirmed' };

    const now = findLikeButton(root);
    const nowLabel = now ? now.label || labelOf(now.svg) : '';
    return { status: RE_LIKE_OFF.test(nowLabel) ? 'liked' : 'unconfirmed' };
  }

  /** 点赞并把结果告诉用户（成功/失败才提示，已赞和找不到按钮都静默） */
  async function autoLikeAndReport(root) {
    const r = await autoLike(root);
    if (r.status === 'liked') {
      toast('已点赞', 'ok', '正在准备下载…');
    } else if (r.status === 'failed' || r.status === 'unconfirmed') {
      toast('未能自动点赞', 'warn', 'Instagram 界面可能已改版，可手动点一下。下载不受影响。');
    }
    return r.status;
  }

  /* ================================================================== *
   * 5. 收集待下载项
   * ================================================================== */

  function maxWidthInSrcset(srcset) {
    let max = 0;
    if (!srcset) return 0;
    for (const part of String(srcset).split(',')) {
      const m = part.trim().match(/\s(\d+)w\s*$/);
      if (m) max = Math.max(max, parseInt(m[1], 10) || 0);
    }
    return max;
  }

  function bestFromSrcset(img) {
    const srcset = img.getAttribute('srcset') || '';
    let best = null;
    for (const part of srcset.split(',')) {
      const m = part.trim().match(/^(\S+)\s+(\d+)w$/);
      if (!m) continue;
      const w = parseInt(m[2], 10);
      if (!best || w > best.width) best = { url: m[1], width: w, height: 0 };
    }
    if (!best) {
      const s = img.currentSrc || img.src || '';
      if (!s || s.startsWith('data:') || s.startsWith('blob:')) return null;
      best = { url: s, width: img.naturalWidth || 0, height: img.naturalHeight || 0 };
    }
    return best;
  }

  function isPostImage(img) {
    const src = img.currentSrc || img.src || '';
    if (!src || src.startsWith('data:') || src.startsWith('blob:')) return false;
    try {
      if (img.closest('header, nav, [role="banner"], [role="navigation"]')) return false;
    } catch (_) {}

    const maxW = maxWidthInSrcset(img.getAttribute('srcset') || '');
    const rect = img.getBoundingClientRect();
    const rendered = Math.max(rect.width, rect.height);

    // 头像 / 小图标 / emoji 一律排除
    if (maxW && maxW < 320) return false;
    if (rendered && rendered < 140) return false;
    if (!maxW && !rendered) {
      // 既没有 srcset 又量不到尺寸（离屏轮播），用 naturalWidth 兜底
      if ((img.naturalWidth || 0) < 320) return false;
    }
    return true;
  }

  /** 尝试剥离 stp 变换参数，拿到未经压缩的原始图 */
  function originalImageUrl(url) {
    if (!url) return null;
    try {
      const u = new URL(url);
      if (!u.searchParams.has('stp')) return null;
      u.searchParams.delete('stp');
      return u.toString();
    } catch (_) { return null; }
  }

  function collectFromDom(root) {
    const out = [];
    const code = postCodeFrom(root);

    // 视频
    try {
      for (const v of root.querySelectorAll('video')) {
        const src = v.currentSrc || v.src || (v.querySelector('source') && v.querySelector('source').src) || '';
        if (!src || src.startsWith('blob:') || src.startsWith('data:')) continue;
        if (out.some((o) => o.url === src)) continue;
        out.push({
          type: 'video',
          url: src,
          altUrl: null,
          width: v.videoWidth || 0,
          height: v.videoHeight || 0,
        });
      }
    } catch (_) {}

    // 有视频时不再收图片（视频的封面图会被误判）
    if (!out.length) {
      try {
        for (const img of root.querySelectorAll('img')) {
          if (!isPostImage(img)) continue;
          const best = bestFromSrcset(img);
          if (!best || out.some((o) => o.url === best.url)) continue;
          out.push({
            type: 'image',
            url: best.url,
            altUrl: originalImageUrl(best.url),
            width: best.width,
            height: best.height,
          });
        }
      } catch (_) {}
    }

    out.forEach((it, i) => { it.index = i; it.total = out.length; it.shortcode = code; });
    return out;
  }

  function recItemToTask(it, rec, i, code) {
    const isVideo = !!it.video;
    const src = isVideo ? it.video : it.image;
    if (!src) return null;
    return {
      type: isVideo ? 'video' : 'image',
      url: src.url,
      altUrl: isVideo ? null : originalImageUrl(src.url),
      width: src.width || 0,
      height: src.height || 0,
      candidates: isVideo ? it.videoAll : it.imageAll,
      dashMaxHeight: it.dashMaxHeight || 0,
      shortcode: code || rec.code || '',
      username: rec.username || '',
      takenAt: rec.takenAt || 0,
      index: i,
      total: rec.items.length,
    };
  }

  async function collectItems(root) {
    const code = postCodeFrom(root);
    let rec = null;

    if (code) {
      rec = RECS.get('code:' + code) || null;
      if (!rec) rec = await lookupMain(['code:' + code, code]);
    }

    if (rec && rec.items && rec.items.length) {
      const items = rec.items.map((it, i) => recItemToTask(it, rec, i, code)).filter(Boolean);
      if (items.length) {
        return { source: 'api', code: code || rec.code, rec, items };
      }
    }

    const domItems = collectFromDom(root);
    return { source: 'dom', code, rec: null, items: domItems };
  }

  /* ================================================================== *
   * 6. 发起下载
   * ================================================================== */

  async function handleDownloadPost(root, btn) {
    if (btn && btn.disabled) return;
    setBtnBusy(btn, true);
    try {
      // 先点赞（快，且不受后续流程影响）
      if (settings.autoLike) await autoLikeAndReport(root);

      // 点赞可能触发 React 重渲染，若原节点已被替换就重新定位
      const code = postCodeFrom(root);
      const target = root.isConnected ? root : findCurrentPostRoot(code) || root;

      const collected = await collectItems(target);
      if (!collected.items.length) {
        toast('没有找到可下载的媒体', 'warn', '该贴文可能只有文字，或媒体尚未加载完成。滚动一下再试。');
        return;
      }
      await startDownload(collected, collected.code);
    } catch (err) {
      toast('下载失败', 'error', String((err && err.message) || err));
    } finally {
      setBtnBusy(btn, false);
    }
  }

  async function startDownload(collected, code) {
    const first = collected.items[0] || {};
    const payload = {
      type: 'IGDL_DOWNLOAD',
      jobId: 'job_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
      items: collected.items,
      meta: {
        shortcode: code || first.shortcode || 'post',
        username: (collected.rec && collected.rec.username) || first.username || '',
        takenAt: (collected.rec && collected.rec.takenAt) || first.takenAt || 0,
      },
      options: {
        png: !!settings.png,
        tryOriginal: !!settings.tryOriginal,
        folder: settings.folder,
        template: settings.template,
        concurrency: Math.max(1, Math.min(6, Number(settings.concurrency) || 3)),
      },
    };

    const res = await chrome.runtime.sendMessage(payload);
    if (!res || !res.ok) {
      toast('下载失败', 'error', (res && res.error) || '后台无响应，请重新加载页面后重试。');
    }
  }

  /* ================================================================== *
   * 7. 进度提示 Toast
   * ================================================================== */

  let toastEl = null;
  let toastTimer = null;

  function ensureToast() {
    if (toastEl && toastEl.isConnected) return toastEl;
    toastEl = document.createElement('div');
    toastEl.className = 'igdl-toast';
    toastEl.innerHTML =
      '<div class="igdl-toast-icon"></div>' +
      '<div class="igdl-toast-body">' +
      '  <div class="igdl-toast-title"></div>' +
      '  <div class="igdl-toast-sub"></div>' +
      '  <div class="igdl-toast-bar"><i></i></div>' +
      '</div>';
    (document.body || document.documentElement).appendChild(toastEl);
    return toastEl;
  }

  function toast(title, kind, sub, progress) {
    if (!document.body) return;
    const el = ensureToast();
    el.className = 'igdl-toast igdl-' + (kind || 'info');
    el.querySelector('.igdl-toast-title').textContent = title || '';
    el.querySelector('.igdl-toast-sub').textContent = sub || '';
    const bar = el.querySelector('.igdl-toast-bar');
    if (typeof progress === 'number') {
      bar.style.display = 'block';
      bar.querySelector('i').style.width = Math.round(progress * 100) + '%';
    } else {
      bar.style.display = 'none';
    }
    el.classList.add('igdl-show');
    if (toastTimer) clearTimeout(toastTimer);
    if (kind !== 'progress') {
      toastTimer = setTimeout(() => el.classList.remove('igdl-show'), kind === 'error' ? 6000 : 3600);
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;

    // 进度回报
    if (msg.type === 'IGDL_PROGRESS') {
      const p = msg.payload || {};
      if (p.phase === 'start') {
        toast('开始下载', 'progress', '共 ' + p.total + ' 个文件', 0);
      } else if (p.phase === 'progress') {
        toast('处理中…', 'progress', p.label || (p.done + ' / ' + p.total), p.total ? p.done / p.total : 0);
      } else if (p.phase === 'done') {
        toast('下载完成', 'ok', p.message || ('已保存 ' + p.total + ' 个文件'));
      } else if (p.phase === 'error') {
        toast('下载出错', 'error', p.message || '');
      }
      return;
    }

    // 弹窗：下载当前页面（详情页优先，否则下载视口内首个贴文）
    if (msg.type === 'IGDL_TRIGGER') {
      const root = findCurrentPostRoot(currentPostCode());
      if (!root) {
        toast('未找到贴文', 'warn', '请先打开一个 Instagram 贴文页面。');
        return;
      }
      handleDownloadPost(root, null);
      return;
    }

    // 弹窗：重新扫描
    if (msg.type === 'IGDL_RESCAN') {
      scanPage();
    }
  });

  /* ================================================================== *
   * 8. 贴文详情页浮动面板
   * ================================================================== */

  let fabEl = null;
  let panelEl = null;
  let panelCode = null;
  let panelOpen = false;

  function currentPostCode() {
    const m = location.pathname.match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/);
    return m ? m[1] : null;
  }

  /** 找到「当前正在看的那个贴文」容器，作为 DOM 兜底的数据来源 */
  function findCurrentPostRoot(code) {
    const roots = findPostRoots();
    if (!roots.length) return null;

    if (code) {
      const byCode = roots.find((el) => postCodeFrom(el) === code);
      if (byCode) return byCode;
    }

    const rectOf = (el) => el.getBoundingClientRect();
    const visible = roots.filter((el) => {
      const r = rectOf(el);
      return r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
    });
    if (visible.length) {
      visible.sort((a, b) => Math.abs(rectOf(a).top) - Math.abs(rectOf(b).top));
      return visible[0];
    }
    return roots[0];
  }

  function removePanel() {
    if (fabEl) { fabEl.remove(); fabEl = null; }
    if (panelEl) { panelEl.remove(); panelEl = null; }
    panelCode = null;
    panelOpen = false;
  }

  function ensureFab(code) {
    if (fabEl && fabEl.isConnected && panelCode === code) return;
    removePanel();
    panelCode = code;

    fabEl = document.createElement('div');
    fabEl.className = 'igdl-fab';
    fabEl.innerHTML = '<button type="button" class="igdl-fab-btn" title="IG 高清下载器">' + ICON_DL + '</button>';
    fabEl.querySelector('button').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePanel();
    });

    panelEl = document.createElement('div');
    panelEl.className = 'igdl-panel';
    panelEl.innerHTML =
      '<div class="igdl-panel-head">' +
      '  <span class="igdl-panel-title">IG 高清下载器</span>' +
      '  <button type="button" class="igdl-panel-close" title="收起">×</button>' +
      '</div>' +
      '<div class="igdl-panel-body"><div class="igdl-panel-loading">正在解析媒体…</div></div>' +
      '<div class="igdl-panel-foot">' +
      '  <button type="button" class="igdl-panel-all">全部下载</button>' +
      '</div>';

    panelEl.querySelector('.igdl-panel-close').addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation(); togglePanel(false);
    });
    panelEl.querySelector('.igdl-panel-all').addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const root = findCurrentPostRoot(panelCode);
      if (!root) { toast('未找到贴文', 'warn', '请先打开一个 Instagram 贴文页面。'); return; }
      handleDownloadPost(root, e.currentTarget);
    });

    (document.body || document.documentElement).appendChild(panelEl);
    (document.body || document.documentElement).appendChild(fabEl);
    fillPanel(code);
  }

  function togglePanel(force) {
    panelOpen = typeof force === 'boolean' ? force : !panelOpen;
    if (panelEl) panelEl.classList.toggle('igdl-open', panelOpen);
    if (fabEl) fabEl.classList.toggle('igdl-active', panelOpen);
  }

  async function fillPanel(code) {
    if (!panelEl || panelCode !== code) return;
    const body = panelEl.querySelector('.igdl-panel-body');
    const collected = await collectItems(findCurrentPostRoot(code) || document.body);
    if (!panelEl || panelCode !== code) return;

    if (!collected.items.length) {
      body.innerHTML = '<div class="igdl-panel-empty">没有检测到媒体</div>';
      return;
    }

    const rows = collected.items
      .map((it, i) => {
        const isV = it.type === 'video';
        const res = it.width && it.height ? it.width + '×' + it.height : '原始尺寸';
        return (
          '<div class="igdl-row" data-idx="' + i + '">' +
          '  <span class="igdl-row-type">' + (isV ? '视频' : '图片') + '</span>' +
          '  <span class="igdl-row-meta">' +
          '    <b>' + (isV ? 'MP4' : 'PNG') + '</b>' +
          '    <em>' + res + '</em>' +
          '  </span>' +
          '  <button type="button" class="igdl-row-btn" data-idx="' + i + '">下载</button>' +
          '</div>'
        );
      })
      .join('');

    body.innerHTML = rows;

    body.querySelectorAll('.igdl-row-btn').forEach((b) => {
      b.addEventListener('click', async (e) => {
        e.preventDefault(); e.stopPropagation();
        const idx = Number(b.getAttribute('data-idx'));
        const one = {
          source: collected.source,
          code: collected.code,
          rec: collected.rec,
          items: [collected.items[idx]],
        };
        b.disabled = true;
        try { await startDownload(one, collected.code); }
        finally { b.disabled = false; }
      });
    });
  }

  function updatePanel() {
    if (!settings.enabled || !settings.showPanel) { removePanel(); return; }
    const code = currentPostCode();
    if (!code) { removePanel(); return; }
    ensureFab(code);
  }

  /* ================================================================== *
   * 9. 清理
   * ================================================================== */

  function removeAllUI() {
    document.querySelectorAll('[data-igdl], .igdl-bar-btn, .igdl-panel, .igdl-fab, .igdl-toast').forEach((el) => {
      try { el.remove(); } catch (_) {}
    });
    fabEl = panelEl = toastEl = null;
    panelCode = null;
  }

  /* ================================================================== *
   * 10. 扫描调度
   * ================================================================== */

  let scanTimer = null;

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      try { scanPage(); } catch (_) {}
    }, 220);
  }

  function scanPage() {
    if (!settings.enabled) return;
    if (!document.body) return;
    for (const root of findPostRoots()) {
      try { injectBarButton(root); } catch (_) {}
    }
    try { updatePanel(); } catch (_) {}
  }

  let lastHref = location.href;

  function boot() {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
      return;
    }
    try {
      const mo = new MutationObserver(() => scheduleScan());
      mo.observe(document.body, { childList: true, subtree: true });
    } catch (_) {}
    scheduleScan();

    // SPA 路由变化 + React 重渲染兜底
    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        scheduleScan();
      }
    }, 600);
    setInterval(() => scheduleScan(), 2500);
  }

  loadSettings().then(() => {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
      boot();
    }
  });

  /* ------------------------------------------------------------------ *
   * 离线测试钩子
   * 内容脚本运行在隔离世界（ISOLATED world），页面脚本读不到这个对象，
   * 只有同世界的测试代码能拿到，无安全影响。
   * ------------------------------------------------------------------ */
  if (globalThis.__IGDL_TEST__) {
    globalThis.__IGDL_TEST_API__ = {
      findPostRoots,
      findActionBar,
      findLikeButton,
      actionKinds,
      isLiked,
      looksLikedByFill,
      autoLike,
      scanPage,
      setSettings: (s) => Object.assign(settings, s),
      getSettings: () => settings,
    };
  }
})();
