import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SCRIPTS = join(PLUGIN, 'scripts');

const made = [];
export const cleanup = () => made.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));

export const git = (dir, ...args) =>
  spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' });

export function write(dir, file, content) {
  const full = join(dir, file);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

/** A throwaway project with `.sting/config.yml`, optionally a git repo with one commit. */
export function tmpProject({ config = 'language: en\n', repo = false, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sting-unit-'));
  made.push(dir);
  write(dir, '.sting/config.yml', config);
  for (const [file, content] of Object.entries(files)) write(dir, file, content);
  if (repo) {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
  }
  return dir;
}

export const story = ({ id, area = '/tasks', status = 'approved', critical = false, criteria = ['Does the thing → it works'], extra = '' }) =>
  `---\nid: ${id}\narea: ${area}\nstatus: ${status}\ncritical: ${critical}\ntest: tests/sting/${id}.spec.ts\n${extra}---\nAs a user I want ${id}.\n\n## Criteria\n${criteria.map((c) => `- ${c}`).join('\n')}\n`;

/** Run a hook script with a payload on stdin, the way Claude Code does. */
export function runHook(dir, script, payload, env = {}) {
  const r = spawnSync(process.execPath, [join(SCRIPTS, script)], {
    cwd: dir,
    input: JSON.stringify({ session_id: 's1', cwd: dir, ...payload }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir, ...env },
    encoding: 'utf8',
  });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    /* not JSON */
  }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

/**
 * Run one of the scripts asynchronously. Needed whenever the test process also hosts a mock server:
 * a synchronous spawn would block the event loop that has to answer the script.
 */
export function runScript(dir, script, args = [], { input = '', env = {}, payload = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(SCRIPTS, script), ...args], {
      cwd: dir,
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        /* not JSON */
      }
      resolve({ code, stdout, stderr, json });
    });
    child.stdin.end(payload ? JSON.stringify({ session_id: 's1', cwd: dir, ...payload }) : input);
  });
}
