# /sting:approve

Approves by typing, when answering Sting's question in the chat is not possible. Normally you approve by choosing **Approve** (or **Approve all**, when one question covers several stories or items) in a question Sting asks; this is the fallback.

**Run it:** `/sting:approve <id> [<id> ...]`, as the first line of your message.

An id is one of:
- a **story** (`tasks-012`) or a **work item** (`fix-20261213-1`);
- `auto-<item id>`: let that fix be built without you watching;
- `publish-<item id>-<code>`: approve the exact changelog text Sting showed you (the code is computed from the text, so another wording needs a new approval);
- `config`: a change to the protected settings in `.sting/config.yml`, for one turn.

**How it works:** a hook records the approval; nothing the model writes can. List every id of a batch on the one line. If any word on the line is not an approval id, nothing at all is recorded. An approval is used up once and lapses after 48 hours.
**Needs:** you, typing it. The model cannot run this command.
