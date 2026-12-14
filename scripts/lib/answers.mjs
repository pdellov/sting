import { ID_RE } from './approvals.mjs';

// Approval protocol. The agent asks with AskUserQuestion, one question per story, and puts a marker
// in the question text:  "Save story tasks-012 and generate its test? [sting:approve tasks-012]"
// with options `Approve` / `Change` / `Reject`. Only an exact `Approve` answer counts. The question
// text is visible to the human, so what they approve is what the marker names.
export const MARKER_RE = /\[sting:approve\s+([^\]]+)\]/i;

export function idsFromMarker(questionText) {
  const m = MARKER_RE.exec(String(questionText ?? ''));
  if (!m) return [];
  return [...new Set(m[1].split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter((s) => ID_RE.test(s)))];
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function toLabels(v) {
  if (Array.isArray(v)) return v.flatMap(toLabels);
  if (v == null) return [];
  if (isObject(v)) return toLabels(v.label ?? v.answer ?? v.value ?? v.selected ?? []);
  return [String(v).trim()];
}

/** All string content of a tool response, whatever its shape, capped. */
function flattenText(v, depth = 0) {
  if (depth > 5 || v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((x) => flattenText(x, depth + 1)).join('\n');
  if (isObject(v)) return Object.values(v).map((x) => flattenText(x, depth + 1)).join('\n');
  return '';
}

const isApprove = (labels) => labels.some((l) => /^approve\.?$/i.test(l));

/**
 * The PostToolUse payload for AskUserQuestion is not documented, so read it defensively. Three places can
 * carry the answers, and every one that does is read:
 *   1. an `answers` object (question text -> label or labels) on the response;
 *   2. the same on the input (the permission component can put the user's answers there);
 *   3. the response text, in the form  "question"="answer", "question"="answer".
 * The question texts are written by the agent, so they cannot be trusted to keep the text format unambiguous:
 * a question whose `"<question>"="` pattern appears more than once in the text, or two sources that disagree
 * about whether the answer was Approve, make that answer unreadable (nothing is approved, the user types it).
 * Returns a Map of question text -> labels (empty = unreadable), and a description of the shape for the debug file.
 */
export function extractAnswers(toolInput, toolResponse) {
  const questions = Array.isArray(toolInput?.questions) ? toolInput.questions : [];
  const sources = [];
  const fromObject = (obj) => new Map(Object.entries(obj).map(([q, a]) => [q, toLabels(a)]));
  if (isObject(toolResponse?.answers)) sources.push(fromObject(toolResponse.answers));
  if (isObject(toolInput?.answers)) sources.push(fromObject(toolInput.answers));
  const usedObject = sources.length > 0;

  const text = flattenText(toolResponse);
  const fromText = new Map();
  for (const q of questions) {
    const needle = `"${q.question}"="`;
    const at = text.indexOf(needle);
    if (at === -1) continue;
    if (text.indexOf(needle, at + 1) !== -1) {
      fromText.set(q.question, []); // the pattern is inside another question's text: cannot tell which is the answer
      continue;
    }
    const rest = text.slice(at + needle.length);
    const end = rest.indexOf('"');
    if (end !== -1) fromText.set(q.question, [rest.slice(0, end).trim()]);
  }
  if (fromText.size) sources.push(fromText);

  const answers = new Map();
  const names = new Set(sources.flatMap((m) => [...m.keys()]));
  for (const q of names) {
    const opinions = sources.map((m) => m.get(q)).filter(Boolean);
    const unreadable = opinions.some((o) => !o.length) || new Set(opinions.map(isApprove)).size > 1;
    answers.set(q, unreadable ? [] : opinions[0]);
  }

  const shape = {
    type: Array.isArray(toolResponse) ? 'array' : typeof toolResponse,
    keys: isObject(toolResponse) ? Object.keys(toolResponse) : [],
    source: usedObject ? 'answers-object' : fromText.size ? 'response-text' : 'none',
  };
  return { answers, shape };
}

/** Which marked questions were answered `Approve`, which were not, and which could not be read. */
export function readApprovals(toolInput, answers) {
  const approved = [];
  const declined = [];
  const unreadable = [];
  for (const q of Array.isArray(toolInput?.questions) ? toolInput.questions : []) {
    const ids = idsFromMarker(q.question);
    if (!ids.length) continue;
    const labels = answers.get(q.question);
    if (!labels || !labels.length) unreadable.push({ ids, question: q.question });
    else if (isApprove(labels)) approved.push({ ids, question: q.question, answer: labels });
    else declined.push({ ids, question: q.question, answer: labels });
  }
  return { approved, declined, unreadable };
}
