import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { idleWatch } from '../desktop/idle.js';
import { isNewer, keepUpdated, update } from '../desktop/update.js';

const NEW = Buffer.from('MZ the new version '.repeat(20_000));
const sha = createHash('sha256').update(NEW).digest('hex');

// 冒充 GitHub，外加一个装着旧 exe 的文件夹
async function setup(t, release = {}, { cutAt } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-update-'));
  const home = path.join(root, '下载 目录');
  fs.mkdirSync(home);
  const exe = path.join(home, 'Claudio.exe');
  fs.writeFileSync(exe, 'old');
  const ranges = [];
  const gh = http.createServer((req, res) => {
    const origin = `http://${req.headers.host}`;
    if (req.url === '/latest') {
      return res.end(JSON.stringify({
        tag_name: 'v0.3.0',
        assets: [{ name: 'Claudio.exe', digest: `sha256:${sha}`, browser_download_url: `${origin}/Claudio.exe` }],
        ...release,
      }));
    }
    ranges.push(req.headers.range);
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
    if (from >= NEW.length) return res.writeHead(416).end();
    res.writeHead(from ? 206 : 200, { 'Content-Length': NEW.length - from });
    if (cutAt && !from) return res.write(NEW.subarray(0, cutAt), () => setTimeout(() => res.destroy(), 50));
    res.end(NEW.subarray(from));
  }).listen(0, '127.0.0.1');
  await once(gh, 'listening');
  t.after(() => { gh.closeAllConnections(); gh.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const said = [];
  const latest = `http://127.0.0.1:${gh.address().port}/latest`;
  const run = (opts = {}) => update({ exe, dir: path.join(root, 'update'), current: '0.2.0', latest, notify: s => said.push(s), ...opts });
  return { root, home, exe, latest, ranges, said, run, files: () => fs.readdirSync(home).sort() };
}

test('versions are compared as numbers', () => {
  assert.equal(isNewer('v0.10.0', '0.9.9'), true);
  assert.equal(isNewer('v1.0.0', '0.9.9'), true);
  for (const v of ['v0.2.0', 'v0.1.9', 'v0.3.0-beta', '', 'latest']) assert.equal(isNewer(v, '0.2.0'), false, v);
});

test('a newer release replaces the exe, and the old one is removed the next time', async t => {
  const u = await setup(t);
  assert.equal(await u.run(), '0.3.0');
  assert.ok(fs.readFileSync(u.exe).equals(NEW));
  assert.equal(fs.readFileSync(`${u.exe}.old`, 'utf8'), 'old');
  assert.match(u.said[0], /0\.3\.0 已装好/);
  assert.equal(await u.run({ current: '0.3.0' }), null);
  assert.deepEqual(u.files(), ['Claudio.exe']);
  assert.deepEqual(fs.readdirSync(path.join(u.root, 'update')), []);
});

test('a download that breaks off is continued the next time', async t => {
  const u = await setup(t, {}, { cutAt: 100_000 });
  await assert.rejects(u.run());
  assert.equal(fs.readFileSync(u.exe, 'utf8'), 'old');
  assert.equal(await u.run(), '0.3.0');
  assert.deepEqual(u.ranges, [undefined, 'bytes=100000-']);
  assert.ok(fs.readFileSync(u.exe).equals(NEW));
});

test('a release without a checksum, or a file from another host, is refused', async t => {
  await assert.rejects((await setup(t, { assets: undefined })).run(), /没有带校验值/);
  const elsewhere = await setup(t, { assets: [{ name: 'Claudio.exe', digest: `sha256:${sha}`, browser_download_url: 'http://127.0.0.2:1/Claudio.exe' }] });
  await assert.rejects(elsewhere.run(), /不在 GitHub 上/);
  assert.equal(fs.readFileSync(elsewhere.exe, 'utf8'), 'old');
});

test('a wrong checksum leaves the old exe in place and nothing behind', async t => {
  let u;
  u = await setup(t, { get assets() {
    return [{ name: 'Claudio.exe', digest: `sha256:${'0'.repeat(64)}`, browser_download_url: `${new URL(u.latest).origin}/Claudio.exe` }];
  } });
  await assert.rejects(u.run(), /校验值对不上/);
  assert.equal(fs.readFileSync(u.exe, 'utf8'), 'old');
  assert.deepEqual(u.files(), ['Claudio.exe']);
  assert.deepEqual(fs.readdirSync(path.join(u.root, 'update')), []);
  assert.deepEqual(u.said, []);
});

test('the checksum in the release notes is used when GitHub gives none', async t => {
  let u;
  u = await setup(t, { body: `说明\n\nSHA-256：\`${sha}\``, get assets() {
    return [{ name: 'Claudio.exe', browser_download_url: `${new URL(u.latest).origin}/Claudio.exe` }];
  } });
  assert.equal(await u.run(), '0.3.0');
});

test('when the exe cannot be replaced it stays, and the user is told where to download', async t => {
  const u = await setup(t);
  fs.mkdirSync(`${u.exe}.new`); // 拷不进去
  await assert.rejects(u.run());
  assert.equal(fs.readFileSync(u.exe, 'utf8'), 'old');
  assert.match(u.said[0], /手动下载/);
});

test('a full disk ends the download with the reason, instead of waiting forever', { skip: !fs.existsSync('/dev/full') }, async t => {
  const u = await setup(t);
  fs.mkdirSync(path.join(u.root, 'update'));
  fs.symlinkSync('/dev/full', path.join(u.root, 'update', `${sha}.part`));
  await assert.rejects(u.run(), { code: 'ENOSPC' });
  assert.equal(fs.readFileSync(u.exe, 'utf8'), 'old');
});

test('checking by hand says what happened: installed, still installed, nothing new, failed', async t => {
  const u = await setup(t);
  const start = (opts = {}) => keepUpdated({
    exe: u.exe, dir: path.join(u.root, 'update'), current: '0.2.0', latest: u.latest, notify() {}, onInstalled() { installs++; }, ...opts,
  });
  let installs = 0;
  const seen = new Set();
  const updater = start();
  assert.deepEqual(updater.status(), { phase: 'checking' });
  const first = updater.check();
  assert.equal(updater.check(), first); // 连点几下也只查一次
  const watch = setInterval(() => seen.add(updater.status().phase), 0);
  await first;
  clearInterval(watch);
  assert.ok(seen.has('downloading'));
  assert.deepEqual(updater.status(), { phase: 'installed', version: '0.3.0' });

  await updater.check(); // 还没重开，再查一次不会重新下载，也不会说「已经是最新」
  assert.deepEqual(updater.status(), { phase: 'installed', version: '0.3.0' });
  assert.equal(installs, 1);
  assert.equal(u.ranges.length, 1);

  const fresh = start({ current: '0.3.0' });
  await fresh.check();
  assert.deepEqual(fresh.status(), { phase: 'latest' });

  const offline = start({ latest: 'http://127.0.0.1:1/latest' });
  await offline.check();
  assert.equal(offline.status().phase, 'failed');
  assert.match(offline.status().error, /没查到更新信息/);
});

test('after an update the program quits soon after its window closes', () => {
  let quit = 0;
  let open = true;
  const idle = idleWatch({ connected: () => open, onIdle: () => { quit++; } });
  idle.hurry();
  idle.tick();
  open = false;
  idle.tick();
  idle.tick();
  assert.equal(quit, 0);
  idle.tick();
  assert.equal(quit, 1);
});
