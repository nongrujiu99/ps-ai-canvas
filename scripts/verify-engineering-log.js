#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const logPath = path.join(root, 'docs', 'engineering-log.md');
const strict = process.argv.includes('--strict');

function fail(msg) {
  console.error('[FAIL] ' + msg);
  process.exitCode = 1;
}

if (!fs.existsSync(logPath)) {
  fail('缺少工程总账文件 docs/engineering-log.md');
  process.exit(1);
}

const raw = fs.readFileSync(logPath, 'utf8').replace(/\r\n/g, '\n');

// 1. 切分第 3 节（踩坑清单）与第 4 节（变更日志）
const sec3Start = raw.indexOf('## 三、');
const sec4Start = raw.indexOf('## 四、');
const sec5Start = raw.indexOf('## 五、');

if (sec3Start < 0 || sec4Start < 0 || sec4Start <= sec3Start) {
  fail('docs/engineering-log.md 缺少「## 三、」或「## 四、」章节标题，无法执行结构校验。');
  process.exit(1);
}

const sec3 = raw.slice(sec3Start, sec4Start);
const sec4 = sec5Start > sec4Start ? raw.slice(sec4Start, sec5Start) : raw.slice(sec4Start);

// 2. 校验第 3 节所有「### 坑 #N」条目完整性与唯一性
const headingRe = /^### 坑 #(\d+)[：:]/gm;
const matches = [...sec3.matchAll(headingRe)];
const definedPitfalls = new Map();

for (let i = 0; i < matches.length; i++) {
  const m = matches[i];
  const num = Number(m[1]);
  const start = m.index;
  const end = i + 1 < matches.length ? matches[i + 1].index : sec3.length;
  const body = sec3.slice(start, end);

  if (definedPitfalls.has(num)) {
    fail(`第 3 节存在重复的「### 坑 #${num}」条目。`);
    continue;
  }
  definedPitfalls.set(num, body);

  const hasSymptom = /^- \*\*现象\*\*[：:]/m.test(body);
  const hasCause = /^- \*\*(?:根因|原因)\*\*[：:]/m.test(body);
  const hasFix = /^- \*\*修复\*\*[：:]/m.test(body);
  const hasTest = /^- \*\*守护测试\*\*[：:]/m.test(body);
  const hasTriage = /^- \*\*同类排查\*\*[：:]/m.test(body);

  if (!hasSymptom) fail(`坑 #${num} 缺少「- **现象**：」字段。`);
  if (!hasCause) fail(`坑 #${num} 缺少「- **根因**：」字段。`);
  if (!hasFix) fail(`坑 #${num} 缺少「- **修复**：」字段。`);
  if (num >= 12 && !hasTest) {
    console.warn(`[WARN] 坑 #${num} 建议补充「- **守护测试**：」字段。`);
  }
  if (num >= 12 && !hasTriage) {
    console.warn(`[WARN] 坑 #${num} 建议补充「- **同类排查**：」字段，方便下次遇同问题秒定位。`);
  }
}

// 3. 校验第 4 节变更日志里提到的所有「坑 #N」是否都在第 3 节有定义
const citedNums = new Set();
for (const m of sec4.matchAll(/坑\s*#(\d+)/g)) {
  citedNums.add(Number(m[1]));
}
for (const num of [...citedNums].sort((a, b) => a - b)) {
  if (!definedPitfalls.has(num)) {
    fail(`第 4 节变更日志引用了「坑 #${num}」，但第 3 节踩坑清单缺少对应的「### 坑 #${num}：」条目！`);
  }
}

// 4. Git 工作区防漏记检查（改了核心源码却没动 docs/engineering-log.md）
if (fs.existsSync(path.join(root, '.git'))) {
  try {
    const out = execSync('git status --porcelain', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = out.split(/\r?\n/).filter(Boolean);
    const changedFiles = lines.map((line) => line.slice(3).trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/'));
    const codeTouched = changedFiles.some((f) =>
      /^(service\/src\/|hosts\/shared\/|hosts\/cep\/(js|jsx|css)\/|hosts\/uxp\/(src|css)\/|hosts\/uxp\/manifest\.json|hosts\/cep\/CSXS\/)/.test(f)
      && !/\.test\.js$/.test(f)
    );
    const logTouched = changedFiles.some((f) => f === 'docs/engineering-log.md');
    if (codeTouched && !logTouched) {
      const msg = '检测到本次修改了核心代码（service/src 或 hosts），但尚未更新 docs/engineering-log.md。请在提交前记录本次改动/踩坑/排查线索。';
      if (strict) fail(msg);
      else console.warn('[WARN] ' + msg);
    }

    const uiStyleTouched = changedFiles.some((f) =>
      f === 'hosts/shared/panel.css' || f === 'hosts/shared/theme.js'
    );
    const uiGuideTouched = changedFiles.some((f) => f === 'docs/ui-style-guide.md');
    if (uiStyleTouched && !uiGuideTouched) {
      const msg = '检测到本次修改了 hosts/shared/panel.css 或 theme.js，但尚未同步更新 docs/ui-style-guide.md（含 §9.3 版本记录）。';
      if (strict) fail(msg);
      else console.warn('[WARN] ' + msg);
    }

    const surfaceTouched = changedFiles.some((f) =>
      f === 'package.json'
      || f === 'hosts/cep/CSXS/manifest.xml'
      || f === 'hosts/uxp/manifest.json'
      || f === 'service/src/contract.js'
    );
    const publicDocsTouched = changedFiles.some((f) =>
      f === 'README.md' || f === 'docs/capabilities.md'
    );
    if (surfaceTouched && !publicDocsTouched) {
      console.warn('[WARN] 检测到本次修改了清单/版本/契约文件（package.json / manifest / contract.js），提交前请确认 README.md 与 docs/capabilities.md 是否需要同步。');
    }
  } catch (_) {
    // 非 git 环境或无权限时静默跳过
  }
}

if (!process.exitCode) {
  const nums = [...definedPitfalls.keys()].sort((a, b) => a - b);
  const range = nums.length ? `#${nums[0]}..#${nums[nums.length - 1]}` : '无';
  console.log(`[CHECK] 工程总账校验通过：共 ${nums.length} 条踩坑记录（${range}），变更日志引用全部匹配。`);
}
