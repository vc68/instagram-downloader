/**
 * 冒烟测试 4：DOM 定位与自动点赞（content.js）
 *
 * 用 jsdom 构造一个仿真 Instagram 贴文详情页 DOM，重点验证：
 *   - 操作栏定位不会撞上评论区（评论区里每条评论也有 aria-label="Like" 的小心心，
 *     而且操作栏在 DOM 顺序上排在评论后面 —— 这是最容易被误点的地方）
 *   - 已点赞的贴文绝不能被「取消赞」
 *   - 点击后状态未变化要如实报告，不能谎报成功
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// jsdom 解析顺序：IGDL_NODE_WORKSPACE 指定的目录 → 仓库根 node_modules（npm install jsdom）→ 旧工作区路径
// （NODE_PATH 对 ESM 无效，必须用 createRequire 解析）
const CANDIDATES = [
  process.env.IGDL_NODE_WORKSPACE,
  ROOT,
  path.join(os.homedir(), '.workbuddy-ai', 'binaries', 'node', 'workspace'),
].filter(Boolean);

let JSDOM;
let jsdomFrom;
for (const dir of CANDIDATES) {
  try {
    ({ JSDOM } = createRequire(path.join(dir, 'noop.js'))('jsdom'));
    jsdomFrom = dir;
    break;
  } catch (_) {
    // 继续试下一个目录
  }
}
if (!JSDOM) {
  console.log('\n跳过：未找到 jsdom。在仓库根目录执行 npm install jsdom 后重跑（或设置 IGDL_NODE_WORKSPACE 指向含 node_modules 的目录）。');
  process.exit(0);
}

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  \u2713 ' + label); }
  else { fail++; console.log('  \u2717 ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}

/* ------------------------------------------------------------------ *
 * 仿真 DOM：贴文详情页（评论在前、操作栏在后，和真实结构一致）
 * ------------------------------------------------------------------ */

function postPage({ likeLabel = 'Like', commentLikes = 3 } = {}) {
  const comments = Array.from({ length: commentLikes }, (_, i) =>
    '<div class="comment"><span>user' + i + '</span>' +
    '<div role="button" class="c-like"><svg aria-label="Like"></svg></div></div>'
  ).join('');

  return `<!DOCTYPE html><html><body>
    <article class="post">
      <div class="media"><img srcset="https://x.cdninstagram.com/a.jpg 1080w" /></div>
      <div class="right-col">
        <div class="comments">${comments}</div>
        <section class="action-bar">
          <div class="left-group">
            <div role="button" class="p-like"><svg aria-label="${likeLabel}"></svg></div>
            <div role="button" class="p-comment"><svg aria-label="Comment"></svg></div>
            <div role="button" class="p-share"><svg aria-label="Share Post"></svg></div>
          </div>
          <div role="button" class="p-save"><svg aria-label="Save"></svg></div>
        </section>
      </div>
    </article>
  </body></html>`;
}

/* ------------------------------------------------------------------ *
 * 环境装配
 * ------------------------------------------------------------------ */

const SRC = fs.readFileSync(path.join(ROOT, 'src', 'content.js'), 'utf8');

let clickLog = [];

async function bootWith(html, { onLikeClick } = {}) {
  const dom = new JSDOM(html, { url: 'https://www.instagram.com/p/ABC123/', pretendToBeVisual: true });
  const { window } = dom;

  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.MutationObserver = window.MutationObserver;
  globalThis.Node = window.Node;
  globalThis.location = window.location;
  globalThis.setInterval = () => 0;          // 避免定时器吊住进程
  globalThis.clearInterval = () => {};

  clickLog = [];
  window.document.addEventListener('click', (e) => {
    const el = e.target.closest ? e.target.closest('[role="button"]') : null;
    if (!el) return;
    clickLog.push(el.className);
    if (onLikeClick) onLikeClick(el, window);
  }, true);

  globalThis.chrome = {
    runtime: {
      lastError: undefined,
      onMessage: { addListener: () => {} },
      sendMessage: () => Promise.resolve({ ok: true }),
    },
    storage: {
      sync: {
        get: (d, cb) => cb({ ...d, autoLike: true, enabled: true, showPanel: false }),
        set: () => {},
      },
      onChanged: { addListener: () => {} },
    },
  };

  globalThis.__IGDL_TEST__ = true;
  globalThis.__IGDL_TEST_API__ = null;

  // eslint-disable-next-line no-eval
  eval(SRC);
  await new Promise((r) => setTimeout(r, 120));
  return { dom, window, api: globalThis.__IGDL_TEST_API__ };
}

/* ------------------------------------------------------------------ *
 * [1] 操作栏定位
 * ------------------------------------------------------------------ */

console.log('\n[1] 操作栏定位：必须避开评论区里的小心心');

{
  const { api, window } = await bootWith(postPage());
  const article = window.document.querySelector('article');

  ok(!!api, '内容脚本已加载并暴露测试接口');

  const bar = api.findActionBar(article);
  ok(!!bar, '找到了操作栏');
  ok(bar && bar.className === 'left-group', '定位到的是操作栏的左组，而不是整个右栏', bar && bar.className);
  ok(bar && !bar.querySelector('.comments'), '操作栏不包含评论列表');

  const like = api.findLikeButton(article);
  ok(!!like, '找到了点赞按钮');
  ok(like && like.btn.className === 'p-like', '点赞按钮是贴文自己的，不是评论里的小心心', like && like.btn.className);
  ok(like && !like.btn.className.includes('c-like'), '没有误选评论点赞按钮');

  const roots = api.findPostRoots();
  ok(roots.length === 1, '识别出 1 个贴文容器', roots.length);
  ok(roots[0] === article, '贴文容器就是那个 article');
}

/* ------------------------------------------------------------------ *
 * [2] 已点赞 -> 绝不取消赞
 * ------------------------------------------------------------------ */

console.log('\n[2] 已点赞的贴文：必须跳过，绝不能取消赞');

for (const [label, name] of [['Unlike', '英文'], ['取消赞', '简体中文'], ['收回讚好', '繁体中文'], ['좋아요 취소', '韩文']]) {
  const { api, window } = await bootWith(postPage({ likeLabel: label }));
  const article = window.document.querySelector('article');
  clickLog = [];

  const r = await api.autoLike(article);
  ok(r.status === 'already', '[' + name + '] 识别为已点赞并跳过', r.status);
  ok(clickLog.length === 0, '[' + name + '] 一次点击都没发出（关键：不会误取消赞）', clickLog);
}

/* ------------------------------------------------------------------ *
 * [2b] 已点赞 + 中文界面（回归：曾因正则锚定而退到评论区误点爱心）
 * ------------------------------------------------------------------ */

console.log('\n[2b] 中文界面下已点赞：仍要正确定位操作栏，绝不误点评论');

{
  const { api, window } = await bootWith(postPage({ likeLabel: '取消赞', commentLikes: 5 }));
  const article = window.document.querySelector('article');
  clickLog = [];

  const bar = api.findActionBar(article);
  ok(bar && bar.className === 'left-group', '中文「取消赞」状态下仍定位到操作栏左组', bar && bar.className);
  ok(bar && !bar.querySelector('.comments'), '操作栏未包含评论列表');

  const like = api.findLikeButton(article);
  ok(like && like.btn.className === 'p-like', '找到的是贴文点赞按钮', like && like.btn.className);

  const r = await api.autoLike(article);
  ok(r.status === 'already', '识别为已点赞并跳过', r.status);
  ok(clickLog.length === 0, '一次点击都没发出（没有误点评论爱心）', clickLog);
}

/* ------------------------------------------------------------------ *
 * [3] 未点赞 -> 点赞成功
 * ------------------------------------------------------------------ */

console.log('\n[3] 未点赞的贴文：应点赞，且只点贴文自己的按钮');

for (const [label, newLabel, name] of [
  ['Like', 'Unlike', '英文'],
  ['赞', '取消赞', '简体中文'],
  ['讚好', '收回讚好', '繁体中文'],
  ['いいね！', 'いいね！を取り消す', '日文'],
]) {
  const { api, window } = await bootWith(
    postPage({ likeLabel: label }),
    {
      // 模拟 Instagram 的 React：点击后切换 aria-label
      onLikeClick: (el) => {
        if (el.className !== 'p-like') return;
        el.querySelector('svg').setAttribute('aria-label', newLabel);
      },
    }
  );
  const article = window.document.querySelector('article');
  clickLog = [];

  const r = await api.autoLike(article);
  ok(r.status === 'liked', '[' + name + '] 报告点赞成功', r.status);
  ok(clickLog.length === 1, '[' + name + '] 只点了一次', clickLog);
  ok(clickLog[0] === 'p-like', '[' + name + '] 点的是贴文按钮而非评论按钮', clickLog);
}

/* ------------------------------------------------------------------ *
 * [4] 点击无效 -> 如实报告
 * ------------------------------------------------------------------ */

console.log('\n[4] 点击后状态没变化：必须如实报告，不能谎报成功');

{
  const { api, window } = await bootWith(postPage({ likeLabel: 'Like' })); // 没有模拟 React，标签不变
  const article = window.document.querySelector('article');
  clickLog = [];

  const r = await api.autoLike(article);
  ok(r.status === 'unconfirmed', '报告为「无法确认」', r.status);
  ok(clickLog.length === 1, '确实尝试点击了一次', clickLog.length);
}

/* ------------------------------------------------------------------ *
 * [5] 没有点赞按钮（自己的贴文 / 结构变化）
 * ------------------------------------------------------------------ */

console.log('\n[5] 找不到点赞按钮时应静默跳过，绝不乱点评论');

{
  // 用带 data 标记的方式重建：把贴文的点赞按钮换成别的图标
  const html = postPage().replace(
    '<div role="button" class="p-like"><svg aria-label="Like"></svg></div>',
    '<div role="button" class="p-other"><svg aria-label="Tag"></svg></div>'
  );
  const { api, window } = await bootWith(html);
  const article = window.document.querySelector('article');
  clickLog = [];

  const like = api.findLikeButton(article);
  ok(like === null, '没有把评论的爱心当成贴文点赞按钮', like && like.btn.className);

  const r = await api.autoLike(article);
  ok(r.status === 'no-button', '报告为「无按钮」', r.status);
  ok(clickLog.length === 0, '没有任何点击（没有乱点评论）', clickLog);
}

/* ------------------------------------------------------------------ *
 * [6] 按钮注入
 * ------------------------------------------------------------------ */

console.log('\n[6] 「全部下载」按钮注入位置');

{
  const { window } = await bootWith(postPage());
  await new Promise((r) => setTimeout(r, 500));

  const bar = window.document.querySelector('.action-bar');
  const btn = bar && bar.querySelector('.igdl-bar-btn');
  ok(!!btn, '操作栏里出现了「全部下载」按钮');
  ok(!!btn && /全部下载/.test(btn.textContent), '按钮文案正确', btn && btn.textContent.trim());
  ok(
    !!btn && btn.previousElementSibling === window.document.querySelector('.p-share'),
    '按钮插在分享按钮之后（在左组里，不会挤到收藏按钮那侧）',
    btn && btn.previousElementSibling && btn.previousElementSibling.className
  );
  ok(!window.document.querySelector('.comments .igdl-bar-btn'), '评论区内没有误注入按钮');
}

console.log('\n----------------------------------------');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
console.log('----------------------------------------\n');
process.exit(fail ? 1 : 0);
