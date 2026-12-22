// 本地日期 YYYY-MM-DD（按 process.env.TZ）。不要用 toISOString()，那是 UTC 日期。
export function localDay(d = new Date()) {
  return d.toLocaleDateString('sv-SE');
}
