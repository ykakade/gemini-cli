/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as dotenv from 'dotenv';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { ExtensionStorage } from './storage.js';
import type { ExtensionConfig } from '../extension.js';

import prompts from 'prompts';
import { debugLogger, KeychainTokenStorage } from '@google/gemini-cli-core';
import { EXTENSION_SETTINGS_FILENAME } from './variables.js';

export enum ExtensionSettingScope {
  USER = 'user',
  WORKSPACE = 'workspace',
}

export interface ExtensionSetting {
  name: string;
  description: string;
  envVar: string;
  // NOTE: If no value is set, this setting will be considered NOT sensitive.
  sensitive?: boolean;
}

const getKeychainStorageName = (
  extensionName: string,
  extensionId: string,
  scope: ExtensionSettingScope,
  workspaceDir?: string,
): string => {
  const base = `Gemini CLI Extensions ${extensionName} ${extensionId}`;
  if (scope === ExtensionSettingScope.WORKSPACE) {
    if (!workspaceDir) {
      throw new Error('Workspace directory is required for workspace scope');
    }
    return `${base} ${workspaceDir}`;
  }
  return base;
};

export const getEnvFilePath = (
  extensionName: string,
  scope: ExtensionSettingScope,
  workspaceDir?: string,
): string => {
  if (scope === ExtensionSettingScope.WORKSPACE) {
    if (!workspaceDir) {
      throw new Error('Workspace directory is required for workspace scope');
    }
    return path.join(workspaceDir, EXTENSION_SETTINGS_FILENAME);
  }
  return new ExtensionStorage(extensionName).getEnvFilePath();
};

export async function maybePromptForSettings(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  requestSetting: (setting: ExtensionSetting) => Promise<string | undefined>,
  previousExtensionConfig?: ExtensionConfig,
  previousSettings?: Record<string, string>,
): Promise<void> {
  const { name: extensionName, settings } = extensionConfig;
  if (
    (!settings || settings.length === 0) &&
    (!previousExtensionConfig?.settings ||
      previousExtensionConfig.settings.length === 0)
  ) {
    return;
  }
  // We assume user scope here because we don't have a way to ask the user for scope during the initial setup.
  // The user can change the scope later using the `settings set` command.
  const scope = ExtensionSettingScope.USER;
  const envFilePath = getEnvFilePath(extensionName, scope);
  const keychain = new KeychainTokenStorage(
    getKeychainStorageName(extensionName, extensionId, scope),
  );

  if (!settings || settings.length === 0) {
    await clearSettings(envFilePath, keychain);
    return;
  }

  const settingsChanges = getSettingsChanges(
    settings,
    previousExtensionConfig?.settings ?? [],
  );

  const allSettings: Record<string, string> = { ...previousSettings };

  for (const removedEnvSetting of settingsChanges.removeEnv) {
    delete allSettings[removedEnvSetting.envVar];
  }

  for (const removedSensitiveSetting of settingsChanges.removeSensitive) {
    await keychain.deleteSecret(removedSensitiveSetting.envVar);
  }

  for (const setting of settingsChanges.promptForSensitive.concat(
    settingsChanges.promptForEnv,
  )) {
    const answer = await requestSetting(setting);
    if (answer !== undefined) {
      allSettings[setting.envVar] = answer;
    }
  }

  const nonSensitiveSettings: Record<string, string> = {};
  for (const setting of settings) {
    const value = allSettings[setting.envVar];
    if (value === undefined || value === '') {
      continue;
    }
    if (setting.sensitive) {
      await keychain.setSecret(setting.envVar, value);
    } else {
      nonSensitiveSettings[setting.envVar] = value;
    }
  }

  const envContent = formatEnvContent(nonSensitiveSettings);

  if (fsSync.existsSync(envFilePath)) {
    const stat = fsSync.statSync(envFilePath);
    if (stat.isDirectory()) {
      throw new Error(
        `Cannot write extension settings to ${envFilePath} because it is a directory.`,
      );
    }
  }

  await fs.writeFile(envFilePath, envContent);
}

function formatEnvContent(settings: Record<string, string>): string {
  return Object.entries(settings)
    .map(([key, value]) => `${formatEnvAssignment(key, value)}\n`)
    .join('');
}

function formatEnvAssignment(key: string, value: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
    throw new Error(
      `Invalid environment variable name: "${key}". Must contain only alphanumeric characters and underscores.`,
    );
  }
  if (value.includes('\n') || value.includes('\r')) {
    throw new Error(
      `Invalid environment variable value for "${key}". Values cannot contain newlines.`,
    );
  }
  return `${key}=${formatEnvValue(key, value)}`;
}

/**
 * Picks a notation that dotenv reads back as exactly `value`. dotenv has no
 * escape sequences for quotes or backslashes, so the only option is to choose
 * a quote style that the value does not conflict with.
 */
function formatEnvValue(key: string, value: string): string {
  if (!/[\s#'"`]/.test(value)) {
    return value;
  }
  // A backslash right before the closing quote would escape it.
  if (!value.endsWith('\\')) {
    // dotenv expands \n and \r inside double quotes.
    if (!/["\\]/.test(value)) {
      return `"${value}"`;
    }
    for (const quote of ["'", '`']) {
      if (!value.includes(quote)) {
        return `${quote}${value}${quote}`;
      }
    }
  }
  // Unquoted values are taken literally up to a '#', apart from surrounding
  // whitespace and a leading quote.
  if (!value.includes('#') && !/^['"`]/.test(value) && value === value.trim()) {
    return value;
  }
  throw new Error(
    `Invalid environment variable value for "${key}". This combination of quotes, backslashes, "#" and whitespace cannot be stored in a .env file.`,
  );
}

/**
 * Matches one assignment the way dotenv does, split into: indentation and
 * `export`, key, value, trailing comment, and line ending.
 */
const ENV_ASSIGNMENT =
  /^([^\S\r\n]*(?:export\s+)?)([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?([^\S\r\n]*(?:#.*)?)$(\r?\n)?/gm;

function removeEnvAssignments(content: string, key: string): string {
  return content.replace(
    ENV_ASSIGNMENT,
    (assignment: string, _prefix: string, assignedKey: string) =>
      assignedKey === key ? '' : assignment,
  );
}

function setEnvAssignment(content: string, key: string, value: string): string {
  const newAssignment = formatEnvAssignment(key, value);
  // If a key is assigned more than once, dotenv uses the last one.
  const existing = [...content.matchAll(ENV_ASSIGNMENT)]
    .filter((match) => match[2] === key)
    .at(-1);

  if (!existing) {
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const separator = content && !content.endsWith('\n') ? eol : '';
    return `${content}${separator}${newAssignment}${eol}`;
  }

  const [assignment, prefix, , oldValue = '', comment, lineEnding = ''] =
    existing;
  // An unquoted value also captures the whitespace in front of a comment.
  const padding = oldValue.slice(oldValue.trimEnd().length);
  return (
    content.slice(0, existing.index) +
    `${prefix}${newAssignment}${padding}${comment}${lineEnding}` +
    content.slice(existing.index + assignment.length)
  );
}

export async function promptForSetting(
  setting: ExtensionSetting,
): Promise<string | undefined> {
  const response = await prompts({
    type: setting.sensitive ? 'password' : 'text',
    name: 'value',
    message: `${setting.name}\n${setting.description}`,
  });
  return typeof response.value === 'string' ? response.value : undefined;
}

export async function getScopedEnvContents(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  scope: ExtensionSettingScope,
  workspaceDir?: string,
): Promise<Record<string, string>> {
  const { name: extensionName } = extensionConfig;
  const keychain = new KeychainTokenStorage(
    getKeychainStorageName(extensionName, extensionId, scope, workspaceDir),
  );
  const envFilePath = getEnvFilePath(extensionName, scope, workspaceDir);
  let customEnv: Record<string, string> = {};
  if (fsSync.existsSync(envFilePath)) {
    const stat = fsSync.statSync(envFilePath);
    if (!stat.isDirectory()) {
      const envFile = fsSync.readFileSync(envFilePath, 'utf-8');
      customEnv = dotenv.parse(envFile);
    }
  }

  if (extensionConfig.settings) {
    for (const setting of extensionConfig.settings) {
      if (setting.sensitive) {
        const secret = await keychain.getSecret(setting.envVar);
        if (secret) {
          customEnv[setting.envVar] = secret;
        }
      }
    }
  }
  return customEnv;
}

export async function getEnvContents(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  workspaceDir: string,
): Promise<Record<string, string>> {
  if (!extensionConfig.settings || extensionConfig.settings.length === 0) {
    return Promise.resolve({});
  }

  const userSettings = await getScopedEnvContents(
    extensionConfig,
    extensionId,
    ExtensionSettingScope.USER,
  );
  const workspaceSettings = await getScopedEnvContents(
    extensionConfig,
    extensionId,
    ExtensionSettingScope.WORKSPACE,
    workspaceDir,
  );

  return { ...userSettings, ...workspaceSettings };
}

export async function updateSetting(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  settingKey: string,
  requestSetting: (setting: ExtensionSetting) => Promise<string | undefined>,
  scope: ExtensionSettingScope,
  workspaceDir: string,
): Promise<void> {
  const { name: extensionName, settings } = extensionConfig;
  if (!settings || settings.length === 0) {
    debugLogger.log('This extension does not have any settings.');
    return;
  }

  const settingToUpdate = settings.find(
    (s) => s.name === settingKey || s.envVar === settingKey,
  );

  if (!settingToUpdate) {
    debugLogger.log(`Setting ${settingKey} not found.`);
    return;
  }

  const newValue = await requestSetting(settingToUpdate);
  if (newValue === undefined) {
    return;
  }

  const keychain = new KeychainTokenStorage(
    getKeychainStorageName(extensionName, extensionId, scope, workspaceDir),
  );

  if (settingToUpdate.sensitive) {
    if (newValue) {
      await keychain.setSecret(settingToUpdate.envVar, newValue);
    } else {
      try {
        await keychain.deleteSecret(settingToUpdate.envVar);
      } catch {
        // Ignore if secret does not exist
      }
    }
    return;
  }

  // For non-sensitive settings, we need to read the existing .env file,
  // update the value, and write it back, preserving any other values.
  const envFilePath = getEnvFilePath(extensionName, scope, workspaceDir);
  let envContent = '';
  if (fsSync.existsSync(envFilePath)) {
    const stat = fsSync.statSync(envFilePath);
    if (stat.isDirectory()) {
      throw new Error(
        `Cannot write extension settings to ${envFilePath} because it is a directory.`,
      );
    }
    envContent = await fs.readFile(envFilePath, 'utf-8');
  }

  // In workspace scope this is the project's own .env file, so edit only the
  // affected assignments and leave everything else as the user wrote it.
  const { envVar } = settingToUpdate;
  let newEnvContent = newValue
    ? setEnvAssignment(envContent, envVar, newValue)
    : removeEnvAssignments(envContent, envVar);

  const expectedEnv = dotenv.parse(envContent);
  if (newValue) {
    expectedEnv[envVar] = newValue;
  } else {
    delete expectedEnv[envVar];
  }

  // Sensitive values belong in the keychain, never in the .env file.
  for (const setting of settings) {
    if (setting.sensitive) {
      newEnvContent = removeEnvAssignments(newEnvContent, setting.envVar);
      delete expectedEnv[setting.envVar];
    }
  }

  // Malformed content, such as an unterminated quote, can make an edit spill
  // over into other variables. Refuse to write rather than corrupt them.
  if (!isDeepStrictEqual(dotenv.parse(newEnvContent), expectedEnv)) {
    throw new Error(
      `Cannot update "${envVar}" in ${envFilePath} without changing other variables. Check the file for unbalanced quotes.`,
    );
  }

  await fs.writeFile(envFilePath, newEnvContent);
}

interface settingsChanges {
  promptForSensitive: ExtensionSetting[];
  removeSensitive: ExtensionSetting[];
  promptForEnv: ExtensionSetting[];
  removeEnv: ExtensionSetting[];
}
function getSettingsChanges(
  settings: ExtensionSetting[],
  oldSettings: ExtensionSetting[],
): settingsChanges {
  const isSameSetting = (a: ExtensionSetting, b: ExtensionSetting) =>
    a.envVar === b.envVar && (a.sensitive ?? false) === (b.sensitive ?? false);

  const sensitiveOld = oldSettings.filter((s) => s.sensitive ?? false);
  const sensitiveNew = settings.filter((s) => s.sensitive ?? false);
  const envOld = oldSettings.filter((s) => !(s.sensitive ?? false));
  const envNew = settings.filter((s) => !(s.sensitive ?? false));

  return {
    promptForSensitive: sensitiveNew.filter(
      (s) => !sensitiveOld.some((old) => isSameSetting(s, old)),
    ),
    removeSensitive: sensitiveOld.filter(
      (s) => !sensitiveNew.some((neu) => isSameSetting(s, neu)),
    ),
    promptForEnv: envNew.filter(
      (s) => !envOld.some((old) => isSameSetting(s, old)),
    ),
    removeEnv: envOld.filter(
      (s) => !envNew.some((neu) => isSameSetting(s, neu)),
    ),
  };
}

async function clearSettings(
  envFilePath: string,
  keychain: KeychainTokenStorage,
) {
  if (fsSync.existsSync(envFilePath)) {
    const stat = fsSync.statSync(envFilePath);
    if (!stat.isDirectory()) {
      await fs.writeFile(envFilePath, '');
    }
  }
  if (!(await keychain.isAvailable())) {
    return;
  }
  const secrets = await keychain.listSecrets();
  for (const secret of secrets) {
    await keychain.deleteSecret(secret);
  }
  return;
}

export async function getMissingSettings(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  workspaceDir: string,
): Promise<ExtensionSetting[]> {
  const { settings } = extensionConfig;
  if (!settings || settings.length === 0) {
    return [];
  }

  const existingSettings = await getEnvContents(
    extensionConfig,
    extensionId,
    workspaceDir,
  );
  const missingSettings: ExtensionSetting[] = [];

  for (const setting of settings) {
    if (existingSettings[setting.envVar] === undefined) {
      missingSettings.push(setting);
    }
  }

  return missingSettings;
}
