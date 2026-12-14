import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseFrontmatter, readStatusLoose } from '../../scripts/lib/frontmatter.mjs';
import { parseYaml, YamlError } from '../../scripts/lib/yaml.mjs';
import { PLUGIN } from '../helpers.mjs';

describe('yaml subset', () => {
  it('reads the shipped config template', () => {
    const cfg = parseYaml(readFileSync(join(PLUGIN, 'templates', 'config.yml'), 'utf8'));
    assert.equal(cfg.app.url, 'http://localhost:3000');
    assert.equal(cfg.app.start, 'npm run dev');
    assert.deepEqual(cfg.gate.checks, ['stories', 'console', 'visual']);
    assert.equal(cfg.gate.visual_tolerance, 0.01);
    assert.equal(cfg.app.test_users, null, 'a key whose children are all comments is null');
  });

  it('handles scalars, comments and quoting', () => {
    const y = parseYaml(`
a: plain text   # trailing comment
b: "has # and : inside"
c: 'it''s fine'
d: true
e: ~
f: 12
g: 1.5
h: 2026-12-13
i: yes
j: 007
# full line comment
"quoted key": v
`);
    assert.deepEqual(y, { a: 'plain text', b: 'has # and : inside', c: "it's fine", d: true, e: null, f: 12, g: 1.5, h: '2026-12-13', i: 'yes', j: '007', 'quoted key': 'v' });
  });

  it('handles nested maps and lists', () => {
    const y = parseYaml(`
outer:
  inner:
    deep: 1
  list: [a, "b, c", 3]
block:
  - one
  - "two: still a string"
  - three # comment
same_indent_list:
- x
- y
`);
    assert.deepEqual(y.outer, { inner: { deep: 1 }, list: ['a', 'b, c', 3] });
    assert.deepEqual(y.block, ['one', 'two: still a string', 'three']);
    assert.deepEqual(y.same_indent_list, ['x', 'y']);
  });

  it('keeps colons in urls and list items that look like maps as strings', () => {
    const y = parseYaml('url: http://localhost:3000/a?b=c\nevidence:\n  - test: tests/x.spec.ts › title\n');
    assert.equal(y.url, 'http://localhost:3000/a?b=c');
    assert.deepEqual(y.evidence, ['test: tests/x.spec.ts › title']);
  });

  it('refuses what it cannot read instead of guessing', () => {
    assert.throws(() => parseYaml('a:\n\tb: 1'), YamlError);
    assert.throws(() => parseYaml('a: {b: 1}'), /inline maps/);
    assert.throws(() => parseYaml('a: |\n  text'), /multi-line/);
    assert.throws(() => parseYaml('a:\n  - b:\n      c: 1'), /nested structures inside lists/);
    assert.throws(() => parseYaml('a: "open'), /unterminated/);
    assert.throws(() => parseYaml('just text'), /expected "key: value"/);
  });

  it('drops prototype-polluting keys', () => {
    const y = parseYaml('__proto__: x\nconstructor: y\nok: 1');
    assert.deepEqual(Object.keys(y), ['ok']);
    assert.equal({}.polluted, undefined);
  });
});

describe('frontmatter', () => {
  it('splits a story and survives CRLF and BOM', () => {
    const fm = parseFrontmatter('\uFEFF---\r\nid: a-1\r\nstatus: approved\r\n---\r\nBody\r\n');
    assert.deepEqual(fm.data, { id: 'a-1', status: 'approved' });
    assert.equal(fm.body.trim(), 'Body');
  });

  it('returns an error, not an exception, for broken or unclosed frontmatter', () => {
    assert.match(parseFrontmatter('---\nid: x\nno end').error, /not closed/);
    assert.ok(parseFrontmatter('---\na: {b: 1}\n---\nx').error);
    assert.equal(parseFrontmatter('no frontmatter').hasFrontmatter, false);
  });

  it('reads the status even when the rest of the YAML is unparsable', () => {
    const text = '---\nid: x\nweird: {a: 1}\nstatus: "Approved"\n---\nbody';
    assert.ok(parseFrontmatter(text).error);
    assert.equal(readStatusLoose(text), 'approved');
    assert.equal(readStatusLoose('---\nid: x\n---\nstatus: approved in the body'), null);
    assert.equal(readStatusLoose('no frontmatter\nstatus: approved'), null);
  });
});
