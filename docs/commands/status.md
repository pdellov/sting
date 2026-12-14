# /sting:status

Shows where the project stands. It changes nothing.

**Run it:** `/sting:status` for the overview from what Sting has on disk, `/sting:status --fetch` to refresh the signals first.

**Shows:** which areas and critical flows have stories, how the gate has behaved lately, the work queue, fixes being built on their own and pull requests waiting for you, what is in quarantine, what each release did, and whether the signal sources are healthy. First it brings pull requests up to date, so merged fixes show as done. It ends with at most three concrete next steps.
