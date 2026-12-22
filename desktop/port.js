// 选端口。平时固定 8787（Spotify 的回调地址登记了就不能变）；
// 被别的程序占了才往后找，找到的那个记在 <data>/port 里，以后一直用它。
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const range = (from, n) => Array.from({ length: n }, (_, i) => from + i);
// 第二段是给 Hyper-V / WSL 的：它们会一次保留一大片连续端口
const CANDIDATES = [...range(8787, 10), ...range(18787, 10)];

const portFile = data => path.join(data, 'port');

export function savePort(data, port) {
  fs.writeFileSync(portFile(data), String(port));
}

function candidates(data) {
  let saved = 0;
  try { saved = Number(fs.readFileSync(portFile(data), 'utf8')); } catch { /* 第一次启动 */ }
  const valid = Number.isInteger(saved) && saved > 0 && saved < 65536;
  return [...new Set(valid ? [saved, ...CANDIDATES] : CANDIDATES)];
}

// 'free' / 'busy' / 'denied'（系统不让用，重试也没用）
export async function tryPort(port) {
  const tryHost = host => new Promise(resolve => {
    const s = net.createServer();
    s.once('error', e => resolve(e.code === 'EADDRINUSE' ? 'busy' : 'denied'));
    s.listen(port, host, () => s.close(() => resolve('free')));
  });
  const v4 = await tryHost('127.0.0.1');
  // 窗口开的是 localhost，也可能连到 ::1。那边被别的程序占着就不能用；没有 IPv6 则不要紧
  return v4 === 'free' && await tryHost('::1') === 'busy' ? 'busy' : v4;
}

// 占着端口的是 Claudio 就返回它的 /api/health，否则 null
export function claudioHealth(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 2000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { if (body.length < 10_000) body += d; });
      res.on('close', () => {
        try {
          const h = JSON.parse(body);
          // 0.1.0 没有 app 这一项，靠 tts 认
          resolve(h.ok === true && typeof h.uptime === 'number' && (h.app === 'claudio' || h.tts) ? h : null);
        } catch { resolve(null); }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

export async function waitForClaudio(port, { tries = 10, delayMs = 300 } = {}) {
  for (let i = 0; i < tries; i++) {
    const health = await claudioHealth(port);
    if (health) return health;
    await new Promise(r => setTimeout(r, delayMs));
  }
  return null;
}

// → { port, running }；running = 已经在这个端口上的 Claudio 的 health，没有就是 null
export async function choosePort(data, { ports = candidates(data), retry } = {}) {
  for (const port of ports) {
    const state = await tryPort(port);
    if (state === 'free') return { port, running: null };
    // 连点两下时，另一个实例可能正在启动，还答不了话，多等它一会儿
    if (state === 'busy') {
      const running = await waitForClaudio(port, retry);
      if (running) return { port, running };
      if (await tryPort(port) === 'free') return { port, running: null };
    }
    console.log(`[desktop] port ${port} ${state === 'busy' ? 'is used by another program' : 'is reserved'}`);
  }
  throw new Error('8787 附近的端口都被占用了，Claudio 没法启动');
}
