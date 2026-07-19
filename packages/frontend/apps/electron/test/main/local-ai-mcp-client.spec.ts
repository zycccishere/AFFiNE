import { describe, expect, test, vi } from 'vitest';

import type {
  McpHttpError,
  McpRpcError,
} from '../../src/main/local-ai/mcp-client';
import { WorkspaceMcpClient } from '../../src/main/local-ai/mcp-client';

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('workspace MCP client', () => {
  test('allows the complete AFFiNE tool set and securely binds attachments', async () => {
    const requests: Record<string, unknown>[] = [];
    const toolNames = [
      'read_document',
      'semantic_search',
      'keyword_search',
      'blob_read',
      'create_document',
      'update_document',
      'update_document_meta',
      'untrusted_tool',
    ];
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push(body);
        if (body.method === 'tools/list') {
          return jsonResponse({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: toolNames.map(name => ({
                name,
                inputSchema:
                  name === 'blob_read'
                    ? {
                        type: 'object',
                        properties: {
                          contextId: { type: 'string' },
                          blobId: { type: 'string' },
                          chunk: { type: 'integer' },
                        },
                        required: ['contextId'],
                        additionalProperties: false,
                      }
                    : {
                        type: 'object',
                        properties: {},
                        additionalProperties: false,
                      },
              })),
            },
          });
        }
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: 'ok' }] },
        });
      }
    );
    const client = new WorkspaceMcpClient(
      'https://affine.example/api/workspaces/workspace-1/mcp',
      'workspace-1',
      'secret',
      fetchImpl as typeof globalThis.fetch,
      'context-1'
    );
    const signal = new AbortController().signal;

    const tools = await client.listTools(signal);
    expect(tools.map(tool => tool.name)).toEqual(toolNames.slice(0, -1));
    expect(tools.find(tool => tool.name === 'blob_read')).toMatchObject({
      strict: false,
      inputSchema: {
        required: [],
        properties: {
          blobId: { type: 'string' },
          chunk: { type: 'integer' },
        },
      },
    });

    await client.callTool('blob_read', { blobId: 'blob-1' }, signal);
    expect(requests.at(-1)).toMatchObject({
      method: 'tools/call',
      params: {
        name: 'blob_read',
        arguments: {
          blobId: 'blob-1',
          contextId: 'context-1',
        },
      },
    });

    await client.callTool(
      'create_document',
      { title: 'New page', content: 'Body' },
      signal
    );
    expect(requests.at(-1)).toMatchObject({
      params: { name: 'create_document' },
    });
    await expect(client.callTool('untrusted_tool', {}, signal)).rejects.toThrow(
      'Unsupported workspace tool'
    );
  });

  test('preserves MCP HTTP status for safe credential recovery', async () => {
    const client = new WorkspaceMcpClient(
      'https://affine.example/api/workspaces/workspace-1/mcp',
      'workspace-1',
      'expired',
      vi.fn(async () => new Response(null, { status: 401 })) as typeof fetch
    );

    await expect(
      client.listTools(new AbortController().signal)
    ).rejects.toEqual(expect.objectContaining<McpHttpError>({ status: 401 }));
  });

  test('preserves JSON-RPC error codes for narrow local fallbacks', async () => {
    const client = new WorkspaceMcpClient(
      'https://affine.example/api/workspaces/workspace-1/mcp',
      'workspace-1',
      'credential',
      vi.fn(async () =>
        jsonResponse({
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: -32001,
            message: 'Error executing tool: An internal error occurred.',
          },
        })
      ) as typeof fetch
    );

    await expect(
      client.callTool(
        'read_document',
        { docId: 'doc-1' },
        new AbortController().signal
      )
    ).rejects.toEqual(
      expect.objectContaining<McpRpcError>({
        code: -32001,
        message:
          'MCP error -32001: Error executing tool: An internal error occurred.',
      })
    );
  });
});
