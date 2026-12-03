/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createDaemonTranscriptState,
  extractTranscriptTiming,
  getSessionUpdatePayload,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  type DaemonEvent,
  type DaemonTranscriptState,
  type DaemonUiEvent,
} from '@qwen-code/sdk/daemon';
import type { TrajectoryEntry } from './types';

// 【補足】このファイルの役割: デーモンから取得した生イベント列（トランスクリプトのページを連結したもの）を、
// SDK のリデューサーでブロック（ユーザー発言・応答・ツール呼び出し等）に実体化し、タイミングフレームと
// トークン使用量を正しい位置に差し込んだ TrajectoryEntry[] に変換する。
// - trajectory/useTrajectoryWindow.ts と components/artifacts/loadTurnCalls.ts から呼ばれ、
//   結果は buildTrajectory() に渡される。

/**
 * The trajectory window holds whole transcript pages and is trimmed by dropping
 * pages, so the reducer's own block/byte ceilings must not evict anything: a
 * trimmed block would silently drop a row while its timing frame stayed.
 *
 * 日本語
 * トラジェクトリのウィンドウはトランスクリプトのページを丸ごと保持し、ページ単位で削って
 * サイズを抑える。したがってリデューサー自身のブロック数/バイト数の上限で何かを追い出しては
 * ならない: ブロックが削られると、タイミングフレームは残ったまま行だけが黙って消えてしまう。
 */
const NO_TRIM: number = Number.MAX_SAFE_INTEGER;

// 【補足】型ガード関数。戻り値型 `value is Record<...>` により、true を返した分岐では value が
// オブジェクトとして扱える（Java の instanceof チェック後のキャストを関数化したイメージ）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Record uuid the daemon stamps on a replayed event, used as row identity.
 * Mirrors the envelope shape the session provider reads.
 *
 * 日本語
 * リプレイされたイベントにデーモンが付けるレコード UUID。行の識別子として使う。
 * セッションプロバイダー（DaemonSessionProvider.tsx）が読むエンベロープの形と揃えている。
 */
function persistedRecordId(
  update: Record<string, unknown>,
): string | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const recordId = meta?.['qwen.session.recordId'];
  return typeof recordId === 'string' && recordId.length > 0
    ? recordId
    : undefined;
}

/**
 * Chat surfaces a daemon error as a notice rather than a transcript block,
 * except on `turn_error` where it is the turn's outcome. The trajectory keeps
 * the same split so both views describe the same run; the notice side is the
 * session provider's job and has no place in a pure projection.
 *
 * 日本語
 * チャット画面はデーモンのエラーをトランスクリプトのブロックではなく通知（notice）として表示する。
 * ただし `turn_error` の場合はそれがターンの結果なのでブロックにする。トラジェクトリも同じ区別をして、
 * 両方の画面が同じ実行を描写するようにする。通知側はセッションプロバイダーの仕事であり、
 * この純粋な投影処理には含めない。
 */
function keepForTranscript(source: DaemonEvent, event: DaemonUiEvent): boolean {
  return event.type !== 'error' || source.type === 'turn_error';
}

/**
 * Project one contiguous run of raw daemon events into ordered trajectory
 * entries: the blocks the SDK reducer materializes, with each timing frame
 * placed where its telemetry record was written.
 *
 * A timing frame's position is the block count at the moment it arrived. The
 * telemetry record for a model request is written after that round's tool
 * results — which update blocks already in the list rather than appending — and
 * before the next assistant record, which appends. So "after the current last
 * block" lands the frame between the two, matching the record order on disk.
 *
 * A timing frame is never normalized at all. Every other reader turns it into
 * nothing, and leaning on that would put a row in the table the day a
 * normalizer started surfacing it.
 *
 * 日本語
 * 連続した生デーモンイベントの並びを、順序付きのトラジェクトリエントリに投影する:
 * SDK のリデューサーが実体化するブロックに、各タイミングフレームをそのテレメトリ記録が
 * 書かれた位置に差し込んだもの。
 *
 * タイミングフレームの位置は、それが届いた時点のブロック数で決まる。モデルリクエストのテレメトリ記録は
 * そのラウンドのツール結果の後（ツール結果は新規追加ではなく既存ブロックを更新する）、かつ次の
 * assistant 記録（これは追加される）の前に書かれる。よって「現在の最後のブロックの後ろ」に置けば
 * 両者の間に収まり、ディスク上の記録順と一致する。
 *
 * タイミングフレームは一切正規化（normalize）しない。他の読み手はすべてこれを「何も無し」に変換するが、
 * それに頼ると、いつか正規化処理がフレームを表に出すようになった日に、表に余計な行が入ってしまう。
 *
 * 【補足】処理の流れ:
 *   1. 各イベントからタイミング情報を取り出せれば、溜めた UI イベントを反映（flush）してから
 *      「現在のブロック数」と一緒に meters に記録する。
 *   2. それ以外は normalizeDaemonEvent() で UI イベントに変換して pending に溜める。メインセッションの
 *      トークン使用量（assistant.usage）は meters にも記録する。
 *   3. 最後に、ブロック列を走査しながら afterBlockCount の位置に meters を差し込んで entries を作る。
 */
export function projectTrajectoryWindow(
  events: readonly DaemonEvent[],
): TrajectoryEntry[] {
  let state: DaemonTranscriptState = createDaemonTranscriptState({
    maxBlocks: NO_TRIM,
    maxRetainedBytes: NO_TRIM,
    retainSubagentBlocks: true,
  });
  // Buffered so the reducer runs once per metering frame instead of once per
  // event: it copies the block list on every call, and a window is thousands
  // of events but only a handful of frames.
  // （イベントごとではなく計測フレームごとに 1 回だけリデューサーを走らせるためにバッファする。
  //  リデューサーは呼ばれるたびにブロック一覧をコピーし、ウィンドウには数千のイベントがあるのに
  //  フレームは数個しかないため）
  let pending: DaemonUiEvent[] = [];
  const meters: Array<{
    entry: Extract<TrajectoryEntry, { kind: 'timing' | 'usage' }>;
    afterBlockCount: number;
  }> = [];

  const flush = () => {
    if (pending.length === 0) return;
    state = reduceDaemonTranscriptEvents(state, pending);
    pending = [];
  };

  for (const event of events) {
    const update =
      event.type === 'session_update' && isRecord(event.data)
        ? getSessionUpdatePayload(event.data)
        : undefined;
    const timing = update ? extractTranscriptTiming(update) : undefined;
    if (timing && update) {
      flush();
      const recordId = persistedRecordId(update);
      meters.push({
        entry: {
          kind: 'timing',
          timing,
          ...(recordId !== undefined ? { recordId } : {}),
        },
        afterBlockCount: state.blocks.length,
      });
      continue;
    }
    try {
      for (const uiEvent of normalizeDaemonEvent(event)) {
        if (!keepForTranscript(event, uiEvent)) continue;
        if (
          uiEvent.type === 'assistant.usage' &&
          uiEvent.parentToolCallId === undefined
        ) {
          flush();
          meters.push({
            entry: { kind: 'usage', usage: uiEvent.usage },
            afterBlockCount: state.blocks.length,
          });
        }
        // Dispatched as well as recorded: the block keeps the folded counts
        // Chat renders, and the entry keeps the per-round split this view needs.
        // （記録するだけでなくリデューサーにも渡す: ブロックはチャット画面が表示する合算済みの数値を保持し、
        //  エントリはこの画面が必要とするラウンドごとの内訳を保持する）
        pending.push(uiEvent);
      }
    } catch {
      // One malformed event must not cost the whole window. Chat drops it the
      // same way; there is nothing to recover from a frame that cannot be read.
      // （不正なイベント 1 件でウィンドウ全体を失ってはならない。チャット画面も同様に捨てている。
      //  読めないフレームから回復できるものは何もない）
    }
  }
  flush();

  const entries: TrajectoryEntry[] = [];
  let next = 0;
  for (const [index, block] of state.blocks.entries()) {
    while (next < meters.length && meters[next]!.afterBlockCount <= index) {
      entries.push(meters[next]!.entry);
      next += 1;
    }
    entries.push({ kind: 'block', block });
  }
  for (; next < meters.length; next += 1) {
    entries.push(meters[next]!.entry);
  }
  return entries;
}
