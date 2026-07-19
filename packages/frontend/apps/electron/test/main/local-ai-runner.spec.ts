import { describe, expect, test, vi } from 'vitest';

import {
  LocalAgentRunner,
  localAgentRunnerTestUtils,
} from '../../src/main/local-ai/runner';
import type { LocalAIEvent } from '../../src/shared/local-ai';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { error: vi.fn() },
}));

vi.mock('../../src/main/local-ai/mcp-credential-storage', () => ({
  readMcpCredential: vi.fn(),
}));

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(events: unknown[]) {
  const body = `${events
    .map(event => `data: ${JSON.stringify(event)}\n\n`)
    .join('')}data: [DONE]\n\n`;
  return new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('local AI agent runner', () => {
  test('bounds SSE blocks, cumulative text, function arguments, and JSON bodies', async () => {
    const oversizedBlock = new Response(
      `data: ${'x'.repeat(1024 * 1024 + 1)}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }
    );
    await expect(
      localAgentRunnerTestUtils.consumeResponsesTurn(oversizedBlock, vi.fn())
    ).rejects.toMatchObject({ code: 'provider-limit' });

    const tooMuchText = sseResponse([
      { type: 'response.output_text.delta', delta: 'a'.repeat(600_000) },
      { type: 'response.output_text.delta', delta: 'b'.repeat(600_000) },
    ]);
    await expect(
      localAgentRunnerTestUtils.consumeResponsesTurn(tooMuchText, vi.fn())
    ).rejects.toMatchObject({ code: 'provider-limit' });

    const tooManyArguments = sseResponse([
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: {
          type: 'function_call',
          id: 'fc-large',
          call_id: 'call-large',
          name: 'keyword_search',
          arguments: 'x'.repeat(512 * 1024 + 1),
        },
      },
    ]);
    await expect(
      localAgentRunnerTestUtils.consumeResponsesTurn(tooManyArguments, vi.fn())
    ).rejects.toMatchObject({ code: 'provider-limit' });

    const oversizedJson = new Response(
      JSON.stringify({ padding: 'x'.repeat(8 * 1024 * 1024) }),
      { headers: { 'content-type': 'application/json' } }
    );
    await expect(
      localAgentRunnerTestUtils.consumeResponsesTurn(oversizedJson, vi.fn())
    ).rejects.toMatchObject({ code: 'provider-limit' });
  });

  test('cancels an unfinished response body after an early SSE terminator', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      },
      cancel,
    });
    await expect(
      localAgentRunnerTestUtils.consumeResponsesTurn(
        new Response(body, {
          headers: { 'content-type': 'text/event-stream' },
        }),
        vi.fn()
      )
    ).rejects.toMatchObject({ code: 'provider-incomplete' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  test('rejects a truncated provider stream instead of reporting success', async () => {
    const response = sseResponse([
      { type: 'response.created', response: { id: 'resp-truncated' } },
      { type: 'response.output_text.delta', delta: 'partial answer' },
    ]);

    await expect(
      localAgentRunnerTestUtils.consumeResponsesTurn(response, vi.fn())
    ).rejects.toMatchObject({
      code: 'provider-incomplete',
      message: 'The custom AI response stream ended before it completed.',
    });
  });

  test('does not expose or initialize workspace tools when disabled', async () => {
    const requestBodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        requestBodies.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>
        );
        return sseResponse([
          { type: 'response.created', response: { id: 'resp-no-tools' } },
          { type: 'response.output_text.delta', delta: 'No retrieval used.' },
          {
            type: 'response.completed',
            response: { id: 'resp-no-tools', output: [] },
          },
        ]);
      }
    );
    const runner = new LocalAgentRunner({
      fetchImpl: fetchImpl as typeof globalThis.fetch,
      getRuntimeConfig: () => ({
        enabled: true,
        configured: true,
        apiKey: 'provider-secret',
        responsesUrl: 'https://gateway.example/v1/responses',
        defaultModel: 'gpt-5.6-luna',
        defaultReasoningEffort: 'high',
        models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      readCredential: () => {
        throw new Error('credential lookup should not run');
      },
      defer: callback => callback(),
    });

    const completed = new Promise<void>((resolve, reject) => {
      runner.start(
        {
          requestId: 'request-no-tools',
          workspaceId: 'workspace-1',
          sessionId: 'session-no-tools',
          mcpEndpoint: 'https://affine.example/api/workspaces/workspace-1/mcp',
          messages: [{ role: 'user', content: 'Answer without my notes.' }],
          useWorkspaceTools: false,
        },
        event => {
          if (event.type === 'finish') resolve();
          if (event.type === 'error') reject(new Error(event.message));
        }
      );
    });
    await completed;

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(requestBodies[0]).not.toHaveProperty('tools');
    expect(requestBodies[0]).not.toHaveProperty('parallel_tool_calls');
  });

  test('aborts every active request in a session and waits for termination', async () => {
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true }
          );
        })
    );
    const runner = new LocalAgentRunner({
      fetchImpl: fetchImpl as typeof globalThis.fetch,
      getRuntimeConfig: () => ({
        enabled: true,
        configured: true,
        apiKey: 'provider-secret',
        responsesUrl: 'https://gateway.example/v1/responses',
        defaultModel: 'gpt-5.6-luna',
        defaultReasoningEffort: 'high',
        models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      defer: callback => callback(),
    });
    const events: LocalAIEvent[] = [];
    runner.start(
      {
        requestId: 'request-session-abort',
        workspaceId: 'workspace-1',
        sessionId: 'session-abort',
        mcpEndpoint: 'https://affine.example/mcp',
        messages: [{ role: 'user', content: 'wait' }],
        useWorkspaceTools: false,
      },
      event => events.push(event)
    );

    await runner.abortSession('workspace-1', 'session-abort');
    expect(events.at(-1)?.type).toBe('aborted');
  });

  test('streams a Responses API tool loop through workspace MCP', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push({ url, body });

        if (url.includes('/mcp')) {
          if (body.method === 'tools/list') {
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  {
                    name: 'keyword_search',
                    description: 'Search workspace documents',
                    inputSchema: {
                      type: 'object',
                      properties: { query: { type: 'string' } },
                      required: ['query'],
                      additionalProperties: false,
                    },
                  },
                  {
                    name: 'untrusted_write_tool',
                    inputSchema: { type: 'object' },
                  },
                ],
              },
            });
          }
          return jsonResponse({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: '{"docId":"doc-1","title":"Roadmap"}',
                },
              ],
            },
          });
        }

        if (!('previous_response_id' in body)) {
          return sseResponse([
            { type: 'response.created', response: { id: 'resp-1' } },
            {
              type: 'response.output_item.added',
              output_index: 0,
              item: {
                type: 'function_call',
                id: 'fc-1',
                call_id: 'call-1',
                name: 'keyword_search',
                arguments: '',
              },
            },
            {
              type: 'response.function_call_arguments.delta',
              item_id: 'fc-1',
              output_index: 0,
              delta: '{"query":"road',
            },
            {
              type: 'response.function_call_arguments.done',
              item_id: 'fc-1',
              output_index: 0,
              name: 'keyword_search',
              arguments: '{"query":"roadmap"}',
            },
            {
              type: 'response.output_item.done',
              output_index: 0,
              item: {
                type: 'function_call',
                id: 'fc-1',
                call_id: 'call-1',
                name: 'keyword_search',
                arguments: '{"query":"roadmap"}',
              },
            },
            {
              type: 'response.completed',
              response: {
                id: 'resp-1',
                output: [
                  {
                    type: 'function_call',
                    id: 'fc-1',
                    call_id: 'call-1',
                    name: 'keyword_search',
                    arguments: '{"query":"roadmap"}',
                  },
                ],
              },
            },
          ]);
        }

        return sseResponse([
          { type: 'response.created', response: { id: 'resp-2' } },
          { type: 'response.output_text.delta', delta: 'Found the roadmap.' },
          {
            type: 'response.completed',
            response: {
              id: 'resp-2',
              output: [],
              usage: { input_tokens: 10, output_tokens: 4 },
            },
          },
        ]);
      }
    );

    const runner = new LocalAgentRunner({
      fetchImpl: fetchImpl as typeof globalThis.fetch,
      getRuntimeConfig: () => ({
        enabled: true,
        configured: true,
        apiKey: 'provider-secret',
        responsesUrl: 'https://gateway.example/v1/responses',
        defaultModel: 'gpt-5.6-luna',
        defaultReasoningEffort: 'high',
        models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      readCredential: () => 'mcp-secret',
      defer: callback => callback(),
    });

    const events: LocalAIEvent[] = [];
    const completed = new Promise<void>((resolve, reject) => {
      runner.start(
        {
          requestId: 'request-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1',
          mcpEndpoint: 'https://affine.example/api/workspaces/workspace-1/mcp',
          messages: [{ role: 'user', content: 'What is on the roadmap?' }],
          model: 'gpt-5.6-terra',
          reasoningEffort: 'xhigh',
        },
        event => {
          events.push(event);
          if (event.type === 'finish') resolve();
          if (event.type === 'error') reject(new Error(event.message));
        }
      );
    });
    await completed;

    expect(events.map(event => event.type)).toEqual([
      'start',
      'tool-call',
      'tool-result',
      'text-delta',
      'finish',
    ]);
    expect(events.map(event => event.sequence)).toEqual([0, 1, 2, 3, 4]);
    expect(events[1]).toMatchObject({
      toolCallId: 'call-1',
      toolName: 'keyword_search',
      args: { query: 'roadmap' },
    });

    const firstModelRequest = requests[1].body;
    expect(firstModelRequest).toMatchObject({
      model: 'gpt-5.6-terra',
      reasoning: { effort: 'xhigh' },
      stream: true,
    });
    expect(firstModelRequest.tools).toEqual([
      expect.objectContaining({ name: 'keyword_search', strict: true }),
    ]);

    const toolRequest = requests[2].body;
    expect(toolRequest).toMatchObject({
      method: 'tools/call',
      params: {
        name: 'keyword_search',
        arguments: { query: 'roadmap' },
      },
    });

    const secondModelRequest = requests[3].body;
    expect(secondModelRequest.previous_response_id).toBe('resp-1');
    expect(secondModelRequest.input).toEqual([
      expect.objectContaining({
        type: 'function_call_output',
        call_id: 'call-1',
      }),
    ]);
    expect(JSON.stringify(requests)).not.toContain('provider-secret');
    expect(JSON.stringify(requests.map(request => request.body))).not.toContain(
      'mcp-secret'
    );
  });

  test('falls back to the active local document and blocks lossy replacement', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push({ url, body });
        if (url.includes('/mcp')) {
          if (body.method !== 'tools/list') {
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              error: {
                code: -32001,
                message: 'Error executing tool: An internal error occurred.',
              },
            });
          }
          return jsonResponse({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'read_document',
                  description: 'Read a document',
                  inputSchema: {
                    type: 'object',
                    properties: { docId: { type: 'string' } },
                    required: ['docId'],
                    additionalProperties: false,
                  },
                },
              ],
            },
          });
        }
        if (!('previous_response_id' in body)) {
          return jsonResponse({
            id: 'response-local-read-1',
            output: [
              {
                type: 'function_call',
                call_id: 'local-read-call',
                name: 'read_document',
                arguments: '{"docId":"doc-current"}',
              },
            ],
          });
        }
        if (body.previous_response_id === 'response-local-read-1') {
          return jsonResponse({
            id: 'response-local-read-2',
            output: [
              {
                type: 'function_call',
                call_id: 'blocked-update-call',
                name: 'update_document',
                arguments: '{"docId":"doc-current","content":"replacement"}',
              },
            ],
          });
        }
        return jsonResponse({ id: 'response-local-read-3', output: [] });
      }
    );
    const runner = new LocalAgentRunner({
      fetchImpl: fetchImpl as typeof globalThis.fetch,
      getRuntimeConfig: () => ({
        enabled: true,
        configured: true,
        apiKey: 'provider-secret',
        responsesUrl: 'https://gateway.example/v1/responses',
        defaultModel: 'gpt-5.6-luna',
        defaultReasoningEffort: 'high',
        models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      readCredential: () => 'mcp-secret',
      defer: callback => callback(),
    });

    const events: LocalAIEvent[] = [];
    const terminal = new Promise<LocalAIEvent>(resolve => {
      runner.start(
        {
          requestId: 'request-local-document',
          workspaceId: 'workspace-1',
          sessionId: 'session-local-document',
          mcpEndpoint: 'https://affine.example/api/workspaces/workspace-1/mcp',
          messages: [{ role: 'user', content: 'What is on this page?' }],
          params: {
            currentDocId: 'doc-current',
            localWorkspace: {
              documents: [
                {
                  docId: 'doc-current',
                  title: 'Current document',
                },
              ],
              currentDocument: {
                docId: 'doc-current',
                title: 'Current document',
                markdown: '# Current\n\nLocal-only content.',
              },
            },
          },
        },
        event => {
          events.push(event);
          if (['finish', 'error'].includes(event.type)) resolve(event);
        }
      );
    });

    expect((await terminal).type).toBe('finish');
    expect(
      requests.filter(request => request.url.includes('/mcp'))
    ).toHaveLength(2);
    const firstProviderBody = requests.find(
      request => !request.url.includes('/mcp')
    )?.body;
    expect(JSON.stringify(firstProviderBody)).not.toContain(
      'Local-only content.'
    );
    const toolResults = events.filter(event => event.type === 'tool-result');
    expect(toolResults).toHaveLength(2);
    expect(JSON.stringify(toolResults[0])).toContain('Local-only content.');
    const secondProviderBody = requests.filter(
      request => !request.url.includes('/mcp')
    )[1]?.body;
    expect(JSON.stringify(secondProviderBody)).toContain(
      'local-current-document-fallback'
    );
    expect(JSON.stringify(toolResults[1])).toContain(
      'Document replacement was blocked'
    );
    expect(
      requests.filter(
        request =>
          request.url.includes('/mcp') &&
          JSON.stringify(request.body).includes('update_document')
      )
    ).toHaveLength(0);
  });

  test.each([
    {
      markdownReplacementCompatible: true,
      expectedUpdateCalls: 1,
      expectedCompleteForReplacement: true,
    },
    {
      markdownReplacementCompatible: false,
      expectedUpdateCalls: 0,
      expectedCompleteForReplacement: false,
    },
  ])(
    'Markdown Safe replacement honors local compatibility ($markdownReplacementCompatible)',
    async ({
      markdownReplacementCompatible,
      expectedUpdateCalls,
      expectedCompleteForReplacement,
    }) => {
      const requests: Array<{ url: string; body: Record<string, unknown> }> =
        [];
      const fetchImpl = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          requests.push({ url, body });
          if (url.includes('/mcp')) {
            if (body.method === 'tools/list') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  tools: [
                    { name: 'read_document', inputSchema: { type: 'object' } },
                    {
                      name: 'update_document',
                      inputSchema: { type: 'object' },
                    },
                  ],
                },
              });
            }
            const params = body.params as { name?: string } | undefined;
            if (params?.name === 'read_document') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                error: {
                  code: -32001,
                  message: 'Error executing tool: An internal error occurred.',
                },
              });
            }
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: 'updated' }] },
            });
          }
          if (!('previous_response_id' in body)) {
            return jsonResponse({
              id: 'compatible-read',
              output: [
                {
                  type: 'function_call',
                  call_id: 'compatible-read-call',
                  name: 'read_document',
                  arguments: '{"docId":"doc-current"}',
                },
              ],
            });
          }
          if (body.previous_response_id === 'compatible-read') {
            return jsonResponse({
              id: 'compatible-update',
              output: [
                {
                  type: 'function_call',
                  call_id: 'compatible-update-call',
                  name: 'update_document',
                  arguments: '{"docId":"doc-current","content":"replacement"}',
                },
              ],
            });
          }
          return jsonResponse({ id: 'compatible-finish', output: [] });
        }
      );
      const runner = new LocalAgentRunner({
        fetchImpl: fetchImpl as typeof globalThis.fetch,
        getRuntimeConfig: () => ({
          enabled: true,
          configured: true,
          apiKey: 'provider-secret',
          responsesUrl: 'https://gateway.example/v1/responses',
          defaultModel: 'gpt-5.6-luna',
          defaultReasoningEffort: 'high',
          models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        }),
        readCredential: () => 'mcp-secret',
        persistTurn: async () => true,
        defer: callback => callback(),
      });

      const events: LocalAIEvent[] = [];
      const terminal = new Promise<LocalAIEvent>(resolve => {
        runner.start(
          {
            requestId: `request-compatible-${String(markdownReplacementCompatible)}`,
            turn: {
              id: 'compatible-turn',
              attemptEpoch: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            workspaceId: 'workspace-1',
            sessionId: 'session-compatible',
            mcpEndpoint:
              'https://affine.example/api/workspaces/workspace-1/mcp',
            messages: [{ role: 'user', content: 'Replace the document.' }],
            updateDocumentSafety: 'compatible',
            params: {
              localWorkspace: {
                documents: [
                  { docId: 'doc-current', title: 'Current document' },
                ],
                currentDocument: {
                  docId: 'doc-current',
                  title: 'Current document',
                  markdown: 'Current content',
                  markdownReplacementCompatible,
                  markdownReplacementIncompatibilities:
                    markdownReplacementCompatible ? [] : ['image'],
                },
              },
            },
          },
          event => {
            events.push(event);
            if (['finish', 'error'].includes(event.type)) resolve(event);
          }
        );
      });

      expect((await terminal).type).toBe('finish');
      expect(
        requests.filter(request => {
          const params = request.body.params as { name?: string } | undefined;
          return params?.name === 'update_document';
        })
      ).toHaveLength(expectedUpdateCalls);
      const readResult = events.find(
        event =>
          event.type === 'tool-result' && event.toolName === 'read_document'
      );
      if (!readResult || readResult.type !== 'tool-result') {
        throw new Error('Expected the local read result.');
      }
      const result = readResult.result as {
        content?: Array<{ text?: string }>;
      };
      expect(JSON.parse(result.content?.[0]?.text ?? '{}')).toMatchObject({
        completeForReplacement: expectedCompleteForReplacement,
      });
    }
  );

  test.each([
    {
      name: 'missing completeness flags',
      cloudDocument: { docId: 'doc-current', markdown: 'cloud legacy' },
    },
    {
      name: 'explicitly partial',
      cloudDocument: {
        docId: 'doc-current',
        markdown: 'cloud partial',
        partial: true,
        lossless: false,
      },
    },
  ])(
    'Markdown Safe uses a compatible local fallback for a cloud read that is $name',
    async ({ name, cloudDocument }) => {
      const updateCalls: Record<string, unknown>[] = [];
      const fetchImpl = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (url.includes('/mcp')) {
            if (body.method === 'tools/list') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  tools: [
                    { name: 'read_document', inputSchema: { type: 'object' } },
                    {
                      name: 'update_document',
                      inputSchema: { type: 'object' },
                    },
                  ],
                },
              });
            }
            const params = body.params as { name?: string } | undefined;
            if (params?.name === 'read_document') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  content: [
                    { type: 'text', text: JSON.stringify(cloudDocument) },
                  ],
                },
              });
            }
            updateCalls.push(body);
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: 'updated' }] },
            });
          }
          if (!('previous_response_id' in body)) {
            return jsonResponse({
              id: `incomplete-cloud-read-${name}`,
              output: [
                {
                  type: 'function_call',
                  call_id: `incomplete-cloud-read-call-${name}`,
                  name: 'read_document',
                  arguments: '{"docId":"doc-current"}',
                },
              ],
            });
          }
          if (body.previous_response_id === `incomplete-cloud-read-${name}`) {
            return jsonResponse({
              id: `incomplete-cloud-update-${name}`,
              output: [
                {
                  type: 'function_call',
                  call_id: `incomplete-cloud-update-call-${name}`,
                  name: 'update_document',
                  arguments: '{"docId":"doc-current","content":"replacement"}',
                },
              ],
            });
          }
          return jsonResponse({
            id: `incomplete-cloud-finish-${name}`,
            output: [],
          });
        }
      );
      const runner = new LocalAgentRunner({
        fetchImpl: fetchImpl as typeof globalThis.fetch,
        getRuntimeConfig: () => ({
          enabled: true,
          configured: true,
          apiKey: 'provider-secret',
          responsesUrl: 'https://gateway.example/v1/responses',
          defaultModel: 'gpt-5.6-luna',
          defaultReasoningEffort: 'high',
          models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        }),
        readCredential: () => 'mcp-secret',
        persistTurn: async () => true,
        defer: callback => callback(),
      });

      const events: LocalAIEvent[] = [];
      const terminal = new Promise<LocalAIEvent>(resolve => {
        runner.start(
          {
            requestId: `request-compatible-incomplete-${name}`,
            turn: {
              id: `turn-compatible-incomplete-${name}`,
              attemptEpoch: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            workspaceId: 'workspace-1',
            sessionId: 'session-compatible-incomplete',
            mcpEndpoint:
              'https://affine.example/api/workspaces/workspace-1/mcp',
            messages: [{ role: 'user', content: 'Replace the document.' }],
            updateDocumentSafety: 'compatible',
            params: {
              localWorkspace: {
                documents: [
                  { docId: 'doc-current', title: 'Current document' },
                ],
                currentDocument: {
                  docId: 'doc-current',
                  title: 'Current document',
                  markdown: 'local complete markdown',
                  markdownReplacementCompatible: true,
                  markdownReplacementIncompatibilities: [],
                },
              },
            },
          },
          event => {
            events.push(event);
            if (['finish', 'error'].includes(event.type)) resolve(event);
          }
        );
      });

      expect((await terminal).type).toBe('finish');
      expect(updateCalls).toHaveLength(1);
      const readResult = events.find(
        event =>
          event.type === 'tool-result' && event.toolName === 'read_document'
      );
      if (!readResult || readResult.type !== 'tool-result') {
        throw new Error('Expected the local fallback read result.');
      }
      const readPayload = JSON.parse(
        String(
          (readResult.result as { content?: Array<{ text?: string }> })
            .content?.[0]?.text ?? '{}'
        )
      ) as Record<string, unknown>;
      expect(readPayload).toMatchObject({
        source: 'local-current-document-fallback',
        markdown: 'local complete markdown',
        completeForReplacement: true,
      });
    }
  );

  test('Unrestricted replacement bypasses the prior-read guard', async () => {
    const updateCalls: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (url.includes('/mcp')) {
          if (body.method === 'tools/list') {
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  { name: 'update_document', inputSchema: { type: 'object' } },
                ],
              },
            });
          }
          updateCalls.push(body);
          return jsonResponse({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: 'updated' }] },
          });
        }
        if (!('previous_response_id' in body)) {
          return jsonResponse({
            id: 'unrestricted-update',
            output: [
              {
                type: 'function_call',
                call_id: 'unrestricted-update-call',
                name: 'update_document',
                arguments: '{"docId":"doc-1","content":"replacement"}',
              },
            ],
          });
        }
        return jsonResponse({ id: 'unrestricted-finish', output: [] });
      }
    );
    const runner = new LocalAgentRunner({
      fetchImpl: fetchImpl as typeof globalThis.fetch,
      getRuntimeConfig: () => ({
        enabled: true,
        configured: true,
        apiKey: 'provider-secret',
        responsesUrl: 'https://gateway.example/v1/responses',
        defaultModel: 'gpt-5.6-luna',
        defaultReasoningEffort: 'high',
        models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      readCredential: () => 'mcp-secret',
      persistTurn: async () => true,
      defer: callback => callback(),
    });
    const terminal = new Promise<LocalAIEvent>(resolve => {
      runner.start(
        {
          requestId: 'request-unrestricted',
          turn: {
            id: 'unrestricted-turn',
            attemptEpoch: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          workspaceId: 'workspace-1',
          sessionId: 'session-unrestricted',
          mcpEndpoint: 'https://affine.example/api/workspaces/workspace-1/mcp',
          messages: [{ role: 'user', content: 'Replace the document.' }],
          updateDocumentSafety: 'unrestricted',
        },
        event => {
          if (['finish', 'error'].includes(event.type)) resolve(event);
        }
      );
    });

    expect((await terminal).type).toBe('finish');
    expect(updateCalls).toHaveLength(1);
  });

  test.each([
    {
      name: 'valid complete document',
      readResult: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              docId: 'doc-1',
              markdown: '',
              partial: false,
              lossless: true,
            }),
          },
        ],
      },
      expectedUpdateCalls: 1,
    },
    {
      name: 'missing completeness flags',
      readResult: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ docId: 'doc-1', markdown: 'old' }),
          },
        ],
      },
      expectedUpdateCalls: 0,
    },
    {
      name: 'missing partial flag',
      readResult: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              docId: 'doc-1',
              markdown: 'old',
              lossless: true,
            }),
          },
        ],
      },
      expectedUpdateCalls: 0,
    },
    {
      name: 'missing lossless flag',
      readResult: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              docId: 'doc-1',
              markdown: 'old',
              partial: false,
            }),
          },
        ],
      },
      expectedUpdateCalls: 0,
    },
    {
      name: 'missing text content',
      readResult: { content: [] },
      expectedUpdateCalls: 0,
    },
    {
      name: 'non-JSON text',
      readResult: { content: [{ type: 'text', text: 'not-json' }] },
      expectedUpdateCalls: 0,
    },
    {
      name: 'mismatched document ID',
      readResult: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ docId: 'doc-other', markdown: 'old' }),
          },
        ],
      },
      expectedUpdateCalls: 0,
    },
    {
      name: 'non-string Markdown',
      readResult: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ docId: 'doc-1', markdown: null }),
          },
        ],
      },
      expectedUpdateCalls: 0,
    },
    {
      name: 'partial document',
      readResult: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              docId: 'doc-1',
              markdown: 'old',
              partial: true,
            }),
          },
        ],
      },
      expectedUpdateCalls: 0,
    },
    {
      name: 'explicitly lossy document',
      readResult: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              docId: 'doc-1',
              markdown: 'old',
              lossless: false,
            }),
          },
        ],
      },
      expectedUpdateCalls: 0,
    },
  ])(
    'strict replacement validates the cloud read payload: $name',
    async ({ readResult, expectedUpdateCalls }) => {
      const updateCalls: Record<string, unknown>[] = [];
      const fetchImpl = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (url.includes('/mcp')) {
            if (body.method === 'tools/list') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  tools: [
                    { name: 'read_document', inputSchema: { type: 'object' } },
                    {
                      name: 'update_document',
                      inputSchema: { type: 'object' },
                    },
                  ],
                },
              });
            }
            const params = body.params as { name?: string } | undefined;
            if (params?.name === 'read_document') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                result: readResult,
              });
            }
            updateCalls.push(body);
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: 'updated' }] },
            });
          }
          if (!('previous_response_id' in body)) {
            return jsonResponse({
              id: 'strict-read',
              output: [
                {
                  type: 'function_call',
                  call_id: 'strict-read-call',
                  name: 'read_document',
                  arguments: '{"docId":"doc-1"}',
                },
              ],
            });
          }
          if (body.previous_response_id === 'strict-read') {
            return jsonResponse({
              id: 'strict-update',
              output: [
                {
                  type: 'function_call',
                  call_id: 'strict-update-call',
                  name: 'update_document',
                  arguments: '{"docId":"doc-1","content":"replacement"}',
                },
              ],
            });
          }
          return jsonResponse({ id: 'strict-finish', output: [] });
        }
      );
      const runner = new LocalAgentRunner({
        fetchImpl: fetchImpl as typeof globalThis.fetch,
        getRuntimeConfig: () => ({
          enabled: true,
          configured: true,
          apiKey: 'provider-secret',
          responsesUrl: 'https://gateway.example/v1/responses',
          defaultModel: 'gpt-5.6-luna',
          defaultReasoningEffort: 'high',
          models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        }),
        readCredential: () => 'mcp-secret',
        persistTurn: async () => true,
        defer: callback => callback(),
      });

      const terminal = new Promise<LocalAIEvent>(resolve => {
        runner.start(
          {
            requestId: `strict-read-${String(expectedUpdateCalls)}-${String(
              JSON.stringify(readResult).length
            )}`,
            turn: {
              id: `strict-turn-${JSON.stringify(readResult)}`,
              attemptEpoch: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            workspaceId: 'workspace-1',
            sessionId: 'session-strict-read',
            mcpEndpoint:
              'https://affine.example/api/workspaces/workspace-1/mcp',
            messages: [{ role: 'user', content: 'Replace the document.' }],
            params: {
              localWorkspace: {
                documents: [{ docId: 'doc-1', title: 'Document' }],
                currentDocument: {
                  docId: 'doc-1',
                  title: 'Document',
                  markdown: 'local safe markdown',
                  markdownReplacementCompatible: true,
                  markdownReplacementIncompatibilities: [],
                },
              },
            },
          },
          event => {
            if (['finish', 'error'].includes(event.type)) resolve(event);
          }
        );
      });

      expect((await terminal).type).toBe('finish');
      expect(updateCalls).toHaveLength(expectedUpdateCalls);
    }
  );

  test.each([
    {
      firstTool: 'update_document',
      firstArguments: '{"docId":"doc-1","content":"first"}',
      expectedUpdateCalls: 1,
      expectedSecondUpdateBlocked: true,
    },
    {
      firstTool: 'replace_text',
      firstArguments:
        '{"docId":"doc-1","matchId":"match-1","expectedText":"old","replacement":"new"}',
      expectedUpdateCalls: 0,
      expectedSecondUpdateBlocked: true,
    },
    {
      firstTool: 'update_document_meta',
      firstArguments: '{"docId":"doc-1","title":"Renamed"}',
      expectedUpdateCalls: 1,
      expectedSecondUpdateBlocked: false,
    },
    {
      firstTool: 'create_document',
      firstArguments: '{"title":"New document","content":"new"}',
      expectedUpdateCalls: 1,
      expectedSecondUpdateBlocked: false,
    },
  ])(
    'same-batch $firstTool invalidates only content replacement authorization',
    async ({
      firstTool,
      firstArguments,
      expectedUpdateCalls,
      expectedSecondUpdateBlocked,
    }) => {
      const updateCalls: Record<string, unknown>[] = [];
      const fetchImpl = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (url.includes('/mcp')) {
            if (body.method === 'tools/list') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  tools: [
                    { name: 'read_document', inputSchema: { type: 'object' } },
                    {
                      name: 'update_document',
                      inputSchema: { type: 'object' },
                    },
                    {
                      name: 'update_document_meta',
                      inputSchema: { type: 'object' },
                    },
                    {
                      name: 'create_document',
                      inputSchema: { type: 'object' },
                    },
                  ],
                },
              });
            }
            const params = body.params as { name?: string } | undefined;
            if (params?.name === 'read_document') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        docId: 'doc-1',
                        markdown: 'old',
                        partial: false,
                        lossless: true,
                      }),
                    },
                  ],
                },
              });
            }
            if (params?.name === 'update_document') updateCalls.push(body);
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: 'updated' }] },
            });
          }
          if (!('previous_response_id' in body)) {
            return jsonResponse({
              id: `batch-read-${firstTool}`,
              output: [
                {
                  type: 'function_call',
                  call_id: `batch-read-call-${firstTool}`,
                  name: 'read_document',
                  arguments: '{"docId":"doc-1"}',
                },
              ],
            });
          }
          if (body.previous_response_id === `batch-read-${firstTool}`) {
            return jsonResponse({
              id: `batch-writes-${firstTool}`,
              output: [
                {
                  type: 'function_call',
                  call_id: `batch-first-${firstTool}`,
                  name: firstTool,
                  arguments: firstArguments,
                },
                {
                  type: 'function_call',
                  call_id: `batch-second-update-${firstTool}`,
                  name: 'update_document',
                  arguments: '{"docId":"doc-1","content":"second"}',
                },
              ],
            });
          }
          return jsonResponse({
            id: `batch-finish-${firstTool}`,
            output: [],
          });
        }
      );
      const runner = new LocalAgentRunner({
        fetchImpl: fetchImpl as typeof globalThis.fetch,
        getRuntimeConfig: () => ({
          enabled: true,
          configured: true,
          apiKey: 'provider-secret',
          responsesUrl: 'https://gateway.example/v1/responses',
          defaultModel: 'gpt-5.6-luna',
          defaultReasoningEffort: 'high',
          models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        }),
        readCredential: () => 'mcp-secret',
        persistTurn: async () => true,
        defer: callback => callback(),
      });

      const events: LocalAIEvent[] = [];
      const terminal = new Promise<LocalAIEvent>(resolve => {
        runner.start(
          {
            requestId: `request-batch-invalidation-${firstTool}`,
            turn: {
              id: `turn-batch-invalidation-${firstTool}`,
              attemptEpoch: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            workspaceId: 'workspace-1',
            sessionId: 'session-batch-invalidation',
            mcpEndpoint:
              'https://affine.example/api/workspaces/workspace-1/mcp',
            messages: [{ role: 'user', content: 'Update the document.' }],
            params: {
              localWorkspace: {
                documents: [{ docId: 'doc-1', title: 'Document' }],
                currentDocument: {
                  docId: 'doc-1',
                  title: 'Document',
                  markdown: 'old',
                },
              },
            },
          },
          event => {
            events.push(event);
            if (
              event.type === 'tool-call' &&
              event.toolName === 'replace_text'
            ) {
              runner.submitClientToolResult(event.requestId, event.toolCallId, {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ changed: true }),
                  },
                ],
              });
            }
            if (['finish', 'error'].includes(event.type)) resolve(event);
          }
        );
      });

      expect((await terminal).type).toBe('finish');
      expect(updateCalls).toHaveLength(expectedUpdateCalls);
      const secondUpdateResult = events.find(
        event =>
          event.type === 'tool-result' &&
          event.toolCallId === `batch-second-update-${firstTool}`
      );
      expect(JSON.stringify(secondUpdateResult)).toContain(
        expectedSecondUpdateBlocked
          ? 'Document replacement was blocked'
          : 'updated'
      );
    }
  );

  test('invalidates a complete read before a write whose MCP response is lost and restores it only after rereading', async () => {
    let updateAttempts = 0;
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (url.includes('/mcp')) {
          if (body.method === 'tools/list') {
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  { name: 'read_document', inputSchema: { type: 'object' } },
                  { name: 'update_document', inputSchema: { type: 'object' } },
                ],
              },
            });
          }
          const params = body.params as { name?: string } | undefined;
          if (params?.name === 'read_document') {
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      docId: 'doc-1',
                      markdown: 'current',
                      partial: false,
                      lossless: true,
                    }),
                  },
                ],
              },
            });
          }
          updateAttempts++;
          if (updateAttempts === 1) {
            throw new Error('socket closed after the write was sent');
          }
          return jsonResponse({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: 'updated' }] },
          });
        }

        const previousResponseId = body.previous_response_id;
        if (!previousResponseId) {
          return jsonResponse({
            id: 'invalidate-read',
            output: [
              {
                type: 'function_call',
                call_id: 'invalidate-read-call',
                name: 'read_document',
                arguments: '{"docId":"doc-1"}',
              },
            ],
          });
        }
        const nextCalls: Record<string, unknown> = {
          'invalidate-read': {
            call_id: 'write-with-lost-response',
            name: 'update_document',
            arguments: '{"docId":"doc-1","content":"first"}',
          },
          'write-with-lost-response-step': {
            call_id: 'write-with-stale-read',
            name: 'update_document',
            arguments: '{"docId":"doc-1","content":"second"}',
          },
          'write-with-stale-read-step': {
            call_id: 'invalidate-reread-call',
            name: 'read_document',
            arguments: '{"docId":"doc-1"}',
          },
          'invalidate-reread': {
            call_id: 'write-after-reread',
            name: 'update_document',
            arguments: '{"docId":"doc-1","content":"third"}',
          },
        };
        const nextResponseIds: Record<string, string> = {
          'invalidate-read': 'write-with-lost-response-step',
          'write-with-lost-response-step': 'write-with-stale-read-step',
          'write-with-stale-read-step': 'invalidate-reread',
          'invalidate-reread': 'write-after-reread-step',
        };
        const nextCall = nextCalls[String(previousResponseId)];
        return jsonResponse({
          id:
            nextResponseIds[String(previousResponseId)] ?? 'invalidate-finish',
          output: nextCall ? [{ type: 'function_call', ...nextCall }] : [],
        });
      }
    );
    const runner = new LocalAgentRunner({
      fetchImpl: fetchImpl as typeof globalThis.fetch,
      getRuntimeConfig: () => ({
        enabled: true,
        configured: true,
        apiKey: 'provider-secret',
        responsesUrl: 'https://gateway.example/v1/responses',
        defaultModel: 'gpt-5.6-luna',
        defaultReasoningEffort: 'high',
        models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      readCredential: () => 'mcp-secret',
      persistTurn: async () => true,
      defer: callback => callback(),
    });

    const events: LocalAIEvent[] = [];
    const terminal = new Promise<LocalAIEvent>(resolve => {
      runner.start(
        {
          requestId: 'request-cross-step-invalidation',
          turn: {
            id: 'turn-cross-step-invalidation',
            attemptEpoch: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          workspaceId: 'workspace-1',
          sessionId: 'session-cross-step-invalidation',
          mcpEndpoint: 'https://affine.example/api/workspaces/workspace-1/mcp',
          messages: [{ role: 'user', content: 'Update the document.' }],
        },
        event => {
          events.push(event);
          if (['finish', 'error'].includes(event.type)) resolve(event);
        }
      );
    });

    expect((await terminal).type).toBe('finish');
    expect(updateAttempts).toBe(2);
    const resultFor = (toolCallId: string) =>
      events.find(
        event => event.type === 'tool-result' && event.toolCallId === toolCallId
      );
    expect(JSON.stringify(resultFor('write-with-lost-response'))).toContain(
      'socket closed after the write was sent'
    );
    expect(JSON.stringify(resultFor('write-with-stale-read'))).toContain(
      'Document replacement was blocked'
    );
    expect(JSON.stringify(resultFor('write-after-reread'))).toContain(
      'updated'
    );
  });

  test.each([
    { name: 'missing', attemptEpoch: undefined },
    { name: 'fractional', attemptEpoch: 1.5 },
    { name: 'negative', attemptEpoch: -1 },
    { name: 'unsafe', attemptEpoch: Number.MAX_SAFE_INTEGER + 1 },
  ])(
    'fails closed before a workspace write when attempt epoch is $name',
    async ({ name, attemptEpoch }) => {
      const persistTurn = vi.fn(async () => true);
      const workspaceWrites: Record<string, unknown>[] = [];
      const fetchImpl = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (url.includes('/mcp')) {
            if (body.method === 'tools/list') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  tools: [
                    {
                      name: 'update_document_meta',
                      inputSchema: { type: 'object' },
                    },
                  ],
                },
              });
            }
            workspaceWrites.push(body);
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: 'updated' }] },
            });
          }
          return jsonResponse({
            id: `invalid-epoch-${name}`,
            output: [
              {
                type: 'function_call',
                call_id: `invalid-epoch-call-${name}`,
                name: 'update_document_meta',
                arguments: '{"docId":"doc-1","title":"new"}',
              },
            ],
          });
        }
      );
      const runner = new LocalAgentRunner({
        fetchImpl: fetchImpl as typeof globalThis.fetch,
        getRuntimeConfig: () => ({
          enabled: true,
          configured: true,
          apiKey: 'provider-secret',
          responsesUrl: 'https://gateway.example/v1/responses',
          defaultModel: 'gpt-5.6-luna',
          defaultReasoningEffort: 'high',
          models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        }),
        readCredential: () => 'mcp-secret',
        persistTurn,
        defer: callback => callback(),
      });

      const terminal = new Promise<LocalAIEvent>(resolve => {
        runner.start(
          {
            requestId: `request-invalid-epoch-${name}`,
            turn: {
              id: `turn-invalid-epoch-${name}`,
              attemptEpoch,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            workspaceId: 'workspace-1',
            sessionId: 'session-invalid-epoch',
            mcpEndpoint:
              'https://affine.example/api/workspaces/workspace-1/mcp',
            messages: [{ role: 'user', content: 'Rename the document.' }],
          },
          event => {
            if (['finish', 'error'].includes(event.type)) resolve(event);
          }
        );
      });

      expect(await terminal).toMatchObject({
        type: 'error',
        code: 'persistence-required',
      });
      expect(persistTurn).not.toHaveBeenCalled();
      expect(workspaceWrites).toHaveLength(0);
    }
  );

  test('allows multiple workspace write checkpoints in the same valid attempt', async () => {
    const persistTurn = vi.fn(async () => true);
    const workspaceWrites: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (url.includes('/mcp')) {
          if (body.method === 'tools/list') {
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  {
                    name: 'update_document_meta',
                    inputSchema: { type: 'object' },
                  },
                ],
              },
            });
          }
          workspaceWrites.push(body);
          return jsonResponse({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: 'updated' }] },
          });
        }
        if (!('previous_response_id' in body)) {
          return jsonResponse({
            id: 'same-attempt-writes',
            output: [
              {
                type: 'function_call',
                call_id: 'same-attempt-write-1',
                name: 'update_document_meta',
                arguments: '{"docId":"doc-1","title":"first"}',
              },
              {
                type: 'function_call',
                call_id: 'same-attempt-write-2',
                name: 'update_document_meta',
                arguments: '{"docId":"doc-2","title":"second"}',
              },
            ],
          });
        }
        return jsonResponse({ id: 'same-attempt-finish', output: [] });
      }
    );
    const runner = new LocalAgentRunner({
      fetchImpl: fetchImpl as typeof globalThis.fetch,
      getRuntimeConfig: () => ({
        enabled: true,
        configured: true,
        apiKey: 'provider-secret',
        responsesUrl: 'https://gateway.example/v1/responses',
        defaultModel: 'gpt-5.6-luna',
        defaultReasoningEffort: 'high',
        models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      readCredential: () => 'mcp-secret',
      persistTurn,
      defer: callback => callback(),
    });
    const terminal = new Promise<LocalAIEvent>(resolve => {
      runner.start(
        {
          requestId: 'request-same-attempt-writes',
          turn: {
            id: 'turn-same-attempt-writes',
            attemptEpoch: 9,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          workspaceId: 'workspace-1',
          sessionId: 'session-same-attempt-writes',
          mcpEndpoint: 'https://affine.example/api/workspaces/workspace-1/mcp',
          messages: [{ role: 'user', content: 'Rename both documents.' }],
        },
        event => {
          if (['finish', 'error'].includes(event.type)) resolve(event);
        }
      );
    });

    expect((await terminal).type).toBe('finish');
    expect(persistTurn).toHaveBeenCalledTimes(2);
    expect(
      persistTurn.mock.calls.map(([, , turn]) => turn.attemptEpoch)
    ).toEqual([9, 9]);
    expect(workspaceWrites).toHaveLength(2);
  });

  test.each([
    { persistenceFails: false, expectedTerminal: 'finish' },
    { persistenceFails: true, expectedTerminal: 'error' },
  ])(
    'persists a stable write intent before MCP execution (failure=$persistenceFails)',
    async ({ persistenceFails, expectedTerminal }) => {
      const order: string[] = [];
      const persistTurn = vi.fn(async () => {
        order.push('persist');
        if (persistenceFails) throw new Error('disk unavailable');
        return true;
      });
      const fetchImpl = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (url.includes('/mcp')) {
            if (body.method === 'tools/list') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  tools: [
                    {
                      name: 'read_document',
                      inputSchema: {
                        type: 'object',
                        properties: { docId: { type: 'string' } },
                        required: ['docId'],
                      },
                    },
                    {
                      name: 'update_document',
                      inputSchema: { type: 'object' },
                    },
                  ],
                },
              });
            }
            const params = body.params as
              | { name?: string; arguments?: Record<string, unknown> }
              | undefined;
            if (params?.name === 'read_document') {
              return jsonResponse({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        docId: 'doc-1',
                        title: 'Document',
                        markdown: 'old',
                        partial: false,
                        lossless: true,
                      }),
                    },
                  ],
                },
              });
            }
            order.push('callTool');
            return jsonResponse({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: 'updated' }] },
            });
          }
          if (!('previous_response_id' in body)) {
            return jsonResponse({
              id: 'response-read-1',
              output: [
                {
                  type: 'function_call',
                  call_id: 'read-call-1',
                  name: 'read_document',
                  arguments: '{"docId":"doc-1"}',
                },
              ],
            });
          }
          if (body.previous_response_id === 'response-read-1') {
            return jsonResponse({
              id: 'response-write-1',
              output: [
                {
                  type: 'function_call',
                  call_id: 'write-call-1',
                  name: 'update_document',
                  arguments: '{"docId":"doc-1","content":"new"}',
                },
              ],
            });
          }
          return jsonResponse({ id: 'response-write-2', output: [] });
        }
      );
      const runner = new LocalAgentRunner({
        fetchImpl: fetchImpl as typeof globalThis.fetch,
        getRuntimeConfig: () => ({
          enabled: true,
          configured: true,
          apiKey: 'provider-secret',
          responsesUrl: 'https://gateway.example/v1/responses',
          defaultModel: 'gpt-5.6-luna',
          defaultReasoningEffort: 'high',
          models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        }),
        readCredential: () => 'mcp-secret',
        persistTurn,
        defer: callback => callback(),
      });

      const terminal = new Promise<LocalAIEvent>(resolve => {
        runner.start(
          {
            requestId: `request-write-${String(persistenceFails)}`,
            turn: {
              id: 'stable-turn-1',
              userMessageId: 'cloud-message-1',
              attemptEpoch: 7,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            workspaceId: 'workspace-1',
            sessionId: 'session-1',
            mcpEndpoint:
              'https://affine.example/api/workspaces/workspace-1/mcp',
            messages: [{ role: 'user', content: 'Replace the document.' }],
            model: 'gpt-5.6-terra',
            reasoningEffort: 'xhigh',
            updateDocumentSafety: 'strict',
            workspaceToolPolicy: {
              searchWorkspace: false,
              readingDocs: true,
            },
          },
          event => {
            if (['finish', 'error'].includes(event.type)) resolve(event);
          }
        );
      });

      expect((await terminal).type).toBe(expectedTerminal);
      expect(persistTurn).toHaveBeenCalledWith(
        'workspace-1',
        'session-1',
        expect.objectContaining({
          id: 'stable-turn-1',
          userMessageId: 'cloud-message-1',
          attemptEpoch: 7,
          workspaceWriteAttempted: true,
          model: 'gpt-5.6-terra',
          reasoningEffort: 'xhigh',
          updateDocumentSafety: 'strict',
          workspaceToolPolicy: {
            searchWorkspace: false,
            readingDocs: true,
          },
        })
      );
      expect(order).toEqual(
        persistenceFails ? ['persist'] : ['persist', 'callTool']
      );
    }
  );

  test('runs local find and replace tools through the renderer bridge', async () => {
    const requestBodies: Record<string, unknown>[] = [];
    const persistTurn = vi.fn(async () => true);
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requestBodies.push(body);
        if (!('previous_response_id' in body)) {
          return jsonResponse({
            id: 'response-find',
            output: [
              {
                type: 'function_call',
                call_id: 'call-find',
                name: 'find_text',
                arguments: '{"docId":"doc-1","text":"old"}',
              },
            ],
          });
        }
        if (body.previous_response_id === 'response-find') {
          return jsonResponse({
            id: 'response-replace',
            output: [
              {
                type: 'function_call',
                call_id: 'call-replace',
                name: 'replace_text',
                arguments:
                  '{"docId":"doc-1","matchId":"match-1","expectedText":"old","replacement":"new"}',
              },
            ],
          });
        }
        return jsonResponse({
          id: 'response-finish',
          output: [
            {
              type: 'message',
              content: [{ type: 'output_text', text: 'Replaced.' }],
            },
          ],
        });
      }
    );
    const runner = new LocalAgentRunner({
      fetchImpl: fetchImpl as typeof globalThis.fetch,
      getRuntimeConfig: () => ({
        enabled: true,
        configured: true,
        apiKey: 'provider-secret',
        responsesUrl: 'https://gateway.example/v1/responses',
        defaultModel: 'gpt-5.6-luna',
        defaultReasoningEffort: 'high',
        models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      readCredential: () => {
        throw new Error('MCP should not be initialized for this test.');
      },
      persistTurn,
      defer: callback => callback(),
    });

    const events: LocalAIEvent[] = [];
    const terminal = new Promise<LocalAIEvent>(resolve => {
      runner.start(
        {
          requestId: 'request-local-replace',
          turn: {
            id: 'turn-local-replace',
            attemptEpoch: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          workspaceId: 'workspace-1',
          sessionId: 'session-1',
          mcpEndpoint: 'https://affine.example/mcp',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'input_text', text: 'Replace old with new.' },
                {
                  type: 'input_image',
                  image_url: 'data:image/png;base64,aGVsbG8=',
                },
              ],
            },
          ],
          useWorkspaceTools: false,
          params: {
            localWorkspace: {
              documents: [{ docId: 'doc-1', title: 'Current' }],
              currentDocument: {
                docId: 'doc-1',
                title: 'Current',
                markdown: 'old',
              },
            },
          },
        },
        event => {
          events.push(event);
          if (event.type === 'tool-call' && event.toolName === 'find_text') {
            expect(
              runner.submitClientToolResult(event.requestId, event.toolCallId, {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      matches: [{ matchId: 'match-1' }],
                    }),
                  },
                ],
              })
            ).toBe(true);
          }
          if (event.type === 'tool-call' && event.toolName === 'replace_text') {
            expect(
              runner.submitClientToolResult(event.requestId, event.toolCallId, {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ changed: true }),
                  },
                ],
              })
            ).toBe(true);
          }
          if (['finish', 'error'].includes(event.type)) resolve(event);
        }
      );
    });

    expect((await terminal).type).toBe('finish');
    expect(events.map(event => event.type)).toEqual([
      'start',
      'tool-call',
      'tool-result',
      'tool-call',
      'tool-result',
      'text-delta',
      'finish',
    ]);
    expect(
      (requestBodies[0].tools as Array<Record<string, unknown>>).map(
        tool => tool.name
      )
    ).toEqual([
      'search_tag_journal',
      'read_local_document',
      'find_text',
      'replace_text',
    ]);
    expect(requestBodies[1].input).toEqual([
      expect.objectContaining({
        type: 'function_call_output',
        call_id: 'call-find',
      }),
    ]);
    expect(requestBodies[2].input).toEqual([
      expect.objectContaining({
        type: 'function_call_output',
        call_id: 'call-replace',
      }),
    ]);
    expect(persistTurn).toHaveBeenCalledWith(
      'workspace-1',
      'session-1',
      expect.objectContaining({
        id: 'turn-local-replace',
        userContent: 'Replace old with new.',
        workspaceWriteAttempted: true,
      })
    );
  });

  test('rejects non-data image URLs before calling the provider', async () => {
    const fetchImpl = vi.fn();
    const runner = new LocalAgentRunner({
      fetchImpl: fetchImpl as typeof globalThis.fetch,
      getRuntimeConfig: () => ({
        enabled: true,
        configured: true,
        apiKey: 'provider-secret',
        responsesUrl: 'https://gateway.example/v1/responses',
        defaultModel: 'gpt-5.6-luna',
        defaultReasoningEffort: 'high',
        models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol'],
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      defer: callback => callback(),
    });

    const terminal = new Promise<LocalAIEvent>(resolve => {
      runner.start(
        {
          requestId: 'request-invalid-image',
          workspaceId: 'workspace-1',
          sessionId: 'session-1',
          mcpEndpoint: 'https://affine.example/mcp',
          useWorkspaceTools: false,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'input_text', text: 'Describe this.' },
                {
                  type: 'input_image',
                  image_url: 'https://example.test/private-image.png',
                },
              ],
            },
          ],
        },
        event => {
          if (['finish', 'error'].includes(event.type)) resolve(event);
        }
      );
    });

    await expect(terminal).resolves.toMatchObject({
      type: 'error',
      code: 'invalid-request',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
