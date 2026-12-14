import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import * as plugin from '../index.js';

// Run with Desktop's Electron in Node mode. Never use the user's session or storage.
test('Desktop authenticates an independent login for settings, activity and audit', {
  skip: !process.versions.electron || !process.env.DSH_INSTALL_DIR,
  timeout: 15000,
}, async t => {
  const dsh = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const { Context } = dsh('@deepseek-ai/cordis');
  const { WebServer } = dsh('@deepseek-ai/dsh-host-webserver');
  const connection = dsh('@deepseek-ai/dsh-client-connection');
  const desktop = dsh('@deepseek-ai/dsh-host-authentication-desktop');
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const secret = randomBytes(32).toString('base64url');
  const headers = { cookie: `dsh-desktop-session=${secret}` };
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  await root.plugin(connection);
  await root.plugin(desktop, { readSecret: () => secret });
  root.provide('storageDomain', { async open(spec) {
    let data = structuredClone(spec.global.initial);
    return { global: { get: () => data, set: async value => { data = value; } }, close: async () => {} };
  } });
  await root.plugin(plugin);
  const origin = root.webServer.getOrigin();
  const url = path => new URL(path, origin);
  for (const path of [plugin.API_PATH, plugin.AUDIT_PATH]) {
    assert.equal((await fetch(url(path))).status, 401);
    assert.equal((await fetch(url(path), { headers: { ...headers, origin: 'https://other.example' } })).status, 403);
  }
  const state = await fetch(url(plugin.API_PATH), { headers });
  assert.equal(state.status, 200);
  assert.equal((await state.json()).state.mode, 'setup');
  const audit = await fetch(url(plugin.AUDIT_PATH), { headers });
  assert.equal(audit.status, 200);
  assert.deepEqual((await audit.json()).entries, []);
  const activity = await fetch(url(plugin.API_PATH), {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-dsh-lock-gate': '1' },
    body: JSON.stringify({ action: 'activity', clientId: 'b'.repeat(32), active: true }),
  });
  assert.equal(activity.status, 200);
});
