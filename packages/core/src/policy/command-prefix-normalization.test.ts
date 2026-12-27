/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PolicyEngine } from './policy-engine.js';
import { loadPoliciesFromToml } from './toml-loader.js';
import {
  ApprovalMode,
  PolicyDecision,
  type CheckResult,
  type PolicyEngineConfig,
} from './types.js';
import { initializeShellParsers } from '../utils/shell-utils.js';

// Force POSIX shell semantics consistently across hosts (including Windows CI).
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: { ...actual, platform: () => 'linux' },
    platform: () => 'linux',
  };
});

const ALLOW_ALL = `
[[rule]]
toolName = "*"
decision = "allow"
priority = 1
allowRedirection = true
allowCommandSubstitution = true
`;

const shellRule = (
  prefix: string,
  decision: string,
  priority: number,
  extra = '',
) => `
[[rule]]
toolName = "run_shell_command"
commandPrefix = "${prefix}"
decision = "${decision}"
priority = ${priority}
${extra}
`;

describe('PolicyEngine - commandPrefix rules and command spellings', () => {
  let tempDir: string;

  beforeAll(async () => {
    await initializeShellParsers();
  });

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gcli-prefix-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function check(
    toml: string,
    command: string,
    config: PolicyEngineConfig = {},
  ): Promise<CheckResult> {
    await fs.writeFile(path.join(tempDir, 'policy.toml'), toml);
    const { rules, errors } = await loadPoliciesFromToml([tempDir], () => 2);
    expect(errors).toEqual([]);
    return new PolicyEngine({ ...config, rules }).check(
      { name: 'run_shell_command', args: { command } },
      undefined,
    );
  }

  const SPELLINGS = [
    'touch x',
    '/usr/bin/touch x',
    '../../usr/bin/touch x',
    '\\touch x',
    "t'o'uch x",
    '"touch" x',
    "$'\\x74ouch' x",
    'to\\\nuch x',
    'FOO=1 touch x',
    'env FOO=1 touch x',
    '/usr/bin/env -i /usr/bin/touch x',
    'env -S "/usr/bin/touch x"',
    'sudo -u root touch x',
    'nice -n 5 timeout 10 touch x',
    'command touch x',
    'echo x | xargs touch',
    'true && /usr/bin/touch x',
    '(\\touch x)',
    'if true; then env touch x; fi',
    'echo $(/usr/bin/touch x)',
    '/usr/bin/touch $(echo x)',
    '>x /usr/bin/touch y',
    '/usr/bin/touch x > y',
    "sh -c '/usr/bin/touch x'",
    "env sh -c 'env touch x'",
  ];

  it.each(SPELLINGS)(
    'denies %j with a deny rule for touch',
    async (command) => {
      const result = await check(
        ALLOW_ALL +
          shellRule('touch', 'deny', 500, 'denyMessage = "No touching"'),
        command,
      );
      expect(result.decision).toBe(PolicyDecision.DENY);
      expect(result.rule?.denyMessage).toBe('No touching');
    },
  );

  it.each(SPELLINGS)(
    'asks for %j with an ask_user rule for touch',
    async (command) => {
      const result = await check(
        ALLOW_ALL + shellRule('touch', 'ask_user', 500),
        command,
      );
      expect(result.decision).toBe(PolicyDecision.ASK_USER);
    },
  );

  it('denies other spellings in YOLO mode', async () => {
    const result = await check(
      ALLOW_ALL + shellRule('touch', 'deny', 500),
      '/usr/bin/touch x',
      { approvalMode: ApprovalMode.YOLO },
    );
    expect(result.decision).toBe(PolicyDecision.DENY);
  });

  it('matches prefixes with arguments', async () => {
    const policy = ALLOW_ALL + shellRule('git push', 'deny', 500);
    for (const command of [
      '/usr/bin/git push origin',
      'git  "push" origin',
      'env git push',
    ]) {
      expect((await check(policy, command)).decision).toBe(PolicyDecision.DENY);
    }
    expect((await check(policy, '/usr/bin/git pull')).decision).toBe(
      PolicyDecision.ALLOW,
    );
  });

  it.each([
    'touchy x',
    '/usr/bin/touchy x',
    'echo touch x',
    "echo '/usr/bin/touch x'",
    'command -v touch',
    'cat /usr/bin/touch',
    'cat $FILE *.txt',
    '$HOME/bin/tool x',
  ])('does not restrict the unrelated command %j', async (command) => {
    const result = await check(
      ALLOW_ALL + shellRule('touch', 'deny', 500),
      command,
    );
    expect(result.decision).toBe(PolicyDecision.ALLOW);
  });

  describe('program names computed at run time', () => {
    const DYNAMIC = [
      '$(echo touch) x',
      'X=touch; $X x',
      'env "$X" x',
      '/usr/bin/tou?h x',
      '{touch,x}',
    ];

    it.each(DYNAMIC)('asks for %j', async (command) => {
      const result = await check(
        ALLOW_ALL + shellRule('touch', 'deny', 500),
        command,
      );
      expect(result.decision).toBe(PolicyDecision.ASK_USER);
    });

    it.each(DYNAMIC)('denies %j in non-interactive mode', async (command) => {
      const result = await check(
        ALLOW_ALL + shellRule('touch', 'deny', 500),
        command,
        { nonInteractive: true },
      );
      expect(result.decision).toBe(PolicyDecision.DENY);
    });

    it('allows them if no restrictive prefix rule applies', async () => {
      const inOtherMode = shellRule('touch', 'deny', 500, 'modes = ["plan"]');
      for (const policy of [ALLOW_ALL, ALLOW_ALL + inOtherMode]) {
        expect((await check(policy, '$X x')).decision).toBe(
          PolicyDecision.ALLOW,
        );
      }
    });
  });

  describe('priority', () => {
    it('keeps a higher-priority allow rule for the literal command', async () => {
      const result = await check(
        shellRule('/opt/safe/touch', 'allow', 900) +
          shellRule('touch', 'deny', 500),
        '/opt/safe/touch x',
      );
      expect(result.decision).toBe(PolicyDecision.ALLOW);
    });

    it('keeps the exception of a more specific allow rule', async () => {
      const policy =
        ALLOW_ALL +
        shellRule('git status', 'allow', 600) +
        shellRule('git', 'deny', 500);
      expect((await check(policy, '/usr/bin/git status')).decision).toBe(
        PolicyDecision.ALLOW,
      );
      expect((await check(policy, '/usr/bin/git push')).decision).toBe(
        PolicyDecision.DENY,
      );
    });

    it('never relaxes a deny decision to ask_user', async () => {
      const result = await check(
        shellRule('touch', 'ask_user', 500) + shellRule('env', 'deny', 100),
        'env touch x',
      );
      expect(result.decision).toBe(PolicyDecision.DENY);
    });
  });

  it.each(['/tmp/touch x', 'env touch x', 'FOO=1 touch x', '\\touch x'])(
    'does not let an allow rule match %j',
    async (command) => {
      const result = await check(shellRule('touch', 'allow', 500), command);
      expect(result.decision).toBe(PolicyDecision.ASK_USER);
    },
  );
});
