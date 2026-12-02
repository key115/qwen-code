/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
  type DaemonTranscriptBlock,
  type SessionAgentRunFrame,
  type SessionAgentRunStatus,
} from '@qwen-code/sdk/daemon';
import { useDaemonAvailabilityController } from '../../daemon/availability-context.js';
import type { AgentStreamState } from './agent-events';
import type { SessionAgentsApi } from './session-agents-api';

// 【補足】このファイルの役割: チャットセッション内で動いているエージェント実行（run）の一覧を
// React 状態として保持するカスタムフック useSessionAgentRuns と、その純粋関数群（applyRunFrame など）。
// データ源は 2 つ: (1) REST の `runs` スナップショット（初回とストリーム断時のポーリング）、
// (2) SSE の `session-events` ストリーム（リアルタイム更新）。両者は順不同で届きうるため、
// 「古いフレームで新しい状態を上書きしない」「終了した実行を生き返らせない」規則で 1 つの Map に畳み込む。
// 主な呼び出し元: client/App.tsx（settledAgentRunKey と useSessionAgentRuns を使い、
// 結果を ./session-agent-live-runs.tsx のカード表示に渡す）。

/** Snapshot polling cadence while the live stream is down. （ライブストリームが切れている間のスナップショット取得間隔） */
const POLL_MS = 5_000;

// 【補足】終了状態（terminal status）の集合。これらの状態になった実行は二度と実行中には戻らない。
// ReadonlySet は Java の Collections.unmodifiableSet に相当する読み取り専用の型（実行時は普通の Set）。
const TERMINAL: ReadonlySet<SessionAgentRunStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'offline',
]);

export function isTerminalRunStatus(status: SessionAgentRunStatus): boolean {
  return TERMINAL.has(status);
}

/**
 * The runs whose `agent_message` is already in the transcript, as one string
 * (run ids joined by newlines) so a caller can memoize a Set on it: the blocks
 * change on every streamed delta, the answer almost never.
 *
 * 日本語
 * `agent_message`（エージェントの返信）がすでにトランスクリプトに載っている実行の ID を、
 * 改行区切りの 1 つの文字列として返す。呼び出し側はこの文字列をキーに Set をメモ化（memoize）できる。
 * ブロック配列はストリームの差分（delta）ごとに変わるが、この答えはほとんど変わらないため。
 *
 * 【補足】処理手順: assistant ブロックの meta から QWEN_AGENT_MESSAGE_META_KEY の値を取り出し、
 * agent_message 種別で runId を持つものだけ集め、ソートして連結する（順序に依存しない安定キーにするため）。
 * React では配列や Set は毎回別オブジェクトになり useMemo の依存比較が効かないので、文字列化が有効。
 */
export function settledAgentRunKey(
  blocks: readonly DaemonTranscriptBlock[],
): string {
  const ids: string[] = [];
  for (const block of blocks) {
    if (block.kind !== 'assistant') continue;
    const meta = (block as { meta?: Record<string, unknown> }).meta;
    const value = meta?.[QWEN_AGENT_MESSAGE_META_KEY];
    if (value === undefined) continue;
    const parsed = parseQwenAgentMessageMeta(value);
    if (parsed?.kind === 'agent_message' && parsed.runId) {
      ids.push(parsed.runId);
    }
  }
  return ids.sort().join('\n');
}

// 【補足】runId ごとに追跡する 1 件分の状態。frame はデーモンから届いた最新フレーム。
interface TrackedFrame {
  frame: SessionAgentRunFrame;
  /** Arrival order, so the list does not reshuffle as frames update. （到着順。フレーム更新で一覧の並びが入れ替わらないようにする） */
  order: number;
  /**
   * The run is off the screen for good: its record is in the transcript, or
   * none will be written. Kept, slimmed, so that a stale snapshot cannot put
   * the card back.
   *
   * 日本語
   * この実行は画面から完全に消えた状態: 記録がトランスクリプトに入ったか、記録が書かれることはない。
   * 古いスナップショットがカードを復活させないよう、エントリ自体は軽量化して残しておく。
   * 【補足】型 `true` はリテラル型で、値は true か未定義（省略）のみ。false は取らない。
   */
  settled?: true;
}

// 【補足】runId → TrackedFrame の読み取り専用 Map。更新は常に新しい Map を作るイミュータブル方式
// （React の状態更新で参照が変わったことを検知させるため）。
export type RunFrameMap = ReadonlyMap<string, TrackedFrame>;

/**
 * Whether a frame ends the run's card (contract `recorded`): a terminal frame
 * keeps it only while `recorded` is `false` (record pending, or the run is
 * retryable). `true` means the record now renders; absent means none will be
 * written (cancelled while queued, dismissed, retried).
 *
 * 日本語
 * フレームが実行カードを終わらせるかどうか（`recorded` の契約）。終了状態のフレームは
 * `recorded` が `false`（記録待ち、または再試行可能）の間だけカードを残す。`true` は記録が
 * 表示されるようになったことを意味し、未定義は記録が書かれないことを意味する
 * （キュー待ち中の取り消し、却下、再試行済み）。
 * 【補足】`!== false` なので true と undefined の両方が「確定（settled）」扱いになる。
 */
export function isSettledRunFrame(frame: SessionAgentRunFrame): boolean {
  return isTerminalRunStatus(frame.status) && frame.recorded !== false;
}

// 【補足】確定済みエントリへ変換する。表示に不要な大きいフィールド（outputText・steps・permission など）を捨て、
// 識別と比較に必要な最小限（runId・状態・activityAt など）だけ残してメモリを抑える。
function settledEntry(tracked: TrackedFrame): TrackedFrame {
  const { frame } = tracked;
  return {
    order: tracked.order,
    settled: true,
    frame: {
      type: 'run',
      sessionId: frame.sessionId,
      runId: frame.runId,
      author: frame.author,
      status: frame.status,
      activityAt: frame.activityAt,
    },
  };
}

/**
 * Folds one frame into the map. A frame seen twice (the stream opens with a
 * snapshot that a GET may already have delivered) is harmless; an older frame
 * never overwrites a newer one, a terminal run never comes back to life, and
 * a settled run stays settled (a snapshot polled before the record landed can
 * arrive after the frame that settled it).
 *
 * 日本語
 * 1 つのフレームを Map に畳み込む。同じフレームを 2 回受け取っても無害（ストリームは開始時に
 * スナップショットを送り、それを GET がすでに届けている場合がある）。古いフレームは新しいものを
 * 上書きせず、終了した実行は二度と生き返らず、確定した実行は確定のまま（記録が届く前にポーリングした
 * スナップショットが、確定させたフレームより後に届くことがある）。
 *
 * 【補足】判定手順:
 * 1. 既存が settled → 何もしない（current をそのまま返す＝参照が同じなので再描画されない）。
 * 2. 既存が終了状態で新フレームが非終了 → 無視（復活防止）。
 * 3. 新フレームの activityAt が古く、かつ非終了 → 無視（終了フレームは古くても採用する）。
 * 4. それ以外は新しい Map にコピーして差し替える。order は既存の値を引き継ぎ並び順を保つ。
 */
export function applyRunFrame(
  current: RunFrameMap,
  frame: SessionAgentRunFrame,
  order: number,
): RunFrameMap {
  const existing = current.get(frame.runId);
  if (existing) {
    if (existing.settled) return current;
    const wasTerminal = isTerminalRunStatus(existing.frame.status);
    if (wasTerminal && !isTerminalRunStatus(frame.status)) return current;
    // A snapshot fetched before a streamed frame can arrive after it.
    // ストリームのフレームより前に取得したスナップショットが、そのフレームより後に届くことがある。
    if (
      frame.activityAt < existing.frame.activityAt &&
      !isTerminalRunStatus(frame.status)
    ) {
      return current;
    }
  }
  const tracked: TrackedFrame = { frame, order: existing?.order ?? order };
  const next = new Map(current);
  next.set(
    frame.runId,
    isSettledRunFrame(frame) ? settledEntry(tracked) : tracked,
  );
  return next;
}

/**
 * Settles runs whose `agent_message` the transcript already shows (it can
 * land before the frame that says so). Returns `current` when nothing
 * changed.
 *
 * 日本語
 * トランスクリプトにすでに `agent_message` が表示されている実行を確定させる（それを伝えるフレームより
 * 先にトランスクリプト側が届くことがある）。何も変わらなければ `current` をそのまま返す。
 * 【補足】`next ??= new Map(current)` は「next が null/undefined のときだけ代入」する演算子で、
 * 変更が 1 件目に見つかったときだけ Map をコピーする（変更なしならコピーのコストも参照変化も発生しない）。
 */
export function pruneRunFrames(
  current: RunFrameMap,
  settledRunIds: ReadonlySet<string>,
): RunFrameMap {
  let next: Map<string, TrackedFrame> | undefined;
  for (const [runId, tracked] of current) {
    if (tracked.settled || !settledRunIds.has(runId)) continue;
    next ??= new Map(current);
    next.set(runId, settledEntry(tracked));
  }
  return next ?? current;
}

/**
 * Live agent runs of one chat session: the `runs` snapshot, then the
 * `session-events` stream. A run keeps its card, finished or not, until a
 * frame settles it (see {@link isSettledRunFrame}) or its `agent_message`
 * shows up in the transcript (`settledRunIds`), which is what replaces it on
 * screen. A finished run whose record waits behind a main-model turn, or a
 * run a daemon restart cut short, stays until then.
 *
 * 日本語
 * 1 つのチャットセッションのライブなエージェント実行。まず `runs` スナップショットを取り、続いて
 * `session-events` ストリームを購読する。実行は終了済みか否かにかかわらず、フレームが確定させるまで
 * （{@link isSettledRunFrame} 参照）、またはその `agent_message` がトランスクリプトに現れるまで
 * （`settledRunIds`）カードを保持する。後者が画面上でカードと置き換わるもの。メインモデルの応答ターンの
 * 後ろで記録待ちになっている終了済み実行や、デーモン再起動で中断された実行も、それまで残る。
 *
 * 【補足】戻り値: runs（表示すべき未確定の実行、到着順）、anyLive（1 件でも実行中があるか。
 * App.tsx で StopAllAgentsButton の表示判定に使われる）、retry（再試行関数）。
 * 状態は `{ key, frames }` で持ち、key（=sessionId）が変わったら古いセッションのフレームを捨てる。
 */
export function useSessionAgentRuns({
  api,
  sessionId,
  settledRunIds,
}: {
  api: SessionAgentsApi | undefined;
  sessionId: string | undefined;
  settledRunIds: ReadonlySet<string>;
}): {
  runs: SessionAgentRunFrame[];
  anyLive: boolean;
  /** Runs a `retryable` run again; rejects when the daemon refuses. （`retryable` な実行を再実行する。デーモンが拒否すると reject される） */
  retry: (runId: string) => Promise<void>;
} {
  const availability = useDaemonAvailabilityController();
  const [state, setState] = useState<{
    key: string | undefined;
    frames: RunFrameMap;
  }>({ key: undefined, frames: new Map() });
  const key = api && sessionId ? sessionId : undefined;

  // 【補足】セッション（または api）が変わるたびに実行される購読エフェクト。流れ:
  // 1. 状態をリセットし、初回スナップショットを取得（loadSnapshot）。
  // 2. SSE を購読し、`run` イベントを apply で畳み込む。
  // 3. ストリームが open でない間は POLL_MS ごとにポーリングし、open になったら止める。
  // 4. デーモンの可用性（availability）が落ちたらポーリングを止め、戻ったら即スナップショット＋ポーリング再開。
  // 5. クリーンアップで disposed を立て、タイマー・購読をすべて解除する（非同期応答の後着を無視するため）。
  useEffect(() => {
    setState({ key, frames: new Map() });
    if (!api || !sessionId) return;
    let disposed = false;
    let order = 0;
    const apply = (frames: readonly SessionAgentRunFrame[]) => {
      if (disposed || frames.length === 0) return;
      setState((current) => {
        if (current.key !== sessionId) return current;
        let next = current.frames;
        for (const frame of frames) {
          if (frame.sessionId && frame.sessionId !== sessionId) continue;
          next = applyRunFrame(next, frame, order++);
        }
        return next === current.frames ? current : { ...current, frames: next };
      });
    };
    const loadSnapshot = () => {
      if (availability && availability.getSnapshot() !== 'available') return;
      api.listRuns(sessionId).then(
        (result) => apply(result.frames ?? []),
        () => {
          // The stream (or the next poll) retries.
          // 失敗は無視する。ストリーム（または次のポーリング）が再試行する。
        },
      );
    };
    let poll: ReturnType<typeof setInterval> | undefined;
    const stopPolling = () => {
      if (poll !== undefined) clearInterval(poll);
      poll = undefined;
    };
    let streamState: AgentStreamState = 'closed';
    const startPolling = () => {
      if (
        poll === undefined &&
        streamState !== 'open' &&
        (!availability || availability.getSnapshot() === 'available')
      ) {
        poll = setInterval(loadSnapshot, POLL_MS);
      }
    };
    let wasAvailable = availability?.getSnapshot() === 'available';
    const unsubscribeAvailability = availability?.subscribe(() => {
      const available = availability.getSnapshot() === 'available';
      if (available === wasAvailable) return;
      wasAvailable = available;
      if (!available) {
        stopPolling();
        return;
      }
      loadSnapshot();
      startPolling();
    });
    loadSnapshot();
    const unsubscribe = api.subscribe(
      sessionId,
      (event) => {
        if (event?.type === 'run') apply([event]);
      },
      (nextState: AgentStreamState) => {
        if (disposed) return;
        streamState = nextState;
        if (streamState === 'open') {
          stopPolling();
        } else {
          startPolling();
        }
      },
    );
    return () => {
      disposed = true;
      stopPolling();
      unsubscribeAvailability?.();
      unsubscribe();
    };
  }, [api, availability, sessionId, key]);

  // Settle runs the transcript has caught up with.
  // トランスクリプトが追いついた実行を確定させる。
  // 【補足】state.key が現在の key と違う（セッション切替直後でリセット前）場合は frames を undefined とし、
  // 前のセッションの実行を一瞬でも表示しないようにする。
  const frames = state.key === key ? state.frames : undefined;
  useEffect(() => {
    if (!frames || frames.size === 0) return;
    setState((current) => {
      const next = pruneRunFrames(current.frames, settledRunIds);
      return next === current.frames ? current : { ...current, frames: next };
    });
  }, [frames, settledRunIds]);

  const retry = useCallback(
    async (runId: string) => {
      if (!api || !sessionId) return;
      await api.retryRun(sessionId, runId);
      // The retry is a new run with its own card; this one is done. The
      // daemon's final frame says so too, but a snapshot polled before it
      // must not bring the card back meanwhile.
      //
      // 日本語
      // 再試行は独自のカードを持つ新しい実行になり、この実行は終わり。デーモンの最終フレームもそう伝えるが、
      // それより前にポーリングしたスナップショットがその間にカードを復活させてはならない。
      setState((current) => {
        const tracked = current.frames.get(runId);
        if (current.key !== sessionId || !tracked || tracked.settled) {
          return current;
        }
        const next = new Map(current.frames);
        next.set(runId, settledEntry(tracked));
        return { ...current, frames: next };
      });
    },
    [api, sessionId],
  );

  // 【補足】未確定かつトランスクリプトにまだ載っていない実行だけを到着順で返す。
  // useMemo で戻り値オブジェクトの参照を安定させ、呼び出し側の不要な再描画を防ぐ。
  return useMemo(() => {
    const runs = frames
      ? [...frames.values()]
          .filter(
            (tracked) =>
              !tracked.settled && !settledRunIds.has(tracked.frame.runId),
          )
          .sort((a, b) => a.order - b.order)
          .map((tracked) => tracked.frame)
      : [];
    return {
      runs,
      anyLive: runs.some((run) => !isTerminalRunStatus(run.status)),
      retry,
    };
  }, [frames, settledRunIds, retry]);
}
