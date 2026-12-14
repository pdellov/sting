# /sting:schedule

Sets up [night mode](../night-mode.md): a GitHub Actions workflow that, on a schedule, reads the signals and opens **one** pull request with proposals (merging it approves them), then builds the approved, unattended fixes, as many as `nightly.max_prs` allows, each in a pull request of its own.

**Run it:** once, after `/sting:init` and at least one signal module (or choose night mode in `/sting:init`'s proposal, which runs it last). `/sting:schedule` (or `/sting:schedule --suite` for the check that runs every approved story on pull requests).

**What it does:** asks where Sting is installed from and which tag to pin, when to run, which Claude credential to use and the nightly limit; writes `.github/workflows/sting-nightly.yml`; after your approval sets `nightly.enabled: true` in `.sting/config.yml`; prints the **names** of the secrets to create and the repository setting to turn on.
**Needs your approval:** the change to `nightly` (a protected setting).
**Never:** asks for, prints or writes a secret value; commits or pushes; merges anything.
