/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ファイルの「多少の誤り」で CLI 全体が起動不能にならないよう、
// 検証前・検証後に設定オブジェクトを補正する互換性レイヤー。
// - normalizeLegacySettingsShape: 旧形式（例: "model": "qwen-max" という文字列）を現行形式に変換
// - skipInvalidMcpServerConfigs: 不正な MCP サーバー定義だけを個別に除外
// - sanitizeRecoverableSettingsValidationIssues: 検証エラーの箇所を削除しながら再検証を繰り返す
// 呼び出し元: config/settings.ts の loadSettingsFile() と createLoadedSettings() の runtimeValues。
// いずれも渡されたオブジェクトを直接書き換える（破壊的変更）ので、呼び出し側で原本を
// structuredClone で別に保持している。

import type { ZodError, ZodIssue } from 'zod';
import {
  originalHookSettingsPath,
  rememberHookArrayRemoval,
} from '@qwen-code/resource';
import { validateSettings } from './settings-validation.js';

export interface SettingsCompatibilityChange {
  path: string;
  oldType: string;
  action: 'converted';
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/**
 * Normalize settings shapes that older CLI versions accepted before
 * validating against the current schema.
 */
// 旧版の CLI が受け付けていた設定の構造を、
// 現行スキーマで検証する前に正規化する。
export function normalizeLegacySettingsShape(
  settings: Record<string, unknown>,
): SettingsCompatibilityChange[] {
  const changes: SettingsCompatibilityChange[] = [];
  const model = settings['model'];

  if (isString(model)) {
    settings['model'] = { name: model };
    changes.push({
      path: 'model',
      oldType: 'string',
      action: 'converted',
    });
  }

  return changes;
}

export interface SkippedMcpServerConfig {
  serverName: string;
  reason: string;
}

export interface IgnoredSettingsValidationIssue {
  path: string;
  reason: string;
}

export interface RecoverableSettingsValidationResult {
  ignoredIssues: IgnoredSettingsValidationIssue[];
  validationResult: ReturnType<typeof validateSettings>;
}

// 【補足】削除→再検証のループ回数の上限。想定外の検証エラーで無限ループになるのを防ぐ。
const MAX_RECOVERABLE_SETTINGS_VALIDATION_PASSES = 20;

// 【補足】MCP サーバー 1 件分の検証エラーを警告メッセージに整形する。issue.path の
// 先頭 2 要素（'mcpServers' とサーバー名）を除き、サーバー内の相対パスで表示する。
function formatMcpValidationReason(
  serverName: string,
  error: ZodError,
): string {
  const MAX_ISSUES = 3;
  const issues = error.issues.slice(0, MAX_ISSUES).map((issue) => {
    const rawPath = Array.isArray(issue.path) ? issue.path : [];
    const relativePath = rawPath.slice(2);
    const path =
      relativePath.length > 0
        ? relativePath
            .map((part) =>
              typeof part === 'number' ? `[${part}]` : String(part),
            )
            .join('.')
            .replace('.[', '[')
        : '(root)';
    return `${path}: ${issue.message}`;
  });

  if (error.issues.length > MAX_ISSUES) {
    issues.push(`...and ${error.issues.length - MAX_ISSUES} more errors`);
  }

  return `Skipped invalid MCP server "${serverName}": ${issues.join('; ')}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(value: object, key: string | number): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function formatSettingsIssuePath(path: ReadonlyArray<string | number>): string {
  const rendered = path.reduce<string>((acc, part) => {
    if (typeof part === 'number') {
      return `${acc}[${part}]`;
    }
    return acc ? `${acc}.${part}` : part;
  }, '');
  return rendered || '(root)';
}

// 【補足】['ui', 'theme'] や ['hooks', 'x', 0] のようなパスで値をたどる。途中で型が合わなければ
// undefined。hasOwn で自身のプロパティだけを見るので、プロトタイプ上の値（toString 等）は拾わない。
function getValueAtPath(
  root: Record<string, unknown>,
  path: ReadonlyArray<string | number>,
): unknown {
  let current: unknown = root;
  for (const part of path) {
    if (typeof part === 'number') {
      if (!Array.isArray(current) || part < 0 || part >= current.length) {
        return undefined;
      }
      current = current[part];
      continue;
    }
    if (!isRecord(current) || !hasOwn(current, part)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function deleteAtPath(
  root: Record<string, unknown>,
  path: ReadonlyArray<string | number>,
): boolean {
  if (path.length === 0) {
    return false;
  }

  const parent = getValueAtPath(root, path.slice(0, -1));
  const key = path[path.length - 1];

  if (typeof key === 'number') {
    if (!Array.isArray(parent) || key < 0 || key >= parent.length) {
      return false;
    }
    // 【補足】配列要素を消すと後続の添字がずれるため、hooks 配列の場合は削除を記録し、
    // 後で originalHookSettingsPath() が元の添字を復元できるようにする（resource パッケージ側）。
    rememberHookArrayRemoval(parent, key, path);
    parent.splice(key, 1);
    return true;
  }

  if (!isRecord(parent) || !hasOwn(parent, key)) {
    return false;
  }
  delete parent[key];
  return true;
}

// Settings come from JSON, so issue paths never contain symbol keys.
// 設定は JSON から読み込むため、検証エラーのパスに Symbol キーは含まれない。
function settingsIssuePath(issue: ZodIssue): Array<string | number> {
  return issue.path.map((part) =>
    typeof part === 'symbol' ? String(part) : part,
  );
}

function isMissingRequiredIssue(
  settings: Record<string, unknown>,
  issue: ZodIssue,
): boolean {
  // A missing enum field is reported as invalid_value, not invalid_type.
  // 必須の列挙フィールドがない場合は、invalid_type ではなく invalid_value として報告される。
  return (
    (issue.code === 'invalid_type' || issue.code === 'invalid_value') &&
    getValueAtPath(settings, settingsIssuePath(issue)) === undefined
  );
}

// 【補足】検証エラー 1 件に対して「どこを削除すれば回復できるか」を決める。
// - パスに配列の添字が含まれる → その配列要素ごと削除（例: hooks.x[0].command が不正なら hooks.x[0]）
// - 必須項目の欠落 → 親オブジェクトごと削除
// - それ以外 → エラーの値そのものを削除
function getDeletionPathForIssue(
  settings: Record<string, unknown>,
  issue: ZodIssue,
): Array<string | number> | undefined {
  const path = settingsIssuePath(issue);
  if (path.length === 0) {
    return undefined;
  }

  const firstArrayIndex = path.findIndex((part) => typeof part === 'number');
  if (firstArrayIndex >= 0) {
    return path.slice(0, firstArrayIndex + 1);
  }

  if (isMissingRequiredIssue(settings, issue) && path.length > 1) {
    return path.slice(0, -1);
  }

  return path;
}

function removeUnrecognizedKeysForIssue(
  settings: Record<string, unknown>,
  issue: ZodIssue,
): { changed: boolean; path: string } {
  if (issue.code !== 'unrecognized_keys') {
    return {
      changed: false,
      path: formatSettingsIssuePath(settingsIssuePath(issue)),
    };
  }

  const target = getValueAtPath(settings, settingsIssuePath(issue));
  if (!isRecord(target)) {
    return {
      changed: false,
      path: formatSettingsIssuePath(settingsIssuePath(issue)),
    };
  }

  let changed = false;
  for (const key of issue.keys) {
    if (hasOwn(target, key)) {
      delete target[key];
      changed = true;
    }
  }

  const issuePath = formatSettingsIssuePath(settingsIssuePath(issue));
  return {
    changed,
    path: issue.keys.length === 1 ? `${issuePath}.${issue.keys[0]}` : issuePath,
  };
}

function pruneRecoverableSettingsIssue(
  settings: Record<string, unknown>,
  issue: ZodIssue,
): { changed: boolean; path: string } {
  const issuePath = formatSettingsIssuePath(settingsIssuePath(issue));
  const ui = settings['ui'];
  if (issuePath === 'ui.language' && isRecord(ui)) {
    // Keep the invalid value in originalSettings, but use the required English
    // fallback in the sanitized runtime view.
    // originalSettings には無効な値を保持し、実行時の検証済みビューでは
    // 指定どおり英語にフォールバックする。
    ui['language'] = 'en';
    return { changed: true, path: issuePath };
  }

  const unrecognized = removeUnrecognizedKeysForIssue(settings, issue);
  if (unrecognized.changed) {
    return unrecognized;
  }

  const deletionPath = getDeletionPathForIssue(settings, issue);
  if (!deletionPath) {
    return {
      changed: false,
      path: formatSettingsIssuePath(settingsIssuePath(issue)),
    };
  }

  return {
    changed: deleteAtPath(settings, deletionPath),
    path: formatSettingsIssuePath(deletionPath),
  };
}

// 【補足】ルート自体の型エラー（パスが空）は削除で回復できないので対象外にする。
function isRecoverableSettingsIssue(issue: ZodIssue): boolean {
  const root = issue.path[0];
  return typeof root === 'string';
}

// 【補足】回復可能な検証エラーを 1 件ずつ取り除きながら再検証するループ。
// 1. 検証して成功ならそのまま返す
// 2. 最初の回復可能な issue を 1 件だけ削除し（break）、もう一度検証する
//    （1 件消すと他の issue の位置や有無が変わり得るので、毎回検証し直す）
// 3. 何も削除できなくなったら、残ったエラーを含む検証結果を返す
// ignoredIssues は利用者に警告として表示される（settings.ts の loadSettingsFile 参照）。
export function sanitizeRecoverableSettingsValidationIssues(
  settings: Record<string, unknown>,
  validate: typeof validateSettings = validateSettings,
): RecoverableSettingsValidationResult {
  const ignoredIssues: IgnoredSettingsValidationIssue[] = [];
  const seenWarnings = new Set<string>();

  for (
    let pass = 0;
    pass < MAX_RECOVERABLE_SETTINGS_VALIDATION_PASSES;
    pass++
  ) {
    const validationResult = validate(settings);
    if (validationResult.success || !validationResult.error) {
      return { ignoredIssues, validationResult };
    }

    let changed = false;
    for (const issue of validationResult.error.issues) {
      if (!isRecoverableSettingsIssue(issue)) {
        continue;
      }

      // Capture before pruning: this pass may remove the group itself.
      // この処理でグループ自体を消す場合があるので、取り除く前に情報を保存する。
      const originalPath = originalHookSettingsPath(
        settings,
        settingsIssuePath(issue),
      );
      const pruned = pruneRecoverableSettingsIssue(settings, issue);
      if (!pruned.changed) {
        continue;
      }

      changed = true;
      const issuePath = formatSettingsIssuePath(originalPath);
      const warningKey = `${issuePath}:${issue.message}:${pruned.path}`;
      if (!seenWarnings.has(warningKey)) {
        seenWarnings.add(warningKey);
        ignoredIssues.push({
          path: pruned.path,
          reason: `Ignored invalid setting "${issuePath}": ${issue.message}`,
        });
      }
      break;
    }

    if (!changed) {
      return {
        ignoredIssues,
        validationResult: validate(settings),
      };
    }
  }

  return {
    ignoredIssues,
    validationResult: validate(settings),
  };
}

// 【補足】mcpServers の各エントリを 1 件ずつ単独で検証し、不正なものだけ削除する。
// 成功時は Zod が整形した値（MCPServerConfig は未宣言フィールドを strip 済み）で置き換える。
// 1 つの MCP サーバー定義の誤りで他のサーバーや設定全体が使えなくなるのを防ぐ。
export function skipInvalidMcpServerConfigs(
  settings: Record<string, unknown>,
  validate: typeof validateSettings = validateSettings,
): SkippedMcpServerConfig[] {
  const skipped: SkippedMcpServerConfig[] = [];
  const servers = settings['mcpServers'];
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    return skipped;
  }

  const serverMap = servers as Record<string, unknown>;
  for (const [name, raw] of Object.entries(serverMap)) {
    const result = validate({ mcpServers: { [name]: raw } });
    if (result.success) {
      const parsedSettings = result.data as {
        mcpServers?: Record<string, unknown>;
      };
      const parsedServer = parsedSettings.mcpServers?.[name];
      if (parsedServer !== undefined) {
        serverMap[name] = parsedServer;
      }
      continue;
    }

    if (!result.error) continue;

    delete serverMap[name];
    skipped.push({
      serverName: name,
      reason: formatMcpValidationReason(name, result.error),
    });
  }

  return skipped;
}
