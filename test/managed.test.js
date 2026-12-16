import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManagedPlugins } from '../managed.js';

function fakeCordis(seen) {
  return {
    plugin(spec) {
      seen.push({ inject: spec.inject });
      const ctx = {
        get tools() {
          if (!spec.inject?.includes?.('tools')) throw new Error('cannot get property "tools" without inject');
          return { register: name => seen.push({ tool: name }) };
        },
        get connection() {
          if (!spec.inject?.includes?.('connection')) throw new Error('cannot get property "connection" without inject');
          return { fetch: { register: route => seen.push({ route: route.path }) } };
        },
      };
      const start = Promise.resolve().then(() => spec.apply(ctx));
      return { then: (resolve, reject) => start.then(resolve, reject), dispose: async () => {} };
    },
  };
}

test('managed plugin object inject is passed to the Cordis fiber', async () => {
  const seen = [];
  const plugins = new ManagedPlugins(fakeCordis(seen));
  await plugins.mount({
    id: 'ima',
    name: 'ima',
    source: `module.exports = {
      inject: ['tools', 'connection'],
      apply(ctx) {
        ctx.tools.register('ima_search');
        ctx.connection.fetch.register({ path: '/api/dsh-ima' });
      },
    };`,
  });
  assert.deepEqual(seen, [
    { inject: ['tools', 'connection'] },
    { tool: 'ima_search' },
    { route: '/api/dsh-ima' },
  ]);
});

test('managed plugin function inject property is passed to the Cordis fiber', async () => {
  const seen = [];
  const plugins = new ManagedPlugins(fakeCordis(seen));
  await plugins.mount({
    id: 'ima-function',
    name: 'ima-function',
    source: `module.exports = (ctx) => { ctx.tools.register('ima_status'); };
      module.exports.inject = ['tools'];`,
  });
  assert.deepEqual(seen, [
    { inject: ['tools'] },
    { tool: 'ima_status' },
  ]);
});
