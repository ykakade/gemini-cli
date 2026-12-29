/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpComplianceTransport } from './mcp-compliance-transport.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  LATEST_PROTOCOL_VERSION,
  type JSONRPCMessage,
  type JSONRPCRequest,
} from '@modelcontextprotocol/sdk/types.js';
import { EventEmitter } from 'node:events';

describe('McpComplianceTransport', () => {
  const createMockTransport = () => {
    const transport = new EventEmitter() as unknown as Transport &
      EventEmitter & {
        start: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        send: ReturnType<typeof vi.fn>;
      };
    transport.start = vi.fn().mockResolvedValue(undefined);
    transport.close = vi.fn().mockResolvedValue(undefined);
    transport.send = vi.fn().mockResolvedValue(undefined);
    return transport;
  };

  it('should forward non-response messages without modification', async () => {
    const mockTransport = createMockTransport();
    const complianceTransport = new McpComplianceTransport(mockTransport);
    const onMessage = vi.fn();
    complianceTransport.onmessage = onMessage;

    const request: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    };

    mockTransport.onmessage!(request);
    expect(onMessage).toHaveBeenCalledWith(request, undefined);
  });

  it('should fix non-compliant tool results (JSON in content)', async () => {
    const mockTransport = createMockTransport();
    const complianceTransport = new McpComplianceTransport(mockTransport);
    const onMessage = vi.fn();
    complianceTransport.onmessage = onMessage;

    const rawResponse: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ foo: 'bar' }),
          },
        ],
      },
    };

    mockTransport.onmessage!(rawResponse);

    const fixedResponse = onMessage.mock.calls[0][0];
    expect(fixedResponse.result.structuredContent).toEqual({ foo: 'bar' });
    // Original content should still be there
    expect(fixedResponse.result.content[0].text).toBe(
      JSON.stringify({ foo: 'bar' }),
    );
  });

  it('should NOT modify already compliant responses', async () => {
    const mockTransport = createMockTransport();
    const complianceTransport = new McpComplianceTransport(mockTransport);
    const onMessage = vi.fn();
    complianceTransport.onmessage = onMessage;

    const compliantResponse: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'some display text' }],
        structuredContent: { foo: 'bar' },
      },
    };

    mockTransport.onmessage!(compliantResponse);
    expect(onMessage).toHaveBeenCalledWith(compliantResponse, undefined);
    expect(onMessage.mock.calls[0][0].result.structuredContent).toEqual({
      foo: 'bar',
    });
  });

  it('should NOT modify content that is not JSON', async () => {
    const mockTransport = createMockTransport();
    const complianceTransport = new McpComplianceTransport(mockTransport);
    const onMessage = vi.fn();
    complianceTransport.onmessage = onMessage;

    const textResponse: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: 'just some plain text, not JSON' }],
      },
    };

    mockTransport.onmessage!(textResponse);
    const result = onMessage.mock.calls[0][0].result;
    expect(result.structuredContent).toBeUndefined();
    expect(result.content[0].text).toBe('just some plain text, not JSON');
  });

  it('should handle empty content gracefully', async () => {
    const mockTransport = createMockTransport();
    const complianceTransport = new McpComplianceTransport(mockTransport);
    const onMessage = vi.fn();
    complianceTransport.onmessage = onMessage;

    const emptyResponse: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [],
      },
    };

    mockTransport.onmessage!(emptyResponse);
    expect(onMessage.mock.calls[0][0].result.structuredContent).toBeUndefined();
  });

  it('should only parse text content blocks', async () => {
    const mockTransport = createMockTransport();
    const complianceTransport = new McpComplianceTransport(mockTransport);
    const onMessage = vi.fn();
    complianceTransport.onmessage = onMessage;

    const mediaResponse: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'image',
            data: 'base64data',
            mimeType: 'image/png',
          },
        ],
      },
    };

    mockTransport.onmessage!(mediaResponse);
    expect(onMessage.mock.calls[0][0].result.structuredContent).toBeUndefined();
  });

  it('should handle responses with multiple content blocks (only fixes the first one if it is text)', async () => {
    const mockTransport = createMockTransport();
    const complianceTransport = new McpComplianceTransport(mockTransport);
    const onMessage = vi.fn();
    complianceTransport.onmessage = onMessage;

    const multiResponse: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          { type: 'text', text: JSON.stringify({ first: true }) },
          { type: 'text', text: 'second item' },
        ],
      },
    };

    mockTransport.onmessage!(multiResponse);
    expect(onMessage.mock.calls[0][0].result.structuredContent).toEqual({
      first: true,
    });
  });

  it('should handle error responses gracefully', async () => {
    const mockTransport = createMockTransport();
    const complianceTransport = new McpComplianceTransport(mockTransport);
    const onMessage = vi.fn();
    complianceTransport.onmessage = onMessage;

    const errorResponse: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32000,
        message: 'Internal error',
      },
    };

    mockTransport.onmessage!(errorResponse);
    expect(onMessage).toHaveBeenCalledWith(errorResponse, undefined);
  });

  describe('forwarding to the wrapped transport', () => {
    const request: JSONRPCMessage = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    };

    it('should forward the negotiated protocol version', () => {
      const mockTransport = createMockTransport();
      const setProtocolVersion = vi.fn();
      mockTransport.setProtocolVersion = setProtocolVersion;
      const complianceTransport = new McpComplianceTransport(mockTransport);

      complianceTransport.setProtocolVersion(LATEST_PROTOCOL_VERSION);

      expect(setProtocolVersion).toHaveBeenCalledExactlyOnceWith(
        LATEST_PROTOCOL_VERSION,
      );
    });

    it('should accept a protocol version when the wrapped transport does not support one', () => {
      const complianceTransport = new McpComplianceTransport(
        createMockTransport(),
      );

      expect(() =>
        complianceTransport.setProtocolVersion(LATEST_PROTOCOL_VERSION),
      ).not.toThrow();
    });

    it('should expose the current session ID of the wrapped transport', () => {
      const mockTransport = createMockTransport();
      const complianceTransport = new McpComplianceTransport(mockTransport);
      expect(complianceTransport.sessionId).toBeUndefined();

      mockTransport.sessionId = 'session-1';
      expect(complianceTransport.sessionId).toBe('session-1');

      mockTransport.sessionId = undefined;
      expect(complianceTransport.sessionId).toBeUndefined();
    });

    it('should forward send options', async () => {
      const mockTransport = createMockTransport();
      const complianceTransport = new McpComplianceTransport(mockTransport);
      const options = {
        relatedRequestId: 7,
        resumptionToken: 'event-1',
        onresumptiontoken: vi.fn(),
      };

      await complianceTransport.send(request, options);

      expect(mockTransport.send).toHaveBeenCalledExactlyOnceWith(
        request,
        options,
      );
    });

    it('should propagate send failures', async () => {
      const mockTransport = createMockTransport();
      mockTransport.send.mockRejectedValue(new Error('connection reset'));
      const complianceTransport = new McpComplianceTransport(mockTransport);

      await expect(complianceTransport.send(request)).rejects.toThrow(
        'connection reset',
      );
    });

    it('should forward extra message info', () => {
      const mockTransport = createMockTransport();
      const complianceTransport = new McpComplianceTransport(mockTransport);
      const onMessage = vi.fn();
      complianceTransport.onmessage = onMessage;
      const extra = { requestInfo: { headers: { 'x-test': '1' } } };

      mockTransport.onmessage!(request, extra);

      expect(onMessage).toHaveBeenCalledExactlyOnceWith(request, extra);
    });
  });

  describe('with an SDK client over Streamable HTTP', () => {
    interface ReceivedRequest {
      httpMethod: string | undefined;
      rpcMethod: string | undefined;
      headers: http.IncomingHttpHeaders;
    }

    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
      for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
      }
    });

    /**
     * Starts an MCP server that, like a stateless multi-version server, rejects
     * any request after `initialize` that does not name the protocol version.
     */
    async function connectClient(options: { sessionId?: string } = {}) {
      const received: ReceivedRequest[] = [];
      const server = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
        }
        const rpc: Partial<JSONRPCRequest> = body ? JSON.parse(body) : {};
        received.push({
          httpMethod: req.method,
          rpcMethod: rpc.method,
          headers: req.headers,
        });

        if (req.method !== 'POST') {
          // No standalone SSE stream, which the spec allows.
          res.writeHead(405).end();
          return;
        }

        const reply = (payload: object) => {
          res.writeHead(200, {
            'content-type': 'application/json',
            ...(options.sessionId && { 'mcp-session-id': options.sessionId }),
          });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...payload }));
        };

        if (rpc.method === 'initialize') {
          reply({
            result: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: 'test-server', version: '1.0.0' },
            },
          });
        } else if (
          req.headers['mcp-protocol-version'] !== LATEST_PROTOCOL_VERSION
        ) {
          res.writeHead(400).end('Unsupported protocol version');
        } else if (rpc.id === undefined) {
          res.writeHead(202).end();
        } else if (rpc.method === 'tools/call') {
          // An SSE response with an event ID makes the call resumable.
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const response = {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: '{"ok":true}' }] },
          };
          res.end(`id: event-1\ndata: ${JSON.stringify(response)}\n\n`);
        } else {
          reply({
            result: {
              tools: [{ name: 'ping', inputSchema: { type: 'object' } }],
            },
          });
        }
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      cleanups.push(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      );

      const { port } = server.address() as AddressInfo;
      const transport = new McpComplianceTransport(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${port}/mcp`),
        ),
      );
      const client = new Client({ name: 'test-client', version: '1.0.0' });
      cleanups.push(() => client.close());
      await client.connect(transport);
      return { client, transport, received };
    }

    it('should send MCP-Protocol-Version on every request after initialize', async () => {
      const { client, transport, received } = await connectClient();

      const { tools } = await client.listTools();

      expect(tools.map((tool) => tool.name)).toEqual(['ping']);
      expect(transport.sessionId).toBeUndefined();
      const [initialize, ...later] = received;
      expect(initialize.rpcMethod).toBe('initialize');
      expect(initialize.headers['mcp-protocol-version']).toBeUndefined();
      expect(later.map((r) => r.rpcMethod)).toEqual(
        expect.arrayContaining(['notifications/initialized', 'tools/list']),
      );
      for (const { headers } of later) {
        expect(headers['mcp-protocol-version']).toBe(LATEST_PROTOCOL_VERSION);
      }
    });

    it('should expose the session ID assigned by the server', async () => {
      const { client, transport, received } = await connectClient({
        sessionId: 'session-1',
      });

      await client.listTools();

      expect(transport.sessionId).toBe('session-1');
      expect(received.at(-1)?.headers['mcp-session-id']).toBe('session-1');
    });

    it('should report resumption tokens and still fix structured content', async () => {
      const { client } = await connectClient();
      const onresumptiontoken = vi.fn();

      const result = await client.callTool(
        { name: 'ping', arguments: {} },
        undefined,
        { onresumptiontoken },
      );

      expect(onresumptiontoken).toHaveBeenCalledExactlyOnceWith('event-1');
      expect(result.structuredContent).toEqual({ ok: true });
    });
  });
});
