# OpenAI Responses API
Sources: https://developers.openai.com/api/docs/guides/function-calling.md , https://developers.openai.com/api/docs/guides/structured-outputs.md , https://developers.openai.com/api/reference/resources/responses/streaming-events

Request: `POST /v1/responses`, header `content-type: application/json`.
Body: `{ model, instructions: system, input: [...], tools: [...], max_output_tokens, stream: true, store: false }`. Leave out `tools` when empty and `instructions` when empty.
- user: `{ "role": "user", "content": text }`
- assistant without replay: `{ "role": "assistant", "content": text }` when text is not empty, then one `{ "type": "function_call", "call_id", "name", "arguments": "<JSON string>" }` per call.
- assistant with replay: the items, unchanged. Because `store` is false, leave out `reasoning` items that have no `encrypted_content`, as the server cannot look them up.
- tool result: `{ "type": "function_call_output", "call_id", "output": text }`. There is no error flag, so an error is sent as `"Tool error: " + text`.
- tool: `{ "type": "function", "name", "description", "parameters": inputSchema, "strict": false }`. Strict mode demands every property required and `additionalProperties: false`, which a tool from an MCP server need not follow.
- outputSchema: `"text": { "format": { "type": "json_schema", "name": "answer", "strict": true, "schema": outputSchema } }`

Stream: each `data:` is JSON with `type`.
- `response.output_text.delta` `{ item_id, output_index, delta }`: text. `response.refusal.delta` `{ delta }`: text too, and the end is `filtered`.
- `response.output_item.added` `{ output_index, item }`, where a function call is `{"type":"function_call","id":"fc_1","call_id":"call_1","name":"get_order","arguments":""}`
- `response.function_call_arguments.delta` `{ item_id, output_index, delta }`, `response.function_call_arguments.done` `{ item_id, output_index, arguments }`
- `response.output_item.done` `{ output_index, item }`, with the full item. Take calls and `replay.items` from here, ordered by `output_index`. Our call id is `call_id`, not `id`.
- `response.completed` `{ response }`: end, `tool-calls` when there are calls and `stop` otherwise.
- `response.incomplete` `{ response: { incomplete_details: { reason } } }`: `max_output_tokens` is `length`, `content_filter` is `filtered`.
- `response.failed` `{ response: { error: { code, message } } }` and `error` `{ code, message }`: `rate_limit_exceeded` is `rate-limit`; `server_error` and `server_is_overloaded` are `overloaded`; others are `invalid-request`.
