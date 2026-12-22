// 把 exe 里带的只读资源（public / prompts / user 示例）解到 <data>/app/<内容哈希>/
import fs from 'node:fs';
import path from 'node:path';
import sea from 'node:sea';

export const MANIFEST = 'manifest.json';

export function unpackAssets(data, { getAsset = sea.getRawAsset } = {}) {
  const { hash, files } = JSON.parse(Buffer.from(getAsset(MANIFEST)).toString());
  const base = path.join(data, 'app');
  const root = path.join(base, hash);

  if (!files.every(f => fs.existsSync(path.join(root, f)))) {
    // 先解到临时目录再改名：半路被杀、或者两个实例同时解包，都不会留下残缺的目录
    const tmp = path.join(base, `.${hash}-${process.pid}`);
    for (const f of files) {
      const to = path.join(tmp, f);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, Buffer.from(getAsset(f)));
    }
    try {
      fs.renameSync(tmp, root);
    } catch {
      // 目录已经在了：另一个实例刚解好，或者里面缺文件。盖一遍，两种情况都对
      fs.cpSync(tmp, root, { recursive: true });
    }
  }
  return root;
}

// 删掉旧版本的资源。点开头的是正在解包的临时目录，可能属于另一个实例，放过一天以上才算垃圾
export function removeOldAssets(root) {
  const base = path.dirname(root);
  for (const d of fs.readdirSync(base)) {
    const dir = path.join(base, d);
    try {
      if (dir === root) continue;
      if (d.startsWith('.') && Date.now() - fs.statSync(dir).mtimeMs < 86_400_000) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* 下次再清 */ }
  }
}
