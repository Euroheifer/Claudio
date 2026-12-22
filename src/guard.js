// 挡住别的网站和局域网里的别人。看对端地址挡局域网，看 Host 挡 DNS rebinding，看 Origin 挡别的网站
const LOOPBACK = /^(::1|(::ffff:)?127\.[\d.]+)$/;
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export const localHost = req => LOOPBACK_HOST.test(req.headers.host ?? '');
export const isLocal = req => LOOPBACK.test(req.socket.remoteAddress) && localHost(req);

// 浏览器发的请求带 Origin；webhook 和命令行不带，放行
export const sameOrigin = ({ headers: { origin, host } }) => !origin || origin === `http://${host}` || origin === `https://${host}`;

// <img> 之类的请求不带 Origin，但浏览器会说明是从哪来的。只有 Spotify 登录要跨站跳转
const crossSite = ({ url, headers }) => ['cross-site', 'same-site'].includes(headers['sec-fetch-site'])
  && /^\/(api|stream)\b/.test(url) && !/^\/api\/spotify\/(login|callback)\b/.test(url);

// 局域网里的设备用 IP、机器名、.local 或 .lan 打开。带公网域名的是 DNS rebinding：别人的网站把域名指到了这台电脑
const LAN_HOST = /^([\d.]+|\[[\da-f:.]+\]|[\w-]+|[\w.-]+\.(local|lan))(:\d+)?$/i;
// 只监听本机时（exe），Host 也必须是本机
const localOnly = process.env.HOST === '127.0.0.1';
const knownHost = req => (localOnly ? localHost(req) : LAN_HOST.test(req.headers.host ?? ''));
export const allowed = req => sameOrigin(req) && !crossSite(req) && knownHost(req);
