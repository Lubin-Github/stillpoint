import { spawn } from 'node:child_process';

const executable = process.env.DSH_NODE_EXECUTABLE;
if (!executable || !process.env.DSH_INSTALL_DIR) {
  console.error('Run this command in a DSH Host terminal with DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR available. It starts isolated test Contexts and never loads your profile.');
  process.exitCode = 1;
} else {
  const selected = process.argv.slice(2);
  const tests = selected.length ? selected : [
    'test/desktop-integration.test.js',
    'test/managed-runtime.test.js',
    'test/ima-managed.integration.test.js',
  ];
  const child = spawn(executable, ['--test', ...tests], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  child.once('error', error => { console.error(error.message); process.exitCode = 1; });
  child.once('exit', (code, signal) => { process.exitCode = signal || code === null ? 1 : code; });
}
