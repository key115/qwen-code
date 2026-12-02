/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import path from 'node:path';
import stripJsonComments from 'strip-json-comments';
import { FatalConfigError } from '@qwen-code/qwen-code-core/utils/errors.js';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
} from './storage-paths-lite.js';

export interface ExecutionSandboxSettings {
  backend?: 'auto' | 'bwrap' | 'landlock';
  filesystem: 'read-only' | 'workspace-write';
  network: 'open' | 'closed';
}

export class InvalidExecutionSandboxConfigError extends FatalConfigError {}

export function stripUtf8Bom(content: string): string {
  return content.startsWith('\uFEFF') ? content.slice(1) : content;
}

export const BWRAP_MIGRATION_MESSAGE =
  'Whole-CLI bwrap has been removed. Replace tools.sandbox: "bwrap" / QWEN_SANDBOX=bwrap with tools.executionSandbox: {"backend":"auto","filesystem":"workspace-write","network":"closed"} in User or System settings; remove inherited SANDBOX=bwrap and restart outside the old sandbox.';

export function parseExecutionSandboxSettings(
  value: unknown,
): ExecutionSandboxSettings | undefined {
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) => !['backend', 'filesystem', 'network'].includes(key),
    ) ||
    !('filesystem' in value) ||
    !['read-only', 'workspace-write'].includes(String(value.filesystem)) ||
    !('network' in value) ||
    !['open', 'closed'].includes(String(value.network)) ||
    ('backend' in value &&
      value.backend !== 'auto' &&
      value.backend !== 'bwrap' &&
      value.backend !== 'landlock') ||
    typeof value.filesystem !== 'string' ||
    typeof value.network !== 'string'
  ) {
    throw new InvalidExecutionSandboxConfigError(
      'tools.executionSandbox requires literal filesystem (read-only | workspace-write), network (open | closed), and optional backend (auto | bwrap | landlock). Unknown fields and environment interpolation are not supported.',
    );
  }
  return { ...(value as ExecutionSandboxSettings) };
}

type SandboxSettingsInput = {
  tools?: { executionSandbox?: unknown; sandbox?: unknown };
};

type OperatorSettingsScope = SandboxSettingsInput & {
  /** Settings format version, used to date the legacy usage-statistics key. （設定形式のバージョン。旧形式の利用統計キーの世代を判定するために使う。） */
  $version?: unknown;
  privacy?: { usageStatisticsEnabled?: unknown };
  model?: { catalogRefresh?: unknown };
  /** Pre-v2 location, migrated to `privacy.*` by a normal settings load. （v2 より前の場所。通常の設定読み込みで `privacy.*` に移行する。） */
  usageStatisticsEnabled?: unknown;
};

/**
 * First version whose files a normal load no longer migrates from v1, so a
 * top-level `usageStatisticsEnabled` at or above it is a stray key that a
 * normal load only warns about. Mirrors the `$version >= 2` short-circuit in
 * `migration/versions/v1-to-v2.ts`; kept as a literal because `settings.ts`
 * already value-imports this module.
 *
 * 日本語
 * 通常の読み込みで v1 からの移行が不要になる最初のバージョン。これ以降のバージョンで
 * トップレベルに `usageStatisticsEnabled` が残っていても、通常の読み込みでは警告するだけ。
 * `migration/versions/v1-to-v2.ts` の `$version >= 2` と同じ。
 * `settings.ts` がこのモジュールから値をすでにインポートしているため、この値は直接記述する。
 */
const FIRST_NON_V1_SETTINGS_VERSION = 2;

function legacyUsageStatisticsEnabled(scope: OperatorSettingsScope): unknown {
  const version = scope.$version;
  return typeof version === 'number' && version >= FIRST_NON_V1_SETTINGS_VERSION
    ? undefined
    : scope.usageStatisticsEnabled;
}

export function selectOperatorExecutionSandbox(
  ...scopes: SandboxSettingsInput[]
): ExecutionSandboxSettings | undefined {
  let selected: ExecutionSandboxSettings | undefined;
  for (const scope of scopes) {
    const policy = parseExecutionSandboxSettings(scope.tools?.executionSandbox);
    if (policy !== undefined) selected = policy;
  }
  return selected;
}

/** Operator scopes resolve like a normal load: system over user over defaults. （運用者の設定スコープは通常の読み込みと同じ優先順位で解決する。システム、ユーザー、既定値の順。） */
export function selectOperatorCatalogRefresh(
  ...scopes: OperatorSettingsScope[]
): boolean | undefined {
  let selected: boolean | undefined;
  for (const scope of scopes) {
    if (typeof scope.model?.catalogRefresh === 'boolean') {
      selected = scope.model.catalogRefresh;
    }
  }
  return selected;
}

/** Bare mode still honors operator confinement without loading project/env data. （ベアモードはプロジェクトや環境変数のデータを読み込まず、運用者の隔離設定には引き続き従う。） */
export function readOperatorSandboxSettings(): SandboxSettingsInput {
  return sandboxSettingsFromScopes(readOperatorSettingsScopes());
}

/**
 * The operator settings bare mode keeps: sandbox confinement, the
 * usage-statistics choice so `--bare` cannot turn a privacy opt-out back on,
 * and the models.dev refresh choice.
 * Scopes resolve like a normal load (system over user over system defaults).
 *
 * 日本語
 * ベアモードでも保持する運用者の設定。サンドボックスの隔離、利用統計の選択、
 * models.dev の更新の選択を保持する。利用統計の選択を残すのは、`--bare` によって
 * 無効化した統計が再び有効になるのを防ぐため。
 * スコープの優先順位は通常の読み込みと同じで、システム、ユーザー、システム既定値の順。
 */
export function readBareModeOperatorSettings(): SandboxSettingsInput & {
  privacy?: { usageStatisticsEnabled: boolean };
  model?: { catalogRefresh: boolean };
} {
  const scopes = readOperatorSettingsScopes();
  const usageStatisticsEnabled = scopes.reduce<boolean | undefined>(
    (current, scope) => {
      const value =
        scope.privacy?.usageStatisticsEnabled ??
        legacyUsageStatisticsEnabled(scope);
      if (value === undefined || value === null) return current;
      if (typeof value === 'boolean') return value;
      // A normal load coerces with `?? true` (`config.ts`), which keeps any
      // falsy value as an opt-out; truthy junk is ignored rather than read as
      // an opt-in, so `--bare` decides the same way.
      //
      // 日本語
      // 通常の読み込みでは `?? true`（`config.ts`）で値を補う。
      // 偽とみなされる値は無効化として維持し、真とみなされる不正値を有効化として扱わず無視する。
      // `--bare` でも同じように判断する。
      return value ? current : false;
    },
    undefined,
  );
  const catalogRefresh = selectOperatorCatalogRefresh(...scopes);
  return {
    ...sandboxSettingsFromScopes(scopes),
    ...(usageStatisticsEnabled === undefined
      ? {}
      : { privacy: { usageStatisticsEnabled } }),
    ...(catalogRefresh === undefined ? {} : { model: { catalogRefresh } }),
  };
}

function readOperatorSettingsScopes(): OperatorSettingsScope[] {
  const userSettingsPath = path.join(getGlobalQwenDirLite(), 'settings.json');
  return [
    getSystemDefaultsPath(),
    userSettingsPath,
    getSystemSettingsPath(),
  ].map((file) => {
    let source: string;
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new InvalidExecutionSandboxConfigError(
        `Cannot read operator sandbox policy from ${file}: ${String(error)}. Restore read access to this settings file and restart; it has not been reset.`,
      );
    }
    try {
      const parsed: unknown = JSON.parse(
        stripJsonComments(stripUtf8Bom(source)),
      );
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected a settings object.');
      }
      return parsed as OperatorSettingsScope;
    } catch (error) {
      let backupPath: string | undefined;
      if (file === userSettingsPath) {
        try {
          backupPath = `${file}.corrupted`;
          fs.copyFileSync(file, backupPath);
        } catch {
          backupPath = undefined;
        }
      }
      throw new InvalidExecutionSandboxConfigError(
        `Cannot read operator sandbox policy from ${file}: ${String(error)}${backupPath ? `. A copy was saved to ${backupPath}` : ''}. Repair the JSON object in ${file} and restart; the original file has not been reset.`,
      );
    }
  });
}

function sandboxSettingsFromScopes(
  scopes: SandboxSettingsInput[],
): SandboxSettingsInput {
  const executionSandbox = selectOperatorExecutionSandbox(...scopes);
  const sandbox = scopes.reduce<unknown>(
    (current, scope) => scope.tools?.sandbox ?? current,
    undefined,
  );
  return { tools: { executionSandbox, sandbox } };
}

export function validateExecutionSandboxSelection(
  settings: SandboxSettingsInput,
  args: { sandbox?: boolean | string } = {},
): ExecutionSandboxSettings | undefined {
  const policy = parseExecutionSandboxSettings(
    settings.tools?.executionSandbox,
  );
  const envSelection = process.env['QWEN_SANDBOX']?.trim().toLowerCase();
  const legacy = envSelection || (args.sandbox ?? settings.tools?.sandbox);
  if (
    legacy === 'bwrap' ||
    process.env['SANDBOX']?.trim().toLowerCase() === 'bwrap'
  ) {
    throw new InvalidExecutionSandboxConfigError(BWRAP_MIGRATION_MESSAGE);
  }
  if (
    policy &&
    ((legacy && ![false, '0', 'false'].includes(legacy as string | boolean)) ||
      process.env['SANDBOX']?.trim() ||
      process.env['QWEN_SANDBOX_NET']?.trim() ||
      process.env['QWEN_SANDBOX_PROXY_COMMAND']?.trim())
  ) {
    throw new InvalidExecutionSandboxConfigError(
      'tools.executionSandbox cannot be combined with a whole-CLI sandbox, SANDBOX marker, QWEN_SANDBOX_NET or QWEN_SANDBOX_PROXY_COMMAND. Remove the legacy configuration and restart.',
    );
  }
  return policy;
}

export function assertExecutionSandboxSupported(
  settings: SandboxSettingsInput,
  surface: string,
): void {
  if (validateExecutionSandboxSelection(settings)) {
    throw new InvalidExecutionSandboxConfigError(
      `tools.executionSandbox does not yet support ${surface}. Use the ordinary CLI or terminal UI.`,
    );
  }
}
