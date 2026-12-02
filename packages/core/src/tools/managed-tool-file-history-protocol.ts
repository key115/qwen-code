/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { getMemoryBaseDir } from '../memory/paths.js';
import type { Config } from '../config/config.js';
import { normalizeQwenCustomIgnoreFileNames } from '../utils/qwenIgnoreParser.js';
import { MAX_SNAPSHOTS } from '../services/file-history-limits.js';
import type { SerializedFileHistorySnapshot } from '../services/fileHistoryService.js';
import type { ManagedToolFileHistoryState } from './managed-tool-file-history.js';
import {
  managedToolDigest,
  ManagedToolProtocolError,
} from './managed-tool-protocol.js';

// 【補足】このファイルの役割: Managed Runtime（ツール実行を別プロセス/別ホストのワーカーに委ねる仕組み）
// で、ファイル履歴（./managed-tool-file-history.ts）とツール実行コンテキストをプロセス間でやり取りする
// ための「プロトコル（データ形式）」の定義と、受信データの厳格な検証（parse 関数群）を提供する。
// 外部から届く値は信頼できないため、unknown 型として受け取り、許可されたキー・型・長さ・形式
// （UUID、ISO 時刻、正規化済み絶対パス、".." を含まないパス等）をすべて確認してから型付きの値に変換する。
// 不正なら ./managed-tool-protocol.ts の ManagedToolProtocolError を投げる。
// 主な利用元: packages/cli/src/serve/managed-runtime-provider-protocol.ts（parse 系）、
// packages/cli/src/serve/managed-runtime-provider-worker.ts（captureManagedToolExecutionContext）、
// packages/cli/src/serve/hosted-file-history-protocol.ts、workspace-recovery-session.ts（parseManagedToolFileHistoryState）、
// ./managed-tool-runtime.ts（ManagedToolFileHistoryClient 型）。

// 【補足】ファイル履歴関連メッセージの JSON サイズ上限（8 MiB）。managedToolDigest() に渡して検査する。
export const MANAGED_TOOL_FILE_HISTORY_MAX_BYTES = 8 * 1024 * 1024;

// 【補足】ツールを実行するワーカー側で、呼び出し元セッションと同じ条件を再現するための設定の写し。
// ワークスペースディレクトリ、メモリ保存先、LS ツールの有効/無効、grep の ripgrep 利用設定、
// ツール出力の文字数/行数上限（null は無制限）、ignore ファイルの扱いを含む。
export interface ManagedToolExecutionContext {
  workspaceDirectories: string[];
  memoryBaseDir: string;
  lsToolEnabled: boolean;
  grepOptions?: {
    useRipgrep: boolean;
    useBuiltinRipgrep: boolean;
  };
  outputLimits?: {
    chars: number | null;
    lines: number | null;
    charsExplicit: boolean;
  };
  fileFilteringOptions: {
    respectGitIgnore: boolean;
    respectQwenIgnore: boolean;
    customIgnoreFiles: string[];
  };
}

// 【補足】現在の Config から ManagedToolExecutionContext を作る（シリアライズ可能な値だけを取り出す）。
// Infinity は JSON で表せないため、出力上限は encodeOutputLimit() で null に変換する。
// 呼び出し元: packages/cli/src/serve/managed-runtime-provider-worker.ts（ダイジェスト計算に使う）。
export function captureManagedToolExecutionContext(
  config: Config,
): ManagedToolExecutionContext {
  const filtering = config.getFileFilteringOptions();
  return {
    workspaceDirectories: [...config.getWorkspaceContext().getDirectories()],
    memoryBaseDir: getMemoryBaseDir(),
    lsToolEnabled: config.isLsToolEnabled(),
    grepOptions: {
      useRipgrep: config.getUseRipgrep(),
      useBuiltinRipgrep: config.getUseBuiltinRipgrep(),
    },
    outputLimits: {
      chars: encodeOutputLimit(config.getTruncateToolOutputThreshold()),
      lines: encodeOutputLimit(config.getTruncateToolOutputLines()),
      charsExplicit: config.isTruncateToolOutputThresholdExplicit(),
    },
    fileFilteringOptions: {
      respectGitIgnore: filtering.respectGitIgnore,
      respectQwenIgnore: filtering.respectQwenIgnore,
      customIgnoreFiles: normalizeQwenCustomIgnoreFileNames(
        filtering.customIgnoreFiles,
      ),
    },
  };
}

// 【補足】ファイル履歴をワーカーに「結びつける（bind）」ときに渡す情報。
// 履歴の持ち主セッション ID とランタイム側セッション ID（どちらも UUID）、実行時の作業ディレクトリ
// （正規化済み絶対パス）、任意の実行コンテキスト、復元するスナップショット列。
export interface ManagedToolFileHistoryBinding {
  ownerSessionId: string;
  ownerRuntimeSessionId: string;
  executionCwd: string;
  executionContext?: ManagedToolExecutionContext;
  snapshots: SerializedFileHistorySnapshot[];
}

// 【補足】ファイル履歴を遠隔で操作するクライアントのインターフェース（./managed-tool-runtime.ts で使用）。
// bind: 履歴をセッションに結びつける / checkpoint: プロンプト開始時のスナップショット作成 /
// snapshot: 現在状態の取得。いずれも更新後の ManagedToolFileHistoryState を返す。
export interface ManagedToolFileHistoryClient {
  bind(
    binding: ManagedToolFileHistoryBinding,
  ): Promise<ManagedToolFileHistoryState>;
  checkpoint(promptId: string): Promise<ManagedToolFileHistoryState>;
  snapshot(): Promise<ManagedToolFileHistoryState>;
}

// 【補足】以下は検証用の小さなヘルパー群。いずれも不正なら ManagedToolProtocolError を投げ、
// 正しければ型を絞り込んだ値を返す（unknown → 具体的な型への変換。Java のキャスト前の instanceof 検査に相当）。
// record: 配列でないオブジェクトであること、keys 指定時はそれ以外のキーを持たないこと（未知キーの拒否）。
function record(
  value: unknown,
  keys?: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ManagedToolProtocolError();
  const result = value as Record<string, unknown>;
  if (keys && Object.keys(result).some((key) => !keys.includes(key)))
    throw new ManagedToolProtocolError();
  return result;
}

// 【補足】text: 空でなく、limit 文字以下で、NUL 文字（\0）を含まない文字列であること。
// NUL はファイルパスの切り詰め攻撃などに使われうるため拒否する。
function text(value: unknown, limit: number): string {
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.length > limit ||
    value.includes('\0')
  )
    throw new ManagedToolProtocolError();
  return value;
}

// 【補足】uuid: 小文字 16 進のバージョン 1〜5・RFC 4122 バリアントの UUID 形式であること。
function uuid(value: unknown): string {
  const result = text(value, 256);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      result,
    )
  )
    throw new ManagedToolProtocolError();
  return result;
}

// 【補足】integer: 0 以上の安全な整数（Number.MAX_SAFE_INTEGER 以下）であること。
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new ManagedToolProtocolError();
  return value;
}

// 【補足】timestamp: Date.toISOString() の出力と完全一致する正規の ISO 8601 文字列であること
// （例: "2026-01-01T00:00:00.000Z"）。表記揺れを許さないことで比較・ダイジェストを安定させる。
function timestamp(value: unknown): string {
  const result = text(value, 32);
  const date = new Date(result);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== result)
    throw new ManagedToolProtocolError();
  return result;
}

// 【補足】プロンプト ID の検証（128 文字以下の非空文字列）。CLI 側のプロトコル解析からも使われる。
export function parseManagedToolFileHistoryPromptId(value: unknown): string {
  return text(value, 128);
}

// 【補足】スナップショット配列の検証。手順:
//   1. 配列であり、件数が MAX_SNAPSHOTS 以下であること。
//   2. 各要素は promptId / timestamp / trackedFileBackups だけを持ち、promptId は重複しないこと。
//   3. trackedFileBackups の各キー（追跡ファイルパス）は ".." 要素を含まないこと（パストラバーサル防止）。
//   4. 各バックアップの backupFileName は null（＝バックアップ時点でファイルが存在しなかった）か、
//      区切り文字を含まない単一のファイル名であること（"." や ".." も不可）。
//   5. failed は存在するなら boolean であること。
function snapshots(value: unknown): SerializedFileHistorySnapshot[] {
  if (!Array.isArray(value) || value.length > MAX_SNAPSHOTS)
    throw new ManagedToolProtocolError();
  const prompts = new Set<string>();
  return value.map((item) => {
    const snapshot = record(item, [
      'promptId',
      'timestamp',
      'trackedFileBackups',
    ]);
    const promptId = parseManagedToolFileHistoryPromptId(snapshot['promptId']);
    if (prompts.has(promptId)) throw new ManagedToolProtocolError();
    prompts.add(promptId);
    return {
      promptId,
      timestamp: timestamp(snapshot['timestamp']),
      trackedFileBackups: Object.fromEntries(
        Object.entries(record(snapshot['trackedFileBackups'])).map(
          ([filePath, value]) => {
            text(filePath, 4096);
            if (filePath.split(/[/\\]/).includes('..'))
              throw new ManagedToolProtocolError();
            const backup = record(value, [
              'backupFileName',
              'version',
              'backupTime',
              'failed',
            ]);
            const backupFileName =
              backup['backupFileName'] === null
                ? null
                : text(backup['backupFileName'], 256);
            if (
              backupFileName !== null &&
              (backupFileName === '.' ||
                backupFileName === '..' ||
                /[/\\]/.test(backupFileName))
            )
              throw new ManagedToolProtocolError();
            if ('failed' in backup && typeof backup['failed'] !== 'boolean')
              throw new ManagedToolProtocolError();
            return [
              filePath,
              {
                backupFileName,
                version: integer(backup['version']),
                backupTime: timestamp(backup['backupTime']),
                ...('failed' in backup
                  ? { failed: backup['failed'] as boolean }
                  : {}),
              },
            ];
          },
        ),
      ),
    };
  });
}

// 【補足】absolutePath: 絶対パスで、かつ path.normalize() しても変わらない（"a/../b" や重複区切りを含まない）こと。
function absolutePath(value: unknown): string {
  const result = text(value, 4096);
  if (!path.isAbsolute(result) || path.normalize(result) !== result)
    throw new ManagedToolProtocolError();
  return result;
}

// 【補足】出力上限のエンコード: 無制限（Infinity）は JSON で表せないため null にする。
function encodeOutputLimit(value: number): number | null {
  return value === Number.POSITIVE_INFINITY ? null : value;
}

// 【補足】出力上限のデコード兼検証: null（無制限）または正の有限数であること。
function outputLimit(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw new ManagedToolProtocolError();
  return value;
}

// 【補足】grepOptions / outputLimits の検証。戻り値型 `ManagedToolExecutionContext['grepOptions']` は
// インデックスアクセス型で、インターフェースの該当プロパティの型をそのまま参照する書き方。
function grepOptions(
  value: unknown,
): ManagedToolExecutionContext['grepOptions'] {
  const input = record(value, ['useRipgrep', 'useBuiltinRipgrep']);
  if (
    typeof input['useRipgrep'] !== 'boolean' ||
    typeof input['useBuiltinRipgrep'] !== 'boolean'
  )
    throw new ManagedToolProtocolError();
  return {
    useRipgrep: input['useRipgrep'],
    useBuiltinRipgrep: input['useBuiltinRipgrep'],
  };
}

function outputLimits(
  value: unknown,
): ManagedToolExecutionContext['outputLimits'] {
  const input = record(value, ['chars', 'lines', 'charsExplicit']);
  if (typeof input['charsExplicit'] !== 'boolean')
    throw new ManagedToolProtocolError();
  return {
    chars: outputLimit(input['chars']),
    lines: outputLimit(input['lines']),
    charsExplicit: input['charsExplicit'],
  };
}

// 【補足】実行コンテキストの検証。ワークスペースディレクトリは正規化済み絶対パスで重複なし、
// customIgnoreFiles は normalizeQwenCustomIgnoreFileNames() を通しても変わらない正規形であること
// （送信側の captureManagedToolExecutionContext() と同じ正規化を要求し、表現の揺れを防ぐ）。
// grepOptions / outputLimits は旧バージョンとの互換のため省略可能（存在するときだけ検証して含める）。
function executionContext(value: unknown): ManagedToolExecutionContext {
  const input = record(value, [
    'workspaceDirectories',
    'memoryBaseDir',
    'fileFilteringOptions',
    'lsToolEnabled',
    'grepOptions',
    'outputLimits',
  ]);
  const filtering = record(input['fileFilteringOptions'], [
    'respectGitIgnore',
    'respectQwenIgnore',
    'customIgnoreFiles',
  ]);
  if (
    !Array.isArray(input['workspaceDirectories']) ||
    !Array.isArray(filtering['customIgnoreFiles']) ||
    typeof filtering['respectGitIgnore'] !== 'boolean' ||
    typeof filtering['respectQwenIgnore'] !== 'boolean' ||
    typeof input['lsToolEnabled'] !== 'boolean'
  )
    throw new ManagedToolProtocolError();
  const directories = input['workspaceDirectories'].map(absolutePath);
  if (new Set(directories).size !== directories.length)
    throw new ManagedToolProtocolError();
  const customIgnoreFiles = filtering['customIgnoreFiles'].map((value) =>
    text(value, 4096),
  );
  if (
    JSON.stringify(normalizeQwenCustomIgnoreFileNames(customIgnoreFiles)) !==
    JSON.stringify(customIgnoreFiles)
  )
    throw new ManagedToolProtocolError();
  return {
    workspaceDirectories: directories,
    memoryBaseDir: absolutePath(input['memoryBaseDir']),
    lsToolEnabled: input['lsToolEnabled'],
    ...('grepOptions' in input
      ? { grepOptions: grepOptions(input['grepOptions']) }
      : {}),
    ...('outputLimits' in input
      ? { outputLimits: outputLimits(input['outputLimits']) }
      : {}),
    fileFilteringOptions: {
      respectGitIgnore: filtering['respectGitIgnore'],
      respectQwenIgnore: filtering['respectQwenIgnore'],
      customIgnoreFiles,
    },
  };
}

// 【補足】bind 要求のペイロードを検証して ManagedToolFileHistoryBinding に変換する。
// 最初に managedToolDigest() でサイズ上限（8 MiB）と JSON として扱えることを確認する（戻り値のダイジェストは使わない）。
// 呼び出し元: packages/cli/src/serve/managed-runtime-provider-protocol.ts。
export function parseManagedToolFileHistoryBinding(
  value: unknown,
): ManagedToolFileHistoryBinding {
  managedToolDigest(value, MANAGED_TOOL_FILE_HISTORY_MAX_BYTES);
  const input = record(value, [
    'ownerSessionId',
    'ownerRuntimeSessionId',
    'executionCwd',
    'executionContext',
    'snapshots',
  ]);
  const executionCwd = text(input['executionCwd'], 4096);
  if (
    !path.isAbsolute(executionCwd) ||
    path.normalize(executionCwd) !== executionCwd
  )
    throw new ManagedToolProtocolError();
  return {
    ownerSessionId: uuid(input['ownerSessionId']),
    ownerRuntimeSessionId: uuid(input['ownerRuntimeSessionId']),
    executionCwd,
    ...('executionContext' in input
      ? { executionContext: executionContext(input['executionContext']) }
      : {}),
    snapshots: snapshots(input['snapshots']),
  };
}

// 【補足】ファイル履歴の状態（ManagedToolFileHistoryState）を検証して取り込む。
// ワーカーからの応答や、復旧時に永続化データから読み戻した状態の検証に使われる
// （packages/cli/src/serve/workspace-recovery-session.ts、hosted-file-history-protocol.ts など）。
export function parseManagedToolFileHistoryState(
  value: unknown,
): ManagedToolFileHistoryState {
  managedToolDigest(value, MANAGED_TOOL_FILE_HISTORY_MAX_BYTES);
  const input = record(value, ['ownerSessionId', 'revision', 'snapshots']);
  return {
    ownerSessionId: uuid(input['ownerSessionId']),
    revision: integer(input['revision']),
    snapshots: snapshots(input['snapshots']),
  };
}
