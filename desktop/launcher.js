// Claudio.exe 的入口：准备环境 → 在本进程里跑 server.js → 开窗口 → 窗口都关了就退出
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sea from 'node:sea';
import pkg from '../package.json' with { type: 'json' };
import { removeOldAssets, unpackAssets } from './assets.js';
import { openDefault, openWindow } from './browser.js';
import { dataDir, setServerEnv } from './env.js';
import { idleWatch } from './idle.js';
import { redirectConsole } from './log.js';
import { choosePort, savePort, waitForClaudio } from './port.js';
import { installProxy, parseEnv, systemProxy, toEnv } from './proxy.js';
import { keepUpdated } from './update.js';

const data = dataDir();
const logFile = path.join(data, 'claudio.log');
let port = 0;
// 不能用 127.0.0.1：网页开在 IP 地址上时，YouTube 会把很多有版权的歌报成「不允许站外播放」
const url = () => `http://localhost:${port}/`;

async function handOver({ uptime }) {
  console.log(`[desktop] already running on ${port}`);
  // 刚起来几秒的，说明是连点了几下，它自己正要开窗口
  if (uptime > 5) await openWindow(url(), data);
  process.exit(0);
}

// 连点两下 exe 时，抢端口或抢数据库输了
const lostRace = e => e?.code === 'EADDRINUSE' || e?.errcode === 5; // 5 = SQLITE_BUSY

// 双击的程序没有控制台，出错只能开一个网页告诉用户
async function fail(e) {
  const winner = lostRace(e) && await waitForClaudio(port);
  if (winner) return handOver(winner);
  console.error('[desktop] fatal', e);
  const esc = s => String(s).replace(/[&<>]/g, c => `&#${c.charCodeAt(0)};`);
  const file = path.join(os.tmpdir(), 'claudio-error.html');
  try {
    fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><title>Claudio 出错了</title>
<body style="font:16px/1.7 system-ui;max-width:680px;margin:12vh auto;padding:0 24px;background:#12062e;color:#f4ecff">
<h1>Claudio 出错了</h1><p>${esc(e?.message ?? e)}</p>
<p>可以再打开一次试试。还不行的话，日志在：<br><code>${esc(logFile)}</code></p>`);
    await openDefault(file);
  } catch (err) {
    console.error('[desktop] cannot show the error page', err);
  }
  process.exit(1);
}

async function startServer() {
  setServerEnv({ root: unpackAssets(data), data, port });
  // 动态 import：这时环境变量才齐
  const app = await import('../server.js');
  if (!app.server.listening) await once(app.server, 'listening');
  return app;
}

function quitWhenClosed({ server, clients, shutdown }) {
  let pageLoaded = false;
  let triedDefault = false;
  const idle = idleWatch({
    connected: () => clients.size > 0,
    onIdle() {
      if (!pageLoaded && !triedDefault) {
        // 窗口一直没打开（Edge 坏了、被策略拦了），换默认浏览器再试一次
        triedDefault = true;
        idle.expectWindow();
        openDefault(url()).catch(fail);
        return;
      }
      clearInterval(timer);
      shutdown();
    },
  });
  const timer = setInterval(idle.tick, 1000);
  server.on('request', req => {
    // 另一次双击会先来问 /api/health，说明马上有新窗口。
    // Settings 页也会问，但浏览器发的带 Sec-Fetch-Site，不算
    if (req.url === '/api/health' && !req.headers['sec-fetch-site']) idle.expectWindow();
    else pageLoaded = true;
  });
  return idle;
}

async function main() {
  fs.mkdirSync(data, { recursive: true });
  // claude 会读当前目录里的配置，别让它读到 exe 所在的「下载」文件夹
  process.chdir(data);

  const chosen = await choosePort(data);
  port = chosen.port;
  if (chosen.running) return handOver(chosen.running);

  const proxy = systemProxy();
  installProxy(proxy);
  await proxy();

  const app = await startServer();
  savePort(data, port);
  removeOldAssets(process.env.CLAUDIO_ROOT);
  if (!parseEnv(process.env)) {
    const { setExtraEnv } = await import('../src/claude.js');
    setExtraEnv(async () => toEnv(await proxy()));
  }
  const idle = quitWhenClosed(app);
  await openWindow(url(), data);
  if (process.platform === 'win32' && sea.isSea()) {
    app.setUpdater(keepUpdated({
      exe: process.execPath,
      dir: path.join(data, 'update'),
      current: pkg.version,
      latest: process.env.CLAUDIO_UPDATE_URL, // 只给 smoke.js 用
      notify: app.setNotice,
      onInstalled: idle.hurry, // 关掉窗口马上再打开，也要是新版
    }));
  }
}

redirectConsole(logFile);
process.on('uncaughtException', fail);
main().catch(fail);
