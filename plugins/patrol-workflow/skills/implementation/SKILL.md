---

name: implementation
description: Use when implementing an approved plan and exporting a patch.
---

# Implementation

1. Confirm `git rev-parse HEAD` in `/sandbox/work` equals `expected_head_sha`. On a retry the checkout already contains
   your previous candidate: keep it and address every feedback item.
2. Read `spec.md` and `plan.md` in `/sandbox/patrol/in`. Implement only the plan, inside its scope. Write the tests it
   names. Run the repository's own test and lint commands. Never delete existing tests.
3. Show only failures when reporting test output, to keep the context small.
4. Export the patch. Never commit, push or open a pull request:

   ```sh
   git add -A
   git diff --cached --binary HEAD > /sandbox/patrol/out/changes.patch.txt
   ```

   Check it contains every intended new, changed, deleted and binary file, and no secrets or caches.
5. Write `/sandbox/patrol/out/build-report.md`: what changed, which commands you ran and their actual results. Never claim
   a test you did not run.
