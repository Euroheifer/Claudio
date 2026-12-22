// Spotify：PKCE 登录 + 搜索，播放由浏览器里的 Web Playback SDK 负责
import express from 'express';

export const id = 'spotify';
export const label = 'Spotify';
export const router = express.Router();   // 挂在 /api/spotify

export function ready() { return false; }
export async function search(_query, _opts) { return []; }
