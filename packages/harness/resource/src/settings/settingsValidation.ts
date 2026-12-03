/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings.json を読み込んだ直後の「互換変換」と「Zod スキーマ検証の
// 部分的な回復」を行う。設定ファイルに 1 か所間違いがあるだけで設定全体が無効になると不便なので、
// 回復できる誤り（不明なキー、型違いの値など）は該当箇所だけ取り除いて警告にし、残りは生かす。
// 主な呼び出し元: settingsService.ts の SettingsService.validateFile()。そこでは次の順に呼ばれる:
//   1. normalizeLegacySettingsShape()  … 旧形式を新形式へ変換
//   2. skipInvalidMcpServerConfigs()   … 不正な MCP サーバー定義を 1 件ずつ除外
//   3. sanitizeRecoverableSettingsValidationIssues() … 残りの検証エラーを可能な範囲で取り除く
// 戻り値の警告（reason）は SettingsError として LoadedSettings.errors に積まれ、利用者に表示される。
import {
  originalHookSettingsPath,
  rememberHookArrayRemoval,
} from './hookSettingsProvenance.js';
import type { ZodError, ZodIssue } from 'zod';
import type { ZodType } from 'zod';

// 【補足】互換変換を 1 件行った記録（どのパスを、元はどの型から変換したか）。
export interface SettingsCompatibilityChange {
  path: string;
  oldType: string;
  action: 'converted';
}

// 【補足】`value is string` は型ガード（type guard）。true を返すと、呼び出し側の if ブロック内で
// value が string 型として扱われる（Java の instanceof 後のキャストを型システムが自動で行うイメージ）。
function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/**
 * Normalize settings shapes that older CLI versions accepted before
 * validating against the current schema.
 */
// 旧版の CLI が受け付けていた設定の構造を、
// 現行スキーマで検証する前に正規化する。
// 【補足】例: 旧形式 `"model": "qwen-max"` を新形式 `"model": { "name": "qwen-max" }` に変換する。
// 引数のオブジェクトをその場で書き換え（破壊的変更）、行った変換の一覧を返す。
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

// 【補足】検証に失敗して読み飛ばした MCP サーバー設定（名前と理由）。
export interface SkippedMcpServerConfig {
  serverName: string;
  reason: string;
}

// 【補足】回復処理で取り除いた設定項目（取り除いたパスと警告メッセージ）。
export interface IgnoredSettingsValidationIssue {
  path: string;
  reason: string;
}

// 【補足】回復処理の結果。validationResult は最後に実行した Zod の safeParse() の結果で、
// success が false のままなら回復できない誤りが残っている（呼び出し側でファイルごと拒否するか判断する）。
// `ReturnType<ZodType['safeParse']>` は「safeParse メソッドの戻り値の型」を取り出す型演算。
export interface RecoverableSettingsValidationResult {
  ignoredIssues: IgnoredSettingsValidationIssue[];
  validationResult: ReturnType<ZodType['safeParse']>;
}

// 【補足】回復ループの上限回数。1 回のパスで 1 件ずつ取り除いて再検証するため、
// 誤りが非常に多い場合や除去しても収束しない場合に無限ループしないよう打ち切る。
const MAX_RECOVERABLE_SETTINGS_VALIDATION_PASSES = 20;

// 【補足】MCP サーバー 1 件分の Zod エラーを、利用者向けの 1 行メッセージに整形する。
// issue.path は ['mcpServers', '<サーバー名>', 'args', 0] のような形なので、先頭 2 要素を落として
// サーバー内の相対パス（例: "args[0]"）にする。エラーは最大 3 件まで表示し、残りは件数だけ示す。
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

// 【補足】['hooks', 'PreToolUse', 0, 'command'] → "hooks.PreToolUse[0].command" のように
// パス配列を表示用の文字列にする。空配列なら "(root)"。
function formatSettingsIssuePath(path: ReadonlyArray<string | number>): string {
  const rendered = path.reduce<string>((acc, part) => {
    if (typeof part === 'number') {
      return `${acc}[${part}]`;
    }
    return acc ? `${acc}.${part}` : part;
  }, '');
  return rendered || '(root)';
}

// 【補足】パス配列をたどって値を取り出す。途中で存在しない・型が合わない場合は undefined。
// hasOwn で自身のプロパティだけを見るのは、プロトタイプ（継承元）のプロパティを誤って拾わないため。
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

// 【補足】パスが指す要素を削除する。配列要素なら splice で詰め、オブジェクトならキーを delete する。
// 配列の場合は詰める前に rememberHookArrayRemoval() で元の添字を記録しておく
// （hooks 配列で要素が詰まっても、警告メッセージには元ファイル上の添字を表示するため）。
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

// 【補足】「必須フィールドが存在しない」ことによるエラーかどうか（値が undefined で型エラー）。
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
//   1. パスに配列の添字が含まれる → 最初の添字の要素ごと削除（例: hooks.X[2].command が不正なら hooks.X[2] を削除）
//   2. 必須フィールドが欠けている → 親オブジェクトごと削除（欠けたものは削除できないため）
//   3. それ以外 → エラーのパスそのものを削除
// ルート（パスが空）は削除できないので undefined を返す。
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

// 【補足】Zod の unrecognized_keys エラー（スキーマにないキーがある。strict なオブジェクトで発生）
// の場合だけ、その不明キーを削除する。それ以外のエラーでは changed: false を返し、
// 呼び出し元 pruneRecoverableSettingsIssue() が別の方法を試す。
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

// 【補足】検証エラー 1 件を回復する。優先順位は次のとおり:
//   1. ui.language が不正 → 削除せず 'en' に置き換え
//   2. 不明キーのエラー → そのキーだけ削除
//   3. それ以外 → getDeletionPathForIssue() が決めた位置を削除
// 戻り値の path は警告に表示する「取り除いた場所」。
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

// 【補足】ルート直下のキー配下で起きたエラーだけを回復対象にする。パスが空（設定全体が
// オブジェクトでない等）の場合は回復のしようがないので対象外。
function isRecoverableSettingsIssue(issue: ZodIssue): boolean {
  const root = issue.path[0];
  return typeof root === 'string';
}

// 【補足】回復可能な検証エラーを取り除きながら再検証を繰り返す。手順:
//   1. schema.safeParse(settings) で検証。成功すれば終了
//   2. エラーのうち回復可能な最初の 1 件を pruneRecoverableSettingsIssue() で取り除く
//      （1 件ずつにするのは、1 か所の削除で他のエラーのパスがずれたり消えたりするため）
//   3. 警告を ignoredIssues に追加（同じ内容の警告は seenWarnings で重複排除）
//   4. 何も取り除けなかった、または上限回数に達したら、その時点の検証結果を返す
// settings は引数のオブジェクトをその場で書き換える。呼び出し側（validateFile）は
// 事前に originalSettings として structuredClone で複製を取ってある。
export function sanitizeRecoverableSettingsValidationIssues(
  settings: Record<string, unknown>,
  schema: ZodType,
): RecoverableSettingsValidationResult {
  const ignoredIssues: IgnoredSettingsValidationIssue[] = [];
  const seenWarnings = new Set<string>();

  for (
    let pass = 0;
    pass < MAX_RECOVERABLE_SETTINGS_VALIDATION_PASSES;
    pass++
  ) {
    const validationResult = schema.safeParse(settings);
    if (validationResult.success || !validationResult.error) {
      return { ignoredIssues, validationResult };
    }

    let changed = false;
    for (const issue of validationResult.error.issues) {
      if (!isRecoverableSettingsIssue(issue)) {
        continue;
      }

      // 【補足】過去のパスで hooks 配列の要素を削除していると添字がずれているので、
      // 警告には元ファイル上のパスを表示できるよう、削除前に元のパスへ変換しておく。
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
      // 【補足】1 件取り除いたら残りのエラーは見ずに再検証へ戻る（上記手順 2 の理由）。
      break;
    }

    if (!changed) {
      return {
        ignoredIssues,
        validationResult: schema.safeParse(settings),
      };
    }
  }

  return {
    ignoredIssues,
    validationResult: schema.safeParse(settings),
  };
}

// 【補足】mcpServers の各エントリを 1 件ずつ単独で検証し、不正なサーバー定義だけを削除する。
// 1 つの MCP サーバー設定が壊れていても、他のサーバーや設定全体は使えるようにするため。
// 検証に通ったエントリは Zod の解析結果（既定値の補完や型変換を反映したもの）で置き換える。
// 削除したものは SkippedMcpServerConfig として返し、呼び出し側が警告として表示する。
export function skipInvalidMcpServerConfigs(
  settings: Record<string, unknown>,
  schema: ZodType,
): SkippedMcpServerConfig[] {
  const skipped: SkippedMcpServerConfig[] = [];
  const servers = settings['mcpServers'];
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    return skipped;
  }

  const serverMap = servers as Record<string, unknown>;
  for (const [name, raw] of Object.entries(serverMap)) {
    const result = schema.safeParse({ mcpServers: { [name]: raw } });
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
