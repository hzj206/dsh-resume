/**
 * 简历导出引擎（V3 · 常驻温热 CDP Worker + 自动降级 CLI）
 * - PDF：优先复用常驻无头 Edge/Chrome CDP 会话（原地 DOM 替换 + Page.printToPDF，免冷启动），异常自动降级单次 CLI
 * - PNG：优先同一 CDP 会话单趟完成高度测量 + 精确 794×H 裁切截图（省去第 2 个 Edge 进程与 sharp 后裁剪），异常自动降级 CLI
 * - 生命周期：首次导出惰性启动，空闲 60s 自动回收，且支持插件卸载 disposeBrowserPool() 零僵尸进程退出
 */
import { spawn } from 'node:child_process';
import nodeFs from 'node:fs';
import nodeOs from 'node:os';
import nodePath from 'node:path';
import { createRequire } from 'node:module';

let _sharp;
/** 解析 DSH 自带的 sharp（宿主进程内可用；失败返回 null，调用方降级为不裁剪） */
async function getSharp() {
  if (_sharp !== undefined) return _sharp;
  try { _sharp = await import('sharp'); return (_sharp = _sharp.default ?? _sharp); } catch { /* 继续 */ }
  try {
    const anchor = process.env.DSH_INSTALL_DIR;
    if (anchor) {
      const req = createRequire(nodePath.join(anchor, 'index.js'));
      _sharp = req('sharp');
      return _sharp;
    }
  } catch { /* 继续 */ }
  try {
    if (process.resourcesPath) {
      const req = createRequire(nodePath.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'index.js'));
      _sharp = req('sharp');
      return _sharp;
    }
  } catch { /* 继续 */ }
  _sharp = null;
  return null;
}

/**
 * 整页截图裁掉视口带来的右侧空白：保留 A4 页宽（794px，DPR=1）。
 * sharp 不可用时保持原图不裁（功能不劣化，只是可能带留白）。
 */
export async function cropPngToPageWidth(file, pageWidth = 794) {
  const sharp = await getSharp();
  if (!sharp) return { cropped: false };
  const meta = await sharp(file).metadata();
  if (!meta.width || meta.width <= pageWidth) return { cropped: false };
  const tmp = file + '.crop.png';
  await sharp(file).extract({ left: 0, top: 0, width: pageWidth, height: meta.height }).toFile(tmp);
  nodeFs.rmSync(file, { force: true });
  nodeFs.renameSync(tmp, file);
  return { cropped: true, width: pageWidth, height: meta.height };
}

/** 常见系统浏览器位置（Windows 优先 Edge，其次 Chrome；含用户目录安装与 macOS/linux 兜底） */
const LOCAL_APP = process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA.replace(/\\/g, '/') : '';
const BROWSER_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ...(LOCAL_APP ? [`${LOCAL_APP}/Microsoft/Edge/Application/msedge.exe`] : []),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ...(LOCAL_APP ? [`${LOCAL_APP}/Google/Chrome/Application/chrome.exe`] : []),
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

const browserBinCache = new Map();

/** 探测可用的打印引擎；configured 优先（后续 Config 暴露），结果按路径缓存。 */
export function findBrowserBinary(configured) {
  const key = configured || '__default__';
  if (browserBinCache.has(key)) {
    const cached = browserBinCache.get(key);
    if (!cached || nodeFs.existsSync(cached)) return cached;
  }
  const list = configured ? [configured, ...BROWSER_CANDIDATES] : BROWSER_CANDIDATES;
  for (const p of list) {
    try {
      if (nodeFs.existsSync(p)) {
        browserBinCache.set(key, p);
        return p;
      }
    } catch { /* 忽略 */ }
  }
  browserBinCache.set(key, null);
  return null;
}

/* ==================== 常驻温热 CDP Headless Worker ==================== */

const CDP_IDLE_TTL_MS = 60_000;

class CdpBrowserWorker {
  constructor(browserExe) {
    this.browserExe = browserExe;
    this.proc = null;
    this.profileDir = null;
    this.ws = null;
    this.frameId = null;
    this.shellLoaded = false;
    this.msgId = 0;
    this.pending = new Map();
    this.idleTimer = null;
    this.queue = Promise.resolve();
    this.bootPromise = null;
  }

  _clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  _armIdle() {
    this._clearIdle();
    this.idleTimer = setTimeout(() => {
      this.dispose();
    }, CDP_IDLE_TTL_MS);
    if (typeof this.idleTimer.unref === 'function') {
      this.idleTimer.unref();
    }
  }

  _rejectAllPending(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  _cdp(method, params = {}, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) {
        reject(new Error('CDP WebSocket 未连接'));
        return;
      }
      const id = ++this.msgId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时: ${method}`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async _ensureReady(shellHtml) {
    if (this.ws && this.ws.readyState === 1 && this.proc && !this.proc.killed && this.shellLoaded) {
      return;
    }
    if (this.bootPromise) {
      await this.bootPromise;
      return;
    }
    this.bootPromise = this._boot(shellHtml);
    try {
      await this.bootPromise;
    } finally {
      this.bootPromise = null;
    }
  }

  async _boot(shellHtml) {
    this.dispose();
    if (typeof WebSocket === 'undefined' || typeof fetch === 'undefined') {
      throw new Error('当前 Node 运行时不支持原生 WebSocket/fetch');
    }
    const profileDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'cvr-cdp-'));
    this.profileDir = profileDir;
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--hide-scrollbars',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--window-size=794,1123',
      'about:blank',
    ];

    const proc = spawn(this.browserExe, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;

    const wsBrowserUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('CDP 浏览器启动超时')), 15_000);
      if (typeof timer.unref === 'function') timer.unref();
      const onExit = (code) => {
        clearTimeout(timer);
        reject(new Error(`CDP 浏览器提前退出（code=${code}）`));
      };
      const onErr = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      proc.once('exit', onExit);
      proc.once('error', onErr);
      proc.stderr.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          proc.off('exit', onExit);
          proc.off('error', onErr);
          resolve(m[1]);
        }
      });
    });

    const listUrl = wsBrowserUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*/, '/json/list');
    const targetsResp = await fetch(listUrl);
    const targets = await targetsResp.json();
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('未找到 CDP 页面目标');
    }

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    this.ws = ws;

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 握手超时')), 10_000);
      if (typeof timer.unref === 'function') timer.unref();
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (ev) => { clearTimeout(timer); reject(new Error(ev?.message || 'CDP WebSocket 连接失败')); }, { once: true });
    });

    ws.addEventListener('message', (ev) => {
      try {
        const d = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        if (d.id && this.pending.has(d.id)) {
          const entry = this.pending.get(d.id);
          this.pending.delete(d.id);
          clearTimeout(entry.timer);
          if (d.error) entry.reject(new Error(d.error.message || 'CDP 错误'));
          else entry.resolve(d.result);
        }
      } catch { /* ignore */ }
    });
    ws.addEventListener('close', () => {
      this._rejectAllPending(new Error('CDP 连接已关闭'));
      this.ws = null;
      this.shellLoaded = false;
    });
    proc.once('exit', () => {
      this._rejectAllPending(new Error('CDP 浏览器已退出'));
      this.proc = null;
      this.ws = null;
      this.shellLoaded = false;
    });

    const tree = await this._cdp('Page.getFrameTree', {}, 10_000);
    this.frameId = tree.frameTree.frame.id;
    await this._cdp('Emulation.setDeviceMetricsOverride', {
      width: 794,
      height: 1123,
      deviceScaleFactor: 1,
      mobile: false,
    }, 10_000);
    await this._cdp('Page.setDocumentContent', { frameId: this.frameId, html: shellHtml }, 15_000);
    await this._cdp('Runtime.evaluate', {
      expression: 'document.fonts && document.fonts.ready ? document.fonts.ready.catch(() => {}) : Promise.resolve()',
      awaitPromise: true,
    }, 10_000);
    this.shellLoaded = true;
  }

  runExport(shellHtml, payload, outPath, format, { timeoutMs = 45_000 } = {}) {
    const task = async () => {
      this._clearIdle();
      try {
        await this._ensureReady(shellHtml);
        const evalRes = await this._cdp('Runtime.evaluate', {
          expression: `window.__cvrApplyExportPayload(${JSON.stringify(payload)})`,
          awaitPromise: true,
          returnByValue: true,
        }, timeoutMs);
        if (evalRes?.exceptionDetails) {
          throw new Error(evalRes.exceptionDetails.text || '导出页面脚本执行异常');
        }
        const measuredH = Number(evalRes?.result?.value) || 1123;
        const targetH = payload.autoFit
          ? 1123
          : Math.min(Math.max(1123, Math.round(measuredH)), 1123 * 12);

        let dataB64;
        if (format === 'pdf') {
          const pdfRes = await this._cdp('Page.printToPDF', {
            printBackground: true,
            preferCSSPageSize: true,
            marginTop: 0,
            marginBottom: 0,
            marginLeft: 0,
            marginRight: 0,
          }, timeoutMs);
          dataB64 = pdfRes?.data;
        } else {
          const shotRes = await this._cdp('Page.captureScreenshot', {
            format: 'png',
            captureBeyondViewport: true,
            clip: { x: 0, y: 0, width: 794, height: targetH, scale: 1 },
          }, timeoutMs);
          dataB64 = shotRes?.data;
        }

        if (!dataB64) throw new Error(`CDP ${format.toUpperCase()} 返回空数据`);
        const buf = Buffer.from(dataB64, 'base64');
        if (buf.length < 800) throw new Error(`CDP ${format.toUpperCase()} 输出异常偏小（${buf.length}B）`);
        nodeFs.writeFileSync(outPath, buf);
        this._armIdle();
        return { file: outPath, engine: `${nodePath.basename(this.browserExe)} (cdp)`, bytes: buf.length };
      } catch (err) {
        this.dispose();
        throw err;
      }
    };
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  dispose() {
    this._clearIdle();
    this._rejectAllPending(new Error('CDP Worker 已释放'));
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    const p = this.proc;
    this.proc = null;
    this.shellLoaded = false;
    this.frameId = null;
    if (p) {
      try { p.kill('SIGKILL'); } catch {
        try { p.kill(); } catch { /* ignore */ }
      }
    }
    const dir = this.profileDir;
    this.profileDir = null;
    if (dir) {
      // Windows 下刚 kill 进程可能短暂占用锁文件，先带短重试删除，失败再延迟兜底
      try {
        nodeFs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
      } catch {
        const t = setTimeout(() => {
          try { nodeFs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }); } catch { /* ignore */ }
        }, 600);
        if (typeof t.unref === 'function') t.unref();
      }
    }
  }
}

const cdpWorkers = new Map();
let exitHookInstalled = false;

function getCdpWorker(browserExe) {
  let w = cdpWorkers.get(browserExe);
  if (!w) {
    w = new CdpBrowserWorker(browserExe);
    cdpWorkers.set(browserExe, w);
  }
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => {
      for (const worker of cdpWorkers.values()) worker.dispose();
      cdpWorkers.clear();
    });
  }
  return w;
}

/** 释放所有常驻无头浏览器 Worker（插件卸载 / 进程退出时调用，零残留进程） */
export function disposeBrowserPool() {
  for (const w of cdpWorkers.values()) w.dispose();
  cdpWorkers.clear();
}

/**
 * 通过常驻温热 CDP Worker 导出 PDF（原地 DOM 替换 + Page.printToPDF）。
 */
export function printToPdfWarm(browserExe, shellHtml, payload, outPath, opts = {}) {
  return getCdpWorker(browserExe).runExport(shellHtml, payload, outPath, 'pdf', opts);
}

/**
 * 通过常驻温热 CDP Worker 单趟导出 PNG（原地 DOM 替换 + 高度测量 + 精确 794×H 截图，无需 sharp 二次裁剪）。
 */
export function printToPngWarm(browserExe, shellHtml, payload, outPath, opts = {}) {
  return getCdpWorker(browserExe).runExport(shellHtml, payload, outPath, 'png', opts);
}

/* ==================== 兜底单次 CLI 打印 / 截图（零回归兼容） ==================== */

/**
 * headless 打印 URL 为 PDF。
 * @returns {Promise<{file: string, engine: string}>}
 */
export function printToPdf(browserExe, url, outPath, { timeoutMs = 90_000 } = {}) {
  return new Promise((resolve, reject) => {
    const profileDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'cvr-print-'));
    // 新旧两代 flag 都带上：不认识的会被忽略。--user-data-dir 隔离，避免动用户真实浏览器配置。
    const args = [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--disable-extensions',
      `--user-data-dir=${profileDir}`,
      '--no-pdf-header-footer',
      '--print-to-pdf-no-header',
      `--print-to-pdf=${outPath}`,
      '--virtual-time-budget=10000',
      url,
    ];
    let child;
    try {
      child = spawn(browserExe, args, { stdio: 'ignore', windowsHide: true });
    } catch (error) {
      try { nodeFs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 忽略 */ }
      reject(new Error('PDF 渲染超时（90s）'));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      try { nodeFs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      try { nodeFs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
      const ok = nodeFs.existsSync(outPath) && nodeFs.statSync(outPath).size > 800;
      if (ok) resolve({ file: outPath, engine: nodePath.basename(browserExe) });
      else reject(new Error(`PDF 生成失败（浏览器退出码 ${code}）— 可尝试在设置里指定浏览器路径`));
    });
  });
}

/** 无头测量页面对齐 1123px 后的真实总高度（供多页 PNG 完整长图导出） */
function measurePngHeight(browserExe, url, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const profileDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'cvr-png-m-'));
    const args = [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--disable-extensions',
      `--user-data-dir=${profileDir}`,
      '--force-device-scale-factor=1',
      '--window-size=794,1123',
      '--virtual-time-budget=8000',
      '--dump-dom',
      url,
    ];
    let out = '';
    let child;
    try {
      child = spawn(browserExe, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      try { nodeFs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
      resolve(1123);
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(1123); }, timeoutMs);
    child.stdout?.on('data', (d) => { if (out.length < 256_000) out += d.toString('utf8'); });
    child.on('error', () => {
      clearTimeout(timer);
      try { nodeFs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
      resolve(1123);
    });
    child.on('exit', () => {
      clearTimeout(timer);
      try { nodeFs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
      const m = out.match(/data-cvr-height="(\d+)"/i);
      const h = m ? Number(m[1]) : 1123;
      resolve(Number.isFinite(h) && h >= 1123 ? Math.min(h, 1123 * 12) : 1123);
    });
  });
}

/**
 * headless 截图 URL 为 PNG（不依赖内置浏览器插件）。
 * @returns {Promise<{file: string, engine: string}>}
 */
export async function printToPng(browserExe, url, outPath, { timeoutMs = 90_000, autoOnePage = false } = {}) {
  const targetH = autoOnePage ? 1123 : await measurePngHeight(browserExe, url, Math.min(timeoutMs, 30_000));
  return new Promise((resolve, reject) => {
    const profileDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'cvr-png-'));
    const args = [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--disable-extensions',
      '--hide-scrollbars',
      `--user-data-dir=${profileDir}`,
      '--force-device-scale-factor=1',
      `--window-size=794,${targetH}`,
      '--virtual-time-budget=10000',
      `--screenshot=${outPath}`,
      url,
    ];
    let child;
    try {
      child = spawn(browserExe, args, { stdio: 'ignore', windowsHide: true });
    } catch (error) {
      try { nodeFs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 忽略 */ }
      reject(new Error('PNG 渲染超时（90s）'));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      try { nodeFs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      try { nodeFs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
      const ok = nodeFs.existsSync(outPath) && nodeFs.statSync(outPath).size > 800;
      if (ok) resolve({ file: outPath, engine: nodePath.basename(browserExe) });
      else reject(new Error(`PNG 生成失败（浏览器退出码 ${code}）— 可尝试在设置里指定浏览器路径`));
    });
  });
}

/** 供 PNG 截图的净版预览 URL */
export function previewUrl(origin, id, { print = false } = {}) {
  return `${origin.replace(/\/$/, '')}/resume/api/preview/${id}${print ? '?print=1' : ''}`;
}
