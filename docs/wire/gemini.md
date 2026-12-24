# Gemini API, generateContent
Sources: https://ai.google.dev/api/generate-content , the public discovery document https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta , https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures
Google now steers new code to its Interactions API. This connector uses generateContent, still documented on that date.

Request: `POST /v1beta/models/{model}:streamGenerateContent?alt=sse` (model URL-encoded), header `content-type: application/json`.
Body: `{ systemInstruction: { parts: [{ text }] }, contents: [...], tools: [{ functionDeclarations: [...] }], generationConfig: { maxOutputTokens } }`. Leave out `systemInstruction` and `tools` when empty.
- user: `{ "role": "user", "parts": [{ "text" }] }`
- assistant without replay: `{ "role": "model", "parts": [...] }`, a text part when not empty, then `{ "functionCall": { "id", "name", "args" } }` per call, leaving out `id` when it starts with `gemini-call-`. Gemini 3 answers 400 when a `functionCall` of the current turn has no `thoughtSignature`, so the first `functionCall` part of a rebuilt turn also carries `"thoughtSignature": "skip_thought_signature_validator"`, Google's documented value for calls that did not come from Gemini (https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures). With replay: `parts` is the items, unchanged, so every `thoughtSignature` returns on the part it came on; nothing is added to them.
- tool results: `{ "functionResponse": { "id", "name", "response": { "output": text } } }`, or `{ "error": text }` on error. All results that follow one model turn go in ONE `user` content. A user text right after stays in its own content.
- tool: `{ "name", "description", "parametersJsonSchema": inputSchema }`
- outputSchema: `generationConfig.responseMimeType: "application/json"` and `generationConfig.responseJsonSchema: outputSchema`

Stream: each `data:` is a partial GenerateContentResponse; there is no `[DONE]`.
- `candidates[0].content.parts[]`: `{ text }`, `{ text, thought: true }` (never emitted as text), `{ functionCall: { id?, name, args? } }` whole in one part, each with an optional `thoughtSignature`, which may also come on a part with empty text. Keep every part in `replay.items`, except `functionCall` parts of a turn that did not end in `tool-calls` (see common.md).
- `functionCall.id` is optional. When missing, make `gemini-call-<random UUID>`: unique across turns, because another provider may receive the whole history and Anthropic requires unique ids. Never add the made up id to `replay.items`, and leave out `id` in the matching functionResponse when it starts with `gemini-call-`.
- `candidates[0].finishReason`: `STOP` is `tool-calls` when there are calls and `stop` otherwise; `MAX_TOKENS` is `length`; `SAFETY`, `RECITATION`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII` and `LANGUAGE` are `filtered`; others, such as `MALFORMED_FUNCTION_CALL`, are `bad-stream`. Usage may follow in a later chunk, so finish when the bytes end.
- `promptFeedback.blockReason` with no candidates is `filtered`.
- `{ "error": { code, message, status } }`: `RESOURCE_EXHAUSTED` is `rate-limit`; `UNAVAILABLE` and `INTERNAL` are `overloaded`; `UNAUTHENTICATED` and `PERMISSION_DENIED` are `auth`; others are `invalid-request`.
- `cut-args.sse`: no functionCall part arrives, only `finishReason: "MAX_TOKENS"`, since Gemini sends calls whole.
