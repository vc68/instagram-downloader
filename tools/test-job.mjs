/**
 * 冒烟测试 3：后台调度（background.js）
 * mock chrome API，验证：
 *   - 文件名 / 文件夹模板渲染与非法字符清洗
 *   - 图片走「转 PNG」通道、视频走「直链」通道
 *   - 关闭 PNG 时全部直链下载
 *   - 进度回报
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  \u2713 ' + label); }
  else { fail++; console.log('  \u2717 ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}

/* ---------------- mock chrome ---------------- */

const msgListeners = [];
const dlListeners = [];
const downloads = [];
const tabMessages = [];
const offscreenCalls = [];

let failPrepare = false;

globalThis.chrome = {
  runtime: {
    lastError: undefined,
    onMessage: { addListener: (fn) => msgListeners.push(fn) },
    onInstalled: { addListener: () => {} },
    sendMessage: (msg, cb) => {
      offscreenCalls.push(msg);
      if (typeof cb !== 'function') return Promise.resolve({ ok: true });
      if (msg.type === 'PREPARE_IMAGE') {
        if (failPrepare) {
          cb({ ok: false, error: '模拟转码失败' });
          return undefined;
        }
        cb({
          ok: true,
          url: 'blob:chrome-extension://abc/png-' + offscreenCalls.length,
          size: 123456,
          width: 1080,
          height: 1080,
          fromOriginal: true,
        });
      } else {
        cb({ ok: true });
      }
      return undefined;
    },
  },
  downloads: {
    onChanged: { addListener: (fn) => dlListeners.push(fn) },
    download: (opts, cb) => {
      downloads.push(opts);
      cb(downloads.length); // 返回 downloadId
    },
  },
  tabs: {
    sendMessage: (tabId, msg) => { tabMessages.push(msg); return Promise.resolve(); },
  },
  offscreen: {
    hasDocument: async () => true,
    createDocument: async () => {},
    closeDocument: async () => {},
  },
  storage: { sync: { get: (d, cb) => cb({}), set: () => {} } },
};

/* ---------------- 加载 background.js ---------------- */

await import(pathToFileURL(path.join(ROOT, 'src', 'background.js')).href);

/* ---------------- 工具 ---------------- */

function sendDownload(msg) {
  return new Promise((resolve) => {
    let responded = false;
    const sendResponse = (r) => { if (!responded) { responded = true; resolve(r); } };
    for (const fn of msgListeners) {
      const ret = fn(msg, { tab: { id: 7 } }, sendResponse);
      if (ret === true) break;
    }
    setTimeout(() => { if (!responded) { responded = true; resolve(null); } }, 3000);
  });
}

function flushDownloads(from) {
  for (let i = from; i < downloads.length; i++) {
    for (const fn of dlListeners) fn({ id: i + 1, state: { current: 'complete' } });
  }
}

const ITEMS = [
  {
    type: 'image',
    url: 'https://scontent.cdninstagram.com/v/a.jpg?stp=dst-jpg_e35',
    altUrl: 'https://scontent.cdninstagram.com/v/a.jpg',
    index: 0,
    total: 3,
  },
  { type: 'video', url: 'https://scontent.cdninstagram.com/v/b.mp4', altUrl: null, index: 1, total: 3 },
  { type: 'image', url: 'https://scontent.cdninstagram.com/v/c.jpg?stp=dst-jpg_e35', altUrl: null, index: 2, total: 3 },
];

const META = { shortcode: 'ABC/123', username: 'user:name', takenAt: 1700000000 };

/* ---------------- 用例 1：默认设置 ---------------- */

console.log('\n[1] 默认设置：图片转 PNG、视频直链、逐个下载');
const r1 = await sendDownload({
  type: 'IGDL_DOWNLOAD',
  jobId: 'j1',
  items: ITEMS,
  meta: META,
  options: { png: true, tryOriginal: true, folder: 'Instagram/{username}', template: '{shortcode}_{index}', concurrency: 3 },
});

ok(r1 && r1.ok === true, '任务返回成功', r1);
ok(downloads.length === 3, '发起 3 个独立下载（不打包）', downloads.length);

const names = downloads.map((d) => d.filename).sort();
ok(
  names.join(' | ') ===
    'Instagram/user_name/ABC_123_01.png | Instagram/user_name/ABC_123_02.mp4 | Instagram/user_name/ABC_123_03.png',
  '文件名、扩展名与目录均正确',
  names
);
ok(
  downloads.every((d) => d.conflictAction === 'uniquify'),
  '冲突策略为 uniquify（同名不覆盖）'
);

const pngCalls = offscreenCalls.filter((c) => c.type === 'PREPARE_IMAGE');
ok(pngCalls.length === 2, '2 张图片走了转码通道', pngCalls.length);
ok(pngCalls.every((c) => c.tryOriginal === true), '转码时携带 tryOriginal 标记');
ok(
  pngCalls[0].altUrl === 'https://scontent.cdninstagram.com/v/a.jpg',
  '原图候选地址已传递',
  pngCalls[0].altUrl
);

const videoDl = downloads.find((d) => d.filename.endsWith('.mp4'));
ok(
  !!videoDl && String(videoDl.url).startsWith('https://scontent'),
  '视频走直链下载（不经转码，字节零损失）',
  videoDl && videoDl.url
);

const imgDl = downloads.find((d) => d.filename.endsWith('.png'));
ok(!!imgDl && String(imgDl.url).startsWith('blob:'), '图片保存的是转码后的 blob', imgDl && imgDl.url);

/* ---------------- 用例 2：关闭 PNG ---------------- */

console.log('\n[2] png=false -> 图片也直链下载，保留原格式');
const dlBefore = downloads.length;
const offBefore = offscreenCalls.length;
await sendDownload({
  type: 'IGDL_DOWNLOAD',
  jobId: 'j2',
  items: ITEMS,
  meta: META,
  options: { png: false, tryOriginal: false, folder: 'D/{shortcode}', template: 'ig_{index}_{date}', concurrency: 3 },
});
const dls2 = downloads.slice(dlBefore);
ok(dls2.length === 3, '发起 3 个下载', dls2.length);
ok(dls2.filter((d) => d.filename.endsWith('.jpg')).length === 2, '图片扩展名为 .jpg', dls2.map((d) => d.filename));
ok(offscreenCalls.length - offBefore === 0, '未调用转码（省掉一次抓取+解码）', offscreenCalls.length - offBefore);
ok(
  dls2.every((d) => d.filename.startsWith('D/ABC_123/')),
  '文件夹模板生效，shortcode 中的 / 被清洗（不产生多余目录）',
  dls2.map((d) => d.filename)
);
ok(dls2[0].filename === 'D/ABC_123/ig_01_20231115.jpg', '命名模板与 {date} 变量生效', dls2[0].filename);
ok(
  dls2.filter((d) => d.type !== undefined || true).length === 3 && dls2.every((d) => String(d.url).startsWith('https://')),
  '全部走直链',
  dls2.map((d) => d.url)
);

/* ---------------- 用例 3：文件名安全 ---------------- */

console.log('\n[3] 危险字符清洗');
const dlBefore3 = downloads.length;
await sendDownload({
  type: 'IGDL_DOWNLOAD',
  jobId: 'j3',
  items: [{ type: 'image', url: 'https://x/y.jpg', altUrl: null, index: 0, total: 1 }],
  meta: { shortcode: 'a:b*c?d"e<f>g|h', username: '../../etc/passwd', takenAt: 0 },
  options: { png: false, tryOriginal: false, folder: 'Instagram/{username}', template: '{shortcode}_{index}', concurrency: 1 },
});
const dls3 = downloads.slice(dlBefore3);
ok(dls3.length === 1, '发起下载', dls3.length);
ok(!/[\\:*?"<>|]/.test(dls3[0].filename), '文件名不含非法字符', dls3[0].filename);
ok(!dls3[0].filename.includes('..'), '路径不含 ..（防目录穿越）', dls3[0].filename);

/* ---------------- 用例 4：进度回报 ---------------- */

console.log('\n[4] 进度回报');
flushDownloads(0);
const phases = tabMessages.filter((m) => m.type === 'IGDL_PROGRESS').map((m) => m.payload && m.payload.phase);
ok(phases.includes('start'), '推送了 start', phases);
ok(phases.includes('done'), '推送了 done', phases);
const doneMsg = tabMessages.find((m) => m.payload && m.payload.phase === 'done');
ok(!!doneMsg && /已保存/.test(doneMsg.payload.message), '完成文案正确', doneMsg && doneMsg.payload.message);

/* ---------------- 用例 5：提交阶段部分失败也要能收尾 ---------------- */

console.log('\n[5] 部分文件在提交阶段失败 -> 任务仍须收敛出终态');
const tabBefore = tabMessages.length;
const dlBefore5 = downloads.length;
failPrepare = true;
const r5 = await sendDownload({
  type: 'IGDL_DOWNLOAD',
  jobId: 'j5',
  items: ITEMS,
  meta: META,
  options: { png: true, tryOriginal: true, folder: 'Instagram/{username}', template: '{shortcode}_{index}', concurrency: 3 },
});
failPrepare = false;

ok(r5 && r5.ok === true, '有部分成功即返回成功', r5);
ok(downloads.length - dlBefore5 === 1, '只有视频被成功提交（2 张图转码失败）', downloads.length - dlBefore5);

// 让已提交的那个下载完成
flushDownloads(dlBefore5);

const phases5 = tabMessages.slice(tabBefore).filter((m) => m.type === 'IGDL_PROGRESS').map((m) => m.payload && m.payload.phase);
ok(
  phases5.includes('error') || phases5.includes('done'),
  '推送了终态（不会一直卡在 progress）',
  phases5
);
const terminal5 = tabMessages.slice(tabBefore).filter((m) => m.payload && (m.payload.phase === 'error' || m.payload.phase === 'done')).pop();
ok(!!terminal5 && /失败/.test(terminal5.payload.message), '终态文案包含失败数', terminal5 && terminal5.payload.message);

console.log('\n----------------------------------------');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
console.log('----------------------------------------\n');
process.exit(fail ? 1 : 0);
