const ALLOWED_TOOLS = new Set([
  'read_document',
  'semantic_search',
  'keyword_search',
  'blob_read',
  'create_document',
  'update_document',
  'update_document_meta',
]);
type FetchLike = typeof globalThis.fetch;

type JsonRpcResponse<T> = {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: T;
  error?: { code: number; message: string };
};

export type McpToolDefinition = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  strict?: boolean;
};

export type McpToolResult = {
  content?: Array<Record<string, unknown>>;
  isError?: boolean;
  [key: string]: unknown;
};

export class McpHttpError extends Error {
  constructor(readonly status: number) {
    super(`MCP request failed with HTTP ${status}.`);
    this.name = 'McpHttpError';
  }
}

export class McpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(`MCP error ${code}: ${message}`);
    this.name = 'McpRpcError';
  }
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function normalizeMcpEndpoint(endpoint: string, workspaceId: string) {
  const url = new URL(endpoint);
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname))
  ) {
    throw new Error('MCP endpoint must use HTTPS (HTTP is loopback-only).');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('MCP endpoint contains unsupported URL components.');
  }

  const suffix = `/api/workspaces/${encodeURIComponent(workspaceId)}/mcp`;
  if (url.pathname.replace(/\/+$/u, '') !== suffix) {
    throw new Error('MCP endpoint does not match the workspace.');
  }
  return url.toString();
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export class WorkspaceMcpClient {
  private nextId = 1;
  private readonly endpoint: string;

  constructor(
    endpoint: string,
    workspaceId: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = globalThis.fetch,
    private readonly contextId?: string
  ) {
    this.endpoint = normalizeMcpEndpoint(endpoint, workspaceId);
  }

  async listTools(signal: AbortSignal): Promise<McpToolDefinition[]> {
    const result = await this.request<{ tools?: unknown }>(
      'tools/list',
      {},
      signal
    );
    if (!Array.isArray(result.tools)) {
      throw new Error('MCP server returned an invalid tool list.');
    }

    return result.tools.flatMap(rawTool => {
      const tool = asObject(rawTool);
      const inputSchema = asObject(tool?.inputSchema);
      if (
        !tool ||
        typeof tool.name !== 'string' ||
        !ALLOWED_TOOLS.has(tool.name) ||
        !inputSchema
      ) {
        return [];
      }
      let modelInputSchema = inputSchema;
      let strict = true;
      if (tool.name === 'blob_read') {
        const properties = asObject(inputSchema.properties);
        const modelProperties = { ...properties };
        delete modelProperties.contextId;
        modelInputSchema = {
          ...inputSchema,
          properties: modelProperties,
          required: [],
          additionalProperties: false,
        };
        // `chunk` is optional. The Responses API strict-schema subset requires
        // every property to be required, so this one tool must be non-strict.
        strict = false;
      }
      return [
        {
          name: tool.name,
          title: typeof tool.title === 'string' ? tool.title : undefined,
          description:
            typeof tool.description === 'string' ? tool.description : undefined,
          inputSchema: modelInputSchema,
          strict,
        },
      ];
    });
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<McpToolResult> {
    if (!ALLOWED_TOOLS.has(name)) {
      throw new Error(`Unsupported workspace tool: ${name}`);
    }
    const toolArgs =
      name === 'blob_read'
        ? {
            ...args,
            ...(this.contextId ? { contextId: this.contextId } : {}),
          }
        : args;
    if (name === 'blob_read' && !this.contextId) {
      throw new Error('No active AFFiNE attachment context is available.');
    }
    return await this.request<McpToolResult>(
      'tools/call',
      { name, arguments: toolArgs },
      signal
    );
  }

  private async request<T>(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<T> {
    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: this.nextId++,
        method,
        params,
      }),
      redirect: 'error',
      signal,
    });

    if (!response.ok) {
      throw new McpHttpError(response.status);
    }

    let payload: JsonRpcResponse<T>;
    try {
      payload = (await response.json()) as JsonRpcResponse<T>;
    } catch {
      throw new Error('MCP server returned an invalid response.');
    }
    if (payload.error) {
      throw new McpRpcError(payload.error.code, payload.error.message);
    }
    if (payload.result === undefined) {
      throw new Error('MCP server returned an empty response.');
    }
    return payload.result;
  }
}

export const mcpClientTestUtils = { normalizeMcpEndpoint };
