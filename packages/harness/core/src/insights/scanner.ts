/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { getTranscriptProjectDir } from '../services/transcript-paths.js';
import { TranscriptRepository } from '../services/transcript/repository.js';
import {
  isHiddenUserMessageInDefaultHistory,
  getRealUserPromptText,
  getUserPromptFallbackText,
} from '../protocol/transcript/message-utils.js';
import type { Message } from '../protocol/transcript/message.js';
import { readCache, writeCache, isCacheFresh } from './cache.js';
import type { SessionMeta } from './types.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: /insights パイプラインの Phase 1。
// 現在のプロジェクト（cwd）に対応するトランスクリプト保存ディレクトリ
// （services/transcript-paths.ts の getTranscriptProjectDir()）にある `<sessionId>.jsonl` を列挙し、
// 対象期間内のセッションについて SessionMeta（件数・開始時刻・最初の発言など）を作る。
// 作った SessionMeta は cache.ts で meta キャッシュに保存し、ファイルが更新されていなければ再利用する。
// pipeline.ts の generateInsights() から呼ばれる。
export interface ScanOptions {
  config: Config;
  cwd: string;
  lookbackDays: number;
  abortSignal: AbortSignal;
}

/**
 * Scans the current project's transcript directory and loads session metadata.
 * Results are cached; stale entries are refreshed automatically.
 *
 * 日本語
 * 現在のプロジェクトのトランスクリプトディレクトリを走査し、セッションのメタデータを読み込む。
 * 結果はキャッシュされ、古くなったエントリは自動的に更新される。
 *
 * 【補足】処理の流れ:
 *   1. ディレクトリ内の `.jsonl` を列挙（ディレクトリが無ければ空配列 = セッションなし）
 *   2. 各ファイルの mtime が lookbackDays より古ければスキップ
 *   3. meta キャッシュが mtime 以降に作られていればそれを使う
 *   4. 無ければトランスクリプトを読み込んで SessionMeta を作り、キャッシュに書く
 *   5. 最後に更新日時の新しい順に並べて返す
 * 1 ファイルの読み込み失敗はデバッグログに残すだけで、全体の処理は続行する。
 */
export async function scanProjectSessions(
  options: ScanOptions,
): Promise<SessionMeta[]> {
  const { cwd, lookbackDays, abortSignal } = options;

  const projectDir = getTranscriptProjectDir(cwd);

  let fileNames: string[];
  try {
    fileNames = await fs.readdir(projectDir);
  } catch (error) {
    // 【補足】ENOENT = ファイル/ディレクトリが存在しない。まだ一度もセッションを記録していない
    // プロジェクトでは正常なケースなので、エラーにせず空配列を返す。
    // `'code' in error` はプロパティの存在で型を絞り込む型ガード（type guard）。
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  const jsonlFiles = fileNames.filter((f) => f.endsWith('.jsonl'));
  if (jsonlFiles.length === 0) {
    return [];
  }

  const cutoffTime = Date.now() - lookbackDays * 24 * 60 * 60 * 1000;

  const results: SessionMeta[] = [];

  for (const fileName of jsonlFiles) {
    if (abortSignal.aborted) {
      break;
    }

    const filePath = path.join(projectDir, fileName);
    const sessionId = path.basename(fileName, '.jsonl');

    try {
      const stat = await fs.stat(filePath);
      const lastUpdated = stat.mtime.getTime();

      // Skip sessions older than the lookback window
      // 対象期間（lookback window）より古いセッションはスキップする
      if (lastUpdated < cutoffTime) {
        continue;
      }

      // Check cache freshness
      // キャッシュが新しいか（ファイル更新後に作られたか）を確認する
      const cacheKey = sessionId;
      const cacheFresh = await isCacheFresh('meta', cacheKey, lastUpdated);
      if (cacheFresh) {
        const cached = await readCache<SessionMeta>('meta', cacheKey);
        if (cached) {
          results.push(cached);
          continue;
        }
      }

      // Cache miss — load transcript metadata
      // キャッシュミス — トランスクリプトからメタデータを読み込む
      const meta = await loadSessionMeta(sessionId, filePath, cwd, lastUpdated);
      if (meta) {
        await writeCache('meta', cacheKey, meta);
        results.push(meta);
      }
    } catch (err) {
      runLogger.debug(
        `[insights/scanner] Failed to process "${fileName}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Sort by lastUpdated descending (most recent first)
  // lastUpdated の降順（新しい順）に並べる
  // 【補足】pipeline.ts は先頭から最大 50 件だけを LLM 解析するため、この並び順が対象選択に影響する。
  results.sort((a, b) => b.lastUpdated - a.lastUpdated);

  return results;
}

// 【補足】1 つのトランスクリプトファイルを読み込み、SessionMeta を組み立てる。
// 次の場合は null（＝集計対象外）を返す:
//   - メッセージが 1 件もない
//   - 実際のユーザー発言が 1 件もない（UI 非表示のメタメッセージや、
//     コンテキスト圧縮で生成された要約メッセージ isCompactSummary は数えない）
// startTime は最初のメッセージのタイムスタンプ（無ければファイル更新時刻で代用）。
async function loadSessionMeta(
  sessionId: string,
  filePath: string,
  projectRoot: string,
  lastUpdated: number,
): Promise<SessionMeta | null> {
  const loadResult = await new TranscriptRepository().resolveSession(filePath);
  const messages = [...(loadResult?.messages ?? [])];

  if (messages.length === 0) {
    return null;
  }

  const userMessages = messages.filter(
    (m) =>
      m.type === 'user' &&
      !isHiddenUserMessageInDefaultHistory(m) &&
      m.isCompactSummary !== true,
  );

  if (userMessages.length === 0) {
    return null;
  }

  const firstTimestamp = messages[0]?.timestamp;
  const startTime = firstTimestamp
    ? new Date(firstTimestamp).getTime()
    : lastUpdated;

  const firstUserMessage = getFirstUserMessage(messages);

  return {
    id: sessionId,
    projectRoot,
    filePath,
    startTime,
    messageCount: messages.length,
    userMessageCount: userMessages.length,
    lastUpdated,
    displayName: firstUserMessage,
    firstUserMessage,
  };
}

// 【補足】レポートの表示名に使う「最初のユーザー発言」を先頭 200 文字で取り出す。
// 本物のプロンプト（getRealUserPromptText）を優先し、見つからなければ最初に得られた
// 代替テキスト（getUserPromptFallbackText、例: スラッシュコマンドなど【推測】）を使う。
// `fallback ??= x` は fallback が null/undefined のときだけ代入する（最初の 1 件を保持する）。
function getFirstUserMessage(messages: readonly Message[]): string {
  let fallback: string | null = null;

  for (const message of messages) {
    const prompt = getRealUserPromptText(message);
    if (prompt) {
      return prompt.slice(0, 200);
    }
    fallback ??= getUserPromptFallbackText(message);
  }

  return fallback?.slice(0, 200) ?? 'Empty conversation';
}
