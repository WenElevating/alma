import { jsonSchema, simulateReadableStream, streamText } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { expect, it } from 'vitest';
import { acpStreamTools, loadAcpSdk } from './acp-sdk';

it('accepts the agent’s own dynamic tool without a running session or local executor', async () => {
    const { ACP_PROVIDER_AGENT_DYNAMIC_TOOL_NAME: toolName } = await loadAcpSdk();
    const tools = await acpStreamTools();
    // The real SDK validates the call before the agent reports the result.
    // A missing declaration emits tool-error even though the agent executed it.
    const model = new MockLanguageModelV3({
        doStream: {
            stream: simulateReadableStream({
                chunks: [
                    { type: 'tool-input-start', id: 'c1', toolName: 'Bash' },
                    { type: 'tool-call', toolCallId: 'c1', toolName, input: JSON.stringify({ toolCallId: 'c1', toolName: 'Bash', args: {} }) },
                    { type: 'tool-result', toolCallId: 'c1', toolName, result: 'done' },
                ],
            }),
        },
    });
    const events = [];
    for await (const part of streamText({ model, prompt: 'test', tools }).fullStream) {
        if (part.type === 'tool-error' || part.type === 'error') events.push(String(part.error));
        if (part.type === 'tool-result') events.push(part.output);
    }
    expect(events).toEqual(['done']);
    expect(Object.keys(tools)).toEqual([toolName]);
    expect(tools[toolName]).toMatchObject({ type: 'provider', id: toolName });
    expect(tools[toolName].execute).toBeUndefined();
});

it('keeps only this turn’s selected MCP tools when a session is reused', async () => {
    const { ACP_PROVIDER_AGENT_DYNAMIC_TOOL_NAME: toolName } = await loadAcpSdk();
    const mcp = { inputSchema: jsonSchema({ type: 'object' }), execute: async () => 'ok' };
    const tools = await acpStreamTools({ test__read: mcp });
    expect(tools.test__read).toBe(mcp);
    expect(Object.keys(tools)).toEqual(['test__read', toolName]);
    expect(Object.keys(await acpStreamTools({}))).toEqual([toolName]);
});
