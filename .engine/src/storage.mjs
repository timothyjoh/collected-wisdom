import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export const iso = () => new Date().toISOString();
export const readJson = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
export function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}
export const writeJson = (file, data) => write(file, JSON.stringify(data, null, 2) + '\n');
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export function command(binary, args, { input, cwd, timeout = 180000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let stdout = '', stderr = '', settled = false;
    const stop = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      reject(error);
    };
    const timer = setTimeout(() => stop(new Error(`${binary} timed out after ${timeout / 1000}s`)), timeout);
    child.stdout.on('data', x => { stdout += x; if (stdout.length > 12000000) stop(new Error('Command output exceeded limit')); });
    child.stderr.on('data', x => { stderr = (stderr + x).slice(-20000); });
    child.on('error', stop);
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) reject(Object.assign(new Error(`${binary} exited ${code}: ${stderr.slice(-1500) || stdout.slice(-1500)}`), { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
export function lock(root) {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, '.collected-wisdom.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: iso() }));
      fs.closeSync(fd);
      return () => fs.rmSync(file, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = readJson(file, {});
      if (!Number.isInteger(owner.pid)) throw new Error(`Invalid lock; inspect ${file}`);
      try { process.kill(owner.pid, 0); } catch (probe) {
        if (probe.code === 'ESRCH') { fs.rmSync(file); continue; }
        throw probe;
      }
      throw new Error(`Another updater is running (PID ${owner.pid})`);
    }
  }
  throw new Error('Could not acquire updater lock');
}
// All public paths are fixed by the renderer, never supplied by model output.
export function recover(dir) {
  const journal = path.join(dir, '.pipeline/journal.json');
  const entries = readJson(journal);
  if (!entries) return false;
  for (const e of entries) {
    if (e.existed) write(path.join(dir, e.file), fs.readFileSync(path.join(dir, '.pipeline/backup', e.file)));
    else fs.rmSync(path.join(dir, e.file), { force: true });
  }
  fs.rmSync(journal);
  return true;
}
export function publish(dir, files, validate, afterWrite = () => {}) {
  recover(dir);
  const stage = path.join(dir, '.pipeline/staging');
  const backup = path.join(dir, '.pipeline/backup');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.rmSync(backup, { recursive: true, force: true });
  for (const [file, content] of Object.entries(files)) {
    if (path.isAbsolute(file) || file.split('/').includes('..')) throw new Error(`Unsafe publication path: ${file}`);
    write(path.join(stage, file), content);
  }
  validate(stage, files);
  const entries = Object.keys(files).map(file => ({ file, existed: fs.existsSync(path.join(dir, file)) }));
  for (const e of entries) if (e.existed) write(path.join(backup, e.file), fs.readFileSync(path.join(dir, e.file)));
  writeJson(path.join(dir, '.pipeline/journal.json'), entries);
  try {
    for (const e of entries) { write(path.join(dir, e.file), files[e.file]); afterWrite(e.file); }
    fs.rmSync(path.join(dir, '.pipeline/journal.json'));
  } catch (error) { recover(dir); throw error; }
  fs.rmSync(stage, { recursive: true, force: true });
  fs.rmSync(backup, { recursive: true, force: true });
}
