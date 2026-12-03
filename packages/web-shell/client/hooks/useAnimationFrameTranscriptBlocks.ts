// 【補足】このファイルの役割: デーモンから受信中のトランスクリプト（会話ブロック列）を、
// 描画負荷を抑えつつ React から読むためのフック useAnimationFrameTranscriptSnapshot を提供する。
// ストリーミング中はネットワークのチャンクごとにストアが更新されるため、そのまま購読すると再描画が多すぎる。
// そこで (1) requestAnimationFrame と時間窓で通知を間引き（約 20fps）、(2) ユーザーの入力中は通知を遅らせ、
// (3) useDeferredValue で緊急度の低い更新として扱う、という 3 段の工夫をしている。
// 主な利用元: App.tsx（structuralOnly: true）、components/ChatPane.tsx、components/ConversationSearch.tsx、
// components/artifacts/SubagentDetail.tsx、hooks/useReportedArtifactRegistration.ts。
import {
  useCallback,
  useDeferredValue,
  useMemo,
  useSyncExternalStore,
} from 'react';
import type {
  DaemonTranscriptBlock,
  DaemonTranscriptBlockChangeSummary,
} from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useTranscriptStore,
} from '@qwen-code/web-shell/daemon-react-sdk';

// Cap transcript re-renders at ~20fps. During streaming every network chunk
// notifies the store; each render then runs the O(transcript) normalization
// pass, so rendering at 60fps triples that cost per second while the visible
// text (itself throttled at 80ms for markdown) cannot change that fast. A
// 50ms window is still smooth for streaming text.
//
// 日本語
// トランスクリプトの再描画を約 20fps に制限する。ストリーミング中はネットワークのチャンクごとにストアが
// 通知し、各描画ではトランスクリプト全体に比例する O(transcript) の正規化処理が走る。60fps で描画すると
// 1 秒あたりのコストが 3 倍になるが、見えるテキスト（Markdown 側でも 80ms で間引かれている）はそれほど
// 速くは変わらない。50ms の時間窓でもストリーミングのテキストは十分滑らかに見える。
const TRANSCRIPT_RENDER_THROTTLE_MS = 50;
// 【補足】最後のキー入力からこの時間（100ms）は再描画を控え、入力の応答性を優先する。
const INPUT_QUIET_WINDOW_MS = 100;
// 【補足】ただし入力が続いても、通知を保留できるのは最大 250ms まで（描画が止まりっぱなしにならないように）。
const MAX_INPUT_DEFERRAL_MS = 250;

// 【補足】Chromium の実験的 API `navigator.scheduling.isInputPending()` で、未処理の入力イベントがあるか調べる。
// 型定義に無い API なので交差型（`Navigator & {...}`）でキャストし、存在しないブラウザでは false になる。
function hasPendingInput(): boolean {
  const scheduling = (
    navigator as Navigator & {
      scheduling?: { isInputPending?: () => boolean };
    }
  ).scheduling;
  return scheduling?.isInputPending?.() === true;
}

interface AnimationFrameTranscriptSnapshot {
  blocks: readonly DaemonTranscriptBlock[];
  blockChangeSummary?: DaemonTranscriptBlockChangeSummary;
}

interface AnimationFrameTranscriptSnapshotOptions {
  structuralOnly?: boolean;
}

// 【補足】2 つの変更サマリーの間で「構造」が変わっていないか判定する。同じストア（source）で
// tailAppendBarrierRevision が等しければ、その間の更新はすべて「ストリーミング中の末尾ブロックへの追記」
// だけだったと保証される（packages/sdk-typescript/src/daemon/ui/types.ts の
// DaemonTranscriptBlockChangeSummary の定義を参照）。新しいターンやブロック追加があればバリアが進む。
function isSameTranscriptStructure(
  previous: DaemonTranscriptBlockChangeSummary | undefined,
  next: DaemonTranscriptBlockChangeSummary | undefined,
): boolean {
  return (
    previous !== undefined &&
    next !== undefined &&
    previous.source === next.source &&
    previous.tailAppendBarrierRevision === next.tailAppendBarrierRevision
  );
}

// 【補足】間引き付きでトランスクリプトのスナップショットを返すフック。
// options.structuralOnly が true なら、末尾への追記だけの更新では再描画しない
// （ブロック構造だけに関心があるコンポーネント用。App.tsx が使う）。
export function useAnimationFrameTranscriptSnapshot(
  options: AnimationFrameTranscriptSnapshotOptions = {},
): AnimationFrameTranscriptSnapshot {
  const structuralOnly = options.structuralOnly === true;
  const store = useTranscriptStore();
  const { sessionId } = useConnection();
  // 【補足】useSyncExternalStore 用の購読関数。ストアの変更を受けたら即 notify せず、
  // requestAnimationFrame で毎フレーム dispatchWhenDue を確認し、次の条件を満たしたときに通知する:
  //   前回通知から 50ms 以上経過 かつ
  //   （最後の入力から 100ms 以上経過して未処理入力も無い または 保留開始から 250ms 以上経過）
  // 入力時刻は document の beforeinput をキャプチャフェーズで記録する。
  // クリーンアップでストア購読・イベントリスナー・予約中のフレームをすべて解除する。
  const subscribe = useCallback(
    (notify: () => void) => {
      let frame: number | null = null;
      let lastNotifyTs = Number.NEGATIVE_INFINITY;
      let lastInputTs = Number.NEGATIVE_INFINITY;
      let pendingSinceTs: number | null = null;
      const recordInput = () => {
        lastInputTs = performance.now();
      };
      const dispatchWhenDue = (ts: number) => {
        frame = null;
        if (
          ts - lastNotifyTs >= TRANSCRIPT_RENDER_THROTTLE_MS &&
          ((ts - lastInputTs >= INPUT_QUIET_WINDOW_MS && !hasPendingInput()) ||
            (pendingSinceTs !== null &&
              ts - pendingSinceTs >= MAX_INPUT_DEFERRAL_MS))
        ) {
          lastNotifyTs = ts;
          pendingSinceTs = null;
          notify();
        } else {
          frame = window.requestAnimationFrame(dispatchWhenDue);
        }
      };
      document.addEventListener('beforeinput', recordInput, true);
      let previousSummary = store.getBlockChangeSummary?.();
      const unsubscribe = store.subscribe(() => {
        const nextSummary = store.getBlockChangeSummary?.();
        const tailOnly =
          structuralOnly &&
          isSameTranscriptStructure(previousSummary, nextSummary);
        previousSummary = nextSummary;
        if (tailOnly) return;
        if (frame !== null) return;
        pendingSinceTs = performance.now();
        frame = window.requestAnimationFrame(dispatchWhenDue);
      });
      return () => {
        unsubscribe();
        document.removeEventListener('beforeinput', recordInput, true);
        if (frame !== null) {
          window.cancelAnimationFrame(frame);
        }
      };
    },
    [store, structuralOnly],
  );
  // 【補足】スナップショット取得関数。useSyncExternalStore は getSnapshot が毎回同じ参照を返さないと
  // 無限再描画になるため、変化があったときだけ新しいオブジェクトを作りキャッシュする。
  // structuralOnly のときは構造（バリア）とブロック索引の変化だけを「変化」とみなす。
  const getSnapshot = useMemo(() => {
    let cached:
      | {
          blocks: readonly DaemonTranscriptBlock[];
          blockIndexById: Readonly<Record<string, number>>;
          blockChangeSummary: DaemonTranscriptBlockChangeSummary | undefined;
        }
      | undefined;
    return () => {
      const state = store.getSnapshot();
      const blockChangeSummary = store.getBlockChangeSummary?.();
      const canCompareStructure =
        structuralOnly &&
        cached?.blockChangeSummary !== undefined &&
        blockChangeSummary !== undefined;
      const changed = canCompareStructure
        ? !isSameTranscriptStructure(
            cached?.blockChangeSummary,
            blockChangeSummary,
          ) || cached?.blockIndexById !== state.blockIndexById
        : cached?.blocks !== state.blocks ||
          cached?.blockIndexById !== state.blockIndexById ||
          cached?.blockChangeSummary !== blockChangeSummary;
      if (!cached || changed) {
        cached = {
          blocks: state.blocks,
          blockIndexById: state.blockIndexById,
          blockChangeSummary,
        };
      }
      return cached;
    };
  }, [store, structuralOnly]);
  const live = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  // Defer transcript re-renders so urgent updates — composer keystrokes,
  // button presses — are never queued behind a streaming frame. The deferred
  // value catches up on the next idle render, so streaming stays smooth while
  // typing stays responsive.
  //
  // Session and block-index identities ride inside the deferred snapshot. The
  // session id rejects a previous session, while the index identity rejects a
  // same-session store reset. Structural changes (including a new user turn)
  // must also be current: urgent prompt status must not render against the
  // previous turn and its elapsed-time anchor. Pure streaming tail appends
  // retain the deferred path.
  //
  // 日本語
  // トランスクリプトの再描画を遅延（defer）させ、緊急の更新（入力欄のキー入力やボタン押下）が
  // ストリーミングのフレームの後ろに並ばされないようにする。遅延値は次のアイドル時の描画で追いつくので、
  // ストリーミングは滑らかなまま、入力の応答性も保たれる。
  //
  // セッション ID とブロック索引の同一性は遅延スナップショットの中に入れて運ぶ。セッション ID で以前の
  // セッションの値を、索引の同一性で同じセッション内のストアのリセットを、それぞれ弾く。
  // 構造的な変更（新しいユーザーのターンを含む）も最新でなければならない。緊急に表示されるプロンプト状態が、
  // 前のターンやその経過時間の起点に対して描画されてはならないからである。純粋なストリーミングの末尾追記だけは
  // 遅延経路のままにする。
  // 【補足】つまり、遅延値（deferred）が「同じセッション・同じ索引・同じ構造」なら deferred を使い、
  // そうでなければ最新値（live）を即座に使う。
  const snapshot = useMemo(() => ({ sessionId, ...live }), [live, sessionId]);
  const deferred = useDeferredValue(snapshot);
  const current =
    deferred.sessionId === sessionId &&
    deferred.blockIndexById === live.blockIndexById &&
    (deferred.blockChangeSummary === live.blockChangeSummary ||
      isSameTranscriptStructure(
        deferred.blockChangeSummary,
        live.blockChangeSummary,
      ))
      ? deferred
      : live;
  return {
    blocks: current.blocks,
    blockChangeSummary: current.blockChangeSummary,
  };
}
