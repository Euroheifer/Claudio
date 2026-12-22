// 用 Edge 的「应用模式」当窗口：没有地址栏和标签页，自带 Widevine（Spotify 需要）。
// 找不到 Edge 就用 Chrome，再没有就用默认浏览器。
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const WINDOWS_BROWSERS = [
  { exe: 'msedge.exe', dir: 'Microsoft\\Edge\\Application' },
  { exe: 'chrome.exe', dir: 'Google\\Chrome\\Application' },
];
const MAC_BROWSERS = [
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];
const LINUX_BROWSERS = ['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser'];

const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };

export const systemExe = (name, env = process.env) =>
  path.win32.join(env.SystemRoot || 'C:\\Windows', name);

// 装在别的盘时只有注册表知道
function appPath(exe) {
  for (const hive of ['HKCU', 'HKLM']) {
    try {
      const out = execFileSync(systemExe('System32\\reg.exe'),
        ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`, '/ve'],
        { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      const found = out.match(/REG_(?:EXPAND_)?SZ\s+(.+)/)?.[1].trim().replace(/^"|"$/g, '');
      if (found) return found;
    } catch { /* 没有这一项 */ }
  }
  return null;
}

export function findBrowser({ platform = process.platform, env = process.env, exists = isFile, lookup = appPath } = {}) {
  if (platform === 'win32') {
    const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
    for (const { exe, dir } of WINDOWS_BROWSERS) {
      const found = [...roots.map(r => path.win32.join(r, dir, exe)), lookup(exe)].find(p => p && exists(p));
      if (found) return found;
    }
    return null;
  }
  if (platform === 'darwin') return MAC_BROWSERS.find(p => exists(p)) ?? null;
  const dirs = (env.PATH ?? '').split(':').filter(Boolean);
  return LINUX_BROWSERS.flatMap(name => dirs.map(d => path.posix.join(d, name))).find(p => exists(p)) ?? null;
}

export function windowArgs(url, data) {
  return [
    `--app=${url}`,
    `--user-data-dir=${path.join(data, 'browser')}`,
    '--window-size=1280,860',
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required', // DJ 要能自己开口
    // 最小化以后还得继续报幕、切下一首：别让浏览器给后台窗口降速、休眠
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion,msEdgeSleepingTabs',
  ];
}

function launch(cmd, args) {
  return new Promise((resolve, reject) => {
    const cp = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    cp.once('error', reject);
    cp.once('spawn', () => { cp.unref(); resolve(); });
  });
}

// 网址或本地 html 都行
export function openDefault(target) {
  if (process.platform === 'win32') return launch(systemExe('explorer.exe'), [target]);
  return launch(process.platform === 'darwin' ? 'open' : 'xdg-open', [target]);
}

export async function openWindow(url, data) {
  const browser = findBrowser();
  if (browser) {
    try {
      console.log(`[desktop] window: ${browser}`);
      return await launch(browser, windowArgs(url, data));
    } catch (e) {
      console.error(`[desktop] ${browser} did not start: ${e.message}`);
    }
  }
  console.log('[desktop] window: default browser');
  return openDefault(url);
}
