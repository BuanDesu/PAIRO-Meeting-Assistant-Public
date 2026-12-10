import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Native workspace validation requires Windows x64.');
const temporary = await mkdtemp(path.join(tmpdir(), 'pairo-native-workspace-'));
try {
  env.PAIRO_QA_OUTPUT ||= path.join(temporary, 'workspace');
  env.PAIRO_QA_FIXTURES = path.join(temporary, 'synthetic-speech');
  if (!process.argv.includes('--text-only')) {
    const fixture = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
      fileURLToPath(new URL('./prepare-speech-qa.ps1', import.meta.url)), '-OutputDirectory', env.PAIRO_QA_FIXTURES],
    { stdio: 'inherit', windowsHide: true });
    if (fixture.error) throw fixture.error;
    if (fixture.status !== 0) throw new Error('Could not generate synthetic speech fixtures.');
  }
  const child = spawn(require('electron'), [fileURLToPath(new URL('./smoke-native-workspace.cjs', import.meta.url)), ...process.argv.slice(2)],
    { stdio: 'inherit', windowsHide: true, env });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
} finally {
  if (path.dirname(temporary) !== path.resolve(tmpdir()) || !path.basename(temporary).startsWith('pairo-native-workspace-')) {
    throw new Error('Unsafe QA cleanup path.');
  }
  await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
