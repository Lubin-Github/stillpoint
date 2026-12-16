import { build } from 'esbuild';
import { parse } from 'acorn';
import { isBuiltin } from 'node:module';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import semver from 'semver';

export const MAX_CODE_BYTES = 8 * 1024 * 1024;
export const MAX_CONFIG_BYTES = 256 * 1024;
export const MAX_MANAGED_SOURCE_BYTES = 10 * 1024 * 1024;
const PREFIX = '// stillpoint-host-package-v1\n';
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 4096;

export class ManagedError extends Error {
  constructor(message, options) { super(message, options); this.name = 'ManagedError'; }
}

export async function validateEngines(engines = {}) {
  for (const name of ['node', 'dsh']) {
    const range = engines[name];
    if (range === undefined) continue;
    if (typeof range !== 'string' || range.length > 256 || !semver.validRange(range)) {
      throw new ManagedError(`插件 engines.${name} 版本范围无效，请检查普通包的 package.json。`);
    }
    let version = process.versions.node;
    if (name === 'dsh') {
      try {
        const installed = JSON.parse(await readFile(join(process.env.DSH_INSTALL_DIR, 'package.json'), 'utf8'));
        if (installed.name !== '@deepseek-ai/dsh' || !semver.valid(installed.version)) throw new Error();
        version = installed.version;
      } catch { throw new ManagedError('无法确认当前 DSH 版本，不能校验插件 engines.dsh。请从 DSH Host 运行托管导入。'); }
    }
    if (!semver.satisfies(version, range)) throw new ManagedError(`插件要求 ${name} ${range}，当前为 ${version}。请使用兼容插件版本或升级宿主后重试。`);
  }
}

export function normalizeConfig(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)
      || Object.getPrototypeOf(config) !== Object.prototype) throw new ManagedError('插件配置必须是 JSON 对象。');
  let json;
  try { json = JSON.stringify(config); } catch { throw new ManagedError('插件配置必须是 JSON 对象。'); }
  if (Buffer.byteLength(json) > MAX_CONFIG_BYTES) throw new ManagedError('插件配置不能超过 256 KiB。');
  return JSON.parse(json);
}

export function encodeManagedSource({ code, config = {}, metadata = {} }) {
  if (typeof code !== 'string' || !code.trim() || Buffer.byteLength(code) > MAX_CODE_BYTES) {
    throw new ManagedError('Host 代码不能为空，且不能超过 8 MiB。');
  }
  const source = PREFIX + JSON.stringify({ code, config: normalizeConfig(config), metadata });
  if (Buffer.byteLength(source) > MAX_MANAGED_SOURCE_BYTES) throw new ManagedError('打包后的托管内容超过 10 MiB。');
  return source;
}

export function decodeManagedSource(source) {
  if (!source.startsWith(PREFIX)) return { code: source, config: {}, metadata: { format: 'legacy-cjs' } };
  try {
    const value = JSON.parse(source.slice(PREFIX.length));
    if (typeof value.code !== 'string' || Buffer.byteLength(value.code) > MAX_CODE_BYTES
        || !value.metadata || typeof value.metadata !== 'object') throw new Error();
    return { code: value.code, config: normalizeConfig(value.config), metadata: value.metadata };
  } catch { throw new ManagedError('加密的托管插件格式无效，请保留原数据。'); }
}

function contained(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`));
}

function exportTarget(value) {
  if (typeof value === 'string') return value;
  if (value === null) return null;
  if (Array.isArray(value)) throw new ManagedError('暂不支持 exports 数组回退入口，请使用普通 DSH 安装方式或提供单一包根 Host 入口。');
  if (typeof value !== 'object') return undefined;
  // Follow Node's condition order for an import of the Host entry.
  for (const [condition, target] of Object.entries(value)) {
    if (['node', 'import', 'default'].includes(condition)) {
      const result = exportTarget(target);
      if (result !== undefined) return result;
    }
  }
  return undefined;
}

// This is a compatibility check, not a sandbox: trusted Host code can use fs,
// eval, child processes, etc. No original package code executes during import.
function checkRuntimeImports(code) {
  const ast = parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true });
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if ((node.type === 'ImportExpression' && (node.source?.type !== 'Literal' || !isBuiltin(node.source.value))) || node.type === 'MetaProperty') {
      throw new ManagedError('Host 入口含无法内存打包的动态 import/import.meta。请使用普通 DSH 安装方式，或选择无需磁盘资源的 Host 入口。');
    }
    if (node.type === 'Identifier' && ['__dirname', '__filename'].includes(node.name)) {
      throw new ManagedError('Host 入口依赖 __dirname/__filename 磁盘位置。请使用普通 DSH 安装方式，或选择不读取包内磁盘资源的入口。');
    }
    if (node.type === 'Identifier' && node.name === 'createRequire') {
      throw new ManagedError('Host 入口使用 createRequire 磁盘模块加载器。为保证模块缓存隔离，请使用普通 DSH 安装方式。');
    }
    if (node.type === 'MemberExpression' && node.object?.type === 'Identifier'
        && ['require', '__require'].includes(node.object.name)) {
      throw new ManagedError('Host 入口依赖 require.resolve/cache 等磁盘模块接口。当前内存托管不支持，请使用普通 DSH 安装方式。');
    }
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && ['require', '__require'].includes(node.callee.name)) {
      const value = node.arguments[0];
      if (node.arguments.length !== 1 || value?.type !== 'Literal' || typeof value.value !== 'string' || !isBuiltin(value.value)) {
        throw new ManagedError('Host 入口含无法打包的动态 require 或外部模块。请在插件目录预先准备纯 JavaScript 依赖；原生模块请使用普通 DSH 安装方式。');
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
    }
  };
  visit(ast);
}

export async function preparePackage(directory, { config = {}, hostOnly = false } = {}) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new ManagedError('请输入 DSH Host 本机插件目录的绝对路径。');
  config = normalizeConfig(config);
  let root, manifest;
  try {
    root = await realpath(directory);
    if (!(await stat(root)).isDirectory()) throw new ManagedError('当前仅接受 Host 本机插件目录。请先自行准备或解包发布包；Stillpoint 不自动下载、解包或运行包脚本。');
    const manifestPath = await realpath(join(root, 'package.json'));
    if (!contained(root, manifestPath) || (await stat(manifestPath)).size > 256 * 1024) throw new Error();
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    if (error instanceof ManagedError) throw error;
    throw new ManagedError('无法读取该插件目录中的 package.json；请检查绝对路径、权限和文件大小。');
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
      || typeof manifest.name !== 'string' || !manifest.name.trim() || Buffer.byteLength(manifest.name) > 256) throw new ManagedError('package.json 必须包含有效的包名（最多 256 字节）。');
  const engines = Object.fromEntries(['node', 'dsh'].filter(key => manifest.engines?.[key] !== undefined).map(key => [key, manifest.engines[key]]));
  await validateEngines(engines);
  if (manifest.dsh?.client && hostOnly !== true) throw new ManagedError('该包包含 Web Client。当前仅支持 Host，请明确勾选“仅托管 Host”，或使用普通 DSH 安装方式保留完整界面。');
  const exports = manifest.exports;
  const entry = exports !== undefined
    ? exportTarget(typeof exports === 'object' && exports !== null && Object.hasOwn(exports, '.') ? exports['.'] : exports)
    : manifest.main ?? './index.js';
  if (typeof entry !== 'string' || (exports !== undefined && !entry.startsWith('./')) || isAbsolute(entry)
      || entry.includes('\\') || !contained(root, resolve(root, entry))) {
    throw new ManagedError('无法确定包根 Host 入口。需要 exports["."] 的 node/import/default 入口或 main；不自动执行 bundle patch、Agent 预设或多个 profile 条目。');
  }
  let inputBytes = 0;
  const loaded = new Set();
  let result;
  try {
    result = await build({
      absWorkingDir: root, entryPoints: [resolve(root, entry)], bundle: true, write: false,
      platform: 'node', format: 'cjs', target: 'node22', packages: 'bundle',
      sourcemap: false, metafile: true, logLevel: 'silent', legalComments: 'none',
      // Fail instead of silently substituting {} for import.meta.url.
      logOverride: { 'empty-import-meta': 'error', 'unsupported-require-call': 'error', 'unsupported-dynamic-import': 'error' },
      plugins: [{ name: 'stillpoint-boundaries', setup(api) {
        api.onLoad({ filter: /.*/ }, async args => {
          const path = await realpath(args.path);
          if (!contained(root, path)) throw new ManagedError('相对导入或依赖符号链接越过插件目录。请将依赖准备在该目录内，避免链接到目录外。');
          const extension = extname(path).toLowerCase();
          if (!['.js', '.cjs', '.mjs', '.json'].includes(extension)) throw new ManagedError('仅支持已构建的 JavaScript/JSON Host 文件；原生模块、TypeScript 源文件和磁盘资源请使用普通 DSH 安装方式。');
          if (!loaded.has(path)) {
            loaded.add(path);
            inputBytes += (await stat(path)).size;
            if (loaded.size > MAX_FILES || inputBytes > MAX_INPUT_BYTES) throw new ManagedError('插件依赖超过 4096 个文件或 32 MiB 的导入读取上限。');
          }
          return { contents: await readFile(path), loader: extension === '.json' ? 'json' : 'js', resolveDir: dirname(path) };
        });
      } }],
    });
  } catch (error) {
    const boundary = error.errors?.find(e => e.detail instanceof ManagedError)?.detail;
    if (boundary) throw boundary;
    if (error.errors?.some(e => /import\.meta/.test(e.text))) throw new ManagedError('Host 入口依赖 import.meta（通常用于磁盘资源）。当前内存托管不支持该入口，请使用普通 DSH 安装方式。');
    const missing = error.errors?.find(e => /Could not resolve/.test(e.text));
    if (missing) throw new ManagedError(`${missing.text}。请在导入前自行准备依赖；Stillpoint 不会安装依赖或执行包脚本。`);
    throw new ManagedError('Host 自动打包失败。请提供可直接运行的 JavaScript 包及本地纯 JavaScript 依赖；动态模块、原生模块和磁盘资源不受支持。');
  }
  const code = result.outputFiles[0].text;
  if (Buffer.byteLength(code) > MAX_CODE_BYTES) throw new ManagedError('打包后的 Host 代码超过 8 MiB，请使用普通 DSH 安装方式或减少依赖。');
  checkRuntimeImports(code);
  const metadata = { format: 'host-package-v1', packageName: manifest.name, version: String(manifest.version ?? ''), engines, hostOnly: !!manifest.dsh?.client };
  return { name: manifest.name, source: encodeManagedSource({ code, config, metadata }) };
}
