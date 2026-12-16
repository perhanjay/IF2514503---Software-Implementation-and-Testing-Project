import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';

function chromiumPath() {
  const configured = process.env.POLARIS_CHROMIUM_BIN;
  if (configured) return configured;
  return process.platform === 'linux' ? '/snap/bin/chromium' : 'chromium';
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

export class ChromiumSession {
  static async launch(url, { downloadDir } = {}) {
    const profileDir = await mkdtemp(path.join(tmpdir(), 'polaris-e2e-profile-'));
    const port = await freePort();
    const child = spawn(chromiumPath(), [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--remote-allow-origins=*',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      ...(downloadDir ? [`--download-default-directory=${downloadDir}`] : []),
      url
    ], { stdio: 'ignore' });

    const deadline = Date.now() + 30_000;
    let target;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Chromium exited with code ${child.exitCode}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`);
        const targets = await response.json();
        target = targets.find((item) => item.type === 'page');
        if (target?.webSocketDebuggerUrl) break;
      } catch {
        // Chromium is still starting.
      }
      await delay(200);
    }

    if (!target?.webSocketDebuggerUrl) {
      child.kill('SIGTERM');
      await rm(profileDir, { recursive: true, force: true });
      throw new Error('Chromium DevTools target did not start');
    }

    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });

    const session = new ChromiumSession({ child, profileDir, socket });
    await session.command('Page.enable');
    await session.command('Runtime.enable');
    await session.command('DOM.enable');
    await session.command('Network.enable');
    return session;
  }

  constructor({ child, profileDir, socket }) {
    this.child = child;
    this.profileDir = profileDir;
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();

    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject, timer } = this.pending.get(message.id);
        clearTimeout(timer);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.code}: ${message.error.message}`));
        else resolve(message.result);
      }
      if (message.method) {
        for (const listener of this.listeners.get(message.method) || []) listener(message.params);
      }
    });
  }

  command(method, params = {}, timeoutMs = 30_000) {
    const id = ++this.nextId;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  on(method, listener) {
    const listeners = this.listeners.get(method) || new Set();
    listeners.add(listener);
    this.listeners.set(method, listeners);
    return () => listeners.delete(listener);
  }

  async evaluate(expression) {
    const result = await this.command('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  }

  async waitFor(expression, label, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const result = await this.evaluate(expression);
        if (result) return result;
      } catch {
        // Navigation can replace the execution context between polls.
      }
      await delay(150);
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  async navigate(url) {
    await this.command('Page.navigate', { url });
  }

  async reload() {
    await this.command('Page.reload', { ignoreCache: true });
  }

  async setValue(selector, value) {
    const expression = `(()=>{
      const element=document.querySelector(${JSON.stringify(selector)});
      if(!element) return false;
      const prototype=element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype,'value').set.call(element,${JSON.stringify(value)});
      element.dispatchEvent(new Event('input',{bubbles:true}));
      element.dispatchEvent(new Event('change',{bubbles:true}));
      return true;
    })()`;
    return this.evaluate(expression);
  }

  async clickButton(text) {
    return this.evaluate(`(()=>{
      const button=[...document.querySelectorAll('button')].find((item)=>item.innerText.trim()===${JSON.stringify(text)});
      if(!button || button.disabled) return false;
      button.click();
      return true;
    })()`);
  }

  async setFileInput(selector, filePath) {
    const { root } = await this.command('DOM.getDocument');
    const { nodeId } = await this.command('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) return false;
    await this.command('DOM.setFileInputFiles', { nodeId, files: [filePath] });
    return true;
  }

  async close() {
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('Chromium session closed'));
    }
    this.pending.clear();
    this.socket.close();
    this.child.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => this.child.once('exit', resolve)),
      delay(5_000)
    ]);
    await rm(this.profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
