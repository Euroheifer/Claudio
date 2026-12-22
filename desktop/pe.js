// node.exe → Claudio.exe：塞进 SEA blob、换图标和版本信息、不弹控制台窗口。
// Windows 这边不用 postject：资源段已经要用 resedit 改一遍，再让 postject 改第二遍，它会报重定位表损坏
import { NtExecutable, NtExecutableResource } from 'pe-library';
import { Data, Resource } from 'resedit';

const SUBSYSTEM_GUI = 2;
const RT_RCDATA = 10;
const RT_VERSION = 16;
const LANG = { lang: 1033, codepage: 1200 };

export function windowsExe(nodeExe, { blob, fuse, icon, version }) {
  // Node 的签名改了内容就作废。ignoreCert 读进来，generate() 时证书表会清空，
  // 得到一个干净的未签名程序，而不是「签名已损坏」的
  const exe = NtExecutable.from(nodeExe, { ignoreCert: true });
  const res = NtExecutableResource.from(exe);

  const [group] = Resource.IconGroupEntry.fromEntries(res.entries);
  Resource.IconGroupEntry.replaceIconsForResource(
    res.entries, group.id, group.lang, Data.IconFile.from(icon).icons.map(i => i.data));

  const info = Resource.VersionInfo.createEmpty();
  info.setFileVersion(version, LANG.lang);
  info.setProductVersion(version, LANG.lang);
  info.setStringValues(LANG, {
    ProductName: 'Claudio',
    FileDescription: 'Claudio', // 任务管理器里显示的名字
    InternalName: 'Claudio',
    OriginalFilename: 'Claudio.exe',
  });
  res.entries = res.entries.filter(e => e.type !== RT_VERSION); // 去掉 Node 自己的
  info.outputToResourceEntries(res.entries);

  // Node 启动时按这个名字找 blob
  res.entries.push({ type: RT_RCDATA, id: 'NODE_SEA_BLOB', ...LANG, bin: new Uint8Array(blob).buffer });

  res.outputResource(exe);
  exe.newHeader.optionalHeader.subsystem = SUBSYSTEM_GUI;
  const out = Buffer.from(exe.generate());

  // 熔丝从 0 拨到 1，Node 才会去找 blob
  const at = out.indexOf(`${fuse}:0`);
  if (at < 0) throw new Error('SEA fuse not found in node.exe');
  out[at + fuse.length + 1] = '1'.charCodeAt(0);
  return out;
}
