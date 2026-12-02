// 【補足】このファイルの役割: 「ターン呼び出し（Turn Calls）」パネルの上部に置く、
// 対象プロンプト（＝会話のターン）を切り替えるドロップダウン（combobox + listbox）。
// TurnCallsPanel.tsx から <TurnCallPromptSelect ... onSelect={onSelectPrompt} /> として使われる。
// ターン一覧は daemon 側のターン索引（turn index）をページ単位で遅延読み込みする
// ストア（client/daemon/session/turn-navigation-store.ts）から取得する。
// 数千ターンあり得るため、見えている行だけを描画する「仮想スクロール（virtual scrolling）」を自前実装している。

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { CheckIcon, ChevronDownIcon } from 'lucide-react';
import {
  useTurnNavigationState,
  useTurnNavigationStore,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import type { OpenTurnCalls } from '../../turnCallsContext';
import { WEB_SHELL_TURN_INDEX_PAGE_SIZE } from '../../constants/sessions';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';

// 【補足】仮想スクロール用の定数。1 行の高さ（px）と、リストに同時に見せる行数。
const ROW_HEIGHT = 32;
const VISIBLE_ROWS = 8;

// 【補足】props:
// - recordId / promptId: 現在選択中のターンを特定するキー（recordId 優先、無ければ promptId で照合）。
// - label: 索引がまだ読めていないときにボタンへ表示する代替ラベル。
// - refreshKey: 親の「再読み込み」ボタンで増える数値。変化したら先頭ページを再取得する。
// - onSelect: ターン選択時のコールバック（turnCallsContext.ts の OpenTurnCalls 型）。
// - onLoadError: 索引読み込みの失敗状態を親へ通知する（親がエラー表示に使う）。

export function TurnCallPromptSelect({
  recordId,
  promptId,
  label,
  refreshKey,
  onSelect,
  onLoadError,
}: {
  recordId?: string;
  promptId?: string;
  label?: string;
  refreshKey: number;
  onSelect?: OpenTurnCalls;
  onLoadError: (failed: boolean) => void;
}) {
  const { t } = useI18n();
  const state = useTurnNavigationState();
  const store = useTurnNavigationStore();
  const id = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [top, setTop] = useState(0);
  const [focus, setFocus] = useState(0);
  const [failed, setFailed] = useState(false);
  const refreshed = useRef(refreshKey);
  // 【補足】選択肢の表（キー = ターンの通し番号 ordinal）を作る。
  // 1. 読み込み済みの索引ページ（indexPages）に含まれる確定ターンをすべて登録する。
  // 2. まだ索引に載っていない送信直後の「暫定ターン（provisionalTurns）」を、
  //    確定ターン数（totalTurns）の後ろの番号に追加する。暫定ターンは recordId を持たない。
  // useMemo は依存配列が変わったときだけ再計算する React のメモ化フック。
  // `as const` はタプル [number, {...}] として型推論させるための指定（Map コンストラクタに渡すため）。
  const choices = useMemo(() => {
    const entries = new Map<
      number,
      { turnId: string; recordId?: string; promptId?: string; label: string }
    >(
      [...state.indexPages.values()].flatMap((page) =>
        page.turns.map(
          (turn) =>
            [
              turn.ordinal,
              {
                turnId: turn.turnId,
                recordId: turn.turnId,
                promptId: turn.promptId,
                label: turn.label,
              },
            ] as const,
        ),
      ),
    );
    state.provisionalTurns.forEach((turn, index) => {
      entries.set(state.totalTurns + index, {
        turnId: turn.blockId ?? turn.provisionalId,
        recordId: undefined,
        promptId: turn.promptId,
        label: turn.label,
      });
    });
    return entries;
  }, [state.indexPages, state.provisionalTurns, state.totalTurns]);
  // 【補足】現在選択中の [ordinal, choice] を探す。`[, choice]` は先頭要素を読み飛ばす分割代入。
  const selected = [...choices].find(([, choice]) =>
    recordId
      ? choice.recordId === recordId
      : promptId && choice.promptId === promptId,
  );
  // 【補足】仮想スクロールの描画範囲を計算する。scrollTop（top）から先頭行を求め、
  // 上に 2 行・下に余裕を持たせて [start, end) の行だけ描画する（スクロール時のちらつき防止）。
  // 続くループでは、開いている間、描画範囲内でまだ読み込まれていない ordinal を探し、
  // それを含む索引ページの先頭番号（ページサイズの倍数）を missing に集める。
  const count = state.effectiveTurnCount;
  const start = Math.max(
    0,
    Math.min(count - 1, Math.floor(top / ROW_HEIGHT) - 2),
  );
  const end = Math.min(count, start + VISIBLE_ROWS + 4);
  const missing = new Set<number>();
  for (
    let ordinal = start;
    open && ordinal < Math.min(end, state.totalTurns);
    ordinal++
  ) {
    if (!choices.has(ordinal))
      missing.add(
        Math.floor(ordinal / WEB_SHELL_TURN_INDEX_PAGE_SIZE) *
          WEB_SHELL_TURN_INDEX_PAGE_SIZE,
      );
  }
  // 【補足】Set を文字列化して useEffect の依存値にしている。Set は毎レンダー新しい参照になるため、
  // そのまま依存配列に入れると毎回エフェクトが走ってしまう。文字列なら内容が同じ限り再実行されない。
  const missingPages = [...missing].join(',');
  // 【補足】不足ページを並列に読み込む。current フラグは、エフェクトが再実行／アンマウントされた後に
  // 古い Promise の失敗で state を更新しないためのガード（クリーンアップ関数で false にする）。
  // refreshKey も依存に含め、再読み込み時に同じページでも読み直す。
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
  }, [missingPages, store, refreshKey]);
  // 【補足】refreshKey が初期値から変わったときだけ索引の先頭（最新側）を再取得する。
  // useRef で前回値を覚えておき、初回マウント時には実行しないようにしている。
  useEffect(() => {
    if (refreshed.current === refreshKey) return;
    refreshed.current = refreshKey;
    setFailed(false);
    void store.refreshHead();
  }, [refreshKey, store]);
  // 【補足】ページ読み込み失敗・ストア側の索引エラー・縮退モード（degraded）のいずれかなら
  // 親（TurnCallsPanel）にエラーを通知する。
  useEffect(() => {
    onLoadError(
      failed || state.error?.operation === 'index' || state.mode === 'degraded',
    );
  }, [failed, state.error, state.mode, onLoadError]);
  // 【補足】行を選択したら親へ通知してポップオーバーを閉じる。未読み込みの行（choice 無し）は無視。
  const choose = (ordinal: number) => {
    const choice = choices.get(ordinal);
    if (!choice) return;
    onSelect?.(choice.turnId, choice.recordId, choice.promptId, choice.label);
    setOpen(false);
  };
  // 【補足】描画とキーボード操作（JSX 内にコメントを書かない方針のためここで説明）:
  // - ポップオーバーを開くとき、選択中のターン（無ければ最新ターン）にフォーカスを合わせ、
  //   それがリスト末尾に見える位置までスクロールする。
  // - 開いた直後の自動フォーカスを止め（preventDefault）、代わりに listbox 自体にフォーカスする。
  //   選択肢は aria-activedescendant で示す WAI-ARIA の combobox/listbox パターン。
  // - Enter/Space で決定、Home/End/矢印/PageUp/PageDown でフォーカス移動し、
  //   フォーカス行が見える範囲に入るよう scrollTop を調整する。
  // - 内側の div は全行分の高さを確保し、描画範囲の行だけを absolute + top で配置する。
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        if (value) {
          const ordinal = selected?.[0] ?? Math.max(0, count - 1);
          setFocus(ordinal);
          setTop(Math.max(0, ordinal - VISIBLE_ROWS + 1) * ROW_HEIGHT);
        }
        setOpen(value);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="min-w-0 max-w-64 text-foreground"
          role="combobox"
          aria-label={t('turnCalls.prompt')}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          title={selected?.[1].label ?? label}
        >
          <span className="truncate">
            {selected?.[1].label ?? label ?? t('turnCalls.prompt')}
          </span>
          <ChevronDownIcon size={14} aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-80 max-w-[calc(100vw-2rem)] p-1"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          viewport.current?.focus();
        }}
      >
        {!count && (
          <span role="status">
            {state.mode === 'loading'
              ? t('common.loading')
              : (label ?? t('turnCalls.prompt'))}
          </span>
        )}
        <div
          ref={(element) => {
            viewport.current = element;
            if (element) element.scrollTop = top;
          }}
          id={id}
          role="listbox"
          aria-label={t('turnCalls.prompt')}
          tabIndex={0}
          aria-activedescendant={
            focus >= start && focus < end ? `${id}-${focus}` : undefined
          }
          className="overflow-y-auto overscroll-contain outline-none"
          style={{
            height: Math.min(count, VISIBLE_ROWS) * ROW_HEIGHT,
          }}
          onScroll={(event) => setTop(event.currentTarget.scrollTop)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              choose(focus);
              return;
            }
            const target =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? count - 1
                  : event.key === 'ArrowDown'
                    ? focus + 1
                    : event.key === 'ArrowUp'
                      ? focus - 1
                      : event.key === 'PageDown'
                        ? focus + VISIBLE_ROWS
                        : event.key === 'PageUp'
                          ? focus - VISIBLE_ROWS
                          : undefined;
            if (target === undefined || !count) return;
            event.preventDefault();
            const next = Math.max(0, Math.min(count - 1, target));
            setFocus(next);
            const element = event.currentTarget;
            if (next * ROW_HEIGHT < element.scrollTop)
              element.scrollTop = next * ROW_HEIGHT;
            else if (
              (next + 1) * ROW_HEIGHT >
              element.scrollTop + VISIBLE_ROWS * ROW_HEIGHT
            )
              element.scrollTop = (next + 1 - VISIBLE_ROWS) * ROW_HEIGHT;
            setTop(element.scrollTop);
          }}
        >
          <div className="relative" style={{ height: count * ROW_HEIGHT }}>
            {Array.from({ length: end - start }, (_, index) => {
              const ordinal = start + index;
              const choice = choices.get(ordinal);
              return (
                <div
                  key={ordinal}
                  id={`${id}-${ordinal}`}
                  role="option"
                  aria-selected={selected?.[0] === ordinal}
                  aria-disabled={!choice}
                  aria-posinset={ordinal + 1}
                  aria-setsize={count}
                  title={choice?.label}
                  className={`absolute flex w-full cursor-default items-center gap-2 rounded-sm px-2 text-sm ${focus === ordinal ? 'bg-accent text-accent-foreground' : ''}`}
                  style={{ top: ordinal * ROW_HEIGHT, height: ROW_HEIGHT }}
                  onMouseMove={() => setFocus(ordinal)}
                  onClick={() => choose(ordinal)}
                >
                  <span className="truncate">
                    {choice?.label ?? t('common.loading')}
                  </span>
                  {selected?.[0] === ordinal && (
                    <CheckIcon
                      size={14}
                      className="ml-auto shrink-0"
                      aria-hidden="true"
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
