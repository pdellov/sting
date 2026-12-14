import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { areasForFiles, areasForPrompt, globToRegExp, loadMap, unmappedFiles } from '../../scripts/lib/areas.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { buildPromptContext, RULES } from '../../scripts/lib/context.mjs';
import { isIgnorableChange, relevantChanges, selectStories } from '../../scripts/lib/select.mjs';
import { areaSlug, loadStories, matchesCriticalFlow, normArea, ownsItsTest, storyIdFromTestFile } from '../../scripts/lib/stories.mjs';
import { cleanup, story, tmpProject } from '../helpers.mjs';

after(cleanup);

const MAP = `# Map

## /tasks
- name: Tasks
- files: src/pages/tasks/**, src/components/TaskForm.tsx
- keywords: todo, checklist

## /login
- files: src/auth/
- keywords: sign in

<!-- ## /ghost
- files: ghost/**
-->
`;

describe('globs', () => {
  const m = (glob, file) => globToRegExp(glob).test(file);
  it('matches like a path glob', () => {
    assert.ok(m('src/**', 'src/a/b/c.ts'));
    assert.ok(m('src/**/c.ts', 'src/c.ts'), '** also matches zero folders');
    assert.ok(m('src/*.ts', 'src/a.ts'));
    assert.ok(!m('src/*.ts', 'src/a/b.ts'), '* stays inside a folder');
    assert.ok(m('src/a?.ts', 'src/ab.ts'));
    assert.ok(m('src/auth/', 'src/auth/login.ts'), 'a trailing slash means everything under it');
    assert.ok(m('src/auth', 'src/auth/login.ts'), 'a plain folder matches its contents');
    assert.ok(m('src/auth', 'src/auth'));
    assert.ok(!m('src/auth', 'src/authority/x.ts'), 'but not a sibling that shares the prefix');
    assert.ok(m('./src/x.ts', 'src/x.ts'));
    assert.ok(!m('src/x.ts', 'src/xits'), 'dots are literal');
  });
});

describe('map.md', () => {
  it('parses areas and ignores sections inside HTML comments', () => {
    const dir = tmpProject({ files: { '.sting/context/map.md': MAP } });
    const map = loadMap(dir);
    assert.deepEqual(map.map((a) => a.area), ['/tasks', '/login']);
    assert.deepEqual(map[0].keywords, ['todo', 'checklist']);
  });

  it('maps files to areas and finds the files nobody claims', () => {
    const map = loadMap(tmpProject({ files: { '.sting/context/map.md': MAP } }));
    assert.deepEqual([...areasForFiles(map, ['src/pages/tasks/index.tsx', 'src/auth/session.ts'])].sort(), ['/login', '/tasks']);
    assert.deepEqual(unmappedFiles(map, ['src/pages/tasks/a.tsx', 'src/global.css', 'package.json']), ['src/global.css', 'package.json']);
  });

  it('maps a prompt to areas by route, name, keyword or file name', () => {
    const map = loadMap(tmpProject({ files: { '.sting/context/map.md': MAP } }));
    assert.deepEqual(areasForPrompt(map, 'On /tasks add a break field'), ['/tasks']);
    assert.deepEqual(areasForPrompt(map, 'the todo list should keep its order'), ['/tasks']);
    assert.deepEqual(areasForPrompt(map, 'fix TaskForm.tsx spacing'), ['/tasks']);
    assert.deepEqual(areasForPrompt(map, 'users cannot sign in on mobile'), ['/login']);
    assert.deepEqual(areasForPrompt(map, 'rename the project'), []);
    assert.deepEqual(areasForPrompt(map, 'the tasksheet'), [], 'whole words only');
  });
});

describe('story helpers', () => {
  it('normalises areas, slugs and test file names', () => {
    assert.equal(normArea('/Admin/Users/'), 'admin/users');
    assert.equal(areaSlug('/admin/users'), 'admin-users');
    assert.equal(areaSlug('/'), 'root');
    assert.equal(storyIdFromTestFile('tests/sting/Tasks-012.spec.ts'), 'tasks-012');
    assert.equal(storyIdFromTestFile('tests/sting/_sting.ts'), null);
    assert.equal(storyIdFromTestFile('tests/sting/helper.ts'), null);
    assert.equal(ownsItsTest({ id: 'tasks-012', test: 'tests/sting/tasks-012.spec.ts' }), true);
    assert.equal(ownsItsTest({ id: 'tasks-012', test: './tests/sting/Tasks-012.spec.ts' }), true, 'however it is spelled');
    for (const test of ['tests/sting/tasks-013.spec.ts', 'src/tasks-012.spec.ts', 'tests/sting/sub/tasks-012.spec.ts', '../tests/sting/tasks-012.spec.ts', '', undefined]) {
      assert.equal(ownsItsTest({ id: 'tasks-012', test }), false, String(test));
    }
  });

  it('matches critical flows by id, id prefix or area', () => {
    const s = { id: 'login-001', area: '/login' };
    assert.ok(matchesCriticalFlow(s, ['login']));
    assert.ok(matchesCriticalFlow({ id: 'x-1', area: '/Login/' }, ['/login']));
    assert.ok(matchesCriticalFlow({ id: 'login-flow', area: '/x' }, ['login-flow']));
    assert.ok(!matchesCriticalFlow({ id: 'loginx-1', area: '/other' }, ['login']));
    assert.ok(!matchesCriticalFlow(s, []));
  });
});

describe('what counts as a relevant change', () => {
  it('ignores docs, tooling and unit tests; keeps code, config and Sting tests', () => {
    for (const f of ['README.md', 'docs/a.png', 'CHANGELOG.mdx', '.sting/context/map.md', '.sting/cache/x.json', '.sting/queue/f.md', '.github/workflows/ci.yml', '.gitignore', 'src/a.test.ts', 'src/b.spec.jsx', '.eslintrc.json', 'LICENSE']) {
      assert.ok(isIgnorableChange(f), f);
    }
    for (const f of ['src/a.ts', 'src/app.css', 'package.json', 'tests/sting/x-1.spec.ts', '.sting/stories/a/x-1.md', '.sting/config.yml', '.sting/baselines/x/y.png']) {
      assert.ok(!isIgnorableChange(f), f);
    }
    assert.deepEqual(relevantChanges(['README.md', 'src/a.ts']), ['src/a.ts']);
  });
});

describe('selecting stories', () => {
  const setup = (gate = '') => {
    const dir = tmpProject({
      config: `gate:\n  critical_flows: [login]\n${gate}`,
      files: {
        '.sting/context/map.md': MAP,
        '.sting/stories/tasks/tasks-001.md': story({ id: 'tasks-001', area: '/tasks' }),
        '.sting/stories/tasks/tasks-002.md': story({ id: 'tasks-002', area: '/tasks', status: 'awaiting-fix' }),
        '.sting/stories/tasks/tasks-003.md': story({ id: 'tasks-003', area: '/tasks', status: 'proposed' }),
        '.sting/stories/tasks/tasks-004.md': story({ id: 'tasks-004', area: '/tasks', status: 'retired' }),
        '.sting/stories/login/login-001.md': story({ id: 'login-001', area: '/login' }),
        '.sting/stories/billing/billing-001.md': story({ id: 'billing-001', area: '/billing' }),
        '.sting/stories/billing/billing-002.md': story({ id: 'billing-002', area: '/billing', critical: true }),
      },
    });
    return { stories: loadStories(dir).stories, map: loadMap(dir), config: loadConfig(dir).config };
  };
  const ids = (sel) => sel.selected.map((s) => s.id);

  it('takes the touched area plus critical stories and flows, never awaiting-fix, proposed or retired', () => {
    const ctx = setup();
    const sel = selectStories({ ...ctx, relevant: ['src/pages/tasks/index.tsx'] });
    assert.deepEqual(ids(sel), ['billing-002', 'login-001', 'tasks-001']);
    assert.equal(sel.why.get('billing-002'), 'critical');
    assert.equal(sel.why.get('login-001'), 'critical flow');
    assert.equal(sel.why.get('tasks-001'), 'area /tasks');
    assert.equal(sel.fellBackToAll, false);
  });

  it('includes a story whose own file or test changed, whatever the area', () => {
    const ctx = setup();
    assert.ok(ids(selectStories({ ...ctx, relevant: ['tests/sting/billing-001.spec.ts'] })).includes('billing-001'));
    assert.ok(ids(selectStories({ ...ctx, relevant: ['.sting/stories/billing/billing-001.md'] })).includes('billing-001'));
  });

  it('runs every approved story for changed files no area claims only when the config says unmapped: all', () => {
    const all = selectStories({ ...setup('  unmapped: all\n'), relevant: ['src/global.css'] });
    assert.deepEqual(ids(all), ['billing-001', 'billing-002', 'login-001', 'tasks-001']);
    assert.equal(all.fellBackToAll, true);
    assert.deepEqual(all.unmapped, ['src/global.css']);

    const strict = selectStories({ ...setup('  unmapped: ignore\n'), relevant: ['src/global.css'] });
    assert.deepEqual(ids(strict), ['billing-002', 'login-001'], 'only the always-on stories');
    assert.equal(strict.fellBackToAll, false);
  });

  it('by default (unmapped: critical) adds nothing to the critical stories and flows for files no area claims, and says so', () => {
    for (const gate of ['', '  unmapped: critical\n', '  unmapped: Critical\n', '  unmapped: nonsense\n']) {
      const sel = selectStories({ ...setup(gate), relevant: ['src/global.css'] });
      assert.deepEqual(ids(sel), ['billing-002', 'login-001'], JSON.stringify(gate));
      assert.deepEqual([sel.fellBackToAll, sel.onlyCritical], [false, true], JSON.stringify(gate));
      assert.deepEqual(sel.unmapped, ['src/global.css']);
    }
    const ignore = selectStories({ ...setup('  unmapped: ignore\n'), relevant: ['src/global.css'] });
    assert.deepEqual([ids(ignore), ignore.onlyCritical], [['billing-002', 'login-001'], false], 'ignore picks the same stories and stays silent about it');

    const mixed = selectStories({ ...setup(), relevant: ['src/pages/tasks/index.tsx', 'src/global.css'] });
    assert.deepEqual(ids(mixed), ['billing-002', 'login-001', 'tasks-001'], 'a mapped change still brings its area');
    assert.equal(mixed.onlyCritical, true);
    assert.equal(selectStories({ ...setup(), relevant: ['src/pages/tasks/index.tsx'] }).onlyCritical, false, 'no unclaimed file, no note');
    const config = { gate: { critical_flows: ['login'] } };
    assert.equal(selectStories({ ...setup(), config, relevant: ['src/global.css'] }).onlyCritical, true, 'a hand-built config with no setting is the default too');
  });

  it('does not count Sting\'s own files as unmapped source', () => {
    const sel = selectStories({ ...setup(), relevant: ['.sting/config.yml', 'tests/sting/helper.ts'] });
    assert.equal(sel.fellBackToAll, false);
  });
});

describe('prompt context', () => {
  const dir = tmpProject({
    files: {
      '.sting/context/map.md': MAP,
      '.sting/context/pitfalls.md': `# Pitfalls\n\n## /tasks\n- Quick repeated submits created duplicates → ignore submits while saving\n\n## /login\n- Redirect loops\n`,
      '.sting/context/decisions.md': `# Decisions\n\n## /tasks\n- Due dates are stored in UTC\n`,
      '.sting/context/conventions.md': `# Conventions\n\nUse the shared Button.\n`,
      '.sting/stories/tasks/tasks-001.md': story({ id: 'tasks-001', area: '/tasks', criteria: ['Double click → one task'] }),
      '.sting/stories/tasks/tasks-002.md': story({ id: 'tasks-002', area: '/tasks', status: 'awaiting-fix' }),
    },
  });

  it('adds only the matched area, always with the rules', () => {
    const { text, focus } = buildPromptContext({ root: dir, prompt: 'change the todo list' });
    assert.deepEqual(focus, ['/tasks']);
    assert.ok(text.startsWith(RULES));
    assert.match(text, /Quick repeated submits created duplicates/);
    assert.match(text, /Due dates are stored in UTC/);
    assert.match(text, /tasks-001: As a user I want tasks-001\.\n\s+- Double click → one task/);
    assert.match(text, /tasks-002 \[known bug, not yet fixed; not part of the gate\]/);
    assert.match(text, /Use the shared Button/);
    assert.doesNotMatch(text, /Redirect loops/, 'other areas stay out');
  });

  it('lists the known areas when the prompt matches none', () => {
    const { text, focus } = buildPromptContext({ root: dir, prompt: 'rename the project' });
    assert.deepEqual(focus, []);
    assert.match(text, /Areas in \.sting\/context\/map\.md: \/tasks, \/login/);
  });

  it('counts areas the session already touched', () => {
    const { focus } = buildPromptContext({ root: dir, prompt: 'rename the project', touchedAreas: ['/login'] });
    assert.deepEqual(focus, ['/login']);
  });

  it('respects the size cap, dropping the lowest priority first and never the rules', () => {
    const big = tmpProject({
      files: {
        '.sting/context/map.md': '## /a\n- keywords: alpha\n',
        '.sting/context/pitfalls.md': `## /a\n${'- pitfall line that is fairly long\n'.repeat(60)}`,
        '.sting/context/conventions.md': `# C\n\n${'convention '.repeat(300)}`,
      },
    });
    const { text } = buildPromptContext({ root: big, prompt: 'alpha', maxChars: 1800 });
    assert.ok(text.length <= 1800, `length ${text.length}`);
    assert.ok(text.startsWith(RULES));
    assert.match(text, /pitfall line/);
    assert.match(text, /…\(truncated\)/);
    assert.doesNotMatch(text, /convention convention/, 'conventions come last and were cut');
    assert.ok(buildPromptContext({ root: big, prompt: 'alpha', maxChars: 10 }).text.startsWith(RULES), 'rules survive even an absurd cap');
  });
});
