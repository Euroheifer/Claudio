// 自动更新：看 GitHub 上最新的 release → 后台下载 → 核对 SHA-256 → 换掉自己，下次打开就是新版。
// Windows 不让覆盖正在运行的 exe，但可以给它改名，所以旧的先挪成 .old，下次启动再删。
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const LATEST = 'https://api.github.com/repos/Euroheifer/Claudio/releases/latest';
const DOWNLOAD_PAGE = 'https://github.com/Euroheifer/Claudio/releases/latest';
const ASSET = 'Claudio.exe';

const numbers = v => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);

export function isNewer(candidate, current) {
  const [a, b] = [numbers(candidate), numbers(current)];
  if (!a || !b) return false;
  const i = a.findIndex((n, k) => n !== b[k]);
  return i >= 0 && a[i] > b[i];
}

async function get(url, headers = {}, signal) {
  const res = await fetch(url, { signal, headers: { 'User-Agent': 'Claudio', ...headers } });
  if (!res.ok && res.status !== 416) throw new Error(`${new URL(url).host} ${res.status}`);
  return res;
}

// → { version, url, sha256 }，没有更新的就返回 null
export async function findUpdate(current, latest = LATEST) {
  const release = await (await get(latest, { Accept: 'application/vnd.github+json' }, AbortSignal.timeout(20_000))).json();
  if (!isNewer(release.tag_name ?? '', current)) return null;
  const asset = release.assets?.find(a => a.name === ASSET);
  // GitHub 会给每个附件算 digest；打包流程也把它写进了说明里
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? '')?.[1]
    ?? /SHA-256[^0-9a-f]*([0-9a-f]{64})/.exec(release.body ?? '')?.[1];
  if (!asset || !sha256) throw new Error(`${release.tag_name} 没有带校验值的 ${ASSET}`);
  const from = new URL(asset.browser_download_url);
  if (from.origin !== (latest === LATEST ? 'https://github.com' : new URL(latest).origin)) {
    throw new Error(`附件不在 GitHub 上：${from.origin}`);
  }
  return { version: release.tag_name.replace(/^v/, ''), url: from.href, sha256 };
}

const sizeOf = file => { try { return fs.statSync(file).size; } catch { return 0; } };

async function hashOf(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// 下到一半关掉了，下次接着下
export async function download({ url, sha256 }, dir, onPercent = () => {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sha256}.part`);
  for (const f of fs.readdirSync(dir)) if (path.join(dir, f) !== file) fs.rmSync(path.join(dir, f), { force: true });

  const have = sizeOf(file);
  const res = await get(url, have ? { Range: `bytes=${have}-` } : {});
  if (res.status !== 416) { // 416 = 已经下完了
    const out = fs.createWriteStream(file, { flags: res.status === 206 ? 'a' : 'w' });
    await once(out, 'open');
    let done = res.status === 206 ? have : 0;
    const total = done + Number(res.headers.get('content-length'));
    try {
      for await (const chunk of res.body) {
        if (!out.write(chunk)) await once(out, 'drain');
        done += chunk.length;
        if (total) onPercent(Math.min(100, Math.floor(done / total * 100)));
      }
    } finally {
      out.end();
      await once(out, 'close');
    }
  } else await res.body?.cancel();
  if (await hashOf(file) !== sha256) {
    fs.rmSync(file, { force: true });
    throw new Error('下载的文件和校验值对不上，已丢弃');
  }
  return file;
}

// 任何一步失败，原来的 exe 都还在原来的位置
export function replaceExe(exe, file) {
  const fresh = `${exe}.new`;
  const old = `${exe}.old`;
  try {
    fs.copyFileSync(file, fresh); // 先拷到同一个文件夹，后面改名才是一步到位
    fs.rmSync(old, { force: true });
    fs.renameSync(exe, old);
    try {
      fs.renameSync(fresh, exe);
    } catch (e) {
      fs.renameSync(old, exe);
      throw e;
    }
  } catch (e) {
    fs.rmSync(fresh, { force: true });
    throw e;
  }
}

export function removeOldExe(exe) {
  try { fs.rmSync(`${exe}.old`, { force: true }); } catch { /* 旧的还没退干净，下次再删 */ }
}

// → 换好的版本号，没有更新就是 null。notify：要告诉用户的话
export async function update({ exe, dir, current, latest, notify, onDownload = () => {} }) {
  removeOldExe(exe);
  const found = await findUpdate(current, latest);
  if (!found) return null;
  console.log(`[update] ${current} -> ${found.version}, downloading`);
  onDownload(found.version, 0);
  const file = await download(found, dir, percent => onDownload(found.version, percent));
  try {
    replaceExe(exe, file);
  } catch (e) {
    e.forUser = `有新版本 ${found.version}，但没法替换 ${exe}（${e.code ?? e.message}）。请到 ${DOWNLOAD_PAGE} 手动下载`;
    notify(e.forUser);
    throw e;
  }
  fs.rmSync(file, { force: true });
  console.log(`[update] ${found.version} is in place`);
  notify(`新版本 ${found.version} 已装好，关掉窗口再打开就能用`);
  return found.version;
}

// 启动时查一次，之后每 6 小时一次，设置页的按钮随时可以再查。
// 自己查的时候失败了不打扰用户，记在日志里，下次再试；status() 给设置页看
export function keepUpdated({ onInstalled, current, ...opts }, everyMs = 6 * 3600_000) {
  let installed = null;
  let status = { phase: 'checking' };
  let running = null;
  const run = async () => {
    status = { phase: 'checking' };
    try {
      const version = await update({
        ...opts, current: installed ?? current,
        onDownload: (version, percent) => { status = { phase: 'downloading', version, percent }; },
      });
      if (version) {
        installed = version;
        onInstalled();
      }
      status = installed ? { phase: 'installed', version: installed } : { phase: 'latest' };
    } catch (e) {
      const cause = e.cause ? ` (${e.cause.code ?? e.cause.message})` : '';
      console.error(`[update] ${e.message}${cause}`);
      const what = status.phase === 'downloading' ? `新版本 ${status.version} 没下载完` : '没查到更新信息';
      status = { phase: 'failed', error: e.forUser ?? `${what}：${e.message}${cause}` };
    }
  };
  const check = () => running ??= run().finally(() => { running = null; });
  setInterval(check, everyMs).unref();
  check();
  return { check, status: () => status };
}
