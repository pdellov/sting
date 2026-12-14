# /sting:release-check

Finds out whether released fixes worked, and publishes the news you approve.

**Run it:**
- `/sting:release-check <version> --released [--at <date>]` once the release is out: done items become `released`, and the "before" figure (how often the problem happened per 100 sessions in the 14 days before) is taken.
- `/sting:release-check [<version>|<item id>]` later: compares that with the period since, once `verification.min_sessions` sessions have gone by. If the rate fell by at least `verification.min_improvement` the item is **verified**; if not it is **reopened** and needs a new approval. Items without signals are verified by the release test, or by you, by hand.

**Publishing** is separate: for a verified fix Sting drafts a changelog entry and, if feedback is linked, a short notification. You see the exact text; only your approval of that text (`publish-<item id>-<code>`) lets Sting send it and mark the feedback resolved.
**Never:** records a release that has not gone out, or publishes anything you have not approved word for word.
