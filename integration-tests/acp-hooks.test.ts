/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TestRig, normalizePath } from './test-helper.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { Writable, Readable } from 'node:stream';
import { env } from 'node:process';
import * as acp from '@agentclientprotocol/sdk';

// Skip in sandbox mode - test spawns CLI directly which behaves differently in containers
const sandboxEnv = env['GEMINI_SANDBOX'];
const itMaybe = sandboxEnv && sandboxEnv !== 'false' ? it.skip : it;

interface RecordedEvent {
  hook_event_name: string;
  session_id: string;
  source?: string;
  notification_type?: string;
  details?: { type: string; command?: string };
}

describe('ACP hooks', () => {
  let rig: TestRig;
  let child: ChildProcess | undefined;

  beforeEach(() => {
    rig = new TestRig();
  });

  afterEach(async () => {
    child?.kill();
    child = undefined;
    await rig.cleanup();
  });

  itMaybe('should run SessionStart and Notification hooks', async () => {
    const testName = 'acp-session-start-notification-hooks';
    rig.setup(testName, {
      fakeResponsesPath: join(import.meta.dirname, 'acp-hooks.responses'),
    });

    const eventsPath = join(rig.testDir!, 'hook-events.jsonl');
    const scriptPath = rig.createScript(
      'record_hook.cjs',
      `const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf-8'));
fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify(input) + '\\n');
console.log(JSON.stringify(
  input.hook_event_name === 'SessionStart'
    ? { systemMessage: 'Session hook ran: ' + input.source }
    : {},
));`,
    );
    const hooks = [
      {
        hooks: [
          {
            type: 'command',
            command: normalizePath(`node "${scriptPath}"`),
            timeout: 10000,
          },
        ],
      },
    ];
    rig.setup(testName, {
      settings: {
        hooksConfig: { enabled: true },
        hooks: { SessionStart: hooks, Notification: hooks },
      },
    });

    const readEvents = (): RecordedEvent[] =>
      existsSync(eventsPath)
        ? readFileSync(eventsPath, 'utf-8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as RecordedEvent)
        : [];

    child = spawn(
      'node',
      [
        join(import.meta.dirname, '..', 'bundle/gemini.js'),
        '--acp',
        '--approval-mode',
        'default',
        '--fake-responses',
        rig.fakeResponsesPath!,
      ],
      {
        cwd: rig.testDir!,
        stdio: ['pipe', 'pipe', 'inherit'],
        env: {
          ...process.env,
          GEMINI_API_KEY: 'fake-key',
          GEMINI_CLI_HOME: rig.homeDir!,
          GEMINI_CLI_TRUST_WORKSPACE: 'true',
        },
      },
    );

    const updates: acp.SessionNotification[] = [];
    let eventsAtPermissionRequest: RecordedEvent[] | undefined;
    const connection = new acp.ClientSideConnection(
      () => ({
        sessionUpdate: async (params) => {
          updates.push(params);
        },
        requestPermission: async () => {
          eventsAtPermissionRequest = readEvents();
          return { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
        },
      }),
      acp.ndJsonStream(
        Writable.toWeb(child.stdin!),
        Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
      ),
    );

    await connection.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
    const session = { cwd: rig.testDir!, mcpServers: [] };
    const { sessionId } = await connection.newSession(session);

    expect(readEvents()).toMatchObject([
      {
        hook_event_name: 'SessionStart',
        source: 'startup',
        session_id: sessionId,
      },
    ]);

    await connection.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'Write a test file' }],
    });

    // The hook has already run by the time the client is asked.
    expect(eventsAtPermissionRequest).toHaveLength(2);
    expect(eventsAtPermissionRequest![1]).toMatchObject({
      hook_event_name: 'Notification',
      notification_type: 'ToolPermission',
      session_id: sessionId,
      details: { type: 'exec', command: 'echo test > hook-tool-output.txt' },
    });

    expect(existsSync(join(rig.testDir!, 'hook-tool-output.txt'))).toBe(true);

    await connection.loadSession({ ...session, sessionId });

    expect(readEvents().slice(2)).toMatchObject([
      {
        hook_event_name: 'SessionStart',
        source: 'resume',
        session_id: sessionId,
      },
    ]);
    await expect
      .poll(() => JSON.stringify(updates))
      .toContain('Session hook ran: resume');
    expect(JSON.stringify(updates)).toContain('Session hook ran: startup');
  });
});
