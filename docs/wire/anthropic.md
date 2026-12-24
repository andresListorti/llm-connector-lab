# Anthropic Messages API
Sources: https://platform.claude.com/docs/en/build-with-claude/streaming.md , https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls.md , https://platform.claude.com/docs/en/build-with-claude/structured-outputs.md , https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons.md

Request: `POST /v1/messages`, headers `content-type: application/json` and `anthropic-version: 2023-06-01`.
Body: `{ model, max_tokens, system, messages, tools, stream: true }`. Leave out `system` and `tools` when empty.
- user: `{ "role": "user", "content": [{ "type": "text", "text" }] }`
- assistant without replay: a text block when not empty, then `{ "type": "tool_use", "id", "name", "input" }` per call. With replay: `content` is the items, unchanged, including `thinking` blocks and their `signature`, and `redacted_thinking`.
- tool results: `{ "type": "tool_result", "tool_use_id", "content": text, "is_error": true }` (`is_error` only when true). All results that follow one assistant turn go in ONE user message, results first. A user text that comes right after joins that same message, after the results.
- tool: `{ "name", "description", "input_schema": inputSchema }`
- outputSchema: `"output_config": { "format": { "type": "json_schema", "schema": outputSchema } }`

Stream: `event:` repeats the `type` in `data:`.
- `message_start`; `ping` (ignore)
- `content_block_start` `{ index, content_block }`: `{"type":"text","text":""}`, `{"type":"tool_use","id":"toolu_1","name":"get_order","input":{}}`, `{"type":"thinking","thinking":"","signature":""}` or `{"type":"redacted_thinking","data":"..."}`
- `content_block_delta` `{ index, delta }`: `text_delta` `{ text }`, `input_json_delta` `{ partial_json }` (strings to join and parse at `content_block_stop`; the first may be empty), `thinking_delta` `{ thinking }`, `signature_delta` `{ signature }`
- `content_block_stop` `{ index }`
- `message_delta` `{ delta: { stop_reason } }`: `end_turn` and `stop_sequence` are `stop`; `tool_use` is `tool-calls`; `max_tokens` and `model_context_window_exceeded` are `length`; `refusal` is `filtered`. `pause_turn` belongs to server tools, which we do not send: `bad-stream`.
- `message_stop`: end.
- `error` `{ error: { type, message } }`, possible after a 200: `overloaded_error` and `api_error` are `overloaded`; `rate_limit_error` is `rate-limit`; `authentication_error` and `permission_error` are `auth`; others are `invalid-request`.
