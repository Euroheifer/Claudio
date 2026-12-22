// 桌面启动器的逻辑。Windows 的路径、注册表都是假的，在哪个系统上都能跑
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { MANIFEST, removeOldAssets, unpackAssets } from '../desktop/assets.js';
import { findBrowser, windowArgs } from '../desktop/browser.js';
import { dataDir, timeZone } from '../desktop/env.js';
import { idleWatch } from '../desktop/idle.js';
import { openLog } from '../desktop/log.js';
import { choosePort, savePort } from '../desktop/port.js';
import { installProxy, parseEnv, parseRegistry, proxyFor, systemProxy, toEnv } from '../desktop/proxy.js';
import { notFound, notLoggedIn, resolveClaude } from '../src/claude.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-desktop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return server.address().port;
}

const claudio = health => http.createServer((_q, r) => r.end(JSON.stringify(health)));
const retry = { tries: 1, delayMs: 0 };

// ---- 目录、时区 ----

test('data goes to the per-user folder of each system', () => {
  assert.equal(dataDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\小明\\AppData\\Local' }, home: '' }),
    'C:\\Users\\小明\\AppData\\Local\\Claudio');
  assert.equal(dataDir({ platform: 'win32', env: {}, home: 'C:\\Users\\a' }), 'C:\\Users\\a\\AppData\\Local\\Claudio');
  assert.equal(dataDir({ platform: 'darwin', env: {}, home: '/Users/a' }), '/Users/a/Library/Application Support/Claudio');
  assert.equal(dataDir({ platform: 'linux', env: {}, home: '/home/a' }), '/home/a/.local/share/claudio');
});

test('a time zone Intl cannot use is never passed on', () => {
  assert.equal(timeZone(['Asia/Shanghai', 'UTC']), 'Asia/Shanghai');
  assert.equal(timeZone(['CST-8', 'Asia/Shanghai']), 'Asia/Shanghai');
  assert.equal(timeZone([undefined, 'Etc/Unknown']), 'UTC');
});

test('assets are unpacked once per version, repaired when incomplete, and old versions removed', t => {
  const data = tempDir(t);
  const pack = (hash, text) => name => Buffer.from(
    name === MANIFEST ? JSON.stringify({ hash, files: ['public/a.txt', 'b.txt'] }) : text);
  const v1 = unpackAssets(data, { getAsset: pack('v1', 'one') });
  assert.equal(fs.readFileSync(path.join(v1, 'public/a.txt'), 'utf8'), 'one');

  fs.rmSync(path.join(v1, 'b.txt'));
  assert.equal(unpackAssets(data, { getAsset: pack('v1', 'one') }), v1);
  assert.equal(fs.readFileSync(path.join(v1, 'b.txt'), 'utf8'), 'one');

  const v2 = unpackAssets(data, { getAsset: pack('v2', 'two') });
  removeOldAssets(v2);
  assert.equal(fs.existsSync(v1), false);
  assert.equal(fs.readFileSync(path.join(v2, 'b.txt'), 'utf8'), 'two');
});

test('the log keeps at most one old file and never throws', t => {
  const file = path.join(tempDir(t), 'claudio.log');
  const log = openLog(file, 100);
  for (let i = 0; i < 50; i++) log.write(`line ${i} `.padEnd(20, '.'));
  assert.ok(fs.statSync(file).size <= 100);
  assert.ok(fs.statSync(`${file}.old`).size <= 100);
  assert.match(fs.readFileSync(file, 'utf8'), /line 49/);
  openLog(path.join(file, 'not-a-folder', 'x.log')).write('nowhere to go');
});

// ---- 端口 ----

test('a free port is used as is', async t => {
  const s = net.createServer();
  const port = await listen(t, s);
  s.close();
  await once(s, 'close');
  assert.deepEqual(await choosePort(tempDir(t), { ports: [port], retry }), { port, running: null });
});

test('a running Claudio is recognised, any other program is skipped', async t => {
  const other = await listen(t, claudio({ ok: true }));
  const silent = await listen(t, net.createServer(s => s.end('hi')));
  const ours = await listen(t, claudio({ ok: true, uptime: 9, app: 'claudio' }));
  const { port, running } = await choosePort(tempDir(t), { ports: [other, silent, ours], retry });
  assert.equal(port, ours);
  assert.equal(running.uptime, 9);
  await assert.rejects(choosePort(tempDir(t), { ports: [other], retry }), /端口/);
});

test('a port that another program uses at ::1 is skipped, because the window opens localhost', async t => {
  const other = net.createServer(s => s.end('hi'));
  other.listen(0, '::1');
  try { await once(other, 'listening'); } catch { return t.skip('no IPv6 here'); }
  t.after(() => other.close());
  await assert.rejects(choosePort(tempDir(t), { ports: [other.address().port], retry }), /端口/);
});

test('the port that worked last time comes first', async t => {
  const data = tempDir(t);
  const port = await listen(t, claudio({ ok: true, uptime: 9, tts: { engine: 'none' } }));
  savePort(data, port);
  assert.equal((await choosePort(data, { retry })).port, port);
});

// ---- 退出 ----

test('quits only after the last window has been gone for a while', () => {
  let connected = false;
  let quit = 0;
  const idle = idleWatch({ connected: () => connected, onIdle: () => { quit++; }, idleTicks: 3, openTicks: 10 });
  const tick = n => { for (let i = 0; i < n; i++) idle.tick(); };

  tick(9);
  assert.equal(quit, 0, 'a slow browser gets time to open');
  connected = true;
  tick(100);
  connected = false; // 刷新页面
  tick(2);
  connected = true;
  tick(1);
  connected = false;
  tick(2);
  assert.equal(quit, 0);
  idle.expectWindow(); // 第二次双击
  tick(9);
  assert.equal(quit, 0);
  tick(1);
  assert.equal(quit, 1);
});

// ---- 浏览器 ----

const WIN = {
  'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files',
  LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', APPDATA: 'C:\\Users\\a\\AppData\\Roaming', USERPROFILE: 'C:\\Users\\a',
};
const only = (...files) => p => files.includes(p);

test('Edge wins over Chrome wherever it is installed; the registry is the last resort', () => {
  const find = (exists, lookup = () => null) => findBrowser({ platform: 'win32', env: WIN, exists, lookup });
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const chrome = 'C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
  assert.equal(find(only(chrome, edge)), edge);
  assert.equal(find(only(chrome)), chrome);
  assert.equal(find(only(chrome, 'D:\\Edge\\msedge.exe'), exe => (exe === 'msedge.exe' ? 'D:\\Edge\\msedge.exe' : null)),
    'D:\\Edge\\msedge.exe');
  assert.equal(find(only()), null);
});

test('the window opens the app with its own profile', () => {
  const args = windowArgs('http://127.0.0.1:8787/', '/data');
  assert.ok(args.includes('--app=http://127.0.0.1:8787/'));
  assert.ok(args.includes(`--user-data-dir=${path.join('/data', 'browser')}`));
  assert.ok(args.includes('--autoplay-policy=no-user-gesture-required'));
});

// ---- 找 claude ----

const NPM = 'C:\\Users\\a\\AppData\\Roaming\\npm';
const shim = target => `@ECHO off\r\nCALL :find_dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n${target}   %*\r\n`;
const findClaude = (bin, files, env = {}, readRegistry = () => '') => resolveClaude(bin, {
  platform: 'win32', env: { ...WIN, ...env }, exists: p => p in files, readText: p => files[p], readRegistry,
  list: dir => [...new Set(Object.keys(files).filter(f => f.startsWith(`${dir}\\`)).map(f => f.slice(dir.length + 1).split('\\')[0]))],
});

test('claude.exe is found on PATH or where the installer puts it', () => {
  assert.deepEqual(findClaude('', { 'D:\\tools\\claude.exe': '' }, { PATH: 'relative;"D:\\tools"' }),
    { file: 'D:\\tools\\claude.exe', args: [] });
  assert.deepEqual(findClaude('', { 'C:\\Users\\a\\.local\\bin\\claude.exe': '' }),
    { file: 'C:\\Users\\a\\.local\\bin\\claude.exe', args: [] });
  assert.equal(findClaude('', {}), null);
});

test('an npm claude.cmd is replaced by what it runs, never handed to cmd.exe', () => {
  const pkg = `${NPM}\\node_modules\\@anthropic-ai\\claude-code`;
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  assert.deepEqual(findClaude('', {
    [`${NPM}\\claude.cmd`]: shim('"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"'),
    [`${pkg}\\bin\\claude.exe`]: '',
  }), { file: `${pkg}\\bin\\claude.exe`, args: [] });
  const viaNode = {
    [`${NPM}\\claude.cmd`]: shim('endLocal & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js"'),
    [`${pkg}\\cli.js`]: '',
  };
  assert.deepEqual(findClaude('', { ...viaNode, [node]: '' }), { file: node, args: [`${pkg}\\cli.js`] });
  assert.equal(findClaude('', viaNode), null, 'no node to run cli.js with');
  assert.equal(findClaude('', { [`${NPM}\\claude.cmd`]: 'something else' }), null);
});

test('the path from Settings may be quoted, and is not replaced by another claude when wrong', () => {
  const files = { 'D:\\我的 工具\\claude.exe': '', 'C:\\Users\\a\\.local\\bin\\claude.exe': '' };
  assert.equal(findClaude('"D:\\我的 工具\\claude.exe"', files).file, 'D:\\我的 工具\\claude.exe');
  assert.equal(findClaude('D:\\gone\\claude.exe', files), null);
});

test('a WinGet install is found without its folder on PATH', () => {
  // 没开开发者模式时 WinGet 建不了 Links 里的链接，只有这个文件夹，后缀随来源变
  const pkgs = 'C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Packages';
  const file = `${pkgs}\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe`;
  assert.deepEqual(findClaude('', { [`${pkgs}\\Other.Tool_x\\claude.exe`]: '', [file]: '' }), { file, args: [] });
  const shared = 'C:\\Program Files\\WinGet\\Packages\\Anthropic.ClaudeCode_x\\claude.exe';
  assert.equal(findClaude('', { [shared]: '' }, { ProgramFiles: 'C:\\Program Files' }).file, shared);
  assert.equal(findClaude('', { [`${pkgs}\\Other.Tool_x\\claude.exe`]: '' }), null);
});

test('fnm and Volta installs are found, though neither has a usable claude on PATH', () => {
  for (const dir of ['C:\\Users\\a\\AppData\\Roaming\\fnm\\aliases\\default',
    'C:\\Users\\a\\AppData\\Local\\Volta\\tools\\image\\packages\\@anthropic-ai\\claude-code']) {
    const file = `${dir}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    assert.equal(findClaude('', {
      [`${dir}\\claude.cmd`]: shim('"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"'), [file]: '',
    })?.file, file);
  }
});

test('the Claude desktop app is never mistaken for Claude Code', () => {
  const alias = 'C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps';
  const cli = 'C:\\Users\\a\\.local\\bin\\claude.exe';
  const files = { [`${alias}\\claude.exe`]: '', [cli]: '' };
  assert.equal(findClaude('', files, { PATH: alias }).file, cli);
  assert.equal(findClaude(`${alias}\\claude.exe`, files), null);
  const app = 'C:\\Users\\a\\AppData\\Local\\AnthropicClaude\\claude.exe';
  assert.equal(findClaude(app, { [app]: '' }), null);
});

test('a PATH changed after Claudio started is read from the registry, only when nothing else works', () => {
  const values = {
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment':
      '\r\nHKEY_LOCAL_MACHINE\\...\\Environment\r\n    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;%NOPE%\\bin\r\n    TOOLS    REG_SZ    D:\\my tools\r\n\r\n',
    'HKCU\\Environment': '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    relative;%tools%\\bin;\r\n\r\n',
  };
  const read = key => values[key] ?? assert.fail(key);
  assert.deepEqual(findClaude('', { 'D:\\my tools\\bin\\claude.exe': '' }, { PATH: 'C:\\old' }, read),
    { file: 'D:\\my tools\\bin\\claude.exe', args: [] });
  assert.equal(findClaude('', {}, {}, read), null);

  const never = () => assert.fail('must not read the registry');
  const cli = 'C:\\Users\\a\\.local\\bin\\claude.exe';
  assert.equal(findClaude('', { [cli]: '' }, {}, never).file, cli);
  assert.equal(findClaude('D:\\gone\\claude.exe', {}, {}, never), null);
});

test('the chat says exactly how to install Claude Code and log in', () => {
  const win = notFound('', 'win32');
  assert.match(win, /^找不到 Claude Code/);
  assert.match(win, /桌面应用/);
  assert.ok(win.includes('\nirm https://claude.ai/install.ps1 | iex\n'), 'the command stands on its own line');
  assert.match(win, /Settings/);
  const mac = notFound('', 'darwin');
  assert.match(mac, /^找不到 Claude Code/);
  assert.ok(mac.includes('\ncurl -fsSL https://claude.ai/install.sh | bash\n'));
  assert.doesNotMatch(mac, /PowerShell|irm/);
  assert.match(notFound('D:\\gone\\claude.exe', 'win32'), /^找不到 Claude Code.*D:\\gone\\claude\.exe/s);

  // claude 不一定在 PATH 里，所以给的是完整路径；单引号里 $ 不会被展开
  assert.ok(notLoggedIn({ file: "C:\\Users\\O'Neil\\claude.exe", args: [] }, 'win32')
    .includes("\n& 'C:\\Users\\O''Neil\\claude.exe'\n"));
  assert.ok(notLoggedIn({ file: 'C:\\node.exe', args: ['C:\\cli.js'] }, 'win32').includes("\n& 'C:\\node.exe' 'C:\\cli.js'\n"));
  assert.match(notLoggedIn({ file: 'claude', args: [] }, 'linux'), /还没登录.*\nclaude\n/s);
});

// ---- 系统代理 ----

const reg = values => `\r\nHKEY_CURRENT_USER\\Software\\...\\Internet Settings\r\n${
  Object.entries(values).map(([k, v]) => `    ${k}    ${k === 'ProxyEnable' ? 'REG_DWORD' : 'REG_SZ'}    ${v}\r\n`).join('')}\r\n`;

test('ProxyServer is understood in both forms, and ignored when switched off', () => {
  const one = parseRegistry(reg({ ProxyEnable: '0x1', ProxyServer: '127.0.0.1:7890' }));
  assert.equal(proxyFor('https://www.googleapis.com/x', one), 'http://127.0.0.1:7890');
  assert.equal(proxyFor('http://example.com', one), 'http://127.0.0.1:7890');

  const split = parseRegistry(reg({ ProxyEnable: '0x1', ProxyServer: 'http=a:1;https=http://b:2;socks=c:3' }));
  assert.equal(proxyFor('http://example.com', split), 'http://a:1');
  assert.equal(proxyFor('https://example.com', split), 'http://b:2');

  const off = parseRegistry(reg({ ProxyEnable: '0x0', ProxyServer: '127.0.0.1:7890', AutoConfigURL: 'http://x/p.pac' }));
  assert.equal(proxyFor('https://example.com', off), null);
  assert.equal(off.pac, 'http://x/p.pac');
  assert.deepEqual(toEnv(off), {});
  assert.equal(proxyFor('https://example.com', parseRegistry('')), null);
});

test('loopback, ProxyOverride and NetEase stay direct', () => {
  const proxy = parseRegistry(reg({
    ProxyEnable: '0x1', ProxyServer: '127.0.0.1:7890', ProxyOverride: '*.corp.cn;10.*;https://only.tls;host.com:8080;<local>',
  }));
  const direct = url => proxyFor(url, proxy) === null;
  for (const url of ['http://127.0.0.1:8787/', 'http://localhost/', 'http://[::1]:1/', 'https://a.corp.cn', 'http://10.1.2.3',
    'https://only.tls', 'http://host.com:8080', 'http://nas/', 'https://music.163.com', 'http://m701.music.126.net/a.mp3']) {
    assert.ok(direct(url), url);
  }
  for (const url of ['https://corp.cn', 'http://110.1.2.3', 'http://only.tls', 'http://host.com', 'https://127.evil.com', 'https://xcorp.cn']) {
    assert.ok(!direct(url), url);
  }
  assert.deepEqual(toEnv(proxy), {
    HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost,127.0.0.1,::1,.corp.cn,host.com:8080,.163.com,.126.net',
  });
});

test('HTTP(S)_PROXY and NO_PROXY win over the system setting', async () => {
  assert.equal(parseEnv({}), null);
  const env = { https_proxy: 'http://e:1', NO_PROXY: 'example.com, .foo.cn' };
  const proxy = await systemProxy({ env, read: () => assert.fail('must not read the registry') })();
  assert.equal(proxyFor('https://a.com', proxy), 'http://e:1');
  assert.equal(proxyFor('http://a.com', proxy), null);
  for (const host of ['example.com', 'www.example.com', 'foo.cn', 'x.foo.cn']) {
    assert.equal(proxyFor(`https://${host}`, proxy), null, host);
  }
});

test('the built-in fetch goes through the proxy, and follows it being switched on and off', async t => {
  const seen = [];
  const origin = await listen(t, http.createServer((_q, r) => r.end('direct')));
  const proxyPort = await listen(t, http.createServer().on('connect', (req, socket) => {
    seen.push(req.url);
    const up = net.connect(origin, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      up.pipe(socket).pipe(up);
    });
    for (const s of [up, socket]) s.on('error', () => {});
    t.after(() => { up.destroy(); socket.destroy(); });
  }));
  const before = getGlobalDispatcher();
  t.after(() => setGlobalDispatcher(before));

  let on = true;
  installProxy(systemProxy({ env: {}, maxAgeMs: 0, read: async () =>
    parseRegistry(reg({ ProxyEnable: on ? '0x1' : '0x0', ProxyServer: `127.0.0.1:${proxyPort}` })) }));
  assert.equal(await (await fetch('http://music.invalid/a')).text(), 'direct');
  assert.deepEqual(seen, ['music.invalid:80']);
  assert.equal(await (await fetch(`http://127.0.0.1:${origin}/`)).text(), 'direct');
  assert.equal(seen.length, 1, 'loopback bypasses the proxy');
  on = false;
  await assert.rejects(fetch('http://music.invalid/a'));
  assert.equal(seen.length, 1);
});
