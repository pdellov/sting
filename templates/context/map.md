# Feature map

Features and routes → the code behind each. Sting reads this to decide which stories to run
for a change (files → area) and which context to add to a prompt (words in the prompt → area).
Keep one `##` section per area. The heading is the route or feature name used in each story's `area:`.

## /example
- name: Example page
- files: src/pages/example/**, src/components/ExampleForm.tsx
- keywords: example, sample

<!-- `files` is a comma-separated list of paths or globs (`*` within a folder, `**` across folders; no braces).
     A plain folder path matches everything under it. `keywords` are extra words that point to this area. -->
