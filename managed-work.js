import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import { ManagedError } from './package-import.js';

const owners = new AsyncLocalStorage();
const pending = new Map();
let users = 0;
const hook = createHook({
  init(id, type) {
    const owner = owners.getStore();
    if (type !== 'PROMISE' || !owner || owner.closed) return;
    owner.pending.add(id);
    pending.set(id, owner);
  },
  promiseResolve(id) {
    const owner = pending.get(id);
    if (!owner) return;
    pending.delete(id);
    owner.pending.delete(id);
    if (!owner.pending.size) owner.notify?.();
  },
});

// Own the promise chains created by plugin initialization/effects and timer
// callbacks inherited from them. In particular, a fire-and-forget initializer
// must finish before its synchronous cleanup is called. This does not discover
// arbitrary native handles or resources created outside these async contexts.
export class ManagedWork {
  constructor(timeoutMs = 30_000) {
    this.pending = new Set();
    this.timeoutMs = timeoutMs;
    this.closed = false;
    if (!users++) hook.enable();
  }

  run(callback) { return owners.run(this, callback); }
  outside(callback) { return owners.exit(callback); }

  async wait(value) {
    let timer;
    try {
      return await Promise.race([value, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ManagedError('托管插件生命周期操作在 30 秒内未结束，无法确认启动或清理完成；请重启 DSH。')), this.timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }

  async settle() {
    if (!this.pending.size) return;
    let timer;
    try {
      await new Promise((resolve, reject) => {
        this.notify = resolve;
        timer = setTimeout(() => reject(new ManagedError('托管插件后台工作在 30 秒内未结束，无法确认彻底清理。请等待任务结束后重试，必要时重启 DSH。')), this.timeoutMs);
      });
    } finally {
      clearTimeout(timer);
      this.notify = undefined;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const id of this.pending) pending.delete(id);
    this.pending.clear();
    if (!--users) hook.disable();
  }
}
