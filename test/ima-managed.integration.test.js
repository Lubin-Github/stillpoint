import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { ManagedPlugins } from '../managed.js';
import { decodeManagedSource, preparePackage } from '../package-import.js';

// Opt in under Desktop's ASAR-aware Electron runtime. No user profile, server,
// saved credentials, or network is used. The sibling IMA checkout stays read-only.
test('original IMA Host package registers, executes and unloads in real Cordis', {
  skip: !process.versions.electron || !process.env.DSH_INSTALL_DIR,
  timeout: 30000,
}, async t => {
  const directory = process.env.STILLPOINT_IMA_PACKAGE || resolve(dirname(fileURLToPath(import.meta.url)), '../../dsh-tencent-ima');
  try { await stat(join(directory, 'package.json')); }
  catch { t.skip('Set STILLPOINT_IMA_PACKAGE to the original IMA checkout'); return; }
  const manifestBefore = await readFile(join(directory, 'package.json'), 'utf8');
  const entryBefore = await readFile(join(directory, 'index.js'), 'utf8');
  const temp = await mkdtemp(join(os.tmpdir(), 'stillpoint-ima-host-'));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const dsh = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const { Context } = dsh('@deepseek-ai/cordis');
  const sessionData = dsh('@deepseek-ai/dsh-session-data-persisted');
  const sessionProjections = dsh('@deepseek-ai/dsh-session-projection');
  const systemPrompt = dsh('@deepseek-ai/dsh-system-prompt');
  const tools = dsh('@deepseek-ai/dsh-tools');
  const nativeRegistry = dsh('@deepseek-ai/dsh-tool-registry-native');
  const connection = dsh('@deepseek-ai/dsh-client-connection');
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(sessionData.default);
  await root.plugin(sessionProjections.default);
  await root.plugin(systemPrompt.default);
  await root.plugin(tools.default);
  await root.plugin(nativeRegistry);
  await root.plugin(connection);
  assert.ok(root.get('systemPrompt'), 'real systemPrompt service must mount');
  assert.ok(root.get('tools'), 'real tools service must mount');
  assert.ok(root.get('connection'), 'real connection service must mount');

  const requests = [];
  const uploadName = '真实验收.md';
  const uploadBytes = Buffer.from('# Upload fixture\n真实路由二进制上传\n');
  const uploadCredential = {
    bucket_name: 'fixture-bucket', region: 'ap-shanghai', cos_key: 'fixtures/upload.md',
    secret_id: 'fixture-secret-id', secret_key: 'fixture-secret-key', token: 'fixture-token',
    start_time: Math.floor(Date.now() / 1000) - 60, expired_time: Math.floor(Date.now() / 1000) + 3600,
  };
  let denyUpload = false;
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin === 'https://fixture-bucket.cos.ap-shanghai.myqcloud.com') {
      assert.equal(url.pathname, '/fixtures/upload.md');
      assert.equal(init.method, 'PUT');
      assert.equal(init.redirect, 'error');
      assert.deepEqual(init.body, uploadBytes);
      assert.equal(init.headers['content-length'], String(uploadBytes.length));
      assert.equal(init.headers['content-type'], 'text/markdown');
      assert.equal(init.headers['x-cos-security-token'], uploadCredential.token);
      assert.equal(init.headers['x-cos-forbid-overwrite'], 'true');
      assert.equal(init.headers['ima-openapi-apikey'], undefined);
      assert.match(init.headers.authorization, /^q-sign-algorithm=sha1&q-ak=fixture-secret-id&/);
      assert.match(init.headers.authorization, /&q-signature=[0-9a-f]{40}$/);
      requests.push({ endpoint: 'cos_put' });
      return new Response(null, { status: 200 });
    }
    assert.equal(url.origin, 'https://ima.qq.com', 'unexpected outbound request');
    assert.equal(init.method, 'POST');
    const endpoint = url.pathname.split('/').at(-1);
    const body = JSON.parse(init.body);
    requests.push({ endpoint, body });
    let data;
    if (endpoint === 'search_knowledge_base') {
      data = { info_list: [{ kb_id: 'kb_fixture', kb_name: 'Fixture library' }], is_end: true, next_cursor: '' };
    } else if (endpoint === 'get_knowledge_list') {
      data = { knowledge_list: [{ media_id: 'note_fixture', title: 'Fixture note', media_type: 11 }], is_end: true, next_cursor: '' };
    } else if (endpoint === 'get_media_info') {
      data = { media_type: 11, notebook_ext_info: { notebook_id: 'doc_fixture' } };
    } else if (endpoint === 'get_doc_content') {
      data = { content: '真实 Host 集成验收，量子香蕉 searchable fixture body.' };
    } else if (endpoint === 'check_repeated_names') {
      assert.deepEqual(body, { knowledge_base_id: 'kb_fixture', folder_id: 'folder_fixture', params: [{ name: uploadName, media_type: 7 }] });
      if (denyUpload) return Response.json({ code: 110030, msg: 'fixture-key should never leak' });
      data = { results: [{ name: uploadName, is_repeated: false }] };
    } else if (endpoint === 'create_media') {
      assert.deepEqual(body, { knowledge_base_id: 'kb_fixture', file_name: uploadName, file_ext: 'md', file_size: uploadBytes.length, content_type: 'text/markdown' });
      data = { media_id: 'uploaded_fixture', cos_credential: uploadCredential };
    } else if (endpoint === 'add_knowledge') {
      assert.deepEqual(body, {
        knowledge_base_id: 'kb_fixture', folder_id: 'folder_fixture', title: uploadName, media_id: 'uploaded_fixture', media_type: 7,
        file_info: { cos_key: uploadCredential.cos_key, file_name: uploadName, file_size: uploadBytes.length },
      });
      data = { media_id: 'uploaded_fixture' };
    } else {
      assert.fail(`unexpected IMA endpoint: ${endpoint}`);
    }
    return Response.json({ code: 0, data });
  });

  const prepared = await preparePackage(directory, {
    hostOnly: true,
    config: { clientId: 'fixture-client', apiKey: 'fixture-key', indexDir: join(temp, 'index'), syncEnabled: false },
  });
  assert.equal(prepared.name, 'dsh-tencent-ima');
  assert.equal(decodeManagedSource(prepared.source).metadata.hostOnly, true);
  const managed = new ManagedPlugins(root);
  t.after(() => managed.unmountAll());
  const item = { id: 'ima-integration', ...prepared };
  const handler = root.connection.createSharedFetchHandler('/api');
  const peer = root.connection.browserPeer;
  const route = async (action, params = {}) => {
    const response = await handler.fetch(new Request('http://127.0.0.1/api/dsh-ima', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...params }),
    }), peer);
    return { status: response.status, body: await response.json() };
  };
  let nextCall = 0;
  const execute = async (name, args) => {
    const batch = await root.tools.execute({
      calls: [{ type: 'tool-call', id: `fixture-${++nextCall}`, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    assert.equal(batch.results.length, 1);
    const result = batch.results[0].result;
    assert.equal(result.isError, false, JSON.stringify(result));
    return result.value;
  };

  // Run first while node:sqlite's dynamic import cache is cold in this process.
  await t.test('immediate managed unload drains original IMA SQLite initialization', async () => {
    const raceDirectory = join(temp, 'managed-init-race');
    const racePackage = await preparePackage(directory, {
      hostOnly: true,
      config: { clientId: 'fixture-client', apiKey: 'fixture-key', indexDir: raceDirectory, syncEnabled: false },
    });
    const raceItem = { id: 'ima-managed-init-race', ...racePackage };
    await managed.mount(raceItem);
    const database = join(raceDirectory, 'index.sqlite');
    const before = { database: existsSync(database), wal: existsSync(`${database}-wal`), shm: existsSync(`${database}-shm`) };
    // No awaited status/search between mount and unload: preserve the init race.
    await managed.unmount(raceItem.id);
    assert.equal(existsSync(database), true, 'tracked initialization should have opened the database');
    assert.equal(existsSync(`${database}-wal`), false, 'SQLite WAL should disappear after DB.close');
    assert.equal(existsSync(`${database}-shm`), false, 'SQLite shared memory should disappear after DB.close');
    assert.deepEqual(root.tools.getAll(), []);
    assert.equal((await handler.fetch(new Request('http://127.0.0.1/api/dsh-ima'), peer)).status, 404);
    t.diagnostic(`SQLite files before immediate unload: ${JSON.stringify(before)}; after: database only`);
  });
  await managed.mount(item);
  const expected = [
    'ima_search_knowledge_base', 'ima_get_knowledge_base', 'ima_get_knowledge_list',
    'ima_search_knowledge', 'ima_get_media_info', 'ima_get_note_content',
    'ima_get_addable_knowledge_base_list', 'ima_import_urls', 'ima_upload_file',
    'ima_search_content', 'ima_sync_index',
  ].sort();
  assert.deepEqual(root.tools.getAll().map(tool => tool.name).sort(), expected);
  assert.equal(handler.requestBodyMode({ method: 'POST', url: new URL('http://127.0.0.1/api/dsh-ima/upload') }), 'streaming');
  const status = await handler.fetch(new Request('http://127.0.0.1/api/dsh-ima'), peer);
  assert.equal(status.status, 200);
  const statusBody = await status.json();
  assert.equal(statusBody.configured, true);
  assert.equal(statusBody.source, 'config');
  assert.equal(JSON.stringify(statusBody).includes('fixture-key'), false);
  const indexStatus = await route('indexStatus');
  assert.equal(indexStatus.status, 200);
  assert.equal(indexStatus.body.index.available, true, JSON.stringify(indexStatus.body));
  assert.equal(indexStatus.body.index.syncEnabled, false);
  assert.equal(requests.length, 0, 'mount and status must not start synchronization');

  await t.test('real streaming upload route validates input and completes signed COS upload', async () => {
    const uploadUrl = 'http://127.0.0.1/api/dsh-ima/upload';
    const wrongType = await handler.fetch(new Request(uploadUrl, { method: 'POST' }), peer);
    assert.equal(wrongType.status, 415);
    assert.equal((await wrongType.json()).ok, false);
    const malformed = await handler.fetch(new Request(uploadUrl, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', 'X-Ima-Kb': '%zz' }, body: new Uint8Array([1]),
    }), peer);
    assert.equal(malformed.status, 400);
    assert.match((await malformed.json()).error, /编码错误/);
    assert.equal(requests.length, 0, 'invalid streaming requests must fail before upstream');
    const uploadRequest = () => new Request(uploadUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream', 'content-length': String(uploadBytes.length),
        'X-Ima-Kb': 'kb_fixture', 'X-Ima-Folder': 'folder_fixture', 'X-Ima-Name': encodeURIComponent(uploadName),
      },
      body: uploadBytes,
    });
    denyUpload = true;
    const denied = await handler.fetch(uploadRequest(), peer);
    assert.equal(denied.status, 502);
    const deniedBody = await denied.json();
    assert.match(deniedBody.error, /写入权限/);
    assert.equal(JSON.stringify(deniedBody).includes('fixture-key'), false);
    assert.deepEqual(requests.map(request => request.endpoint), ['check_repeated_names']);
    denyUpload = false;
    const beforeUpload = requests.length;
    const uploaded = await handler.fetch(uploadRequest(), peer);
    assert.equal(uploaded.status, 200);
    assert.deepEqual(await uploaded.json(), {
      ok: true, name: uploadName, mediaId: 'uploaded_fixture', syncScheduled: false, tracked: false,
    });
    assert.deepEqual(requests.slice(beforeUpload).map(request => request.endpoint), [
      'check_repeated_names', 'create_media', 'cos_put', 'add_knowledge',
    ]);
  });

  const listed = await execute('ima_search_knowledge_base', { query: '', limit: 1 });
  assert.equal(listed.info_list[0].kb_id, 'kb_fixture');
  // IMA 0.4 syncs only explicitly tracked scopes. Add the fixture base and note
  // through the Host route before exercising sync through Stillpoint.
  const addedBase = await route('addKnowledgeBase', { knowledgeBaseId: 'kb_fixture' });
  assert.equal(addedBase.status, 200, JSON.stringify(addedBase.body));
  const addedNote = await route('addKnowledgeDocument', { knowledgeBaseId: 'kb_fixture', mediaId: 'note_fixture' });
  assert.equal(addedNote.status, 200, JSON.stringify(addedNote.body));
  assert.equal(addedNote.body.syncScheduled, false);
  // IMA's sync throttle unrefs its timers; hold the loop only during this call.
  const keepAlive = setInterval(() => {}, 1000);
  let synced;
  try { synced = await execute('ima_sync_index', { knowledge_base_ids: ['kb_fixture'], mode: 'deep' }); }
  finally { clearInterval(keepAlive); }
  assert.equal(synced.index.docs.indexed, 1);
  const callsBeforeSearch = requests.length;
  const found = await execute('ima_search_content', { query: '量子香蕉', mode: 'local', limit: 3 });
  assert.equal(found.total, 1);
  assert.equal(found.items[0].mediaId, 'note_fixture');
  assert.match(found.items[0].snippet, /量子香蕉/);
  assert.equal(requests.length, callsBeforeSearch, 'local search must not call upstream');
  const routed = await route('searchContent', { query: '量子香蕉', mode: 'local' });
  assert.equal(routed.status, 200);
  assert.equal(routed.body.items[0].mediaId, 'note_fixture');
  assert.equal((await route('notAnAction')).status, 400);

  await managed.unmount(item.id);
  assert.deepEqual(root.tools.getAll(), []);
  assert.equal((await handler.fetch(new Request('http://127.0.0.1/api/dsh-ima'), peer)).status, 404);
  assert.equal((await handler.fetch(new Request('http://127.0.0.1/api/dsh-ima/upload', { method: 'POST' }), peer)).status, 404);
  // Reload the exact encrypted-source envelope against the persisted temp index.
  await managed.mount(item);
  assert.deepEqual(root.tools.getAll().map(tool => tool.name).sort(), expected);
  const reloaded = await execute('ima_search_content', { query: '量子香蕉', mode: 'local' });
  assert.equal(reloaded.total, 1);
  await managed.unmountAll();
  assert.deepEqual(root.tools.getAll(), []);
  assert.equal(await readFile(join(directory, 'package.json'), 'utf8'), manifestBefore);
  assert.equal(await readFile(join(directory, 'index.js'), 'utf8'), entryBefore);
});
