import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManagedPlugins } from '../managed.js';
import { encodeManagedSource, ManagedError } from '../package-import.js';

// Use only isolated Context instances. No loader, profile, credentials or network.
const runtimeOptions = {
  skip: !process.versions.electron || !process.env.DSH_INSTALL_DIR,
  timeout: 15000,
};
const dsh = runtimeOptions.skip ? null : createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));

function item(id, code, config = {}, legacy = false) {
  return { id, name: id, source: legacy ? code : encodeManagedSource({ code, config, metadata: { format: 'host-package-v1' } }) };
}

function setup(t, options) {
  const { Context } = dsh('@deepseek-ai/cordis');
  const root = new Context();
  const probe = { events: [], config: undefined };
  root.provide('probe', probe);
  const managed = new ManagedPlugins(root, options);
  t.after(async () => {
    try { await managed.unmountAll(); } finally { await root.fiber.dispose(); }
  });
  return { root, probe, managed };
}

test('real Cordis honors inject readiness and permits a retry after dependencies arrive', runtimeOptions, async t => {
  const { root, probe, managed } = setup(t);
  const plugin = item('dependency', `module.exports = {
    inject: ['probe', 'fixtureDependency'],
    apply(ctx) { ctx.probe.events.push(ctx.fixtureDependency.value); }
  };`);
  await assert.rejects(managed.mount(plugin), /inject/);
  assert.deepEqual(managed.list(), []);
  root.provide('fixtureDependency', { value: 'ready' });
  await managed.mount(plugin);
  assert.deepEqual(probe.events, ['ready']);
  await managed.unmountAll();
  assert.deepEqual(managed.list(), []);
});

test('real Cordis rejects undeclared service access and rolls back its fiber', runtimeOptions, async t => {
  const { root, managed } = setup(t);
  const { Service } = dsh('@deepseek-ai/cordis');
  await root.plugin(class RestrictedService extends Service {
    constructor(ctx) { super(ctx, 'restrictedService'); }
    read() { return 'restricted'; }
  });
  await assert.rejects(managed.mount(item('undeclared', 'module.exports = (ctx) => { ctx.restrictedService.read(); };')), /未声明的服务/);
  assert.deepEqual(managed.list(), []);
});

test('Standard Schema Config validates, transforms and receives stored package config', runtimeOptions, async t => {
  const { probe, managed } = setup(t);
  const code = `module.exports = {
    inject: ['probe'],
    Config: { '~standard': { version: 1, vendor: 'fixture', validate(value) {
      return typeof value.count === 'number'
        ? { value: { count: value.count + 1 } }
        : { issues: [{ message: 'count must be numeric', path: ['count'] }] };
    } } },
    apply(ctx, config) { ctx.probe.config = config; }
  };`;
  await assert.rejects(managed.mount(item('config', code, { count: 'bad' })), /Config 校验/);
  assert.deepEqual(managed.list(), []);
  await managed.mount(item('config', code, { count: 4 }));
  assert.deepEqual(probe.config, { count: 5 });
});

for (const [name, register] of [
  ['sync function', `ctx.effect(() => () => { ctx.probe.events.push('bad'); throw Error('cleanup fixture'); });`],
  ['async function', `ctx.effect(() => async () => { await Promise.resolve(); ctx.probe.events.push('bad'); throw Error('cleanup fixture'); });`],
  ['promised cleanup', `ctx.effect(async () => { await Promise.resolve(); return () => { ctx.probe.events.push('bad'); throw Error('cleanup fixture'); }; });`],
  ['generator yield', `ctx.effect(function* () { yield () => { ctx.probe.events.push('bad'); throw Error('cleanup fixture'); }; });`],
  ['generator return', `ctx.effect(function* () { return () => { ctx.probe.events.push('bad'); throw Error('cleanup fixture'); }; });`],
  ['async generator yield', `ctx.effect(async function* () { yield async () => { await Promise.resolve(); ctx.probe.events.push('bad'); throw Error('cleanup fixture'); }; });`],
  ['async generator return', `ctx.effect(async function* () { return async () => { await Promise.resolve(); ctx.probe.events.push('bad'); throw Error('cleanup fixture'); }; });`],
]) {
  test(`real Cordis reports ${name} cleanup failures while continuing other cleanup`, runtimeOptions, async t => {
    const { probe, managed } = setup(t, { workTimeoutMs: 30 });
    await managed.mount(item(`cleanup-${name}`, `module.exports = {
      inject: ['probe'],
      apply(ctx) {
        ctx.effect(() => () => ctx.probe.events.push('before'));
        ${register}
        ctx.effect(() => () => ctx.probe.events.push('after'));
      }
    };`));
    await assert.rejects(managed.unmount(`cleanup-${name}`), /清理失败/);
    assert.deepEqual(probe.events.slice().sort(), ['after', 'bad', 'before']);
    assert.deepEqual(managed.list(), []);
    await managed.unmount(`cleanup-${name}`);
    assert.equal(probe.events.length, 3, 'disposers run only once');
  });
}

test('plugin final disposer failures are reported for function and object exports', runtimeOptions, async t => {
  for (const asFunction of [false, true]) {
    const { managed, probe } = setup(t);
    const apply = `(ctx) => { ctx.effect(() => () => ctx.probe.events.push('effect')); return () => { ctx.probe.events.push('return'); throw Error('returned cleanup'); }; }`;
    const code = asFunction
      ? `module.exports = ${apply}; module.exports.inject = ['probe'];`
      : `module.exports = { inject: ['probe'], apply: ${apply} };`;
    await managed.mount(item('returned-cleanup', code));
    await assert.rejects(managed.unmountAll(), /清理失败/);
    assert.deepEqual(probe.events.slice().sort(), ['effect', 'return']);
  }
});

test('ordinary function Host exports keep their returned cleanup', runtimeOptions, async t => {
  const { probe, managed } = setup(t);
  await managed.mount(item('ordinary-function', `module.exports = function fixture(ctx) {
    ctx.probe.events.push('started');
    return () => ctx.probe.events.push('cleaned');
  }; module.exports.inject = ['probe'];`));
  await managed.unmountAll();
  assert.deepEqual(probe.events, ['started', 'cleaned']);
});

for (const viaEffect of [false, true]) {
  test(`immediate unload waits for fire-and-forget ${viaEffect ? 'effect' : 'entry'} initialization`, runtimeOptions, async t => {
    const { probe, managed } = setup(t);
    let release;
    probe.gate = new Promise(resolve => { release = resolve; });
    const initialize = `void (async () => {
      await ctx.probe.gate;
      await new Promise(resolve => setTimeout(resolve, 5));
      ctx.probe.events.push('initialized');
    })();`;
    await managed.mount(item('background-initialization', `module.exports = {
      inject: ['probe'], apply(ctx) {
        ${viaEffect ? `ctx.effect(() => { ${initialize} return () => ctx.probe.events.push('cleaned'); });` : `${initialize} return () => ctx.probe.events.push('cleaned');`}
      }
    };`));
    let finished = false;
    const unloading = managed.unmount('background-initialization').then(() => { finished = true; });
    await Promise.resolve();
    const finishedBeforeRelease = finished;
    release();
    await unloading;
    assert.equal(finishedBeforeRelease, false);
    assert.deepEqual(probe.events, ['initialized', 'cleaned']);
    assert.deepEqual(managed.list(), []);
  });
}

for (const asynchronous of [false, true]) {
  for (const viaEffect of [false, true]) {
    const behavior = asynchronous ? 'async generators await initialization before cleanup registration' : 'immediate unload owns fire-and-forget work inside generators';
    test(`${behavior} in ${viaEffect ? 'effects' : 'entries'}`, runtimeOptions, async t => {
      const { probe, managed } = setup(t, { workTimeoutMs: 30 });
      let release;
      probe.gate = new Promise(resolve => { release = resolve; });
      const initialize = `
        await ctx.probe.gate;
        await new Promise(resolve => setTimeout(resolve, 5));
        ctx.probe.events.push('initialized');
      `;
      // Async generator bodies must await their own initialization; detached
      // work inside them is outside the supported tracking contract.
      const body = `${asynchronous ? initialize : `void (async () => { ${initialize} })();`}
        yield () => ctx.probe.events.push('cleaned');`;
      const generator = `${asynchronous ? 'async ' : ''}function* (ctx) { ${body} }`;
      const apply = viaEffect ? `(ctx) => { ctx.effect((${generator}).bind(null, ctx)); }` : generator;
      try {
        const mounting = managed.mount(item('generator-background', `module.exports = { inject: ['probe'], apply: ${apply} };`));
        if (asynchronous) release();
        await mounting;
        if (asynchronous) {
          assert.deepEqual(probe.events, ['initialized']);
          await managed.unmount('generator-background');
          assert.deepEqual(probe.events, ['initialized', 'cleaned']);
          assert.deepEqual(managed.list(), []);
          return;
        }
        const unloading = managed.unmount('generator-background');
        await Promise.resolve();
        const beforeRelease = probe.events.slice();
        release();
        await unloading;
        assert.deepEqual(beforeRelease, []);
        assert.deepEqual(probe.events, ['initialized', 'cleaned']);
        assert.deepEqual(managed.list(), []);
      } finally { release(); }
    });
  }
}

for (const cancellation of ['resolve', 'abort']) {
  test(`persistent workers may ${cancellation} during cleanup after the pre-unload wait expires`, runtimeOptions, async t => {
    const { probe, managed } = setup(t, { workTimeoutMs: 20 });
    const cancel = cancellation === 'abort' ? `const controller = new AbortController();
      const pending = new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
      const cancel = () => controller.abort();` : `let cancel; const pending = new Promise(resolve => { cancel = resolve; });`;
    await managed.mount(item('cancellable-worker', `module.exports = { inject: ['probe'], apply(ctx) {
      ${cancel}
      void (async () => { await pending; ctx.probe.events.push('worker-stopped'); })();
      return () => { ctx.probe.events.push('cleanup'); cancel(); };
    } };`));
    const started = performance.now();
    await managed.unmount('cancellable-worker');
    assert.ok(performance.now() - started < 1000, 'cancellation must complete within a bounded lifecycle operation');
    assert.deepEqual(probe.events, ['cleanup', 'worker-stopped']);
    assert.deepEqual(managed.list(), []);
  });
}

for (const phase of ['startup', 'effect setup', 'cleanup']) {
  test(`a never-settling ${phase} fails within the configured lifecycle timeout`, runtimeOptions, async t => {
    const { probe, managed } = setup(t, { workTimeoutMs: 20 });
    let release;
    probe.gate = new Promise(resolve => { release = resolve; });
    const apply = phase === 'startup'
      ? `async (ctx) => { await ctx.probe.gate; }`
      : phase === 'effect setup'
        ? `(ctx) => { ctx.effect(async () => { await ctx.probe.gate; }); }`
        : `(ctx) => async () => { ctx.probe.events.push('cleanup-start'); await ctx.probe.gate; }`;
    const plugin = item('never-settling', `module.exports = { inject: ['probe'], apply: ${apply} };`);
    try {
      if (phase === 'cleanup') await managed.mount(plugin);
      const started = performance.now();
      await assert.rejects(phase === 'cleanup' ? managed.unmount(plugin.id) : managed.mount(plugin), error => {
        assert.ok(error instanceof ManagedError);
        assert.match(error.message, /未结束|回滚清理异常/);
        if (phase !== 'cleanup') assert.equal(error.cleanupFailed, true);
        return true;
      });
      assert.ok(performance.now() - started < 1000, 'unresolved plugin promises must not hang the caller');
      assert.deepEqual(managed.list(), []);
    } finally {
      // Keep the promise unresolved throughout the assertion; allow the isolated
      // Cordis root to finish disposal only after bounded failure is established.
      release();
    }
  });
}

test('an already invoked asynchronous disposer is awaited once by unload', runtimeOptions, async t => {
  const { probe, managed } = setup(t);
  let release;
  probe.gate = new Promise(resolve => { release = resolve; });
  await managed.mount(item('manual-cleanup', `module.exports = {
    inject: ['probe'], apply(ctx) {
      ctx.probe.stop = ctx.effect(() => async () => {
        ctx.probe.events.push('cleanup-start'); await ctx.probe.gate; ctx.probe.events.push('cleanup-end');
      });
    }
  };`));
  const manual = probe.stop();
  const unloading = managed.unmountAll();
  await Promise.resolve();
  const duringCleanup = probe.events.slice();
  release();
  await Promise.all([manual, unloading]);
  assert.deepEqual(duringCleanup, ['cleanup-start']);
  assert.deepEqual(probe.events, ['cleanup-start', 'cleanup-end']);
});

test('startup failures roll back partial effects and leave the same entry retryable', runtimeOptions, async t => {
  const { probe, managed } = setup(t);
  await assert.rejects(managed.mount(item('retry', `module.exports = {
    inject: ['probe'], apply(ctx) {
      ctx.effect(() => { ctx.probe.events.push('registered'); return () => ctx.probe.events.push('rolled-back'); });
      throw Error('partial setup fixture');
    }
  };`)), /启动失败/);
  assert.deepEqual(probe.events, ['registered', 'rolled-back']);
  assert.deepEqual(managed.list(), []);
  await managed.mount(item('retry', `module.exports = { inject: ['probe'], apply(ctx) { ctx.probe.events.push('retry'); } };`));
  assert.deepEqual(probe.events, ['registered', 'rolled-back', 'retry']);
});

test('unawaited asynchronous effect setup failures trigger rollback', runtimeOptions, async t => {
  const { probe, managed } = setup(t);
  await assert.rejects(managed.mount(item('async-setup', `module.exports = {
    inject: ['probe'], apply(ctx) {
      ctx.effect(() => () => ctx.probe.events.push('rolled-back'));
      ctx.effect(async () => { await Promise.resolve(); throw Error('async setup fixture'); });
    }
  };`)), /启动失败/);
  assert.deepEqual(probe.events, ['rolled-back']);
  assert.deepEqual(managed.list(), []);
});

test('rollback cleanup failure is retained and does not prevent remaining rollback', runtimeOptions, async t => {
  const { probe, managed } = setup(t);
  await assert.rejects(managed.mount(item('bad-rollback', `module.exports = {
    inject: ['probe'], apply(ctx) {
      ctx.effect(() => () => ctx.probe.events.push('good'));
      ctx.effect(() => () => { ctx.probe.events.push('bad'); throw Error('rollback cleanup fixture'); });
      throw Error('startup fixture');
    }
  };`)), error => error instanceof ManagedError && error.cleanupFailed === true && /回滚清理异常/.test(error.message));
  assert.deepEqual(probe.events.slice().sort(), ['bad', 'good']);
  assert.deepEqual(managed.list(), []);
});

test('mountAll rolls back previous entries when a later entry fails', runtimeOptions, async t => {
  const { probe, managed } = setup(t);
  await assert.rejects(managed.mountAll([
    item('first', `module.exports = { inject: ['probe'], apply(ctx) { return () => ctx.probe.events.push('first-cleaned'); } };`),
    item('second', 'module.exports = () => { throw Error("second fixture"); };'),
  ]), /启动失败/);
  assert.deepEqual(probe.events, ['first-cleaned']);
  assert.deepEqual(managed.list(), []);
});

test('legacy CommonJS remains loadable and duplicate IDs fail clearly', runtimeOptions, async t => {
  const { probe, managed } = setup(t);
  const plugin = item('legacy', `module.exports = { inject: ['probe'], apply(ctx) { ctx.probe.events.push('legacy'); return () => ctx.probe.events.push('clean'); } };`, {}, true);
  await managed.mount(plugin);
  await assert.rejects(managed.mount(plugin), /已经加载/);
  assert.deepEqual(probe.events, ['legacy']);
  await managed.unmountAll();
  assert.deepEqual(probe.events, ['legacy', 'clean']);
});

test('literal dynamic builtin imports execute from in-memory Host code', runtimeOptions, async t => {
  const { probe, managed } = setup(t);
  await managed.mount(item('dynamic-builtin', `module.exports = {
    inject: ['probe'], async apply(ctx) { const path = await import('node:path'); ctx.probe.events.push(path.basename('/tmp/fixture')); }
  };`));
  assert.deepEqual(probe.events, ['fixture']);
});

test('stored package engine metadata is revalidated when mounting', runtimeOptions, async t => {
  const { managed } = setup(t);
  const plugin = item('engine-recheck', 'module.exports = () => {};');
  plugin.source = encodeManagedSource({
    code: 'module.exports = () => {};', config: {},
    metadata: { format: 'host-package-v1', engines: { node: '>=999.0.0' } },
  });
  await assert.rejects(managed.mount(plugin), /插件要求 node/);
  assert.deepEqual(managed.list(), []);
});

test('managed webServer registration adapters attach non-owning route disposers to real fibers', runtimeOptions, async t => {
  const { root, managed } = setup(t);
  const routes = new Set();
  root.provide('webServer', {
    register(route) {
      if (routes.has(route.path)) throw Error('duplicate route');
      routes.add(route.path);
      return () => routes.delete(route.path);
    },
  });
  const code = `module.exports = { inject: ['webServer'], apply(ctx) { ctx.webServer.register({ path: '/fixture-owned' }); } };`;
  await managed.mount(item('webserver-owner', code));
  assert.deepEqual([...routes], ['/fixture-owned']);
  await assert.rejects(managed.mount(item('webserver-conflict', code)), /路由冲突/);
  await managed.unmountAll();
  assert.deepEqual([...routes], []);
  await managed.mount(item('webserver-conflict', code));
  await managed.unmountAll();
  assert.deepEqual([...routes], []);
});

test('real WebServer routes are removed on unload without binding a listener', runtimeOptions, async t => {
  const { root, managed } = setup(t);
  const { WebServer } = dsh('@deepseek-ai/dsh-host-webserver');
  // Construct the shipped route registry, but do not invoke its listen init hook.
  const server = new WebServer(root, { host: '127.0.0.1', port: 0, compression: 'none' });
  assert.equal(server.port, undefined);
  const code = `module.exports = { inject: ['webServer'], apply(ctx) {
    ctx.webServer.register({ kind: 'exact', path: '/real-owned', auth: 'anonymous', resource: async () => new Response('owned') });
    ctx.webServer.registerUpgrade({ path: '/real-upgrade', auth: 'anonymous', handler() {} });
    ctx.webServer.registerFallback({ auth: 'anonymous', resource: async () => new Response('fallback') });
  } };`;
  const read = path => server.readResource(new Request(`http://fixture.invalid${path}`), undefined);
  await managed.mount(item('real-webserver-owner', code));
  assert.equal(await (await read('/real-owned')).text(), 'owned');
  assert.equal(await (await read('/fallback')).text(), 'fallback');
  await assert.rejects(managed.mount(item('real-webserver-duplicate', code)), /路由冲突/);
  await managed.unmountAll();
  assert.equal((await read('/real-owned')).status, 404);
  assert.equal((await read('/fallback')).status, 404);
  // Successful re-registration proves the upgrade seat was released too.
  await managed.mount(item('real-webserver-duplicate', code));
  await managed.unmountAll();
  assert.equal(server.port, undefined, 'no socket or network exchange was created');
});

test('constructable Host plugins retain init hooks and cleanup failure reporting', runtimeOptions, async t => {
  const { probe, managed } = setup(t);
  await managed.mount(item('service-class', `module.exports = class FixtureService {
    static inject = ['probe'];
    constructor(ctx, config) { this.ctx = ctx; ctx.provide('fixtureService', this); ctx.probe.events.push(config.message); }
    async [Symbol.for('cordis.init')]() {
      this.ctx.probe.events.push('init');
      return () => { this.ctx.probe.events.push('service-clean'); throw Error('service cleanup fixture'); };
    }
  };`, { message: 'constructed' }));
  assert.deepEqual(probe.events, ['constructed', 'init']);
  await assert.rejects(managed.unmountAll(), /清理失败/);
  assert.deepEqual(probe.events, ['constructed', 'init', 'service-clean']);
});

test('real tool and route conflicts give actionable errors, roll back and permit retry', runtimeOptions, async t => {
  const { root, probe, managed } = setup(t);
  await root.plugin(dsh('@deepseek-ai/dsh-session-data-persisted').default);
  await root.plugin(dsh('@deepseek-ai/dsh-session-projection').default);
  await root.plugin(dsh('@deepseek-ai/dsh-system-prompt').default);
  await root.plugin(dsh('@deepseek-ai/dsh-tools').default);
  await root.plugin(dsh('@deepseek-ai/dsh-tool-registry-native'));
  await root.plugin(dsh('@deepseek-ai/dsh-client-connection'));
  const code = `module.exports = {
    inject: ['tools', 'connection', 'probe'], apply(ctx) { try {
      ctx.tools.register({ name: 'fixture_tool', description: 'fixture', parameters: { type: 'object', properties: {}, additionalProperties: true },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => 'ok' });
      ctx.connection.fetch.register({ path: '/api/fixture-route', methods: ['GET'], requestBody: 'buffered', fetch: async () => new Response('ok') });
    } catch (error) { ctx.probe.failure = error; throw error; } }
  };`;
  const owner = item('owner', code);
  await managed.mount(owner).catch(error => { error.cause = probe.failure; throw error; });
  await assert.rejects(managed.mount(item('duplicate-tool', code)), /工具名称冲突/);
  assert.deepEqual(root.tools.getAll().map(tool => tool.name), ['fixture_tool']);
  await assert.rejects(managed.mount(item('duplicate-route', `module.exports = {
    inject: ['connection'], apply(ctx) { ctx.connection.fetch.register({ path: '/api/fixture-route', methods: ['GET'], requestBody: 'buffered', fetch: async () => new Response('duplicate') }); }
  };`)), /路由冲突/);
  await managed.unmount('owner');
  assert.deepEqual(root.tools.getAll(), []);
  await managed.mount(item('duplicate-tool', code));
  const handler = root.connection.createSharedFetchHandler('/api');
  assert.equal((await handler.fetch(new Request('http://fixture.invalid/api/fixture-route'), root.connection.browserPeer)).status, 200);
  await managed.unmountAll();
  assert.equal((await handler.fetch(new Request('http://fixture.invalid/api/fixture-route'), root.connection.browserPeer)).status, 404);
});
