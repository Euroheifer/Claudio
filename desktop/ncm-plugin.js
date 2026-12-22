// NeteaseCloudMusicApi 启动时扫目录、按路径 require，esbuild 看不见这些文件。
// 这里把它们改写成静态的 require。找不到要改的那行就让打包失败，好过做出一个搜不了歌的 exe。
import fs from 'node:fs';
import path from 'node:path';

function swap(source, from, to, file) {
  if (!source.includes(from)) throw new Error(`NeteaseCloudMusicApi changed: "${from}" is not in ${file}`);
  return source.replace(from, () => to);
}

export const ncmPlugin = {
  name: 'ncm',
  setup(build) {
    build.onLoad({ filter: /NeteaseCloudMusicApi[\\/]main\.js$/ }, ({ path: file }) => {
      const mods = fs.readdirSync(path.join(path.dirname(file), 'module')).filter(f => f.endsWith('.js'));
      const table = mods.map(f => `${JSON.stringify(f)}: () => require('./module/${f}')`).join(',\n');
      let s = fs.readFileSync(file, 'utf8');
      s = swap(s, 'fs.readdirSync(modulePath)', 'Object.keys(MODULES)', file);
      s = swap(s, 'require(filePath)', 'MODULES[file]()', file);
      // 独立服务我们不用，不带它就省掉一整套 express 4
      s = swap(s, "Object.assign(module.exports, require('./server'))", '', file);
      s = swap(s, "require('./server')", 'null', file);
      return { contents: `const MODULES = {\n${table}\n};\n${s}`, loader: 'js' };
    });
    build.onLoad({ filter: /NeteaseCloudMusicApi[\\/]util[\\/]index\.js$/ }, ({ path: file }) => ({
      contents: swap(fs.readFileSync(file, 'utf8'),
        "fs.readFileSync(filePath, 'utf-8')", "require('../data/china_ip_ranges.txt')", file),
      loader: 'js',
    }));
  },
};
