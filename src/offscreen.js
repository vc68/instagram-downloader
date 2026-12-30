/**
 * offscreen.js —— 离屏文档逻辑
 * 运行在 chrome-extension://<id>/src/offscreen.html
 *
 * 存在的唯一理由：Service Worker 里没有 DOM，也没有 URL.createObjectURL。
 * 这里负责三件事：
 *   1. 以扩展权限跨域抓取 Instagram CDN 的原始字节（不受 CORS 限制）
 *   2. ImageBitmap -> OffscreenCanvas -> PNG 无损转码
 *   3. 生成 blob: URL 交给 chrome.downloads 保存
 *
 * 所有二进制只在本文档内存中流转，绝不通过 runtime 消息传递
 * —— chrome 的消息通道是 JSON 序列化，ArrayBuffer 会被丢成空对象。
 */

/* ------------------------------------------------------------------ *
 * blob URL 记账
 * ------------------------------------------------------------------ */
const BLOB_URLS = new Set();

function trackUrl(url) {
  BLOB_URLS.add(url);
  return url;
}

function revokeUrl(url) {
  if (!url) return;
  try { URL.revokeObjectURL(url); } catch (_) {}
  BLOB_URLS.delete(url);
}

/* ------------------------------------------------------------------ *
 * 网络
 * ------------------------------------------------------------------ */

async function fetchBytes(url) {
  if (!url || typeof url !== 'string') throw new Error('无效的媒体地址');

  const res = await fetch(url, {
    credentials: 'omit',
    cache: 'default',
    redirect: 'follow',
  });

  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + res.statusText);

  const buf = await res.arrayBuffer();
  if (!buf.byteLength) throw new Error('返回内容为空');
  return buf;
}

/* ------------------------------------------------------------------ *
 * 解码 / PNG 转码
 * ------------------------------------------------------------------ */

async function decode(bytes) {
  const blob = new Blob([bytes]);
  // colorSpaceConversion:'none' —— 不做 ICC 色彩空间转换，保留解码后的原始像素值，
  // 这才是真正意义上的「无损转码」（避免一次隐式的色彩重映射）。
  try {
    return await createImageBitmap(blob, {
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
    });
  } catch (_) {
    return await createImageBitmap(blob);
  }
}

/**
 * 取「最高画质」图片并转成 PNG。
 *
 * Instagram 的 image_versions2.candidates 已经是「平台存的最高分辨率」，
 * 但 CDN 地址上还挂着一个 stp=dst-jpg_* 的变换参数。剥掉它有机会拿到
 * 未经过额外压缩的原始字节，所以这里会额外试一次，并比较解码后的像素面积，
 * 只有确实更大才采用。
 */
async function prepareImage({ url, altUrl, tryOriginal }) {
  let bmp = null;
  let loadedFrom = url;

  try {
    bmp = await decode(await fetchBytes(url));
  } catch (e) {
    if (altUrl && altUrl !== url) {
      bmp = await decode(await fetchBytes(altUrl));
      loadedFrom = altUrl;
    } else {
      throw e;
    }
  }

  // 已经是从原图地址加载的，就没必要再比一次
  if (tryOriginal && altUrl && altUrl !== url && loadedFrom !== altUrl) {
    try {
      const altBmp = await decode(await fetchBytes(altUrl));
      if (altBmp.width * altBmp.height > bmp.width * bmp.height) {
        bmp.close && bmp.close();
        bmp = altBmp;
        loadedFrom = altUrl;
      } else {
        altBmp.close && altBmp.close();
      }
    } catch (_) {
      /* 原图不可用就沿用候选图，不算失败 */
    }
  }

  const w = bmp.width;
  const h = bmp.height;
  if (!w || !h) {
    bmp.close && bmp.close();
    throw new Error('图像解码失败');
  }

  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { alpha: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close && bmp.close();

  const pngBlob = await canvas.convertToBlob({ type: 'image/png' });
  const bytes = new Uint8Array(await pngBlob.arrayBuffer());

  return { bytes, width: w, height: h, fromOriginal: loadedFrom === altUrl };
}

/* ------------------------------------------------------------------ *
 * 消息处理
 * ------------------------------------------------------------------ */

function reply(sendResponse, fn) {
  fn()
    .then((r) => sendResponse(Object.assign({ ok: true }, r)))
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'igdl-offscreen') return false;

  switch (msg.type) {
    /* 单张图片：抓取 -> 转 PNG -> 返回 blob URL */
    case 'PREPARE_IMAGE': {
      reply(sendResponse, async () => {
        const img = await prepareImage({
          url: msg.url,
          altUrl: msg.altUrl || null,
          tryOriginal: !!msg.tryOriginal,
        });
        const blob = new Blob([img.bytes], { type: 'image/png' });
        return {
          url: trackUrl(URL.createObjectURL(blob)),
          size: img.bytes.length,
          width: img.width,
          height: img.height,
          fromOriginal: img.fromOriginal,
        };
      });
      return true;
    }

    /* 回收 blob URL */
    case 'REVOKE': {
      revokeUrl(msg.url);
      sendResponse({ ok: true });
      return true;
    }

    /* 兜底：chrome.downloads 失败时用 <a download> 直接触发保存 */
    case 'CLICK_DOWNLOAD': {
      try {
        const a = document.createElement('a');
        a.href = msg.url;
        a.download = msg.filename || 'download';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => a.remove(), 1000);
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
      return true;
    }

    case 'PING': {
      sendResponse({ ok: true, alive: true });
      return true;
    }

    default:
      return false;
  }
});

// 文档卸载时回收全部 blob URL
window.addEventListener('pagehide', () => {
  for (const u of Array.from(BLOB_URLS)) revokeUrl(u);
});
