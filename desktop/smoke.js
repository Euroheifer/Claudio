// 在真的 Windows 上把 Claudio.exe 跑一遍：启动 → Edge 窗口连上 → 语音 → 关窗口后退出
//   node desktop/smoke.js dist/Claudio.exe
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-smoke-'));
const logFile = path.join(data, 'claudio.log');
const base = 'http://127.0.0.1:8787';

const powershell = async script => (await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
  { env: { ...process.env, SMOKE_PROFILE: path.join(data, 'browser') } })).stdout.trim();
// 只认用这次的资料目录开的 Edge
const EDGE = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:SMOKE_PROFILE) }`;

async function waitFor(what, fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// 每次都用新连接：两步之间可能隔很久，旧连接已经被服务器关了，用它会报 ECONNRESET
const request = (url, { headers, ...opts } = {}) => fetch(base + url, { ...opts, headers: { ...headers, Connection: 'close' } });
const post = async (url, body) => {
  const r = await request(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};
const started = Date.now();
const ok = text => console.log(`ok   ${text}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);

const exe = spawn(path.resolve(process.argv[2]), [], { env: { ...process.env, CLAUDIO_DATA_DIR: data }, stdio: 'ignore' });
const exited = once(exe, 'exit');
try {
  const health = await waitFor('the server', async () => (await request('/api/health')).json(), 60_000);
  assert.equal(health.tts.engine, 'windows-speech');
  ok('server is up');

  assert.match(await (await request('/')).text(), /<title>Claudio<\/title>/);
  assert.ok(fs.existsSync(path.join(data, 'user', 'taste.md')));
  ok('page is served, user files are created');

  await waitFor('an Edge window', async () => await powershell(`(${EDGE} | Measure-Object).Count`) !== '0', 30_000);
  // 页面加载完会注册 service worker，资料目录里就有它的文件
  await waitFor('the page to load in Edge', () => fs.readdirSync(path.join(data, 'browser'), { recursive: true })
    .some(f => /Service Worker.(ScriptCache|CacheStorage)/.test(f)), 60_000);
  ok('Edge opened the page');

  const english = await post('/api/say', { text: 'Good evening, this is Claudio.' });
  assert.equal(english.status, 200, JSON.stringify(english.body));
  const wav = Buffer.from(await (await request(english.body.url)).arrayBuffer());
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.ok(wav.length > 20_000, `only ${wav.length} bytes of speech`);
  ok(`Windows speech works (${wav.length} bytes)`);

  // 这台机器不一定装了中文语音：要么念出来，要么说清楚缺什么
  const chinese = await post('/api/say', { text: '晚上好，这里是 Claudio。' });
  assert.ok(chinese.body.url || /没有中文语音/.test(chinese.body.error), JSON.stringify(chinese.body));
  ok(`Chinese speech: ${chinese.body.url ? 'works' : 'explains the missing voice'}`);

  const chat = await post('/api/chat', { message: '你好' });
  assert.match(chat.body.error ?? '', /找不到 Claude Code/);
  ok('a missing Claude Code is explained');

  // 真的网易云，海外机器可能连不上，所以只看不判
  const song = await post('/api/chat', { message: '搜歌 晴天' });
  console.log(`info NetEase: ${song.body.error ?? `${song.body.hits.length} hits, first: ${song.body.hits[0]?.name}`}`);

  await powershell(`${EDGE} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);
  // 从没连上过的话要等 90 秒；半分钟内退出，说明窗口真的连上过
  const code = await Promise.race([exited.then(([c]) => c), sleep(30_000).then(() => 'still running')]);
  assert.equal(code, 0);
  ok('quits after the window is closed');
} catch (e) {
  console.error(e);
  console.error(`Claudio.exe ${exe.exitCode ?? exe.signalCode ?? 'is still running'}`);
  console.error('---- claudio.log ----');
  console.error(fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '(no log)');
  exe.kill();
  process.exitCode = 1;
}
