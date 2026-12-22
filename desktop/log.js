// GUI 程序没有控制台，stdout 可能是无效句柄，碰一下 process.stdout 就抛错。
// 所以把 console 和 process.stdout/stderr 整个换成写日志文件，写不进去也不能影响程序。
import { Console } from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';

export function openLog(file, maxBytes = 1024 * 1024) {
  let size = 0;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    size = fs.statSync(file).size;
  } catch { /* 还没有日志 */ }

  return new Writable({
    write(chunk, _enc, done) {
      try {
        if (size + chunk.length > maxBytes) {
          fs.renameSync(file, `${file}.old`); // 只留一份旧的，总大小不超过两倍上限
          size = 0;
        }
        fs.appendFileSync(file, chunk);
        size += chunk.length;
      } catch { /* 磁盘满、文件被占用：日志丢了就丢了 */ }
      done();
    },
  });
}

export function redirectConsole(file) {
  const log = openLog(file);
  for (const name of ['stdout', 'stderr']) {
    Object.defineProperty(process, name, { value: log, configurable: true });
  }
  globalThis.console = new Console(log);
}
