import type { Connector, ProviderId } from '../src/types.ts';
import { byokTransport } from '../src/transport/byok.ts';

const [flag, provider, model] = process.argv.slice(2);
const variables = { openai: 'LAB_OPENAI_KEY', anthropic: 'LAB_ANTHROPIC_KEY', gemini: 'LAB_GEMINI_KEY' } as const;
const valid = provider === 'openai' || provider === 'anthropic' || provider === 'gemini';
const key = flag === '--live' && valid ? process.env[variables[provider]] : undefined;
if (flag !== '--live' || !valid || !model || !key) {
  console.log('Usage: set LAB_OPENAI_KEY, LAB_ANTHROPIC_KEY or LAB_GEMINI_KEY for your provider, then run node examples/live.ts --live <openai|anthropic|gemini> <model>');
  process.exitCode = 1;
} else {
  try {
    const modulePath = `../src/connectors/${provider}.ts`;
    const module = await import(modulePath) as Record<ProviderId, Connector>;
    const connector = module[provider];
    const request = connector.buildRequest({ model, system: '', messages: [{ role: 'user', text: 'Say hello.' }], tools: [], maxOutputTokens: 64 });
    const bytes = await byokTransport({ provider, apiKey: key })(request, new AbortController().signal);
    for await (const event of connector.parse(bytes)) {
      if (event.type === 'text') process.stdout.write(event.text.split(key).join('[redacted]'));
      if (event.type === 'error') throw new Error(event.message);
    }
  } catch {
    console.error('Live request failed. Check your provider configuration.');
    process.exitCode = 1;
  }
}
