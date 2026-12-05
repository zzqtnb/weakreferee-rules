/* 备份目录的位置与叫法（2026-12-05 收进一处）
 * 为什么单独成文件：原先「归档备份」这个中文目录名写死在两个条件里，换台机器、换个用户名、
 * 或者用英文目录（backup / backups）就判不出来——判据本身没错，错在把本机习惯当成了规矩。
 * 规则：先问环境变量，再看 DSH_HOME 的布局，最后退到家目录；名字认中文与英文两种写法。
 */
const os = require('os');
const path = require('path');

/** 备份根目录的绝对路径。DSH_BACKUP_ROOT 优先；其次是 DSH_HOME 上溯两级（<根>\dsh\home 的约定）。 */
function backupRoot() {
  if (process.env.DSH_BACKUP_ROOT) return String(process.env.DSH_BACKUP_ROOT);
  if (process.env.DSH_HOME) return path.resolve(process.env.DSH_HOME, '..', '..', '归档备份');
  return path.join(os.homedir(), '归档备份');
}

/** 备份目录可以叫的名字（大小写不敏感）。本机叫「归档备份」，别处可能叫 backup/backups。 */
function backupNames() {
  const names = new Set(['归档备份', 'backup', 'backups']);
  const envs = [process.env.DSH_BACKUP_ROOT, process.env.DSH_BACKUP_DIR];
  for (const e of envs) {
    if (!e) continue;
    const b = path.basename(String(e).replace(/[\\/]+$/, ''));
    if (b) names.add(b);
  }
  return [...names];
}

/** 这个目录名算不算备份目录。 */
function isBackupName(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return false;
  return backupNames().some((x) => x.toLowerCase() === n);
}

/** 遍历时要跳过的目录名正则（含备份目录的几种叫法）。 */
function skipDirRe(extra) {
  const esc = backupNames().map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp('[\\\\/](' + esc + '|node_modules|\\.git|_tmp|dist|build' + (extra ? '|' + extra : '') + ')[\\\\/]', 'i');
}

module.exports = { backupRoot, backupNames, isBackupName, skipDirRe };
