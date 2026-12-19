import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const results = [];

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` - ${detail}` : ''}`);
}
function check(name, fn) {
  try {
    fn();
    record(name, true);
  } catch (error) {
    record(name, false, error.message);
  }
}

const version = read('VERSION').trim();
const manifest = JSON.parse(read('extension/manifest.json'));
const iss = read('installer/FastDownload.iss');
const buildScript = read('installer/build.ps1');
const core = read('native/FastDownload.Core.cs');
const popup = read('extension/popup.js');

check('VERSION, manifest, installer and native version are 1.2.1', () => {
  assert.equal(version, '1.2.1');
  assert.equal(manifest.version, '1.2.1');
  assert.match(iss, /#define MyAppVersion "1\.2\.1"/);
  assert.match(iss, /VersionInfoVersion=1\.2\.1\.0/);
  assert.match(iss, /VersionInfoProductVersion=1\.2\.1\.0/);
  assert.match(iss, /#define OutputBaseFilename "FastDownload-1\.2\.1-Setup-x64"/);
  assert.match(core, /public const string AppVersion = "1\.2\.1";/);
  assert.match(buildScript, /if \(\$manifest\.version -ne '1\.2\.1'\)/);
  assert.match(buildScript, /\$outputBase = 'FastDownload-1\.2\.1-Setup-x64'/);
  assert.match(buildScript, /\$outputBase = 'FastDownload-1\.2\.1-Setup-x64-test'/);
});

check('Installer explicitly restores previous tasks and startup task has no checkedonce', () => {
  assert.match(iss, /^UsePreviousTasks=yes$/m);
  assert.ok(!/^UsePreviousTasks=no$/mi.test(iss));
  const tasks = iss.match(/\[Tasks\]([\s\S]*?)(?:\n\[|$)/);
  assert.ok(tasks, '[Tasks] section missing');
  const startupLines = tasks[1].split(/\r?\n/).filter((line) => /Name:\s*"startup"/.test(line));
  assert.equal(startupLines.length, 1, 'expected one startup task');
  assert.ok(!/\bcheckedonce\b/.test(tasks[1]), '[Tasks] must not contain checkedonce');
  assert.ok(!/\bunchecked\b/.test(startupLines[0]), 'startup task should remain checked by default on fresh installs');
});

check('Installer disables RestartManager auto-close and relies on Manager prepare/rollback', () => {
  assert.match(iss, /^CloseApplications=no$/m);
  assert.match(iss, /^RestartApplications=no$/m);
  assert.match(iss, /function PrepareToInstall/);
  assert.match(iss, /BuildManagerParams\('prepare'/);
});

check('Installer stores the 1.2.1 extension snapshot without touching extension-1.2.0', () => {
  assert.match(iss, /DestDir: "\{app\}\\extension-1\.2\.1"/);
  assert.ok(!/DestDir: "\{app\}\\extension-1\.2\.0"/.test(iss));
});

check('RegisterStartup skips redundant Run writes and no-op deletes', () => {
  const start = core.indexOf('public void RegisterStartup(bool enabled)');
  assert.ok(start >= 0, 'RegisterStartup not found');
  const body = core.slice(start, start + 2600);
  assert.match(body, /string current = ReadStartupRegistryValue\(\);/);
  assert.match(body, /if \(enabled\)[\s\S]*?string\.Equals\(current, StartupCommand\(\), StringComparison\.Ordinal\)[\s\S]*?return;/);
  assert.match(body, /else if \(string\.IsNullOrEmpty\(current\)\)[\s\S]*?return;/);
  assert.match(body, /state\["writes"\] = writes \+ 1;/);
});

check('Popup refreshes verification state on lastAutoIntercept storage changes', () => {
  const listenerStart = popup.indexOf('chrome.storage.onChanged.addListener');
  assert.ok(listenerStart >= 0, 'storage.onChanged listener not found');
  const listenerEnd = popup.indexOf('\n    });', listenerStart);
  assert.ok(listenerEnd > listenerStart, 'storage.onChanged listener end not found');
  const listener = popup.slice(listenerStart, listenerEnd + 7);
  assert.match(listener, /area === 'local' && changes\?\.lastAutoIntercept/);
  assert.match(listener, /updateVerificationState\(\)\.catch\(\(\) => \{\}\)/);
  assert.match(listener, /updateAutoNotice\(\)\.catch\(\(\) => \{\}\)/);
});

check('updateVerificationState stays local and makes no network or timer calls', () => {
  const start = popup.indexOf('async function updateVerificationState()');
  assert.ok(start >= 0, 'updateVerificationState not found');
  const end = popup.indexOf('\n}\n', start);
  assert.ok(end > start, 'updateVerificationState end not found');
  const fn = popup.slice(start, end + 2);
  assert.match(fn, /chrome\.storage\.local\.get\('lastAutoIntercept'\)/);
  assert.ok(!/\b(fetch|XMLHttpRequest|sendMessage|connectNative|setInterval|setTimeout)\b/.test(fn));
});

const failed = results.filter((item) => !item.ok);
console.log(`SUMMARY passed=${results.length - failed.length} failed=${failed.length}`);
if (failed.length) process.exitCode = 1;
