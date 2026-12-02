/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { TrajectoryExecutionRow } from '../../trajectory/project-trajectory-executions';
import type { TrajectoryLifecycleProjection } from '../../trajectory/project-trajectory-lifecycle';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import { formatDuration } from '../messages/StatsMessage';
import styles from './TrajectoryExecutions.module.css';

// 【補足】このファイルの役割: 軌跡（trajectory）パネル内の「実行中・最近の実行（executions）」ストリップ。
// ライブ配信（lifecycle）から投影した実行行（ツール呼び出しやサブエージェントなど）を、名前・状態・
// 時間軸上のバー・所要時間の 4 列のグリッドで仮想スクロール表示する。
// - @tanstack/react-virtual の useVirtualizer で、見えている行だけを DOM に描画する。
// - 追従中（following）は先頭（最新）にスクロールし続け、ユーザーがスクロール・キー操作したら onPause で
//   追従を止める。止めている間に新しい行が来たら onUpdatedChange(true) で親に知らせる。
// - 行データは ../../trajectory/project-trajectory-executions.ts の projectTrajectoryExecutions() が作る。
// 主な呼び出し元: ./TrajectoryPanel.tsx（<TrajectoryExecutions ... />）。

// 【補足】1 行の高さ（px）。仮想スクロールの見積もりとスクロール位置の計算に使う固定値。
const ROW_HEIGHT = 34;

// 【補足】スクロール位置の「錨（anchor）」。行の並びが変わっても同じ行を同じ位置に保つため、
// その時点の行キー一覧（keys）、画面先頭の行番号（index）、その行内でのずれ（offset, px）を記録する。
interface ScrollAnchor {
  keys: string[];
  index: number;
  offset: number;
}

// 【補足】新しい行キー一覧 keys の中で、錨の行（無ければ近い順に前後の行）を探し、
// 復元すべき scrollTop を返す。どれも見つからなければ元の行番号の位置を使う。
// 例: 錨が index=5 なら 5, 5, 6, 4, 7, 3 ... の順に「旧キーが新しい並びのどこにあるか」を調べる。
function anchoredOffset(anchor: ScrollAnchor, keys: string[]): number {
  const indices = new Map(keys.map((key, index) => [key, index]));
  for (let distance = 0; distance < anchor.keys.length; distance++) {
    for (const index of [anchor.index + distance, anchor.index - distance]) {
      const key = anchor.keys[index];
      const next = key === undefined ? undefined : indices.get(key);
      if (next !== undefined) return next * ROW_HEIGHT + anchor.offset;
    }
  }
  return anchor.index * ROW_HEIGHT + anchor.offset;
}

// 【補足】主な props: rows は表示する実行行、selectedKey / onSelect は詳細表示中の行と選択通知、
// following は最新へ追従中か、liveStatus はライブ配信の状態（'live' 以外では「新着」判定をしない）、
// historySnapshot は過去ウィンドウ表示時の識別用オブジェクト（参照が変わったら別のスナップショット）、
// onPause は追従停止の要求。
export function TrajectoryExecutions({
  rows,
  selectedKey,
  onSelect,
  following,
  liveStatus,
  historySnapshot,
  onPause,
  onUpdatedChange,
  onFocusLost,
}: {
  rows: readonly TrajectoryExecutionRow[];
  selectedKey?: string;
  onSelect: (key: string) => void;
  following: boolean;
  liveStatus: TrajectoryLifecycleProjection['status'];
  historySnapshot: object | undefined;
  onPause: () => void;
  /** New executions arrived while the reader was not following. （読み手が追従していない間に新しい実行が届いた） */
  onUpdatedChange?: (updated: boolean) => void;
  /** The focused grid went away with nothing of the strip left to take it. （フォーカス中のグリッドが消え、ストリップ内に代わりにフォーカスを受けられる要素が残っていない） */
  onFocusLost?: () => void;
}) {
  const { t, language } = useI18n();
  // 【補足】expanded: ユーザーが開閉した状態。compact: パネルの高さが 480px 未満で自動的に畳んでいる状態。
  // 実際に開いているか（open）は両方から決まる。各 ref は再描画を伴わずに DOM や最新値を参照するためのもの。
  // followingRef は effect やイベントハンドラーから following の最新値を読むために使う（クロージャーの古い値対策）。
  const [expanded, setExpanded] = useState(true);
  const [compact, setCompact] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const anchorRef = useRef<ScrollAnchor | undefined>(undefined);
  const restoreScrollRef = useRef<() => void>(() => {});
  const followingRef = useRef(following);
  const pause = () => {
    followingRef.current = false;
    onPause();
  };
  const onFocusLostRef = useRef(onFocusLost);
  useLayoutEffect(() => {
    onFocusLostRef.current = onFocusLost;
  }, [onFocusLost]);
  // 【補足】スクロール要素の callback ref。要素が外れる（node=null）時にその中にフォーカスがあった場合、
  // 他の更新が終わった後（queueMicrotask）に、誰もフォーカスを取っていなければ新しいグリッドか開閉ボタンへ
  // フォーカスを移す。それも無ければ onFocusLost で親に任せる（キーボード操作の利用者が迷子にならないため）。
  const setScrollElement = useCallback((node: HTMLDivElement | null) => {
    const previous = scrollRef.current;
    if (!node && previous?.contains(getShadowAwareActiveElement(previous))) {
      // Resolve the fallback after siblings have finished updating.
      // （兄弟要素の更新が終わってからフォーカスの移し先を決める）
      const root = previous.getRootNode();
      queueMicrotask(() => {
        if (!previous.isConnected && isFocusUnclaimed(root)) {
          const target = scrollRef.current ?? toggleRef.current;
          if (target?.isConnected) target.focus({ preventScroll: true });
          else onFocusLostRef.current?.();
        }
      });
    }
    scrollRef.current = node;
  }, []);
  // 【補足】visible: タブが表示中か（非表示中はタイマー更新やスクロール復元をしない）。now: 実行中の
  // 経過時間表示用の現在時刻。activeKey: キーボード操作で強調中の行（aria-activedescendant 用）。
  const [visible, setVisible] = useState(() => !document.hidden);
  const [now, setNow] = useState(Date.now);
  const [activeKey, setActiveKey] = useState<string>();
  const id = useId();
  const open = expanded && !compact;
  const running = rows.some((row) => row.status === 'running');
  const [updated, setUpdated] = useState(false);
  const previous = useRef({ rows, liveStatus, historySnapshot });
  // 【補足】「新着あり」判定。追従中・ライブでない・前回もライブでなかった・スナップショットが変わった場合は
  // 新着扱いしない（リセット）。それ以外で前回に無かったキーの行が現れたら updated=true にする。
  useEffect(() => {
    const before = previous.current;
    previous.current = { rows, liveStatus, historySnapshot };
    if (
      following ||
      liveStatus !== 'live' ||
      before.liveStatus !== 'live' ||
      historySnapshot !== before.historySnapshot
    ) {
      setUpdated(false);
    } else {
      const keys = new Set(before.rows.map((row) => row.key));
      if (rows.some((row) => !keys.has(row.key))) setUpdated(true);
    }
  }, [rows, following, liveStatus, historySnapshot]);
  const onUpdatedChangeRef = useRef(onUpdatedChange);
  useLayoutEffect(() => {
    onUpdatedChangeRef.current = onUpdatedChange;
  }, [onUpdatedChange]);
  useEffect(() => {
    onUpdatedChangeRef.current?.(updated);
  }, [updated]);
  // 【補足】現在のスクロール位置を錨として記録する。
  const rememberScroll = (element: HTMLElement) => {
    const index = Math.floor(element.scrollTop / ROW_HEIGHT);
    anchorRef.current = {
      keys: rows.map((row) => row.key),
      index,
      offset: element.scrollTop - index * ROW_HEIGHT,
    };
  };
  useLayoutEffect(() => {
    followingRef.current = following;
    if (following) {
      setActiveKey(undefined);
      // A successful return requests the top once, even without live delivery.
      // （最新への復帰に成功したら、ライブ配信が無くても一度は先頭へスクロールさせる）
      anchorRef.current = undefined;
    }
  }, [following]);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  // The strip renders nothing until the first execution arrives, so the panel
  // can only be observed from then on.
  //
  // 日本語
  // 最初の実行が届くまでストリップは何も描画しないので、パネルの監視はそれ以降にしか始められない。
  // 【補足】ResizeObserver で親パネルの高さを監視し、480px 未満なら compact（畳む）にする。
  // サイズ変更のたびにスクロール位置を復元し、広がった場合は次フレーム（requestAnimationFrame）でも再復元する。
  const present = rows.length > 0;
  useEffect(() => {
    const panel = rootRef.current?.parentElement;
    if (!present || !panel) return;
    let frame = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCompact(entry.contentRect.height < 480);
      restoreScrollRef.current();
      cancelAnimationFrame(frame);
      if (entry && entry.contentRect.height >= 480 && scrollRef.current)
        frame = requestAnimationFrame(() => restoreScrollRef.current());
    });
    observer.observe(panel);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [present]);
  // 【補足】開いていて表示中かつ実行中の行があるときだけ、250ms ごとに now を更新して経過時間を進める。
  useEffect(() => {
    if (!open || !visible || !running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [open, visible, running]);
  // 【補足】仮想スクロールの設定。閉じている時は count=0 で行を描画しない。overscan は表示範囲外に
  // 余分に描画しておく行数。`!`（非 null アサーション）は「undefined ではない」とコンパイラに伝える構文。
  const virtualizer = useVirtualizer({
    count: open ? rows.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    getItemKey: (index) => rows[index]!.key,
    overscan: 3,
  });
  // 【補足】描画直後（ペイント前）にスクロール位置を決める。追従中でライブ配信中（または錨が無い）なら先頭 0、
  // そうでなければ錨から位置を復元する。restore は ResizeObserver からも呼べるよう ref に保存する。
  useLayoutEffect(() => {
    const restore = () => {
      const element = scrollRef.current;
      if (!element || !open || !visible || element.clientHeight === 0) return;
      const keys = rows.map((row) => row.key);
      const target =
        followingRef.current && (liveStatus === 'live' || !anchorRef.current)
          ? 0
          : anchorRef.current
            ? anchoredOffset(anchorRef.current, keys)
            : element.scrollTop;
      const top = Math.max(
        0,
        Math.min(target, element.scrollHeight - element.clientHeight),
      );
      // Restore after the virtualizer attaches a replacement scroll element.
      // （仮想スクロールが新しいスクロール要素を取り付けた後でも位置を復元する）
      virtualizer.scrollToOffset(top);
      element.scrollTop = top;
      const index = Math.floor(element.scrollTop / ROW_HEIGHT);
      anchorRef.current = {
        keys,
        index,
        offset: element.scrollTop - index * ROW_HEIGHT,
      };
    };
    restoreScrollRef.current = restore;
    restore();
  }, [rows, following, liveStatus, open, visible, virtualizer]);
  // 【補足】時間軸の範囲計算。各行の開始・終了（実行中なら現在時刻）を集め、最小 from〜最大 to を軸とする。
  // 各行のバーは left = (開始 - from) / span、width = 所要時間 / span の割合（%）で描く。
  // `(point): point is number => ...` は型ガード（type guard）で、filter 後の配列を number[] に絞り込む。
  const points = rows.flatMap((row) => {
    const start = row.startedAt;
    return [
      start,
      start !== undefined && row.durationMs !== undefined
        ? start + row.durationMs
        : row.endedAt,
      row.status === 'running' && start !== undefined && now >= start
        ? now
        : undefined,
    ].filter((point): point is number => point !== undefined);
  });
  const from = points.length ? Math.min(...points) : undefined;
  const to = points.length ? Math.max(...points) : undefined;
  const span = from !== undefined && to !== undefined ? to - from : 0;
  const activeIndex = Math.max(
    0,
    rows.findIndex((row) => row.key === (activeKey ?? selectedKey)),
  );
  const items = virtualizer.getVirtualItems();
  // Rendered as nothing rather than unmounted, so the first execution to arrive
  // is compared against an empty list and counts as new.
  //
  // 日本語
  // アンマウントせずに「何も描画しない」ことで、最初に届いた実行が空リストと比較され、新着として数えられる。
  // 【補足】グリッドのキー操作: ↑↓ / Home / End で強調行を移動、Enter / Space で選択、PageUp/Down は
  // ブラウザー既定のスクロールに任せる。いずれの操作でも追従を止める（pause）。
  if (rows.length === 0) return null;
  return (
    <section
      ref={rootRef}
      className={styles.section}
      data-testid="trajectory-executions"
    >
      <div className={styles.header}>
        <button
          ref={toggleRef}
          type="button"
          className={styles.toggle}
          aria-expanded={open}
          onClick={() => {
            setExpanded(!open);
            if (!open) setCompact(false);
          }}
        >
          {open ? '▾' : '▸'} {t('trajectory.executions.title')} ({rows.length})
        </button>
      </div>
      {open && (
        <>
          {from !== undefined && to !== undefined && (
            <div
              className={styles.axis}
              data-testid="trajectory-execution-axis"
            >
              <span>{new Date(from).toLocaleTimeString(language)}</span>
              <span>{t('trajectory.executions.clock')}</span>
              <span>{new Date(to).toLocaleTimeString(language)}</span>
            </div>
          )}
          <div
            ref={setScrollElement}
            className={styles.scroll}
            role="grid"
            tabIndex={0}
            aria-label={t('trajectory.executions.title')}
            aria-rowcount={rows.length}
            aria-activedescendant={
              items.some((item) => item.index === activeIndex)
                ? `${id}-${activeIndex}`
                : undefined
            }
            onWheel={(event) => {
              if (event.deltaY !== 0) pause();
            }}
            onScroll={(event) => {
              if (event.currentTarget.clientHeight === 0) return;
              const anchor = anchorRef.current;
              const previousTop = anchor
                ? anchor.index * ROW_HEIGHT + anchor.offset
                : 0;
              if (event.currentTarget.scrollTop !== previousTop) pause();
              rememberScroll(event.currentTarget);
            }}
            onKeyDown={(event) => {
              let next = activeIndex;
              if (event.key === 'ArrowDown') next++;
              else if (event.key === 'ArrowUp') next--;
              else if (event.key === 'Home') next = 0;
              else if (event.key === 'End') next = rows.length - 1;
              else if (event.key === 'PageDown' || event.key === 'PageUp') {
                pause();
                return;
              } else if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                pause();
                if (rows[activeIndex]) onSelect(rows[activeIndex].key);
                return;
              } else return;
              event.preventDefault();
              pause();
              next = Math.max(0, Math.min(rows.length - 1, next));
              setActiveKey(rows[next]!.key);
              virtualizer.scrollToIndex(next, { align: 'auto' });
              if (scrollRef.current) rememberScroll(scrollRef.current);
            }}
          >
            <div
              className={styles.body}
              style={{ height: virtualizer.getTotalSize() }}
            >
              {items.map((item) => {
                const row = rows[item.index]!;
                const start = row.startedAt;
                const end =
                  row.durationMs !== undefined && start !== undefined
                    ? start + row.durationMs
                    : row.status === 'running' &&
                        start !== undefined &&
                        now >= start
                      ? now
                      : undefined;
                const point = start ?? row.endedAt;
                const elapsed =
                  row.status === 'running'
                    ? start !== undefined && now >= start
                      ? t('trajectory.executions.elapsed', {
                          duration: formatDuration(now - start),
                        })
                      : t('trajectory.executions.uncertain')
                    : row.durationMs !== undefined
                      ? formatDuration(row.durationMs)
                      : '—';
                return (
                  <div
                    key={row.key}
                    id={`${id}-${item.index}`}
                    role="row"
                    aria-rowindex={item.index + 1}
                    aria-selected={selectedKey === row.key}
                    data-active={activeIndex === item.index || undefined}
                    className={styles.row}
                    data-status={row.status}
                    data-execution-key={row.key}
                    data-testid="trajectory-execution-row"
                    style={{ transform: `translateY(${item.start}px)` }}
                    onClick={() => {
                      pause();
                      setActiveKey(row.key);
                      onSelect(row.key);
                    }}
                  >
                    <span
                      role="gridcell"
                      className={styles.name}
                      title={row.name}
                    >
                      {row.name}
                    </span>
                    <span role="gridcell" className={styles.status}>
                      {t(`trajectory.executions.status.${row.status}`)}
                    </span>
                    <span
                      role="gridcell"
                      className={styles.track}
                      aria-hidden="true"
                    >
                      {point !== undefined && from !== undefined && (
                        <span
                          className={styles.bar}
                          data-running={row.status === 'running' || undefined}
                          data-marker={
                            end === undefined ||
                            end === start ||
                            span === 0 ||
                            undefined
                          }
                          style={{
                            left: `${span > 0 ? ((point - from) / span) * 100 : 0}%`,
                            width: `${span > 0 && end !== undefined && start !== undefined ? (Math.max(0, end - start) / span) * 100 : 0}%`,
                          }}
                        />
                      )}
                    </span>
                    <span role="gridcell" className={styles.duration}>
                      {elapsed}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
