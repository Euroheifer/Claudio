// 服务端模块一加载就会读环境变量，所以这里的东西必须在 import server.js 之前跑完
import os from 'node:os';
import path from 'node:path';

export function dataDir({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (env.CLAUDIO_DATA_DIR) return env.CLAUDIO_DATA_DIR;
  if (platform === 'win32') {
    return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), 'Claudio');
  }
  if (platform === 'darwin') return path.posix.join(home, 'Library/Application Support/Claudio');
  return path.posix.join(env.XDG_DATA_HOME || path.posix.join(home, '.local/share'), 'claudio');
}

// server.js 默认新加坡时区；桌面版跟系统走。
// 系统时区可能认不出来（Etc/Unknown），TZ 也可能是 CST-8 这种写法，Intl 遇到它们会抛错
export function timeZone(candidates = [process.env.TZ, Intl.DateTimeFormat().resolvedOptions().timeZone]) {
  return candidates.find(tz => {
    try { return Boolean(tz && Intl.DateTimeFormat('en', { timeZone: tz })); } catch { return false; }
  }) ?? 'UTC';
}

export function setServerEnv({ root, data, port }) {
  process.env.CLAUDIO_ROOT = root;
  process.env.CLAUDIO_DATA_DIR = data;
  process.env.HOST = '127.0.0.1'; // 只给本机用，也省得弹防火墙提示
  process.env.PORT = String(port);
  process.env.TZ = timeZone();
}
