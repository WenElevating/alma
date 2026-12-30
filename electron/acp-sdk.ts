/**
 * The ACP provider, loaded on first use: it carries its own zod and the
 * ACP schema (~7 MB of heap), and most servers never start an ACP agent.
 */
import type { ToolSet } from 'ai';

let sdk: Promise<typeof import('@mcpc-tech/acp-ai-provider')> | undefined;

export function loadAcpSdk() {
    return (sdk ??= import('@mcpc-tech/acp-ai-provider'));
}

/**
 * The SDK validates agent-side calls against a provider declaration even
 * when no local tools are exposed. A cold session has no provider.tools
 * yet. Register at the Node stream boundary, just as the Go runner does.
 */
export async function acpStreamTools(selectedMcpTools: ToolSet = {}): Promise<ToolSet> {
    // The provider types target AI SDK 6. Its adapter forwards each tool
    // unchanged and adds a provider declaration understood by SDK 7.
    const register = (await loadAcpSdk()).acpTools as unknown as (tools: ToolSet) => ToolSet;
    return register(selectedMcpTools);
}
