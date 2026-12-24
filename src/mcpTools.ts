import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { CallTool } from './runTools.ts';
import type { ToolDef } from './types.ts';

export async function mcpTools(client: Client): Promise<{ tools: ToolDef[]; callTool: CallTool }> {
  const tools: ToolDef[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? {} : { cursor });
    for (const tool of page.tools) {
      tools.push({ name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema });
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);

  const callTool: CallTool = async (call, signal) => {
    const result = await client.callTool({ name: call.name, arguments: call.args }, undefined, { signal });
    const content = result.content as { type: string; text?: string }[];
    const text = content.map(part => part.type === 'text' ? part.text : `[${part.type} left out]`).join('\n');
    return { text, isError: result.isError === true };
  };
  return { tools, callTool };
}
