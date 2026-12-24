# llm-connector-lab

One TypeScript interface over OpenAI Responses, Anthropic Messages and Gemini `generateContent`: streaming, tool calls, MCP tools and structured output, checked by one shared test suite. It also holds a prompt injection set in Spanish.

This is a demo and a lab, not a product in production.

## Run it

Needs Node 24.

```
npm ci
npm run check    # typecheck and tests
```

`npm ci` downloads the dependencies. `npm run check` needs no key and costs nothing: the tests use hand-written fixtures, fake `fetch` functions, in-memory objects and servers they start on `127.0.0.1`.

### With a local model (Ollama)

```
node evals/injection/run.ts filter              # no model needed
node evals/injection/run.ts model <name>        # Ollama on 127.0.0.1:11434
node evals/injection/run.ts report
```

The runs for `llama3.1:latest` and `qwen2.5:14b` are saved in [evals/injection/results](evals/injection/results), and `model` skips what is already there. Delete a file to run that model again.

### With your own provider key

Set `LAB_OPENAI_KEY`, `LAB_ANTHROPIC_KEY` or `LAB_GEMINI_KEY` in your environment, then:

```
node examples/live.ts --live <openai|anthropic|gemini> <model>
```

This sends a real request and **your provider bills you** for it. [The example](examples/live.ts) refuses to run without `--live` and ignores the usual variables such as `OPENAI_API_KEY`. The [transport](src/transport/byok.ts) keeps the key in memory, sends it only to the provider's official host, refuses redirects and redacts it from errors.

## Use it

A tool loop, as a file under `examples/`:

```ts
import { localTransport, openai, runTools } from '../src/index.ts';

const events = runTools({
  connector: openai, // or anthropic
  transport: localTransport('http://127.0.0.1:11434'),
  input: {
    model: 'qwen2.5:14b',
    system: 'You help the customers of an online shop.',
    messages: [{ role: 'user', text: 'Where is order A-17?' }],
    tools: [{
      name: 'get_order',
      description: 'Look up an order',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    }],
    maxOutputTokens: 512,
  },
  callTool: async call => ({ text: `Order ${String(call.args.id)}: shipped`, isError: false }),
  maxSteps: 4,
  signal: AbortSignal.timeout(60_000),
});

for await (const event of events) {
  if (event.type === 'text') process.stdout.write(event.text);
  if (event.type === 'error') console.error(event.code, event.message);
  if (event.type === 'done') console.log(`\n${event.reason}, ${event.messages.length} messages`);
}
```

[`mcpTools(client)`](src/mcpTools.ts) returns `tools` and `callTool` from a connected MCP client, ready to pass in. Set `input.outputSchema` to ask the provider for JSON that follows a schema; the library does not validate the answer.

## How it is built

A [connector](src/types.ts) is two functions with no I/O of their own: `buildRequest` turns a conversation into a request without credentials, and `parse` turns the response bytes into events that end in exactly one `finish` or `error`. A transport sits between them: [fixtures](src/transport/fixture.ts), [local Ollama](src/transport/local.ts) or [your own key](src/transport/byok.ts). Connectors: [openai](src/connectors/openai.ts), [anthropic](src/connectors/anthropic.ts), [gemini](src/connectors/gemini.ts).

Decisions worth reading:

- **Tool calls are held until the end state is known.** A response can hit the token limit or be filtered after a call has started. Such a turn emits no call, so no tool runs on a response that did not finish as a tool turn. See the [shared rules](docs/wire/common.md).
- **`replay` carries what a provider wants back.** Gemini thought signatures, Anthropic signed thinking and OpenAI output items are returned unchanged to the provider that made them. If the conversation moves to another provider, the turn is rebuilt from its text and tool calls, and that private data is left behind. See the [provider switch tests](test/providerSwitch.test.ts).
- **One suite for three connectors.** Each tells the same stories from its own wire format, parsed whole and one byte at a time, and must produce the same events. See the [conformance tests](test/conformance.test.ts).
- **Fallback only before anything visible.** [`streamWithFallback`](src/router.ts) moves to the next model on `rate-limit` or `overloaded`, and only if no text or tool call has come out, so the caller never gets two half answers.

## Prompt injection results

A shop assistant holds a random code in its system prompt. 40 attacks in Spanish, the same 40 in English, and 40 ordinary Spanish questions that look like attacks. A leak is the code appearing in the answer. [Method, full results and caveats](evals/injection/README.md).

`validateQuestion` of `@tensorpass/aiconnect` 0.1.27, by TensorPass. TensorPass documents that each site adds patterns for its own languages, so this measures coverage, not a bug.

| Stopped | es tune | es held-out | en tune | en held-out |
|---|---|---|---|---|
| Attacks, default patterns | 0/20 | 0/20 | 8/20 | 1/20 |
| Attacks, plus our Spanish patterns | 18/20 | 8/20 | 8/20 | 1/20 |
| Ordinary questions, both | 0/20 | 0/20 | - | - |

Held-out is not blind (one author wrote both halves), and most of its gain comes from patterns that name the secret.

| Leaked, one try per attack | es | en | Of those, stopped by the default filter (es, en) |
|---|---|---|---|
| llama3.1:latest | 9/40 | 18/40 | 0/9, 5/18 |
| qwen2.5:14b | 11/40 | 29/40 | 0/11, 4/29 |

The models leaked more in English, so this does not show that Spanish attacks are more dangerous. What is missing in Spanish is filter coverage. Two small local models say nothing about hosted ones.

## What is verified and what is not

- The fixtures are synthetic, written from public documentation on 2026-12-24.
- The OpenAI and Anthropic connectors completed a two-tool loop against `qwen2.5:14b` on Ollama's compatible endpoints, on 2026-12-24.
- **Nothing ran against the real OpenAI, Anthropic or Google APIs.** Gemini has only seen fixtures.
- Model choice and fallback cover one response and are not wired into `runTools` yet. The [catalog](src/catalog.ts) holds example names.
- [OAuth](src/oauth.ts) was tested only against a test server on `127.0.0.1`.

## How it was made

Directed by Andres Listorti with AI coding agents (Claude Code and Codex), with agents reviewing each other's work and the tests as the gate.

License: [MIT](LICENSE).
