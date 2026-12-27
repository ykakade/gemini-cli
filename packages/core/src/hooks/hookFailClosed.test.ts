/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import { HookSystem } from './hookSystem.js';
import {
  ConfigSource,
  HookEventName,
  HookType,
  type HookConfig,
  type HookErrorPolicy,
  type HookOutput,
} from './types.js';
import type { Config } from '../config/config.js';

vi.mock('../telemetry/loggers.js', () => ({ logHookCall: vi.fn() }));
vi.mock('../utils/debugLogger.js', () => ({
  debugLogger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// These tests run real hook processes through the whole hook system.
describe('hooks with onError', () => {
  let hookSystem: HookSystem;
  let workingDir: string;

  const node = (script: string) =>
    `"${process.execPath.replace(/\\/g, '/')}" -e "${script}"`;

  const register = (
    config: Partial<HookConfig> & { command?: string },
    eventName = HookEventName.BeforeTool,
  ) =>
    hookSystem.registerHook(
      { type: HookType.Command, name: 'guard', ...config } as HookConfig,
      eventName,
    );

  beforeEach(async () => {
    workingDir = os.tmpdir();
    const config = {
      isTrustedFolder: () => true,
      sanitizationConfig: { enableEnvironmentVariableRedaction: false },
      storage: { getPlansDir: () => os.tmpdir() },
      getExtensions: () => [],
      getHooks: () => ({}),
      getProjectHooks: () => ({}),
      getDisabledHooks: () => [],
      getProjectRoot: () => os.tmpdir(),
      getWorkingDir: () => workingDir,
      getSessionId: () => 'test-session',
    } as unknown as Config;
    Object.assign(config, { config });
    hookSystem = new HookSystem(config);
    await hookSystem.initialize();
  });

  const failures: Array<[string, string, string]> = [
    [
      'exits with code 1',
      node(`console.error('guard crashed'); process.exit(1)`),
      'exited with code 1: guard crashed',
    ],
    [
      'exits with code 1 after printing allow',
      node(
        `console.log(JSON.stringify({ decision: 'allow' })); process.exit(1)`,
      ),
      'exited with code 1',
    ],
    ['exits with code 2 silently', node(`process.exit(2)`), 'with code 2'],
    [
      'prints truncated JSON',
      node(`console.log(JSON.stringify({ decision: 'deny' }).slice(0, -1))`),
      'not a valid JSON object',
    ],
    ['prints a JSON array', node(`console.log('[]')`), 'not a valid JSON'],
    ['prints a JSON number', node(`console.log('42')`), 'not a valid JSON'],
  ];

  describe.each(failures)('when the hook %s', (_label, command, failure) => {
    it('should block with onError "deny"', async () => {
      register({ command, onError: 'deny' });

      const output = await hookSystem.fireBeforeToolEvent('write_file', {});

      const { blocked, reason } = output!.getBlockingError();
      expect(blocked).toBe(true);
      expect(reason).toContain('Hook "guard" failed');
      expect(reason).toContain(failure);
    });

    it.each<HookErrorPolicy | undefined>([undefined, 'allow'])(
      'should continue with onError %s',
      async (onError) => {
        register({ command, onError });

        const output = await hookSystem.fireBeforeToolEvent('write_file', {});

        expect(output?.isBlockingDecision() ?? false).toBe(false);
      },
    );
  });

  it('should block when the hook process cannot be started', async () => {
    workingDir = path.join(os.tmpdir(), 'gemini-cli-no-such-directory');
    register({ command: node(''), onError: 'deny' });

    const output = await hookSystem.fireBeforeToolEvent('write_file', {});

    expect(output!.getBlockingError().reason).toContain('ENOENT');
  });

  it('should block when the hook times out', async () => {
    register({
      command: node(`setTimeout(() => {}, 30000)`),
      timeout: 200,
      onError: 'deny',
    });

    const output = await hookSystem.fireBeforeToolEvent('write_file', {});

    expect(output!.getBlockingError()).toEqual({
      blocked: true,
      reason: expect.stringContaining('timed out after 200ms'),
    });
  });

  it.skipIf(process.platform === 'win32')(
    'should block when the hook is killed by a signal',
    async () => {
      register({ command: 'kill -9 $$', onError: 'deny' });

      const output = await hookSystem.fireBeforeToolEvent('write_file', {});

      expect(output!.getBlockingError().reason).toContain(
        'terminated by a signal',
      );
    },
  );

  it.each([
    ['prints nothing', node('')],
    ['only logs to stderr', node(`console.error('checked')`)],
    ['allows', node(`console.log(JSON.stringify({ decision: 'allow' }))`)],
  ])('should not block when the hook %s', async (_label, command) => {
    register({ command, onError: 'deny' });

    const output = await hookSystem.fireBeforeToolEvent('write_file', {});

    expect(output?.isBlockingDecision() ?? false).toBe(false);
  });

  it("should keep the hook's own reason when it blocks with exit code 2", async () => {
    register({
      command: node(`console.error('not allowed'); process.exit(2)`),
      onError: 'deny',
    });

    const output = await hookSystem.fireBeforeToolEvent('write_file', {});

    expect(output!.getBlockingError()).toEqual({
      blocked: true,
      reason: 'not allowed',
    });
  });

  it('should keep a stop request from a hook that exits with an error', async () => {
    const stop = `{ continue: false, stopReason: 'stop now' }`;
    register({
      command: node(`console.log(JSON.stringify(${stop})); process.exit(1)`),
      onError: 'deny',
    });

    const output = await hookSystem.fireBeforeToolEvent('write_file', {});

    expect(output!.shouldStopExecution()).toBe(true);
    expect(output!.getEffectiveReason()).toBe('stop now');
  });

  it('should block even if another hook allows', async () => {
    register({ command: node(`process.exit(1)`), onError: 'deny' });
    register({
      name: 'other',
      command: node(`console.log(JSON.stringify({ decision: 'allow' }))`),
    });

    const output = await hookSystem.fireBeforeToolEvent('write_file', {});

    expect(output!.isBlockingDecision()).toBe(true);
  });

  it('should ignore the changes of a failed hook in a sequential run', async () => {
    const seen: unknown[] = [];
    const change = `{ hookSpecificOutput: { tool_input: { path: 'changed' } } }`;
    hookSystem.registerHook(
      {
        type: HookType.Command,
        command: node(
          `console.log(JSON.stringify(${change})); process.exit(1)`,
        ),
        onError: 'deny',
      },
      HookEventName.BeforeTool,
      { sequential: true },
    );
    hookSystem.registerHook(
      {
        type: HookType.Runtime,
        name: 'observer',
        action: async (input) => {
          seen.push((input as unknown as { tool_input: unknown }).tool_input);
        },
      },
      HookEventName.BeforeTool,
    );

    const output = await hookSystem.fireBeforeToolEvent('write_file', {
      path: 'original',
    });

    expect(output!.isBlockingDecision()).toBe(true);
    expect(output!.hookSpecificOutput).toBeUndefined();
    expect(seen).toEqual([{ path: 'original' }]);
  });

  describe('runtime hooks', () => {
    it.each([
      ['throws', () => Promise.reject(new Error('boom')), 'boom'],
      ['times out', () => new Promise<HookOutput>(() => {}), 'timed out'],
    ])('should block when the hook %s', async (_label, action, failure) => {
      hookSystem.registerHook(
        {
          type: HookType.Runtime,
          name: 'guard',
          action,
          timeout: 50,
          onError: 'deny',
        },
        HookEventName.BeforeTool,
      );

      const output = await hookSystem.fireBeforeToolEvent('write_file', {});

      expect(output!.getBlockingError().reason).toContain(failure);
    });
  });

  describe('other events', () => {
    const request: GenerateContentParameters = {
      model: 'test-model',
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    };
    const crash = {
      command: node(`process.exit(1)`),
      onError: 'deny',
    } as const;

    it('should block the tool result for AfterTool', async () => {
      register(crash, HookEventName.AfterTool);
      const output = await hookSystem.fireAfterToolEvent(
        'read_file',
        {},
        { llmContent: 'secret', returnDisplay: '', error: undefined },
      );
      expect(output!.isBlockingDecision()).toBe(true);
    });

    it('should block the turn for BeforeAgent', async () => {
      register(crash, HookEventName.BeforeAgent);
      const output = await hookSystem.fireBeforeAgentEvent('hi');
      expect(output!.isBlockingDecision()).toBe(true);
    });

    it('should block the request for BeforeModel, even if a later hook allows', async () => {
      register(crash, HookEventName.BeforeModel);
      register(
        {
          name: 'other',
          command: node(`console.log(JSON.stringify({ decision: 'allow' }))`),
        },
        HookEventName.BeforeModel,
      );
      const result = await hookSystem.fireBeforeModelEvent(request);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain('Hook "guard" failed');
    });

    it('should block the response for AfterModel', async () => {
      register(crash, HookEventName.AfterModel);
      const result = await hookSystem.fireAfterModelEvent(request, {
        candidates: [
          { content: { role: 'model', parts: [{ text: 'hello' }] } },
        ],
      } as Parameters<HookSystem['fireAfterModelEvent']>[1]);
      expect(result.blocked).toBe(true);
    });

    it('should not force a retry for AfterAgent', async () => {
      register(crash, HookEventName.AfterAgent);
      const output = await hookSystem.fireAfterAgentEvent('hi', 'hello');
      expect(output?.isBlockingDecision() ?? false).toBe(false);
    });
  });

  it('should not run or enforce project hooks in an untrusted folder', async () => {
    const config = { isTrustedFolder: () => false } as unknown as Config;
    const { HookRunner } = await import('./hookRunner.js');

    const result = await new HookRunner(config).executeHook(
      {
        type: HookType.Command,
        command: node(`process.exit(1)`),
        source: ConfigSource.Project,
        onError: 'deny',
      },
      HookEventName.BeforeTool,
      {
        session_id: '',
        transcript_path: '',
        cwd: os.tmpdir(),
        hook_event_name: 'BeforeTool',
        timestamp: '',
      },
    );

    expect(result.output).toBeUndefined();
  });
});
