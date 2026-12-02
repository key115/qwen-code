/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション全体の「ターン」（ユーザー入力 1 回 + その応答）を縦に並んだ
// 目盛り（tick）として表示するタイムライン・ナビゲーション。クリックやキーボード操作で任意のターンへ
// ジャンプできる。DaemonTranscriptViewport.tsx から、ターン数が多い場合に表示される。
// 【補足】数千ターンでも軽いよう「仮想スクロール（virtualization）」を自前で実装している:
// 見えている範囲 + 前後 OVERSCAN 行だけを <li> として描画し、各行は絶対位置で配置する。
// ターンのラベル等のインデックスは daemon/session/turn-navigation-store.ts のストアが
// ページ単位（WEB_SHELL_TURN_INDEX_PAGE_SIZE = 200 件）で遅延ロードする。
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  DaemonTurnNavigationSnapshot,
  DaemonTurnNavigationStore,
} from '../daemon/session/turn-navigation-store';
import { WEB_SHELL_TURN_INDEX_PAGE_SIZE } from '../constants/sessions';
import { useI18n } from '../i18n';
import { Button } from './ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';
import timelineStyles from './MessageList.module.css';

// 【補足】1 ターン分の行の高さ（px）と、表示範囲の外側に余分に描画する行数。
const ROW_HEIGHT = 16;
const OVERSCAN = 4;

// 【補足】指定ターン（ordinal は 0 始まりの通し番号）の行がスクロール領域に見えるよう scrollTop を調整する。
// 上にはみ出していれば行の上端に、下にはみ出していれば行の下端に合わせる。既に見えていれば何もせず false。
function revealOrdinal(
  element: HTMLElement,
  ordinal: number,
  height: number,
): boolean {
  const topEdge = ordinal * ROW_HEIGHT;
  const bottomEdge = topEdge + ROW_HEIGHT;
  const target =
    topEdge < element.scrollTop
      ? topEdge
      : bottomEdge > element.scrollTop + height
        ? bottomEdge - height
        : undefined;
  if (target === undefined) return false;
  element.scrollTop = target;
  return true;
}

// 【補足】props:
// - state: ターンナビゲーションストアの現在のスナップショット（総ターン数、ロード済みページ、選択中ターン等）
// - store: ページの遅延ロード（loadOrdinal）を行うストア本体
// - follow: 画面に表示中のターン範囲と現在のターン（スクロール追従のハイライト用）
// - onSelect: ターンが選ばれたときに呼ぶコールバック（そのターンへジャンプする）
// - action: タイムライン下部に置く追加ボタン等
export function GlobalTurnNavigation({
  state,
  store,
  follow,
  onSelect,
  action,
}: {
  action?: ReactNode;
  state: DaemonTurnNavigationSnapshot;
  store: DaemonTurnNavigationStore;
  follow?: { start: number; end: number; current: number };
  onSelect: (ordinal: number) => void;
}) {
  const { t } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(360);
  const [triggerWidth, setTriggerWidth] = useState(0);
  const [focus, setFocus] = useState<number>();
  const pendingFocus = useRef(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  // 【補足】top: 現在のスクロール位置、height: 表示領域の高さ、focus: キーボードフォーカス対象のターン
  // （ロービングタブインデックス方式で 1 つのボタンだけ tabIndex=0 にする）、pendingFocus: 描画後に
  // フォーカスを移す必要があるかのフラグ（再描画を起こさないよう useRef）、failed/retry: ページ読込失敗時の再試行用。
  // count は確定済みターン数 + 送信直後でまだ確定していない暫定ターン（provisional）を含めた数。
  // start〜end が実際に描画する行の範囲。
  const count = state.effectiveTurnCount;
  const start = Math.max(
    0,
    Math.min(count - 1, Math.floor(top / ROW_HEIGHT) - OVERSCAN),
  );
  const end = Math.min(
    count,
    start + Math.ceil(height / ROW_HEIGHT) + 2 * OVERSCAN,
  );
  // 【補足】ロード済みの全ページを「ordinal → エントリ」の Map に平坦化する。
  const entries = new Map(
    [...state.indexPages.values()].flatMap((page) =>
      page.turns.map((entry) => [entry.ordinal, entry] as const),
    ),
  );

  // 【補足】表示領域の高さとボタン幅を計測し、ResizeObserver でサイズ変化を追跡する。
  // useLayoutEffect は DOM 更新後・画面描画前に同期実行されるため、ちらつきなく計測結果を反映できる。
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => {
      setHeight(element.clientHeight || 360);
      setTriggerWidth(
        element.querySelector('button')?.getBoundingClientRect().width ?? 0,
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 【補足】セッションごとに 1 回だけ、タイムラインを末尾（最新ターン）までスクロールしてフォーカス位置も末尾にする。
  const [initializedSession, setInitializedSession] = useState<string>();
  useLayoutEffect(() => {
    if (!count || initializedSession === state.sessionId) return;
    const element = viewport.current;
    if (!element) return;
    element.scrollTop = Math.max(0, count * ROW_HEIGHT - height);
    setTop(element.scrollTop);
    setFocus(count - 1);
    setInitializedSession(state.sessionId);
  }, [count, state.sessionId, height, initializedSession]);

  // 【補足】「現在のターン」: ジャンプ先をロード中ならその ordinal、そうでなければスクロール追従の現在ターン、
  // それも無ければ選択中ターン。現在ターンが見えなくなったらタイムラインをスクロールして見せる。
  // フォーカスがタイムライン内にある場合はフォーカスも追従させる。
  const selected = state.selected;
  const currentOrdinal =
    selected?.status === 'loading'
      ? selected.ordinal
      : (follow?.current ?? selected?.ordinal);
  useLayoutEffect(() => {
    if (currentOrdinal === undefined) return;
    const element = viewport.current;
    if (!element) return;
    if (!revealOrdinal(element, currentOrdinal, height)) return;
    if (element.contains(document.activeElement)) {
      pendingFocus.current = true;
      setFocus(currentOrdinal);
    }
    setTop(element.scrollTop);
  }, [currentOrdinal, count, height]);

  // 【補足】描画範囲のうちまだインデックスが読み込まれていないターンについて、それを含むページの
  // 先頭 ordinal を集める。暫定ターン（ordinal >= totalTurns）はサーバーにまだ無いので対象外。
  const missing = new Set<number>();
  for (
    let ordinal = start;
    initializedSession === state.sessionId &&
    ordinal < Math.min(end, state.totalTurns);
    ordinal++
  ) {
    if (!entries.has(ordinal))
      missing.add(
        Math.floor(ordinal / WEB_SHELL_TURN_INDEX_PAGE_SIZE) *
          WEB_SHELL_TURN_INDEX_PAGE_SIZE,
      );
  }
  const missingPages = [...missing].join(',');
  const focusOrdinal = Math.max(start, Math.min(focus ?? count - 1, end - 1));
  // 【補足】不足ページを並列にロードする。依存配列に配列ではなく結合文字列 missingPages を使うことで、
  // 毎回の再描画で新しい Set が作られても内容が同じなら effect を再実行しない。
  // current フラグはアンマウント・依存変化後に届いた古い失敗結果で state を更新しないためのもの。
  // retry を増やすと effect が再実行され再試行になる。
  useEffect(() => {
    if (!missingPages) return;
    let current = true;
    setFailed(false);
    void Promise.all(
      missingPages
        .split(',')
        .map((ordinal) => store.loadOrdinal(Number(ordinal))),
    ).catch(() => {
      if (current) setFailed(true);
    });
    return () => {
      current = false;
    };
  }, [missingPages, store, retry]);

  // 【補足】キーボード移動などでフォーカス予約がある場合、対象ボタンが描画されたらフォーカスを移す
  // （仮想スクロールのため、ボタンはスクロール後の再描画で初めて DOM に現れる）。
  useLayoutEffect(() => {
    if (!pendingFocus.current) return;
    const button = viewport.current?.querySelector<HTMLButtonElement>(
      `[data-turn-ordinal="${focus}"]`,
    );
    if (button) {
      button.focus({ preventScroll: true });
      pendingFocus.current = false;
    }
  }, [focus, start, end]);

  // 【補足】下の JSX 内の既存コメント「Allow hover ticks to expand past the gutter without covering
  // message hit targets.」の訳: ホバー時に目盛りが余白（gutter）の外まで広がれるようにしつつ、
  // メッセージ側のクリック対象を覆わないようにする（-mr-8 / mr-8 と pointer-events の組み合わせ）。
  // 【補足】キーボード操作: Home/End で先頭/末尾、↑↓ で 1 つずつ、PageUp/PageDown で 1 画面分移動する。
  return (
    <TooltipProvider disableHoverableContent>
      <nav
        aria-label={t('timeline.sessionTimeline')}
        className="pointer-events-none flex h-full min-h-0 w-full shrink-0 flex-col justify-center px-[min(12px,25%)] py-4 text-muted-foreground"
        data-global-turn-navigation
      >
        <span className="sr-only">
          {t('timeline.sessionTimeline')} · {count}
        </span>
        {/* Allow hover ticks to expand past the gutter without covering message hit targets. */}
        <div
          ref={viewport}
          className="-mr-8 min-h-0 overflow-y-auto overscroll-contain [scrollbar-width:none]! [&::-webkit-scrollbar]:hidden"
          style={{ height: Math.min(count * ROW_HEIGHT, 360) }}
          onScroll={(event) => setTop(event.currentTarget.scrollTop)}
        >
          <ol
            className="relative my-0 mr-8 ml-0 list-none p-0"
            style={{ height: count * ROW_HEIGHT }}
          >
            {Array.from({ length: end - start }, (_, index) => {
              const ordinal = start + index;
              const entry = entries.get(ordinal);
              const label =
                entry?.label ??
                state.provisionalTurns[ordinal - state.totalTurns]?.label;
              const title = `${t('timeline.turnPrefix', { index: ordinal + 1 })}${label ? ` · ${label}` : ''}`;
              const isCurrent = ordinal === currentOrdinal;
              const inRange =
                follow !== undefined &&
                ordinal >= follow.start &&
                ordinal <= follow.end;
              return (
                <li
                  key={ordinal}
                  aria-posinset={ordinal + 1}
                  aria-setsize={count}
                  data-in-current-range={inRange || undefined}
                  className={`${timelineStyles.sessionTimelineItem} left-0 right-0`}
                  style={{
                    position: 'absolute',
                    top: ordinal * ROW_HEIGHT,
                    height: ROW_HEIGHT,
                  }}
                >
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className={`${timelineStyles.sessionTimelineButton} pointer-events-auto ${inRange ? timelineStyles.sessionTimelineButtonInRange : ''} ${isCurrent ? timelineStyles.sessionTimelineButtonCurrent : ''}`}
                        style={{ top: 0, width: '100%' }}
                        aria-label={title}
                        aria-current={isCurrent ? 'location' : undefined}
                        data-turn-ordinal={ordinal}
                        tabIndex={focusOrdinal === ordinal ? 0 : -1}
                        onFocus={() => setFocus(ordinal)}
                        onClick={() => onSelect(ordinal)}
                        onKeyDown={(event) => {
                          const step = Math.max(
                            1,
                            Math.floor(height / ROW_HEIGHT),
                          );
                          const next =
                            event.key === 'Home'
                              ? 0
                              : event.key === 'End'
                                ? count - 1
                                : event.key === 'ArrowDown'
                                  ? ordinal + 1
                                  : event.key === 'ArrowUp'
                                    ? ordinal - 1
                                    : event.key === 'PageDown'
                                      ? ordinal + step
                                      : event.key === 'PageUp'
                                        ? ordinal - step
                                        : undefined;
                          if (next === undefined) return;
                          event.preventDefault();
                          const target = Math.max(0, Math.min(count - 1, next));
                          const element = viewport.current!;
                          revealOrdinal(element, target, height);
                          setTop(element.scrollTop);
                          pendingFocus.current = true;
                          setFocus(target);
                        }}
                      >
                        <span
                          className={timelineStyles.sessionTimelineTick}
                          aria-hidden="true"
                        />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent
                      side="right"
                      sideOffset={36 - triggerWidth}
                      collisionPadding={12}
                      className={`${timelineStyles.sessionTimelinePreview} !animate-none max-w-none ring-0 [&_[data-slot=tooltip-arrow]]:hidden!`}
                    >
                      <span className="line-clamp-2 text-sm font-semibold">
                        {label ??
                          t('timeline.turnPrefix', { index: ordinal + 1 })}
                      </span>
                      {entry?.detail && (
                        <span className="line-clamp-3 text-[13px] leading-relaxed text-muted-foreground">
                          {entry.detail}
                        </span>
                      )}
                    </TooltipContent>
                  </Tooltip>
                </li>
              );
            })}
          </ol>
        </div>
        {action}
        {failed && (
          <Button
            variant="ghost"
            size="sm"
            className="pointer-events-auto"
            onClick={() => setRetry((value) => value + 1)}
          >
            {t('history.retry')}
          </Button>
        )}
      </nav>
    </TooltipProvider>
  );
}
