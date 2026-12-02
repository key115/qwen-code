/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン接続時のトランスクリプト（会話表示）ビューポート。
// 通常の「ライブ」表示（最新メッセージ）に加え、デーモンに保存された過去履歴のページ（historical）を
// 読み込んで表示し、上下端までスクロールすると前後のページを追加読み込みする仮想スクロール的な表示を担う。
// - 読み込み・ページ範囲・検索ヒットへの移動などの状態は hooks/useTranscriptViewport.ts が管理する。
// - ページ追加で DOM が入れ替わっても読書位置を保つよう、「読書アンカー（ReadingAnchor）」を
//   取得・復元する処理をこのファイルで行う。
// - 全体ターン数が多い場合は GlobalTurnNavigation（セッションタイムライン）を表示し、表示中の範囲を追従させる。
// 呼び出し元: components/ChatPane.tsx と App.tsx（TranscriptViewport の sessionViewportComponent として注入）。
import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { MessageList, type MessageListHandle } from './MessageList';
import { Button } from './ui/button';
import { useMessageDeletion } from '../hooks/useMessageDeletion';
import { MessageDeletionToolbar } from './MessageDeletionToolbar';
import { GlobalTurnNavigation } from './GlobalTurnNavigation';
import styles from './TranscriptViewport.module.css';
import { useTranscriptViewport } from '../hooks/useTranscriptViewport';
import { useOptionalDaemonHistoryNavigationStore } from '../daemon/session/DaemonSessionProvider';
import { useChatNavigationVisible } from '../hooks/useChatNavigationVisible';
import { useI18n } from '../i18n';
import { TurnCallsProvider, useOpenTurnCalls } from '../turnCallsContext';
import { SESSION_TIMELINE_MIN_VISIBLE_ENTRIES } from '../constants/sessions';
import { ModRowsProvider } from './messages/ModAssistantMessage';
import {
  followRangeFromRows,
  LiveTranscriptViewport,
  type TranscriptViewportProps,
  type TurnFollowRange,
} from './TranscriptViewport';

// 【補足】読書位置のアンカー。ページ読み込みで DOM が変わった後に、同じ要素を同じ画面位置へ戻すために使う。
// - source: 行の元になったブロック ID（data-source-block-ids の先頭）
// - rowKey: メッセージ行のキー（data-message-row-key）。あれば優先的に一致させる
// - offset: ビューポート上端からの行の相対位置（px）
// - callId: 行の途中にあるツール呼び出しカードを基準にした場合の呼び出し ID
interface ReadingAnchor {
  source: string;
  rowKey?: string;
  offset: number;
  callId?: string;
}

// 【補足】エントリーポイント。デーモン履歴ストアが提供されていない（デーモンセッション外）なら
// 通常の LiveTranscriptViewport にフォールバックし、あれば履歴対応版を描画する。
// フックの条件付き呼び出しを避けるため、2 つのコンポーネントに分けて切り替えている。
export const DaemonTranscriptViewport = forwardRef<
  MessageListHandle,
  TranscriptViewportProps
>(function DaemonTranscriptViewport(props, ref) {
  const historyStore = useOptionalDaemonHistoryNavigationStore();
  if (!historyStore) {
    return <LiveTranscriptViewport ref={ref} {...props} />;
  }
  return <DaemonSessionTranscriptViewport ref={ref} {...props} />;
});

const DaemonSessionTranscriptViewport = forwardRef<
  MessageListHandle,
  TranscriptViewportProps
>(function DaemonSessionTranscriptViewport(
  {
    approvalOverlayActive,
    sessionViewportEnabled: _sessionViewportEnabled,
    sessionViewportComponent: _sessionViewportComponent,
    ...props
  },
  ref,
) {
  // 【補足】sessionViewportEnabled / sessionViewportComponent は分割代入で取り除き（_ 付き名で未使用を明示）、
  // 残りの props（...props）を MessageList へそのまま渡す。再帰的にこのコンポーネント自身を注入しないため。
  const { onCanScrollToBottomChange } = props;
  const { t } = useI18n();
  const viewport = useTranscriptViewport(props.messages, t);
  // 【補足】メッセージ削除（選択して削除）機能。応答中・読み込み中・追いつき中・承認待ちの間は無効化する。
  const deletion = useMessageDeletion(
    viewport.messages,
    props.isResponding === true ||
      props.loadingTranscript === true ||
      props.catchingUp === true ||
      props.pendingApproval !== null,
    viewport.historical,
  );
  // 【補足】ターンの「呼び出し一覧」を開く処理に、そのターンの元レコード ID を添えて渡すラッパー。
  const openTurnCalls = useOpenTurnCalls();
  const openViewportTurnCalls = useCallback(
    (turnId: string) => {
      const recordId = viewport.blocks?.find((block) => block.id === turnId)
        ?.sourceRecordIds?.[0];
      openTurnCalls?.(turnId, recordId);
    },
    [openTurnCalls, viewport.blocks],
  );
  const {
    historical,
    loading,
    returnToLive,
    messages,
    viewKey,
    pin,
    toolSources,
    selectSearchHit,
    continueLive,
  } = viewport;
  // 【補足】グローバルタイムライン（GlobalTurnNavigation）を出すか: タイムライン非表示指定が無く、
  // ナビゲーションが準備済み/読み込み中で、総ターン数が最小表示件数以上の場合。
  const globalNavigation =
    !props.hideSessionTimeline &&
    (viewport.navigation.mode === 'ready' ||
      viewport.navigation.mode === 'loading') &&
    viewport.navigation.effectiveTurnCount >=
      SESSION_TIMELINE_MIN_VISIBLE_ENTRIES;
  const root = useRef<HTMLDivElement>(null);
  const navigationVisible = useChatNavigationVisible(
    root,
    !props.hideSessionTimeline,
  );
  // 【補足】ref の役割:
  // - anchor: 現在の読書アンカー。ページ読み込み後の位置復元に使う。
  // - entryDirection: 最後にどちら向き（older/newer）にページを読み込んだか。
  // - lastView / lastMessages: 前回のビューキー・メッセージ配列（変化検知用）。
  // - appliedTarget: 適用済みのジャンプ先トークン（同じジャンプ指示を二重に処理しない）。
  // - scrollIntent: ユーザーのスクロール操作の世代番号。操作があれば進行中の復元/読み込みを中止する。
  // - restoring: 位置復元中フラグ。復元中のスクロールイベントで再読み込みが起きないようにする。
  // - loadFrame: 読み込み待ちの requestAnimationFrame ID。
  const list = useRef<MessageListHandle>(null);
  const anchor = useRef<ReadingAnchor | undefined>(undefined);
  const entryDirection = useRef<'older' | 'newer'>('older');
  const lastView = useRef(viewport.viewKey);
  const lastMessages = useRef(messages);
  const appliedTarget = useRef<number | undefined>(undefined);
  const scrollIntent = useRef(0);
  const restoring = useRef(false);
  const loadFrame = useRef<number | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      if (loadFrame.current !== undefined)
        cancelAnimationFrame(loadFrame.current);
      loadFrame.current = undefined;
    },
    [viewKey],
  );
  // 【補足】履歴表示中/読み込み中は「最下部へ戻る」ボタンを常に出せるよう親へ通知する。
  useLayoutEffect(() => {
    if (historical || loading) onCanScrollToBottomChange?.(true);
  }, [historical, loading, onCanScrollToBottomChange]);
  const scroller = useCallback(
    () =>
      root.current?.querySelector<HTMLElement>('[data-web-shell-message-list]'),
    [],
  );
  const rows = useCallback(
    () => [
      ...(root.current?.querySelectorAll<HTMLElement>(
        '[data-source-block-ids]',
      ) ?? []),
    ],
    [],
  );
  // 【補足】現在の読書アンカーを取得する（履歴表示中のみ）。
  // 1. 可視領域に掛かっている最初の行を探す
  // 2. その行の上端が画面外に出ている（長い行の途中を読んでいる）なら、行内の可視なツール呼び出し
  //    カードを基準要素にする（より細かい位置を保つため）
  // 3. 基準要素の元ブロックのページを pin()（キャッシュから追い出されないよう固定）し、上端からのずれを返す
  const capture = useCallback(() => {
    const scroll = scroller();
    if (!scroll || !historical) return undefined;
    const top = scroll.getBoundingClientRect().top;
    let row = rows().find(
      (row) =>
        row.getBoundingClientRect().bottom > top &&
        row.getBoundingClientRect().top < top + scroll.clientHeight,
    );
    let source = row?.dataset.sourceBlockIds?.split(',')[0];
    const rowKey = row?.dataset.messageRowKey;
    let callId: string | undefined;
    if (row && row.getBoundingClientRect().top < top) {
      const child = [
        ...row.querySelectorAll<HTMLElement>('[data-transcript-tool-call-id]'),
      ].find((child) => {
        const rect = child.getBoundingClientRect();
        return (
          rect.height > 0 &&
          rect.bottom > top &&
          rect.top < top + scroll.clientHeight &&
          toolSources.has(child.dataset.transcriptToolCallId!)
        );
      });
      if (child) {
        row = child;
        callId = child.dataset.transcriptToolCallId;
        source = toolSources.get(callId!);
      }
    }
    if (!source || !row) return undefined;
    pin(source);
    return {
      source,
      rowKey,
      callId,
      offset: row.getBoundingClientRect().top - top,
    };
  }, [historical, pin, rows, scroller, toolSources]);
  const captureRef = useRef(capture);
  captureRef.current = capture;
  const refreshAnchor = () => {
    // Virtual rows may not exist when the scroll event starts the request.
    // スクロールイベントで読み込み要求を始めた時点では、仮想化された行がまだ存在しないことがある。
    // 【補足】そのため取得できなかった場合は直前のアンカーを維持する。
    anchor.current = captureRef.current() ?? anchor.current;
  };

  // 【補足】ブロック ID → 会話全体での通し番号（ordinal）の対応表。タイムラインの「いま表示中の範囲」
  // 計算に使う。インデックスページの確定ターンに加え、まだ確定していない暫定ターン（provisionalTurns）は
  // 総ターン数の後ろに番号を振る。
  const blockOrdinal = useMemo(() => {
    if (!globalNavigation) return undefined;
    const navigation = viewport.navigation;
    const map = new Map<string, number>();
    for (const page of navigation.indexPages.values())
      for (const entry of page.turns) {
        const blockId = navigation.locations.get(entry.turnId)?.blockId;
        if (blockId !== undefined) map.set(blockId, entry.ordinal);
      }
    navigation.provisionalTurns.forEach((turn, index) => {
      if (turn.blockId) map.set(turn.blockId, navigation.totalTurns + index);
    });
    return map;
  }, [globalNavigation, viewport.navigation]);
  const [follow, setFollow] = useState<TurnFollowRange | undefined>(undefined);
  const followFrame = useRef<number | undefined>(undefined);
  // 【補足】可視領域にある行の通し番号から、タイムラインに表示する追従範囲（start/end/current）を計算する。
  // 1 行が複数ブロックを持つ場合は最小の番号を採用する。値が変わらなければ同じオブジェクトを返して
  // 不要な再描画を避ける。
  const updateFollow = useCallback(() => {
    const scroll = scroller();
    if (!scroll || !blockOrdinal || !navigationVisible) {
      setFollow(undefined);
      return;
    }
    const rect = scroll.getBoundingClientRect();
    const next = followRangeFromRows(
      rows().map((row) => {
        let ordinal: number | undefined;
        for (const id of row.dataset.sourceBlockIds?.split(',') ?? []) {
          const mapped = blockOrdinal.get(id);
          if (
            mapped !== undefined &&
            (ordinal === undefined || mapped < ordinal)
          )
            ordinal = mapped;
        }
        const bounds = row.getBoundingClientRect();
        return { top: bounds.top, bottom: bounds.bottom, ordinal };
      }),
      rect.top,
      rect.bottom,
    );
    setFollow((previous) =>
      previous &&
      next &&
      previous.start === next.start &&
      previous.end === next.end &&
      previous.current === next.current
        ? previous
        : next,
    );
  }, [scroller, rows, blockOrdinal, navigationVisible]);
  // 【補足】追従範囲の更新を次のアニメーションフレームにまとめる（スクロールのたびに計算しないため）。
  // 位置復元中は計算しない（復元完了時に updateFollowRef から呼ばれる）。
  const scheduleFollow = useCallback(() => {
    if (followFrame.current !== undefined) return;
    followFrame.current = requestAnimationFrame(() => {
      followFrame.current = undefined;
      if (!restoring.current) updateFollow();
    });
  }, [updateFollow]);
  useLayoutEffect(() => {
    scheduleFollow();
  }, [scheduleFollow, messages, blockOrdinal]);
  // 【補足】スクロール領域のサイズ変化（ウィンドウリサイズ等）でも追従範囲を再計算する。
  useLayoutEffect(() => {
    const scroll = scroller();
    if (!scroll || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => scheduleFollow());
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [scheduleFollow, scroller, viewKey]);
  const updateFollowRef = useRef(updateFollow);
  updateFollowRef.current = updateFollow;
  useLayoutEffect(
    () => () => {
      if (followFrame.current !== undefined)
        cancelAnimationFrame(followFrame.current);
      followFrame.current = undefined;
    },
    [viewKey],
  );
  // 【補足】親（ConversationSearch など）に公開する MessageListHandle:
  // - scrollToSearchHit: 履歴の検索ヒットへ移動（必要なら該当ページを読み込む）
  // - scrollToMessage: 表示中ならそのまま移動。無ければ履歴表示中に限り、ライブ側の該当ブロックへ
  //   ライブ表示を継続（continueLive）して移動する
  // - scrollToBottom: 履歴表示中ならライブへ戻ってから最下部へ
  useImperativeHandle(
    ref,
    () => ({
      scrollToSearchHit: (hit, isCurrent) => selectSearchHit(hit, isCurrent),
      scrollToMessage: (id, callId) => {
        if (list.current?.scrollToMessage(id, callId)) return true;
        if (!historical && !loading) return false;
        const blockId = props.messages.find((message) => message.id === id)
          ?.sourceBlockIds?.[0];
        if (!blockId) return false;
        continueLive(blockId);
        return true;
      },
      scrollToBottom: (behavior) => {
        if (historical || loading) returnToLive();
        if (!historical) list.current?.scrollToBottom(behavior);
      },
    }),
    [
      historical,
      loading,
      returnToLive,
      selectSearchHit,
      continueLive,
      props.messages,
    ],
  );

  // 【補足】スクロール位置の復元エフェクト。ビュー（ページ範囲）・メッセージ・ジャンプ先が変わった時に動く。
  // 1. ジャンプ先（viewport.target）が未適用なら、そのブロックを含むメッセージへスクロール
  // 2. そうでなく保存済みアンカーがあれば、ツール呼び出し ID → 行キー → 元ブロック ID の順で
  //    基準要素を探し、アンカー取得時と同じ画面位置（offset）になるよう scrollTop を補正
  //    見つからなければ MessageList の scrollToMessage に任せる
  // 3. ビューが変わったがアンカーも無ければ、読み込み方向に応じて先頭/末尾へ
  // 仮想リストの行の高さが描画後に確定することがあるため、最大 8 フレーム繰り返して位置を合わせ込む。
  // ユーザーがスクロール操作をした（scrollIntent が変わった）ら中止する。
  useLayoutEffect(() => {
    const changedView = lastView.current !== viewKey;
    const changedMessages = lastMessages.current !== messages;
    lastMessages.current = messages;
    lastView.current = viewKey;
    const targetBlockId =
      viewport.target?.token !== appliedTarget.current
        ? viewport.target?.blockId
        : undefined;
    appliedTarget.current = viewport.target?.token;
    if (!changedView && !changedMessages && !targetBlockId) return;
    if (changedView) anchor.current = undefined;
    if (!historical && !targetBlockId) return;
    restoring.current = true;
    let frame = 0;
    let remaining = 8;
    const intent = scrollIntent.current;
    const restore = () => {
      if (intent !== scrollIntent.current) return;
      const scroll = scroller();
      if (!scroll) return;
      const saved = anchor.current;
      const target =
        targetBlockId &&
        messages.find((message) =>
          message.sourceBlockIds?.includes(targetBlockId),
        );
      if (target) {
        list.current?.scrollToMessage(target.id);
      } else if (saved) {
        const child = saved.callId
          ? [
              ...(root.current?.querySelectorAll<HTMLElement>(
                '[data-transcript-tool-call-id]',
              ) ?? []),
            ].find(
              (child) =>
                child.dataset.transcriptToolCallId === saved.callId &&
                child.getBoundingClientRect().height > 0,
            )
          : undefined;
        const row =
          child ??
          (saved.rowKey
            ? rows().find((row) => row.dataset.messageRowKey === saved.rowKey)
            : undefined) ??
          rows().find((row) =>
            row.dataset.sourceBlockIds?.split(',').includes(saved.source),
          );
        if (row)
          scroll.scrollTop +=
            row.getBoundingClientRect().top -
            scroll.getBoundingClientRect().top -
            saved.offset;
        else {
          const message = messages.find((message) =>
            message.sourceBlockIds?.includes(saved.source),
          );
          if (message) list.current?.scrollToMessage(message.id, saved.callId);
        }
      } else if (changedView) {
        scroll.scrollTop =
          entryDirection.current === 'newer' ? 0 : scroll.scrollHeight;
      }
      capture();
      if (--remaining > 0) frame = requestAnimationFrame(restore);
      else {
        anchor.current = undefined;
        restoring.current = false;
        updateFollowRef.current();
      }
    };
    restore();
    return () => {
      cancelAnimationFrame(frame);
      restoring.current = false;
    };
  }, [messages, viewKey, historical, viewport.target, capture, rows, scroller]);

  // 【補足】指定方向のページを読み込む。端から 200px 以内にいる間だけ、アンカーを取得してから
  // viewport.load() を呼ぶ。アンカーが取れない（行が未マウント）場合は最大 8 フレーム再試行する。
  const load = (direction: 'older' | 'newer') => {
    if (loadFrame.current !== undefined) return;
    const intent = scrollIntent.current;
    let remaining = 8;
    const loadWhenVisible = () => {
      loadFrame.current = undefined;
      if (intent !== scrollIntent.current) return;
      const scroll = scroller();
      if (
        !scroll ||
        (direction === 'older'
          ? scroll.scrollTop >= 200
          : scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop >= 200)
      )
        return;
      const saved = capture();
      // A scroll event can arrive before the virtualized rows mount. Loading
      // without an anchor would leave no reading position to restore.
      // 仮想化された行がマウントされる前にスクロールイベントが届くことがある。アンカーなしで
      // 読み込むと、復元すべき読書位置が残らなくなってしまう。
      if (!saved) {
        if (--remaining > 0)
          loadFrame.current = requestAnimationFrame(loadWhenVisible);
        return;
      }
      anchor.current = saved;
      entryDirection.current = direction;
      void viewport.load(direction, refreshAnchor);
    };
    loadWhenVisible();
  };
  // 【補足】ユーザーがホイール/ポインター/キーでスクロール操作をしたことを記録する。
  // 世代番号を進めて、進行中の位置復元・遅延読み込み・選択（ジャンプ）をすべて取り消す。
  const handleScrollIntent = () => {
    scrollIntent.current += 1;
    if (loadFrame.current !== undefined)
      cancelAnimationFrame(loadFrame.current);
    loadFrame.current = undefined;
    viewport.cancelSelection();
    if (!loading) anchor.current = undefined;
    restoring.current = false;
  };
  // 【補足】スクロールが上端/下端付近（200px 以内）に達した時の処理。履歴表示中のみ。
  // 境界（viewport.range[edge]）の種類で分岐する:
  // - 'live' でライブへ継続できない → newer 方向を読み込む
  // - 'live' で継続できる → 現在見ている（ライブにも存在する）ブロックを基準にライブ表示へ切り替える
  // - 'loadable' / 'cached' → そのページを読み込む
  const loadAtEdge = (direction?: 'older' | 'newer') => {
    const scroll = scroller();
    if (
      !historical ||
      !viewport.connected ||
      !scroll ||
      loading ||
      viewport.error ||
      restoring.current
    )
      return;
    const edge = direction ?? (scroll.scrollTop < 200 ? 'older' : 'newer');
    if (
      edge === 'older'
        ? scroll.scrollTop >= 200
        : scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop >= 200
    )
      return;
    const boundary = viewport.range?.[edge];
    if (boundary?.kind === 'live' && !viewport.canContinueLive) {
      load('newer');
    } else if (boundary?.kind === 'live') {
      const source = capture()?.source;
      const overlap =
        source &&
        props.messages.some((message) =>
          message.sourceBlockIds?.includes(source),
        );
      viewport.continueLive(
        overlap ? source : props.messages[0]?.sourceBlockIds?.[0],
      );
    } else if (boundary?.kind === 'loadable' || boundary?.kind === 'cached')
      load(edge);
  };

  // Approval centers global navigation against the outer chat wrap instead.
  // 承認（approval）オーバーレイ表示中は、グローバルナビゲーションを外側のチャット枠基準で中央寄せする
  // （そのためルートを position: static にする）。
  // 【補足】描画内容:
  // - スクロール操作はキャプチャフェーズ（onWheelCapture 等）で拾い、ユーザー操作として扱う。
  // - onScrollCapture: 復元中でなければアンカーを更新し、端なら追加読み込み、追従範囲も更新。
  // - 履歴表示中（viewport.historical）は MessageList を「凍結ビュー」にし、編集・再試行・承認・
  //   ストリーミングなどライブ専用の props をすべて無効値で上書きする。
  // - key={viewport.viewKey} で、ページ範囲が変わったら MessageList を作り直す。
  return (
    <div
      ref={root}
      className={`${styles.root} ${globalNavigation && (approvalOverlayActive ?? props.pendingApproval) ? 'static' : 'relative'} flex min-h-0 flex-1`}
      data-history-viewport={historical ? 'historical' : 'live'}
    >
      {!props.hideSessionTimeline &&
        !navigationVisible &&
        props.timelineAction && (
          <div className={styles.searchAction}>{props.timelineAction}</div>
        )}
      {globalNavigation && (
        <div className={styles.navigation} hidden={!navigationVisible}>
          <GlobalTurnNavigation
            action={navigationVisible ? props.timelineAction : undefined}
            state={viewport.navigation}
            store={viewport.store}
            follow={navigationVisible ? follow : undefined}
            onSelect={(ordinal) => {
              handleScrollIntent();
              anchor.current = undefined;
              setFollow(undefined);
              void viewport.selectOrdinal(ordinal);
            }}
          />
        </div>
      )}
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        onWheelCapture={(event) => {
          handleScrollIntent();
          loadAtEdge(event.deltaY < 0 ? 'older' : 'newer');
        }}
        onPointerDownCapture={handleScrollIntent}
        onKeyDownCapture={(event) => {
          if (
            [
              'ArrowUp',
              'ArrowDown',
              'PageUp',
              'PageDown',
              'Home',
              'End',
              ' ',
            ].includes(event.key)
          )
            handleScrollIntent();
        }}
        onScrollCapture={(event) => {
          if (event.target !== scroller() || restoring.current) return;
          const current = capture();
          if (loading) anchor.current = current;
          loadAtEdge();
          scheduleFollow();
        }}
      >
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {(loading || viewport.error) && (
            <div className="absolute left-1/2 top-2 z-10 -translate-x-1/2 rounded-lg border bg-background px-3 py-1 text-xs text-muted-foreground">
              {loading && (
                <span role="status">{t('history.loadingEarlier')}</span>
              )}
              {viewport.error && (
                <span role="alert">
                  {t('history.viewError')}{' '}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      anchor.current = capture();
                      viewport.retry(refreshAnchor);
                    }}
                  >
                    {t('history.retry')}
                  </Button>
                </span>
              )}
            </div>
          )}
          <TurnCallsProvider
            onOpen={openTurnCalls ? openViewportTurnCalls : undefined}
          >
            <ModRowsProvider messages={viewport.messages}>
              <MessageList
                {...props}
                key={viewport.viewKey}
                ref={list}
                messages={viewport.messages}
                hookStatisticsSessionId={props.sourceSessionId}
                deletion={historical ? undefined : deletion}
                mcpAppSessionId={props.mcpAppSessionId ?? props.sourceSessionId}
                timelineAction={
                  globalNavigation || !navigationVisible
                    ? undefined
                    : props.timelineAction
                }
                hideSessionTimeline={
                  historical || globalNavigation || props.hideSessionTimeline
                }
                {...(viewport.historical
                  ? {
                      frozenViewport: true,
                      hasOlderHistory: false,
                      onLoadOlderHistory: undefined,
                      historyCapacityReached: false,
                      historyPaginationError: false,
                      loadingOlderHistory: false,
                      onCanScrollToBottomChange: undefined,
                      firstTurnMetrics: undefined,
                      sessionKey: viewport.viewKey,
                      pendingApproval: null,
                      loadingTranscript: false,
                      catchingUp: false,
                      isResponding: false,
                      transcriptActivity: undefined,
                      onReloadTranscript: undefined,
                      transcriptReloadPaused: true,
                      onEditUserMessage: undefined,
                      onSubmitUserMessageEdit: undefined,
                      onShowContextDetail: undefined,
                      onOpenMemoryFile: undefined,
                      onBranchSession: undefined,
                      onRetryClick: undefined,
                      onRetryFailedPrompt: undefined,
                      showRetryHint: false,
                      failedPromptMessageId: undefined,
                      failedPromptStatus: undefined,
                      tailContent: undefined,
                      welcomeHeader: undefined,
                      activeTurnStartedAt: undefined,
                      turnFileChanges: undefined,
                      sourceEntries: undefined,
                      sourceSessionId: undefined,
                      onSourceOpen: undefined,
                      turnArtifacts: undefined,
                      turnScheduledTasks: undefined,
                      generateContent: undefined,
                    }
                  : {})}
              />
            </ModRowsProvider>
          </TurnCallsProvider>
          {deletion && !historical && (
            <MessageDeletionToolbar controls={deletion} />
          )}
          {historical && !onCanScrollToBottomChange && (
            <Button
              className="absolute bottom-3 left-1/2 -translate-x-1/2"
              variant="outline"
              size="sm"
              onClick={returnToLive}
            >
              {t('history.returnLatest')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
});
