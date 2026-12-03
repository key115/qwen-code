/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話トランスクリプト表示（components/DaemonTranscriptViewport.tsx）が使う
// カスタムフック useTranscriptViewport を提供する。通常は「ライブ表示」（現在メモリにあるメッセージ
// = liveMessages）を出すが、ターン番号ジャンプや会話内検索のヒット選択で古いターンへ移動すると、
// デーモンから読み込んだ過去ページ（履歴レンジ range）を表示する「履歴表示」に切り替える。
// 履歴データの取得・キャッシュ本体は daemon/session/turn-navigation-store.ts（store）と
// daemon/session/transcript-page-table.ts が担い、このフックは「今どのレンジを見ているか」と
// 読み込み中/エラー/再試行といった UI 状態を管理する。
// 【補足】intent（useRef の数値）は「ユーザーの最新の操作番号」。操作のたびに +1 し、非同期処理の完了時に
// 番号が変わっていれば結果を捨てる（連打や別操作で古い結果が画面を上書きしないため）。
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useDaemonHistoryNavigationStore } from '../daemon/session/DaemonSessionProvider';
import {
  transcriptBlocksToLocalizedMessages,
  type Translator,
} from '../adapters/localizedMessages';
import type { Message } from '../adapters/types';
import type { ConversationSearchHit } from '../daemon/session/turn-navigation-store';

// 【補足】引数: liveMessages はライブ表示用のメッセージ、t は翻訳関数（履歴ブロックをメッセージに変換する際の文言に使う）。
// 戻り値は表示すべき messages / blocks、ジャンプ用の selectOrdinal / selectSearchHit、前後ページ読み込みの load、
// ライブへ戻る returnToLive / continueLive、再試行 retry などをまとめたオブジェクト。
export function useTranscriptViewport(liveMessages: Message[], t: Translator) {
  const store = useDaemonHistoryNavigationStore();
  // 【補足】useSyncExternalStore は React 外のストアを購読し、変化時に再レンダーさせる React 標準フック。
  // state は履歴ビューポート（読み込み済みレンジ・ページ）のスナップショット、
  // navigation はターン数などナビゲーション全体のスナップショット。
  const state = useSyncExternalStore(
    store.subscribe,
    store.getViewportSnapshot,
    store.getViewportSnapshot,
  );
  const navigation = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  // 【補足】viewportId はこのビューポート固有の ID。store にピン留めページを登録するキーになり、
  // ピン留めされたページはキャッシュ追い出し（evict）の対象外になる。
  const viewportId = useId();
  const intent = useRef(0);
  // 【補足】view: 現在表示中の履歴レンジ（revision + rangeId）。undefined ならライブ表示。
  // liveBoundary はそのレンジがライブ側とつながった時点のライブ端レコード ID（continueLive の可否判定に使う）。
  const [view, setView] = useState<{
    revision: number;
    rangeId: string;
    liveBoundary?: string;
  }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  // 【補足】selecting / boundaryLoading: ジャンプ中・前後読み込み中のフラグ（ref なので即時に反映され二重実行を防げる）。
  // retryAction: 最後に失敗しうる操作の内容。retry() で同じ操作をやり直すために覚えておく。
  // target: スクロールして強調すべきブロック ID（token で同じブロックへの再ジャンプも区別する）。
  // pinnedPage: 現在ピン留めしている履歴ページ ID。
  const selecting = useRef(false);
  const boundaryLoading = useRef(false);
  const retryAction = useRef<
    | { ordinal: number; hit?: ConversationSearchHit }
    | { direction: 'older' | 'newer' }
    | undefined
  >(undefined);
  const [target, setTarget] = useState<{ blockId: string; token: number }>();
  const pinnedPage = useRef<string | undefined>(undefined);
  // 【補足】ストアの revision（会話切り替えやリセットで増える版番号）が view と一致するときだけレンジを有効とみなす。
  const range =
    view?.revision === state.revision
      ? state.ranges.find((range) => range.id === view.rangeId)
      : undefined;
  // 【補足】ライブ表示へ戻る。操作番号を進めて進行中の非同期処理を無効にし、ピン留め解除・各状態をリセットする。
  const returnToLive = useCallback(() => {
    intent.current += 1;
    store.setViewportAnchor(viewportId);
    pinnedPage.current = undefined;
    selecting.current = false;
    boundaryLoading.current = false;
    setTarget(undefined);
    setView(undefined);
    setLoading(false);
    setError(false);
  }, [store, viewportId]);
  // 【補足】revision が変わった（＝別の会話・履歴の作り直し）らライブへ戻す。アンマウント時はピン留めを解除する。
  useEffect(() => {
    returnToLive();
    return () => {
      intent.current += 1;
      store.setViewportAnchor(viewportId);
    };
  }, [state.revision, store, viewportId, returnToLive]);

  // 【補足】表示中レンジの各ページのブロックを連結し、それを画面用 Message 配列へ変換する。
  const blocks = useMemo(
    () =>
      range?.pageIds.flatMap((id) => state.pages.get(id)?.blocks ?? []) ?? [],
    [range?.pageIds, state.pages],
  );
  const messages = useMemo(
    () => transcriptBlocksToLocalizedMessages(blocks, t),
    [blocks, t],
  );
  // 【補足】ツール呼び出し ID → 最初に現れたブロック ID の対応表。ツール結果から呼び出し元ブロックへ辿るのに使う。
  const toolSources = useMemo(() => {
    const sources = new Map<string, string>();
    for (const block of blocks) {
      if (block.kind === 'tool' && !sources.has(block.toolCallId))
        sources.set(block.toolCallId, block.id);
    }
    return sources;
  }, [blocks]);
  // 【補足】指定ブロックを含むページをピン留めする（スクロールで見えている位置を、キャッシュから追い出されないように保つ）。
  const pin = useCallback(
    (sourceBlockId?: string) => {
      const pageId = range?.pageIds.find((id) =>
        state.pages.get(id)?.blocks.some((block) => block.id === sourceBlockId),
      );
      if (pageId) {
        pinnedPage.current = pageId;
        store.setViewportAnchor(viewportId, pageId);
      }
    },
    [range?.pageIds, state.pages, store, viewportId],
  );

  // 【補足】進行中のジャンプを取り消す。ピン留めは直前のページに戻す。
  const cancelSelection = useCallback(() => {
    setTarget(undefined);
    if (!selecting.current) return;
    intent.current += 1;
    selecting.current = false;
    setLoading(false);
    store.setViewportAnchor(viewportId, pinnedPage.current);
  }, [store, viewportId]);

  // 【補足】ターン番号（ordinal）または検索ヒットの位置へジャンプする。手順:
  // 1. 再試行用に操作を記録し、操作番号 token を発行。request.isCurrent() で「まだ最新の操作か」を判定できるようにする。
  // 2. 位置を解決する: 検索ヒットなら locateViewportSearchHit、まだ確定していない最新ターン（provisional）なら
  //    ライブ上のブロック、それ以外は locateViewportOrdinal（必要ならデーモンから該当ページを読み込む）。
  // 3. 結果が 'historical' なら該当レンジを表示しページをピン留め、'live' ならライブ表示に戻す。
  // 4. target を設定してスクロールさせる。戻り値は true（成功）/ false（失敗）/ 'cancelled'（別操作で無効化）。
  // 失敗時、接続中であればエラー表示（切断中は接続状態の表示に任せる）。
  const selectOrdinal = useCallback(
    async (
      ordinal: number,
      hit?: ConversationSearchHit,
      isCurrent?: () => boolean,
    ) => {
      retryAction.current = { ordinal, ...(hit ? { hit } : {}) };
      const token = ++intent.current;
      boundaryLoading.current = false;
      const revision = state.revision;
      const request = {
        isCurrent: () =>
          intent.current === token &&
          (isCurrent?.() ?? true) &&
          store.getViewportSnapshot().revision === revision,
      };
      selecting.current = true;
      setTarget(undefined);
      setLoading(true);
      setError(false);
      try {
        const provisional =
          navigation.provisionalTurns[ordinal - navigation.totalTurns];
        const location = hit
          ? await store.locateViewportSearchHit(hit, request, () =>
              store.setViewportAnchor(viewportId),
            )
          : provisional?.blockId
            ? { blockId: provisional.blockId, view: 'live' as const }
            : await store.locateViewportOrdinal(ordinal, request, () =>
                store.setViewportAnchor(viewportId),
              );
        if (!request.isCurrent()) return 'cancelled' as const;
        if (location.view === 'historical') {
          if (
            !location.rangeId ||
            !store
              .getViewportSnapshot()
              .ranges.some((item) => item.id === location.rangeId)
          )
            throw new Error('History view expired');
          pinnedPage.current = location.pageId;
          store.setViewportAnchor(viewportId, location.pageId);
          setView({ revision, rangeId: location.rangeId });
        } else {
          pinnedPage.current = undefined;
          store.setViewportAnchor(viewportId);
          setView(undefined);
        }
        setTarget({ blockId: location.blockId, token });
        return true;
      } catch {
        if (!request.isCurrent()) return 'cancelled' as const;
        store.setViewportAnchor(viewportId, pinnedPage.current);
        if (store.getViewportSnapshot().connected) setError(true);
        return false;
      } finally {
        if (
          intent.current === token &&
          store.getViewportSnapshot().revision === revision
        ) {
          if (!request.isCurrent())
            store.setViewportAnchor(viewportId, pinnedPage.current);
          selecting.current = false;
          setLoading(false);
        }
      }
    },
    [
      navigation.provisionalTurns,
      navigation.totalTurns,
      state.revision,
      store,
      viewportId,
    ],
  );

  // 【補足】履歴表示の末尾がライブとつながったとき、ライブ表示に切り替えて指定ブロックへスクロールする。
  const continueLive = useCallback(
    (blockId?: string) => {
      returnToLive();
      if (blockId) setTarget({ blockId, token: intent.current });
    },
    [returnToLive],
  );

  // 【補足】表示中レンジの前（older）または後（newer）のページを読み込む（スクロール端での追加読み込み）。
  // - すでに隣のレンジがキャッシュ済み（edge.kind === 'cached'）ならそれに切り替えるだけ。
  // - そうでなければ store.loadViewportBoundary() で取得する。beforeAdmit は結果を反映する直前に呼ばれる
  //   コールバック（スクロール位置を保存するため等）。
  // - 別のレンジに移った場合は、読み込み方向の端のページをピン留めする（older なら末尾、newer なら先頭）。
  // - newer 側でライブとつながったら、その時点のライブ端を liveBoundary に記録する。
  const load = useCallback(
    async (direction: 'older' | 'newer', beforeAdmit?: () => void) => {
      if (loading || boundaryLoading.current || selecting.current || !range)
        return;
      boundaryLoading.current = true;
      retryAction.current = { direction };
      const token = ++intent.current;
      const liveBoundary = store.captureLiveBoundary();
      const revision = state.revision;
      const isCurrentIntent = () =>
        intent.current === token &&
        store.getViewportSnapshot().revision === revision;
      const request = { isCurrent: isCurrentIntent };
      setLoading(true);
      setError(false);
      try {
        let rangeId = range.id;
        const edge = range[direction];
        if (edge.kind === 'cached') rangeId = edge.rangeId;
        else
          await store.loadViewportBoundary(
            range.id,
            direction,
            request,
            beforeAdmit,
          );
        if (!request.isCurrent()) throw new Error('History view changed');
        const admitted = store
          .getViewportSnapshot()
          .ranges.find((range) => range.id === rangeId);
        if (!admitted) throw new Error('History view expired');
        if (range?.id !== admitted.id) {
          store.setViewportAnchor(
            viewportId,
            direction === 'older'
              ? admitted.pageIds.at(-1)
              : admitted.pageIds[0],
          );
        }
        setView((previous) => ({
          revision,
          rangeId: admitted.id,
          liveBoundary:
            direction === 'newer' && admitted.newer.kind === 'live'
              ? liveBoundary.beforeRecordId
              : previous?.liveBoundary,
        }));
      } catch {
        if (isCurrentIntent()) setError(true);
      } finally {
        if (intent.current === token) {
          boundaryLoading.current = false;
          setLoading(false);
        }
      }
    },
    [loading, range, state.revision, store, viewportId],
  );

  // 【補足】現在のライブウィンドウ端の情報。canContinueLive（履歴からライブへシームレスに戻れるか）の判定に使う:
  // 履歴表示中で、ライブ端が到達可能で、レンジがライブと重なる（または記録済みのライブ端と一致する）場合に true。
  // viewKey は表示内容が変わったときに子コンポーネントの状態を作り直すための React の key 用文字列。
  const liveBoundary = store.captureLiveBoundary();
  return {
    navigation,
    store,
    target,
    selectOrdinal,
    selectSearchHit: (hit: ConversationSearchHit, isCurrent?: () => boolean) =>
      selectOrdinal(hit.turnOrdinal, hit, isCurrent),
    cancelSelection,
    continueLive,
    messages: range ? messages : liveMessages,
    blocks: range ? blocks : undefined,
    toolSources,
    historical: !!range,
    viewKey: range
      ? `${state.sessionId ?? ''}:${state.revision}:${range.id}`
      : `${state.sessionId ?? ''}:live`,
    range,
    loading,
    error,
    connected: state.connected,
    canContinueLive:
      !!range &&
      liveBoundary.reachable &&
      !!liveBoundary.beforeRecordId &&
      (store.hasLiveOverlap(range.id) ||
        liveBoundary.beforeRecordId === view?.liveBoundary),
    retry: (beforeAdmit?: () => void) => {
      const action = retryAction.current;
      if (action)
        void ('ordinal' in action
          ? selectOrdinal(action.ordinal, action.hit)
          : load(action.direction, beforeAdmit));
    },
    pin,
    load,
    returnToLive,
  };
}
