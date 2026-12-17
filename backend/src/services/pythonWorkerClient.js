import crypto from 'crypto';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '../../../');

const DEFAULT_TIMEOUT_MS = 180000;
const DAEMON_BOOT_TIMEOUT_MS = 25000;

let managedChild = null;
let managedUrl = null;
let managedToken = null;
let daemonBootPromise = null;
let exitHooksRegistered = false;

export class WorkerExecutionError extends Error {
  /** Carry the worker's HTTP error status with its error message. */
  constructor(message, statusCode = 500) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** Identify when the Node process is running the test suite. */
function isTestEnvironment() {
  if (process.env.NODE_ENV === 'production') return false;
  return (
    process.env.NODE_ENV === 'test' ||
    process.execArgv.includes('--test') ||
    process.argv.some((arg) => /(?:^|[\\/]).*\.test\.m?js$/.test(arg) || arg === '--test')
  );
}

/** Choose persistent worker mode or a one-off Python process from the current settings. */
function shouldUseDaemon() {
  const explicitMode = (process.env.PYTHON_WORKER_MODE || '').trim().toLowerCase();
  if (explicitMode === 'spawn') return false;
  if (explicitMode === 'daemon') return true;
  if (process.env.PYTHON_WORKER_URL) return true;
  return !isTestEnvironment();
}

/** Register shutdown hooks for the locally managed Python daemon. */
function registerExitCleanup() {
  if (exitHooksRegistered) return;
  exitHooksRegistered = true;

  /** Stop the child daemon owned by this API process. */
  const stopManaged = () => {
    if (managedChild && !managedChild.killed) {
      try {
        managedChild.kill('SIGTERM');
      } catch {
        // ignore shutdown errors
      }
    }
  };

  process.once('exit', stopManaged);
  process.once('SIGINT', () => {
    // Stop the local daemon before exiting after an interrupt.
    stopManaged();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    // Stop the local daemon before exiting after a termination request.
    stopManaged();
    process.exit(0);
  });
}

/** Map known worker validation errors to a client error and keep unexpected failures distinct. */
function classifyWorkerStderr(stderr, code) {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastMessage = lines[lines.length - 1] || `Worker exited with code ${code}`;
  if (/hening|rusak|tidak didukung|tidak valid|tidak boleh kosong|jumlah region|hingga 100|valueerror/i.test(lastMessage)) {
    return new WorkerExecutionError(lastMessage, 400);
  }
  return new Error(`Worker exited with code ${code}: ${String(stderr || '').trim()}`);
}

/** Run one Python command with a JSON payload and read its JSON response. */
export function spawnPythonWorker(payload, mode = '--classify-stdin', timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    // Run the worker module from the repo root so Python resolves the same package in every process.
    const py = spawn('python3', ['-m', 'worker.src.worker', mode], {
      cwd: projectRoot,
      env: process.env
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      py.kill('SIGKILL');
      reject(new Error(`Worker ${mode} melebihi batas waktu (${timeoutMs} ms)`));
    }, timeoutMs);

    py.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    py.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    py.on('error', (err) => {
      // Reject the operation if the Python process cannot be started.
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    py.on('close', (code) => {
      // Handle the worker exit code and parse its completed output.
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (code !== 0) {
        return reject(classifyWorkerStderr(stderr, code));
      }

      try {
        const jsonMatch = stdout.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
        const jsonStr = jsonMatch ? jsonMatch[0] : stdout.trim();
        resolve(JSON.parse(jsonStr));
      } catch {
        reject(new Error(`Failed to parse worker output: ${stdout}\nStderr: ${stderr}`));
      }
    });

    py.stdin.write(JSON.stringify(payload));
    py.stdin.end();
  });
}

/** Reuse a healthy daemon endpoint or wait for one local daemon to start. */
async function ensureManagedDaemon() {
  const externalUrl = (process.env.PYTHON_WORKER_URL || '').trim().replace(/\/+$/, '');
  if (externalUrl) {
    return {
      url: externalUrl,
      token: (process.env.PYTHON_WORKER_TOKEN || '').trim()
    };
  }

  if (managedChild && !managedChild.killed && managedChild.exitCode === null && managedUrl) {
    return { url: managedUrl, token: managedToken };
  }

  if (daemonBootPromise) {
    return daemonBootPromise;
  }

  registerExitCleanup();

  daemonBootPromise = new Promise((resolve, reject) => {
    const token = (process.env.PYTHON_WORKER_TOKEN || '').trim() || crypto.randomBytes(24).toString('hex');
    const port = process.env.PYTHON_WORKER_PORT || '0';

    const child = spawn('python3', ['-m', 'worker.src.worker', '--serve'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        PYTHON_WORKER_PORT: String(port),
        PYTHON_WORKER_TOKEN: token,
        PYTHON_WORKER_PRINT_READY: '1'
      }
    });

    let stderrBuf = '';
    let stdoutBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      daemonBootPromise = null;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`Persistent Python worker daemon gagal siap dalam ${DAEMON_BOOT_TIMEOUT_MS} ms: ${stderrBuf}`));
    }, DAEMON_BOOT_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString();
      const match = stdoutBuf.match(/POLARIS_WORKER_READY\s+(\d+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        managedChild = child;
        managedToken = token;
        managedUrl = `http://127.0.0.1:${match[1]}`;
        daemonBootPromise = null;
        resolve({ url: managedUrl, token: managedToken });
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
      if (stderrBuf.length > 8192) {
        stderrBuf = stderrBuf.slice(-4096);
      }
    });

    child.on('error', (err) => {
      // Reject daemon startup if the child process fails to launch.
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        daemonBootPromise = null;
        reject(err);
      }
    });

    child.on('exit', (code) => {
      // Clear daemon state after the managed process exits.
      if (managedChild === child) {
        managedChild = null;
        managedUrl = null;
        managedToken = null;
      }
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        daemonBootPromise = null;
        reject(new Error(`Python worker daemon exited early (code ${code}): ${stderrBuf}`));
      }
    });
  });

  return daemonBootPromise;
}

/** Submit a worker operation to the HTTP daemon with a request timeout. */
async function callDaemonEndpoint(url, token, mode, payload, timeoutMs) {
  // Limit how long the API waits for a daemon response.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
      headers['X-Polaris-Worker-Token'] = token;
    }

    const res = await fetch(`${url}/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode, payload }),
      signal: controller.signal
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error || `Worker HTTP ${res.status}`;
      if (res.status >= 400 && res.status < 500) {
        throw new WorkerExecutionError(msg, res.status);
      }
      throw new Error(msg);
    }
    return data;
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`Worker ${mode} melebihi batas waktu (${timeoutMs} ms)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Run the operation on the configured worker and fall back to a one-off process when appropriate. */
export async function runPythonWorker(payload, mode = '--classify-stdin', timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (!shouldUseDaemon()) {
    return spawnPythonWorker(payload, mode, timeoutMs);
  }

  try {
    const { url, token } = await ensureManagedDaemon();
    return await callDaemonEndpoint(url, token, mode, payload, timeoutMs);
  } catch (err) {
    // Do not mask application/validation errors returned by worker
    if (err instanceof WorkerExecutionError) {
      throw err;
    }
    // If local managed daemon connection failed or crashed, reset handle and fall back cleanly
    if (!process.env.PYTHON_WORKER_URL && err?.cause?.code === 'ECONNREFUSED') {
      managedChild = null;
      managedUrl = null;
    }
    console.warn(`[PythonWorkerClient] Daemon fallback to spawn for ${mode}: ${err.message}`);
    return spawnPythonWorker(payload, mode, timeoutMs);
  }
}
