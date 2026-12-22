// 挡住别的网站和局域网里的别人。看对端地址挡局域网，看 Host 挡 DNS rebinding，看 Origin 挡别的网站
const LOOPBACK = /^(::1|(::ffff:)?127\.[\d.]+)$/;
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export const localHost = req => LOOPBACK_HOST.test(req.headers.host ?? '');
export const isLocal = req => LOOPBACK.test(req.socket.remoteAddress) && localHost(req);

// 浏览器发的请求带 Origin；webhook 和命令行不带，放行
export const sameOrigin = ({ headers: { origin, host } }) => !origin || origin === `http://${host}` || origin === `https://${host}`;

// 只监听本机时（exe），Host 也必须是本机
const localOnly = process.env.HOST === '127.0.0.1';
export const allowed = req => sameOrigin(req) && (!localOnly || localHost(req));
