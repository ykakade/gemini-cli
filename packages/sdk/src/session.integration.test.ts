/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Config, CoreEvent, coreEvents } from '@google/gemini-cli-core';
import { GeminiCliAgent } from './agent.js';

const goldenFile = fileURLToPath(
  new URL('../test-data/agent-static-instructions.json', import.meta.url),
);

const listenerCounts = () =>
  Object.fromEntries(
    Object.values(CoreEvent).map((event) => [
      event,
      coreEvents.listenerCount(event),
    ]),
  );

describe('GeminiCliSession process-wide listeners', () => {
  let homeDir: string;
  let baseline: ReturnType<typeof listenerCounts>;
  let agent: GeminiCliAgent;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-sdk-session-'));
    vi.stubEnv('GEMINI_CLI_HOME', homeDir);
    vi.stubEnv('GEMINI_API_KEY', 'test-api-key');
    baseline = listenerCounts();
    agent = new GeminiCliAgent({
      instructions: 'You are a pirate. Respond in pirate speak.',
      model: 'gemini-2.0-flash',
      fakeResponses: goldenFile,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('adds no listeners for sessions that are never used', () => {
    for (let i = 0; i < 12; i++) {
      agent.session();
    }
    expect(listenerCounts()).toEqual(baseline);
  });

  it('restores the listener counts after each use and dispose cycle', async () => {
    for (let i = 0; i < 3; i++) {
      const session = agent.session();
      for await (const _event of session.sendStream('Say hello.')) {
        // consume stream
      }
      expect(listenerCounts()).not.toEqual(baseline);

      await session.dispose();
      expect(listenerCounts()).toEqual(baseline);
    }
  }, 30000);

  it('restores the listener counts after a failed initialization', async () => {
    const session = agent.session();
    vi.spyOn(Config.prototype, 'initialize').mockRejectedValueOnce(
      new Error('init failed'),
    );
    await expect(session.initialize()).rejects.toThrow('init failed');
    expect(listenerCounts()).toEqual(baseline);

    await session.initialize();
    await session.dispose();
    expect(listenerCounts()).toEqual(baseline);
  }, 30000);

  it('ends a stream that is disposed between events', async () => {
    const session = agent.session();
    const stream = session.sendStream('Say hello.');
    expect((await stream.next()).done).toBe(false);

    await session.dispose();
    for await (const _event of stream) {
      // consume whatever is left of the aborted stream
    }
    expect(listenerCounts()).toEqual(baseline);
  }, 30000);
});
