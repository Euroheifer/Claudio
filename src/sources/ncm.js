// NeteaseCloudMusicApi 包装
// - 直接 in-process 调用包导出的函数（不跑独立服务）
// - Cookie 优先级：SQLite prefs.ncm_cookie > 环境变量 NCM_COOKIE
//   登录拿到的 cookie 落库，重启不丢
//
// 公开函数：
//   search / songUrl / lyric
//   loginQrKey / loginQrCreate / loginQrCheck / loginStatus / logout
//   getCookie / setCookie / clearCookie / status

import nm from 'NeteaseCloudMusicApi';
import * as state from '../state.js';

export const id = 'ncm';
export const label = '网易云';
export const ready = () => true; // 不登录也能搜

const ENV_COOKIE = process.env.NCM_COOKIE || '';
const TIMEOUT = Number(process.env.NCM_TIMEOUT_MS) || 15_000; // 环境变量只给测试用

export function getCookie() {
  return state.getPref('ncm_cookie') || ENV_COOKIE || '';
}

export function setCookie(cookie) {
  state.setPref('ncm_cookie', cookie);
}

export function clearCookie() {
  state.setPref('ncm_cookie', null);
}

// 包失败时 reject 的是 { status, body: { code, msg } }，不是 Error；
// 统一转成 Error，调用方才拿得到 e.message
async function callAnon(fn, params = {}) {
  try {
    // 包自己没有超时；一首歌一直没回音，整份歌单都出不来
    return await Promise.race([fn(params), new Promise((_, reject) => {
      setTimeout(() => reject(new Error('网易云太久没有回应')), TIMEOUT).unref();
    })]);
  } catch (e) {
    if (e instanceof Error) throw e;
    const { msg, message, code } = e?.body ?? {};
    throw new Error(msg || message || `网易云返回错误 ${code ?? e?.status ?? '?'}`);
  }
}

// 登录后的调用带上 cookie；登录流程本身用 callAnon
function call(fn, params = {}) {
  const cookie = getCookie();
  return callAnon(fn, { ...params, ...(cookie ? { cookie } : {}) });
}

export async function status() {
  const cookie = getCookie();
  if (!cookie) return { loggedIn: false };
  const r = await callAnon(nm.login_status, { cookie });
  const profile = r.body?.data?.profile ?? r.body?.profile ?? null;
  if (!profile?.userId) return { loggedIn: false };
  return {
    loggedIn: true,
    profile: {
      userId: profile.userId,
      nickname: profile.nickname,
      avatarUrl: profile.avatarUrl,
    },
  };
}

// ---- login (QR) ----

export async function loginQrKey() {
  const r = await callAnon(nm.login_qr_key, {});
  return { unikey: r.body?.data?.unikey ?? null };
}

export async function loginQrCreate(key) {
  const r = await callAnon(nm.login_qr_create, { key, qrimg: true });
  return {
    qrimg: r.body?.data?.qrimg ?? null,
  };
}

// 返回 { code, message, cookie? }
// code: 800 过期 / 801 等待扫码 / 802 等待确认 / 803 登录成功
export async function loginQrCheck(key) {
  const r = await callAnon(nm.login_qr_check, { key });
  return {
    code: r.body?.code ?? null,
    message: r.body?.message ?? '',
    cookie: r.body?.code === 803 ? (r.body?.cookie ?? null) : null,
  };
}

export async function logout() {
  const cookie = getCookie();
  if (cookie) {
    try { await callAnon(nm.logout, { cookie }); } catch { /* best effort */ }
  }
  clearCookie();
}

// ---- 业务 API ----

export async function search(keywords, { limit = 10 } = {}) {
  const r = await call(nm.search, { keywords, limit });
  if (r.status !== 200) throw new Error(`ncm.search status ${r.status}`);
  const songs = r.body?.result?.songs ?? [];
  return songs.map(s => ({
    source: id,
    id: s.id,
    name: s.name,
    artists: (s.artists ?? []).map(a => a.name),
    album: s.album?.name ?? null,
    duration: s.duration ?? null,
  }));
}

export async function songUrl(songId, { level = 'standard' } = {}) {
  const r = await call(nm.song_url_v1, { id: String(songId), level });
  if (r.status !== 200) throw new Error(`ncm.song_url status ${r.status}`);
  const d = r.body?.data?.[0];
  return {
    id: songId,
    url: d?.url ?? null,
    br: d?.br ?? 0,
    size: d?.size ?? 0,
    type: d?.type ?? null,
    level: d?.level ?? null,
    locked: !d?.url,
  };
}

export async function lyric(songId) {
  const r = await call(nm.lyric, { id: String(songId) });
  if (r.status !== 200) throw new Error(`ncm.lyric status ${r.status}`);
  return {
    lrc: r.body?.lrc?.lyric ?? '',
    tlyric: r.body?.tlyric?.lyric ?? '',
  };
}
