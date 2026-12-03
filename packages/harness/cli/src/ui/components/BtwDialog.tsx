/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * BtwDialog — view over one /btw side question.
 *
 * The request itself lives in `btwHistoryStore`; this panel only renders it.
 * Unmounting the panel (another dialog replaced it) leaves the request
 * running. Esc is the only path that cancels a running request.
 *
 * Earlier exchanges are captured when the panel mounts and can be browsed
 * with Shift+←/→ or [ ] (stopping at either end) and with Tab / Shift+Tab
 * (wrapping back to the current answer). `x` removes exactly that captured
 * set, so an answer that lands while the panel is open is kept.
 */
// BtwDialog は /btw の脇の質問を1件表示する。
// 依頼は btwHistoryStore が保持するため、別の画面に置き換わっても実行は続き、実行中の依頼を取り消す操作は Esc だけ。
// 画面を開いた時点の過去のやり取りは Shift と左右キーか角括弧キーでたどれ、両端では止まる。
// Tab と Shift+Tab では現在の回答に循環する。
// x が削除するのは開いた時点の履歴だけなので、表示中に届いた回答は残る。

import type React from 'react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Box, Text } from 'ink';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import { Scrollable, type ScrollableHandle } from './shared/Scrollable.js';
import { CliSpinner } from './CliSpinner.js';
import { MarkdownDisplay } from '../utils/MarkdownDisplay.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useTimer } from '../hooks/useTimer.js';
import { useSettings } from '../contexts/SettingsContext.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
  type ActionHandler,
} from '../contexts/ActionHandlerRegistry.js';
import type { ShortcutHint } from '../hooks/useContainerKeyboard.js';
import { theme } from '../semantic-colors.js';
import { useI18nService } from '../i18n/index.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import {
  btwHistoryStore,
  type BtwExchange,
  type BtwHistoryStore,
  type BtwRequest,
  type BtwRetryState,
} from '../state/btwHistoryStore.js';

// 【補足】このファイルの役割（上の説明の補足）:
// `/btw <質問>`（by the way = ついでに聞く）は、メインの会話の流れを止めずに脇で質問できるコマンド。
// commands/btwCommand.tsx が質問を btwHistoryStore（ui/state/btwHistoryStore.ts）に登録して
// モデルへの問い合わせを開始し、このダイアログを custom_dialog として表示する。
// このコンポーネントはストアの状態を表示するだけで、問い合わせ処理自体は持たない。
// 主な操作: Esc=閉じる（実行中なら中断）、↑↓=回答のスクロール、Shift+←/→ や [ ] / Tab=過去のやり取りの閲覧、
// c=表示中の回答をクリップボードへコピー、x=開いた時点の過去履歴を削除。

/** Earlier exchanges listed above the current question. */
// 現在の質問の上に表示する、以前のやり取り。
const HISTORY_WINDOW = 5;
const SCROLL_STEP_ROWS = 3;
/**
 * Rows used by everything except the answer body: dialog title and separator,
 * question line, spacing, and the hint footer. Matches the reference layout.
 */
// タイトルと区切り、質問の行、余白、フッターのヒントが使う行数。
// 回答本文以外の高さを基準のレイアウトに合わせる。
const DIALOG_CHROME_ROWS = 11;
const MIN_BODY_ROWS = 5;
const COPY_FEEDBACK_MS = 2000;
const MARKDOWN_HORIZONTAL_INSET = 6;
const MIN_MARKDOWN_WIDTH = 20;

interface BtwDialogProps {
  /** Request id; for an answered exchange this is also the exchange id. */
  // 依頼の ID。
  // 回答済みならやり取りの ID でもある。
  requestId: string;
  onClose: () => void;
  /** Injected in tests; defaults to the session store. */
  // テスト時に差し替えられる。
  // 既定ではセッションのストアを使う。
  store?: BtwHistoryStore;
}

type CopyFeedback = { kind: 'copied' | 'failed' } | null;

export const BtwDialog: React.FC<BtwDialogProps> = ({
  requestId,
  onClose,
  store = btwHistoryStore,
}) => {
  const i18n = useI18nService();
  const settings = useSettings();
  const { columns, rows } = useTerminalSize();
  // 【補足】useSyncExternalStore は React 外部のストア（ここでは btwHistoryStore）を購読する標準フック。
  // ストアが変化すると getSnapshot の結果が変わり、このコンポーネントが再描画される。
  // requests は実行中/結果待ちの依頼、exchanges は完了済みの質問と回答の組。
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);

  const request = snapshot.requests.find((entry) => entry.id === requestId);
  const exchange = snapshot.exchanges.find((entry) => entry.id === requestId);
  const question = request?.question ?? exchange?.question;

  // 【補足】過去履歴として扱うやり取りの ID 集合を、マウント時に 1 回だけ確定させる
  // （useState に関数を渡すと初回描画時のみ実行される「遅延初期化」）。
  // 表示中に新しく完了した回答はこの集合に含まれないので、x で消されることも閲覧対象になることもない。
  const [historyIds] = useState(
    () =>
      new Set(
        store
          .getSnapshot()
          .exchanges.filter((entry) => entry.id !== requestId)
          .map((entry) => entry.id),
      ),
  );
  const history = useMemo(
    () => snapshot.exchanges.filter((entry) => historyIds.has(entry.id)),
    [historyIds, snapshot.exchanges],
  );

  const [selectedIndex, setSelectedIndexState] = useState<number | null>(null);
  // Mirrors selectedIndex so keys delivered in the same tick build on each
  // other instead of all starting from the last render.
  // selectedIndex と同じ値を保持する。
  // 同じイベント処理の間に届いた複数のキー入力が、最後に描画した値から毎回やり直さず、直前の入力の結果を引き継げる。
  const selectedIndexRef = useRef<number | null>(null);
  const setSelectedIndex = useCallback((index: number | null) => {
    selectedIndexRef.current = index;
    setSelectedIndexState(index);
  }, []);
  const selected =
    selectedIndex !== null && selectedIndex < history.length
      ? history[selectedIndex]
      : undefined;

  const scrollRef = useRef<ScrollableHandle>(null);
  const [canScroll, setCanScroll] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedback>(null);

  // A reset (new session) removes the request; there is nothing left to show.
  // 新しいセッションへの切り替えで依頼が消えると、表示する内容もなくなる。
  const isMissing = question === undefined;
  useEffect(() => {
    if (isMissing) onClose();
  }, [isMissing, onClose]);

  // 【補足】「コピーしました/失敗しました」のヒント表示を 2 秒後に元に戻すタイマー。
  useEffect(() => {
    if (!copyFeedback) return;
    const timer = setTimeout(() => setCopyFeedback(null), COPY_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copyFeedback]);

  const displayedAnswer = selected
    ? selected.response
    : answerOf(request, exchange);

  // 【補足】Esc で閉じる時だけ実行中の依頼を中断（abort）する。
  // 他のダイアログに置き換わってアンマウントされた場合は、この関数を通らないので依頼は継続する。
  const handleClose = useCallback(() => {
    store.abort(requestId);
    onClose();
  }, [store, requestId, onClose]);

  // 【補足】履歴を 1 つ前/後に移動する。現在値は state ではなく ref から読む（連続キー入力対策、上記参照）。
  // 移動したら回答欄のスクロールを先頭に戻す（大きな負数分だけ上へスクロール）。
  const browse = useCallback(
    (direction: 'older' | 'newer', wrap = false) => {
      const count = history.length;
      if (count === 0) return;
      const stored = selectedIndexRef.current;
      const current = stored !== null && stored < count ? stored : null;
      const next = nextHistoryIndex(current, count, direction, wrap);
      if (next === current) return;
      setSelectedIndex(next);
      scrollRef.current?.scrollBy(-Number.MAX_SAFE_INTEGER);
    },
    [history.length, setSelectedIndex],
  );

  const actionHandlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      // Bare ←/→ do nothing here; consume them so no other layer sees them.
      // 修飾キーなしの左右キーはここで受け取って何もせず、他の画面に伝えない。
      'dialog:navigate:left': () => true,
      'dialog:navigate:right': () => true,
      // Consumed even without history: an unhandled Shift+Tab falls through
      // to the global permission-mode cycle behind the panel.
      // 履歴がなくても Shift+Tab を受け取る。
      // そのまま伝えると、パネルの背後で全体の権限モードが切り替わってしまう。
      'dialog:tab:next': () => {
        browse('older', true);
        return true;
      },
      'dialog:tab:previous': () => {
        browse('newer', true);
        return true;
      },
      'dialog:navigate:up': () => {
        scrollRef.current?.scrollBy(-SCROLL_STEP_ROWS);
        return true;
      },
      'dialog:navigate:down': () => {
        scrollRef.current?.scrollBy(SCROLL_STEP_ROWS);
        return true;
      },
    }),
    [browse],
  );
  useRegisterActionHandlers('Dialog', actionHandlers);

  const fallbackHandler = useCallback<ActionHandler>(
    (key) => {
      if (key.ctrl || key.alt || key.cmd) return false;
      if (key.shift && (key.name === 'left' || key.name === 'right')) {
        browse(key.name === 'left' ? 'older' : 'newer');
        return true;
      }
      // Match the name: under the kitty protocol the sequence is the raw
      // escape, and a pasted "[" arrives named 'paste'.
      // 入力の名前で判定する。
      // kitty プロトコルでのシーケンスは生のエスケープ列であり、貼り付けられた「[」には paste という名前が付く。
      if (!key.shift && (key.name === '[' || key.name === ']')) {
        browse(key.name === '[' ? 'older' : 'newer');
        return true;
      }
      if (key.sequence === 'c' && displayedAnswer) {
        copyToClipboard(displayedAnswer, settings.merged).then(
          () => setCopyFeedback({ kind: 'copied' }),
          () => setCopyFeedback({ kind: 'failed' }),
        );
        return true;
      }
      if (key.sequence === 'x' && history.length > 0) {
        store.removeExchanges(history.map((entry) => entry.id));
        setSelectedIndex(null);
        return true;
      }
      return false;
    },
    [
      browse,
      displayedAnswer,
      history,
      setSelectedIndex,
      settings.merged,
      store,
    ],
  );
  useRegisterFallbackHandler('Dialog', fallbackHandler);

  if (question === undefined) return null;

  // 【補足】レイアウト計算: 表示する履歴行数（「N earlier」「N later」の行を含む）を求め、
  // 端末の行数から固定部分と履歴を引いた残りを回答本文の高さにする。
  // 本文が MIN_BODY_ROWS 未満になるなら履歴一覧を隠す。
  const window = historyWindow(history.length, selected ? selectedIndex : null);
  const historyRows =
    window.end -
    window.start +
    (window.start > 0 ? 1 : 0) +
    (window.end < history.length ? 1 : 0);
  // Short terminals give the answer body priority over the history list.
  // 縦の短い端末では、履歴一覧より回答本文の表示領域を優先する。
  const showHistory =
    history.length > 0 &&
    rows - DIALOG_CHROME_ROWS - historyRows >= MIN_BODY_ROWS;
  const bodyRows = Math.max(
    MIN_BODY_ROWS,
    rows - DIALOG_CHROME_ROWS - (showHistory ? historyRows : 0),
  );
  const markdownWidth = Math.max(
    MIN_MARKDOWN_WIDTH,
    columns - MARKDOWN_HORIZONTAL_INSET,
  );

  const extraHints: ShortcutHint[] = [];
  if (history.length > 0) {
    extraHints.push({ label: i18n.get('commands.btw.hint.browse'), order: 10 });
  }
  if (canScroll) {
    extraHints.push({ label: i18n.get('commands.btw.hint.scroll'), order: 20 });
  }
  if (displayedAnswer) {
    extraHints.push({
      label:
        copyFeedback?.kind === 'copied'
          ? i18n.get('commands.btw.hint.copied')
          : copyFeedback?.kind === 'failed'
            ? i18n.get('commands.btw.hint.copyFailed')
            : i18n.get('commands.btw.hint.copy'),
      order: 30,
    });
  }
  if (history.length > 0) {
    extraHints.push({
      label: i18n.get('commands.btw.hint.clearHistory'),
      order: 40,
    });
  }

  const renderMarkdown = (text: string, isPending: boolean) => (
    <MarkdownDisplay
      text={text}
      isPending={isPending}
      terminalWidth={markdownWidth}
    />
  );

  // 【補足】回答欄の表示内容を決める:
  // 1. 表示すべき回答（履歴で選択中のもの、または完了した回答）があれば Markdown で表示。
  // 2. まだ結果が出ていない（outcome === null）なら、ストリーミング途中の文章があればそれを、
  //    無ければ「回答中…」またはリトライ待ちの表示（BtwWaiting）。
  // 3. 結果が空 / 失敗 / キャンセルならそれぞれのメッセージ。
  const renderBody = (): React.ReactNode => {
    if (displayedAnswer !== undefined) {
      return renderMarkdown(displayedAnswer, false);
    }
    if (!request) return null;
    const { outcome } = request;
    if (outcome === null) {
      return request.streamingText ? (
        renderMarkdown(request.streamingText, true)
      ) : (
        <BtwWaiting retry={request.retry} />
      );
    }
    switch (outcome.kind) {
      case 'empty':
        return <Text dimColor>{i18n.get('commands.btw.noResponse')}</Text>;
      case 'failed':
        return (
          <Text color={theme.status.error}>
            {i18n.get('commands.btw.error', { message: outcome.error })}
          </Text>
        );
      case 'cancelled':
        return <Text dimColor>{i18n.get('commands.btw.cancelled')}</Text>;
      default:
        return null;
    }
  };

  const questionLineText =
    selected && !showHistory ? selected.question : question;

  return (
    <BaseTabDialog
      title={i18n.get('commands.btw.title')}
      onClose={handleClose}
      extraHints={extraHints}
      defaultHintLabels={{ goBack: i18n.get('shortcut.close') }}
    >
      <Box flexDirection="column" paddingX={1}>
        {showHistory && window.start > 0 && (
          <Text dimColor>
            {i18n.get('commands.btw.earlier', { count: window.start })}
          </Text>
        )}
        {showHistory &&
          history
            .slice(window.start, window.end)
            .map((entry, offset) => (
              <HistoryRow
                key={entry.id}
                entry={entry}
                isSelected={window.start + offset === selectedIndex}
              />
            ))}
        {showHistory && window.end < history.length && (
          <Text dimColor>
            {i18n.get('commands.btw.later', {
              count: history.length - window.end,
            })}
          </Text>
        )}
        <Text wrap="truncate-end">
          <Text
            color={selected ? undefined : theme.status.warning}
            bold={!selected}
            dimColor={Boolean(selected)}
          >
            {'/btw '}
          </Text>
          <Text dimColor>{questionLineText}</Text>
        </Text>
        <Box marginTop={1} flexDirection="column">
          <Scrollable
            hasFocus
            maxHeight={bodyRows}
            scrollRef={scrollRef}
            onOverflowChange={setCanScroll}
          >
            {renderBody()}
          </Scrollable>
        </Box>
      </Box>
    </BaseTabDialog>
  );
};

const HistoryRow: React.FC<{ entry: BtwExchange; isSelected: boolean }> = ({
  entry,
  isSelected,
}) => (
  <Text bold={isSelected} dimColor={!isSelected} wrap="truncate-end">
    {'/btw '}
    {entry.question}
  </Text>
);

// 【補足】回答待ちの表示。API がエラー（レート制限 429、過負荷 529、認証 401/403 など）を返して
// 自動リトライ待ちの場合は、理由と「あと N 秒・試行 M/最大回数」を表示する。
// useTimer で定期的に再描画させ、残り秒数のカウントダウンを進める。
const BtwWaiting: React.FC<{ retry: BtwRetryState | null }> = ({ retry }) => {
  const i18n = useI18nService();
  useTimer(retry !== null, retry);

  if (!retry) {
    return (
      <Box>
        <CliSpinner type="dots" />
        <Text color={theme.status.warning}>
          {' '}
          {i18n.get('commands.btw.answering')}
        </Text>
      </Box>
    );
  }

  const seconds = Math.max(0, Math.ceil((retry.retryAt - Date.now()) / 1000));
  return (
    <Box>
      <CliSpinner type="dots" />
      <Text color={theme.status.warning}>
        {' '}
        {i18n.get(retryStatusKey(retry.status))}
      </Text>
      <Text dimColor>
        {i18n.get('commands.btw.retry.detail', {
          seconds,
          attempt: retry.attempt,
          maxRetries: retry.maxRetries,
        })}
      </Text>
    </Box>
  );
};

// 【補足】表示する回答文を取り出す。依頼（request）が残っていればその結果（answered/synthetic の場合のみ）、
// 依頼が無ければ完了済みやり取り（exchange）の回答を使う。結果未確定なら undefined。
function answerOf(
  request: BtwRequest | undefined,
  exchange: BtwExchange | undefined,
): string | undefined {
  const outcome = request?.outcome;
  if (
    outcome &&
    (outcome.kind === 'answered' || outcome.kind === 'synthetic')
  ) {
    return outcome.response;
  }
  return request ? undefined : exchange?.response;
}

// 【補足】HTTP ステータスコードから、リトライ理由を表す i18n（多言語化）メッセージのキーを選ぶ。
// `as const` を付けると戻り値の型が string ではなく具体的な文字列リテラル型になり、
// i18n.get() に存在するキーだけを渡していることを型でチェックできる。
function retryStatusKey(status: number | null) {
  switch (status) {
    case 429:
      return 'commands.btw.retry.rateLimited' as const;
    case 529:
      return 'commands.btw.retry.overloaded' as const;
    case 401:
    case 403:
      return 'commands.btw.retry.authentication' as const;
    default:
      return 'commands.btw.retry.generic' as const;
  }
}

/**
 * The selection after one browse step. History runs oldest (0) to newest
 * (count - 1) and `null` is the current answer. Without `wrap` both ends are
 * sticky; with it, stepping past either end lands on the current answer.
 */
// 1回の移動後の選択位置を求める。
// 履歴は古い順に0から count - 1 まで、null は現在の回答を指す。
// wrap が無効なら両端で止まり、有効なら端を越えた時点で現在の回答に移る。
function nextHistoryIndex(
  current: number | null,
  count: number,
  direction: 'older' | 'newer',
  wrap: boolean,
): number | null {
  if (direction === 'older') {
    if (current === null) return count - 1;
    if (current > 0) return current - 1;
    return wrap ? null : 0;
  }
  if (current === null) return wrap ? 0 : null;
  return current + 1 < count ? current + 1 : null;
}

/** The slice of history rows to show; it follows the selection. */
// 選択位置に合わせて表示する履歴行の範囲。
// 【補足】未選択なら最新の HISTORY_WINDOW 件、選択中なら選択行が窓の末尾に入るよう範囲をずらす。
function historyWindow(
  count: number,
  selectedIndex: number | null,
): { start: number; end: number } {
  const end =
    selectedIndex === null
      ? count
      : Math.min(count, Math.max(selectedIndex + 1, HISTORY_WINDOW));
  return { start: Math.max(0, end - HISTORY_WINDOW), end };
}
