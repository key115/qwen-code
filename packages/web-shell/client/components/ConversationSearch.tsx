/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話（トランスクリプト）内のメッセージ全文検索ダイアログ。
// - 画面に読み込み済みの「ライブ」メッセージ（transcript.blocks）をその場で検索し、
// - デーモンに保存済みの過去履歴は history.scanConversation()（daemon/session/turn-navigation-store.ts）で
//   ページングしながら検索し、両方の結果を重複排除してまとめる（最大 200 件）。
// - 結果を選ぶと MessageList（messageListRef）の scrollToSearchHit / scrollToMessage で該当位置へスクロールする。
// - 会話のメッセージ数が threshold（既定 10）を超えた時だけ、検索ボタン（トリガー）を表示する。
// 呼び出し元: packages/web-shell/client/App.tsx（children に描画関数を渡してボタン配置をホスト側で決める）。
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
  type ReactNode,
} from 'react';
import { ChevronDownIcon, ChevronUpIcon, SearchIcon } from 'lucide-react';
import { useAnimationFrameTranscriptSnapshot } from '../hooks/useAnimationFrameTranscriptBlocks';
import { useDaemonHistoryNavigationStore } from '../daemon/session/DaemonSessionProvider';
import {
  createConversationSearchSnippet,
  type ConversationSearchHit,
  type ConversationSearchResult,
} from '../daemon/session/turn-navigation-store';
import { transcriptBlocksToLocalizedMessages } from '../adapters/localizedMessages';
import { useConversationSearchI18n } from './conversation-search-i18n';
import type { MessageListHandle } from './MessageList';
import { DialogShell } from './dialogs/DialogShell';
import { Button } from './ui/button';
import { Input } from './ui/input';

// 【補足】検索結果 1 件。messageId があればライブ（画面上）のメッセージ、hit があれば
// 保存済み履歴（デーモン側）からのヒット。snippet 内の [matchStart, matchEnd) がハイライト範囲。
interface SearchResult {
  key: string;
  role: 'user' | 'assistant';
  snippet: string;
  matchStart: number;
  matchEnd: number;
  messageId?: string;
  hit?: ConversationSearchHit;
}

// 【補足】props の意味:
// - children: トリガーボタンを受け取って配置する描画関数（render props パターン）。省略時はボタンをそのまま描画。
// - active: このペインが有効か。false になると検索ダイアログを閉じて入力をクリアする。
// - onRestoreFocus: ダイアログを閉じた後にトリガーへフォーカスを戻せなかった時の代替処理。
// - threshold: 検索ボタンを表示するメッセージ数のしきい値。
// - messageListRef: 結果へスクロールするための MessageList の命令的ハンドル。
// - registerInteractionBlocker: ダイアログ表示中に他の操作（ショートカット等）を抑止する登録関数。
//   戻り値は解除関数。
interface ConversationSearchProps {
  children?: (trigger: ReactNode) => ReactNode;
  active?: boolean;
  onRestoreFocus?: () => void;
  threshold?: number;
  className?: string;
  messageListRef: RefObject<MessageListHandle | null>;
  registerInteractionBlocker?: () => () => void;
}

export function ConversationSearch({
  children,
  active = true,
  onRestoreFocus,
  threshold = 10,
  className,
  messageListRef,
  registerInteractionBlocker,
}: ConversationSearchProps) {
  const t = useConversationSearchI18n();
  // 【補足】history はデーモン履歴のナビゲーションストア。useSyncExternalStore で React 外部の
  // ストアを購読し、navigation（モードや総ターン数）と viewportState（接続状態・リビジョン）を得る。
  // transcript は requestAnimationFrame 単位で間引かれたトランスクリプトのスナップショット。
  const history = useDaemonHistoryNavigationStore();
  const transcript = useAnimationFrameTranscriptSnapshot();
  const navigation = useSyncExternalStore(
    history.subscribe,
    history.getSnapshot,
  );
  const viewportState = useSyncExternalStore(
    history.subscribe,
    history.getViewportSnapshot,
  );
  // 【補足】主な状態:
  // - persisted: 保存済み履歴の検索結果（進捗途中の部分結果も入る）。
  // - count: 保存済み履歴を含めた会話のメッセージ数（ボタン表示判定用）。
  // - retry: 再試行ボタンで増やすカウンター。検索エフェクトの依存に入れて再実行させる。
  // - selectedKey: 選択中の結果。locating / locateError は結果位置へのスクロール中・失敗。
  // - navigationIntent: 「最新の操作」を表す世代番号。古い非同期処理の結果を無視するために使う。
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [persisted, setPersisted] = useState<ConversationSearchResult>();
  const [count, setCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [selectedKey, setSelectedKey] = useState<string>();
  const resultListId = useId();
  const [locating, setLocating] = useState(false);
  const [locateError, setLocateError] = useState(false);
  const navigationIntent = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const needle = query.trim();
  const limit = Number.isFinite(threshold)
    ? Math.max(0, Math.floor(threshold))
    : 10;
  const blocks = transcript.blocks;
  // 【補足】liveCount: 画面上のユーザー/アシスタントメッセージ数。
  // liveIdentity: ライブメッセージの ID・元レコード・ストリーミング状態を JSON 文字列化した「指紋」。
  // 内容が変わった時だけ件数スキャンのエフェクトを再実行させるため、依存配列に入れる。
  const liveCount = useMemo(
    () =>
      blocks.filter(
        (block) => block.kind === 'user' || block.kind === 'assistant',
      ).length,
    [blocks],
  );
  const liveIdentity = useMemo(
    () =>
      JSON.stringify(
        blocks.flatMap((block) =>
          block.kind === 'user' || block.kind === 'assistant'
            ? [
                [
                  block.id,
                  block.sourceRecordIds,
                  block.promptId ?? block.meta?.['promptId'],
                  block.streaming,
                ],
              ]
            : [],
        ),
      ),
    [blocks],
  );

  // 【補足】ペインが非アクティブになったら、進行中の位置移動を無効化し、ダイアログを閉じて入力をクリア。
  useEffect(() => {
    if (!active) {
      navigationIntent.current += 1;
      setOpen(false);
      setQuery('');
    }
  }, [active]);

  // 【補足】ダイアログが「開→閉」に変わった次のフレームで、トリガーボタンへフォーカスを戻す。
  // ボタンが無い/フォーカスできなかった場合は onRestoreFocus（例: 入力欄へ戻す）を呼ぶ。
  useEffect(() => {
    const restoreFocus = wasOpen.current && !open;
    wasOpen.current = open;
    if (!restoreFocus || !active) return;
    const frame = requestAnimationFrame(() => {
      trigger.current?.focus({ preventScroll: true });
      if (!trigger.current || document.activeElement !== trigger.current)
        onRestoreFocus?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, open, onRestoreFocus]);

  // 【補足】ダイアログ表示中は操作ブロッカーを登録し、閉じたら解除関数がクリーンアップで呼ばれる。
  useEffect(() => {
    if (active && open) return registerInteractionBlocker?.();
  }, [active, open, registerInteractionBlocker]);

  // 【補足】しきい値や履歴リビジョンが変わったら件数を数え直す（下のエフェクトで再計算）。
  useEffect(() => setCount(0), [limit, viewportState.revision]);

  // 【補足】ライブのメッセージ数だけではしきい値以下の場合に、保存済み履歴を空クエリでスキャンして
  // 総メッセージ数を数える。stopAfterMessages: limit + 1 で「しきい値を超えた」と分かった時点で打ち切る。
  // current フラグはエフェクトの世代管理（クリーンアップ後に届いた結果を捨てる）。
  useEffect(() => {
    if (
      !active ||
      !viewportState.connected ||
      liveCount > limit ||
      navigation.mode !== 'ready'
    )
      return;
    let current = true;
    void history
      .scanConversation('', {
        isCurrent: () => current,
        stopAfterMessages: limit + 1,
      })
      .then((result) => {
        if (current && (result.complete || result.messageCount > limit))
          setCount(result.messageCount);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [
    active,
    history,
    liveCount,
    liveIdentity,
    limit,
    navigation.mode,
    navigation.totalTurns,
    viewportState.revision,
    viewportState.connected,
  ]);

  // 【補足】本体の検索エフェクト。クエリ・開閉・接続状態・リトライなどが変わるたびに:
  // 1. 前回の選択・結果・エラーをリセット
  // 2. 検索できない状態（非アクティブ / 閉じている / 空クエリ / 未接続 / 準備未完了）なら終了
  // 3. 250ms のデバウンス（入力が止まるのを待つ）後に scanConversation を実行し、
  //    onProgress で部分結果を逐次反映、完了時に件数も更新する
  // 4. クリーンアップで current=false にしてタイマー解除（古い検索の結果を捨てる）
  useEffect(() => {
    navigationIntent.current += 1;
    setLocating(false);
    setLocateError(false);
    setSelectedKey(undefined);
    setPersisted(undefined);
    setError(false);
    if (
      !active ||
      !open ||
      !needle ||
      !viewportState.connected ||
      navigation.mode !== 'ready'
    ) {
      setLoading(false);
      return;
    }
    let current = true;
    setLoading(true);
    const timer = setTimeout(() => {
      void history
        .scanConversation(needle, {
          isCurrent: () => current,
          onProgress: (result) => {
            if (current) setPersisted(result);
          },
        })
        .then((result) => {
          if (current) {
            setPersisted(result);
            if (result.complete) setCount(result.messageCount);
          }
        })
        .catch(() => {
          if (current) setError(true);
        })
        .finally(() => {
          if (current) setLoading(false);
        });
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [
    active,
    history,
    navigation.mode,
    needle,
    open,
    retry,
    viewportState.revision,
    viewportState.connected,
  ]);

  // 【補足】アンマウント時に世代を進め、進行中の位置移動（choose）の結果を無効にする。
  useEffect(
    () => () => {
      navigationIntent.current += 1;
    },
    [],
  );

  // 【補足】表示する結果リストの組み立て:
  // 1. ライブのメッセージ（ローカライズ済みテキスト）を検索し、ヒットしたブロック ID と元レコード ID を記録
  // 2. 保存済み履歴のヒットのうち、ライブ側と同じレコード/ブロックを指すものは重複として除外
  // 3. 古い履歴（older）→ ライブ（live）の時系列順に並べ、最大 200 件に切り詰める
  const results = useMemo(() => {
    if (!open || !needle) return [];
    const live: SearchResult[] = [];
    const liveRecords = new Set<string>();
    const liveBlocks = new Set<string>();
    const recordsByBlock = new Map(
      blocks.map((block) => [block.id, block.sourceRecordIds ?? []]),
    );
    for (const message of transcriptBlocksToLocalizedMessages(blocks, t)) {
      if (message.role !== 'user' && message.role !== 'assistant') continue;
      const match = createConversationSearchSnippet(message.content, needle);
      if (!match) continue;
      for (const blockId of message.sourceBlockIds ?? []) {
        liveBlocks.add(blockId);
        for (const id of recordsByBlock.get(blockId) ?? []) liveRecords.add(id);
      }
      live.push({
        key: message.id,
        role: message.role,
        messageId: message.id,
        ...match,
      });
    }
    const older = (persisted?.hits ?? [])
      .filter(
        (hit) =>
          !liveRecords.has(hit.recordId) &&
          !(hit.liveBlockId && liveBlocks.has(hit.liveBlockId)),
      )
      .map((hit): SearchResult => ({ ...hit, key: hit.recordId, hit }));
    return [...older, ...live].slice(0, 200);
  }, [blocks, needle, open, persisted, t]);

  // 【補足】結果が変わった時、選択中の結果がまだ存在すれば維持し、無ければ先頭を選ぶ。
  useEffect(() => {
    setSelectedKey((current) =>
      results.some((result) => result.key === current)
        ? current
        : results[0]?.key,
    );
  }, [results]);
  const activeIndex = Math.max(
    0,
    results.findIndex((result) => result.key === selectedKey),
  );
  // 【補足】検索失敗の判定: 例外が出た、または読み込み完了後に履歴スキャンが未完了（complete === false）のまま。
  const searchFailed =
    error ||
    (!loading && navigation.mode === 'ready' && persisted?.complete === false);
  // 【補足】結果を選んで該当メッセージへスクロールする非同期処理。
  // - 履歴ヒット（result.hit）なら scrollToSearchHit（必要なら過去ページを読み込んで位置決め）、
  //   ライブなら scrollToMessage を使う。
  // - intent（世代番号）が途中で変わったら、ユーザーが別の操作をしたとみなして結果を無視する。
  // - 成功（true）でダイアログを閉じ、'cancelled' 以外の失敗は位置特定エラーを表示する。
  const choose = async (result: SearchResult) => {
    const intent = ++navigationIntent.current;
    setLocating(true);
    setLocateError(false);
    try {
      const list = messageListRef.current;
      const found = result.hit
        ? await list?.scrollToSearchHit?.(
            result.hit,
            () => intent === navigationIntent.current,
          )
        : result.messageId && list?.scrollToMessage(result.messageId);
      if (intent !== navigationIntent.current) return;
      if (found === true) setOpen(false);
      else if (found !== 'cancelled') setLocateError(true);
    } catch {
      if (intent === navigationIntent.current) setLocateError(true);
    } finally {
      if (intent === navigationIntent.current) setLocating(false);
    }
  };

  // 【補足】トリガーボタン。アクティブで、メッセージ数（ライブと履歴の大きい方）がしきい値を超えた時、
  // またはダイアログが開いている時だけ表示する。
  const button = useMemo(
    () =>
      active && (Math.max(liveCount, count) > limit || open) ? (
        <button
          ref={trigger}
          type="button"
          className={className}
          aria-label={t('chat.searchConversation')}
          title={t('chat.searchConversation')}
          onClick={() => setOpen(true)}
        >
          <SearchIcon
            width={14}
            height={14}
            strokeWidth={1.8}
            aria-hidden="true"
          />
        </button>
      ) : undefined,
    [active, liveCount, count, limit, open, className, t],
  );

  // 【補足】ダイアログ本体:
  // - 検索入力は WAI-ARIA の combobox + listbox パターン（aria-activedescendant で選択中の結果を示す）。
  // - onKeyDown: IME 変換中（isComposing / keyCode 229）や修飾キー付きは無視。Enter で選択結果へ移動、
  //   上下キーで選択を循環移動する。
  // - 状態表示（role="status"）は 検索中 / ヒント / 「n 件中 m 件目」/ 該当なし を出し分ける。
  // - 履歴未接続・未準備時は「読み込み済みのみ検索」と注記し、200 件上限・失敗（再試行ボタン）・
  //   位置特定失敗も表示する。
  // - 各結果はスニペットのヒット部分を <mark> でハイライトし、選択中の項目を scrollIntoView で見える位置へ。
  return (
    <>
      {children ? children(button) : button}
      {active && open && (
        <DialogShell
          title={t('chat.searchConversation')}
          onClose={() => {
            navigationIntent.current += 1;
            setOpen(false);
          }}
        >
          <div
            className="flex h-[min(480px,60dvh)] min-h-0 flex-col gap-3 overflow-hidden"
            data-conversation-search
          >
            <Input
              autoFocus
              type="search"
              role="combobox"
              aria-expanded="true"
              aria-autocomplete="list"
              aria-controls={resultListId}
              aria-activedescendant={
                results[activeIndex]
                  ? `${resultListId}-${activeIndex}`
                  : undefined
              }
              value={query}
              aria-label={t('chat.searchConversation')}
              placeholder={t('chat.searchConversationPlaceholder')}
              className="min-h-11 shrink-0"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229)
                  return;
                if (
                  event.metaKey ||
                  event.ctrlKey ||
                  event.altKey ||
                  event.shiftKey
                )
                  return;
                if (
                  event.key === 'Enter' &&
                  results[activeIndex] &&
                  !locating
                ) {
                  event.preventDefault();
                  void choose(results[activeIndex]);
                }
                if (
                  (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
                  results.length
                ) {
                  event.preventDefault();
                  setSelectedKey(
                    results[
                      (activeIndex +
                        (event.key === 'ArrowDown' ? 1 : results.length - 1)) %
                        results.length
                    ]!.key,
                  );
                }
              }}
            />
            {(navigation.mode !== 'ready' || !viewportState.connected) && (
              <p className="text-sm text-muted-foreground">
                {t('chat.searchLoadedOnly')}
              </p>
            )}
            <div className="flex min-h-11 shrink-0 items-center justify-between gap-2">
              <p
                role="status"
                className="min-w-0 text-sm text-muted-foreground"
              >
                {loading
                  ? t('chat.searchingConversation')
                  : !needle
                    ? t('chat.searchConversationHint')
                    : results.length
                      ? t('chat.searchResultPosition', {
                          current: activeIndex + 1,
                          total: results.length,
                        })
                      : (navigation.mode !== 'ready' ||
                            viewportState.connected) &&
                          !error &&
                          persisted?.complete !== false
                        ? t('chat.searchNoResults')
                        : ''}
              </p>
              {results.length > 0 && (
                <div className="flex shrink-0 gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="min-h-11 min-w-11"
                    aria-label={t('chat.searchPrevious')}
                    onClick={() =>
                      setSelectedKey(
                        results[
                          (activeIndex + results.length - 1) % results.length
                        ]!.key,
                      )
                    }
                  >
                    <ChevronUpIcon />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="min-h-11 min-w-11"
                    aria-label={t('chat.searchNext')}
                    onClick={() =>
                      setSelectedKey(
                        results[(activeIndex + 1) % results.length]!.key,
                      )
                    }
                  >
                    <ChevronDownIcon />
                  </Button>
                </div>
              )}
            </div>
            {(persisted?.truncated || results.length === 200) && (
              <p className="text-sm text-muted-foreground">
                {t('chat.searchResultsLimited', { count: results.length })}
              </p>
            )}
            {searchFailed && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 text-sm"
              >
                <span>{t('chat.searchFailed')}</span>
                <Button
                  variant="outline"
                  onClick={() => setRetry((value) => value + 1)}
                >
                  {t('common.retry')}
                </Button>
              </div>
            )}
            {locateError && (
              <p role="alert" className="text-sm text-destructive">
                {t('chat.searchLocateFailed')}
              </p>
            )}
            <ol
              id={resultListId}
              role="listbox"
              className="min-h-0 flex-1 overflow-y-auto"
              aria-label={t('chat.searchResults')}
            >
              {results.map((result, index) => (
                <li key={result.key} role="none">
                  <button
                    id={`${resultListId}-${index}`}
                    type="button"
                    role="option"
                    aria-selected={index === activeIndex}
                    disabled={locating}
                    aria-current={index === activeIndex ? 'true' : undefined}
                    className={`w-full min-w-0 rounded-lg p-3 text-left text-sm whitespace-pre-wrap break-words [overflow-wrap:anywhere] hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring ${index === activeIndex ? 'bg-muted' : ''}`}
                    ref={(node) => {
                      if (node && index === activeIndex)
                        node.scrollIntoView?.({ block: 'nearest' });
                    }}
                    onClick={() => {
                      setSelectedKey(result.key);
                      void choose(result);
                    }}
                  >
                    <span className="mb-1 block text-xs text-muted-foreground">
                      {t(
                        result.role === 'user'
                          ? 'chat.searchUser'
                          : 'chat.searchAssistant',
                      )}
                    </span>
                    {result.snippet.slice(0, result.matchStart)}
                    <mark className="rounded bg-primary/20 text-foreground">
                      {result.snippet.slice(result.matchStart, result.matchEnd)}
                    </mark>
                    {result.snippet.slice(result.matchEnd)}
                  </button>
                </li>
              ))}
            </ol>
          </div>
        </DialogShell>
      )}
    </>
  );
}
