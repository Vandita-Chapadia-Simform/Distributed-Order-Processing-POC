---
name: create-pr
description: Push the current issue branch and open a GitHub pull request that closes its issue.
disable-model-invocation: true
---

# Create PR

Open a pull request for the current branch. Issue tracker conventions: `docs/agents/issue-tracker.md`.

1. **Resolve the branch.** Run `git branch --show-current`. Stop if it is `main`. The branch name starts with the issue number (`2-walking-skeleton-…`); that number is the issue this PR closes. Without one, ask the user.
2. **Run the checks, all four.** `pnpm lint`, `pnpm typecheck`, `pnpm boundaries`, `pnpm test`. Done means every one exits 0; fix failures before going on.
3. **Gather the facts.** `git log main..HEAD --oneline` for the commits, `git diff main...HEAD --stat` for the shape, `gh issue view <n>` for the acceptance criteria.
4. **Write the body** with the `mattpocock-skills:pr` skill, using the template below. Name every acceptance criterion with its evidence: the command run, or "not verified: <reason>". Use glossary terms from `CONTEXT.md`.
5. **Confirm before publishing.** Show the title and body and ask the user; a PR is outward-facing and notifies reviewers.
6. **Publish.** `git push -u origin <branch>`, then `gh pr create --base main --title "<imperative summary> (#<n>)" --body-file <file>`. Print the PR URL.

## Body template

```markdown
Closes #<n>

## What changed
<two to four lines in outcome terms>

## Acceptance criteria
- [x] <criterion>: <evidence>
- [ ] <criterion>: not verified: <reason>

## Notes for review
<decisions, deviations from docs/design/design.md, follow-ups>

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
