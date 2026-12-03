/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 既存の transcript（JSONL）ファイルを読み、書き込み側（writer）が
// 追記を再開するために必要な最小限の状態を復元する SessionWriterStateReader の実装。
// 呼び出し元: domain/impl/writer/default-session-transcript-store.ts で、writer を取得する
// （セッション再開・既存ファイルへの追記開始）たびに load() が呼ばれる。
// 復元結果は重複書き込み防止（messageUuids）と、次のメッセージの親 UUID（parentUuid）決定に使われる。
import * as fs from 'node:fs/promises';
import type { SessionWriterStateSnapshot } from '../../domain/impl/writer/session-writer-state.js';
import type { SessionWriterStateReader } from './session-writer-state-reader.js';
import { decodeTranscriptLine } from '../codec/transcript-entry-codec.js';
import { isTranscriptMessageEntry } from '../entry/transcript-entry.js';

/**
 * Reads an existing transcript file to rebuild the writer's in-memory state.
 *
 * This is a deliberately simplified replacement for the legacy full graph
 * resolver: it collects message UUIDs (for deduplication) and the latest
 * metadata values without reconstructing the entire DAG.
 *
 * It returns the raw final message cursor (`mainParentUuid`) and any explicit
 * active-leaf cursor (`activeLeafUuid`) exactly as they appear in the file;
 * the caller (the writer) is responsible for choosing which one to use as the
 * effective parent for subsequent writes.
 *
 * 日本語
 * 既存の transcript ファイルを読み込み、writer のメモリ上の状態を再構築する。
 *
 * これは旧来の「グラフ全体を解決するリゾルバ」を意図的に簡略化した置き換えで、
 * DAG（有向非巡回グラフ。メッセージは parentUuid で親を指す木/分岐構造）全体は組み立てず、
 * メッセージ UUID（重複排除用）と各メタデータの最新値だけを集める。
 *
 * ファイル上の「最後のメッセージのカーソル」（`mainParentUuid`）と、明示的に記録された
 * アクティブ葉（active leaf）カーソル（`activeLeafUuid`）を、ファイルに現れたとおり生のまま返す。
 * 以降の書き込みでどちらを実効的な親として使うかは、呼び出し側（writer）が決める。
 *
 * 【補足】active leaf は、会話を巻き戻して別の分岐から続けた場合などに「今どの枝の先端にいるか」を
 * 示す記録。単純に最後の行のメッセージが現在位置とは限らないため、両方を返している。
 */
export class FileSystemSessionWriterStateReader
  implements SessionWriterStateReader
{
  async load(
    filePath: string,
    sessionId: string,
  ): Promise<SessionWriterStateSnapshot> {
    // 【補足】sessionId はインターフェース互換のために受け取るが、この実装では使わない。
    // `void` 式で参照しておくと「未使用変数」の lint/コンパイルエラーを避けられる。
    void sessionId;
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(filePath);
    } catch (error) {
      // 【補足】ファイルがまだ無い = 新規セッション。空の状態を返し、fileExisted=false で呼び出し側に伝える。
      if (isENOENT(error)) {
        return { messageUuids: [], fileExisted: false };
      }
      throw error;
    }

    const text = buffer.toString('utf8');
    // 【補足】JSONL は 1 行 1 JSON。Windows の改行（\r\n）にも対応して分割する。
    const lines = text.split(/\r?\n/);

    const messageUuids: string[] = [];
    let mainParentUuid: string | null | undefined;
    let customTitle: string | undefined;
    let lastPrompt: string | undefined;
    let tag: string | undefined;
    let workspaceDirectories: string[] | undefined;
    let activeLeafUuid: string | null | undefined;

    for (const line of lines) {
      if (line.length === 0) {
        continue;
      }
      // 【補足】壊れた行（書き込み途中でクラッシュした末尾行など）や未知の行は decode 結果が
      // 'entry' 以外になるので読み飛ばす。1 行の破損でセッション全体を読めなくしないため。
      const decoded = decodeTranscriptLine(line);
      if (decoded.kind !== 'entry') {
        continue;
      }
      const entry = decoded.entry;

      // 【補足】メッセージ行（user/assistant など）は UUID を記録し、「最後に現れたメッセージ」を
      // mainParentUuid として上書きし続ける（ループ終了時にはファイル末尾のメッセージになる）。
      if (isTranscriptMessageEntry(entry)) {
        messageUuids.push(entry.uuid);
        mainParentUuid = entry.uuid;
        continue;
      }

      // 【補足】メタデータ行は同じ種類が複数回追記されうるので、後に出たもの（最新値）で上書きする。
      switch (entry.type) {
        case 'custom-title':
          customTitle = entry.customTitle;
          break;
        case 'last-prompt':
          lastPrompt = entry.lastPrompt;
          break;
        case 'tag':
          tag = entry.tag;
          break;
        case 'workspace-directories':
          workspaceDirectories = [...entry.directories];
          break;
        case 'active-leaf':
          activeLeafUuid = entry.leafUuid;
          break;
        default:
          break;
      }
    }

    // 【補足】`...(cond ? { key } : {})` はスプレッド構文で「値があるときだけプロパティを含める」書き方。
    // undefined のキーそのものをオブジェクトに入れないための TypeScript/JavaScript の定番パターン。
    return {
      messageUuids,
      mainParentUuid,
      activeLeafUuid,
      fileExisted: true,
      ...(customTitle ? { customTitle } : {}),
      ...(lastPrompt ? { lastPrompt } : {}),
      ...(tag ? { tag } : {}),
      ...(workspaceDirectories
        ? { workspaceDirectories: [...workspaceDirectories] }
        : {}),
    };
  }
}

// 【補足】エラーが「ファイルが存在しない（ENOENT）」かどうかを判定する。
function isENOENT(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}
