// 最后一个窗口关掉就退出。看的是 /stream 上还有没有连接，
// 不看浏览器进程：Edge 会把窗口交给已有进程，自己马上退出。
// 只数「跳了几下」，不比较时钟：笔记本睡一觉醒来，不会被当成没人用了一整晚。
export function idleWatch({ connected, onIdle, idleTicks = 15, openTicks = 90 }) {
  let left = openTicks;
  return {
    // 新版已经装好：窗口一关就尽快退出，好让下次打开的是新版
    hurry() { idleTicks = 3; },
    // 有窗口正要打开（刚启动，或者第二次双击），慢机器上 Edge 要好一会儿
    expectWindow() { left = Math.max(left, openTicks); },
    tick() {
      if (connected()) left = idleTicks;
      else if (--left <= 0) onIdle();
    },
  };
}
