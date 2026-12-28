/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@google/gemini-cli-core';

type ContextWindowSource = Pick<Config, 'getContextWindowTokens'>;

export function getContextUsagePercentage(
  promptTokenCount: number,
  model: string | undefined,
  config: ContextWindowSource,
): number {
  if (!model || typeof model !== 'string' || model.length === 0) {
    return 0;
  }
  const limit = config.getContextWindowTokens(model);
  if (limit <= 0) {
    return 0;
  }
  return promptTokenCount / limit;
}

export function isContextUsageHigh(
  promptTokenCount: number,
  model: string | undefined,
  config: ContextWindowSource,
  threshold = 0.6,
): boolean {
  return getContextUsagePercentage(promptTokenCount, model, config) > threshold;
}
