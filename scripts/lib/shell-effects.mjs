import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

// What a shell command line would write, as far as reading it can tell: redirections, `tee`, `sed -i`, `cp`, `mv`, `rm`,
// and a Playwright run that updates snapshots. It is a reader for a guard against lazy mistakes, not a shell. It follows
// `cd`, `&&`, `;`, pipes, quotes, heredocs, `$( )`, backticks, `bash -c` and `eval`, and expands `*` and `?` against the
// disk. It does not expand variables, and it does not follow scripts or interpreters (`python -c`, `node -e`, `perl -pi`),
// `find -exec`, `xargs`, `git` or anything else that can write a file in a way that is not named in the line.

const GLOB = /[*?[]/;

/** Split the line into words, operators and redirections. Heredoc bodies are skipped, quotes are removed. */
function tokenize(src) {
  const out = [];
  const heredocs = [];
  let word = null;
  const start = () => (word ??= { t: 'w', text: '', glob: false });
  const flush = () => {
    if (word) out.push(word);
    word = null;
  };
  const op = (value) => out.push({ t: 'o', value });
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      if (src[i + 1] !== '\n') start().text += src[i + 1] ?? '';
      i += 2;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      const stop = end < 0 ? src.length : end;
      start().text += src.slice(i + 1, stop);
      i = stop + 1;
    } else if (c === '"') {
      const w = start();
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && '"\\$`\n'.includes(src[i + 1] ?? ' ')) {
          if (src[i + 1] !== '\n') w.text += src[i + 1];
          i += 2;
        } else w.text += src[i++];
      }
      i++;
    } else if (c === '#' && !word) {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      flush();
      i++;
    } else if (c === '\n') {
      flush();
      op('\n');
      i++;
      for (const h of heredocs.splice(0)) i = skipHeredoc(src, i, h);
    } else if (c === ';' || c === '(' || c === ')' || c === '`') {
      flush();
      op(c);
      i++;
    } else if (c === '&') {
      flush();
      if (src[i + 1] === '&') {
        op('&&');
        i += 2;
      } else if (src[i + 1] === '>') {
        const append = src[i + 2] === '>';
        out.push({ t: 'r', op: append ? '>>' : '>' });
        i += append ? 3 : 2;
      } else {
        op('&');
        i++;
      }
    } else if (c === '|') {
      flush();
      op('|');
      i += src[i + 1] === '|' || src[i + 1] === '&' ? 2 : 1;
    } else if (c === '>' || c === '<') {
      if (word && /^\d+$/.test(word.text)) word = null; // `2>file`: the number names the descriptor
      else flush();
      let operator = c;
      i++;
      if (c === '>') {
        if (src[i] === '>') (operator = '>>'), i++;
        else if (src[i] === '|') (operator = '>|'), i++;
        else if (src[i] === '&') {
          const dup = /^&(\d+|-)/.exec(src.slice(i, i + 12)); // `2>&1` duplicates a descriptor, `>&file` writes a file
          if (dup) {
            i += dup[0].length;
            continue;
          }
          i++;
        }
      } else if (src[i] === '<') {
        if (src[i + 1] === '<') (operator = '<<<'), (i += 2);
        else {
          operator = src[i + 1] === '-' ? '<<-' : '<<';
          i += operator.length - 1;
        }
      } else if (src[i] === '&') {
        const dup = /^&(\d+|-)/.exec(src.slice(i, i + 12));
        if (dup) {
          i += dup[0].length;
          continue;
        }
      } else if (src[i] === '>') (operator = '<>'), i++;
      out.push({ t: 'r', op: operator });
      if (operator === '<<' || operator === '<<-') {
        while (src[i] === ' ' || src[i] === '\t') i++;
        let delim = '';
        while (i < src.length && !/[\s;&|<>()]/.test(src[i])) {
          if (!"'\"\\".includes(src[i])) delim += src[i];
          i++;
        }
        heredocs.push({ delim, strip: operator === '<<-' });
        out.push({ t: 'w', text: delim, glob: false });
      }
    } else {
      const w = start();
      if (GLOB.test(c)) w.glob = true;
      w.text += c;
      i++;
    }
  }
  flush();
  return out;
}

function skipHeredoc(src, from, { delim, strip }) {
  let i = from;
  while (i < src.length) {
    let end = src.indexOf('\n', i);
    if (end < 0) end = src.length;
    const line = src.slice(i, end).replace(/\r$/, '');
    i = Math.min(end + 1, src.length);
    if ((strip ? line.replace(/^\t+/, '') : line) === delim) break;
  }
  return i;
}

const WRITING_REDIRECTS = new Set(['>', '>>', '>|']);

/** The tokens as simple commands: their words, and the files their redirections write. */
function commands(tokens) {
  const list = [];
  let cur = { words: [], redirected: [] };
  let pending = null;
  const end = () => {
    if (cur.words.length || cur.redirected.length) list.push(cur);
    cur = { words: [], redirected: [] };
    pending = null;
  };
  for (const tk of tokens) {
    if (tk.t === 'o') end();
    else if (tk.t === 'r') pending = tk;
    else if (pending) {
      if (WRITING_REDIRECTS.has(pending.op)) cur.redirected.push(tk);
      pending = null;
    } else cur.words.push(tk);
  }
  end();
  return list;
}

const WRAPPERS = new Set(['sudo', 'env', 'command', 'builtin', 'exec', 'time', 'nohup', 'nice', 'then', 'do', 'else', '!', '{', '}', 'if', 'while', 'until']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

/** Drop `VAR=value` prefixes and wrappers such as `sudo` or `env` in front of the command's own name. */
function stripLeaders(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i].text;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w)) i++;
    else if (i > 0 && w.startsWith('-') && WRAPPERS.has(words[i - 1].text)) i++; // `sudo -n`, `env -i`
    else break;
  }
  return words.slice(i);
}

function globRegExp(part) {
  const source = part
    .replace(/[.+^${}()|\\]/g, '\\$&')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\[!/g, '[^');
  return new RegExp(`^${source}$`);
}

function expandGlob(abs) {
  let level = ['/'];
  for (const part of abs.split('/').filter(Boolean)) {
    const next = [];
    if (!GLOB.test(part)) for (const base of level) next.push(join(base, part));
    else {
      let re;
      try {
        re = globRegExp(part);
      } catch {
        return [];
      }
      for (const base of level) {
        let names = [];
        try {
          names = readdirSync(base);
        } catch {
          continue;
        }
        for (const name of names.sort()) if ((name[0] !== '.' || part[0] === '.') && re.test(name)) next.push(join(base, name));
      }
    }
    level = next.slice(0, 2000);
    if (!level.length) return [];
  }
  return level.filter((p) => existsSync(p));
}

/** The absolute paths a word names. Empty when it holds a variable or a substitution that cannot be resolved here. */
function operandPaths(word, cwd, pluginRoot) {
  let text = word.text;
  if (pluginRoot) text = text.replace(/\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b/g, pluginRoot);
  if (!text || text.includes('$')) return [];
  if (text === '~' || text.startsWith('~/')) text = join(homedir(), text.slice(1));
  const abs = isAbsolute(text) ? resolve(text) : resolve(cwd, text);
  return word.glob ? expandGlob(abs) : [abs];
}

const isDirectory = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Flags, positional words and the flags that take a value, for a command whose flags we only need to skip. */
function splitArgs(args, valued = []) {
  const flags = [];
  const positional = [];
  const values = {};
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i].text;
    if (literal || !a.startsWith('-') || a === '-') positional.push(args[i]);
    else if (a === '--') literal = true;
    else {
      const eq = a.startsWith('--') ? a.indexOf('=') : -1;
      const name = eq > 0 ? a.slice(0, eq) : a;
      if (valued.includes(name)) values[name] = eq > 0 ? { text: a.slice(eq + 1), glob: false } : args[++i];
      else flags.push(a);
    }
  }
  return { flags, positional, values };
}

/** `sed`: is it editing in place, and which words are files (the script is the first word unless -e or -f gave it). */
function parseSed(args) {
  let inPlace = false;
  let hasScript = false;
  const words = [];
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i].text;
    if (literal || !a.startsWith('-') || a === '-') {
      words.push(args[i]);
      continue;
    }
    if (a === '--') {
      literal = true;
      continue;
    }
    if (a.startsWith('--')) {
      if (a === '--in-place' || a.startsWith('--in-place=')) inPlace = true;
      else if (a === '--expression' || a === '--file') (hasScript = true), i++;
      else if (a.startsWith('--expression=') || a.startsWith('--file=')) hasScript = true;
      continue;
    }
    for (let k = 1; k < a.length; k++) {
      const flag = a[k];
      if (flag === 'i') {
        inPlace = true;
        break; // the rest of the word is the backup suffix
      }
      if (flag === 'e' || flag === 'f') {
        hasScript = true;
        if (k === a.length - 1) i++; // the script is the next word
        break;
      }
      if (flag === 'l') {
        if (k === a.length - 1) i++;
        break;
      }
    }
    if (inPlace && a === '-i' && args[i + 1] && args[i + 1].text === '') i++; // BSD sed: `-i ''`
  }
  return { inPlace, files: hasScript ? words : words.slice(1) };
}

// The flags of `playwright test` that take a value, so that the word after them is not mistaken for a test filter.
const PLAYWRIGHT_VALUED = new Set(['-c', '--config', '-g', '--grep', '--grep-invert', '-gv', '-j', '--workers', '--project', '--reporter', '--retries', '--timeout', '--repeat-each', '--shard', '--output', '--max-failures', '--tsconfig', '--trace', '--ui-host', '--ui-port', '--global-timeout', '--browser']);
const SNAPSHOT_MODES = new Set(['all', 'changed', 'missing', 'none']);

/** `playwright test` arguments: does the run update snapshots, and which words are test filters. */
function parsePlaywrightTest(rest) {
  let update = false;
  const filters = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '-u') update = true;
    else if (a === '--update-snapshots') {
      const next = rest[i + 1];
      if (next && SNAPSHOT_MODES.has(next)) i++;
      update = next !== 'none';
    } else if (a.startsWith('--update-snapshots=')) update = a.slice('--update-snapshots='.length) !== 'none';
    else if (PLAYWRIGHT_VALUED.has(a)) i++;
    else if (!a.startsWith('-')) filters.push(a);
  }
  return { update, filters };
}

/**
 * What the command line would write, as `{ writes: [{ file, how, from? }], snapshotUpdates: [{ cwd, filters }] }`.
 * `how` is `redirect`, `tee`, `sed -i`, `cp`, `mv` (a destination), `mv-source` (what is moved away) or `rm`.
 * `filters` is null when the line updates snapshots without saying which tests (`npm run e2e -- --update-snapshots`).
 */
export function shellEffects(command, cwd, { pluginRoot = null } = {}) {
  const effects = { writes: [], snapshotUpdates: [] };
  const state = { cwd: resolve(cwd) };
  const paths = (word) => operandPaths(word, state.cwd, pluginRoot);
  const write = (word, how, from) => {
    for (const file of paths(word)) effects.writes.push(from ? { file, how, from } : { file, how });
  };

  const transfer = (verb, args) => {
    const { flags, positional, values } = splitArgs(args, ['-t', '--target-directory', '-S', '--suffix']);
    const sources = positional.slice();
    const dir = values['-t'] ?? values['--target-directory'];
    const dest = dir ?? sources.pop();
    if (!dest || !sources.length) return;
    const noTargetDir = flags.includes('-T') || flags.includes('--no-target-directory');
    const destPaths = paths(dest);
    const sourcePaths = sources.map((s) => paths(s));
    for (const d of destPaths) {
      const intoDir = !noTargetDir && Boolean(dir || sources.length > 1 || isDirectory(d) || dest.text.endsWith('/'));
      if (!intoDir) effects.writes.push({ file: d, how: verb, from: sourcePaths[0]?.[0] ?? null });
      else {
        for (const list of sourcePaths) for (const from of list) effects.writes.push({ file: join(d, basename(from)), how: verb, from });
        if (sourcePaths.some((list) => !list.length)) effects.writes.push({ file: d, how: verb, from: null }); // a source we could not read
      }
    }
    if (verb === 'mv') for (const list of sourcePaths) for (const from of list) effects.writes.push({ file: from, how: 'mv-source' });
  };

  const run = (src, depth) => {
    if (depth > 3) return;
    for (const cmd of commands(tokenize(src))) {
      for (const target of cmd.redirected) write(target, 'redirect');
      const words = stripLeaders(cmd.words);
      if (!words.length) continue;
      const verb = basename(words[0].text);
      const args = words.slice(1);

      if (verb === 'cd' || verb === 'pushd') {
        const dir = args.find((a) => !a.text.startsWith('-'));
        const target = dir ? paths(dir)[0] : null;
        if (target) state.cwd = target;
      } else if (SHELLS.has(verb)) {
        const at = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a.text));
        if (at >= 0 && args[at + 1]) run(args[at + 1].text, depth + 1);
      } else if (verb === 'eval') {
        run(args.map((a) => a.text).join(' '), depth + 1);
      } else if (verb === 'tee') {
        for (const f of splitArgs(args).positional) if (f.text !== '-') write(f, 'tee');
      } else if (verb === 'sed') {
        const s = parseSed(args);
        if (s.inPlace) for (const f of s.files) write(f, 'sed -i');
      } else if (verb === 'cp' || verb === 'mv') {
        transfer(verb, args);
      } else if (verb === 'rm') {
        for (const f of splitArgs(args).positional) write(f, 'rm');
      }

      // Snapshot updates: `-u` only means that for Playwright, `--update-snapshots` is specific to it.
      const all = words.map((w) => w.text);
      const at = all.findIndex((a) => basename(a) === 'playwright' || /@playwright\/test(\/cli(\.js)?)?$/.test(a));
      if (at >= 0) {
        const after = all.slice(at + 1);
        const sub = after.find((a) => !a.startsWith('-'));
        if (sub === 'test') {
          const parsed = parsePlaywrightTest(after.slice(after.indexOf('test') + 1));
          if (parsed.update) effects.snapshotUpdates.push({ cwd: state.cwd, filters: parsed.filters });
          continue;
        }
      }
      if (all.some((a) => a === '--update-snapshots' || (a.startsWith('--update-snapshots=') && !a.endsWith('=none')))) {
        effects.snapshotUpdates.push({ cwd: state.cwd, filters: null });
      }
    }
  };

  run(String(command ?? ''), 0);
  return effects;
}
