// 在真的 Windows 上把 Claudio.exe 跑两遍：
//   第一遍：启动 → Edge 窗口连上 → 聊天和搜歌 → 更新掉自己 → 关窗口后退出
//   第二遍：打开的是换上来的新文件，旧的已经删掉
//   node desktop/smoke.js dist/Claudio.exe
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-smoke-'));
const data = path.join(root, 'data');
const logFile = path.join(data, 'claudio.log');
const base = 'http://127.0.0.1:8787';
const exe = path.join(root, '下载 目录', 'Claudio.exe');
fs.mkdirSync(path.dirname(exe));
fs.copyFileSync(process.argv[2], exe);

// 冒充 GitHub。「新版」是同一个 exe 末尾多几个字节：照样能跑，但认得出来
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const newExe = Buffer.concat([fs.readFileSync(exe), Buffer.from('new version')]);
let newest = 'v999.0.0';
const github = http.createServer((req, res) => {
  if (req.url === '/Claudio.exe') return res.end(newExe);
  res.end(JSON.stringify({ tag_name: newest, assets: [{
    name: 'Claudio.exe', digest: `sha256:${sha256(newExe)}`, browser_download_url: `http://${req.headers.host}/Claudio.exe`,
  }] }));
}).listen(0, '127.0.0.1');
await once(github, 'listening');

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
const chat = async message => (await request('/api/chat', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }),
})).json();
const health = async () => (await request('/api/health')).json();
// 相当于点「检查更新」，等到有结果
const checkUpdate = async () => {
  await request('/api/update', { method: 'POST' });
  return waitFor('the update check', async () => {
    const s = await (await request('/api/update')).json();
    return !['checking', 'downloading'].includes(s.phase) && s;
  }, 60_000);
};
const started = Date.now();
const ok = text => console.log(`ok   ${text}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);

let proc;
async function open() {
  proc = spawn(exe, [], {
    env: { ...process.env, CLAUDIO_DATA_DIR: data, CLAUDIO_UPDATE_URL: `http://127.0.0.1:${github.address().port}/latest` },
    stdio: 'ignore',
  });
  proc.exited = once(proc, 'exit');
  assert.equal((await waitFor('the server', health, 60_000)).app, 'claudio');
  await waitFor('an Edge window', async () => await powershell(`(${EDGE} | Measure-Object).Count`) !== '0', 30_000);
}

async function closeWindow() {
  // 有 Edge 进程不等于页面连上了。没连上就关，程序会以为 Edge 还在慢慢打开，要等 90 秒
  await waitFor('the page to connect', async () => (await health()).windows > 0, 60_000);
  await sleep(2000); // 问 health 也会让它多等一会儿；它每秒看一次，看到窗口还连着就恢复正常
  await powershell(`${EDGE} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);
  assert.equal(await Promise.race([proc.exited.then(([c]) => c), sleep(30_000).then(() => 'still running')]), 0);
}

try {
  await open();
  assert.match(await (await request('/')).text(), /<title>Claudio<\/title>/);
  assert.ok(fs.existsSync(path.join(data, 'user', 'taste.md')));
  ok('server is up, page is served, user files are created');

  // 页面加载完会注册 service worker，资料目录里就有它的文件
  await waitFor('the page to load in Edge', () => fs.readdirSync(path.join(data, 'browser'), { recursive: true })
    .some(f => /Service Worker.(ScriptCache|CacheStorage)/.test(f)), 60_000);
  assert.match(await powershell(`(${EDGE}).CommandLine -join ' '`), /--app=http:\/\/localhost:8787\//);
  ok('Edge opened the page, at localhost: YouTube refuses many songs at an IP address');

  assert.match((await chat('你好')).error ?? '', /找不到 Claude Code/);
  ok('a missing Claude Code is explained');

  // 开着的时候用 winget 装上：不用重启就能找到。放个别的小程序冒充，它当然不会回话，但说明找到并运行了
  const winget = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages', 'Anthropic.ClaudeCode_smoke');
  fs.mkdirSync(winget, { recursive: true });
  try {
    fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'hostname.exe'), path.join(winget, 'claude.exe'));
    assert.match((await chat('你好')).error ?? '', /^claude exited/);
  } finally {
    fs.rmSync(winget, { recursive: true, force: true });
  }
  ok('a Claude Code installed by winget meanwhile is found');

  // 真的网易云，海外机器可能连不上，所以只看不判
  const song = await chat('搜歌 晴天');
  console.log(`info NetEase: ${song.error ?? `${song.hits.length} hits, first: ${song.hits[0]?.name}`}`);
  const lyrics = async track => {
    const l = await request(`/api/lyrics?${new URLSearchParams(track)}`, { signal: AbortSignal.timeout(15_000) })
      .then(r => r.json()).catch(e => ({ error: e.message }));
    return l.error ?? `${l.lines.length} lines, synced: ${l.synced}`;
  };
  const hit = song.hits?.[0];
  if (hit) console.log(`info lyrics by NetEase id: ${await lyrics({ source: 'ncm', id: hit.id })}`);
  // Spotify 上的写法：英文歌手名、繁体歌名
  for (const [name, artist, duration] of [['晴天', 'Jay Chou', 269_000], ['告白氣球', 'Jay Chou', 215_000], ['Yellow', 'Coldplay', 266_000]]) {
    console.log(`info lyrics for Spotify's ${name} / ${artist}: ${await lyrics({ source: 'spotify', id: name, name, artist, duration })}`);
  }

  await waitFor('the update', async () => /999\.0\.0 已装好/.test((await health()).notice), 60_000);
  assert.equal(sha256(fs.readFileSync(exe)), sha256(newExe));
  ok('replaced itself while running');
  assert.deepEqual(await checkUpdate(), { phase: 'installed', version: '999.0.0' });
  ok('checking by hand says the new version is waiting');

  await closeWindow();
  ok('quits after the window is closed');

  newest = 'v0.0.1';
  await open();
  await waitFor('the old exe to be removed', () => !fs.existsSync(`${exe}.old`), 20_000);
  assert.deepEqual(fs.readdirSync(path.dirname(exe)), ['Claudio.exe']);
  assert.equal((await health()).notice, null);
  ok('the new exe starts and removes the old one');
  assert.deepEqual(await checkUpdate(), { phase: 'latest' });
  ok('checking by hand says it is up to date');

  await closeWindow();
  ok('quits again');
} catch (e) {
  console.error(e);
  console.error(`Claudio.exe ${proc.exitCode ?? proc.signalCode ?? 'is still running'}`);
  console.error('---- claudio.log ----');
  console.error(fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '(no log)');
  proc.kill();
  process.exitCode = 1;
}
github.closeAllConnections();
github.close();
