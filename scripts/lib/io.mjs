/** Read the hook payload (JSON on stdin). Never throws; returns {} when empty or invalid. */
export async function readPayload() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return { __unparsable: raw.slice(0, 200) };
  }
}

/**
 * Write to stdout/stderr and exit once both are flushed. `process.exit()` straight after a write
 * can truncate piped output, which would lose the message Claude is meant to read.
 */
export function finish({ code = 0, stdout = '', stderr = '' } = {}) {
  const nl = (s) => (s.endsWith('\n') ? s : `${s}\n`);
  const exit = () => process.exit(code);
  const toStderr = () => (stderr ? process.stderr.write(nl(stderr), exit) : exit());
  if (stdout) process.stdout.write(nl(stdout), toStderr);
  else toStderr();
}

/** Success output for a hook event that accepts additionalContext. */
export function contextOutput(eventName, additionalContext, extra = {}) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext }, ...extra });
}
