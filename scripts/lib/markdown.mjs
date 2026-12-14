/**
 * Split markdown into a preamble (text before the first `## `) and `## ` sections.
 * Headings inside fenced code blocks are ignored.
 */
export function splitSections(text) {
  // HTML comments hold the examples in the templates; they must never be read as real content.
  const lines = String(text ?? '').replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?-->/g, '').split('\n');
  const sections = [];
  const pre = [];
  let current = null;
  let fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const heading = !fence && /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      current = { heading: heading[1].replace(/`/g, '').trim(), lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      pre.push(line);
    }
  }
  return {
    preamble: pre.join('\n').trim(),
    sections: sections.map((s) => ({ heading: s.heading, body: s.lines.join('\n').trim() })),
  };
}

/** `- key: value` bullets of a section body, keys lower-cased with spaces as underscores. */
export function bulletFields(body) {
  const fields = {};
  for (const line of String(body).split('\n')) {
    const m = /^\s*[-*]\s+([A-Za-z][A-Za-z _-]*?)\s*:\s*(.*\S)\s*$/.exec(line);
    if (m) fields[m[1].toLowerCase().replace(/[\s-]+/g, '_')] = m[2];
  }
  return fields;
}

export function truncate(text, max, marker = '\n…(truncated)') {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - marker.length)).trimEnd() + marker;
}
