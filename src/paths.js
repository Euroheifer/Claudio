// 两个根目录：
//   APP_ROOT  只读资源（public / prompts / user 示例）。打包成 exe 后由启动器用 CLAUDIO_ROOT 指过来
//   DATA_DIR  会写的东西（state.db / cache / user 语料）。默认跟代码放一起，exe 里是用户的应用数据目录
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = process.env.CLAUDIO_ROOT
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.CLAUDIO_DATA_DIR || APP_ROOT;
