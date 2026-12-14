import { finish } from './io.mjs';
import { findProjectRoot } from './project.mjs';

// Small helpers shared by the command-line scripts that skills run (queue.mjs, signals.mjs, status.mjs).

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/** `--flag`, `--option value` and `--option=value`; everything else is positional. */
export function parseArgs(argv, { flags = [], options = [] } = {}) {
  const out = { _: [], flags: {}, options: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = a.slice(2, eq === -1 ? undefined : eq);
    if (flags.includes(key)) out.flags[key] = true;
    else if (options.includes(key)) {
      const value = eq === -1 ? argv[++i] : a.slice(eq + 1);
      if (value === undefined) throw new UsageError(`--${key} needs a value`);
      out.options[key] = value;
    } else throw new UsageError(`unknown option --${key}`);
  }
  return out;
}

/** Piped stdin as text (empty when there is none, so a forgotten pipe does not hang forever). */
export async function readStdinText(limit = 256 * 1024) {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) throw new UsageError(`stdin is larger than ${limit} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function rootOrThrow(rootOption) {
  const root = rootOption ?? findProjectRoot({ cwd: process.cwd() });
  if (!root) throw new UsageError('no .sting/config.yml found here or above: run /sting:init first');
  return root;
}

/** Run `fn` as a command: `{ stdout, code }` back, usage and expected errors as one clean line, anything else with a stack. */
export function runCli(name, usage, fn) {
  Promise.resolve()
    .then(fn)
    .then(
      (r) => finish({ code: r?.code ?? 0, stdout: r?.stdout ?? '', stderr: r?.stderr ?? '' }),
      (e) => {
        if (e instanceof UsageError) return finish({ code: 2, stderr: `sting ${name}: ${e.message}\n${usage}` });
        if (e?.expected) return finish({ code: 1, stderr: `sting ${name}: ${e.message}` });
        return finish({ code: 1, stderr: `sting ${name} crashed: ${e?.stack ?? e}` });
      },
    );
}
