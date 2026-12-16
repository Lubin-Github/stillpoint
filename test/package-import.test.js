import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { compileFunction } from 'node:vm';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import {
  decodeManagedSource, encodeManagedSource, ManagedError, MAX_CODE_BYTES,
  MAX_CONFIG_BYTES, MAX_MANAGED_SOURCE_BYTES, normalizeConfig, preparePackage,
} from '../package-import.js';

async function fixture(t, files = {}, manifest = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'stillpoint-package-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const all = { 'package.json': JSON.stringify({ name: 'fixture-host', version: '1.2.3', ...manifest }), ...files };
  for (const [name, content] of Object.entries(all)) {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), content);
  }
  return directory;
}

function evaluate(source) {
  const { code } = decodeManagedSource(source);
  const mod = { exports: {} };
  compileFunction(code, ['module', 'exports', 'require'])(mod, mod.exports, createRequire(import.meta.url));
  return mod.exports.default ?? mod.exports;
}

test('package importer bundles ESM relatives, JSON and local pure-JS dependencies without executing code', async t => {
  const directory = await fixture(t, {
    'index.mjs': `import { value } from './lib/value.js';
      import data from './data.json'; import dependency from 'fixture-dependency';
      import { writeFileSync } from 'node:fs';
      export function apply(ctx, config) { ctx.result = [value, data.answer, dependency, config.enabled]; }
      export function touch(path) { writeFileSync(path, 'executed'); }`,
    'lib/value.js': 'export const value = 7;',
    'data.json': '{"answer":42}',
    'node_modules/fixture-dependency/package.json': '{"name":"fixture-dependency","main":"index.js"}',
    'node_modules/fixture-dependency/index.js': 'module.exports = "local-dependency";',
  }, { type: 'module', exports: { '.': { browser: './missing.js', import: './index.mjs', default: './missing.js' } } });
  const before = await readFile(join(directory, 'index.mjs'), 'utf8');
  const prepared = await preparePackage(directory, { config: { enabled: true } });
  assert.equal(prepared.name, 'fixture-host');
  const decoded = decodeManagedSource(prepared.source);
  assert.deepEqual(decoded.config, { enabled: true });
  assert.deepEqual(decoded.metadata, { format: 'host-package-v1', packageName: 'fixture-host', version: '1.2.3', engines: {}, hostOnly: false });
  const ctx = {};
  evaluate(prepared.source).apply(ctx, decoded.config);
  assert.deepEqual(ctx.result, [7, 42, 'local-dependency', true]);
  assert.equal(await readFile(join(directory, 'index.mjs'), 'utf8'), before);
});

test('package importer never executes package lifecycle scripts or top-level plugin code', async t => {
  const directory = await fixture(t, {
    'index.js': 'throw new Error("must not run while preparing"); module.exports = { apply() {} };',
  }, { scripts: { prepare: 'exit 23', postinstall: 'exit 24' } });
  const prepared = await preparePackage(directory);
  assert.match(decodeManagedSource(prepared.source).code, /must not run while preparing/);
});

test('CommonJS main, exports condition ordering and builtins remain usable', async t => {
  const directory = await fixture(t, {
    'host.cjs': 'const { basename } = require("node:path"); module.exports = (ctx) => { ctx.value = basename("/tmp/value"); };',
  }, { main: './missing.js', exports: { '.': { node: './host.cjs', import: './missing.js' } } });
  const prepared = await preparePackage(directory);
  const ctx = {};
  evaluate(prepared.source)(ctx);
  assert.equal(ctx.value, 'value');
});

test('literal dynamic Node builtin imports survive bundling', async t => {
  const directory = await fixture(t, { 'index.js': 'module.exports = { async apply(ctx) { ctx.path = await import("node:path"); } };' });
  assert.match(decodeManagedSource((await preparePackage(directory)).source).code, /import\("node:path"\)/);
});

test('literal dynamic relative imports with existing JavaScript files are bundled and execute', async t => {
  const directory = await fixture(t, {
    'index.js': 'module.exports = { async apply(ctx) { const value = await import("./lazy.mjs"); ctx.result = value.answer; } };',
    'lazy.mjs': 'export const answer = 42;',
  });
  const prepared = await preparePackage(directory);
  const ctx = {};
  await evaluate(prepared.source).apply(ctx);
  assert.equal(ctx.result, 42);
});

test('client packages require explicit Host-only consent and preserve that metadata', async t => {
  const directory = await fixture(t, { 'index.js': 'module.exports = { apply() {} };' }, { dsh: { client: { platform: 'web' } } });
  await assert.rejects(preparePackage(directory), /Web Client/);
  const prepared = await preparePackage(directory, { hostOnly: true });
  assert.equal(decodeManagedSource(prepared.source).metadata.hostOnly, true);
});

test('missing dependencies are actionable and never installed', async t => {
  const directory = await fixture(t, { 'index.js': 'require("not-installed-stillpoint-fixture"); module.exports = { apply() {} };' });
  await assert.rejects(preparePackage(directory), error => error instanceof ManagedError && /Could not resolve/.test(error.message) && /不会安装依赖/.test(error.message));
});

for (const [name, source] of [
  ['dynamic require', 'module.exports = (ctx, config) => require(config.module);'],
  ['dynamic import', 'module.exports = (ctx, config) => import(config.module);'],
  ['non-builtin dynamic import', 'module.exports = (ctx) => import("./missing-runtime.js");'],
  ['import.meta', 'export const apply = () => import.meta.url;'],
  ['__dirname', 'module.exports = () => __dirname;'],
  ['__filename', 'module.exports = () => __filename;'],
  ['createRequire', 'const { createRequire } = require("node:module"); module.exports = () => createRequire("file:///fixture.js");'],
  ['require.resolve', 'module.exports = () => require.resolve("node:path");'],
  ['native module', 'module.exports = require("./native.node");'],
  ['TypeScript source', 'module.exports = require("./source.ts");'],
]) {
  test(`package importer rejects unsupported ${name}`, async t => {
    const directory = await fixture(t, { 'index.js': source, 'native.node': 'not a real binary', 'source.ts': 'export default 1;' });
    await assert.rejects(preparePackage(directory), ManagedError);
  });
}

test('package entries and relative imports cannot escape their package directory', async t => {
  const directory = await fixture(t, { 'outside.js': 'module.exports = { apply() {} };' });
  const child = join(directory, 'child');
  await mkdir(child);
  await writeFile(join(child, 'package.json'), '{"name":"escaped-entry","main":"../outside.js"}');
  await assert.rejects(preparePackage(child), /Host 入口/);
  await writeFile(join(child, 'package.json'), '{"name":"escaped-import"}');
  await writeFile(join(child, 'index.js'), 'module.exports = require("../outside.js");');
  await assert.rejects(preparePackage(child), /越过插件目录/);
});

test('an explicitly blocked node export does not fall through to default or main', async t => {
  const directory = await fixture(t, { 'index.js': 'module.exports = { apply() {} };' }, {
    main: './index.js', exports: { '.': { node: null, default: './index.js' } },
  });
  await assert.rejects(preparePackage(directory), /Host 入口/);
});

test('unmatched nested export conditions fall through while export arrays are explicit errors', async t => {
  const directory = await fixture(t, { 'index.js': 'module.exports = { apply() {} };' }, {
    exports: { '.': { node: { browser: './missing.js' }, default: './index.js' } },
  });
  assert.equal(typeof evaluate((await preparePackage(directory)).source).apply, 'function');
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'array-exports', exports: ['./missing.js', './index.js'] }));
  await assert.rejects(preparePackage(directory), /exports 数组/);
});

test('null manifests and file paths receive managed errors', async t => {
  const directory = await fixture(t, { 'index.js': 'module.exports = { apply() {} };' });
  await assert.rejects(preparePackage(join(directory, 'index.js')), ManagedError);
  await writeFile(join(directory, 'package.json'), 'null');
  await assert.rejects(preparePackage(directory), /包名/);
});

test('Node engine requirements are checked before importing and retained in metadata', async t => {
  const files = { 'index.js': 'module.exports = { apply() {} };' };
  const incompatible = await fixture(t, files, { engines: { node: '>=999.0.0' } });
  await assert.rejects(preparePackage(incompatible), /插件要求 node/);
  const invalid = await fixture(t, files, { engines: { node: 'not-a-range' } });
  await assert.rejects(preparePackage(invalid), /engines.node 版本范围无效/);
  const compatible = await fixture(t, files, { engines: { node: '>=22' } });
  assert.deepEqual(decodeManagedSource((await preparePackage(compatible)).source).metadata.engines, { node: '>=22' });
});

test('symlinked dependency outside the package is rejected', async t => {
  const directory = await fixture(t, { 'outside.js': 'module.exports = 1;' });
  const child = join(directory, 'child');
  await mkdir(join(child, 'node_modules'), { recursive: true });
  await writeFile(join(child, 'package.json'), '{"name":"linked-host"}');
  await writeFile(join(child, 'index.js'), 'module.exports = require("linked-dependency");');
  try { await symlink(directory, join(child, 'node_modules', 'linked-dependency'), 'junction'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) { t.skip(`symlinks unavailable: ${error.code}`); return; }
    throw error;
  }
  // The linked package resolves to its entry, which lies outside child.
  await writeFile(join(directory, 'index.js'), 'module.exports = 1;');
  await assert.rejects(preparePackage(child), /越过插件目录/);
});

test('paths, manifests and configuration must satisfy explicit boundaries', async t => {
  await assert.rejects(preparePackage('relative-path'), /绝对路径/);
  const directory = await fixture(t, { 'index.js': 'module.exports = { apply() {} };' });
  for (const config of [null, [], 'text', Object.create(null)]) {
    await assert.rejects(preparePackage(directory, { config }), /JSON 对象/);
  }
  const cycle = {}; cycle.self = cycle;
  assert.throws(() => normalizeConfig(cycle), /JSON 对象/);
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'a'.repeat(257) }));
  await assert.rejects(preparePackage(directory), /包名/);
  await writeFile(join(directory, 'package.json'), ' '.repeat(256 * 1024 + 1));
  await assert.rejects(preparePackage(directory), /package.json/);
});

test('encrypted source encoding enforces byte limits and keeps legacy compatibility', () => {
  const config = { text: 'a'.repeat(MAX_CONFIG_BYTES - Buffer.byteLength('{"text":""}')) };
  assert.equal(Buffer.byteLength(JSON.stringify(normalizeConfig(config))), MAX_CONFIG_BYTES);
  assert.throws(() => normalizeConfig({ text: `${config.text}a` }), /256 KiB/);
  const code = 'x'.repeat(MAX_CODE_BYTES);
  assert.equal(decodeManagedSource(encodeManagedSource({ code })).code.length, MAX_CODE_BYTES);
  assert.throws(() => encodeManagedSource({ code: `${code}x` }), /8 MiB/);
  assert.throws(() => encodeManagedSource({ code: `x${'\n'.repeat(MAX_CODE_BYTES - 1)}` }), /10 MiB/);
  assert.throws(() => encodeManagedSource({ code: '' }), /不能为空/);
  assert.ok(MAX_MANAGED_SOURCE_BYTES > MAX_CODE_BYTES);
  assert.deepEqual(decodeManagedSource('module.exports = () => {};'), {
    code: 'module.exports = () => {};', config: {}, metadata: { format: 'legacy-cjs' },
  });
  assert.throws(() => decodeManagedSource('// stillpoint-host-package-v1\nnot-json'), /格式无效/);
});

test('oversized input is refused before its contents are compiled', async t => {
  const directory = await fixture(t, { 'index.js': ' '.repeat(32 * 1024 * 1024 + 1) });
  await assert.rejects(preparePackage(directory), /32 MiB/);
});
