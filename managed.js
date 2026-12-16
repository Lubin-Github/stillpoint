import { createRequire, isBuiltin } from 'node:module';
import { compileFunction, constants } from 'node:vm';
import { decodeManagedSource, ManagedError, validateEngines } from './package-import.js';
import { ManagedWork } from './managed-work.js';

const hostRequire = createRequire(import.meta.url);
function requireBuiltin(name) {
  if (typeof name !== 'string' || !isBuiltin(name)) throw new ManagedError('托管代码仍依赖外部模块。请重新从准备好依赖的普通插件目录导入。');
  return hostRequire(name);
}

function loadEntry(item, { code, config, metadata }) {
  const mod = { exports: {} };
  const execute = compileFunction(code.replace(/^\uFEFF?#![^\n]*/, ''), ['module', 'exports', 'require'], {
    filename: `dsh-managed-${item.id}.cjs`,
    // Bundled dynamic imports have been checked to be literal Node builtins.
    // Node owns their cache; private plugin modules stay in this closure only.
    ...(metadata.format === 'host-package-v1' && { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }),
  });
  execute.call(mod.exports, mod, mod.exports, requireBuiltin);
  const plugin = mod.exports?.default ?? mod.exports;
  if (typeof plugin !== 'function' && typeof plugin?.apply !== 'function') {
    throw new ManagedError('Host 入口必须导出 apply(ctx, config)、函数或 Cordis Service 类。');
  }
  return { plugin, config, metadata };
}

function startupError(error) {
  if (error instanceof ManagedError) return error;
  if (/without inject/.test(error?.message ?? '')) return new ManagedError('插件访问了未声明的服务，请在普通插件的 inject 中声明所需依赖。');
  if (error?.name === 'ValidationError') return new ManagedError('插件配置未通过 Config 校验，请检查配置字段和类型后重试。');
  return new ManagedError('托管插件启动失败。请检查 Host 入口、配置和依赖；仍保留原加密数据。');
}

// No disk module loader or private require.cache is used. This is a lifecycle
// adapter for trusted Host code, not a permissions sandbox.
export class ManagedPlugins {
  constructor(ctx, { workTimeoutMs = 30_000 } = {}) {
    this.ctx = ctx;
    this.entries = new Map();
    this.workTimeoutMs = workTimeoutMs;
  }

  list() {
    return Array.from(this.entries.values(), ({ id, name, metadata }) => ({ id, name, ...(metadata?.hostOnly && { hostOnly: true }) }));
  }

  async mount(item) {
    if (this.entries.has(item.id)) throw new ManagedError('该托管条目已经加载，请先卸载。');
    let fiber;
    let cleanupFailed = false;
    const work = new ManagedWork(this.workTimeoutMs);
    const setups = [];
    let observingStartup = true;
    const wrapDisposer = dispose => {
      let called = false;
      let completion;
      return function (...args) {
        if (called) return completion;
        called = true;
        try {
          const result = work.run(() => dispose.apply(this, args));
          if (result?.then) return completion = Promise.resolve(result).catch(() => { cleanupFailed = true; });
          return completion = result;
        } catch { cleanupFailed = true; }
      };
    };
    // Keep all Cordis effect forms, including generator final return values.
    const wrapEffect = effect => {
      if (typeof effect === 'function') return wrapDisposer(effect);
      if (effect == null) return effect;
      if (effect.then) return Promise.resolve(effect).then(wrapEffect);
      if (effect[Symbol.iterator]) return { *[Symbol.iterator]() {
        const iter = work.run(() => effect[Symbol.iterator]());
        while (true) { const step = work.run(() => iter.next()); if (step.done) return wrapEffect(step.value); yield wrapEffect(step.value); }
      } };
      if (effect[Symbol.asyncIterator]) return { async *[Symbol.asyncIterator]() {
        const iter = work.outside(() => effect[Symbol.asyncIterator]());
        while (true) {
          // V8 async-generator scaffolding can keep pending internal promises
          // after iteration has completed. Await the iterator contract itself;
          // detached work inside its body must be explicitly awaited by it.
          const next = work.outside(() => iter.next());
          const step = await next;
          if (step.done) return wrapEffect(step.value);
          yield wrapEffect(step.value);
        }
      } };
      return effect;
    };
    const serviceProxy = (service, kind, owner) => service && new Proxy(service, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (kind === 'connection' && key === 'fetch') return serviceProxy(value, 'route', owner);
        if (typeof value !== 'function') return value;
        if (!['register', 'registerUpgrade', 'registerFallback'].includes(key)) return value.bind(target);
        return (...args) => {
          try {
            if (kind === 'webServer') return work.outside(() => owner.effect(() => wrapDisposer(value.apply(target, args)), 'Stillpoint: managed route'));
            return value.apply(target, args);
          } catch (error) {
            const message = String(error?.message ?? '');
            if (error?.name === 'ToolCompositionError' || /duplicate|already|conflict|reserved/i.test(message)) {
              throw new ManagedError(kind === 'tools'
                ? '工具名称冲突。请先通过 DSH 插件管理停用提供同名工具的普通条目，或移除重复托管条目。'
                : '路由冲突。请先通过 DSH 插件管理停用占用同一路由的普通条目，或移除重复托管条目。');
            }
            throw error;
          }
        };
      },
    });
    const proxies = new WeakMap();
    const wrapContext = ctx => {
      if (proxies.has(ctx)) return proxies.get(ctx);
      const proxy = new Proxy(ctx, {
        get(target, key) {
          if (key === 'effect') return (execute, label) => {
            // Cordis may create dormant async-generator bookkeeping promises.
            // Only plugin work belongs to this owner, not Cordis internals.
            const effect = work.outside(() => target.effect(() => wrapEffect(work.run(execute)), label));
            // Observe asynchronous setup even if the plugin forgets to await it.
            if (observingStartup && effect?.then) {
              const setup = work.outside(() => Promise.resolve(effect));
              setup.catch(() => {});
              setups.push(setup);
            }
            return effect;
          };
          const value = Reflect.get(target, key, target);
          if (key === 'tools' || key === 'connection' || key === 'webServer') return serviceProxy(value, key, target);
          if (key === 'get') return (name, ...args) => {
            const result = value.call(target, name, ...args);
            return ['tools', 'connection', 'webServer'].includes(name) ? serviceProxy(result, name, target) : result;
          };
          if (['extend', 'isolate', 'intercept'].includes(key) && typeof value === 'function') {
            return (...args) => wrapContext(value.apply(target, args));
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      proxies.set(ctx, proxy);
      return proxy;
    };
    try {
      const decoded = decodeManagedSource(item.source);
      await validateEngines(decoded.metadata.engines);
      const { plugin: original, config, metadata } = work.run(() => loadEntry(item, decoded));
      let started = false;
      let plugin;
      const isClass = typeof original === 'function' && (/^class\s/.test(Function.prototype.toString.call(original))
        || typeof original.prototype?.[Symbol.for('cordis.init')] === 'function');
      if (isClass && metadata.format !== 'legacy-cjs') {
        // Cordis detects constructable functions itself, preserving Service init
        // hooks, Config, inject, and provide through the function proxy.
        plugin = new Proxy(original, {
          apply(target, receiver, args) {
            const result = work.run(() => Reflect.apply(target, receiver, [wrapContext(args[0]), args[1]]));
            started = true;
            return wrapEffect(result);
          },
          construct(target, args, newTarget) {
            const instance = work.run(() => Reflect.construct(target, [wrapContext(args[0]), args[1]], newTarget));
            const initKey = Symbol.for('cordis.init');
            const init = instance[initKey];
            if (typeof init === 'function') Object.defineProperty(instance, initKey, {
              configurable: true,
              value: (...initArgs) => wrapEffect(work.run(() => init.apply(instance, initArgs))),
            });
            started = true;
            return instance;
          },
        });
      } else {
        plugin = {
          ...original,
          inject: original.inject,
          Config: original.Config,
          provide: original.provide,
          name: `lock-gate-managed-${item.id}`,
          apply(ctx, effectiveConfig) {
            const result = work.run(() => typeof original === 'function'
              ? original(wrapContext(ctx), effectiveConfig)
              : original.apply(wrapContext(ctx), effectiveConfig));
            started = true;
            return wrapEffect(result);
          },
        };
      }
      fiber = this.ctx.plugin(plugin, config);
      await work.wait(fiber);
      for (let index = 0; index < setups.length; index++) await work.wait(setups[index]);
      if (!started) throw new ManagedError('插件所需的 inject 服务尚未就绪。请启用提供这些服务的 DSH 插件后重试。');
      this.entries.set(item.id, { id: item.id, name: item.name, metadata, fiber, work, cleanupFailed: () => cleanupFailed });
    } catch (error) {
      try { await work.settle(); } catch { /* A registered disposer may cancel a persistent worker. */ }
      try { await work.wait(fiber?.dispose()); } catch { cleanupFailed = true; }
      try { await work.settle(); } catch { cleanupFailed = true; }
      work.close();
      const failure = startupError(error);
      if (cleanupFailed) {
        failure.cleanupFailed = true;
        failure.message = '托管插件启动失败且回滚清理异常，请重启 DSH；原加密数据仍保留。';
      }
      throw failure;
    } finally {
      observingStartup = false;
      setups.length = 0;
    }
  }

  async mountAll(items) {
    const mounted = [];
    try {
      for (const item of items) { await this.mount(item); mounted.push(item.id); }
    } catch (error) {
      for (const id of mounted.reverse()) {
        try { await this.unmount(id); } catch { error.cleanupFailed = true; }
      }
      throw error;
    }
  }

  async unmount(id) {
    const entry = this.entries.get(id);
    if (!entry) return;
    try {
      try { await entry.work.settle(); } catch { /* Dispose must get a chance to cancel long-lived work. */ }
      await entry.work.wait(entry.fiber.dispose());
      await entry.work.settle();
      if (entry.cleanupFailed()) throw new ManagedError('托管插件清理失败，请重启 DSH。');
    } finally {
      entry.work.close();
      this.entries.delete(id);
    }
  }

  async unmountAll() {
    let failed = false;
    for (const id of Array.from(this.entries.keys()).reverse()) {
      try { await this.unmount(id); } catch { failed = true; }
    }
    if (failed) throw new ManagedError('托管插件清理失败，请重启 DSH。');
  }
}
