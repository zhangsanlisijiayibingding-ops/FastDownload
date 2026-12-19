import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'extension', 'manifest.json'), 'utf8'));
const background = fs.readFileSync(path.join(process.cwd(), 'extension', 'background.js'), 'utf8');
const results = [];

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
function check(name, fn) {
  try {
    fn();
    record(name, true);
  } catch (error) {
    record(name, false, error.message);
  }
}

check('Manifest uses release version 1.2.1', () => assert.equal(manifest.version, '1.2.1'));
check('Manifest adds the minimal alarms permission', () => assert.ok(manifest.permissions.includes('alarms')));
check('Manifest adds nativeMessaging for the auto-connect bridge', () => assert.ok(manifest.permissions.includes('nativeMessaging')));
check('Manifest keeps downloads optional', () => {
  assert.ok(manifest.optional_permissions.includes('downloads'));
  assert.ok(!manifest.permissions.includes('downloads'));
});
check('Manifest does not broaden host permissions', () => {
  assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1/*', 'http://localhost/*']);
  assert.ok(!JSON.stringify(manifest).includes('<all_urls>'));
});
check('Manifest exposes no extension messaging or web-accessible entry points for token storage', () => {
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.equal(manifest.content_scripts, undefined);
});
check('Manifest static/optional permission sets remain minimal', () => {
  assert.deepEqual([...manifest.permissions].sort(), ['alarms', 'contextMenus', 'nativeMessaging', 'storage']);
  assert.deepEqual([...manifest.optional_permissions].sort(), ['downloads', 'webRequest']);
  for (const forbidden of ['cookies', 'history', 'tabs', 'webRequest', 'downloads', 'management', 'scripting', 'debugger']) {
    assert.ok(!(manifest.permissions || []).includes(forbidden), `static permission ${forbidden} must not be present`);
  }
});
check('Background registers alarm and downloads.onChanged recovery', () => {
  assert.match(background, /chrome\.alarms\.onAlarm/);
  assert.match(background, /chrome\.downloads\.onChanged/);
  assert.match(background, /storage\.local/);
});
check('Optional webRequest listener is scoped to extension preflight redirects only', () => {
  const siteAuth = fs.readFileSync(path.join(process.cwd(), 'extension', 'lib', 'site-auth.js'), 'utf8');
  assert.match(siteAuth, /onBeforeRedirect\.addListener/);
  assert.match(siteAuth, /onErrorOccurred\.addListener/);
  assert.ok(!/onBeforeRequest|onSendHeaders|onHeadersReceived|onCompleted|onResponseStarted/.test(siteAuth));
  assert.ok(!siteAuth.includes("urls: ['<all_urls>']"));
  assert.match(siteAuth, /urls: \['https:\/\/\*\/\*'\]/);
  assert.match(siteAuth, /removeListener/);
  assert.match(siteAuth, /initiator === extensionOrigin/);
});

const failed = results.filter((result) => !result.ok);
console.log('');
console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
