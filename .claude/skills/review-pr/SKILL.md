---
name: review-pr
description: Review a GitHub pull request in conversation, reading the diff and quoting code with comments, then post the review on the PR on request. Use when asked to review a PR by number or link.
disable-model-invocation: true
---

# Review PR

Review pull request `$ARGUMENTS` (a number or URL; with none, the PR of the current branch: `gh pr view --json number -q .number`) as a colleague would: read the code yourself, talk through it in the conversation, and let the user steer. Issue tracker conventions: `docs/agents/issue-tracker.md`.

1. **Read the PR.** `gh pr view <n> --comments`, then `gh pr diff <n>`. Stop if it is not open. Note comments already posted so nothing repeats.
2. **Read the intent.** Fetch the closing issue (`gh issue view <issue>`) for its acceptance criteria, and the parts of `docs/design/design.md`, `CONTEXT.md` and `docs/adr/` that the diff touches.
3. **Read the code, not just the diff.** Open each changed file around its hunks with Read, so a finding rests on the surrounding code. Check CI with `gh pr checks <n>`; run tests locally only when the user asks.
4. **Review in the conversation.** Walk through the change file by file. For each point, quote the code (`file:line` plus the few lines), say what is wrong or good and why, and suggest a fix as a snippet. Use plain prose, not a report template. Tag each point `blocking`, `suggestion` or `nit`, and say once what looks right. Cover acceptance criteria met or missing, correctness and races, ADR and design-doc rules, tests that assert behaviour, and unasked-for scope.
5. **Discuss.** Answer questions, re-read code the user points at, and change a finding when they show it is wrong. Do not move to posting until the user says so.
6. **Post on request.** Posting notifies the author, so show the exact comments first. With the user's go-ahead, send one review with inline comments:
   `gh api repos/{owner}/{repo}/pulls/<n>/reviews --method POST --input <file>` where the file holds `{"event":"COMMENT","body":"<summary>","comments":[{"path":"<file>","line":<n>,"side":"RIGHT","body":"<comment>"}]}`. Use `event` `REQUEST_CHANGES` or `APPROVE` only when the user names it. A fix the user asks for goes on the PR's branch as a commit, pushed on their confirmation. Merging is never part of this skill.
