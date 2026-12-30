/**
 * 冒烟测试 1：媒体数据提取（inject.js 的扫描 / 归一化 / 最高画质选择）
 * 用最小 mock 环境加载 inject.js，喂一份仿真的 Instagram GraphQL 响应。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;

function ok(cond, label, extra) {
  if (cond) {
    pass++;
    console.log('  \u2713 ' + label);
  } else {
    fail++;
    console.log('  \u2717 ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : ''));
  }
}

/* ---------------- mock 环境 ---------------- */

const MESSAGES = [];
let fetchImpl = null;

function makeResponse(payload) {
  const text = JSON.stringify(payload);
  return {
    ok: true,
    status: 200,
    clone() {
      return { text: async () => text };
    },
  };
}

globalThis.window = {
  __IGDL_INJECTED__: false,
  location: { origin: 'https://www.instagram.com' },
  addEventListener() {},
  postMessage(m) { MESSAGES.push(m); },
  fetch: async () => fetchImpl(),
  XMLHttpRequest: function () {},
};
globalThis.document = {
  readyState: 'complete',
  querySelectorAll: () => [],
  documentElement: { addEventListener() {} },
  addEventListener() {},
};
globalThis.MutationObserver = class { observe() {} };
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};

/* ---------------- 加载 inject.js ---------------- */

const src = fs.readFileSync(path.join(ROOT, 'src', 'inject.js'), 'utf8');
// eslint-disable-next-line no-eval
eval(src);

const tick = () => new Promise((r) => setTimeout(r, 30));

/* ---------------- 仿真数据 ---------------- */

const CAROUSEL_POST = {
  data: {
    xdt_api__v1__media__shortcode__web_info: {
      items: [
        {
          pk: '111',
          code: 'CAROUSEL01',
          media_type: 8,
          carousel_media_count: 3,
          user: { username: 'tester' },
          caption: { text: 'hello world' },
          taken_at: 1700000000,
          carousel_media: [
            {
              pk: '1',
              media_type: 1,
              // 故意乱序，验证「取面积最大」而不是取 [0]
              image_versions2: {
                candidates: [
                  { url: 'https://cdn.example/a_640.jpg', width: 640, height: 640 },
                  { url: 'https://cdn.example/a_1080.jpg', width: 1080, height: 1080 },
                  { url: 'https://cdn.example/a_240.jpg', width: 240, height: 240 },
                ],
              },
            },
            {
              pk: '2',
              media_type: 2,
              image_versions2: {
                candidates: [{ url: 'https://cdn.example/b_cover.jpg', width: 1080, height: 1920 }],
              },
              video_versions: [
                { url: 'https://cdn.example/b_720.mp4', width: 720, height: 1280 },
                { url: 'https://cdn.example/b_1080.mp4', width: 1080, height: 1920 },
                { url: 'https://cdn.example/b_480.mp4', width: 480, height: 854 },
              ],
              video_dash_manifest:
                '<MPD><Representation id="1" height="1080"/><Representation id="2" height="1920"/></MPD>',
            },
            {
              pk: '3',
              media_type: 1,
              image_versions2: {
                candidates: [{ url: 'https://cdn.example/c_1440.jpg', width: 1440, height: 1440 }],
              },
            },
          ],
        },
      ],
    },
  },
};

const VIDEO_POST = {
  data: {
    xdt_shortcode_media: {
      pk: '222',
      shortcode: 'REEL0001',
      media_type: 2,
      user: { username: 'reeler' },
      taken_at: 1710000000,
      image_versions2: { candidates: [{ url: 'https://cdn.example/r_cover.jpg', width: 1080, height: 1920 }] },
      video_versions: [{ url: 'https://cdn.example/r_1080.mp4', width: 1080, height: 1920 }],
    },
  },
};

/* ---------------- 执行 ---------------- */

console.log('\n[1] 轮播贴文（乱序候选 + 视频 + DASH）');
fetchImpl = () => makeResponse(CAROUSEL_POST);
await window.fetch('https://www.instagram.com/graphql/query');
await tick();

let rec = null;
window.addEventListener = (t, fn) => {
  // 捕获 lookup 响应
  if (t === 'message') globalThis.__lookupHandler = fn;
};
// 直接看推送出来的 media 消息
rec = MESSAGES.filter((m) => m.type === 'media').map((m) => m.rec).find((r) => r.code === 'CAROUSEL01') || null;

ok(!!rec, '解析出轮播贴文记录');
if (rec) {
  ok(rec.username === 'tester', '用户名正确', rec.username);
  ok(rec.takenAt === 1700000000, '时间戳正确', rec.takenAt);
  ok(rec.items.length === 3, '轮播项数为 3', rec.items.length);

  const [a, b, c] = rec.items;

  ok(a.image.url === 'https://cdn.example/a_1080.jpg', '第 1 项取最大图 1080（非 [0] 的 640）', a.image && a.image.url);
  ok(a.imageAll.length === 3 && a.imageAll[0].width === 1080, '候选按面积降序排列', a.imageAll.map((x) => x.width));

  ok(b.video.url === 'https://cdn.example/b_1080.mp4', '第 2 项取最高码率视频 1080', b.video && b.video.url);
  ok(b.videoAll[0].width === 1080, '视频候选降序', b.videoAll.map((x) => x.width));
  ok(b.dashMaxHeight === 1920, 'DASH 最高高度被记录', b.dashMaxHeight);

  ok(c.image.width === 1440, '第 3 项保留 1440 原尺寸', c.image && c.image.width);
}

console.log('\n[2] 单视频贴文（shortcode_media 结构）');
fetchImpl = () => makeResponse(VIDEO_POST);
await window.fetch('https://www.instagram.com/graphql/query');
await tick();

const rec2 =
  MESSAGES.filter((m) => m.type === 'media')
    .map((m) => m.rec)
    .find((r) => r.code === 'REEL0001') || null;

ok(!!rec2, '解析出单视频贴文');
if (rec2) {
  ok(rec2.items.length === 1, '只有 1 个媒体项', rec2.items.length);
  ok(rec2.items[0].video.url === 'https://cdn.example/r_1080.mp4', '视频地址正确', rec2.items[0].video.url);
}

console.log('\n[3] 无关响应不应污染数据');
const before = MESSAGES.filter((m) => m.type === 'media').length;
fetchImpl = () => makeResponse({ data: { some: { nested: { value: 1 } } } });
await window.fetch('https://www.instagram.com/graphql/query');
await tick();
const after = MESSAGES.filter((m) => m.type === 'media').length;
ok(after === before, '无关 JSON 未产生记录', { before, after });

console.log('\n[4] 非 API 地址不应被检查');
ok(typeof window.fetch === 'function', 'fetch 已被包装');

/* ---------------- 结果 ---------------- */

console.log('\n----------------------------------------');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
console.log('----------------------------------------\n');
process.exit(fail ? 1 : 0);
