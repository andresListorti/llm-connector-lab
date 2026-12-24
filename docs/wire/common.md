# Rules shared by the three connectors
Read on 2026-12-24 from the public documentation linked in each file. Fixtures are written by hand from it, and never recorded traffic.

- `parse` emits text as it arrives, skipping empty strings. It emits a tool call only once its arguments are complete.
- Tool calls are held back until the stream's end state is known. `finish: tool-calls` is preceded by its calls, in the order the model made them. When the stream ends as `length`, `filtered` or an error, no tool call is emitted.
- A stream that ends without its terminal event gives `error` `cut-off`. Arguments that are not a JSON object give `error` `cut-off` when the provider says the token limit was hit, and `bad-stream` otherwise. Never emit a call with invented `{}` arguments; an empty arguments string on a completed call means `{}`.
- Data that is not JSON, or lacks a field we need, gives `error` `bad-stream`. Unknown event types are ignored.
- Thinking or reasoning text is never emitted as text.
- `replay.items` holds the provider's items unchanged and in order. `buildRequest` sends them back when `replay.provider` matches.
- One exception: a turn that did not end in `tool-calls` keeps no tool call item (Anthropic `tool_use`, Gemini `functionCall`, OpenAI `function_call`) in `replay.items`, since no result will ever answer it and the next request would be rejected.
- `buildRequest` skips an assistant message that ends up with no content. Where the provider wants turns to alternate (Anthropic), the user turns around it merge.
- A read that fails with a `TransportError` ends the stream with `error` carrying its code and message. Any other read failure is `bad-stream`. `parse` never throws.
- Keys never appear in `buildRequest`. The BYOK transport adds them.
- Error messages keep the provider's own message, cut at 500 characters.

The six fixtures tell the same story for every provider:
| Fixture | Story |
|---|---|
| `text.sse` | text "Hello, " then "world." and stop |
| `one-tool.sse` | text "Let me check." then `get_order({"id":"A-17"})` |
| `parallel-tools.sse` | `get_order({"id":"A-17"})` and `get_order({"id":"B-42"})`, no text |
| `cut-args.sse` | a `get_order` call whose arguments never complete because the token limit was hit: finish `length`, no call |
| `error.sse` | text "Hel" then the provider's overloaded error: `error` `overloaded` |
| `structured.sse` | text whose pieces join to `{"status":"shipped","items":2}` and stop |
Each file starts with an SSE comment line: `: synthetic, written from <doc link>, 2026-12-24`.
