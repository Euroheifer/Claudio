// npm run build:exe            → dist/Claudio.exe（win-x64，在哪个系统上都能打）
// npm run build:exe -- --host  → dist/claudio，给当前系统用，方便在 Linux 上测同一份代码
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { inject } from 'postject';
import { MANIFEST } from './assets.js';
import { ncmPlugin } from './ncm-plugin.js';
import { windowsExe } from './pe.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(REPO, 'dist');
const WORK = path.join(DIST, 'work');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const { version } = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

async function bundle() {
  const outfile = path.join(WORK, 'claudio.cjs');
  await build({
    entryPoints: [path.join(REPO, 'desktop/launcher.js')],
    outfile,
    bundle: true,
    platform: 'node',
    target: `node${process.versions.node}`,
    format: 'cjs', // Node 22 的 SEA 只认 CommonJS
    plugins: [ncmPlugin],
    loader: { '.txt': 'text' },
    // src/paths.js 只在没有 CLAUDIO_ROOT 时才用 import.meta.url，启动器一定会设
    logOverride: { 'empty-import-meta': 'silent' },
    logLevel: 'warning',
  });
  return outfile;
}

// 只带示例语料：打包的人自己的 user/*.md 是隐私
function assets() {
  const list = dir => fs.readdirSync(path.join(REPO, dir), { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && !e.name.startsWith('.'))
    .map(e => path.relative(REPO, path.join(e.parentPath, e.name)).replaceAll('\\', '/'));
  const files = [...list('public'), ...list('prompts'), ...list('user').filter(f => f.includes('.example.'))].sort();
  const hash = sha256(files.map(f => `${f}:${sha256(fs.readFileSync(path.join(REPO, f)))}\n`).join('')).slice(0, 12);

  const manifest = path.join(WORK, MANIFEST);
  fs.writeFileSync(manifest, JSON.stringify({ hash, files }));
  return { [MANIFEST]: manifest, ...Object.fromEntries(files.map(f => [f, path.join(REPO, f)])) };
}

function seaBlob(main) {
  const output = path.join(WORK, 'claudio.blob');
  const config = path.join(WORK, 'sea-config.json');
  fs.writeFileSync(config, JSON.stringify({
    main,
    output,
    disableExperimentalSEAWarning: true,
    // 这两样和平台绑定，交叉打包不能开
    useSnapshot: false,
    useCodeCache: false,
    assets: assets(),
  }));
  execFileSync(process.execPath, ['--experimental-sea-config', config], { stdio: ['ignore', 'ignore', 'inherit'] });
  return fs.readFileSync(output);
}

// blob 的格式跟 Node 版本走，所以 node.exe 必须和正在跑的 Node 完全同版本
async function windowsNode() {
  const base = `https://nodejs.org/dist/${process.version}`;
  const cache = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'claudio-build');
  const file = path.join(cache, `node-${process.version}-win-x64.exe`);
  const get = async url => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const sums = (await get(`${base}/SHASUMS256.txt`)).toString();
  const expected = sums.match(/^([0-9a-f]{64}) {2}win-x64\/node\.exe$/m)?.[1];
  if (!expected) throw new Error(`no checksum for win-x64/node.exe in ${process.version}`);

  if (!fs.existsSync(file) || sha256(fs.readFileSync(file)) !== expected) {
    console.log(`downloading node.exe ${process.version} ...`);
    const exe = await get(`${base}/win-x64/node.exe`);
    if (sha256(exe) !== expected) throw new Error('node.exe checksum mismatch');
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(file, exe);
  }
  return fs.readFileSync(file);
}

// 当前系统用的那份：postject 能处理 ELF 和 Mach-O
async function hostExe(blob, out) {
  const mac = process.platform === 'darwin';
  fs.copyFileSync(process.execPath, out);
  fs.chmodSync(out, 0o755);
  if (mac) execFileSync('codesign', ['--remove-signature', out]);
  await inject(out, 'NODE_SEA_BLOB', blob, { sentinelFuse: FUSE, machoSegmentName: 'NODE_SEA' });
  if (mac) execFileSync('codesign', ['--sign', '-', out]);
}

const host = process.argv.includes('--host');
const out = path.join(DIST, host ? 'claudio' : 'Claudio.exe');

fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
const blob = seaBlob(await bundle());
if (host) {
  await hostExe(blob, out);
} else {
  const icon = fs.readFileSync(path.join(REPO, 'desktop/icon.ico'));
  fs.writeFileSync(out, windowsExe(await windowsNode(), { blob, fuse: FUSE, icon, version }));
}
console.log(`${path.relative(process.cwd(), out)}  ${(fs.statSync(out).size / 1024 / 1024).toFixed(1)} MB`);
