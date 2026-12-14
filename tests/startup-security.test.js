const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const test = require('node:test');
const sqlite3 = require('sqlite3').verbose();

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function querySqlite(databasePath, sql, params = []) {
  return new Promise((resolve, reject) => {
    const database = new sqlite3.Database(databasePath);
    database.get(sql, params, (error, row) => {
      if (error) return database.close(() => reject(error));
      database.close((closeError) => closeError ? reject(closeError) : resolve(row));
    });
  });
}

function spawnServer(databasePath, port, extraEnv = {}) {
  return spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      DATABASE_URL: '',
      SQLITE_PATH: databasePath,
      PORT: String(port),
      SESSION_SECRET: 'test-only-session-secret-with-sufficient-length',
      NODE_ENV: 'production',
      EDUCONTROL_ENABLE_DEMO_USERS: '',
      EDUCONTROL_INITIAL_ADMIN_EMAIL: '',
      EDUCONTROL_INITIAL_ADMIN_PASSWORD: '',
      EDUCONTROL_INITIAL_ADMIN_RUT: '',
      EDUCONTROL_INITIAL_ADMIN_NAME: '',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function waitForServer(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`El servidor no inició a tiempo: ${output}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      if (output.includes('EduControl escuchando en')) {
        clearTimeout(timeout);
        resolve(output);
      }
    });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`El servidor terminó con código ${code}: ${output}`));
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

test('production startup bootstraps a configured administrator without demo accounts', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'educontrol-production-admin-'));
  const databasePath = path.join(directory, 'isolated.db');
  const port = await freePort();
  const child = spawnServer(databasePath, port, {
    EDUCONTROL_INITIAL_ADMIN_EMAIL: 'bootstrap@example.cl',
    EDUCONTROL_INITIAL_ADMIN_PASSWORD: 'Very-Strong-Initial-Passphrase-2026',
    EDUCONTROL_INITIAL_ADMIN_RUT: '12345678-5',
    EDUCONTROL_INITIAL_ADMIN_NAME: 'Administrador inicial'
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  await waitForServer(child);
  const login = await fetch(`http://127.0.0.1:${port}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email: 'bootstrap@example.cl',
      password: 'Very-Strong-Initial-Passphrase-2026'
    }),
    redirect: 'manual'
  });
  assert.equal(login.status, 302);
  const users = await querySqlite(databasePath, 'SELECT COUNT(*) AS count FROM users');
  const students = await querySqlite(databasePath, 'SELECT COUNT(*) AS count FROM students');
  assert.equal(users.count, 1);
  assert.equal(students.count, 0);
});

test('production startup fails closed when there is no configured administrator', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'educontrol-production-guard-'));
  const databasePath = path.join(directory, 'isolated.db');
  const port = await freePort();
  const child = spawnServer(databasePath, port);
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const output = await new Promise((resolve, reject) => {
    let text = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`El servidor no falló de forma segura: ${text}`));
    }, 15000);
    child.stdout.on('data', (chunk) => { text += chunk.toString(); });
    child.stderr.on('data', (chunk) => { text += chunk.toString(); });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      resolve({ code, text });
    });
    child.once('error', reject);
  });

  assert.equal(output.code, 1);
  assert.match(output.text, /EDUCONTROL_INITIAL_ADMIN_EMAIL/);
  const users = await querySqlite(databasePath, 'SELECT COUNT(*) AS count FROM users');
  assert.equal(users.count, 0);
});
