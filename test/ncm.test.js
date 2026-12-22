// 直接调 src/sources/ncm.js 和 src/scheduler.js：数据库放临时目录，网易云包的函数换掉
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-ncm-'));
Object.assign(process.env, { CLAUDIO_DATA_DIR: dir, NCM_COOKIE: 'c', NCM_TIMEOUT_MS: '200' });
delete process.env.SCHEDULER_DISABLED;
const state = await import('../src/state.js');
const db = state.init();
after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const ncm = await import('../src/sources/ncm.js');
const scheduler = await import('../src/scheduler.js');
const { default: nm } = await import('NeteaseCloudMusicApi');

test('网易云: no answer at all is an error after a while', async t => {
  t.mock.method(nm, 'search', () => new Promise(() => {}));
  const hold = setTimeout(() => {}, 5000); // 超时的计时器不拦着进程退出
  await assert.rejects(ncm.search('x'), /太久没有回应/);
  clearTimeout(hold);
});

test('网易云: being offline is not the same as being logged out', async t => {
  const answer = t.mock.method(nm, 'login_status', async () => { throw { status: 502, body: { code: 502, msg: 'offline' } }; });
  await assert.rejects(ncm.status(), /offline/);
  answer.mock.mockImplementation(async () => ({ status: 200, body: { data: { profile: null } } }));
  assert.deepEqual(await ncm.status(), { loggedIn: false });
  answer.mock.mockImplementation(async () => ({ status: 200, body: { data: { profile: { userId: 1, nickname: '小明' } } } }));
  assert.equal((await ncm.status()).profile.nickname, '小明');
});

test('the hourly check leaves 7:00 and 9:00 to the morning shows', t => {
  const at = h => new Date(2026, 4, 4, h, 30).getTime();
  t.after(scheduler.stop);
  for (const [from, next] of [[6, 8], [8, 10], [12, 13], [23, 24]]) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at(from) });
    scheduler.start();
    assert.equal(scheduler.status().ticks['mood-check'].nextFireAt, new Date(2026, 4, 4, next).getTime(), `after ${from}:30`);
    scheduler.stop();
    t.mock.timers.reset();
  }
});

test('the hourly check does not ask Claude while nobody listens', async t => {
  t.after(scheduler.stop);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 4, 4, 12, 30).getTime() });
  process.env.CLAUDE_BIN = path.join(dir, 'no-such-claude'); // 真的去问就会报错
  const asked = [];
  scheduler.start({ onTick: ev => asked.push(ev.kind) });
  const hours = async n => {
    for (let i = 0; i < n; i++) {
      t.mock.timers.tick(3600_000);
      await new Promise(r => setImmediate(r));
    }
  };
  await hours(3);
  assert.deepEqual(asked, []);
  state.addPlay({ song_id: '1', title: 'A' });
  t.mock.timers.tick(3600_000);
  for (let i = 0; i < 200 && !asked.length; i++) await new Promise(r => setImmediate(r));
  assert.deepEqual(asked, ['mood-check']);
});
