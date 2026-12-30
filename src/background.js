/**
 * background.js —— Service Worker（MV3）
 *
 * 职责：
 *   1. 接收内容脚本 / 弹窗的下载任务
 *   2. 决定「直链下载」还是「先转 PNG」
 *   3. 调用离屏文档完成需要 DOM 的工作，再把结果交给 chrome.downloads
 *   4. 汇总进度并回报给页面
 *
 * 注意：chrome 的 runtime 消息是 JSON 序列化，ArrayBuffer 传不过去。
 *      因此所有二进制只在离屏文档内流转，这里只传 URL。
 */

const OFFSCREEN_URL = 'src/offscreen.html';
const OFFSCREEN_REASONS = ['BLOBS'];
const OFFSCREEN_JUSTIFICATION = '将图片无损转码为 PNG，并生成用于下载的 Blob URL';

/* ================================================================== *
 * 离屏文档生命周期
 * ================================================================== */

let creatingPromise = null;
let offscreenReady = false;
let idleTimer = null;

async function ensureOffscreen() {
  if (offscreenReady) {
    try {
      if (await chrome.offscreen.hasDocument()) return true;
    } catch (_) {}
    offscreenReady = false;
  }
  if (creatingPromise) {
    await creatingPromise;
    return offscreenReady;
  }

  creatingPromise = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: OFFSCREEN_REASONS,
    justification: OFFSCREEN_JUSTIFICATION,
  });

  try {
    await creatingPromise;
    offscreenReady = true;
  } catch (e) {
    const m = String((e && e.message) || e);
    if (/single offscreen|already/i.test(m)) {
      offscreenReady = true;
    } else {
      offscreenReady = false;
      throw e;
    }
  } finally {
    creatingPromise = null;
  }
  return offscreenReady;
}

function touchOffscreen() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (activeBlobUrls.size > 0) return touchOffscreen();
    try {
      if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
    } catch (_) {}
    offscreenReady = false;
  }, 10 * 60 * 1000);
}

function callOffscreen(msg, timeout = 180000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('转码进程响应超时'));
    }, timeout);

    try {
      chrome.runtime.sendMessage(Object.assign({ target: 'igdl-offscreen' }, msg), (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const err = chrome.runtime.lastError;
        if (err) return reject(new Error(err.message));
        if (!res) return reject(new Error('转码进程无响应'));
        if (!res.ok) return reject(new Error(res.error || '处理失败'));
        resolve(res);
      });
    } catch (e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    }
  });
}

/* ================================================================== *
 * blob URL 记账（用于及时回收 + 阻止离屏文档过早关闭）
 * ================================================================== */

const activeBlobUrls = new Set();

async function releaseBlobUrl(url) {
  if (!url || !activeBlobUrls.has(url)) return;
  activeBlobUrls.delete(url);
  try {
    await callOffscreen({ type: 'REVOKE', url }, 8000);
  } catch (_) {
    try {
      if (await chrome.offscreen.hasDocument()) {
        chrome.runtime.sendMessage({ target: 'igdl-offscreen', type: 'REVOKE', url });
      }
    } catch (__) {}
  }
}

/* ================================================================== *
 * 下载任务登记
 * ================================================================== */

const jobs = new Map();   // jobId -> job
const dlToJob = new Map(); // downloadId -> jobId

function sendToTab(tabId, payload) {
  if (typeof tabId !== 'number') return;
  try {
    chrome.tabs.sendMessage(tabId, { type: 'IGDL_PROGRESS', payload }).catch(() => {});
  } catch (_) {}
}

function newJob(jobId, tabId, total) {
  const job = {
    id: jobId,
    tabId,
    total,
    submitting: true, // 提交阶段：还在往 chrome.downloads 派发
    submitted: 0,
    completed: 0,
    failed: 0,
    finished: false,
  };
  jobs.set(jobId, job);
  return job;
}

function finishJob(job) {
  if (job.finished) return;
  job.finished = true;
  setTimeout(() => jobs.delete(job.id), 30000);
}

/**
 * 收尾判定。
 *
 * 必须同时满足两个条件才能宣布结束：
 *   1. 提交阶段已结束（否则会漏掉后派发的下载）
 *   2. 已派发的下载全部落地（complete / interrupted）
 * 注意「提交失败」的那些文件永远不会有 onChanged 回调，
 * 所以要用 total - submitted 把它们补进失败数，否则任务永远不收敛。
 */
function maybeFinalize(job) {
  if (job.finished || job.submitting) return;

  const settled = job.completed + job.failed;
  if (settled < job.submitted) return; // 还有下载在跑

  const notSubmitted = job.total - job.submitted;
  const lost = job.failed + notSubmitted;

  if (lost > 0) {
    sendToTab(job.tabId, {
      phase: 'error',
      done: job.completed,
      total: job.total,
      message: job.completed + ' 个成功，' + lost + ' 个失败',
    });
  } else {
    sendToTab(job.tabId, {
      phase: 'done',
      done: job.completed,
      total: job.total,
      message: '已保存 ' + job.completed + ' 个文件到「下载」目录',
    });
  }
  finishJob(job);
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || typeof delta.id !== 'number') return;
  const jobId = dlToJob.get(delta.id);
  if (!jobId) return;
  const job = jobs.get(jobId);
  if (!job) return;

  const state = delta.state && delta.state.current;
  if (state === 'complete') {
    job.completed++;
  } else if (state === 'interrupted') {
    job.failed++;
  } else {
    return;
  }

  const settled = job.completed + job.failed;
  if (job.submitting || settled < job.submitted) {
    sendToTab(job.tabId, {
      phase: 'progress',
      done: settled,
      total: job.total,
      label: '已完成 ' + settled + ' / ' + job.total,
    });
  }
  maybeFinalize(job);
});

/* ================================================================== *
 * 下载执行
 * ================================================================== */

/**
 * 清洗单个路径片段。
 * 注意：这里允许返回空串，由调用方决定兜底值 —— 否则 {date} 在时间戳缺失时
 * 会变成字面量 "untitled" 写进文件名。
 */
function sanitizePart(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\.{2,}/g, '_') // 折叠连续点，杜绝 ".." 之类的目录穿越写法
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80);
}

function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
}

/**
 * 渲染保存目录。
 *
 * 关键点：先把「变量值」清洗掉，再按 `/` 切分模板。
 * 反过来的话，来自 Instagram 的 username / shortcode 里只要含一个 `/`
 * （例如短码异常或被构造），就会凭空多出一层目录，属于路径注入。
 */
function buildFolder(tpl, meta) {
  const vars = {
    username: sanitizePart(meta.username) || 'unknown',
    shortcode: sanitizePart(meta.shortcode) || 'post',
    date: sanitizePart(formatDate(meta.takenAt)),
  };

  const filled = String(tpl || 'Instagram/{username}')
    .replace(/\{username\}/g, vars.username)
    .replace(/\{shortcode\}/g, vars.shortcode)
    .replace(/\{date\}/g, vars.date);

  const parts = filled.split('/').map(sanitizePart).filter(Boolean);
  return parts.length ? parts.join('/') : 'Instagram';
}

function buildFilename(item, meta, options, index, total) {
  const folder = buildFolder(options.folder, meta);
  const idx = total > 1 ? String(index + 1).padStart(2, '0') : '1';

  const vars = {
    shortcode: sanitizePart(meta.shortcode) || 'post',
    username: sanitizePart(meta.username) || 'unknown',
    date: sanitizePart(formatDate(meta.takenAt)),
  };

  let name = String(options.template || '{shortcode}_{index}')
    .replace(/\{shortcode\}/g, vars.shortcode)
    .replace(/\{index\}/g, idx)
    .replace(/\{username\}/g, vars.username)
    .replace(/\{date\}/g, vars.date);

  name = sanitizePart(name) || 'post';
  const ext = item.type === 'video' ? 'mp4' : options.png ? 'png' : 'jpg';
  return folder + '/' + name + '.' + ext;
}

function startDownload(url, filename, job) {
  return new Promise((resolve, reject) => {
    try {
      chrome.downloads.download(
        { url, filename, conflictAction: 'uniquify', saveAs: false },
        (id) => {
          const err = chrome.runtime.lastError;
          if (err || id === undefined) {
            reject(new Error(err ? err.message : '下载启动失败'));
            return;
          }
          if (job) {
            dlToJob.set(id, job.id);
            job.submitted++;
          }
          resolve(id);
        }
      );
    } catch (e) {
      reject(e);
    }
  });
}

async function mapPool(list, limit, worker) {
  const out = new Array(list.length);
  let cursor = 0;
  const n = Math.max(1, Math.min(limit, list.length || 1));
  await Promise.all(
    new Array(n).fill(0).map(async () => {
      while (true) {
        const i = cursor++;
        if (i >= list.length) return;
        try {
          out[i] = { ok: true, value: await worker(list[i], i) };
        } catch (e) {
          out[i] = { ok: false, error: String((e && e.message) || e) };
        }
      }
    })
  );
  return out;
}

/* ================================================================== *
 * 主流程
 * ================================================================== */

async function runJob(payload) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  const meta = payload.meta || {};
  const options = Object.assign(
    { png: true, tryOriginal: true, folder: 'Instagram/{username}', template: '{shortcode}_{index}', concurrency: 3 },
    payload.options || {}
  );
  const tabId = payload.tabId;
  const jobId = payload.jobId || 'job_' + Date.now();
  const total = items.length;

  if (!total) return { ok: false, error: '没有可下载的媒体' };

  const job = newJob(jobId, tabId, total);
  sendToTab(tabId, { phase: 'start', total });

  const filenames = items.map((it, i) => buildFilename(it, meta, options, i, total));

  // 图片转 PNG 需要离屏文档；视频永远是直链下载，不做任何二次编码
  let needOffscreen = options.png && items.some((it) => it.type === 'image');
  if (needOffscreen) {
    try {
      await ensureOffscreen();
      touchOffscreen();
    } catch (e) {
      // 离屏文档不可用 -> 退化为直链下载（保留原格式）
      needOffscreen = false;
    }
  }

  const results = await mapPool(items, Math.max(1, Math.min(6, options.concurrency || 3)), async (it, i) => {
    const filename = filenames[i];

    // 图片 + 需要转 PNG：抓字节 -> 解码 -> 重编码为 PNG -> blob URL -> 保存
    if (it.type === 'image' && options.png && needOffscreen) {
      const res = await callOffscreen({
        type: 'PREPARE_IMAGE',
        url: it.url,
        altUrl: options.tryOriginal ? it.altUrl : null,
        tryOriginal: !!options.tryOriginal,
      });
      if (res.url) activeBlobUrls.add(res.url);
      try {
        await startDownload(res.url, filename, job);
      } catch (e) {
        await callOffscreen({ type: 'CLICK_DOWNLOAD', url: res.url, filename }, 15000);
        job.submitted++;
      }
      return { type: 'image', filename, size: res.size, width: res.width, height: res.height };
    }

    // 视频 或 不转 PNG 的图片：浏览器原生下载，字节完全一致，零损失
    await startDownload(it.url, filename, job);
    return { type: it.type, filename, direct: true };
  });

  const failed = results.filter((r) => !r || !r.ok);

  // 提交阶段结束，交接收尾判定
  job.submitting = false;

  if (failed.length === results.length) {
    sendToTab(tabId, {
      phase: 'error',
      done: 0,
      total,
      message: '全部失败：' + (failed[0] && failed[0].error ? failed[0].error : '未知错误'),
    });
    finishJob(job);
    return { ok: false, error: '全部下载失败' };
  }

  if (failed.length) {
    sendToTab(tabId, {
      phase: 'progress',
      done: job.completed,
      total,
      label: '已提交 ' + (results.length - failed.length) + ' / ' + total + '，' + failed.length + ' 个失败',
    });
  }

  // 如果下载在提交阶段就已经全部落地，onChanged 里会被 submitting 挡住，
  // 这里补一次判定，避免任务永远不收敛。
  maybeFinalize(job);

  return { ok: true, mode: 'files', total, failed: failed.length };
}

/* ================================================================== *
 * 消息入口
 * ================================================================== */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'IGDL_DOWNLOAD') return false;

  const tabId = (sender && sender.tab && sender.tab.id) !== undefined ? sender.tab.id : msg.tabId;

  runJob(Object.assign({}, msg, { tabId }))
    .then((r) => sendResponse(r))
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));

  return true; // 异步响应
});

/* ================================================================== *
 * 安装 / 更新
 * ================================================================== */

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.storage.sync.get(null, (cur) => {
      const defaults = {
        enabled: true,
        png: true,
        tryOriginal: true,
        autoLike: true,
        folder: 'Instagram/{username}',
        template: '{shortcode}_{index}',
        showPanel: true,
        concurrency: 3,
      };
      chrome.storage.sync.set(Object.assign(defaults, cur || {}));
    });
  }
});
