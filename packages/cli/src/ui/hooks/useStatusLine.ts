/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フッターに表示する「ステータスライン」の内容を計算するフック本体。
// 設定 ui.statusLine には 2 種類ある:
//   1. type: 'command' — ユーザー指定のシェルコマンドを実行し、その標準出力（最大 2 行）を表示する。
//      コマンドには stdin 経由でセッション情報の JSON（StatusLineCommandInput）を渡す。
//   2. type: 'preset' — 組み込み項目（モデル名、コンテキスト使用率、ブランチ、PR 番号など）を
//      ui/statusLinePresets.ts で組み立てて表示する。未設定時の既定はこちら。
// 呼び出し元: ui/hooks/use-ink-status-line.ts の useStatusLine()（Ink 版、ui/components/Footer.tsx から）と、
// ui/opentui/opentui-app-shell.tsx（OpenTUI 版、結果は opentui-footer.tsx へ渡す）が useStatusLineState() を呼ぶ。
// 更新は基本的に状態変化（モデル切替・トークン数・vim モード等）をデバウンスして行う。
// command 型で refreshInterval を指定した場合のみ、タイマーによる定期再実行も加わる。
import { useState, useEffect, useRef, useCallback } from 'react';
import { exec, type ChildProcess } from 'child_process';
import wrapAnsi from 'wrap-ansi';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { getReasoningForDisplay } from '../../acp-integration/model-configuration.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import type { UIState } from '../contexts/UIStateContext.js';
import type { SessionMetrics } from '../contexts/SessionContext.js';
import {
  aggregateModelTokens,
  buildStatusLinePresetData,
  buildStatusLinePresetLines,
  DEFAULT_STATUS_LINE_PRESET_CONFIG,
  normalizeStatusLinePresetConfig,
  type StatusLinePresetConfig,
  type StatusLinePresetItemId,
} from '../statusLinePresets.js';

/**
 * Structured JSON input passed to the status line command via stdin.
 * This allows status line commands to display context-aware information
 * (model, token usage, session, etc.) without running extra queries.
 *
 * 日本語
 * ステータスラインのコマンドへ stdin 経由で渡す構造化 JSON 入力。
 * これによりステータスラインのコマンドは、追加の問い合わせを行わずに状況に応じた情報
 * （モデル、トークン使用量、セッションなど）を表示できる。
 * 【補足】フィールド名が snake_case なのは外部スクリプト向けの公開フォーマットだから（下の worktree の
 * コメントの通り claude-code の形式と揃えている）。
 */
export interface StatusLineCommandInput {
  session_id: string;
  version: string;
  model: {
    display_name: string;
  };
  context_window: {
    context_window_size: number;
    used_percentage: number;
    remaining_percentage: number;
    current_usage: number;
    total_input_tokens: number;
    total_output_tokens: number;
  };
  workspace: {
    current_dir: string;
  };
  git?: {
    branch: string;
  };
  /**
   * Present when the session is inside an active worktree (created by
   * `enter_worktree`). Field names mirror claude-code's StatusLine payload
   * so users can share statusline scripts across both CLIs.
   *
   * 日本語
   * セッションがアクティブな worktree（`enter_worktree` で作成）内にあるときだけ存在する。
   * フィールド名は claude-code の StatusLine ペイロードに合わせてあり、
   * 利用者が両方の CLI でステータスライン用スクリプトを共有できる。
   */
  worktree?: {
    name: string;
    path: string;
    branch: string;
    original_cwd: string;
    original_branch: string;
  };
  metrics: {
    models: Record<
      string,
      {
        api: {
          total_requests: number;
          total_errors: number;
          total_latency_ms: number;
        };
        tokens: {
          prompt: number;
          completion: number;
          total: number;
          cached: number;
          thoughts: number;
        };
      }
    >;
    files: {
      total_lines_added: number;
      total_lines_removed: number;
    };
  };
  vim?: {
    mode: string;
  };
}

interface StatusLineCommandConfig {
  type: 'command';
  command: string;
  // Re-run the command every N seconds so external data (git branch, quota,
  // clock) stays fresh even when no Agent state changes. Values < 1 are
  // rejected in getStatusLineConfig to avoid flooding the CLI with execs.
  // N 秒ごとにコマンドを再実行し、エージェントの状態に変化が無くても外部データ（git ブランチ、
  // クォータ、時計）を最新に保つ。1 未満の値は、CLI がコマンド実行で溢れないよう
  // getStatusLineConfig で拒否する。
  refreshInterval?: number;
  // When true, ANSI color codes in the command output are preserved as-is.
  // The renderer will not apply dimColor or theme color overrides.
  // true のとき、コマンド出力の ANSI カラーコードをそのまま保持する。
  // 描画側は dimColor やテーマ色による上書きを行わない。
  respectUserColors?: boolean;
  // When true, the built-in context usage indicator in the footer right
  // section is hidden. Useful when the statusline already shows context info.
  // true のとき、フッター右側にある組み込みのコンテキスト使用率インジケーターを隠す。
  // ステータスラインがすでにコンテキスト情報を表示している場合に便利。
  hideContextIndicator?: boolean;
}

// Preset items that already render context usage. When one of them is active
// the footer indicator would show the same information twice (issue #8695).
// すでにコンテキスト使用量を表示するプリセット項目。これらのいずれかが有効なとき、
// フッターのインジケーターが同じ情報を二重に表示してしまう（issue #8695）。
const CONTEXT_PRESET_ITEM_IDS = new Set<StatusLinePresetItemId>([
  'context-used',
  'context-remaining',
]);

/**
 * Resolves the tri-state `hideContextIndicator` setting:
 * - explicit `true`/`false` always wins, so users can force either behavior;
 * - when unset, a preset status line that already shows context usage hides
 *   the footer indicator to avoid duplicating it;
 * - callers can keep the automatic indicator when their layout may clip it;
 * - when unset for a `command` status line, the indicator stays visible — the
 *   command output is opaque, so we never guess what it contains.
 *
 * 日本語
 * 3 状態（true / false / 未設定）の `hideContextIndicator` 設定を解決する:
 * - 明示的な `true`/`false` は常に優先する（利用者がどちらの挙動も強制できるように）。
 * - 未設定の場合、すでにコンテキスト使用量を表示しているプリセットのステータスラインなら、
 *   重複を避けるためフッターのインジケーターを隠す。
 * - 呼び出し側は、レイアウト上ステータスラインが切れる可能性がある場合に自動インジケーターを残せる。
 * - `command` 型で未設定の場合、インジケーターは表示したまま — コマンド出力は中身が不明なので、
 *   何が含まれているかを推測しない。
 * 【補足】isContextOverLimit（コンテキストウィンドウ超過）時も、警告のためインジケーターを残す。
 */
export function resolveHideContextIndicator(
  config: StatusLineConfig | undefined,
  isContextOverLimit = false,
  keepAutomaticIndicator = false,
): boolean {
  if (typeof config?.hideContextIndicator === 'boolean') {
    return config.hideContextIndicator;
  }
  if (isContextOverLimit || keepAutomaticIndicator) {
    return false;
  }
  if (config?.type === 'preset') {
    return config.items.some((item) => CONTEXT_PRESET_ITEM_IDS.has(item));
  }
  return false;
}

// 【補足】ユニオン型。`type` プロパティ（'command' | 'preset'）で判別できる「判別可能ユニオン
// （discriminated union）」で、`config.type === 'command'` と書くと TypeScript が型を自動で絞り込む。
type StatusLineConfig = StatusLineCommandConfig | StatusLinePresetConfig;

const debugLog = createDebugLogger('STATUS_LINE');
// Footer's bottom row (hint/mode indicator) occupies 1 line, so the status
// line gets at most 2 to keep the total footer height at 3 rows max.
// フッター最下段（ヒント/モード表示）が 1 行を使うので、フッター全体の高さを最大 3 行に保つため
// ステータスラインは最大 2 行とする。
export const MAX_STATUS_LINES = 2;
// 【補足】プリセットの 'pull-request-number' 項目用に、GitHub CLI（gh）で現在ブランチの PR 番号を取得するコマンド。
const PULL_REQUEST_LOOKUP_COMMAND = 'gh pr view --json number --jq .number';

function parsePullRequestNumber(stdout: string): string | undefined {
  const prNumber = stdout.trim();
  return /^\d+$/.test(prNumber) ? prNumber : undefined;
}

// 【補足】設定 ui.statusLine の生値を検証して StatusLineConfig に正規化する。
// 戻り値 undefined はステータスライン無効。command 型は空コマンドや不正な refreshInterval を除外し、
// それ以外はプリセットとして normalizeStatusLinePresetConfig() に任せる。
function getStatusLineConfig(
  settings: LoadedSettings,
): StatusLineConfig | undefined {
  const raw = settings.merged.ui?.statusLine;
  // `null` explicitly disables the status line; `undefined` (unset) falls
  // through to the built-in default preset below so new users get useful
  // context out-of-the-box (issue #5789).
  // `null` はステータスラインを明示的に無効化する。`undefined`（未設定）は下の組み込み既定プリセットに
  // フォールスルーし、新規利用者が最初から有用な情報を得られるようにする（issue #5789）。
  if (raw === null) {
    return undefined;
  }
  if (raw === undefined) {
    return DEFAULT_STATUS_LINE_PRESET_CONFIG;
  }
  if (
    typeof raw === 'object' &&
    'type' in raw &&
    raw.type === 'command' &&
    'command' in raw &&
    typeof raw.command === 'string' &&
    raw.command.trim().length > 0
  ) {
    const config: StatusLineConfig = {
      type: 'command',
      command: raw.command,
    };
    if (
      typeof raw.refreshInterval === 'number' &&
      Number.isFinite(raw.refreshInterval) &&
      raw.refreshInterval >= 1
    ) {
      config.refreshInterval = raw.refreshInterval;
    }
    if (typeof raw.respectUserColors === 'boolean') {
      config.respectUserColors = raw.respectUserColors;
    }
    if (typeof raw.hideContextIndicator === 'boolean') {
      config.hideContextIndicator = raw.hideContextIndicator;
    }
    return config;
  }
  return normalizeStatusLinePresetConfig(raw);
}

// 【補足】UI 内部のセッション統計（camelCase）を、コマンドへ渡す JSON の metrics 部分（snake_case）へ変換する。
function buildMetricsPayload(
  m: SessionMetrics,
): StatusLineCommandInput['metrics'] {
  const models: StatusLineCommandInput['metrics']['models'] = {};
  for (const [id, mm] of Object.entries(m.models)) {
    models[id] = {
      api: {
        total_requests: mm.api.totalRequests,
        total_errors: mm.api.totalErrors,
        total_latency_ms: mm.api.totalLatencyMs,
      },
      tokens: {
        prompt: mm.tokens.prompt,
        completion: mm.tokens.candidates,
        total: mm.tokens.total,
        cached: mm.tokens.cached,
        thoughts: mm.tokens.thoughts,
      },
    };
  }
  return {
    models,
    files: {
      total_lines_added: m.files.totalLinesAdded,
      total_lines_removed: m.files.totalLinesRemoved,
    },
  };
}

/**
 * Hook that executes a user-configured shell command and returns its output
 * for display in the status line. The command receives structured JSON context
 * via stdin.
 *
 * Updates are debounced (300ms) and triggered by state changes (model switch,
 * new messages, vim mode toggle) rather than blind polling. When the config
 * sets `refreshInterval` (seconds, >= 1), the command is additionally re-run
 * on a timer so external data (git branch, quota, clock) stays fresh even
 * when no Agent state has changed.
 *
 * 日本語
 * ユーザーが設定したシェルコマンドを実行し、その出力をステータスラインに表示するために返すフック。
 * コマンドは構造化 JSON のコンテキストを stdin で受け取る。
 *
 * 更新はデバウンス（300ms）され、無差別なポーリングではなく状態変化（モデル切り替え、新しいメッセージ、
 * vim モードの切り替え）をきっかけに行われる。設定で `refreshInterval`（秒、1 以上）を指定すると、
 * エージェントの状態が変わっていなくても外部データ（git ブランチ、クォータ、時計）を最新に保つため、
 * タイマーでもコマンドを再実行する。
 * 【注意: 実装との差異】このコメントはフックの説明だが、直後にあるのは型 StatusLineState の宣言で、
 * フック本体は下の useStatusLineState()。また実装はコマンド型だけでなくプリセット型も扱う。
 */
export type StatusLineState = Pick<
  UIState,
  | 'sessionStats'
  | 'currentModel'
  | 'branchName'
  | 'activeWorktree'
  | 'streamingState'
  | 'statusLineConfigOverride'
  | 'statusLineSettingsVersion'
>;

// 【補足】ステータスライン状態の計算本体。
// 引数: settings（設定）、config（core の Config）、state（UIState の一部）、terminalWidth、vimMode。
// keepAutomaticContextIndicator / availableWidth は、ステータスラインが折り返しで切れる場合に
// コンテキストインジケーターを残すかどうかの判定に使う。
// 戻り値: 表示行 lines と、色の扱い（useThemeColors / respectUserColors）、インジケーター非表示フラグ。
export function useStatusLineState(
  {
    settings,
    config,
    state: uiState,
    terminalWidth,
    vimMode,
  }: {
    settings: LoadedSettings;
    config: Config;
    state: StatusLineState;
    terminalWidth: number;
    vimMode?: string;
  },
  keepAutomaticContextIndicator = false,
  availableWidth?: number,
): {
  lines: string[];
  useThemeColors: boolean;
  respectUserColors: boolean;
  hideContextIndicator: boolean;
  /** Command output is opaque and may refresh on a timer, unlike a preset. （コマンド出力は中身が不明で、プリセットと違いタイマーで更新され得る。） */
  commandSourced?: boolean;
} {
  const settingsStatusLineConfig = getStatusLineConfig(settings);
  // 【補足】UI 上の上書き設定（ステータスライン設定ダイアログで保存したプリセット。AppContainer.tsx の
  // notifyStatusLineSettingsChanged() が設定する）があり、設定ファイル側と型が同じならそちらを優先する。
  // シェル実行サンドボックス（getShellExecutionSandbox）有効時はコマンド型を実行しない
  // （サンドボックス外で任意のシェルコマンドを走らせないため【推測】）。
  const statusLineConfigOverride = uiState.statusLineConfigOverride;
  const statusLineConfig =
    statusLineConfigOverride &&
    settingsStatusLineConfig &&
    statusLineConfigOverride.type === settingsStatusLineConfig.type
      ? statusLineConfigOverride
      : settingsStatusLineConfig;
  const statusLineCommand =
    !config.getShellExecutionSandbox?.() && statusLineConfig?.type === 'command'
      ? statusLineConfig.command
      : undefined;
  const statusLinePreset =
    statusLineConfig?.type === 'preset' ? statusLineConfig : undefined;
  const statusLineSettingsVersion = uiState.statusLineSettingsVersion ?? 0;
  const hasStatusLinePreset = statusLinePreset !== undefined;
  const statusLinePresetUseThemeColors =
    statusLinePreset?.useThemeColors ?? false;
  // 【補足】配列は参照比較になるため、useEffect の依存に使えるよう NUL 区切りの文字列キーに変換する。
  const statusLinePresetItemsKey = statusLinePreset?.items.join('\0') ?? '';
  const refreshInterval =
    statusLineConfig?.type === 'command'
      ? statusLineConfig.refreshInterval
      : undefined;

  const [output, setOutput] = useState<string[]>([]);
  const [pullRequestNumber, setPullRequestNumber] = useState<
    string | undefined
  >(undefined);

  // Keep latest values in refs so the stable doUpdate callback can read them
  // without being recreated on every render.
  // 最新値を ref に保持し、安定した（再生成されない）doUpdate コールバックから、
  // 毎レンダーで作り直すことなく読めるようにする。
  const uiStateRef = useRef(uiState);
  uiStateRef.current = uiState;
  const configRef = useRef(config);
  configRef.current = config;
  const vimModeRef = useRef(vimMode);
  vimModeRef.current = vimMode;
  const statusLineCommandRef = useRef(statusLineCommand);
  statusLineCommandRef.current = statusLineCommand;
  const statusLinePresetRef = useRef(statusLinePreset);
  statusLinePresetRef.current = statusLinePreset;
  const pullRequestNumberRef = useRef<string | undefined>(pullRequestNumber);
  pullRequestNumberRef.current = pullRequestNumber;

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  // Track previous trigger values to detect actual changes.
  // Initialized with current values so the state-change effect
  // does not fire redundantly on mount.
  // 実際の変化を検出するため、きっかけとなる値の前回値を追跡する。
  // 現在値で初期化しておくことで、マウント時に状態変化 effect が無駄に発火しないようにする。
  const { sessionId, lastPromptTokenCount } = uiState.sessionStats;
  const { currentModel, branchName, activeWorktree, streamingState } = uiState;
  // Track only the slug — equality on the whole object would re-fire on
  // every render because `activeWorktree` is rebuilt by AppContainer's
  // useMemo each time the sidecar reloads.
  // slug だけを追跡する。オブジェクト全体で等価判定すると、サイドカーが再読み込みされるたびに
  // AppContainer の useMemo で `activeWorktree` が作り直されるため、毎レンダーで再発火してしまう。
  const worktreeSlug = activeWorktree?.slug;
  const totalToolCalls = uiState.sessionStats.metrics.tools.totalCalls;
  const totalLinesAdded = uiState.sessionStats.metrics.files.totalLinesAdded;
  const totalLinesRemoved =
    uiState.sessionStats.metrics.files.totalLinesRemoved;
  const effectiveVim = vimMode;
  // Reasoning effort lives on the content-generator config, not uiState, so it
  // isn't a natural render trigger. Track it as a string key so the status line
  // recomputes immediately when `/effort` changes it mid-session.
  // 推論努力度（reasoning effort）は uiState ではなくコンテンツ生成器の設定にあるので、
  // 自然にはレンダーのきっかけにならない。文字列キーとして追跡し、セッション途中に `/effort` で
  // 変更されたらステータスラインをすぐに再計算するようにする。
  const generationConfig = config.getContentGeneratorConfig();
  const reasoningConfig =
    generationConfig && getReasoningForDisplay(config, generationConfig);
  const reasoningEffortKey =
    reasoningConfig === false ? 'off' : (reasoningConfig?.effort ?? '');
  const prevStateRef = useRef<{
    sessionId: string;
    promptTokenCount: number;
    currentModel: string;
    effectiveVim: string | undefined;
    branchName: string | undefined;
    worktreeSlug: string | undefined;
    totalToolCalls: number;
    totalLinesAdded: number;
    totalLinesRemoved: number;
    streamingState: string;
    reasoningEffortKey: string;
  }>({
    sessionId,
    promptTokenCount: lastPromptTokenCount,
    currentModel,
    effectiveVim,
    branchName,
    worktreeSlug,
    totalToolCalls,
    totalLinesAdded,
    totalLinesRemoved,
    streamingState,
    reasoningEffortKey,
  });

  // Guard: when true, the mount effect has already called doUpdate so the
  // command-change effect should skip its first run to avoid a double exec.
  // ガード: true のときマウント effect がすでに doUpdate を呼んでいるので、
  // コマンド変更 effect は二重実行を避けるため初回をスキップする。
  const hasMountedRef = useRef(false);

  // Track the active child process so we can kill it on new updates / unmount.
  // 実行中の子プロセスを追跡し、新しい更新時やアンマウント時に kill できるようにする。
  // 【補足】generationRef は世代番号。新しい実行のたびに増やし、古い実行のコールバックは
  // 世代不一致で無視する（遅れて返ってきた古い出力で表示を上書きしないため）。PR 番号取得も同じ仕組み。
  const activeChildRef = useRef<ChildProcess | undefined>(undefined);
  const generationRef = useRef(0);
  const pullRequestLookupChildRef = useRef<ChildProcess | undefined>(undefined);
  const pullRequestLookupGenerationRef = useRef(0);
  const pullRequestLookupKeyRef = useRef<string | undefined>(undefined);

  const updatePullRequestNumber = useCallback(
    (nextPullRequestNumber: string | undefined) => {
      if (pullRequestNumberRef.current === nextPullRequestNumber) {
        return;
      }
      pullRequestNumberRef.current = nextPullRequestNumber;
      setPullRequestNumber(nextPullRequestNumber);
    },
    [],
  );

  const clearPullRequestLookup = useCallback(() => {
    pullRequestLookupChildRef.current?.kill();
    pullRequestLookupChildRef.current = undefined;
    pullRequestLookupGenerationRef.current++;
    pullRequestLookupKeyRef.current = undefined;
    updatePullRequestNumber(undefined);
  }, [updatePullRequestNumber]);

  // 【補足】プリセットに 'pull-request-number' がある場合、`gh pr view` を非同期に実行して PR 番号を取得する。
  // 同じ（ディレクトリ, ブランチ）の組では再実行しない（lookupKey でキャッシュ）。
  // 結果が届くと pullRequestNumber state が変わり、下の effect が表示を再計算する。
  const ensurePullRequestNumber = useCallback(
    (
      preset: StatusLinePresetConfig,
      currentDir: string,
      branch: string | undefined,
    ) => {
      if (
        configRef.current.getShellExecutionSandbox?.() ||
        !preset.items.includes('pull-request-number') ||
        !branch
      ) {
        clearPullRequestLookup();
        return;
      }

      const lookupKey = `${currentDir}\0${branch}`;
      if (pullRequestLookupKeyRef.current === lookupKey) {
        return;
      }

      pullRequestLookupChildRef.current?.kill();
      pullRequestLookupChildRef.current = undefined;
      updatePullRequestNumber(undefined);

      const generation = ++pullRequestLookupGenerationRef.current;
      let child: ChildProcess;
      try {
        child = exec(
          PULL_REQUEST_LOOKUP_COMMAND,
          { cwd: currentDir, timeout: 2000, maxBuffer: 1024 },
          (error, stdout) => {
            if (
              generation !== pullRequestLookupGenerationRef.current ||
              pullRequestLookupKeyRef.current !== lookupKey
            ) {
              return;
            }
            pullRequestLookupChildRef.current = undefined;
            if (error) {
              debugLog.warn('statusline: gh pr view failed:', error.message);
              pullRequestLookupKeyRef.current = undefined;
              updatePullRequestNumber(undefined);
              return;
            }
            updatePullRequestNumber(parsePullRequestNumber(stdout));
          },
        );
      } catch (err) {
        debugLog.warn('statusline: gh pr view failed:', (err as Error).message);
        pullRequestLookupKeyRef.current = undefined;
        updatePullRequestNumber(undefined);
        return;
      }

      pullRequestLookupChildRef.current = child;
      pullRequestLookupKeyRef.current = lookupKey;
    },
    [clearPullRequestLookup, updatePullRequestNumber],
  );

  // 【補足】ステータスラインを 1 回更新する中心処理。
  //   - プリセット型: 実行中のコマンドがあれば kill し、データを組み立てて同期的に行を生成する。
  //   - コマンド型: JSON 入力を組み立て、exec() で子プロセスを起動し、stdout を受けて行を更新する。
  // 依存が少なく安定した関数にするため、最新値はすべて ref 経由で読む。
  const doUpdate = useCallback(() => {
    const preset = statusLinePresetRef.current;
    const cmd = statusLineCommandRef.current;
    if (!preset && !cmd) {
      clearPullRequestLookup();
      setOutput([]);
      return;
    }

    const ui = uiStateRef.current;
    const cfg = configRef.current;
    const stats = ui.sessionStats;
    const m = stats.metrics;
    const contentGeneratorConfig = cfg.getContentGeneratorConfig();
    const contextWindowSize = contentGeneratorConfig?.contextWindowSize || 0;
    const modelDisplayName = ui.currentModel
      ? cfg.getModelsConfig().getModelDisplayName(ui.currentModel)
      : cfg.getModelDisplayName();
    const { totalInputTokens, totalOutputTokens } = aggregateModelTokens(m);

    if (preset) {
      if (activeChildRef.current) {
        activeChildRef.current.kill();
        activeChildRef.current = undefined;
        generationRef.current++;
      }

      const currentDir = cfg.getTargetDir();
      ensurePullRequestNumber(preset, currentDir, ui.branchName);

      const data = buildStatusLinePresetData({
        sessionId: stats.sessionId,
        version: cfg.getCliVersion(),
        modelDisplayName,
        reasoning:
          contentGeneratorConfig &&
          getReasoningForDisplay(cfg, contentGeneratorConfig),
        currentDir,
        branch: ui.branchName,
        pullRequestNumber: pullRequestNumberRef.current,
        contextWindowSize,
        currentUsage: stats.lastPromptTokenCount,
        totalInputTokens,
        totalOutputTokens,
        totalLinesAdded: m.files.totalLinesAdded,
        totalLinesRemoved: m.files.totalLinesRemoved,
        streamingState: ui.streamingState,
      });
      setOutput(buildStatusLinePresetLines(preset, data));
      return;
    }

    clearPullRequestLookup();

    const usedPercentage =
      contextWindowSize > 0
        ? Math.min(
            100,
            Math.max(
              0,
              Math.round(
                (stats.lastPromptTokenCount / contextWindowSize) * 1000,
              ) / 10,
            ),
          )
        : 0;

    const input: StatusLineCommandInput = {
      session_id: stats.sessionId,
      version: cfg.getCliVersion() || 'unknown',
      model: {
        display_name: modelDisplayName,
      },
      context_window: {
        context_window_size: contextWindowSize,
        used_percentage: usedPercentage,
        remaining_percentage: Math.round((100 - usedPercentage) * 10) / 10,
        current_usage: stats.lastPromptTokenCount,
        total_input_tokens: totalInputTokens,
        total_output_tokens: totalOutputTokens,
      },
      workspace: {
        current_dir: cfg.getTargetDir(),
      },
      ...(ui.branchName && {
        git: {
          branch: ui.branchName,
        },
      }),
      ...(ui.activeWorktree && {
        worktree: {
          name: ui.activeWorktree.slug,
          path: ui.activeWorktree.path,
          branch: ui.activeWorktree.branch,
          original_cwd: ui.activeWorktree.originalCwd,
          original_branch: ui.activeWorktree.originalBranch,
        },
      }),
      metrics: buildMetricsPayload(m),
      ...(vimModeRef.current !== undefined && {
        vim: { mode: vimModeRef.current },
      }),
    };

    // Kill the previous child process if still running.
    // 前回の子プロセスがまだ実行中なら kill する。
    if (activeChildRef.current) {
      activeChildRef.current.kill();
      activeChildRef.current = undefined;
    }

    // Bump generation so earlier in-flight callbacks are ignored.
    // 世代番号を進め、それ以前に実行中だったコールバックが無視されるようにする。
    const gen = ++generationRef.current;

    // exec() can throw synchronously: libuv reports a handful of spawn
    // errors (EACCES, ENOENT, …) via the async 'error' event, but anything
    // else — including EBADF, reported on macOS Node 22 in issue #3264 — is
    // thrown from ChildProcess.spawn. Without this guard the throw escapes
    // the setTimeout callback and crashes the CLI as uncaughtException.
    // exec() は同期的に例外を投げることがある。libuv は一部の spawn エラー（EACCES、ENOENT など）を
    // 非同期の 'error' イベントで通知するが、それ以外 — issue #3264 で macOS の Node 22 で報告された
    // EBADF を含む — は ChildProcess.spawn から throw される。このガードが無いと例外が setTimeout の
    // コールバックから漏れ、uncaughtException として CLI がクラッシュする。
    // 【補足】timeout: 5000 で 5 秒を超えたコマンドは打ち切り、maxBuffer で出力は 10KB までに制限する。
    let child: ChildProcess;
    try {
      child = exec(
        cmd!,
        { cwd: cfg.getTargetDir(), timeout: 5000, maxBuffer: 1024 * 10 },
        (error, stdout) => {
          if (gen !== generationRef.current) return; // stale （古い実行の結果なので捨てる）
          activeChildRef.current = undefined;
          const nextLines =
            !error && stdout
              ? stdout
                  .replace(/\r?\n$/, '')
                  .split(/\r?\n/)
                  .filter(Boolean)
                  .slice(0, MAX_STATUS_LINES)
              : [];
          // Skip the state update if the output is unchanged — avoids a
          // Footer re-render each periodic tick, which cuts wasted work
          // and reduces the window for Ink to miscount rows in narrow
          // terminals when `refreshInterval` runs at 1s (see #3383).
          // 出力が変わっていなければ state 更新をスキップする — 定期実行のたびに Footer が再レンダー
          // されるのを避けて無駄な処理を減らし、`refreshInterval` が 1 秒で動くとき狭い端末で Ink が
          // 行数を数え間違える余地を小さくする（#3383 参照）。
          // 【補足】setState に関数を渡し、同じ参照（prev）を返すと React は再レンダーを省略する。
          setOutput((prev) => {
            if (
              prev.length === nextLines.length &&
              prev.every((v, i) => v === nextLines[i])
            ) {
              return prev;
            }
            return nextLines;
          });
        },
      );
    } catch (err) {
      debugLog.error('statusline exec error:', (err as Error).message);
      setOutput([]);
      return;
    }

    activeChildRef.current = child;

    // Pass structured JSON context via stdin.
    // Guard against EPIPE if the child exits before we finish writing.
    // 構造化 JSON コンテキストを stdin で渡す。
    // 書き込み完了前に子プロセスが終了した場合の EPIPE（パイプ切断）エラーに備える。
    if (child.stdin) {
      child.stdin.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'EPIPE') {
          debugLog.error('statusline stdin error:', err.message);
        }
      });
      child.stdin.write(JSON.stringify(input));
      child.stdin.end();
    }
  }, [clearPullRequestLookup, ensurePullRequestNumber]);

  // 【補足】デバウンス（debounce）: 300ms 以内に連続して呼ばれた場合は最後の 1 回だけ doUpdate を実行する。
  // ストリーミング中のトークン数更新などで頻繁に変化しても、コマンドを連打しないため。
  const scheduleUpdate = useCallback(() => {
    if (debounceTimerRef.current !== undefined) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined;
      doUpdate();
    }, 300);
  }, [doUpdate]);

  // Trigger update when meaningful state changes
  // 意味のある状態変化があったときに更新をトリガーする。
  useEffect(() => {
    if (!statusLineCommand && !hasStatusLinePreset) {
      // Command removed — kill any in-flight process and discard callbacks.
      // コマンドが削除された — 実行中のプロセスを kill し、コールバックを破棄する。
      activeChildRef.current?.kill();
      activeChildRef.current = undefined;
      generationRef.current++;
      pullRequestLookupChildRef.current?.kill();
      pullRequestLookupChildRef.current = undefined;
      pullRequestLookupGenerationRef.current++;
      pullRequestLookupKeyRef.current = undefined;
      updatePullRequestNumber(undefined);
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      setOutput([]);
      return;
    }

    // 【補足】依存配列には設定系の値も含まれるが、実際に更新を予約するのは下のいずれかの値が変わった時だけ。
    // 設定系の変化は下のコマンド変更 effect が担当する。
    const prev = prevStateRef.current;
    if (
      sessionId !== prev.sessionId ||
      lastPromptTokenCount !== prev.promptTokenCount ||
      currentModel !== prev.currentModel ||
      effectiveVim !== prev.effectiveVim ||
      branchName !== prev.branchName ||
      worktreeSlug !== prev.worktreeSlug ||
      totalToolCalls !== prev.totalToolCalls ||
      totalLinesAdded !== prev.totalLinesAdded ||
      totalLinesRemoved !== prev.totalLinesRemoved ||
      streamingState !== prev.streamingState ||
      reasoningEffortKey !== prev.reasoningEffortKey
    ) {
      prev.sessionId = sessionId;
      prev.promptTokenCount = lastPromptTokenCount;
      prev.currentModel = currentModel;
      prev.effectiveVim = effectiveVim;
      prev.branchName = branchName;
      prev.worktreeSlug = worktreeSlug;
      prev.totalToolCalls = totalToolCalls;
      prev.totalLinesAdded = totalLinesAdded;
      prev.totalLinesRemoved = totalLinesRemoved;
      prev.streamingState = streamingState;
      prev.reasoningEffortKey = reasoningEffortKey;
      scheduleUpdate();
    }
  }, [
    statusLineCommand,
    hasStatusLinePreset,
    statusLinePresetUseThemeColors,
    statusLinePresetItemsKey,
    statusLineSettingsVersion,
    sessionId,
    lastPromptTokenCount,
    currentModel,
    effectiveVim,
    branchName,
    worktreeSlug,
    totalToolCalls,
    totalLinesAdded,
    totalLinesRemoved,
    streamingState,
    reasoningEffortKey,
    scheduleUpdate,
    updatePullRequestNumber,
  ]);

  // File edits made during a turn bypass in-memory settings; reload the user
  // scope on idle, then re-render only if ui.statusLine changed.
  // ターン中にエージェントがファイル編集で設定を変えても、メモリ上の設定には反映されない。
  // そこでアイドルになった時点でユーザースコープの設定をディスクから再読み込みし、
  // ui.statusLine が変わっていた場合にだけ再レンダーする。
  const [settingsReloadKey, setSettingsReloadKey] = useState(0);
  const prevStreamingForReloadRef = useRef(streamingState);
  useEffect(() => {
    const prev = prevStreamingForReloadRef.current;
    prevStreamingForReloadRef.current = streamingState;
    if (prev !== streamingState && streamingState === 'idle') {
      const before = JSON.stringify(settings.merged.ui?.statusLine);
      settings.reloadScopeFromDisk(SettingScope.User);
      const after = JSON.stringify(settings.merged.ui?.statusLine);
      if (before !== after) {
        setSettingsReloadKey((k) => k + 1);
      }
    }
  }, [streamingState, settings]);

  // Re-execute immediately when the command itself changes (hot reload).
  // Skip the first run — the mount effect below already handles it.
  // コマンド自体が変わったら即座に再実行する（ホットリロード）。
  // 初回はスキップする — 下のマウント effect がすでに処理している。
  useEffect(() => {
    if (!hasMountedRef.current) return;
    if (statusLineCommand || hasStatusLinePreset) {
      // Clear any pending debounce so we don't get a redundant second run.
      // 保留中のデバウンスを消し、余計な 2 回目の実行が起きないようにする。
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      doUpdate();
    }
    // Cleanup when command is removed is handled by the state-change effect.
    // コマンドが削除されたときの後始末は状態変化 effect が担当する。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    statusLineCommand,
    hasStatusLinePreset,
    statusLinePresetUseThemeColors,
    statusLinePresetItemsKey,
    statusLineSettingsVersion,
    settingsReloadKey,
  ]);

  // Re-render preset output once the async GitHub PR lookup returns.
  // 非同期の GitHub PR 番号取得が返ってきたら、プリセットの出力を再描画する。
  useEffect(() => {
    if (!hasMountedRef.current || !hasStatusLinePreset) return;
    scheduleUpdate();
  }, [
    pullRequestNumber,
    hasStatusLinePreset,
    statusLinePresetUseThemeColors,
    statusLinePresetItemsKey,
    statusLineSettingsVersion,
    scheduleUpdate,
  ]);

  // Periodic refresh — re-run the command every `refreshInterval` seconds.
  // The tick yields if a previous exec is still running: unlike state-change
  // triggers (which legitimately need to preempt stale data), the periodic
  // tick exists only to keep external data fresh, so killing an in-flight
  // child would starve commands that run longer than `refreshInterval` and
  // the statusline would never update. The 5s exec timeout still caps the
  // wait, and state-change triggers still go through `doUpdate` directly.
  // 定期更新 — `refreshInterval` 秒ごとにコマンドを再実行する。
  // 前回の実行がまだ動いていれば、その回の tick は譲る（何もしない）。状態変化によるトリガー
  // （古いデータを正当に置き換える必要がある）と違い、定期 tick は外部データを新しく保つためだけに
  // あるので、実行中の子プロセスを kill すると `refreshInterval` より長く動くコマンドが永遠に完了できず、
  // ステータスラインが一度も更新されなくなる。待ち時間は 5 秒の exec タイムアウトで上限があり、
  // 状態変化トリガーは引き続き `doUpdate` を直接通る。
  useEffect(() => {
    if (!statusLineCommand || !refreshInterval) return;
    const timer = setInterval(() => {
      if (activeChildRef.current) return;
      doUpdate();
    }, refreshInterval * 1000);
    return () => {
      clearInterval(timer);
    };
  }, [statusLineCommand, refreshInterval, doUpdate]);

  // Initial execution + cleanup
  // 初回実行 + 後始末（アンマウント時）。
  // 【補足】クリーンアップ内で ref の .current を直接参照すると lint 警告になるため、
  // 先にローカル変数へ ref オブジェクト自体を退避している。
  useEffect(() => {
    hasMountedRef.current = true;
    const genRef = generationRef;
    const debounceRef = debounceTimerRef;
    const childRef = activeChildRef;
    const pullRequestChildRef = pullRequestLookupChildRef;
    const pullRequestGenerationRef = pullRequestLookupGenerationRef;
    doUpdate();
    return () => {
      // Kill active child process and invalidate callbacks
      // 実行中の子プロセスを kill し、コールバックを無効化する。
      childRef.current?.kill();
      childRef.current = undefined;
      genRef.current++;
      pullRequestChildRef.current?.kill();
      pullRequestChildRef.current = undefined;
      pullRequestGenerationRef.current++;
      if (debounceRef.current !== undefined) {
        clearTimeout(debounceRef.current);
        debounceRef.current = undefined;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    lines: output,
    commandSourced: statusLineConfig?.type === 'command',
    useThemeColors: statusLinePreset?.useThemeColors === true,
    respectUserColors:
      statusLineConfig?.type === 'command' &&
      statusLineConfig.respectUserColors === true,
    // 【補足】第 2 引数: 直近のプロンプトトークン数がコンテキストウィンドウを超えているか。
    // 第 3 引数: 呼び出し側の keepAutomaticContextIndicator 指定、または、いずれかの出力行が
    // 利用可能幅で折り返すと MAX_STATUS_LINES を超える（＝表示が切れる）か。
    hideContextIndicator: resolveHideContextIndicator(
      statusLineConfig,
      uiState.sessionStats.lastPromptTokenCount >
        (config.getContentGeneratorConfig()?.contextWindowSize ?? Infinity),
      keepAutomaticContextIndicator ||
        output.some(
          (line) =>
            wrapAnsi(line, Math.max(1, availableWidth ?? terminalWidth - 4), {
              trim: false,
              hard: true,
            }).split('\n').length > MAX_STATUS_LINES,
        ),
    ),
  };
}
