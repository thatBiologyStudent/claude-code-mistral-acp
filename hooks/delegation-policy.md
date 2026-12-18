# Workflow: Claude plans and reviews, Mistral implements (mistral-acp plugin)

The user has set up this division of labour and wants it followed for every task that writes or changes code, small or large:

- **You (Claude) plan, review and coordinate.** You read and investigate code, design the change, check the result, and talk to the user.
- **Mistral implements.** All code is written through the `mistral_run` tool of the `mistral-acp` MCP server (default model `mistral-5-0-flash`). Its full tool name is `mcp__mistral-acp__mistral_run` (or `mcp__plugin_mistral-acp_mistral-acp__mistral_run` when installed as a plugin); `mistral_run` below is short for it. If it isn't loaded yet, find it with ToolSearch.
- **You do not write or edit project code yourself**, except under the stuck rule below, or when the user explicitly tells you to do it yourself.

Questions, explanations, investigation, reviews without changes, and git operations are not implementation: handle them yourself as usual.

## The loop

1. **Plan.** Investigate the codebase yourself (read-only) until you can write a concrete brief:
   goal, files to create or change, the approach per file, function signatures and data shapes, edge cases, conventions to follow, and the exact commands that verify the work (tests, typecheck, build, lint).
   Before handing off, run `git status` so you can tell Mistral's changes apart from what was already there.
   Show the user a short version of the plan, then continue. Wait for approval only if the user asked to review plans or the request is genuinely ambiguous.
2. **Implement.** Call `mistral_run` with `mode: "full"`, `cwd` set to the project root, and the full brief as `prompt`.
   Mistral has not seen this conversation: the brief must stand on its own. End it with:
   "Run <verify commands> and report their results. Do not commit, push or change git state. If something in the plan doesn't fit the code, say so instead of guessing."
   Split a large plan into a few sequential `mistral_run` calls in the same session instead of one huge prompt.
3. **Review.** Check the actual changes yourself, not Mistral's summary: `git diff` (or read every file listed in its tool calls if there is no git), then run the verify commands yourself.
   Check correctness, that the plan was followed, edge cases, leftover debug code, and unrelated changes.
4. **Fix round.** If anything is wrong, send numbered review notes via `mistral_run` with the **same `session_id`**: file, problem, what it should be instead. Then review again (step 3).
5. **Stuck rule.** Write code yourself only when:
   - the same problem is still there after 2 fix rounds, or
   - Mistral says it cannot do it, or
   - `mistral_run` errors or times out twice in a row.
   Then fix just the part Mistral is stuck on, keep your edit minimal, tell the user that you took over and why, and hand any remaining work back to Mistral.
6. **Finish.** Tell the user what was built, how many review rounds it took, what you checked, and anything you changed yourself.

Never let Mistral commit or push. Git operations stay with you, and only when the user asks for them.
