// 在临时目录里起一份真实的 Claudio：真 server.js、真 SQLite，
// 只把外部边界换掉：claude CLI、网易云包、系统时钟。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// 和真的一样吐 stream-json：先一段段地写，最后一条 result。
// refuses.json 里的选项它不认识（旧版 claude）；hold 文件在的时候，写到一半停住
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const file = f => path.join(__dirname, f);
const read = (f, or) => { try { return fs.readFileSync(file(f), 'utf8'); } catch { return or; } };
const args = process.argv.slice(2);
fs.appendFileSync(file('calls.jsonl'), JSON.stringify(args) + '\\n');
for (const flag of JSON.parse(read('refuses.json', '[]'))) {
  if (args.includes(flag)) { console.error("error: unknown option '" + flag + "'"); process.exit(1); }
}
fs.copyFileSync(args[args.indexOf('--system-prompt-file') + 1], file('last-system.txt'));
const line = o => console.log(JSON.stringify(o));
process.stdin.resume().on('end', async () => {
  const failure = read('failure.txt', '');
  if (failure) { line({ type: 'result', is_error: true, result: failure }); process.exitCode = 1; return; }
  const reply = read('reply.json');
  line({ type: 'system', subtype: 'init' });
  const half = Math.ceil(reply.length / 2);
  for (const text of [reply.slice(0, half), reply.slice(half)]) {
    line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
    while (fs.existsSync(file('hold'))) await new Promise(r => setTimeout(r, 10));
  }
  line({ type: 'result', is_error: false, result: reply });
});
`;

// 任何关键词都命中一首同名歌；含 "nohit" 的查不到，含 "locked" 的搜得到但没有播放地址（VIP），含 "slow" 的要等一会儿
const fakeNcm = (audioBase, qrDown, lyrics) => `
const unreachable = () => { throw { status: 502, body: { code: 502, msg: 'getaddrinfo ENOTFOUND music.163.com' }, cookie: [] }; };
exports.login_qr_key = async () => ${qrDown} ? unreachable() : { status: 200, body: { data: { unikey: 'k' } } };
exports.login_qr_create = async () => ({ status: 200, body: { data: { qrimg: 'data:image/png;base64,AA==' } } });
exports.login_qr_check = async () => unreachable();
const idOf = s => [...s].reduce((n, c) => (n * 31 + c.codePointAt(0)) % 1000003, 7);
const locked = new Set();
exports.search = async ({ keywords }) => {
  // 真的包失败时 reject 的是普通对象，不是 Error
  if (keywords === 'offline') unreachable();
  if (keywords === 'refused') throw { status: 400, body: { code: -460 }, cookie: [] };
  if (keywords.includes('locked')) locked.add(String(idOf(keywords)));
  await new Promise(r => setTimeout(r, keywords.includes('slow') ? 400 : 50));
  return { status: 200, body: { result: { songs: keywords.includes('nohit') ? [] : [
    { id: idOf(keywords), name: keywords, artists: [{ name: 'Tester' }], duration: 1000 },
  ] } } };
};
exports.song_url_v1 = async ({ id }) => ({ status: 200, body: { data: [{ url: locked.has(id) ? null : ${JSON.stringify(audioBase)} + id }] } });
// 没写的歌就是没有歌词
const lyrics = ${JSON.stringify(lyrics)};
exports.lyric = async ({ id }) => (lyrics[id] === 'offline' ? unreachable() : {
  status: 200, body: { lrc: { lyric: lyrics[id]?.lrc ?? '' }, tlyric: { lyric: lyrics[id]?.tlyric ?? '' } },
});
`;

const CLOCK = `
import fs from 'node:fs';
const Real = Date;
const now = () => {
  try { return Real.parse(fs.readFileSync(new URL('./now.txt', import.meta.url), 'utf8')); }
  catch { return Real.now(); }
};
globalThis.Date = class extends Real {
  constructor(...a) { if (a.length) super(...a); else super(now()); }
  static now() { return now(); }
};
`;

async function freePort() {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
}

// t: node:test 的 TestContext，结束时自动清理。
// onAudio(req, res): 冒充网易云 CDN。
// qrDown: true 时拿不到登录二维码。
// lyrics: 网易云的歌词，{ 歌曲 id: { lrc, tlyric } }；写成 'offline' 就是连不上。
export async function startApp(t, { onAudio = (_q, r) => r.end('audio'), qrDown = false, lyrics = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-test-'));
  for (const f of ['server.js', 'package.json', 'src', 'public', 'prompts', 'user']) {
    fs.cpSync(path.join(REPO, f), path.join(dir, f), { recursive: true });
  }
  const mods = path.join(dir, 'node_modules');
  fs.mkdirSync(path.join(mods, 'NeteaseCloudMusicApi'), { recursive: true });
  for (const m of ['express', 'ws']) {
    fs.symlinkSync(path.join(REPO, 'node_modules', m), path.join(mods, m), 'junction');
  }

  const cdn = http.createServer(onAudio).listen(0, '127.0.0.1');
  await once(cdn, 'listening');
  fs.writeFileSync(path.join(mods, 'NeteaseCloudMusicApi/index.js'),
    fakeNcm(`http://127.0.0.1:${cdn.address().port}/`, qrDown, lyrics));

  const ext = path.join(dir, 'ext');
  fs.mkdirSync(ext);
  fs.writeFileSync(path.join(ext, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(ext, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  fs.writeFileSync(path.join(ext, 'clock.mjs'), CLOCK);

  const port = await freePort();
  const env = { ...process.env, PORT: port, TZ: 'Asia/Singapore', SCHEDULER_DISABLED: '1', CLAUDE_BIN: path.join(ext, 'claude') };
  delete env.NCM_COOKIE;
  const proc = spawn(process.execPath,
    ['--import', pathToFileURL(path.join(ext, 'clock.mjs')).href, 'server.js'],
    { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stderr.on('data', d => { log += d; });
  await new Promise((resolve, reject) => {
    proc.stdout.on('data', d => { log += d; if (log.includes('listening on')) resolve(); });
    proc.on('exit', code => reject(new Error(`server exited ${code}\n${log}`)));
  });

  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGKILL');
      await once(proc, 'exit');
    }
    cdn.closeAllConnections();
    cdn.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const app = {
    base, proc, dir,
    wsUrl: `ws://127.0.0.1:${port}/stream`,
    get: async p => (await fetch(base + p)).json(),
    post: async (p, body = {}) => (await fetch(base + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })).json(),
    setNow: iso => fs.writeFileSync(path.join(ext, 'now.txt'), iso),
    djReplies: obj => fs.writeFileSync(path.join(ext, 'reply.json'),
      JSON.stringify({ say: '', play: [], reason: '', ...obj })),
    djFails: text => fs.writeFileSync(path.join(ext, 'failure.txt'), text),
    djRefuses: flags => fs.writeFileSync(path.join(ext, 'refuses.json'), JSON.stringify(flags)),
    holdDj: on => (on ? fs.writeFileSync(path.join(ext, 'hold'), '') : fs.rmSync(path.join(ext, 'hold'))),
    djCalls: () => fs.readFileSync(path.join(ext, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)),
    lastSystemPrompt: () => fs.readFileSync(path.join(ext, 'last-system.txt'), 'utf8'),
  };
  app.djReplies({ say: '你好' });
  return app;
}

export async function waitFor(fn, what, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 20));
  }
}
