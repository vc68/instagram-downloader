# AGENTS.md — 给 AI 维护者的说明

本仓库是一个 **Chrome / Chromium Manifest V3 浏览器扩展**（IG 高清下载器），无构建步骤，源码即产物。

## 目录

- `manifest.json`：扩展清单，**版本号在这里**；权限、host_permissions、content script 也在
- `src/inject.js`：主世界，接口拦截 + JSON 递归提取（核心）
- `src/content.js` / `src/content.css`：隔离世界，按钮注入 + 媒体收集 + 进度提示
- `src/background.js`：Service Worker，任务调度 + 文件命名 + `chrome.downloads`
- `src/offscreen.html` / `src/offscreen.js`：离屏文档，跨域抓取 + PNG 转码 + blob URL
- `src/popup.html/css/js`：设置弹窗
- `tools/run-tests.sh`：一键跑全部测试（语法检查 + 三组用例，共 83 项）
- `tools/test-extract.mjs` / `test-job.mjs` / `test-like.mjs`：三组测试
- `tools/package.py`：打包 zip（输出到仓库的上一级目录 `instagram-downloader.zip`）
- `tools/make_icons.py`：图标生成（纯标准库）
- `README.md`：功能、最高画质原理、测试、已知限制、合规提示

## 测试

```bash
bash tools/run-tests.sh        # 全部（语法检查 + 三组用例，共 83 项）
node tools/test-extract.mjs    # 15 项：媒体提取
node tools/test-job.mjs        # 25 项：后台调度 / 文件命名
node tools/test-like.mjs       # 43 项：操作栏定位 / 自动点赞（需要 jsdom）
```

`test-like.mjs` 需要 jsdom：在仓库根目录 `npm install --no-save jsdom`，或用环境变量
`IGDL_NODE_WORKSPACE` 指向任意含 `node_modules` 的目录；没装会打印提示并跳过，不影响其余测试。

## 发版流程（发布 zip 安装包）

下载链接固定为：

```
https://github.com/vc68/instagram-downloader/releases/latest/download/instagram-downloader.zip
```

1. 修改 `manifest.json` 的 `version`，跑 `bash tools/run-tests.sh`
2. 提交并 push 到 `main`
3. 打包：`python tools/package.py`（产出在仓库上一级目录的 `instagram-downloader.zip`，根目录即 `manifest.json`）
   或在仓库内直接打包，**文件名必须是 `instagram-downloader.zip`**
4. 发布 Release：
   ```bash
   gh release create v<版本> instagram-downloader.zip --repo vc68/instagram-downloader --title "v<版本>" --notes "更新说明"
   ```
5. 验证 `https://github.com/vc68/instagram-downloader/releases/latest/download/instagram-downloader.zip` 可下载且解压后根目录有 `manifest.json`

## 约束与注意

- 不要改仓库名、zip 文件名、`latest/download` 链接格式
- Service Worker 没有 DOM / `URL.createObjectURL`，且 `chrome.runtime.sendMessage` 是 JSON 序列化：
  二进制只在离屏文档内部流转，跨上下文只传 `blob:` URL 字符串；视频走直链下载，图片走「抓取 → 转码 → blob URL」
- 自动点赞绝不能取消已点赞的贴文、绝不能点到评论区里的爱心（`test-like.mjs` 重点覆盖）
- 遵守 `README.md` 的合规提示：仅限个人保存，不用于二次分发
