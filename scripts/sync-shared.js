#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const sharedDir = path.join(root, 'hosts', 'shared');

const mappings = [
  {
    src: path.join(sharedDir, 'panel.js'),
    dests: [
      path.join(root, 'hosts', 'cep', 'js', 'panel.js'),
      path.join(root, 'hosts', 'uxp', 'src', 'panel.js'),
    ],
  },
  {
    src: path.join(sharedDir, 'panel.css'),
    dests: [
      path.join(root, 'hosts', 'cep', 'css', 'panel.css'),
      path.join(root, 'hosts', 'uxp', 'css', 'panel.css'),
    ],
  },
  {
    src: path.join(sharedDir, 'channel-view.js'),
    dests: [
      path.join(root, 'hosts', 'cep', 'js', 'channel-view.js'),
      path.join(root, 'hosts', 'uxp', 'src', 'channel-view.js'),
    ],
  },
  {
    src: path.join(sharedDir, 'compare-view.js'),
    dests: [
      path.join(root, 'hosts', 'cep', 'js', 'compare-view.js'),
      path.join(root, 'hosts', 'uxp', 'src', 'compare-view.js'),
    ],
  },
  {
    src: path.join(sharedDir, 'theme.js'),
    dests: [
      path.join(root, 'hosts', 'cep', 'js', 'theme.js'),
      path.join(root, 'hosts', 'uxp', 'src', 'theme.js'),
    ],
  },
  {
    src: path.join(sharedDir, 'blend-presets.js'),
    dests: [
      path.join(root, 'hosts', 'cep', 'js', 'blend-presets.js'),
      path.join(root, 'hosts', 'uxp', 'src', 'blend-presets.js'),
    ],
  },
  {
    src: path.join(sharedDir, 'motion.js'),
    dests: [
      path.join(root, 'hosts', 'cep', 'js', 'motion.js'),
      path.join(root, 'hosts', 'uxp', 'src', 'motion.js'),
    ],
  },
];

const checkOnly = process.argv.includes('--check');

function runRepoSync() {
  let hasMismatch = false;

  for (const { src, dests } of mappings) {
    if (!fs.existsSync(src)) {
      console.error(`[ERROR] 唯一源文件不存在: ${path.relative(root, src)}`);
      process.exit(1);
    }
    const canonical = fs.readFileSync(src, 'utf8');

    for (const dest of dests) {
      const relDest = path.relative(root, dest);
      const exists = fs.existsSync(dest);
      const matches = exists && fs.readFileSync(dest, 'utf8') === canonical;

      if (!matches) {
        hasMismatch = true;
        if (checkOnly) {
          console.error(`[MISMATCH] ${relDest} 与唯一源 ${path.relative(root, src)} 不一致`);
        } else {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, canonical, 'utf8');
          console.log(`[SYNCED] ${relDest} <- ${path.relative(root, src)}`);
        }
      } else if (!checkOnly) {
        console.log(`[OK] ${relDest} 已与唯一源一致`);
      }
    }
  }
  return hasMismatch;
}

const LOCAL_CEP_WATCH_FILES = [
  'index.html',
  path.join('jsx', 'bridge.jsx'),
  path.join('js', 'main.js'),
  path.join('js', 'host.js'),
  path.join('js', 'panel.js'),
  path.join('js', 'channel-view.js'),
  path.join('css', 'panel.css'),
];

function normalizeComparePath(targetPath, platform) {
  const resolved = path.resolve(targetPath).replace(/[\\/]+$/, '');
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function inspectLocalCepExtension(options = {}) {
  const platform = options.platform || process.platform;
  const repoRoot = options.root || root;
  const appData = options.appData !== undefined ? options.appData : process.env.APPDATA;
  const repoCepDir = path.join(repoRoot, 'hosts', 'cep');

  if (platform !== 'win32' || !appData) {
    return {
      status: 'skipped',
      extDir: '',
      repoCepDir,
      realTarget: '',
      driftedFiles: [],
      level: 'info',
      message: '',
    };
  }

  const extDir = path.join(appData, 'Adobe', 'CEP', 'extensions', 'org.studio.aiimg');
  if (!fs.existsSync(extDir)) {
    return {
      status: 'not_installed',
      extDir,
      repoCepDir,
      realTarget: '',
      driftedFiles: [],
      level: 'info',
      message: '[INFO] 未检测到本机 PS CEP 扩展目录，跳过联接检查（需开发实时同步请运行：powershell -ExecutionPolicy Bypass -File .\\release\\install-dev-cep.ps1 -Link）。',
    };
  }

  let isLink = false;
  let realTarget = extDir;
  try {
    const stat = fs.lstatSync(extDir);
    isLink = stat.isSymbolicLink();
    realTarget = fs.realpathSync(extDir);
  } catch {
    // 损坏的联接或不可读目录按断联处理
  }

  if (isLink) {
    const pointsToRepo = normalizeComparePath(realTarget, platform) === normalizeComparePath(repoCepDir, platform);
    if (pointsToRepo) {
      return {
        status: 'linked',
        extDir,
        repoCepDir,
        realTarget,
        driftedFiles: [],
        level: 'ok',
        message: '[OK] 本机 PS CEP 扩展已通过 Junction 实时联接到 hosts/cep（改完重开 PS 面板即自动生效）。',
      };
    }
    return {
      status: 'linked_other',
      extDir,
      repoCepDir,
      realTarget,
      driftedFiles: [],
      level: 'warn',
      message: `[WARN] 本机 PS CEP 扩展联接指向其他目录 (${realTarget})，并非当前仓库；改本仓库后不会自动同步到 PS，请关闭 PS 后运行：powershell -ExecutionPolicy Bypass -File .\\release\\install-dev-cep.ps1 -Link`,
    };
  }

  const driftedFiles = [];
  for (const rel of LOCAL_CEP_WATCH_FILES) {
    const repoFile = path.join(repoCepDir, rel);
    const extFile = path.join(extDir, rel);
    if (!fs.existsSync(repoFile)) continue;
    if (!fs.existsSync(extFile)) {
      driftedFiles.push(rel.replace(/\\/g, '/'));
      continue;
    }
    if (!fs.readFileSync(repoFile).equals(fs.readFileSync(extFile))) {
      driftedFiles.push(rel.replace(/\\/g, '/'));
    }
  }

  if (driftedFiles.length > 0) {
    return {
      status: 'copy_outdated',
      extDir,
      repoCepDir,
      realTarget,
      driftedFiles,
      level: 'warn',
      message: `[WARN] 本机 PS CEP 扩展为旧副本且已落后于当前仓库（差异: ${driftedFiles.join(', ')}）！PS 仍在加载旧代码，请关闭 PS 后执行：powershell -ExecutionPolicy Bypass -File .\\release\\install-dev-cep.ps1 -Link`,
    };
  }

  return {
    status: 'copy_current',
    extDir,
    repoCepDir,
    realTarget,
    driftedFiles: [],
    level: 'warn',
    message: '[WARN] 本机 PS CEP 扩展为独立复制目录而非开发联接 (Junction)，后续改代码不会自动同步到 PS；建议关闭 PS 后执行：powershell -ExecutionPolicy Bypass -File .\\release\\install-dev-cep.ps1 -Link',
  };
}

function reportLocalCepExtension() {
  const res = inspectLocalCepExtension();
  if (!res.message) return res;
  if (res.level === 'warn') console.warn(res.message);
  else console.log(res.message);
  return res;
}

function stopStaleRepoService() {
  const serviceEntry = path.join(root, 'service', 'src', 'main.js');
  if (process.platform !== 'win32') return;
  try {
    const escaped = serviceEntry.replace(/'/g, "''");
    const ps = [
      `$target = '${escaped}'`,
      `$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ProcessId -ne ${process.pid} -and $_.CommandLine -and $_.CommandLine.IndexOf($target, [StringComparison]::OrdinalIgnoreCase) -ge 0 }`,
      `foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Write-Output $p.ProcessId }`
    ].join('; ');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out) {
      const pids = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join(', ');
      console.log(`[RESTART] 已停止旧本地服务进程 (PID ${pids})，重开 PS 面板即可加载最新后端。`);
    }
  } catch {
    // 清理失败不阻断同步
  }
}

function main() {
  const hasMismatch = runRepoSync();
  if (checkOnly) {
    if (hasMismatch) {
      console.error('\n检测到副本与 shared 唯一源存在差异！请运行 `npm run sync` 进行同步。');
      process.exit(1);
    } else {
      console.log('[CHECK] 所有 hosts 副本文件均与 hosts/shared 唯一源完全一致。');
    }
    reportLocalCepExtension();
  } else {
    stopStaleRepoService();
    reportLocalCepExtension();
    console.log('\n[DONE] 同步完成。可运行 `npm test` 或 `node --test hosts/cep/test/panel-parity.test.js` 验证一致性。');
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = { inspectLocalCepExtension };
}
