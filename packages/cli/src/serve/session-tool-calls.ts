/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つの「ターン」（ユーザーの 1 回のプロンプトから次のプロンプトまで）で
// 実行されたツール呼び出しを、永続化されたトランスクリプト（会話履歴の JSONL ファイル）から
// 再構成して返す。HTTP API `GET /workspaces/:workspace/session/:id/tool-calls` の本体で、
// 呼び出し元は routes/session.ts。
// 処理の概要:
// 1. トランスクリプトをページ単位で読み、対象ターン（turnId のレコード）から次のプロンプト開始までを集める。
// 2. 集めたレコードをリプレイ（再生）して ACP の session_update イベント列に変換する。
// 3. 要約（summarizeReplay）したうえで、対象ターンに属するツール呼び出し・その計測情報・
//    アンカーとなるユーザーメッセージだけを抽出して返す。
// 読み取り量にはページ数（100）とバイト数の上限があり、超えるとエラーになる（メモリ保護）。

import {
  InvalidSessionTranscriptCursorError,
  InvalidSessionTranscriptTurnAnchorError,
  navigationKindForRecord,
  isReplayTurnStartType,
  SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES,
  SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
  SessionTranscriptPageTooLargeError,
  SessionTranscriptSnapshotUnavailableError,
  type SessionTranscriptCursorCodec,
  type SessionTranscriptReader,
  type SessionTranscriptRecordPage,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core';
import { summarizeReplay } from '@qwen-code/acp-bridge';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { replayTranscriptRecordPage } from '../acp-integration/session/history-replay-page.js';

// 【補足】ページ数またはバイト数の上限を超えたときのエラー。routes/session.ts で HTTP エラー応答に変換される。
export class SessionToolCallsLimitError extends Error {
  constructor(
    message = 'Turn tool calls exceed the maximum of 100 transcript pages',
  ) {
    super(message);
    this.name = 'SessionToolCallsLimitError';
  }
}

// 【補足】リプレイ結果が不完全（partial）またはリプレイ中にエラーがあったときのエラー。
export class SessionToolCallsReplayError extends Error {
  constructor() {
    super('Turn tool-call replay is incomplete');
    this.name = 'SessionToolCallsReplayError';
  }
}

/** Read a frozen, complete turn; cursors and partial pages stay server-side. （確定済みの完全なターンを読む。カーソルや途中のページはサーバー側に留め、クライアントには渡さない。） */
// 【補足】引数はオブジェクトの分割代入（destructuring）で受け取る（名前付き引数風の書き方）。
// `Pick<T, 'a' | 'b'>` は T から指定メソッドだけを持つ型を作るユーティリティ型で、テストで
// 小さなモックを渡しやすくする。hasActivePrompt はそのセッションで今プロンプト実行中かを返す関数、
// signal は中断シグナル（AbortSignal）で、各 await の前後で throwIfAborted() により中断を確認する。
export async function readSessionToolCalls({
  sessionId,
  turnId,
  reader,
  codec,
  hasActivePrompt,
  signal,
}: {
  sessionId: string;
  turnId: string;
  reader: Pick<SessionTranscriptReader, 'readPage' | 'readTurnIndexPage'>;
  codec: Pick<SessionTranscriptCursorCodec, 'encode'>;
  hasActivePrompt: () => boolean;
  signal?: AbortSignal;
}): Promise<BridgeEvent[]> {
  signal?.throwIfAborted();
  // 【補足】読み取り開始前に実行中だったかを記録する（後で「未完了のツール呼び出しを確定扱いにするか」の判断に使う）。
  const activeBeforeRead = hasActivePrompt();
  // 【補足】limit: 1 でターン索引を読むのは、以降のページ読み取りを同じ時点のスナップショットに固定するため【推測】。
  const { snapshot } = await reader.readTurnIndexPage(sessionId, {
    limit: 1,
    ...(signal !== undefined ? { signal } : {}),
  });
  signal?.throwIfAborted();
  const records: ChatRecord[] = [];
  const ownedRecordIds = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  // 【補足】状態変数:
  // - records: 読み込んだ全レコード（対象ターンより前のものも含む。後から届く結果の対応付けに必要）。
  // - ownedRecordIds: 対象ターンに属するレコードの uuid。
  // - cursors: 既に使ったカーソル（同じカーソルの再出現＝無限ループの検出用）。
  // - retainedBytes: 保持中の JSON サイズ概算（`[]` の 2 バイトから開始、各要素 + 区切り 1 バイト）。
  // - selected: 対象ターンの開始レコードに到達したか。selectionClosed: ナビゲーション系レコード
  //   （巻き戻し等）が現れ、以降はこのターンの所有にしないか。complete: 走査が正常に終わったか。
  //   nextPrompt: 次のターン開始に到達したか。
  let retainedBytes = 2;
  const maxBytes = 2 * SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES;
  let selected = false;
  let selectionClosed = false;
  let complete = false;
  let nextPrompt = false;
  let lastPage: SessionTranscriptRecordPage | undefined;

  // 【補足】最大 100 ページまで読む。初回は turnId のレコード位置から、2 回目以降はカーソルで続きを読む。
  // 別セッションのレコードが混ざっていればスナップショット不整合、初回ページに turnId が無ければ
  // 不正なアンカーとしてエラーにする。
  for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
    signal?.throwIfAborted();
    const page = await reader.readPage(sessionId, {
      ...(cursor ? { cursor } : { atRecordId: turnId, snapshot }),
      limit: 250,
      maxBytes: SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
      ...(signal !== undefined ? { signal } : {}),
    });
    signal?.throwIfAborted();
    lastPage = page;
    if (page.records.some((record) => record.sessionId !== sessionId)) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    if (!cursor && !page.records.some((record) => record.uuid === turnId)) {
      throw new InvalidSessionTranscriptTurnAnchorError();
    }
    for (const record of page.records) {
      if (record.uuid === turnId) selected = true;
      else if (selected) {
        if (
          record.subtype !== 'realtime_message' &&
          isReplayTurnStartType(record.type, record.subtype)
        ) {
          nextPrompt = true;
          break;
        }
        if (navigationKindForRecord(record) !== undefined)
          selectionClosed = true;
      }
      if (selected && !selectionClosed) ownedRecordIds.add(record.uuid);
      retainedBytes += Buffer.byteLength(JSON.stringify(record)) + 1;
      if (retainedBytes > maxBytes) {
        throw new SessionToolCallsLimitError(
          'Turn tool-call replay scan exceeds its byte budget, including records needed to pair late results',
        );
      }
      records.push(record);
    }
    // 【補足】次のプロンプトに到達したかファイル末尾ならループ終了。カーソルが進まない場合は
    // 無限ループを避けるためエラーにする。
    if (nextPrompt || !page.hasMore) {
      complete = true;
      break;
    }
    if (!page.nextCursorState) {
      throw new InvalidSessionTranscriptCursorError(
        'Turn tool-call replay cursor did not advance',
      );
    }
    cursor = codec.encode(page.nextCursorState);
    if (cursors.has(cursor)) {
      throw new InvalidSessionTranscriptCursorError(
        'Turn tool-call replay cursor did not advance',
      );
    }
    cursors.add(cursor);
  }
  if (!complete || !lastPage) throw new SessionToolCallsLimitError();

  // Keep the safe prefix and late interleaved results in one replay machine so
  // ownership follows starts, while result pairing and duplicate IDs stay intact.
  // 安全な先頭部分と、後から交互に届いた結果を 1 つのリプレイ機構にまとめて流す。これにより
  // 所有は開始イベントに従い、結果の対応付けや重複 ID の扱いも崩れない。
  // 【補足】finalizeDangling: 結果が無いまま残ったツール呼び出しを確定（終了扱い）にするか。
  // 次のプロンプトに到達済み、または読み取り前後どちらもプロンプト実行中でなければ確定してよい
  // （実行中なら結果がまだ書かれていないだけの可能性があるため確定しない）。
  const replay = await replayTranscriptRecordPage({
    sessionId,
    page: {
      ...lastPage,
      records,
      hasMore: false,
      nextCursorState: undefined,
      replay: undefined,
    },
    encodeCursor: (state) => codec.encode(state),
    finalizeDangling: nextPrompt || (!activeBeforeRead && !hasActivePrompt()),
  });
  if (replay.partial || replay.replayError) {
    throw new SessionToolCallsReplayError();
  }
  const summary = summarizeReplay(
    replay.updates.map((update) => ({
      v: 1 as const,
      type: 'session_update' as const,
      data: update,
    })),
  );
  // 【補足】要約済みイベントから、このターンに属するものだけを抽出する:
  // - ownTool: 対象ターンのレコード由来の tool_call と、その後の tool_call_update。
  // - ownTiming: 対象ツール呼び出しの計測（timing）情報。
  // - anchor: 対象ターンを開始したユーザーメッセージ。
  // _meta などは型が不明（unknown）なので `as Record<string, unknown>` で辞書として扱い、
  // typeof で型を確かめながら読む。
  const events: BridgeEvent[] = [];
  const ownedCallIds = new Set<string>();
  retainedBytes = 2;
  for (const event of summary) {
    const update = event.data as Record<string, unknown>;
    const meta = update['_meta'] as Record<string, unknown> | undefined;
    const timing = meta?.['timing'] as Record<string, unknown> | undefined;
    const transcript = meta?.['qwenTranscript'] as
      | { sourceRecordIds?: string[] }
      | undefined;
    const callId = update['toolCallId'];
    if (
      update['sessionUpdate'] === 'tool_call' &&
      typeof callId === 'string' &&
      transcript?.sourceRecordIds?.some((id) => ownedRecordIds.has(id))
    ) {
      ownedCallIds.add(callId);
    }
    const ownTool =
      (update['sessionUpdate'] === 'tool_call' ||
        update['sessionUpdate'] === 'tool_call_update') &&
      typeof callId === 'string' &&
      ownedCallIds.has(callId);
    const ownTiming =
      timing?.['kind'] === 'tool' &&
      typeof timing['callId'] === 'string' &&
      ownedCallIds.has(timing['callId']);
    const anchor =
      update['sessionUpdate'] === 'user_message_chunk' &&
      transcript?.sourceRecordIds?.includes(turnId);
    if (!ownTool && !ownTiming && !anchor) continue;
    const output = update['rawOutput'];
    // Successful agent content duplicates the nested result; failures carry
    // diagnostics that are not present in the structured summary.
    // 成功したエージェント（サブエージェント）の content は入れ子の結果と重複するので空にする。
    // 失敗時は構造化された要約に含まれない診断情報を持つため、そのまま残す。
    // 【補足】rawOutput.type === 'task_execution' はサブエージェント（Task ツール）の実行結果を表す。
    const projected =
      update['status'] === 'completed' &&
      typeof output === 'object' &&
      output !== null &&
      'type' in output &&
      output.type === 'task_execution'
        ? { ...event, data: { ...update, content: [] } }
        : event;
    retainedBytes += Buffer.byteLength(JSON.stringify(projected)) + 1;
    if (retainedBytes > maxBytes) {
      throw new SessionTranscriptPageTooLargeError(
        sessionId,
        retainedBytes,
        maxBytes,
      );
    }
    events.push(projected);
  }
  return events;
}
