// YouTube：搜索走 Data API v3，播放由浏览器里的官方 IFrame 播放器负责
import express from 'express';

export const id = 'youtube';
export const label = 'YouTube';
export const router = express.Router();   // 挂在 /api/youtube

export function ready() { return false; }
export async function search(_query, _opts) { return []; }
