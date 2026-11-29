import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.resolve(currentDir, '../../..');

export function backendResult(code, ...args) {
  const stdout = execFileSync('docker', [
    'compose', 'exec', '-T', 'backend',
    'node', '--input-type=module', '-e', code,
    ...args
  ], { cwd: projectRoot, encoding: 'utf8', timeout: 60_000 });
  const line = stdout.split(/\r?\n/).find((item) => item.startsWith('RESULT '));
  if (!line) throw new Error(`Backend helper returned no result: ${stdout.slice(-800)}`);
  return JSON.parse(line.slice('RESULT '.length));
}
