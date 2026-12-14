import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadMap, areasForPrompt } from './areas.mjs';
import { splitSections, truncate } from './markdown.mjs';
import { paths } from './project.mjs';
import { loadStories, normArea } from './stories.mjs';

export const RULES = [
  '[Sting] Rules for this session:',
  '1. If this prompt changes visible behavior (UI, copy, flows, validation, permissions), invoke the `sting:write-stories` skill BEFORE writing code: draft stories with acceptance criteria, get the user\'s confirmation with AskUserQuestion, then generate tests with `sting:story-to-test`. For refactors, docs, config or backend-only work, skip stories.',
  '2. A gate runs when you stop, covering the stories of the areas you changed (their tests, console errors, screenshots). You cannot finish while it is red; fix the application code.',
  '3. Never edit tests/sting/**, .sting/baselines/** or a story\'s `status` to make a check pass. A guard blocks it unless the user approved that story change.',
].join('\n');

function readSections(file) {
  return existsSync(file) ? splitSections(readFileSync(file, 'utf8')) : { preamble: '', sections: [] };
}

function areaText(parsed, area) {
  const key = normArea(area);
  return parsed.sections.filter((s) => normArea(s.heading) === key).map((s) => s.body).filter(Boolean).join('\n');
}

/**
 * The text injected on UserPromptSubmit: fixed rules, then the context of the areas the prompt (or
 * the session's changes so far) touches, trimmed to `maxChars`. Priority when space is short:
 * pitfalls, decisions, stories, conventions.
 */
export function buildPromptContext({ root, prompt, touchedAreas = [], maxChars = 6000 }) {
  const p = paths(root);
  const map = loadMap(root);
  const focus = [...new Set([...areasForPrompt(map, prompt), ...touchedAreas])].slice(0, 3);
  const { stories } = loadStories(root);
  const pitfalls = readSections(join(p.context, 'pitfalls.md'));
  const decisions = readSections(join(p.context, 'decisions.md'));
  const conventions = readSections(join(p.context, 'conventions.md'));

  const blocks = [];
  for (const area of focus) {
    const pit = areaText(pitfalls, area);
    if (pit) blocks.push(`Known pitfalls for ${area}:\n${pit}`);
  }
  for (const area of focus) {
    const dec = areaText(decisions, area);
    if (dec) blocks.push(`Decisions for ${area} (do not undo):\n${dec}`);
  }
  for (const area of focus) {
    const key = normArea(area);
    const mine = stories.filter((s) => normArea(s.area) === key && (s.status === 'approved' || s.status === 'awaiting-fix'));
    if (!mine.length) continue;
    const lines = mine.map((s) => {
      const tag = s.status === 'awaiting-fix' ? ' [known bug, not yet fixed; not part of the gate]' : '';
      const criteria = s.criteria.map((c) => `  - ${c}`).join('\n');
      return `- ${s.id}${tag}: ${s.title}${criteria ? `\n${criteria}` : ''}`;
    });
    blocks.push(`Stories for ${area} (they run in the gate; keep them green):\n${lines.join('\n')}`);
  }
  const conv = [conventions.preamble, ...focus.map((a) => areaText(conventions, a))].filter(Boolean).join('\n');
  if (conv) blocks.push(`Conventions:\n${conv}`);
  if (!focus.length && map.length) {
    blocks.push(`Areas in .sting/context/map.md: ${map.map((m) => m.area).join(', ')}. None matched this prompt yet.`);
  }

  let budget = Math.max(0, maxChars - RULES.length);
  const kept = [];
  for (const block of blocks) {
    const cost = block.length + 2;
    if (cost <= budget) {
      kept.push(block);
      budget -= cost;
    } else {
      if (budget > 200) kept.push(truncate(block, budget - 2));
      break;
    }
  }
  return { text: [RULES, ...kept].join('\n\n'), focus };
}
