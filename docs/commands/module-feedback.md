# /sting:module-feedback

Adds a **feedback** module to your app: a button and dialog where users report bugs, ideas and questions.

**Run it:** once. It first looks for a feedback system the app already has. If there is one, it **connects it** through an adapter in the app (read only first, then status and reply drafts where that system's model can hold them) instead of building a second system, and tells you which parts of the contract the system cannot provide. If there is none, it asks where the button goes and where records live, and builds the module in the app's own stack. Either way it proves the result with Sting's check (`signals.mjs check --enable feedback`) before switching the source on in the config.

**Built in:** a required consent line saying exactly what is sent; an optional screenshot that masks password, email, phone and card fields and anything marked `data-sting-mask` or `data-private` (shown to the person before sending); rate limits (and the contract's retention limits); records readable by Sting through MCP tools, following [the signal contract](../signal-contract.md).
**Never:** a credential in a file or message. Review the consent wording and the masking on your own sensitive pages: Sting cannot judge those for you.
