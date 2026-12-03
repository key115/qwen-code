/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonTranscriptBlock,
  DaemonTranscriptBlockChangeSummary,
  DaemonTranscriptReducerOptions,
  DaemonTranscriptState,
  DaemonTextDeltaMeta,
  DaemonTranscriptStore,
  DaemonUiEvent,
} from './types.js';
import {
  appendLocalUserTranscriptMessage,
  createDaemonTranscriptState,
  estimateDaemonTranscriptBlockBytes,
  rebuildDaemonTranscriptBlockIndex,
  reduceDaemonTranscriptEvents,
} from './transcript.js';

// 【補足】このファイルの役割: トランスクリプト（会話履歴の表示用ブロック列）を保持する
// 小さな状態ストア（store）を作る。Redux や React の useSyncExternalStore と組み合わせる
// 「外部ストア」の形（getSnapshot / subscribe / dispatch）になっている。
// - 実際の状態遷移ロジックは transcript.ts の reduceDaemonTranscriptEvents() にあり、
//   ここはそれを呼び出して state を差し替え、購読者（listener）に通知するだけ。
// - 公開 API として index.ts から再エクスポートされ、Web Shell
//   （packages/web-shell/client 配下のフック等）で使われる【推測: テストからの判断】。
// - 加えて「ブロック変更サマリー（block change summary）」を管理し、UI 側が
//   「ストリーミング中の末尾ブロックに文字が追記されただけ」かどうかを安く判定できる
//   ようにしている（全ブロックを再計算せずに済むため、長い会話でも描画が軽い）。

// 【補足】ストアを生成する。seed で初期状態（maxBlocks などの上限設定や既存ブロック）と、
// 古いブロックを切り捨てたときのコールバック onTruncation を渡せる。
// 戻り値の各メソッドはクロージャで state を共有する（Java ならフィールドを持つ匿名クラスに相当）。
export function createDaemonTranscriptStore(
  seed: Partial<DaemonTranscriptState> &
    Pick<DaemonTranscriptReducerOptions, 'onTruncation'> = {},
): DaemonTranscriptStore {
  // Held in the closure (not on the state object) so `reset()` keeps the
  // listener registered across wholesale state replacements.
  // state オブジェクトではなくクロージャ内に保持することで、reset() で状態を
  // 丸ごと差し替えてもリスナー（onTruncation）が登録されたまま残るようにする。
  const { onTruncation, ...stateSeed } = seed;
  const reducerOptions: DaemonTranscriptReducerOptions = onTruncation
    ? { onTruncation }
    : {};
  let state = createState(stateSeed);
  // 【補足】空オブジェクトを「このストア固有の識別子」として使う（参照の同一性で比較）。
  // サマリーを比較する側が、別ストア由来のサマリーと混同しないためのもの。
  const blockChangeSource = {};
  let blockChangeSummary: DaemonTranscriptBlockChangeSummary = {
    source: blockChangeSource,
    revision: 0,
    tailAppendBarrierRevision: 0,
  };
  const listeners = new Set<() => void>();
  let notifyScheduled = false;

  const notify = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        reportListenerError(error);
      }
    }
  };
  // 【補足】通知の間引き（バッチ化）。同じ同期処理の中で dispatch が何度呼ばれても、
  // queueMicrotask() でマイクロタスク（現在の同期処理の直後に実行されるキュー）に
  // 1 回だけ通知を予約する。大量の delta イベントで再描画が連発するのを防ぐ。
  // リスナーの例外は reportListenerError() に渡し、他のリスナーへの通知は継続する。
  const scheduleNotify = () => {
    if (notifyScheduled) return;
    notifyScheduled = true;
    queueMicrotask(() => {
      notifyScheduled = false;
      notify();
    });
  };

  return {
    getSnapshot() {
      return state;
    },
    getBlockChangeSummary() {
      return blockChangeSummary;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    // 【補足】イベント（1 件または配列）を reducer に通して state を更新し、
    // ブロック変更サマリーも更新してから通知を予約する。
    dispatch(event: DaemonUiEvent | DaemonUiEvent[]) {
      const events = Array.isArray(event) ? event : [event];
      if (events.length === 0) return;
      const previous = state;
      state = reduceDaemonTranscriptEvents(previous, events, reducerOptions);
      blockChangeSummary = nextBlockChangeSummary(
        blockChangeSummary,
        previous,
        state,
        events,
      );
      scheduleNotify();
    },
    // 【補足】ユーザーが送信したメッセージを、daemon からのエコーを待たずに
    // ローカルで即座に表示するために追加する（楽観的更新）。末尾追記の判定は無効化する。
    appendLocalUserMessage(
      text: string,
      images?: Array<{ data: string; mimeType: string }>,
      meta?: DaemonTextDeltaMeta,
      files?: Array<{
        name: string;
        mimeType: string;
        data?: Blob;
        text?: string;
        attachmentId?: string;
      }>,
    ) {
      state = appendLocalUserTranscriptMessage(state, text, {
        images,
        meta,
        files,
        ...reducerOptions,
      });
      blockChangeSummary = invalidateTailAppend(blockChangeSummary);
      scheduleNotify();
    },
    // 【補足】状態を作り直す。上限設定（maxBlocks 等）は指定が無ければ現在値を引き継ぐ。
    reset(nextSeed: Partial<DaemonTranscriptState> = {}) {
      state = createState({
        maxBlocks: nextSeed.maxBlocks ?? state.maxBlocks,
        maxRetainedBytes: nextSeed.maxRetainedBytes ?? state.maxRetainedBytes,
        retainSubagentBlocks:
          nextSeed.retainSubagentBlocks ?? state.retainSubagentBlocks,
        ...nextSeed,
      });
      blockChangeSummary = invalidateTailAppend(blockChangeSummary);
      scheduleNotify();
    },
    // wenshao R4-R6 (qwen3.7-max): explicit recovery from the
    // `awaitingResync` one-way latch.
    //
    // RECOVERY FLOW (correct order — wenshao R6 caught a flow bug):
    //   1. Daemon emits `session.state_resync_required`; reducer sets
    //      `state.awaitingResync = true` and starts dropping events.
    //   2. Consumer decides on recovery strategy and calls EITHER:
    //        a. `reset()` — clean slate, discard local blocks
    //        b. `clearAwaitingResync()` — keep local blocks, accept
    //           new events. Call BEFORE the new SSE stream starts
    //           delivering events (or BEFORE a `Last-Event-ID: 0`
    //           replay starts), otherwise the replay events get
    //           dropped by the latch guard.
    //   3. Re-subscribe to SSE; events flow normally.
    //
    // (The earlier JSDoc said "after replay drains" — that was wrong.
    // While the latch is set, every replay event is dropped, so the
    // window between latch-clear and stream-start is what receives
    // events. Clear early; if dispatch order misses something the
    // daemon will eventually emit a new `state_resync_required`.)
    //
    // 日本語
    // （レビュー指摘への対応）`awaitingResync` という一方向ラッチ（一度立つと自動では
    // 戻らないフラグ）から明示的に復帰するためのメソッド。
    //
    // 復帰の流れ（正しい順序。過去のレビューでフローの誤りが見つかった）:
    //   1. daemon が `session.state_resync_required` を送る。reducer は
    //      `state.awaitingResync = true` にし、以後のイベントを捨て始める。
    //   2. 利用側が復帰方針を決め、次のどちらかを呼ぶ:
    //        a. `reset()` — まっさらな状態にし、ローカルのブロックを破棄する
    //        b. `clearAwaitingResync()` — ローカルのブロックを残し、新しいイベントを
    //           受け付ける。新しい SSE ストリームがイベントを届け始める前（または
    //           `Last-Event-ID: 0` によるリプレイが始まる前）に呼ぶこと。
    //           そうしないとリプレイのイベントがラッチのガードで捨てられてしまう。
    //   3. SSE を再購読すれば、イベントが通常どおり流れる。
    //
    // （以前の JSDoc には「リプレイが流れ切った後に」とあったが誤りだった。
    // ラッチが立っている間はリプレイのイベントもすべて捨てられるので、イベントを
    // 受け取れるのは「ラッチ解除からストリーム開始まで」の間以降である。早めに解除すること。
    // 順序の問題で何か取りこぼしても、daemon がいずれ新しい `state_resync_required` を送る。）
    clearAwaitingResync() {
      if (!state.awaitingResync) return;
      state = {
        ...state,
        awaitingResync: false,
        // Keep lastResyncRequired for diagnostic visibility — consumers
        // who want a clean slate can also call reset().
        // 診断のため lastResyncRequired は残しておく。まっさらにしたい利用者は
        // reset() を呼べばよい。
      };
      scheduleNotify();
    },
    // 【補足】次の入力候補（フォローアップ提案）を表示し終えた／破棄したときに消す。
    clearFollowupSuggestion() {
      if (state.lastFollowupSuggestion === undefined) return;
      state = { ...state, lastFollowupSuggestion: undefined };
      scheduleNotify();
    },
  };
}

// 【補足】dispatch 後のブロック変更サマリーを計算する。
// - blocks 配列が同一参照なら変化なし → 現在のサマリーをそのまま返す。
// - 変化があれば revision を +1 する。
// - その変化が「ストリーミング中の末尾テキストブロックへの純粋な追記」なら
//   tailAppendBarrierRevision は据え置き、tailBlockId にそのブロック ID を入れる。
// - そうでなければ tailAppendBarrierRevision も今回の revision に進める（＝バリア）。
// UI 側は「前回見たバリアと同じなら、間の変更はすべて末尾への追記だけ」と判断できる。
function nextBlockChangeSummary(
  current: DaemonTranscriptBlockChangeSummary,
  previous: DaemonTranscriptState,
  next: DaemonTranscriptState,
  events: readonly DaemonUiEvent[],
): DaemonTranscriptBlockChangeSummary {
  if (previous.blocks === next.blocks) return current;
  const revision = current.revision + 1;
  const tailBlockId = streamingTailAppendBlockId(previous, next, events);
  return tailBlockId
    ? {
        source: current.source,
        revision,
        tailAppendBarrierRevision: current.tailAppendBarrierRevision,
        tailBlockId,
      }
    : {
        source: current.source,
        revision,
        tailAppendBarrierRevision: revision,
      };
}

// 【補足】末尾追記の連続性を断ち切る（revision とバリアを同時に進める）。
// ローカル追加や reset のように、追記判定ができない変更の後に使う。
function invalidateTailAppend(
  current: DaemonTranscriptBlockChangeSummary,
): DaemonTranscriptBlockChangeSummary {
  const revision = current.revision + 1;
  return {
    source: current.source,
    revision,
    tailAppendBarrierRevision: revision,
  };
}

// 【補足】今回のイベント群が「ストリーミング中の 1 ブロックへのテキスト追記だけ」なら
// そのブロック ID を返し、そうでなければ undefined を返す。判定条件:
//   1. イベントがすべて同じ種類の assistant/thought の text.delta で、
//      サブエージェント（parentToolCallId 付き）のものではない。
//   2. ブロック数とインデックスが変わっていない（新しいブロックが増えていない）。
//   3. アクティブなブロック ID が前後で同じ。
//   4. そのブロックより後ろは、変化していない Mod ログ行（status/mod_log）だけ。
//   5. ブロックの他の属性は変わらず、テキスト長がちょうど delta の合計だけ増えている。
// 1 つでも外れたら安全側に倒して「追記ではない」と判断する。
function streamingTailAppendBlockId(
  previous: DaemonTranscriptState,
  next: DaemonTranscriptState,
  events: readonly DaemonUiEvent[],
): string | undefined {
  const first = events[0];
  if (
    !first ||
    (first.type !== 'assistant.text.delta' &&
      first.type !== 'thought.text.delta') ||
    first.parentToolCallId !== undefined ||
    events.some(
      (event) =>
        event.type !== first.type ||
        ('parentToolCallId' in event && event.parentToolCallId !== undefined),
    ) ||
    previous.blocks.length === 0 ||
    previous.blocks.length !== next.blocks.length ||
    previous.blockIndexById !== next.blockIndexById
  ) {
    return undefined;
  }

  const blockId =
    first.type === 'assistant.text.delta'
      ? previous.activeAssistantBlockId
      : previous.activeThoughtBlockId;
  const nextBlockId =
    first.type === 'assistant.text.delta'
      ? next.activeAssistantBlockId
      : next.activeThoughtBlockId;
  if (!blockId || nextBlockId !== blockId) return undefined;
  const index = previous.blockIndexById[blockId];
  if (index === undefined) return undefined;
  // A Mod log line stays below the reply without closing its text block.
  // Mod のログ行は返信の下に置かれるが、テキストブロックを閉じる（終了させる）ことはない。
  for (let i = index + 1; i < next.blocks.length; i++) {
    const block = next.blocks[i];
    if (
      block !== previous.blocks[i] ||
      block?.kind !== 'status' ||
      block.source !== 'mod_log'
    )
      return undefined;
  }
  const before = previous.blocks[index];
  const after = next.blocks[index];
  const appendedTextLength = events.reduce(
    (length, event) =>
      length +
      (event.type === 'assistant.text.delta' ||
      event.type === 'thought.text.delta'
        ? event.text.length
        : 0),
    0,
  );
  if (
    before?.id !== blockId ||
    after?.id !== blockId ||
    before.kind !== after.kind ||
    !isTextBlock(before) ||
    !isTextBlock(after) ||
    after.streaming !== true ||
    before.parentToolCallId !== after.parentToolCallId ||
    before.meta !== after.meta ||
    before.usage !== after.usage ||
    before.branchRecordId !== after.branchRecordId ||
    before.clientReceivedAt !== after.clientReceivedAt ||
    before.promptId !== after.promptId ||
    before.sourceRecordIds !== after.sourceRecordIds ||
    after.text.length !== before.text.length + appendedTextLength
  ) {
    return undefined;
  }
  return blockId;
}

// 【補足】型ガード関数。戻り値の型 `block is ...` により、true のとき呼び出し側で
// block の型が assistant/thought/user ブロックに絞り込まれる（Java の instanceof
// 後キャストを型システムに任せるイメージ）。Extract<U, X> はユニオン U から X に合う型だけを取り出す。
function isTextBlock(
  block: DaemonTranscriptBlock,
): block is Extract<
  DaemonTranscriptBlock,
  { kind: 'assistant' | 'thought' | 'user' }
> {
  return (
    block.kind === 'assistant' ||
    block.kind === 'thought' ||
    block.kind === 'user'
  );
}

// 【補足】リスナーの例外を報告する。ブラウザ等にある globalThis.reportError があれば
// それを使い（グローバルなエラーハンドラに渡る）、無ければ console.error に出す。
// 例外を投げ直さないので、1 つのリスナーの失敗で他の通知が止まらない。
function reportListenerError(error: unknown): void {
  const reporter = (
    globalThis as typeof globalThis & {
      reportError?: (error: unknown) => void;
    }
  ).reportError;
  if (typeof reporter === 'function') {
    reporter(error);
    return;
  }
  const logger = globalThis.console?.error;
  if (typeof logger === 'function') {
    logger.call(globalThis.console, error);
  }
}

// 【補足】seed から完全な DaemonTranscriptState を組み立てる。
// 既定値（createDaemonTranscriptState）に seed を上書きし、
// ブロック ID → 位置のインデックスや保持バイト数など派生値を作り直す。
function createState(
  seed: Partial<DaemonTranscriptState>,
): DaemonTranscriptState {
  const blocks = seed.blocks ? [...seed.blocks] : [];
  return {
    ...createDaemonTranscriptState({
      maxBlocks: seed.maxBlocks,
      maxRetainedBytes: seed.maxRetainedBytes,
      now: seed.now,
    }),
    ...seed,
    blocks,
    // Seeded blocks (e.g. a replay snapshot handed to `reset`) must count
    // toward the retention byte budget from the start.
    // 初期投入されたブロック（例: reset に渡されたリプレイのスナップショット）も
    // 最初から保持バイト数の上限（予算）に計上しなければならない。
    retainedBytes:
      seed.retainedBytes ??
      blocks.reduce(
        (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
        0,
      ),
    blockIndexById: rebuildDaemonTranscriptBlockIndex(blocks),
    toolBlockByCallId: createNullIndex(seed.toolBlockByCallId),
    trimmedToolNotificationByCallId: createNullIndex(
      seed.trimmedToolNotificationByCallId,
    ),
    permissionBlockByRequestId: createNullIndex(
      seed.permissionBlockByRequestId,
    ),
    toolProgress: createNullIndex(seed.toolProgress),
    activeAssistantBlockByParent: createNullIndex(
      seed.activeAssistantBlockByParent,
    ),
    activeThoughtBlockByParent: createNullIndex(
      seed.activeThoughtBlockByParent,
    ),
    lastResyncRequired:
      seed.lastResyncRequired !== undefined
        ? { ...seed.lastResyncRequired }
        : undefined,
    lastFollowupSuggestion:
      seed.lastFollowupSuggestion !== undefined
        ? { ...seed.lastFollowupSuggestion }
        : undefined,
  };
}

// 【補足】プロトタイプを持たないオブジェクト（Object.create(null)）を辞書として作る。
// 普通の {} だと "__proto__" や "constructor" のようなキーが Object.prototype と衝突し、
// 外部由来の ID をキーにすると誤動作・プロトタイプ汚染の恐れがあるため。
function createNullIndex<T>(
  source?: Readonly<Record<string, T>>,
): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, source);
}
