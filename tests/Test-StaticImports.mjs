// Static checks for extension JavaScript:
// 1) ESM syntax validation via Node --check
// 2) Local import targets exist and imported names are exported
// 3) Calls to symbols exported by local modules are imported/declared (catches redactText is not defined)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.join(process.cwd(), 'extension');
const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ' - ' + detail : ''}`);
}
function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}
function relKey(full) {
  return path.relative(path.join(process.cwd(), 'extension'), full).replace(/\\/g, '/');
}
function stripComments(source) {
  // Only strip whole-line block/line comments so regex literals (which can
  // contain sequences like /* or //) are not mistaken for comments.
  return source
    .replace(/^[ \t]*\/\*[\s\S]*?\*\/[ \t]*$/gm, '')
    .replace(/^[ \t]*\/\/[^\r\n]*$/gm, '');
}
function parseExports(source) {
  const names = new Set();
  const clean = stripComments(source);
  for (const m of clean.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of clean.matchAll(/export\s+(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of clean.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const pieces = part.trim().split(/\s+as\s+/);
      const name = (pieces[1] || pieces[0] || '').trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  return names;
}
function parseLocalDeclarations(source) {
  const names = new Set();
  const clean = stripComments(source);
  for (const m of clean.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of clean.matchAll(/(?:^|\n)\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of clean.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  // Collect identifiers in function parameter lists (including destructured
  // multi-line parameters such as interceptDownload({ markSubmitted = ... })).
  const signature = /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/g;
  let match;
  while ((match = signature.exec(clean)) !== null) {
    let i = signature.lastIndex;
    let depth = 1;
    while (i < clean.length && depth > 0) {
      const ch = clean[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      i += 1;
    }
    const params = clean.slice(signature.lastIndex, i - 1);
    for (const token of params.matchAll(/(?<![.\w$])[A-Za-z_$][\w$]*/g)) names.add(token[0]);
  }
  return names;
}
function parseImports(source, fileFull) {
  const imports = [];
  const clean = stripComments(source);
  for (const m of clean.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const spec = m[2];
    if (!spec.startsWith('.')) continue;
    const names = m[1].split(',').map((part) => {
      const p = part.trim().split(/\s+as\s+/);
      return { imported: (p[0] || '').trim(), local: (p[1] || p[0] || '').trim() };
    }).filter((p) => p.imported && p.local);
    imports.push({ spec, names, target: path.resolve(path.dirname(fileFull), spec) });
  }
  return imports;
}
function analyzeFileMap(fileMap) {
  const violations = [];
  const exportsByRel = new Map();
  for (const [rel, src] of fileMap) exportsByRel.set(rel, parseExports(src));
  const allLocalExports = new Map();
  for (const [rel, exports] of exportsByRel) {
    for (const name of exports) {
      if (!allLocalExports.has(name)) allLocalExports.set(name, []);
      allLocalExports.get(name).push(rel);
    }
  }
  for (const [rel, src] of fileMap) {
    const full = path.join(ROOT, rel);
    const clean = stripComments(src);
    const declared = parseLocalDeclarations(src);
    const importedLocals = new Set();
    for (const imp of parseImports(src, full)) {
      const targetRel = path.relative(ROOT, imp.target).replace(/\\/g, '/');
      if (!fileMap.has(targetRel)) {
        violations.push(`${rel}: import target missing ${imp.spec}`);
        continue;
      }
      const targetExports = exportsByRel.get(targetRel);
      for (const item of imp.names) {
        importedLocals.add(item.local);
        if (!targetExports.has(item.imported)) {
          violations.push(`${rel}: imports undefined export ${item.imported} from ${targetRel}`);
        }
      }
    }
    for (const [name, owners] of allLocalExports) {
      if (owners.includes(rel)) continue;
      if (declared.has(name) || importedLocals.has(name)) continue;
      const callPattern = new RegExp(`(?<![.\\w$])${name}\\s*\\(`);
      if (callPattern.test(clean)) {
        violations.push(`${rel}: calls local export ${name} without import/declaration`);
      }
    }
  }
  return violations;
}

const files = walk(ROOT);
const fileMap = new Map();
for (const full of files) fileMap.set(relKey(full), fs.readFileSync(full, 'utf8'));

record('Extension JavaScript files found', files.length >= 15, `${files.length} files`);

let syntaxBad = [];
for (const [rel, src] of fileMap) {
  const res = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: src, encoding: 'utf8', windowsHide: true, timeout: 15000
  });
  if (res.status !== 0) syntaxBad.push(`${rel}: ${String(res.stderr || '').split(/\r?\n/)[0]}`);
}
record('All extension ES modules pass Node syntax check', syntaxBad.length === 0, syntaxBad.slice(0, 3).join('; '));

const mainViolations = analyzeFileMap(fileMap);
record('Local imports resolve and no undefined local exported functions are called', mainViolations.length === 0, mainViolations.slice(0, 5).join('; '));

const synthetic = new Map([
  ['lib/privacy.js', 'export function redactText(value) { return value; }'],
  ['synthetic.js', 'export function leak() { return redactText("secret"); }']
]);
const syntheticViolations = analyzeFileMap(synthetic);
record('Static checker self-test catches a missing redactText import',
  syntheticViolations.some((v) => v.includes('redactText') && v.includes('without import/declaration')),
  syntheticViolations.join('; '));

const failed = results.filter((item) => !item.ok);
console.log('');
console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
