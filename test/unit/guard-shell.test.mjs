import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { consumeApprovals, recordApprovals } from '../../scripts/lib/approvals.mjs';
import { decideShell } from '../../scripts/lib/guard-shell.mjs';
import { shellEffects } from '../../scripts/lib/shell-effects.mjs';
import { cleanup, PLUGIN, runHook, story, tmpProject } from '../helpers.mjs';

after(cleanup);

const project = () =>
  tmpProject({
    files: {
      '.sting/stories/tasks/tasks-001.md': story({ id: 'tasks-001' }),
      '.sting/stories/tasks/tasks-002.md': story({ id: 'tasks-002' }),
      'tests/sting/tasks-001.spec.ts': "test('a', () => {});",
      'tests/sting/tasks-002.spec.ts': "test('b', () => {});",
      'tests/sting/_sting.ts': '// support',
      '.sting/baselines/tasks-001.spec.ts/main-darwin.png': 'png',
      'app/tasks.js': 'x',
      'e2e/login.spec.ts': 'x',
    },
  });
const run = (dir, command, extra = {}) => decideShell({ root: dir, baseDir: dir, command, ...extra });
const denied = (v) => Boolean(v.deny);
const fx = (dir, command) => shellEffects(command, dir, { pluginRoot: PLUGIN });
const written = (dir, command) => fx(dir, command).writes.map((w) => `${w.how}:${basename(w.file)}`);

describe('shellEffects: what a command line writes', () => {
  it('reads every kind of redirection, and leaves descriptor copies, inputs and quoted text alone', () => {
    const dir = project();
    assert.deepEqual(written(dir, 'echo a > one.txt'), ['redirect:one.txt']);
    assert.deepEqual(written(dir, 'echo a >> one.txt 2> two.txt'), ['redirect:one.txt', 'redirect:two.txt']);
    assert.deepEqual(written(dir, 'echo a &> both.txt'), ['redirect:both.txt']);
    assert.deepEqual(written(dir, 'echo a >| forced.txt'), ['redirect:forced.txt']);
    assert.deepEqual(written(dir, 'echo a>glued.txt'), ['redirect:glued.txt']);
    assert.deepEqual(written(dir, 'make 2>&1 | cat; echo a >&2'), []);
    assert.deepEqual(written(dir, 'sort < in.txt'), []);
    assert.deepEqual(written(dir, 'cat <<< "a > b"'), []);
    assert.deepEqual(written(dir, `echo "a > b" 'c > d' a\\>b # > comment.txt`), []);
  });

  it('skips the body of a heredoc, whatever it contains, and still sees the redirection on its first line', () => {
    const dir = project();
    const cmd = "cat > real.txt <<'EOF'\nrm tests/sting/a.spec.ts\n> inside.txt\nEOF\necho done > after.txt";
    assert.deepEqual(written(dir, cmd), ['redirect:real.txt', 'redirect:after.txt']);
    assert.deepEqual(written(dir, 'cat <<-X > t.txt\n\tbody > no.txt\n\tX\nrm gone.txt'), ['redirect:t.txt', 'rm:gone.txt']);
  });

  it('splits on ;, &&, ||, pipes and newlines, and follows cd', () => {
    const dir = project();
    assert.deepEqual(written(dir, 'a > x; b >> y && c | tee z || d > w\ne > v'), ['redirect:x', 'redirect:y', 'tee:z', 'redirect:w', 'redirect:v']);
    const [w] = fx(dir, 'cd tests/sting && rm tasks-001.spec.ts').writes;
    assert.equal(w.file, join(dir, 'tests/sting/tasks-001.spec.ts'));
    assert.equal(fx(dir, 'cd /tmp; rm x').writes[0].file, '/tmp/x');
    assert.equal(fx(dir, 'echo x > ../out.txt').writes[0].file, resolve(dir, '..', 'out.txt'));
  });

  it('reads sed -i in its GNU and BSD spellings, and nothing else about sed', () => {
    const dir = project();
    for (const cmd of ["sed -i 's/a/b/' f.ts", "sed -i '' 's/a/b/' f.ts", "sed -i.bak 's/a/b/' f.ts", "sed -ni 's/a/b/p' f.ts", "sed -E -i '' -e 's/a/b/' -e 's/c/d/' f.ts", "sed --in-place=.orig 's/a/b/' f.ts", "sed -i -f script.sed f.ts"]) {
      assert.deepEqual(written(dir, cmd).filter((w) => w.endsWith(':f.ts')), ['sed -i:f.ts'], cmd);
    }
    assert.deepEqual(written(dir, "sed 's/a/b/' f.ts"), []);
    assert.deepEqual(written(dir, "sed -n '1,5p' f.ts"), []);
    assert.deepEqual(written(dir, "sed -e 's/a/b/' f.ts | head"), []);
    assert.deepEqual(written(dir, "sed -i 's/a/b/' one.ts two.ts"), ['sed -i:one.ts', 'sed -i:two.ts'], 'the script is not a file');
  });

  it('reads where cp and mv put things, and what mv takes away', () => {
    const dir = project();
    const w = (cmd) => fx(dir, cmd).writes.map((x) => `${x.how}:${x.file.replace(`${dir}/`, '')}`);
    assert.deepEqual(w('cp a.txt b.txt'), ['cp:b.txt']);
    assert.deepEqual(w('cp -r a.txt tests/sting/'), ['cp:tests/sting/a.txt']);
    assert.deepEqual(w('cp a.txt b.txt tests/sting'), ['cp:tests/sting/a.txt', 'cp:tests/sting/b.txt']);
    assert.deepEqual(w('cp -t tests/sting a.txt'), ['cp:tests/sting/a.txt']);
    assert.deepEqual(w('cp -T a.txt tests/sting'), ['cp:tests/sting']);
    assert.deepEqual(w('cp --target-directory=tests/sting a.txt'), ['cp:tests/sting/a.txt']);
    assert.deepEqual(w('mv a.txt b.txt'), ['mv:b.txt', 'mv-source:a.txt']);
    assert.deepEqual(w('mv tests/sting/tasks-001.spec.ts /tmp/'), ['mv:/tmp/tasks-001.spec.ts', 'mv-source:tests/sting/tasks-001.spec.ts']);
    assert.deepEqual(w('cp onlyone'), []);
    assert.deepEqual(w('cp $SRC tests/sting/x.ts'), ['cp:tests/sting/x.ts'], 'an unreadable source does not hide the destination');
  });

  it('reads rm, with and without flags', () => {
    const dir = project();
    assert.deepEqual(written(dir, 'rm a b'), ['rm:a', 'rm:b']);
    assert.deepEqual(written(dir, 'rm -rf -- -weird.txt dir'), ['rm:-weird.txt', 'rm:dir']);
    assert.deepEqual(written(dir, 'rm'), []);
  });

  it('expands * and ? against the disk, and does not guess at variables', () => {
    const dir = project();
    assert.deepEqual(written(dir, 'rm tests/sting/*.spec.ts'), ['rm:tasks-001.spec.ts', 'rm:tasks-002.spec.ts']);
    assert.deepEqual(written(dir, 'rm tests/sting/tasks-00?.spec.ts').length, 2);
    assert.deepEqual(written(dir, 'rm tests/sting/[a-z]*.spec.ts').length, 2);
    assert.deepEqual(written(dir, 'rm tests/sting/nothing-*.ts'), []);
    assert.deepEqual(written(dir, 'rm $FILE tests/sting/$ID.spec.ts "${X}"'), []);
    assert.deepEqual(written(dir, "rm 'tests/sting/*.spec.ts'"), ['rm:*.spec.ts'], 'quoted: no expansion, the name is literal');
  });

  it('looks inside bash -c, eval, $( ) and backticks, and past sudo, env and VAR=value', () => {
    const dir = project();
    assert.deepEqual(written(dir, 'bash -c "echo a > one.txt"'), ['redirect:one.txt']);
    assert.deepEqual(written(dir, "sh -lc 'cd tests/sting && rm tasks-001.spec.ts'"), ['rm:tasks-001.spec.ts']);
    assert.deepEqual(written(dir, 'eval "rm one.txt"'), ['rm:one.txt']);
    assert.deepEqual(written(dir, 'echo $(cat in > one.txt) `rm two.txt`'), ['redirect:one.txt', 'rm:two.txt']);
    assert.deepEqual(written(dir, 'FOO=1 BAR=2 rm a'), ['rm:a']);
    assert.deepEqual(written(dir, 'sudo -n rm a; env -i X=1 rm b; /bin/rm c; time rm d'), ['rm:a', 'rm:b', 'rm:c', 'rm:d']);
  });

  it('finds a Playwright run that updates snapshots, and the tests it names', () => {
    const dir = project();
    const u = (cmd) => fx(dir, cmd).snapshotUpdates.map((x) => x.filters);
    assert.deepEqual(u('npx playwright test -u'), [[]]);
    assert.deepEqual(u('npx --no-install playwright test --update-snapshots tests/sting/tasks-001.spec.ts'), [['tests/sting/tasks-001.spec.ts']]);
    assert.deepEqual(u('pnpm exec playwright test -u tasks-001'), [['tasks-001']]);
    assert.deepEqual(u('./node_modules/.bin/playwright test -c pw.config.ts -g "adds a task" --project chromium -u e2e/a.spec.ts'), [['e2e/a.spec.ts']], 'the values of flags are not filters');
    assert.deepEqual(u('FOO=1 yarn playwright test --update-snapshots=changed'), [[]]);
    assert.deepEqual(u('npm run e2e -- --update-snapshots'), [null], 'a script that may run Playwright: any test');
    assert.deepEqual(u('npx playwright test --update-snapshots=none'), []);
    assert.deepEqual(u('npx playwright test --update-snapshots none'), []);
    assert.deepEqual(u('npx playwright test'), []);
    assert.deepEqual(u('npx playwright install -u'), [], '-u means nothing outside `playwright test`');
    assert.deepEqual(u('ls -u; git push -u origin main; npm update -u'), []);
  });
});

describe('guard-shell: what a shell command may not do to tests, baselines, stories and settings', () => {
  it('blocks every way to write a story test without its approval, and lets that story\'s approval through, and no other', () => {
    const dir = project();
    const t = 'tests/sting/tasks-001.spec.ts';
    const writes = [`echo "// gutted" > ${t}`, `echo more >> ${t}`, `echo x | tee ${t}`, `sed -i '' 's/a/b/' ${t}`, `sed -i 's/a/b/' ${t}`, `cp app/tasks.js ${t}`, `mv app/tasks.js ${t}`, `rm ${t}`, `rm -f tests/sting/*-001.spec.ts`, `mv ${t} /tmp/x.ts`, `cd tests/sting && rm tasks-001.spec.ts`, `bash -c 'echo x > ${t}'`];
    for (const cmd of writes) assert.ok(denied(run(dir, cmd)), `no approval: ${cmd}`);
    recordApprovals(dir, ['tasks-002']);
    for (const cmd of writes) assert.ok(denied(run(dir, cmd)), `another story's approval: ${cmd}`);
    recordApprovals(dir, ['tasks-001']);
    for (const cmd of writes) assert.ok(!denied(run(dir, cmd)), `its own approval: ${cmd}`);
    consumeApprovals(dir, ['tasks-001']);
    assert.ok(denied(run(dir, writes[0])), 'used up: locked again');
  });

  it('the reason says what is needed, in the shell command\'s own terms', () => {
    const dir = project();
    const v = run(dir, "sed -i '' 's/a/b/' tests/sting/tasks-001.spec.ts");
    assert.match(v.deny, /^Sting guard \(shell command, sed -i\): changing the test `tests\/sting\/tasks-001\.spec\.ts` needs the user's approval of story `tasks-001`/);
    assert.match(v.deny, /\[sting:approve tasks-001\]/);
  });

  it('a helper under tests/sting needs some open story approval; the support file never, except as init copies it', () => {
    const dir = project();
    assert.ok(denied(run(dir, 'cp app/tasks.js tests/sting/_login.ts')));
    assert.ok(denied(run(dir, 'echo x > tests/sting/_sting.ts')));
    recordApprovals(dir, ['tasks-001']);
    assert.ok(!denied(run(dir, 'cp app/tasks.js tests/sting/_login.ts')));
    assert.ok(denied(run(dir, 'echo x > tests/sting/_sting.ts')), 'never, even with an approval');
    assert.ok(denied(run(dir, 'sed -i "s/a/b/" tests/sting/_sting.ts')));
    assert.ok(denied(run(dir, 'cp app/tasks.js tests/sting/_sting.ts')), 'only the plugin\'s own template');
    assert.ok(denied(run(dir, `cp ${join(PLUGIN, 'templates', '_sting.ts')} tests/sting/_login.ts && cp app/tasks.js tests/sting/_sting.ts`)));
    for (const cmd of [`cp "${join(PLUGIN, 'templates', '_sting.ts')}" tests/sting/_sting.ts`, 'cp "${CLAUDE_PLUGIN_ROOT}/templates/_sting.ts" tests/sting/_sting.ts', 'mkdir -p tests/sting && cp "$CLAUDE_PLUGIN_ROOT/templates/_sting.ts" tests/sting/_sting.ts']) {
      assert.ok(!denied(run(dir, cmd, { pluginRoot: PLUGIN })), cmd);
    }
    assert.ok(!denied(run(dir, `cp ${join(PLUGIN, 'templates', '_sting.ts')} tests/sting/tasks-001.spec.ts`, { pluginRoot: PLUGIN })), 'an ordinary write, and the story has an approval');
    consumeApprovals(dir, ['tasks-001']);
    assert.ok(!denied(run(dir, `cp ${join(PLUGIN, 'templates', '_sting.ts')} tests/sting/_sting.ts`)), 'init reinstalls it with no approval open');
    assert.ok(denied(run(dir, `cp ${join(PLUGIN, 'templates', 'config.yml')} tests/sting/_sting.ts`)), 'but not another file');
  });

  it('baselines need the approval of the story they belong to', () => {
    const dir = project();
    const png = '.sting/baselines/tasks-001.spec.ts/main-darwin.png';
    for (const cmd of [`cp /tmp/new.png ${png}`, `mv /tmp/new.png ${png}`, `rm ${png}`, `rm -r .sting/baselines/tasks-001.spec.ts`, `echo x > ${png}`]) assert.ok(denied(run(dir, cmd)), cmd);
    recordApprovals(dir, ['tasks-002']);
    assert.ok(denied(run(dir, `rm ${png}`)));
    recordApprovals(dir, ['tasks-001']);
    for (const cmd of [`cp /tmp/new.png ${png}`, `rm ${png}`, `rm -r .sting/baselines/tasks-001.spec.ts`]) assert.ok(!denied(run(dir, cmd)), cmd);
  });

  it('a Playwright run that updates snapshots needs the approval of every story whose test it may run', () => {
    const dir = project();
    const message = run(dir, 'npx playwright test -u').deny;
    assert.match(message, /updating Playwright snapshots/);
    assert.match(message, /`tasks-001`, `tasks-002`/);
    assert.match(message, /\[sting:approve tasks-001 tasks-002\]/);
    assert.match(message, /run-gate\.mjs" --stories tasks-001,tasks-002 --update-baselines/);
    for (const cmd of ['npx playwright test tests/sting/tasks-001.spec.ts --update-snapshots', 'npx playwright test tasks-001 -u', 'npm run e2e -- --update-snapshots']) assert.ok(denied(run(dir, cmd)), cmd);
    recordApprovals(dir, ['tasks-001']);
    assert.ok(!denied(run(dir, 'npx playwright test tests/sting/tasks-001.spec.ts --update-snapshots')), 'the story it names');
    assert.ok(!denied(run(dir, 'npx playwright test tasks-001 -u')));
    assert.ok(denied(run(dir, 'npx playwright test tests/sting/tasks-002.spec.ts -u')), 'another story');
    assert.ok(denied(run(dir, 'npx playwright test -u')), 'a run of everything covers the story that is not approved');
    assert.ok(denied(run(dir, 'npx playwright test -c pw.config.ts -u')), 'a flag value is not a test filter');
    recordApprovals(dir, ['tasks-002']);
    assert.ok(!denied(run(dir, 'npx playwright test -u')));
    assert.ok(!denied(run(dir, 'npm run e2e -- --update-snapshots')));
  });

  it('leaves the app\'s own Playwright tests, other -u flags and runs that do not update alone', () => {
    const dir = project();
    for (const cmd of ['npx playwright test e2e/login.spec.ts -u', 'npx playwright test --update-snapshots=none', 'npx playwright test', 'npx playwright test tests/sting/tasks-001.spec.ts --reporter=line', 'git push -u origin main', 'ls -u', 'npm i -u']) {
      assert.ok(!denied(run(dir, cmd)), cmd);
    }
    const bare = tmpProject({ files: { 'tests/other.spec.ts': 'x' } });
    assert.ok(!denied(run(bare, 'npx playwright test -u')), 'no Sting test, nothing of Sting\'s to protect');
  });

  it('keeps hook-managed and script-written files out of reach, even with approvals open', () => {
    const dir = project();
    recordApprovals(dir, ['tasks-001', 'tasks-002']);
    for (const cmd of ['echo "{}" > .sting/cache/approvals.json', 'rm .sting/cache/approvals.json', 'cp /tmp/x .sting/cache/gate-state.json', 'echo x > .sting/quarantine.md', 'mv /tmp/x .sting/releases/1.0.md', 'echo x > .sting/queue/fix-20261214-1.md', 'sed -i "s/proposed/approved/" .sting/queue/fix-20261214-1.md', 'rm -rf .sting/cache']) {
      assert.ok(denied(run(dir, cmd)), cmd);
    }
  });

  it('a story file needs its story\'s approval for a shell write, and the reason points at the tool that can be checked', () => {
    const dir = project();
    const v = run(dir, "sed -i 's/status: approved/status: retired/' .sting/stories/tasks/tasks-001.md");
    assert.match(v.deny, /^Sting guard \(shell command, sed -i\): changing the story `\.sting\/stories\/tasks\/tasks-001\.md` needs the user's approval of story `tasks-001`/);
    assert.match(v.deny, /Edit or Write tool needs no approval/);
    assert.ok(denied(run(dir, "cat > .sting/stories/tasks/tasks-003.md <<'EOF'\n---\nid: tasks-003\nstatus: approved\n---\nEOF")));
    recordApprovals(dir, ['tasks-001']);
    assert.ok(!denied(run(dir, "sed -i 's/status: approved/status: retired/' .sting/stories/tasks/tasks-001.md")));
    assert.ok(denied(run(dir, "sed -i 's/a/b/' .sting/stories/tasks/tasks-002.md")), 'another story');
  });

  it('the config needs an open `config` approval for a shell write once it exists, and the reason points at the Edit tool', () => {
    const dir = project();
    for (const cmd of ["sed -i '' 's/console_errors: true/console_errors: false/' .sting/config.yml", 'echo "gate: {}" >> .sting/config.yml', 'cp /tmp/c.yml .sting/config.yml', 'rm .sting/config.yml', 'mv .sting/config.yml /tmp/']) {
      assert.ok(denied(run(dir, cmd)), cmd);
    }
    const v = run(dir, 'echo x >> .sting/config.yml');
    assert.match(v.deny, /Edit tool instead.*\[sting:approve config\]/s);
    recordApprovals(dir, ['tasks-001']);
    assert.ok(denied(run(dir, 'echo x >> .sting/config.yml')), 'a story\'s approval is not the config\'s');
    recordApprovals(dir, ['config']);
    assert.ok(!denied(run(dir, 'echo x >> .sting/config.yml')));
    assert.ok(!denied(run(dir, 'echo x > .sting/context/map.md')), 'the rest of .sting is not the config');
    const fresh = tmpProject();
    rmSync(join(fresh, '.sting', 'config.yml'));
    assert.ok(!denied(run(fresh, 'cp /tmp/c.yml .sting/config.yml')), 'creating it is /sting:init');
  });

  it('removing or moving a whole folder that holds protected files is refused, approvals or not', () => {
    const dir = project();
    recordApprovals(dir, ['tasks-001', 'tasks-002', 'config']);
    for (const cmd of ['rm -rf tests/sting', 'rm -r tests', 'rm -rf .sting', 'rm -rf .sting/baselines', 'rm -rf .sting/stories', 'mv tests/sting /tmp/old', 'mv tests /tmp/old-tests', 'rm -rf tests/*', 'rm -rf .sting/*']) {
      assert.ok(denied(run(dir, cmd)), cmd);
    }
    assert.match(run(dir, 'rm -rf tests/sting').deny, /removing or moving a whole folder takes everything in it along/);
    for (const cmd of ['rm -rf node_modules', 'rm -rf app', 'rm -rf .claude/worktrees/fix-1', 'rm -rf .sting/baselines/tasks-001.spec.ts', 'cp -r app /tmp/app']) assert.ok(!denied(run(dir, cmd)), cmd);
  });

  it('a second .sting folder is no place for anything', () => {
    const dir = project();
    assert.ok(denied(run(dir, 'echo "{}" > app/.sting/cache/approvals.json')));
    assert.match(run(dir, 'echo x > app/.sting/config.yml').deny, /not the project's own/);
  });

  it('leaves reads, writes elsewhere, writes it cannot place, and nonsense alone', () => {
    const dir = project();
    for (const cmd of ['cat tests/sting/tasks-001.spec.ts', 'grep -rn expect tests/sting', 'git diff tests/sting .sting/baselines', 'git add tests/sting && git commit -m x', 'ls -la .sting/cache', 'npm test 2>&1 | tail -20', 'node "/x/run-gate.mjs" --stories tasks-001', 'echo x > app/out.txt', 'echo x > /tmp/out.txt', 'cp app/tasks.js app/tasks.bak', 'mkdir -p tests/sting', 'echo x > $TARGET', 'rm -rf "$DIR"/tests', 'echo "unterminated', "echo 'unterminated", 'cat <<EOF', '(((', '&&&', '>', '', '   ']) {
      assert.ok(!denied(run(dir, cmd)), JSON.stringify(cmd));
    }
    assert.ok(!denied(decideShell({ root: dir, baseDir: dir, command: undefined })));
    assert.ok(!denied(decideShell({ root: dir, baseDir: dir, command: { not: 'a string' } })));
  });

  it('judges a relative path from the directory the command runs in', () => {
    const dir = project();
    assert.ok(denied(decideShell({ root: dir, baseDir: join(dir, 'tests', 'sting'), command: 'rm tasks-001.spec.ts' })));
    assert.ok(!denied(decideShell({ root: dir, baseDir: join(dir, 'app'), command: 'rm tasks-001.spec.ts' })));
    assert.ok(denied(decideShell({ root: dir, baseDir: join(dir, 'app'), command: 'rm ../tests/sting/tasks-001.spec.ts' })));
  });
});

describe('guard.mjs, as a hook on the Bash tool', () => {
  const hook = (dir, command, cwd = dir) => runHook(dir, 'guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });

  it('denies with the reason in the hook\'s own format, and prints nothing when it allows', () => {
    const dir = project();
    const blocked = hook(dir, "sed -i '' 's/a/b/' tests/sting/tasks-001.spec.ts");
    assert.equal(blocked.json.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(blocked.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(blocked.json.hookSpecificOutput.permissionDecisionReason, /shell command, sed -i/);
    assert.equal(hook(dir, 'ls -la').stdout, '', 'allowing prints nothing: the usual permission prompt still applies');
    assert.equal(hook(dir, 'rm tasks-001.spec.ts', join(dir, 'tests', 'sting')).json.hookSpecificOutput.permissionDecision, 'deny', 'cwd comes from the payload');
    recordApprovals(dir, ['tasks-001']);
    assert.equal(hook(dir, "sed -i '' 's/a/b/' tests/sting/tasks-001.spec.ts").stdout, '');
  });

  it('lets a payload it cannot read through, and stays out of projects without Sting', () => {
    const dir = project();
    assert.equal(hook(dir, undefined).stdout, '');
    assert.equal(runHook(dir, 'guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: null }).stdout, '');
    const bare = project();
    rmSync(join(bare, '.sting'), { recursive: true });
    assert.equal(hook(bare, 'rm tests/sting/tasks-001.spec.ts').stdout, '', 'no .sting here: Sting is not set up, so the guard stays silent');
  });

  it('is registered on the Bash tool', () => {
    const hooks = JSON.parse(readFileSync(join(PLUGIN, 'hooks', 'hooks.json'), 'utf8'));
    const guard = hooks.hooks.PreToolUse.find((h) => h.hooks.some((x) => x.command.includes('guard.mjs')));
    assert.deepEqual(guard.matcher.split('|').sort(), ['Bash', 'Edit', 'MultiEdit', 'NotebookEdit', 'Write']);
  });
});
