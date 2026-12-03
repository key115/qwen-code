/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import stripJsonComments from 'strip-json-comments';
import type { FlagSettingsInput } from '../../config/settings.js';

// 【補足】このファイルの役割: デーモン（常駐ホスト）が管理する各セッションの `--settings`
// 引数を解釈する。値は「JSON オブジェクトの文字列」か「設定ファイルのパス」のどちらか。
// 呼び出し元: packages/harness/cli/src/thread-manager/thread-session/threadSession.ts。

/**
 * flag settings 的产品错误。文案是 wire 契约的一部分（宿主会把它编进错误帧），
 * 与源实现的 stderr 文案保持同义，但**不带** ANSI 颜色与 `Error:` 前缀——那是终端渲染，
 * 不是协议内容。
 *
 * 日本語
 * flag settings（--settings 引数）に関する製品エラー。メッセージ文言は通信（wire）契約の
 * 一部で、ホストがエラーフレームに埋め込む。元の実装が stderr に出す文言と同じ意味に
 * 保つが、ANSI カラーや `Error:` 接頭辞は**付けない**。それらは端末上の表示の問題であり、
 * プロトコルの内容ではないため。
 * 【補足】中身の無いサブクラスだが、instanceof で「--settings 由来のエラー」を
 * 区別するために用意している。
 */
export class SessionFlagSettingsError extends Error {}

/**
 * Parse the current session's --settings value. Paths are relative to the
 * session cwd, and the host reports parse failures as session errors.
 */
// 現在のセッションの --settings 値を解析する。相対パスの基準はそのセッションの
// 作業ディレクトリで、解析に失敗するとホストがセッションエラーとして報告する。
export function resolveSessionFlagSettings(
  flagValue: string,
  cwd: string,
): FlagSettingsInput {
  // 【補足】判定手順:
  // 1. `{` で始まり `}` で終わるなら JSON とみなし、コメントを除去（strip-json-comments）して解析。
  //    配列や null などオブジェクト以外はエラー。解析結果のオブジェクトを返す。
  // 2. それ以外はファイルパスとみなし、cwd 基準で絶対パス化して存在と読み取り可否を確認する。
  //    中身は読み捨て（ここでは検証のみ）で、パス文字列を返す。中身の読み込みは呼び出し側。
  const trimmed = flagValue.trim();
  const looksLikeJson = trimmed.startsWith('{') && trimmed.endsWith('}');
  if (looksLikeJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripJsonComments(trimmed));
    } catch (e) {
      throw new SessionFlagSettingsError(
        `Invalid JSON provided to --settings: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new SessionFlagSettingsError(
        '--settings JSON must be an object literal',
      );
    }
    return parsed as Record<string, unknown>;
  }
  const resolvedPath = path.isAbsolute(trimmed)
    ? trimmed
    : path.resolve(cwd, trimmed);
  if (!fs.existsSync(resolvedPath)) {
    throw new SessionFlagSettingsError(
      `Settings file not found: ${resolvedPath}`,
    );
  }
  try {
    fs.readFileSync(resolvedPath, 'utf8');
  } catch (e) {
    throw new SessionFlagSettingsError(
      `Cannot read settings file ${resolvedPath}: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  return resolvedPath;
}
