/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI arena dialogs (M4 deep-fidelity port of ink arena/*):
 *
 *  - start:  MultiSelect over config.getAllConfiguredModels() (runtime /
 *    image-only models filtered out, qwen-oauth disabled); confirming fills
 *    the composer with `/arena start --models …` — the dialog never launches
 *    the session itself, exactly like ink's handleArenaModelsSelected.
 *  - status: live agent table (status/time/tokens/rounds/tools) refreshed on
 *    an interval, reading AgentInteractive stats for in-process backends.
 *  - stop:   cleanup vs preserve radio, then cancel → settle → cleanup via
 *    the ArenaManager, reporting progress as chat messages.
 *  - select: winner picker with per-agent diff stats, p/d preview panes and
 *    x discard; applying runs applyAgentResult + cleanupArenaRuntime.
 *
 * 日本語
 * OpenTUI 版の Arena ダイアログ群（ink の arena/* を忠実に移植した M4 版）:
 *
 *  - start:  config.getAllConfiguredModels() に対する複数選択（ランタイムモデル /
 *    画像専用モデルは除外、qwen-oauth は選択不可）。確定すると入力欄に
 *    `/arena start --models …` を書き込む — ダイアログ自身はセッションを開始しない。
 *    これは ink の handleArenaModelsSelected とまったく同じ。
 *  - status: エージェントの状況表（状態/時間/トークン/ラウンド/ツール）を一定間隔で更新して表示。
 *    インプロセスのバックエンドでは AgentInteractive の統計を読む。
 *  - stop:   クリーンアップか保持（preserve）かのラジオ選択。その後 ArenaManager を通じて
 *    キャンセル → 収束待ち → クリーンアップを行い、進捗をチャットメッセージで報告する。
 *  - select: 勝者の選択。エージェントごとの差分統計、p/d のプレビューペイン、x で全破棄。
 *    適用すると applyAgentResult + cleanupArenaRuntime を実行する。
 */

// 【補足】このファイルの役割:
// 「Arena」は同じタスクを複数モデルのエージェントに並行で解かせ（各々別の Git worktree で作業）、
// 結果を比較して勝者の変更をワークスペースに適用する機能。このファイルはその 4 つのダイアログ
// （start/status/stop/select）の OpenTUI 版 React コンポーネント。
// - 呼び出し元: opentui-dialog-mount.tsx が OpenTuiArenaDialog を mode 付きでマウントする
//   （mode は commands-registry.ts の routeDialogToOpenTui が arena_start 等から決める）。
// - 実際の処理は core の ArenaManager（config.getArenaManager()）が担い、ここは表示とキー操作のみ。
// - コードの多くは「ダイアログ領域の行数予算（row budget）」計算: 枠は縮まない（flexShrink=0）ため、
//   描画する行数を事前に数えてリストのウィンドウ幅を決め、領域からはみ出さないようにしている。
// 【補足】`@opentui/react` はターミナル UI を React で描画するライブラリ。`<box>`/`<text>` が
// DOM の div/span に相当する独自要素で、`useKeyboard` でキー入力を受け取る。
import { useEffect, useMemo, useState } from 'react';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import {
  ArenaSessionStatus,
  AuthType,
  DISPLAY_MODE,
  isSettledStatus,
  isSuccessStatus,
  type AgentStatsSummary,
  type ArenaAgentResult,
  type ArenaAgentState,
  type Config,
  type InProcessBackend,
} from '@qwen-code/qwen-code-core';
import { formatDuration } from '../utils/formatters.js';
import { getArenaStatusLabel } from '../utils/displayUtils.js';
import { toOriginalKey } from './key-map.js';
import {
  clipToRows,
  findNextEnabledIndex,
  getSelectionScrollOffset,
  wrappedRows,
} from './dialogs-core.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import { dialogAreaWidth } from './dialogs-shared.js';
import {
  clipToWidth,
  getCachedStringWidth,
  sanitizeTerminalLine,
  truncateToWidth,
} from '../utils/textUtils.js';
import { C } from './theme.js';
import { useBatchSafeCursor, useBatchSafeState } from './batch-cursor.js';

export type ArenaDialogMode = 'start' | 'select' | 'stop' | 'status';

// 【補足】4 つの Arena ダイアログ共通の props（React コンポーネントの引数）。
export interface OpenTuiArenaDialogProps {
  config?: Config;
  mode: ArenaDialogMode;
  onClose: () => void;
  /** Command-style chat messages (ink addItem parity). （コマンド出力風のチャットメッセージを出す。ink の addItem と同等） */
  notify: (text: string, level?: 'info' | 'error') => void;
  /** ink handleArenaModelsSelected: fill the composer, keep it unsubmitted. （ink の handleArenaModelsSelected と同等: 入力欄にテキストを入れるが送信はしない） */
  onFillInput?: (text: string) => void;
  /** The popup region's row budget; the model and agent lists window from it. （ポップアップ領域の行数予算。モデル一覧・エージェント一覧はこの範囲で表示ウィンドウを決める） */
  availableTerminalHeight?: number;
}

// 【補足】以下は表示文言と表示パラメータの定数。
// STATUS/IN_PROCESS_REFRESH_INTERVAL_MS は status ダイアログの再描画間隔（インプロセスは高頻度）、
// DETAILED_DIFF_MAX_LINES は詳細差分ペインに出す最大行数。

const MODEL_PROVIDERS_DOCUMENTATION_URL =
  'https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/#modelproviders';
const ARENA_NO_MODELS = 'No models available. Please configure models first.';
const ARENA_OAUTH_NOTE = 'Note: qwen-oauth models are not supported in Arena.';
const ARENA_NEED_MORE = 'Arena requires at least 2 models. To add more:';
const ARENA_ADD_VIA_AUTH =
  '  - Run /auth to set up a Coding Plan (includes multiple models)';
const ARENA_ADD_VIA_SETTINGS =
  '  - Or configure modelProviders in settings.json';
const ARENA_MORE_MODELS_GUIDE =
  'Configure more models with the modelProviders guide:';

const STATUS_REFRESH_INTERVAL_MS = 2000;
const IN_PROCESS_REFRESH_INTERVAL_MS = 1000;
const MAX_MODEL_NAME_LENGTH = 35;
const ARENA_SELECT_WINNER = 'Select a winner to apply changes:';
const MAX_TASK_DISPLAY_LENGTH = 60;
const DETAILED_DIFF_MAX_LINES = 180;

// 【補足】文字数（UTF-16 単位）で切り詰め、末尾を「…」にする。表示幅（全角=2）は考慮しない簡易版。
// pad は右寄せ用に左側を空白で埋める（長すぎる場合は切る）。
function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen - 1) + '…';
}

function pad(str: string, len: number): string {
  if (str.length >= len) return str.slice(0, len);
  return ' '.repeat(len - str.length) + str;
}

// 【補足】Arena セッション全体の状態を表示ラベルと色に変換する。
function sessionStatusLabel(status: ArenaSessionStatus): {
  text: string;
  color: string;
} {
  switch (status) {
    case ArenaSessionStatus.RUNNING:
      return { text: 'Running', color: C.green };
    case ArenaSessionStatus.INITIALIZING:
      return { text: 'Initializing', color: C.yellow };
    case ArenaSessionStatus.IDLE:
      return { text: 'Idle', color: C.green };
    case ArenaSessionStatus.COMPLETED:
      return { text: 'Completed', color: C.green };
    case ArenaSessionStatus.CANCELLED:
      return { text: 'Cancelled', color: C.yellow };
    case ArenaSessionStatus.FAILED:
      return { text: 'Failed', color: C.red };
    default:
      return { text: String(status), color: C.dim };
  }
}

// 【補足】全 Arena ダイアログ共通の枠: 罫線の枠、タイトル行、本文（children）、下部のヒント行。
// title は文字列または React 要素（色分けしたタイトル用）を受け付ける。
// 枠の上下罫線＋上下パディング＋タイトル＋ヒント（とその余白）で計 7 行を消費し、
// 各ダイアログの行数予算計算で「frame (7)」として差し引かれる。
function ArenaFrame({
  title,
  hint,
  children,
}: {
  title: React.ReactNode;
  hint: string;
  children?: React.ReactNode;
}) {
  const { width } = useTerminalDimensions();
  // 【補足】下部ヒント行の JSX コメントの訳: ヒントは 1 行分として計上しているので、折り返して
  // 計上外の行に食い込む代わりに、枠の内容幅（領域幅から罫線とパディングを引いた幅）で切り詰める。
  return (
    <box
      flexDirection="column"
      border
      borderColor={C.dim}
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      paddingBottom={1}
      // A shrinkable frame lets a short region squeeze its text rows to zero
      // and paint them over each other; staying natural height keeps the rows
      // contiguous for the region's clip to cut at the tail, as ink does for
      // /stats. The clip cuts child text but not the frame's own border
      // strokes, so a frame taller than the region still paints its border
      // past it, and a body with an explicit height windows itself from the
      // region budget instead of relying on the clip (Decision 71).
      // 縮められる枠だと、狭い領域ではテキスト行がゼロ行まで潰されて互いに重なって描画される。
      // 自然な高さのままにすれば行が連続し、領域のクリップが末尾で切れる（ink の /stats と同じ）。
      // クリップは子のテキストは切るが枠自身の罫線は切らないので、領域より高い枠は罫線が
      // はみ出して描かれる。そのため明示的な高さを持つ本文は、クリップに頼らず領域の予算から
      // 自分の表示ウィンドウを決める（Decision 71）。
      flexShrink={0}
    >
      <box flexDirection="row">
        <text fg={C.text} attributes={1}>
          {typeof title === 'string' ? title : ''}
        </text>
        {typeof title !== 'string' ? title : null}
      </box>
      {children}
      <box marginTop={1}>
        <text fg={C.dim}>
          {/* The hint is charged one row, so it clips to the frame's content
              columns (region width less border and padding) instead of
              wrapping onto a row the chrome count never paid for. */}
          {clipToWidth(hint, Math.max(1, dialogAreaWidth(width) - 6))}
        </text>
      </box>
    </box>
  );
}

/** `/arena start` — multi-select of configured models → fill the composer. （`/arena start` — 設定済みモデルを複数選択 → 入力欄に書き込む） */
// 【補足】モデル一覧は useMemo で config が変わったときだけ再計算する。各行のキーは `authType:modelId`。
// 確定（Enter）で 2 つ以上選ばれていれば `/arena start --models a,b ` を入力欄に入れて閉じる。
// ユーザーはその後タスク文を追記して送信する（実際の開始は /arena start コマンド側）。
function ArenaStart({
  config,
  onClose,
  onFillInput,
  availableTerminalHeight: propsRegionHeight,
}: OpenTuiArenaDialogProps) {
  const modelItems = useMemo(() => {
    const all = config?.getAllConfiguredModels?.() ?? [];
    return all
      .filter((m) => !m.isRuntimeModel && !m.imageOnly)
      .map((m) => {
        const token = `${m.authType}:${m.id}`;
        return {
          key: token,
          label: `[${m.authType}] ${m.label}`,
          disabled: m.authType === AuthType.QWEN_OAUTH,
        };
      });
  }, [config]);
  const { cursor, cursorRef, setCursor } = useBatchSafeCursor();
  // Keystrokes of one burst are handled against the render that registered the
  // handler, whose `checked` set is already stale by the second Space.
  // 一度にまとめて届いたキー入力（バースト）は、ハンドラーを登録したときの描画に対して処理されるため、
  // 2 回目の Space の時点では `checked` セットがすでに古くなっている。
  // 【補足】そのため state と同期的に更新される ref（checkedRef.current）を読み書きする
  // useBatchSafeState（batch-cursor.ts）を使う。カーソルの useBatchSafeCursor も同じ理由。
  const {
    value: checked,
    ref: checkedRef,
    setValue: setChecked,
  } = useBatchSafeState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const hasDisabledQwenOauth = modelItems.some((m) => m.disabled);
  const selectableCount = modelItems.filter((m) => !m.disabled).length;
  const needsMoreModels = selectableCount < 2;
  const showMoreModelsHint = selectableCount >= 2 && selectableCount < 3;

  // The frame (7) and the list's margin row come off the region first; the
  // error and guidance blocks pay their own rows, and the model list windows
  // from what is left. A zero-row window refuses the cursor keys and Space —
  // they address a row — while Enter stays live for the checks already made.
  //
  // 日本語
  // まず枠（7 行）とリストの上余白 1 行を領域から差し引く。エラーと案内ブロックはそれぞれ自分の行数を
  // 支払い、モデル一覧は残りの行数で表示ウィンドウを決める。ゼロ行のウィンドウではカーソルキーと
  // Space（行を対象とする操作）を受け付けないが、Enter はすでに済んだ選択のチェックのため有効のまま。
  // 【補足】式中の `8` は「枠 7 行＋リストの marginTop 1 行」。
  const regionHeight = clampDialogHeight(propsRegionHeight);
  const { width } = useTerminalDimensions();
  // Every charged run is measured at the frame's content width — the same
  // width the ArenaFrame hint clips to: a run charged a flat row that wraps
  // (the modelProviders URL is 88 columns) under-pays, and the unshrinkable
  // frame grows past the region by the difference.
  // 計上するテキストはすべて枠の内容幅（ArenaFrame のヒントを切り詰めるのと同じ幅）で測る:
  // 1 行として計上したテキストが折り返すと（modelProviders の URL は 88 桁ある）計上不足になり、
  // 縮まない枠がその差分だけ領域からはみ出す。
  const frameContentWidth = Math.max(1, dialogAreaWidth(width) - 6);
  // Each model row is charged one physical row, so the label — model labels
  // come from the config — is clipped to what the row owns: the frame's
  // content columns less the four columns of the `[x] ` checkbox.
  // モデル行はそれぞれ物理 1 行として計上するので、ラベル（設定由来）はその行が使える幅、
  // つまり枠の内容幅から `[x] ` チェックボックスの 4 桁を引いた幅に切り詰める。
  const modelLabelWidth = Math.max(1, frameContentWidth - 4);
  const errorRows = error ? 1 + wrappedRows(error, frameContentWidth) : 0;
  // The empty branch paints a text row where the list would paint its first
  // model row, so it pays the rows that text wraps into.
  // モデルが 0 件のときは、リストの最初の行の位置にテキストを描くので、そのテキストが折り返す行数分を支払う。
  const emptyRows =
    modelItems.length === 0
      ? wrappedRows(ARENA_NO_MODELS, frameContentWidth)
      : 0;
  // The model list is the dialog's only interactive part, and no key wins an
  // advisory row back, so the list keeps a one-row floor: an advisory block
  // the floor cannot pay does not paint at all. Charging it less than it
  // paints would instead grow the unshrinkable frame past the region's clip.
  //
  // 日本語
  // モデル一覧はこのダイアログ唯一の操作対象で、案内（advisory）行を取り戻すキーは無いので、
  // 一覧には最低 1 行を確保する: その下限を守ると払えない案内ブロックは描画自体しない。
  // 描画行数より少なく計上すると、縮まない枠が領域のクリップを越えて伸びてしまう。
  // 【補足】案内ブロックは「qwen-oauth 非対応の注記＋モデル不足の案内」と「モデル追加ガイド」の 2 つで、
  // 前者を優先して advisoryRows の範囲に収まる場合のみ表示する。regionHeight が undefined
  // （領域制限なし）なら無限大扱いで常に表示。
  const advisoryRows =
    regionHeight === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(0, regionHeight - 8 - emptyRows - errorRows - 1);
  const guidanceBlockRows =
    hasDisabledQwenOauth || needsMoreModels
      ? 1 +
        (hasDisabledQwenOauth
          ? wrappedRows(ARENA_OAUTH_NOTE, frameContentWidth)
          : 0) +
        (needsMoreModels
          ? wrappedRows(ARENA_NEED_MORE, frameContentWidth) +
            wrappedRows(ARENA_ADD_VIA_AUTH, frameContentWidth) +
            wrappedRows(ARENA_ADD_VIA_SETTINGS, frameContentWidth)
          : 0)
      : 0;
  const moreModelsBlockRows = showMoreModelsHint
    ? 1 +
      wrappedRows(ARENA_MORE_MODELS_GUIDE, frameContentWidth) +
      wrappedRows(MODEL_PROVIDERS_DOCUMENTATION_URL, frameContentWidth)
    : 0;
  const showGuidance =
    (hasDisabledQwenOauth || needsMoreModels) &&
    guidanceBlockRows <= advisoryRows;
  const guidanceRows = showGuidance ? guidanceBlockRows : 0;
  const showMoreModelsGuide =
    showMoreModelsHint && moreModelsBlockRows <= advisoryRows - guidanceRows;
  const moreModelsRows = showMoreModelsGuide ? moreModelsBlockRows : 0;
  const modelWindowRows =
    regionHeight === undefined
      ? modelItems.length
      : Math.max(
          0,
          regionHeight -
            8 -
            emptyRows -
            errorRows -
            guidanceRows -
            moreModelsRows,
        );
  const modelOffset = getSelectionScrollOffset(
    cursor,
    modelItems.length,
    modelWindowRows,
  );

  // 【補足】キー操作: Esc=閉じる、↑↓=選択可能な行へ移動（disabled を飛ばす）、Space=チェック切替、
  // Enter=確定。toOriginalKey は OpenTUI のキーイベントを ink 互換の形に変換する（key-map.ts）。
  useKeyboard((key) => {
    const o = toOriginalKey(key);
    // The error's rows can take the window to zero, where the refusal keeps
    // Space off the only rows that could satisfy the message; the next key
    // clears it, so the window comes back. (The zero-row refusal itself
    // stays: this key's closure still saw no painted row.)
    // エラーの行数のせいでウィンドウがゼロ行になりうる。そのとき拒否処理により、メッセージを解消できる
    // 唯一の行に対する Space が効かなくなる。次のキー入力でエラーを消すので、ウィンドウは戻ってくる。
    // （ゼロ行の拒否自体は残る: このキーのクロージャはまだ描画行が無い状態を見ている。）
    if (error) setError(null);
    if (o.name === 'escape') {
      onClose();
    } else if (o.name === 'up' || o.name === 'down') {
      if (modelWindowRows < 1) return;
      setCursor(findNextEnabledIndex(modelItems, cursorRef.current, o.name));
    } else if (o.name === 'space') {
      if (modelWindowRows < 1) return;
      const item = modelItems[cursorRef.current];
      if (!item || item.disabled) return;
      const next = new Set(checkedRef.current);
      if (next.has(item.key)) next.delete(item.key);
      else next.add(item.key);
      setChecked(next);
    } else if (o.name === 'return') {
      if (checkedRef.current.size < 2) {
        setError('Please select at least 2 models to start an Arena session.');
        return;
      }
      const values = modelItems
        .filter((m) => checkedRef.current.has(m.key))
        .map((m) => m.key);
      onFillInput?.(`/arena start --models ${values.join(',')} `);
      onClose();
    }
  });

  return (
    <ArenaFrame
      title="Select Models"
      hint="Space to toggle, Enter to confirm, Esc to cancel"
    >
      {modelItems.length === 0 ? (
        <box marginTop={1}>
          <text fg={C.yellow}>{ARENA_NO_MODELS}</text>
        </box>
      ) : (
        <box flexDirection="column" marginTop={1}>
          {modelItems
            .slice(modelOffset, modelOffset + modelWindowRows)
            .map((m, i0) => {
              const i = modelOffset + i0;
              return (
                <box key={m.key} flexDirection="row">
                  <text
                    fg={m.disabled ? C.dim : i === cursor ? C.accent : C.dim}
                  >
                    {checked.has(m.key) ? '[x] ' : '[ ] '}
                  </text>
                  <text
                    fg={m.disabled ? C.dim : i === cursor ? C.text : C.dim}
                    attributes={!m.disabled && i === cursor ? 1 : 0}
                  >
                    {truncateToWidth(
                      sanitizeTerminalLine(m.label),
                      modelLabelWidth,
                    )}
                  </text>
                </box>
              );
            })}
        </box>
      )}
      {error && (
        <box marginTop={1}>
          <text fg={C.red}>{error}</text>
        </box>
      )}
      {showGuidance && (
        <box marginTop={1} flexDirection="column">
          {hasDisabledQwenOauth && (
            <text fg={C.yellow}>{ARENA_OAUTH_NOTE}</text>
          )}
          {needsMoreModels && (
            <>
              <text fg={C.yellow}>{ARENA_NEED_MORE}</text>
              <text fg={C.yellow}>{ARENA_ADD_VIA_AUTH}</text>
              <text fg={C.yellow}>{ARENA_ADD_VIA_SETTINGS}</text>
            </>
          )}
        </box>
      )}
      {showMoreModelsGuide && (
        <box marginTop={1} flexDirection="column">
          <text fg={C.dim}>{ARENA_MORE_MODELS_GUIDE}</text>
          <text fg={C.dim}>{MODEL_PROVIDERS_DOCUMENTATION_URL}</text>
        </box>
      )}
    </ArenaFrame>
  );
}

// 【補足】エージェントの経過時間。完了済みなら確定した所要時間、実行中なら開始からの経過時間。
function agentElapsedMs(agent: ArenaAgentState): number {
  if (isSettledStatus(agent.status)) return agent.stats.durationMs;
  return Date.now() - agent.startedAt;
}

/** `/arena status` — live agent stats table. （`/arena status` — エージェント統計のライブ表示表） */
// 【補足】setTick は再描画を起こすためだけの state（値は使わない）。setInterval で定期的に
// インクリメントし、そのたびに ArenaManager から最新状態を読み直して描画する。
// useEffect の戻り値（clearInterval）はアンマウント時・依存値変更時のクリーンアップ。
// インプロセス実行のときは各エージェントの AgentInteractive から最新統計（liveStats）を取り、
// 無ければ ArenaAgentState の統計にフォールバックする（`??`）。
function ArenaStatus({ config, onClose }: OpenTuiArenaDialogProps) {
  const manager = config?.getArenaManager?.() ?? null;
  const { width } = useTerminalDimensions();
  const [, setTick] = useState(0);

  const backend = manager?.getBackend();
  const isInProcess = backend?.type === DISPLAY_MODE.IN_PROCESS;
  const inProcessBackend = isInProcess ? (backend as InProcessBackend) : null;

  useEffect(() => {
    const interval = isInProcess
      ? IN_PROCESS_REFRESH_INTERVAL_MS
      : STATUS_REFRESH_INTERVAL_MS;
    const timer = setInterval(() => setTick((t) => t + 1), interval);
    return () => clearInterval(timer);
  }, [isInProcess]);

  useKeyboard((key) => {
    const o = toOriginalKey(key);
    if (o.name === 'escape' || o.name === 'return' || o.name === 'q') {
      onClose();
    }
  });

  if (!manager) {
    return (
      <ArenaFrame title="Arena Status" hint="Esc to close">
        <box marginTop={1}>
          <text fg={C.dim}>{'No running Arena session found.'}</text>
        </box>
      </ArenaFrame>
    );
  }

  const sessionLabel = sessionStatusLabel(manager.getSessionStatus());
  const agents = manager.getAgentStates();
  const task = truncate(manager.getTask() ?? '', MAX_TASK_DISPLAY_LENGTH);

  const liveStats = new Map<string, AgentStatsSummary>();
  if (inProcessBackend) {
    for (const agent of agents) {
      const interactive = inProcessBackend.getAgent(agent.agentId);
      if (interactive) liveStats.set(agent.agentId, interactive.getStats());
    }
  }

  const colStatus = 14;
  const colTime = 8;
  const colTokens = 10;
  const colRounds = 8;
  const colTools = 8;
  const innerWidth = Math.max(10, (width ?? 80) - 6);

  return (
    <ArenaFrame
      title={
        <>
          <text fg={C.text} attributes={1}>
            {'Arena Status'}
          </text>
          <text fg={C.dim}>{' · '}</text>
          <text fg={sessionLabel.color}>{sessionLabel.text}</text>
        </>
      }
      hint="Esc to close"
    >
      <box marginTop={1} flexDirection="row">
        <text fg={C.dim}>{'Task: '}</text>
        <text fg={C.text}>{`"${task}"`}</text>
      </box>
      <box marginTop={1} flexDirection="row">
        <box flexGrow={1}>
          <text fg={C.dim} attributes={1}>
            {'Agent'}
          </text>
        </box>
        <box width={colStatus} justifyContent="flex-end">
          <text fg={C.dim} attributes={1}>
            {'Status'}
          </text>
        </box>
        <box width={colTime} justifyContent="flex-end">
          <text fg={C.dim} attributes={1}>
            {'Time'}
          </text>
        </box>
        <box width={colTokens} justifyContent="flex-end">
          <text fg={C.dim} attributes={1}>
            {'Tokens'}
          </text>
        </box>
        <box width={colRounds} justifyContent="flex-end">
          <text fg={C.dim} attributes={1}>
            {'Rounds'}
          </text>
        </box>
        <box width={colTools} justifyContent="flex-end">
          <text fg={C.dim} attributes={1}>
            {'Tools'}
          </text>
        </box>
      </box>
      <text fg={C.borderDefault}>{'─'.repeat(innerWidth)}</text>
      {agents.length === 0 ? (
        <text fg={C.dim}>{'No agents registered yet.'}</text>
      ) : (
        agents.map((agent) => {
          const label = truncate(agent.model.modelId, MAX_MODEL_NAME_LENGTH);
          const statusInfo = getArenaStatusLabel(agent.status);
          const live = liveStats.get(agent.agentId);
          const outputTokens = live?.outputTokens ?? agent.stats.outputTokens;
          const rounds = live?.rounds ?? agent.stats.rounds;
          const toolCalls = live?.totalToolCalls ?? agent.stats.toolCalls;
          const okCalls =
            live?.successfulToolCalls ?? agent.stats.successfulToolCalls;
          const failedCalls =
            live?.failedToolCalls ?? agent.stats.failedToolCalls;
          return (
            <box key={agent.agentId} flexDirection="row">
              <box flexGrow={1}>
                <text fg={C.text}>{label}</text>
              </box>
              <box width={colStatus} justifyContent="flex-end">
                <text fg={statusInfo.color}>{statusInfo.text}</text>
              </box>
              <box width={colTime} justifyContent="flex-end">
                <text fg={C.text}>
                  {pad(formatDuration(agentElapsedMs(agent)), colTime - 1)}
                </text>
              </box>
              <box width={colTokens} justifyContent="flex-end">
                <text fg={C.text}>
                  {pad(outputTokens.toLocaleString(), colTokens - 1)}
                </text>
              </box>
              <box width={colRounds} justifyContent="flex-end">
                <text fg={C.text}>{pad(String(rounds), colRounds - 1)}</text>
              </box>
              <box width={colTools} justifyContent="flex-end">
                {failedCalls > 0 ? (
                  <>
                    <text fg={C.green}>{String(okCalls)}</text>
                    <text fg={C.dim}>{'/'}</text>
                    <text fg={C.red}>{String(failedCalls)}</text>
                  </>
                ) : (
                  <text fg={toolCalls > 0 ? C.green : C.text}>
                    {pad(String(toolCalls), colTools - 1)}
                  </text>
                )}
              </box>
            </box>
          );
        })
      )}
    </ArenaFrame>
  );
}

type StopAction = 'cleanup' | 'preserve';

/** `/arena stop` — cleanup vs preserve radio + manager teardown. （`/arena stop` — クリーンアップか保持かのラジオ選択＋マネージャーの後始末） */
// 【補足】初期選択は設定 agents.arena.preserveArtifacts に従う。runStop の手順:
// 1. 多重実行防止フラグを立ててダイアログを閉じる（以降の進捗はチャットメッセージで通知）
// 2. 実行中/初期化中ならエージェントをキャンセル
// 3. 全エージェントが収束するまで待つ（waitForSettled）
// 4. preserve ならランタイムのみ片付け（worktree 等は残す）、cleanup なら全リソースを削除
// 5. Config から ArenaManager を外す
function ArenaStop({ config, onClose, notify }: OpenTuiArenaDialogProps) {
  const [processing, setProcessing] = useState(false);
  const preserveDefault =
    config?.getAgentsSettings?.().arena?.preserveArtifacts ?? false;
  const items: Array<{ key: StopAction; label: string; desc: string }> = [
    {
      key: 'cleanup',
      label: 'Stop and clean up',
      desc: 'Remove all worktrees and session files',
    },
    {
      key: 'preserve',
      label: 'Stop and preserve artifacts',
      desc: 'Keep worktrees and session files for later inspection',
    },
  ];
  const {
    cursor: sel,
    cursorRef: selRef,
    setCursor: setSel,
  } = useBatchSafeCursor(preserveDefault ? 1 : 0);

  const runStop = async (action: StopAction) => {
    if (processing) return;
    setProcessing(true);
    onClose();
    const mgr = config?.getArenaManager?.();
    if (!mgr) {
      notify('No running Arena session found.', 'error');
      return;
    }
    try {
      const status = mgr.getSessionStatus();
      if (
        status === ArenaSessionStatus.RUNNING ||
        status === ArenaSessionStatus.INITIALIZING
      ) {
        notify('Stopping Arena agents…');
        await mgr.cancel();
      }
      await mgr.waitForSettled();
      notify('Cleaning up Arena resources…');
      if (action === 'preserve') {
        await mgr.cleanupRuntime();
      } else {
        await mgr.cleanup();
      }
      config?.setArenaManager?.(null);
      notify(
        action === 'preserve'
          ? 'Arena session stopped. Worktrees and session files were preserved. Use /arena select --discard to manually clean up later.'
          : 'Arena session stopped. All Arena resources (including Git worktrees) were cleaned up.',
      );
    } catch (error) {
      notify(
        `Failed to stop Arena session: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
    }
  };

  useKeyboard((key) => {
    if (processing) return;
    const o = toOriginalKey(key);
    if (o.name === 'escape') {
      onClose();
    } else if (o.name === 'up' || o.name === 'down') {
      setSel(selRef.current === 0 ? 1 : 0);
    } else if (o.name === 'return') {
      void runStop(items[selRef.current]?.key ?? 'cleanup');
    }
  });

  return (
    <ArenaFrame
      title="Stop Arena Session"
      hint="Enter to confirm, Esc to cancel"
    >
      <box marginTop={1}>
        <text fg={C.dim}>{'Choose what to do with Arena artifacts:'}</text>
      </box>
      <box marginTop={1} flexDirection="column">
        {items.map((it, i) => (
          <box key={it.key} flexDirection="row" alignItems="flex-start">
            <box minWidth={2} flexShrink={0}>
              <text fg={i === sel ? C.green : C.text}>
                {i === sel ? '›' : ' '}
              </text>
            </box>
            <box flexDirection="column" flexGrow={1}>
              <text fg={i === sel ? C.green : C.text}>{it.label}</text>
              <text fg={C.dim}>{it.desc}</text>
            </box>
          </box>
        ))}
      </box>
      {preserveDefault && (
        <box marginTop={1}>
          <text fg={C.dim}>
            {'Default: preserve (agents.arena.preserveArtifacts is enabled)'}
          </text>
        </box>
      )}
    </ArenaFrame>
  );
}

// 【補足】unified diff の行種別に応じた色: 追加=緑、削除=赤、ヘッダー（diff --git / @@ / --- / +++）=アクセント色。
function diffLineColor(line: string): string {
  if (line.startsWith('+') && !line.startsWith('+++')) return C.green;
  if (line.startsWith('-') && !line.startsWith('---')) return C.red;
  if (
    line.startsWith('diff --git') ||
    line.startsWith('@@') ||
    line.startsWith('---') ||
    line.startsWith('+++')
  ) {
    return C.accent;
  }
  return C.dim;
}

// 【補足】差分を行に分割し、DETAILED_DIFF_MAX_LINES を超える分は省略行 1 行に置き換える（最大 181 行）。
function visibleDiffLines(diff: string | undefined): string[] {
  if (!diff) return [];
  const lines = diff.split('\n');
  if (lines.length <= DETAILED_DIFF_MAX_LINES) return lines;
  return [
    ...lines.slice(0, DETAILED_DIFF_MAX_LINES),
    `... truncated ${lines.length - DETAILED_DIFF_MAX_LINES} diff lines`,
  ];
}

// 【補足】変更ファイル一覧を先頭 6 件＋「, +N more」の形式に整形する。
function formatFileList(files: string[]): string {
  if (files.length === 0) return 'none';
  const visible = files.slice(0, 6);
  const suffix =
    files.length > visible.length
      ? `, +${files.length - visible.length} more`
      : '';
  return `${visible.join(', ')}${suffix}`;
}

// 【補足】プレビューペインの 1 項目（「Approach: 〜」のようなラベル＋値の組）。
interface AgentPreviewRun {
  label: string;
  value: string;
}

// 【補足】行数予算に合わせて切り詰め済みのプレビューペイン。
interface ClippedAgentPreview {
  title: string;
  runs: AgentPreviewRun[];
  /** The rows the clipped pane paints: its margin and title, then the runs. （切り詰め後のペインが描画する行数: 上余白とタイトル、続いて各項目） */
  rows: number;
}

/**
 * The preview pane's runs, clipped so the pane's row count never exceeds
 * `rowBudget`: the pane's rows come out of the list's window, and the
 * approach run — LLM-generated, with no length bound — can otherwise grow
 * the unshrinkable frame past the clipped region. Runs clip in paint order
 * (the unbounded approach first), and a run the budget can no longer pay
 * does not paint at all. Each run is clipped and re-measured at the width
 * its box actually gets — the pane is indented two columns and each value
 * starts after its label. Undefined when the budget cannot pay the pane's
 * own margin and title.
 *
 * 日本語
 * プレビューペインの各項目を、ペインの行数が `rowBudget` を決して超えないよう切り詰めたもの:
 * ペインの行はリストのウィンドウから差し引かれ、approach の項目（LLM 生成で長さの上限が無い）は
 * そのままだと縮まない枠をクリップ領域の外まで伸ばしうる。項目は描画順（上限の無い approach が最初）に
 * 切り詰め、予算でもう払えない項目は描画自体しない。各項目は、そのボックスが実際に得る幅
 * （ペインは 2 桁字下げされ、値はラベルの後ろから始まる）で切り詰め・再計測する。
 * 予算がペイン自身の余白とタイトルすら払えない場合は undefined。
 *
 * 【補足】rowBudget が undefined（領域制限なし）なら事実上無制限（MAX_SAFE_INTEGER）として扱う。
 */
function clipAgentPreview(
  result: ArenaAgentResult,
  frameContentWidth: number,
  rowBudget: number | undefined,
): ClippedAgentPreview | undefined {
  // Sanitize before measuring: the summary is LLM-generated and the paths
  // are git-derived, and a tab or newline measures zero columns for the clip
  // while the terminal advances it — the charge and the paint must read the
  // same bytes, like the sibling runs in this file.
  // 計測の前にサニタイズする: 要約は LLM 生成でパスは git 由来であり、タブや改行はクリップ計算上は
  // 0 桁と測られるのに端末上はカーソルを進めてしまう — 計上と描画は同じバイト列を読まなければならない
  // （このファイル内の他の項目と同様）。
  // 【補足】sanitizeTerminalLine は制御文字・改行などを除去/置換し、表示幅計算と実際の描画を一致させる。
  // LLM 出力に含まれうるエスケープシーケンスで端末表示が乱されるのを防ぐ意味もある。
  const title = sanitizeTerminalLine(`Quick Preview · ${result.model.modelId}`);
  const naturalRuns: AgentPreviewRun[] = [
    {
      label: 'Approach: ',
      value: sanitizeTerminalLine(
        result.approachSummary ?? 'No approach summary available.',
      ),
    },
    {
      label: 'Major files: ',
      value: sanitizeTerminalLine(
        formatFileList((result.diffSummary?.files ?? []).map((f) => f.path)),
      ),
    },
    {
      label: 'Metrics: ',
      value: `${result.stats.outputTokens.toLocaleString()} tokens · ${formatDuration(result.stats.durationMs)} · ${result.stats.toolCalls} tools`,
    },
  ];
  const runWidth = (label: string) =>
    Math.max(1, frameContentWidth - 2 - getCachedStringWidth(label));
  // The pane's marginTop plus the row(s) its title wraps into.
  // ペインの marginTop と、タイトルが折り返して占める行数。
  const chrome = 1 + wrappedRows(title, frameContentWidth);
  if (rowBudget !== undefined && rowBudget < chrome) return undefined;
  let remaining =
    rowBudget === undefined ? Number.MAX_SAFE_INTEGER : rowBudget - chrome;
  const runs: AgentPreviewRun[] = [];
  let rows = chrome;
  for (const run of naturalRuns) {
    if (remaining < 1) break;
    const width = runWidth(run.label);
    const value = clipToRows(run.value, width, remaining);
    const paid = wrappedRows(value, width);
    runs.push({ label: run.label, value });
    rows += paid;
    remaining -= paid;
  }
  return { title, runs, rows };
}

/**
 * The diff lines a region-capped pane paints: whole lines only, with the
 * last painted row yielded to a truncation marker when the cap cuts.
 *
 * 日本語
 * 領域で上限を設けたペインが描画する差分行: 行は丸ごとのみ描画し、上限で切れる場合は
 * 最後の描画行を省略マーカーに譲る。
 */
function cappedDiffLines(
  lines: string[],
  maxLines: number | undefined,
): string[] {
  if (maxLines === undefined || lines.length <= maxLines) return lines;
  if (maxLines < 1) return [];
  return [
    ...lines.slice(0, maxLines - 1),
    `… ${lines.length - (maxLines - 1)} more rows than the region leaves`,
  ];
}

// 【補足】切り詰め済みのクイックプレビュー（方針の要約・主な変更ファイル・指標）を描画する。
function AgentPreview({ preview }: { preview: ClippedAgentPreview }) {
  return (
    <box marginTop={1} flexDirection="column">
      <text fg={C.text} attributes={1}>
        {preview.title}
      </text>
      {preview.runs.map((run) => (
        <box key={run.label} marginLeft={2} flexDirection="row">
          <text fg={C.dim}>{run.label}</text>
          <text fg={C.text}>{run.value}</text>
        </box>
      ))}
    </box>
  );
}

// 【補足】選択中エージェントの詳細差分ペイン。各行は 1 行として計上されるので、折り返さないよう
// lineWidth で切り詰め、行種別ごとに色分けして描画する。
function AgentDetailedDiff({
  result,
  maxLines,
  lineWidth,
}: {
  result: ArenaAgentResult;
  /** Region-paid cap on painted body rows; undefined when there is no region. （領域の予算で決まる本文の描画行数上限。領域が無いときは undefined） */
  maxLines?: number;
  /** The pane's content columns: every painted line is charged one row. （ペインの内容幅。描画する各行は 1 行として計上される） */
  lineWidth: number;
}) {
  const lines = cappedDiffLines(visibleDiffLines(result.diff), maxLines);
  return (
    <box marginTop={1} flexDirection="column">
      <text fg={C.text} attributes={1}>
        {sanitizeTerminalLine(`Detailed Diff · ${result.model.modelId}`)}
      </text>
      {lines.length === 0 ? (
        maxLines === 0 ? null : (
          <box marginLeft={2}>
            <text fg={C.dim}>{'No diff available.'}</text>
          </box>
        )
      ) : (
        <box marginLeft={2} flexDirection="column">
          {lines.map((line, index) => (
            <text key={index} fg={diffLineColor(line)}>
              {clipToWidth(sanitizeTerminalLine(line), lineWidth)}
            </text>
          ))}
        </box>
      )}
    </box>
  );
}

/** `/arena select` — winner picker with preview panes and discard. （`/arena select` — プレビューペインと全破棄を備えた勝者選択） */
// 【補足】初期カーソルは最初に成功したエージェント。成功していないエージェントは選択不可（disabled）。
// キー: ↑↓=移動、Enter=勝者として適用、p=クイックプレビュー開閉、d=詳細差分開閉、x=全破棄、Esc=閉じる。
function ArenaSelect({
  config,
  onClose,
  notify,
  availableTerminalHeight,
}: OpenTuiArenaDialogProps) {
  const manager = config?.getArenaManager?.() ?? null;
  const agents = useMemo(() => manager?.getAgentStates() ?? [], [manager]);
  const result = manager?.getResult();
  const {
    cursor: sel,
    cursorRef: selRef,
    setCursor: setSel,
  } = useBatchSafeCursor(() =>
    Math.max(
      0,
      agents.findIndex((a) => isSuccessStatus(a.status)),
    ),
  );
  // The pane toggles decide direction from the flag the current key burst
  // sees: two `p` presses in one stdin read share one render closure, so a
  // useState read there toggles twice off the same stale value and ends with
  // the pane open at a zero-row window — the state the guard below exists to
  // prevent. The ref half of the mirror is written synchronously with the
  // state half, so the second press reads the first's write.
  //
  // 日本語
  // ペインの開閉は、現在のキーバーストが見ているフラグから方向を決める: 1 回の stdin 読み取りに入った
  // 2 回の `p` は同じ描画クロージャを共有するので、そこで useState の値を読むと同じ古い値から 2 回反転し、
  // 結局ペインがゼロ行ウィンドウで開いた状態になる — まさに下のガードが防ごうとしている状態。
  // ミラーの ref 側は state 側と同期的に書かれるので、2 回目の押下は 1 回目の書き込みを読める。
  const {
    value: showPreview,
    ref: showPreviewRef,
    setValue: setShowPreview,
  } = useBatchSafeState(false);
  const {
    value: showDetailedDiff,
    ref: showDetailedDiffRef,
    setValue: setShowDetailedDiff,
  } = useBatchSafeState(false);

  // 【補足】エージェントごとの表示行データ。成功したエージェントについては差分統計を、
  // diffSummary があればそれから、無ければ生の diff テキストの +/- 行を数えて求める。
  const rows = useMemo(
    () =>
      agents.map((agent) => {
        let additions = 0;
        let deletions = 0;
        let fileCount = 0;
        if (isSuccessStatus(agent.status) && result) {
          const agentResult = result.agents.find(
            (a) => a.agentId === agent.agentId,
          );
          if (agentResult?.diffSummary) {
            additions = agentResult.diffSummary.additions;
            deletions = agentResult.diffSummary.deletions;
            fileCount = agentResult.diffSummary.files.length;
          } else if (agentResult?.diff) {
            for (const line of agentResult.diff.split('\n')) {
              if (line.startsWith('+') && !line.startsWith('+++')) additions++;
              else if (line.startsWith('-') && !line.startsWith('---'))
                deletions++;
            }
          }
          fileCount = agentResult?.modifiedFiles?.length ?? fileCount;
        }
        return {
          key: agent.agentId,
          label: agent.model.modelId,
          status: getArenaStatusLabel(agent.status),
          duration: formatDuration(agent.stats.durationMs),
          tokens: agent.stats.outputTokens.toLocaleString(),
          additions,
          deletions,
          fileCount,
          disabled: !isSuccessStatus(agent.status),
        };
      }),
    [agents, result],
  );

  const selectedAgentId = rows[sel]?.key;
  const selectedResult = result?.agents.find(
    (a) => a.agentId === selectedAgentId,
  );

  // 【補足】勝者の適用: ダイアログを閉じてから、選んだエージェントの worktree の変更を
  // ワークスペースに適用（applyAgentResult）し、成功したら Arena のランタイム資源を片付ける。
  // 片付けの失敗は警告扱いで、適用自体は完了として報告する。
  const applyWinner = async (agentId: string) => {
    onClose();
    const mgr = config?.getArenaManager?.();
    if (!mgr) {
      notify('No arena session found. Start one with /arena start.', 'error');
      return;
    }
    const agent =
      mgr.getAgentState(agentId) ??
      mgr.getAgentStates().find((a) => a.agentId === agentId);
    const label = agent?.model.modelId || agentId;
    notify(`Applying changes from ${label}…`);
    const applyResult = await mgr.applyAgentResult(agentId);
    if (!applyResult.success) {
      notify(
        `Failed to apply changes from ${label}: ${applyResult.error}`,
        'error',
      );
      return;
    }
    try {
      await config?.cleanupArenaRuntime?.(true);
    } catch (err) {
      notify(
        `Warning: failed to clean up arena resources: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
    notify(
      `Applied changes from ${label} to workspace. Arena session complete.`,
    );
  };

  // 【補足】全破棄: どの結果も適用せず、worktree を含む Arena 資源をすべて片付ける。
  const discardAll = async () => {
    onClose();
    const mgr = config?.getArenaManager?.();
    if (!mgr) {
      notify('No arena session found. Start one with /arena start.', 'error');
      return;
    }
    try {
      notify('Discarding Arena results and cleaning up…');
      await config?.cleanupArenaRuntime?.(true);
      notify('Arena results discarded. All worktrees cleaned up.');
    } catch (err) {
      notify(
        `Failed to clean up arena worktrees: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  };

  // Each agent row paints two physical rows (label, then stats), and the
  // frame, the task line, the "Select a winner" line and the list's margin
  // come off the region first (7 + 2 + 2 + 1); the task and the prompt are
  // each charged one row, so each clips to frameContentWidth rather than
  // wrapping onto a row the count never paid for. The window follows the
  // cursor; at a zero-row window the cursor keys, Enter and the preview
  // panes — everything that addresses a row — refuse, while x and Esc stay
  // live (they address the session, not a row).
  //
  // 日本語
  // 各エージェント行は物理 2 行（ラベル、統計）を描画し、枠・タスク行・「Select a winner」行・
  // リストの余白が先に領域から差し引かれる（7 + 2 + 2 + 1 = 12）。タスクとプロンプトはそれぞれ
  // 1 行として計上するので、計上外の行に折り返さないよう frameContentWidth で切り詰める。
  // ウィンドウはカーソルに追従する。ゼロ行ウィンドウでは、行を対象とする操作（カーソルキー、Enter、
  // プレビューペイン）は拒否され、x と Esc（行ではなくセッションが対象）は有効のまま。
  const regionHeight = clampDialogHeight(availableTerminalHeight);
  const { width } = useTerminalDimensions();
  // The frame pays a border column and two padding columns per side.
  // 枠は左右それぞれ罫線 1 桁とパディング 2 桁を消費する（計 6 桁）。
  const frameContentWidth = Math.max(1, dialogAreaWidth(width) - 6);
  // An open pane's rows come out of the list's window: the frame is
  // unshrinkable inside the clipped region, so a pane added on top of a full
  // window grows the frame past the region and the clip takes the pane the
  // user opened it to read. Both panes cap to what the region leaves: the
  // preview clips its runs to the leftover rows (reserving the diff pane's
  // margin and title rows when both are open), and the detailed diff gets a
  // line cap from what the list's zero-row floor leaves, because its 181-line
  // ceiling can never fit a region. Neither paints at all when the region
  // cannot pay its own chrome.
  //
  // 日本語
  // 開いたペインの行はリストのウィンドウから差し引かれる: 枠はクリップ領域内で縮まないので、
  // 満杯のウィンドウの上にペインを足すと枠が領域からはみ出し、ユーザーが読むために開いたペインこそが
  // クリップで切られてしまう。両ペインとも領域の残りに上限を合わせる: プレビューは残り行数に項目を
  // 切り詰め（両方開いているときは差分ペインの余白とタイトルの行を確保する）、詳細差分はリストの
  // ゼロ行下限が残す行数から行数上限を得る（181 行の上限はどの領域にも収まらないため）。
  // 自身の枠（余白とタイトル）すら払えない場合は、どちらも描画しない。
  const diffOpen = Boolean(showDetailedDiff && selectedResult);
  const diffLines = diffOpen ? visibleDiffLines(selectedResult?.diff) : [];
  // The diff pane's margin and title, the title measured the way the
  // preview pane measures its own: a model id long enough to wrap it would
  // otherwise be paid one row for two.
  // 差分ペインの余白とタイトル。タイトルはプレビューペインと同じ方法で測る:
  // そうしないと、タイトルを折り返すほど長いモデル ID のとき 2 行分を 1 行として計上してしまう。
  const diffPaneChrome = selectedResult
    ? 1 +
      wrappedRows(
        sanitizeTerminalLine(`Detailed Diff · ${selectedResult.model.modelId}`),
        frameContentWidth,
      )
    : 0;
  const diffChromeRows = diffOpen ? diffPaneChrome : 0;
  // What the region leaves once the frame's own 12 rows are paid.
  // 枠自身の 12 行を払った後に領域が残す行数。
  const paneRoom =
    regionHeight === undefined ? undefined : Math.max(0, regionHeight - 12);
  const clipPreview = (budget: number | undefined) =>
    showPreview && selectedResult
      ? clipAgentPreview(selectedResult, frameContentWidth, budget)
      : undefined;
  // Affordability is priced against the widest the preview can be, so a pane
  // that passes still fits once the preview is re-clipped to what the pane
  // leaves. A pane the region cannot pay does not paint and charges nothing —
  // the frame is unshrinkable inside the clipped region, so painting it grows
  // the frame past the region and the clip takes the list's rows instead.
  //
  // 日本語
  // 収まるかどうかは、プレビューが取りうる最大の大きさで判定する。こうすれば判定を通ったペインは、
  // プレビューを（差分ペインの分を引いた）残りに切り詰め直しても収まる。領域が払えないペインは描画せず
  // 何も計上しない — 枠はクリップ領域内で縮まないので、描画すれば枠が領域からはみ出し、
  // 代わりにリストの行がクリップされてしまう。
  // 【補足】手順: (1) 全残り行でプレビューを試算 → (2) 残りで差分ペインの枠が払えるか判定 →
  // (3) 払えるならプレビューを差分ペイン枠の分だけ減らした予算で再計算。
  let preview = clipPreview(paneRoom);
  const diffVisible =
    diffOpen &&
    (paneRoom === undefined ||
      paneRoom - (preview?.rows ?? 0) >= diffChromeRows);
  if (diffVisible && paneRoom !== undefined) {
    preview = clipPreview(Math.max(0, paneRoom - diffChromeRows));
  }
  const previewRows = preview?.rows ?? 0;
  let agentWindowRows: number;
  let diffLineCap: number | undefined;
  if (regionHeight === undefined) {
    agentWindowRows = rows.length;
  } else if (diffVisible) {
    // The pane pays its margin and title rows, then as many diff lines as
    // fit (one row for the empty diff's notice — which a zero-line budget
    // does not paint); the list windows from the rest. diffVisible already
    // established the pane can pay its chrome, so neither budget clamps a
    // deficit away.
    //
    // 日本語
    // ペインは余白とタイトルの行を払い、その後収まるだけの差分行を払う（差分が空なら通知 1 行。
    // ただし行予算がゼロならそれも描画しない）。リストは残りでウィンドウを決める。diffVisible の時点で
    // ペインが自分の枠を払えることは確定しているので、どちらの予算も不足分を切り捨てて丸める必要はない。
    // 【補足】エージェント行は 1 件 2 行なので、残り行数を 2 で割って表示件数にする。
    const lineBudget = regionHeight - 12 - previewRows - diffChromeRows;
    diffLineCap = lineBudget;
    const painted =
      diffLines.length === 0
        ? lineBudget === 0
          ? 0
          : 1
        : Math.min(diffLines.length, lineBudget);
    agentWindowRows = Math.floor((lineBudget - painted) / 2);
  } else {
    agentWindowRows = Math.max(
      0,
      Math.floor((regionHeight - 12 - previewRows) / 2),
    );
  }
  const agentOffset = getSelectionScrollOffset(
    sel,
    rows.length,
    agentWindowRows,
  );

  useKeyboard((key) => {
    const o = toOriginalKey(key);
    if (o.name === 'escape') {
      onClose();
    } else if (o.name === 'up' || o.name === 'down') {
      if (agentWindowRows < 1) return;
      setSel(findNextEnabledIndex(rows, selRef.current, o.name));
    } else if (o.name === 'return') {
      if (agentWindowRows < 1) return;
      const row = rows[selRef.current];
      if (row && !row.disabled) void applyWinner(row.key);
    } else if (!o.ctrl && !o.meta) {
      if (o.name === 'p' || o.name === 'd') {
        // A zero-row window refuses to OPEN a pane — its rows come out of the
        // list — but never refuses to CLOSE one: the open pane is what eats
        // the rows the list needs. Direction is read from the burst-live ref,
        // not this render's closure.
        // ゼロ行ウィンドウではペインを「開く」ことは拒否する（ペインの行はリストから差し引かれるため）が、
        // 「閉じる」ことは決して拒否しない: リストが必要とする行を食っているのは開いているペインだから。
        // 方向はこの描画のクロージャではなく、バースト中も最新の ref から読む。
        if (o.name === 'p') {
          if (agentWindowRows < 1 && !showPreviewRef.current) return;
          setShowPreview(!showPreviewRef.current);
        } else {
          if (agentWindowRows < 1 && !showDetailedDiffRef.current) return;
          setShowDetailedDiff(!showDetailedDiffRef.current);
        }
      } else if (o.name === 'x') void discardAll();
    }
  });

  if (!manager) {
    return (
      <ArenaFrame title="Arena Results" hint="Esc to close">
        <box marginTop={1}>
          <text fg={C.dim}>
            {'No arena session found. Start one with /arena start.'}
          </text>
        </box>
      </ArenaFrame>
    );
  }

  const task = truncateToWidth(
    sanitizeTerminalLine(result?.task ?? ''),
    // Charged one row: 'Task: ' plus the two quotes come off the frame's
    // content columns first.
    // 1 行として計上: 'Task: ' と 2 つの引用符の分（計 8 桁）を先に枠の内容幅から引く。
    Math.max(1, Math.min(MAX_TASK_DISPLAY_LENGTH, frameContentWidth - 8)),
  );

  // 【補足】下の「Select a winner」行の JSX コメントの訳: この文言（33 桁）は 1 行として計上しているので、
  // ヒントと同様に枠の内容幅で切り詰め、計上外の行に折り返さないようにする。
  return (
    <ArenaFrame
      title="Arena Results"
      hint="p preview, d detailed diff, Enter select winner, x discard all, Esc cancel"
    >
      <box marginTop={1} flexDirection="row">
        <text fg={C.dim}>{'Task: '}</text>
        <text fg={C.text}>{`"${task}"`}</text>
      </box>
      <box marginTop={1}>
        <text fg={C.dim}>
          {/* Charged one row, so at thirty-three columns it clips to the
              frame's content width like the hint does, instead of wrapping
              onto a row the chrome count never paid for. */}
          {clipToWidth(ARENA_SELECT_WINNER, frameContentWidth)}
        </text>
      </box>
      <box marginTop={1} flexDirection="column">
        {rows
          .slice(agentOffset, agentOffset + agentWindowRows)
          .map((row, i0) => {
            const i = agentOffset + i0;
            const statsSegments: Array<{ text: string; color: string }> = [
              { text: row.status.text, color: row.status.color },
              {
                text: ` · ${row.duration} · ${row.tokens} tokens`,
                color: C.dim,
              },
            ];
            if (row.fileCount > 0) {
              statsSegments.push({
                text: ` · ${row.fileCount} files`,
                color: C.dim,
              });
            }
            if (row.additions > 0 || row.deletions > 0) {
              statsSegments.push(
                { text: ' · ', color: C.dim },
                { text: `+${row.additions}`, color: C.green },
                { text: '/', color: C.dim },
                { text: `-${row.deletions}`, color: C.red },
                { text: ' lines', color: C.dim },
              );
            }
            // The stats run is the one run in the row that is not
            // width-bounded, and the row is charged two physical rows
            // (label + stats); drop the segments the row cannot pay whole,
            // trailing segments first, so the run cannot wrap.
            // 統計の並びは行内で唯一幅の上限が無い部分で、行は物理 2 行（ラベル＋統計）として計上される。
            // そのため折り返さないよう、行が丸ごと払えないセグメントは末尾側から落とす。
            let statsBudget = Math.max(0, frameContentWidth - 2);
            const statsRuns: Array<{ text: string; color: string }> = [];
            for (const segment of statsSegments) {
              const text = sanitizeTerminalLine(segment.text);
              const segmentWidth = getCachedStringWidth(text);
              // A segment the row cannot pay whole is dropped, not clipped:
              // clipping `+40` to `+4` paints a count the user reads as the
              // agent's real one, with nothing marking it truncated.
              // 丸ごと払えないセグメントは切り詰めずに落とす: `+40` を `+4` に切ると、ユーザーは
              // 切り詰めの印も無いままそれをエージェントの本当の数値だと読んでしまう。
              if (segmentWidth > statsBudget) break;
              statsRuns.push({ text, color: segment.color });
              statsBudget -= segmentWidth;
            }
            // The dropped segment can leave its separator as the run's tail.
            // 落としたセグメントの区切り（·）が末尾に残ることがあるので取り除く。
            while (statsRuns[statsRuns.length - 1]?.text.trim() === '·') {
              statsRuns.pop();
            }
            return (
              <box key={row.key} flexDirection="row" alignItems="flex-start">
                <box minWidth={2} flexShrink={0}>
                  <text fg={i === sel ? C.green : C.text}>
                    {i === sel ? '›' : ' '}
                  </text>
                </box>
                <box flexDirection="column" flexGrow={1}>
                  <text
                    fg={row.disabled ? C.dim : i === sel ? C.green : C.text}
                  >
                    {truncateToWidth(
                      sanitizeTerminalLine(row.label),
                      Math.max(1, frameContentWidth - 2),
                    )}
                  </text>
                  <box flexDirection="row">
                    {statsRuns.map((run, runIndex) => (
                      <text key={runIndex} fg={run.color}>
                        {run.text}
                      </text>
                    ))}
                  </box>
                </box>
              </box>
            );
          })}
      </box>
      {preview && <AgentPreview preview={preview} />}
      {diffVisible && selectedResult && (
        <AgentDetailedDiff
          result={selectedResult}
          maxLines={diffLineCap}
          lineWidth={Math.max(1, frameContentWidth - 2)}
        />
      )}
    </ArenaFrame>
  );
}

// 【補足】公開エントリーポイント。mode に応じて 4 種のダイアログのどれかを描画する。
// `{...props}` は props オブジェクトをそのまま子コンポーネントに展開して渡す JSX のスプレッド構文。
export function OpenTuiArenaDialog(props: OpenTuiArenaDialogProps) {
  switch (props.mode) {
    case 'start':
      return <ArenaStart {...props} />;
    case 'status':
      return <ArenaStatus {...props} />;
    case 'stop':
      return <ArenaStop {...props} />;
    case 'select':
      return <ArenaSelect {...props} />;
    default:
      return null;
  }
}
