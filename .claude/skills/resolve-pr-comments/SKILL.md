---
name: resolve-pr-comments
description: Work through the open review comments on a GitHub pull request: fix or answer each one, push the fixes, reply in each thread and resolve the addressed threads. Use when a PR has review comments to address.
disable-model-invocation: true
---

# Resolve PR comments

Address the open review comments on pull request `$ARGUMENTS` (a number or URL; with none, the PR of the current branch: `gh pr view --json number -q .number`). Issue tracker conventions: `docs/agents/issue-tracker.md`.

1. **Land on the PR's branch.** `gh pr view <n> --json headRefName,state`. Stop unless the state is `OPEN`. Check that `git branch --show-current` equals `headRefName` and the tree is clean; otherwise ask the user before switching.
2. **List the open threads.** Fetch every review thread with its resolved flag, path, line and comments:
   `gh api graphql -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{id isResolved isOutdated path line originalLine comments(first:20){nodes{databaseId author{login} body}}}}}}}' -f o={owner} -f r={repo} -F n=<n>`
   Keep threads where `isResolved` is false. Add the PR's top-level comments (`gh pr view <n> --comments`) that ask for a change. Read each thread's code in the working tree, around its line, before judging it.
   Note each thread's `id` and its first comment's `databaseId` now. A push changes `line` (null once the code moved or changed) and leaves `originalLine`, `id` and `databaseId` as they were, so step 7 works from the noted ids. If you must fetch again, match threads on `path` plus `originalLine`, and assert that every triaged thread matched exactly once before posting anything.
3. **Triage with the user.** Give every open thread one disposition, quoting the comment and the code:
   - `fix`: the comment is right; say what you will change.
   - `answer`: the code is right or the change belongs to another ticket; say why, and name the ticket.
   - `ask`: the comment is unclear; say what you need to know.

   Show the list and wait for the user's decisions. The user's choice wins over your recommendation.
4. **Make the fixes.** Use `/tdd` where a fix changes behaviour. Keep each fix to what its comment asks. Run `pnpm lint`, `pnpm typecheck`, `pnpm boundaries` and `pnpm test`; done means all four exit 0.
5. **Commit.** One commit on the PR's branch, `Address review comments on PR #<n>`, listing what changed per comment.
6. **Confirm before publishing.** Pushing and replying notify the reviewer. Show the commit and the reply text for every thread, then wait for a go-ahead.
7. **Push, reply, resolve.** Push with a plain `git push origin <branch>`. Reply in each thread:
   `gh api repos/{owner}/{repo}/pulls/<n>/comments/<databaseId of the first comment>/replies -f body="<reply>"`.
   A `fix` reply names the commit short SHA and the change; an `answer` or `ask` reply carries the reasoning or question.

   Resolve a thread only when its fix is pushed or the reviewer agreed in the thread:
   `gh api graphql -f query='mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}' -f id=<thread id>`.
   Leave `answer` and `ask` threads open for the reviewer.
8. **Report.** List each thread with its outcome (fixed and resolved, answered and open, waiting on a reply) and the PR's CI status from `gh pr checks <n>`. Merging is never part of this skill.
