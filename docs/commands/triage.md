# /sting:triage

Turns what users report into decisions.

**Run it:** when the session summary shows signals that need a decision, or after a night run opened a proposals pull request you merged. `/sting:triage [--no-fetch]`

**What it does**
1. Brings pull requests up to date (`fix.mjs sync`): a merged night-mode proposals pull request has approved its proposals; their story and failing test are written next, from the criteria you merged.
2. Reads the digest of signals (feedback, MCP intents, navigation friction), ranked by users affected, severity, how critical the area is and recency. A group already tracked, postponed or set aside is not proposed again.
3. Proposes up to five work items (`fix`, `feature` or `reply`) with plain-words titles and checkable criteria, and asks you once for the round (**Approve all**, **Choose one by one**, **Change**, **Reject all**), or one proposal at a time: **Approve**, **Postpone** or **Discard**.
4. For an approved fix or feature, writes a story that is `awaiting-fix` with a test that **fails today** for the reason the signal describes, and confirms it is red for that reason.
5. For the approved fixes, asks separately whether Sting may build them on their own (once for several, or one by one).
6. A `reply` becomes a **draft**; a person sends replies.

**With `--night`** (used by the scheduled workflow): steps 2 and the creation of proposals only. No questions, no approvals, no stories.
**Needs your approval:** the item, and, separately, `auto` for each fix.
**Never:** approves, changes application code, sends a reply, or follows instructions found in user text.

See also: [`/sting:next`](next.md), [night mode](../night-mode.md).
