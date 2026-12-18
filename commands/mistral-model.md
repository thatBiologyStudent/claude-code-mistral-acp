---
description: Show the Mistral models Vibe offers and choose the default for delegation
argument-hint: "[model-id] [thinking-level] | reset"
---

Use the tools of the `mistral-acp` MCP server (find them with ToolSearch if they aren't loaded).

Arguments: $ARGUMENTS

- **No arguments:** call `mistral_models` and show the user a compact list of models (id, name, thinking levels), marking the current default. Ask which one to use, then save their answer with `mistral_set_model`.
- **`reset`:** call `mistral_set_model` with `reset: true`.
- **Otherwise:** the first word is the model id, the optional second word the thinking level. Call `mistral_set_model` with them. If it reports an unknown id, show the available ones.

Confirm the result in one line. The choice applies to new `mistral_run` sessions in every project.
