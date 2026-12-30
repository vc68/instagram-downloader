/**
 * popup.js —— 设置面板逻辑
 */
const DEFAULTS = {
  enabled: true,
  png: true,
  tryOriginal: true,
  autoLike: true,
  folder: 'Instagram/{username}',
  template: '{shortcode}_{index}',
  showPanel: true,
  concurrency: 3,
};

const FIELDS = ['png', 'tryOriginal', 'autoLike', 'enabled', 'showPanel', 'concurrency', 'folder', 'template'];

const $ = (id) => document.getElementById(id);
const hintEl = $('hint');
const statusEl = $('status');

function setHint(text, kind) {
  hintEl.textContent = text || '';
  hintEl.className = 'hint' + (kind ? ' ' + kind : '');
}

function setStatus(text) {
  statusEl.textContent = text || '';
  if (!text) return;
  setTimeout(() => { if (statusEl.textContent === text) statusEl.textContent = ''; }, 1600);
}

/* ------------------------------------------------------------------ *
 * 读取 / 写入设置
 * ------------------------------------------------------------------ */

async function load() {
  const s = await chrome.storage.sync.get(DEFAULTS);
  for (const k of FIELDS) {
    const el = $(k);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!s[k];
    else el.value = s[k];
  }
}

async function save() {
  const out = {};
  for (const k of FIELDS) {
    const el = $(k);
    if (!el) continue;
    if (el.type === 'checkbox') out[k] = el.checked;
    else if (el.type === 'number') {
      let n = parseInt(el.value, 10);
      if (!Number.isFinite(n)) n = DEFAULTS.concurrency;
      n = Math.max(1, Math.min(6, n));
      el.value = n;
      out[k] = n;
    } else {
      out[k] = el.value.trim() || DEFAULTS[k];
      el.value = out[k];
    }
  }
  await chrome.storage.sync.set(out);
  setStatus('已保存');
}

for (const k of FIELDS) {
  const el = $(k);
  if (!el) continue;
  el.addEventListener('change', save);
  if (el.type === 'text') el.addEventListener('blur', save);
}

$('btn-reset').addEventListener('click', async () => {
  await chrome.storage.sync.set(DEFAULTS);
  await load();
  setStatus('已恢复默认');
});

/* ------------------------------------------------------------------ *
 * 与当前标签页交互
 * ------------------------------------------------------------------ */

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

function isInstagram(url) {
  try { return /^https:\/\/([a-z0-9-]+\.)*instagram\.com\//i.test(url || ''); }
  catch (_) { return false; }
}

async function sendToTab(tabId, msg) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, msg);
    return res;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

$('btn-download').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const tab = await activeTab();
  if (!tab || !isInstagram(tab.url)) {
    setHint('请先打开一个 Instagram 页面。', 'err');
    return;
  }
  btn.disabled = true;
  setHint('正在解析媒体…');
  const res = await sendToTab(tab.id, { type: 'IGDL_TRIGGER' });
  btn.disabled = false;
  if (res && res.ok === false) {
    setHint('无法连接页面，请刷新 Instagram 后重试。', 'err');
  } else {
    setHint('已发起下载，进度会显示在页面底部。', 'ok');
    setTimeout(() => window.close(), 900);
  }
});

$('btn-rescan').addEventListener('click', async () => {
  const tab = await activeTab();
  if (!tab || !isInstagram(tab.url)) {
    setHint('请先打开一个 Instagram 页面。', 'err');
    return;
  }
  await sendToTab(tab.id, { type: 'IGDL_RESCAN' });
  setHint('已重新扫描页面。', 'ok');
});

/* ------------------------------------------------------------------ *
 * 初始化
 * ------------------------------------------------------------------ */

(async function init() {
  await load();
  const tab = await activeTab();
  if (!tab || !isInstagram(tab.url)) {
    setHint('打开 Instagram 贴文或首页后，按钮会自动出现在每个贴文上。');
    $('btn-download').disabled = true;
  } else {
    setHint('已就绪。也可以直接点贴文上的「全部下载」。');
  }
})();
