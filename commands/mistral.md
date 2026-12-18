---
description: Hand a one-off task or question straight to Mistral, outside the plan/review loop
argument-hint: "[--edit|--full] [--model <id>] <task for Mistral>"
---

Send the following to Mistral with the `mistral_run` tool (MCP server `mistral-acp`), as a one-off.

Request: $ARGUMENTS

- Flags at the start: `--edit` → `mode: "edit"`, `--full` → `mode: "full"`, otherwise `mode: "read-only"`. `--model <id>` → pass `model`. Strip the flags from the prompt.
- Pass the current working directory as `cwd`. Add any context from this conversation that Mistral needs, since it hasn't seen it.
- Report what Mistral answered or did. If it changed files, check the changes (`git diff`, or read the files) and point out problems.
