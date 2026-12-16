import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const copy = value => JSON.parse(JSON.stringify(value));

function harness({ language = 'en-US', response = { ok: true }, fetch } = {}) {
  let internals;
  const cells = [];
  let cursor = 0;
  const React = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false) };
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial;
      return [cells[index], next => { cells[index] = typeof next === 'function' ? next(cells[index]) : next; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = { current: initial };
      return cells[index];
    },
    useEffect() {},
  };
  const edited = source.replace('    return {\n      inject: [\'slots\', \'locale\'],',
    '    expose({ en, zh, SettingsEditor, createLockService });\n    return {\n      inject: [\'slots\', \'locale\'],');
  runInNewContext(edited, {
    window: { __ModuleLoader__: { load: mod => mod.factory(() => React) }, setTimeout, clearTimeout,
      addEventListener() {}, removeEventListener() {}, confirm: () => true },
    document: { addEventListener() {}, removeEventListener() {} },
    TextDecoder, AbortController, fetch,
    expose: value => { internals = value; },
  });
  const calls = [];
  const state = { mode: 'unlocked', smtpConfigured: true, smtpVerified: true,
    schedule: { enabled: false, cron: '0 18 * * 1-5', timezone: 'Asia/Shanghai' },
    managedCount: 1, managed: [{ id: 'fixture-id', name: 'Fixture plugin', config: { secret: 'must-not-display' } }] };
  const snapshot = { mode: 'unlocked', status: 'ready', pending: null, state };
  const service = {
    getSnapshot: () => snapshot,
    async post(action, fields) { calls.push(copy({ action, ...fields })); return response; },
  };
  const dict = language.startsWith('zh') ? internals.zh : internals.en;
  const t = (key, vars = {}) => String(dict[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? '');
  return {
    ...internals, calls, snapshot, service,
    render() { cursor = 0; return internals.SettingsEditor({ t, locale: { getSnapshot: () => ({ active: language }) }, service, snapshot }); },
  };
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, out);
  return out;
}
const named = (tree, name) => findAll(tree, node => node.props.name === name)[0];
const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join(' ');
const importForm = tree => findAll(tree, node => node.type === 'form' && node.children.some(child => named(child, 'directory') || named(child, 'sourceFile')))[0];
const input = value => ({ value, focused: false, focus() { this.focused = true; } });
function importInputs(overrides = {}) {
  return { directory: input('C:\\plugins\\fixture'), hostOnly: { checked: false }, pluginConfig: input('{"token":"fixture-secret"}'),
    managePassword: input('fixture master password'), ...overrides };
}
const submit = (form, elements) => form.props.onSubmit({ preventDefault() {}, currentTarget: { elements } });
function chooseFile(h) {
  const tree = h.render();
  const mode = findAll(tree, node => node.type === 'select' && node.props.value === 'package')[0];
  mode.props.onChange({ target: { value: 'file' } });
  return h.render();
}

test('directory import explains Host paths and Client limitation with an explicit unchecked Host-only choice', async () => {
  const h = harness();
  const tree = h.render();
  assert.match(text(tree), /machine running DSH Host/);
  assert.match(text(tree), /does not manage Client code/);
  const checkbox = named(tree, 'hostOnly');
  assert.equal(checkbox.props.type, 'checkbox');
  assert.notEqual(checkbox.props.defaultChecked, true);
  assert.notEqual(checkbox.props.checked, true);
  assert.equal(named(tree, 'sourceFile'), undefined);
  const inputs = importInputs();
  await submit(importForm(tree), inputs);
  assert.deepEqual(h.calls, [{ action: 'import-package', directory: 'C:\\plugins\\fixture', config: { token: 'fixture-secret' }, hostOnly: false,
    masterPassword: 'fixture master password' }]);
  assert.equal(inputs.managePassword.value, '');
  assert.equal(inputs.directory.value, '');
  assert.equal(inputs.pluginConfig.value, '{}');
});

test('directory import sends explicit Host-only consent and accepts POSIX or UNC Host paths', async () => {
  for (const directory of ['/opt/dsh/plugin', '\\\\server\\plugins\\fixture']) {
    const h = harness();
    const inputs = importInputs({ directory: input(` ${directory} `), hostOnly: { checked: true } });
    await submit(importForm(h.render()), inputs);
    assert.equal(h.calls[0].directory, directory);
    assert.equal(h.calls[0].hostOnly, true);
    assert.equal(inputs.hostOnly.checked, false);
  }
});

test('relative Host paths and invalid JSON objects are rejected without sending credentials', async () => {
  for (const overrides of [
    { directory: input('relative/plugin') },
    ...['{', 'null', '[]', 'true', '42', '"value"'].map(value => ({ pluginConfig: input(value) })),
  ]) {
    const h = harness();
    const inputs = importInputs(overrides);
    await submit(importForm(h.render()), inputs);
    assert.equal(h.calls.length, 0);
    assert.equal(inputs.managePassword.value, 'fixture master password');
    assert.match(text(h.render()), /absolute plugin directory|valid JSON object/);
  }
});

test('legacy .cjs import includes configuration and accepts files through 8 MiB', async () => {
  const h = harness();
  const tree = chooseFile(h);
  assert.equal(named(tree, 'sourceFile').props.accept, '.cjs');
  const inputs = importInputs({ sourceFile: { value: 'fixture.cjs', files: [{ name: 'fixture.cjs', size: 8 * 1024 * 1024,
    arrayBuffer: async () => new TextEncoder().encode('module.exports = {}').buffer }] } });
  await submit(importForm(tree), inputs);
  assert.deepEqual(h.calls, [{ action: 'import', name: 'fixture.cjs', source: 'module.exports = {}', config: { token: 'fixture-secret' },
    masterPassword: 'fixture master password' }]);
  assert.equal(inputs.sourceFile.value, '');
  assert.equal(inputs.managePassword.value, '');
});

test('legacy file validation rejects oversized, empty, wrong-extension and non-UTF-8 files', async () => {
  for (const file of [
    { name: 'fixture.cjs', size: 8 * 1024 * 1024 + 1 },
    { name: 'fixture.cjs', size: 0 }, { name: 'fixture.js', size: 10 },
    { name: 'fixture.cjs', size: 1, arrayBuffer: async () => Uint8Array.of(255).buffer },
  ]) {
    const h = harness();
    await submit(importForm(chooseFile(h)), importInputs({ sourceFile: { files: [file] } }));
    assert.equal(h.calls.length, 0);
    assert.match(text(h.render()), /8 MiB|valid UTF-8/);
  }
});

test('legacy file reads cannot import after the workspace locks', async () => {
  const h = harness();
  let finishRead;
  const inputs = importInputs({ sourceFile: { files: [{ name: 'fixture.cjs', size: 10,
    arrayBuffer: () => new Promise(resolve => { finishRead = resolve; }) }] } });
  const pending = submit(importForm(chooseFile(h)), inputs);
  h.snapshot.mode = 'locked';
  finishRead(new TextEncoder().encode('module.exports = {}').buffer);
  await pending;
  assert.equal(h.calls.length, 0);
});

test('existing plugin configuration is a complete replacement and never renders saved secrets', async () => {
  const h = harness();
  let tree = h.render();
  findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Configure Fixture plugin')[0].props.onClick();
  tree = h.render();
  assert.doesNotMatch(text(tree), /must-not-display/);
  assert.match(text(tree), /complete replacement configuration/);
  assert.match(text(tree), /restarts this managed plugin/);
  const form = findAll(tree, node => node.type === 'form' && node.props.className?.includes('dsh-lock-plugin-config'))[0];
  assert.equal(named(form, 'pluginConfig').props.defaultValue, '{}');
  const inputs = { pluginConfig: input('{"enabled":true}'), managePassword: input('fixture master password') };
  await submit(form, inputs);
  assert.deepEqual(h.calls, [{ action: 'configure', id: 'fixture-id', config: { enabled: true }, masterPassword: 'fixture master password' }]);
  assert.equal(inputs.managePassword.value, '');
  assert.equal(findAll(h.render(), node => node.props.className?.includes('dsh-lock-plugin-config')).length, 0);
});

test('import errors show actionable messages in both interface languages', async () => {
  for (const language of ['en-US', 'zh-CN']) {
    const h = harness({ language, response: { ok: false, error: 'operation_failed', message: 'Install dependencies on Host before importing.' } });
    const tree = h.render();
    await submit(importForm(tree), importInputs());
    assert.match(text(h.render()), /Install dependencies on Host before importing\./);
    assert.doesNotMatch(text(h.render()), /operation_failed/);
  }
});

test('configuration rejects invalid JSON and preserves the editor on Host failure', async () => {
  const h = harness({ response: { ok: false, error: 'Plugin rejected config; previous configuration restored.' } });
  let tree = h.render();
  findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Configure Fixture plugin')[0].props.onClick();
  tree = h.render();
  const form = findAll(tree, node => node.type === 'form' && node.props.className?.includes('dsh-lock-plugin-config'))[0];
  const inputs = { pluginConfig: input('[]'), managePassword: input('fixture master password') };
  await submit(form, inputs);
  assert.equal(h.calls.length, 0);
  assert.equal(inputs.pluginConfig.focused, true);
  assert.match(text(h.render()), /valid JSON object/);
  inputs.pluginConfig.value = '{"token":"replacement"}';
  await submit(form, inputs);
  assert.equal(h.calls.length, 1);
  assert.equal(inputs.managePassword.value, '');
  assert.equal(inputs.pluginConfig.value, '{"token":"replacement"}');
  assert.equal(findAll(h.render(), node => node.type === 'form' && node.props.className?.includes('dsh-lock-plugin-config')).length, 1);
  assert.match(text(h.render()), /previous configuration restored/);
});

test('lock service preserves host message alongside error code', async t => {
  const state = { mode: 'unlocked' };
  const h = harness({ fetch: async (_route, options) => ({ ok: options.method === 'GET', json: async () => options.method === 'GET'
    ? { ok: true, state } : { ok: false, error: 'operation_failed', message: 'Check package.json on Host.' } }) });
  const service = h.createLockService();
  const dispose = service.activate();
  t.after(dispose);
  await new Promise(setImmediate);
  const result = await service.post('import-package', { directory: '/opt/plugin', config: {}, hostOnly: false, masterPassword: 'fixture' });
  assert.equal(result.error, 'operation_failed');
  assert.equal(result.message, 'Check package.json on Host.');
});
