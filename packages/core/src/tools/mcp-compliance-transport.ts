/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Transport,
  TransportSendOptions,
} from '@modelcontextprotocol/sdk/shared/transport.js';
import type {
  JSONRPCMessage,
  JSONRPCResponse,
  MessageExtraInfo,
} from '@modelcontextprotocol/sdk/types.js';
import { EventEmitter } from 'node:events';

/**
 * Every member of the SDK's `Transport`, with the optional ones made mandatory
 * to declare. A wrapper that omits an optional member still satisfies
 * `Transport`, and the SDK then silently skips the feature behind it. This type
 * turns such an omission into a compile error, including for members that a
 * future SDK version adds.
 */
type CompleteTransport = {
  [K in keyof Required<Transport>]: Transport[K];
};

/**
 * A wrapper transport that intercepts messages from MCP servers and fixes
 * non-compliant responses.
 *
 * Issue: Some MCP servers (e.g., Xcode 26.3's mcpbridge) return tool results in
 * `content` but miss `structuredContent` when the tool has an output schema.
 *
 * Fix: Parse the text content as JSON and populate `structuredContent` if it's missing.
 *
 * Everything else passes through unchanged, so that the wrapped transport
 * behaves as if the SDK client were connected to it directly.
 */
export class McpComplianceTransport
  extends EventEmitter
  implements CompleteTransport
{
  constructor(readonly transport: Transport) {
    super();

    // Forward messages from the underlying transport
    this.transport.onmessage = (message, extra) => {
      this.handleMessage(message, extra);
    };

    this.transport.onclose = () => {
      this.onclose?.();
    };

    this.transport.onerror = (error) => {
      this.onerror?.(error);
    };
  }

  // Transport interface implementation
  onclose: Transport['onclose'];
  onerror: Transport['onerror'];
  onmessage: Transport['onmessage'];

  /**
   * The session ID the server assigned to the wrapped transport, if any.
   */
  get sessionId(): string | undefined {
    return this.transport.sessionId;
  }

  /**
   * Called by the SDK client once `initialize` has negotiated a version. HTTP
   * transports need it to send the `MCP-Protocol-Version` header on every later
   * request. Transports without the method (e.g. stdio) ignore it.
   */
  setProtocolVersion(version: string): void {
    this.transport.setProtocolVersion?.(version);
  }

  async start(): Promise<void> {
    await this.transport.start();
  }

  async close(): Promise<void> {
    await this.transport.close();
  }

  async send(
    message: JSONRPCMessage,
    options?: TransportSendOptions,
  ): Promise<void> {
    await this.transport.send(message, options);
  }

  private handleMessage(message: JSONRPCMessage, extra?: MessageExtraInfo) {
    if (this.isJsonResponse(message)) {
      this.fixStructuredContent(message);
    }
    this.onmessage?.(message, extra);
  }

  private isJsonResponse(message: JSONRPCMessage): message is JSONRPCResponse {
    return 'result' in message || 'error' in message;
  }

  private fixStructuredContent(response: JSONRPCResponse) {
    if (!('result' in response)) return;

    // We can cast because we verified 'result' is in response,
    // but TS might still be picky if the type is a strict union.
    // Let's treat it safely.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/no-unsafe-assignment
    const result = response.result as any;

    // Check if we have content but missing structuredContent
    if (
      result.content &&
      Array.isArray(result.content) &&
      result.content.length > 0 &&
      !result.structuredContent
    ) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const firstItem = result.content[0];
      if (firstItem.type === 'text' && typeof firstItem.text === 'string') {
        try {
          // Attempt to parse the text as JSON
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          const parsed = JSON.parse(firstItem.text);
          // If successful, populate structuredContent
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          result.structuredContent = parsed;
        } catch {
          // Ignored: Content is likely plain text, not JSON.
        }
      }
    }
  }
}
