/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄の下（フッター）に出す「ステータス行」。Composer.tsx が補完候補を出していないときに描画する。
// 設定 statusLine に `{ type: 'command', command: '...' }` があれば、そのシェルコマンドを実行し、
// セッション情報（モデル名、コンテキスト使用率、作業ディレクトリ、worktree 情報など）を JSON で標準入力に渡して、
// コマンドの標準出力（ANSI 色付き可）をそのまま表示する。未設定なら StatusLineDefault.tsx の組み込み表示を使う。
// コマンド実行と JSON 組み立ては core 側（executeStatusLineCommand / buildStatusLineInput）が担い、
// このファイルは「いつ実行するか（更新契機・debounce・中断）」と「表示」を担当する。
import type React from 'react';
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { StatusLineDataContext } from '../contexts/StatusLineDataContext.js';
import { useThemeRevision } from '../hooks/useThemeRevision.js';
import { Box, Text, Ansi } from 'ink';
import {
  executeStatusLineCommand,
  buildStatusLineInput,
  getDisplayString,
  getRawContextWindowSize,
} from '@qwen-code/core';
import type { Model, StatusLineConfig } from '@qwen-code/core';
import { useSettings } from '../contexts/SettingsContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useVimMode } from '../contexts/VimModeContext.js';
import { StatusLineDefault } from './StatusLineDefault.js';
import type { HistoryItem } from '../types.js';

/** Debounce delay in ms before executing the command after a trigger. */
// 更新を検出してからコマンドを実行するまでの、連続した変更をまとめる待ち時間（ミリ秒）。
const DEBOUNCE_MS = 300;

/**
 * Resolve the effective model ID, falling back to the server default model
 * when the current model is empty (for example after settings change during
 * an active session).
 */
// 実際に使うモデル ID を求める。
// セッション中に設定が変わった場合など、現在のモデルが空ならサーバーの既定モデルを使う。
function resolveModelId(listed: Model | undefined, model: string): string {
  return model || listed?.key || model;
}

/**
 * The id of the most recent completed assistant message, or `undefined` when
 * the assistant has not produced one yet.
 *
 * Streaming partials live in `pendingHistoryItems`; a block is committed to
 * `history` only once it is complete, so reading from `history` gives exactly
 * one trigger per assistant message rather than one per stream chunk.
 */
// 完了した直近のアシスタントメッセージの ID。
// まだ1件もなければ未定義。
// ストリーミング中の断片は pendingHistoryItems に置かれ、完了して初めて history に入るため、history を参照すると断片ごとではなくメッセージごとに1回だけ更新できる。
function findLastAssistantMessageId(
  history: readonly HistoryItem[],
): number | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i];
    if (item.type === 'gemini' || item.type === 'gemini_content') {
      return item.id;
    }
  }
  return undefined;
}

/**
 * Custom StatusLine component.
 *
 * When a user-configured shell command is present, runs it, pipes rich JSON
 * session data on stdin, and renders the stdout (including ANSI colors).
 *
 * When no custom command is configured — or when `disableAllHooks` is set —
 * falls back to the built-in default status line, which shows
 * model · workspace · diff stats.
 *
 * Updates are debounced at 300 ms and the command has a 5 s timeout.
 */
// カスタムのステータス行。
// 指定されたシェルコマンドに、標準入力からセッションの詳細を JSON で渡し、ANSI 色を含む標準出力を画面に表示する。
// 未設定または disableAllHooks が有効なら、モデル、ワークスペース、差分統計を示す組み込みの表示に戻す。
// 連続した更新は300ミリ秒でまとめ、コマンドのタイムアウトは5秒。
const StatusLineInner: React.FC = () => {
  useThemeRevision();
  const settings = useSettings();
  const uiState = useUIState();
  const config = useConfig();
  const { vimMode } = useVimMode();
  const additionalData = useContext(StatusLineDataContext);
  const additionalDataRef = useRef(additionalData);
  additionalDataRef.current = additionalData;
  // Polling can publish a new object with unchanged values. Only schedule a
  // command when the product fingerprint changes, using the existing debounce.
  // ポーリングで新しいオブジェクトが届いても、値は同じ場合がある。
  // 製品情報の内容を表す値が変わった場合にだけ、既存の待ち合わせ処理を通してコマンドの実行を予約する。
  const additionalDataFingerprint = additionalData?.fingerprint ?? '';

  // 【補足】ref（useRef）は再描画をまたいで値を保持する入れ物で、値を変えても再描画は起きない（Java のインスタンスフィールドに近い）。
  // - abortRef: 実行中のコマンドを中断するための AbortController（新しい実行を始める前に古い方を abort する）
  // - debounceRef: debounce（短時間の連続更新を 1 回にまとめる）用の setTimeout のハンドル
  // - logNextRef: 次の 1 回だけ実行ログを出すかどうか（初回とコマンド変更直後だけ true）
  const [statusText, setStatusText] = useState<string | undefined>(undefined);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const logNextRef = useRef(true);

  const lastAssistantMessageId = useMemo(
    () => findLastAssistantMessageId(uiState.history),
    [uiState.history],
  );

  const statusLineConfig = settings.merged.statusLine;
  // 【補足】型ガード関数（戻り値の型 `cfg is ...`）。true を返したとき、TypeScript は以降の cfg を
  // 「type が 'command' で、空でない command 文字列を持つ設定」として扱う。Java の instanceof 後のキャストを関数化したもの。
  const isValidConfig = (
    cfg: unknown,
  ): cfg is StatusLineConfig & { type: 'command'; command: string } =>
    !!cfg &&
    typeof cfg === 'object' &&
    (cfg as { type?: unknown }).type === 'command' &&
    typeof (cfg as { command?: unknown }).command === 'string' &&
    ((cfg as { command?: string }).command ?? '').trim().length > 0;

  // `disableAllHooks` is documented as a top-level kill switch for anything
  // that spawns user-supplied code, which includes the status line command.
  // Treating it as "no custom command" also skips payload assembly and falls
  // back to the built-in status line, which needs no subprocess at all.
  //
  // Deliberately NOT `config.isAllHooksDisabled()`: that flag is also true when
  // `hooksConfig.enabled` is false, and disabling the hook subsystem should not
  // silently take the user's status line with it. The gate below and the one
  // inside `doUpdate` must stay on this same predicate — if they disagree, the
  // render path keeps the custom branch while execution is skipped, which
  // renders an empty line instead of falling back.
  //
  // `settingsNonce` is bumped by AppContainer on CoreEvent.SettingsChanged, so
  // this re-evaluates when the kill switch is flipped rather than relying on
  // incidental re-renders from unrelated UI state.
  // disableAllHooks はユーザーが用意したコードの起動をまとめて止める設定で、ステータス行のコマンドも対象になる。
  // カスタムコマンド未設定と同じ扱いにし、入力データの組み立てもサブプロセスも不要な組み込み表示に戻す。
  // config.isAllHooksDisabled() は hooksConfig.enabled を切った場合も真になるため使わない。
  // フック機能を無効にしただけでユーザーのステータス行まで消さないため。
  // ここでの描画と doUpdate 内の実行で同じ条件を使わないと、実行されず何も表示できないカスタム欄が残る。
  // AppContainer は CoreEvent.SettingsChanged で settingsNonce を更新するため、無関係な再描画を待たずに設定の切り替えが反映される。
  const hooksDisabled = settings.merged.disableAllHooks === true;
  // 【補足】`void 式` は値を読むだけで捨てる書き方。settingsNonce を明示的に参照し、上記の「設定変更で再評価される」
  // 依存関係をコード上に残している（値そのものは使わない）。
  void uiState.settingsNonce;
  const hasCustomCommand = isValidConfig(statusLineConfig) && !hooksDisabled;

  // Track previous trigger values to detect changes.
  // `permissionMode` is in here because the payload carries it: without a
  // trigger of its own, a script showing "bypassPermissions" would keep
  // displaying the previous mode until the next assistant message — stale
  // exactly when being accurate matters most.
  // 前回の更新条件を保持して値の変化を検出する。
  // ペイロードに含める permissionMode 自体も監視する。
  // 個別の更新契機がないと、bypassPermissions を示すスクリプトでさえ次のアシスタントメッセージまで以前のモードを表示し続け、正確さが最も必要な場面で表示が古くなってしまう。
  const prevRef = useRef({
    messageId: lastAssistantMessageId,
    model: uiState.currentModel,
    contextWindow: uiState.currentContextWindow,
    vimMode,
    permissionMode: uiState.showPermissionModeIndicator,
    additionalDataFingerprint,
  });

  // INVARIANT: `doUpdate` must keep a stable identity.
  //
  // The "command changed" effect below lists `doUpdate` as a dependency so a
  // new command takes effect immediately. If `doUpdate` is recreated on every
  // render, that effect degrades into an undebounced `spawn` of the user's
  // shell command per render — and `uiState` changes at least once a second.
  // So every mutable input is mirrored into a ref here and read as
  // `*Ref.current` inside `doUpdate`, instead of going into its dependencies.
  // doUpdate は同じ関数として保持する。
  // 下の effect はコマンド変更をすぐ反映するため doUpdate に依存するので、毎回作り直すと、毎秒1回以上変わる uiState の再描画ごとに待ち合わせなしでシェルコマンドが起動する。
  // 値が変わる入力は個別の ref に格納し、依存配列に追加せず doUpdate 内で current から最新値を読む。
  const uiStateRef = useRef(uiState);
  uiStateRef.current = uiState;
  const configRef = useRef(config);
  configRef.current = config;
  const vimModeRef = useRef(vimMode);
  vimModeRef.current = vimMode;
  const statusLineConfigRef = useRef(statusLineConfig);
  statusLineConfigRef.current = statusLineConfig;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // 【補足】ステータス行コマンドを 1 回実行して表示を更新する本体。流れ:
  // 1. 停止設定を確認し、実行中の前回分を abort して新しい AbortController を用意
  // 2. 現在のモデル情報を（非同期で）取得し、その間にモデル・セッション等が変わっていたら破棄（stillCurrent）
  // 3. コンテキストウィンドウの使用率（直近プロンプトのトークン数 ÷ ウィンドウサイズ）などを計算
  // 4. buildStatusLineInput で JSON 入力を作り、拡張データ（StatusLineDataContext）があれば上乗せ
  // 5. executeStatusLineCommand で 5 秒タイムアウト付きで実行し、まだ最新なら結果を statusText に入れる
  const doUpdate = useCallback(async () => {
    if (!hasCustomCommand) {
      return;
    }

    // Runtime kill switch, on the same predicate as the render gate above.
    // `merged` is a live getter (config/settings.ts:385), so this sees a
    // hot-reloaded value even if this closure predates the change.
    // 上の描画側と同じ条件で、実行時にも停止設定を確認する。
    // merged は現在値を返すゲッター（config/settings.ts の 385 行目）なので、このクロージャーが変更前に作られていても再読み込み後の値を読み取れる。
    if (settingsRef.current.merged.disableAllHooks === true) {
      return;
    }

    // Abort any in-flight execution
    // 実行中の処理があれば中止する。
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const shouldLog = logNextRef.current;
    logNextRef.current = false;

    try {
      const currentUiState = uiStateRef.current;
      const currentConfig = configRef.current;
      const sessionStats = currentUiState.sessionStats;
      const identity = currentConfig.getModelRequestIdentity();
      const sessionId = currentConfig.getSessionId();
      const key = currentUiState.currentModel;
      const manager = currentConfig.getModelProviderManager();
      const listed = key
        ? await manager.getModel(key)
        : (await manager.listModels()).find(
            (entry) => entry.isDefault === true && entry.enabled !== false,
          );
      // 【補足】await の間に状況が変わった（中断された、設定オブジェクトやモデル・セッションが切り替わった）場合に、
      // 古い情報で表示を上書きしないための判定。非同期処理の「後から終わった古い結果」による競合（race condition）を防ぐ。
      const stillCurrent = () =>
        !controller.signal.aborted &&
        configRef.current === currentConfig &&
        uiStateRef.current.currentModel === key &&
        currentConfig.getModelRequestIdentity() === identity &&
        currentConfig.getSessionId() === sessionId;
      if (!stillCurrent()) return;
      const modelId = resolveModelId(listed, key);
      const contextWindowSize = getRawContextWindowSize(
        listed,
        currentConfig.getEffectiveContextWindow(listed, modelId),
      );
      const promptTokenCount = sessionStats.lastPromptTokenCount;
      const usedPercentage =
        contextWindowSize > 0
          ? Math.round((promptTokenCount / contextWindowSize) * 100)
          : null;
      const remainingPercentage =
        usedPercentage !== null ? 100 - usedPercentage : null;

      const targetDir = currentConfig.getTargetDir();

      // Inside a worktree session the project the user started from is the
      // worktree's origin, not the worktree itself — that is the only case
      // where `project_dir` carries information `current_dir` does not.
      // ワークツリーのセッションでは、開始元のプロジェクトはワークツリーそのものとは別にある。
      // この場合にだけ project_dir が current_dir とは異なる情報を示す。
      const worktreeSettings = currentConfig.getWorktreeSettings();
      const sessionName = currentConfig.topicState.getTopic();
      const agentName = currentConfig.getSessionAgent();
      const addedDirs = currentConfig.getWorkspaceContext().getDirectories();

      // 【補足】`...(cond && { key })` は「cond が真のときだけ key をオブジェクトに含める」ための書き方。
      // cond が偽（空文字や undefined）なら `...false` となり、何も追加されない。
      const input = buildStatusLineInput({
        // `config.getSessionId()` rather than core's module-level `sessionId`
        // constant: the latter is fixed at import time, while the config value
        // is reassigned on resume and on /clear. Using the constant here would
        // hand scripts a `session_id` that disagrees with `transcript_path`.
        // モジュール読み込み時に固定される sessionId 定数の代わりに、再開時や /clear 時に更新される config.getSessionId() を使う。
        // スクリプトに渡す session_id と transcript_path の食い違いを防ぐ。
        sessionId: currentConfig.getSessionId(),
        ...(sessionName && { sessionName }),
        cwd: targetDir,
        transcriptPath: currentConfig.getActiveSessionTranscriptPath(),
        permissionMode: currentConfig.getPermissionMode(),
        projectDir: worktreeSettings?.originalCwd ?? targetDir,
        ...(addedDirs.length > 0 && { addedDirs }),
        version: currentConfig.getCliVersion(),
        modelId,
        modelDisplayName: getDisplayString(listed, modelId),
        totalLinesAdded: sessionStats.stats.files.totalLinesAdded,
        totalLinesRemoved: sessionStats.stats.files.totalLinesRemoved,
        // The *current* context occupancy, not a session total — same source
        // that drives the percentage fields below. `buildStatusLineInput` also
        // accepts `totalOutputTokens`, but there is no equivalent per-turn
        // output figure, so that field is deliberately not emitted and is not
        // advertised to scripts either (see statusline-setup-agent.ts).
        // 下の使用率と同じ情報源から、現在のコンテキスト使用量を取る。
        // セッション全体の累計ではない。
        // buildStatusLineInput は totalOutputTokens も受け取れるが、それに当たるターン単位の出力値がないため、この項目は出力せず、スクリプト向けの説明にも載せない。
        // statusline-setup-agent.ts を参照。
        totalInputTokens: promptTokenCount,
        contextWindowSize,
        usedPercentage,
        remainingPercentage,
        vimMode: vimModeRef.current ?? undefined,
        ...(agentName && { agentName }),
        ...(worktreeSettings && {
          worktree: {
            name: worktreeSettings.name,
            path: worktreeSettings.path,
            // Omitted rather than emitted as '' — an empty string reads as a
            // real branch name to a jq script, a missing key does not.
            // 値がなければ空文字列を渡さず、項目を省く。
            // jq のスクリプトでは空文字列も実在するブランチ名と解釈されるが、未指定のキーなら区別できる。
            ...(worktreeSettings.worktreeBranch && {
              branch: worktreeSettings.worktreeBranch,
            }),
            ...(worktreeSettings.originalCwd && {
              original_cwd: worktreeSettings.originalCwd,
            }),
            ...(worktreeSettings.originalBranch && {
              original_branch: worktreeSettings.originalBranch,
            }),
          },
        }),
      });

      const text = await executeStatusLineCommand(
        statusLineConfigRef.current as StatusLineConfig,
        additionalDataRef.current?.buildInput(input) ?? input,
        controller.signal,
        5000,
        shouldLog,
      );

      if (stillCurrent()) {
        setStatusText(text);
      }
    } catch {
      // Silently swallow — the script failing should never break the UI
      // スクリプトの失敗で画面を壊さないよう、ここでは例外を出さない。
    }
    // Every other input is read through a ref — see the INVARIANT note above,
    // which is why this dependency list is exhaustive with a single entry.
    // それ以外の入力はすべて ref から読むため、この依存配列は1項目で足りる。
    // 上の doUpdate に関する説明を参照。
  }, [hasCustomCommand]);

  // Debounced scheduler
  // 立て続けに届いた更新をまとめて実行するスケジューラー
  const scheduleUpdate = useCallback(() => {
    if (debounceRef.current !== undefined) {
      clearTimeout(debounceRef.current);
    }
    debounceRef.current = setTimeout(() => {
      debounceRef.current = undefined;
      void doUpdate();
    }, DEBOUNCE_MS);
  }, [doUpdate]);

  // Re-run when trigger values change
  // 更新条件の値が変わったら再実行する。
  useEffect(() => {
    const prev = prevRef.current;
    if (
      lastAssistantMessageId !== prev.messageId ||
      uiState.currentModel !== prev.model ||
      uiState.currentContextWindow !== prev.contextWindow ||
      vimMode !== prev.vimMode ||
      uiState.showPermissionModeIndicator !== prev.permissionMode ||
      additionalDataFingerprint !== prev.additionalDataFingerprint
    ) {
      prevRef.current = {
        messageId: lastAssistantMessageId,
        model: uiState.currentModel,
        contextWindow: uiState.currentContextWindow,
        vimMode,
        permissionMode: uiState.showPermissionModeIndicator,
        additionalDataFingerprint,
      };
      scheduleUpdate();
    }
  }, [
    lastAssistantMessageId,
    uiState.currentModel,
    uiState.currentContextWindow,
    uiState.showPermissionModeIndicator,
    vimMode,
    additionalDataFingerprint,
    scheduleUpdate,
  ]);

  // Drop stale output when the command goes away or is switched off, so
  // flipping the kill switch mid-session cannot leave the last rendered line
  // frozen on screen.
  // コマンドを取り除いたり無効にしたりしたら古い出力を消し、セッション途中で停止しても最後の表示が画面に残り続けないようにする。
  useEffect(() => {
    if (!hasCustomCommand) {
      setStatusText(undefined);
    }
  }, [hasCustomCommand]);

  // Immediate update when the statusLine command itself changes
  // ステータス行のコマンド自体が変わったら、すぐに表示を更新する。
  const statusLineCommand = statusLineConfig?.command;
  const isFirstRender = useRef(true);
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    logNextRef.current = true;
    void doUpdate();
  }, [statusLineCommand, doUpdate]);

  // Initial execution + cleanup
  // 初回実行と後始末
  useEffect(() => {
    void doUpdate();
    return () => {
      abortRef.current?.abort();
      if (debounceRef.current !== undefined) {
        clearTimeout(debounceRef.current);
      }
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // No custom command configured — render built-in default status line
  // カスタムコマンドが未設定なら、組み込みのステータス行を描画する。
  if (!hasCustomCommand) {
    return <StatusLineDefault />;
  }

  const paddingX = statusLineConfig.padding ?? 0;

  return (
    <Box paddingX={paddingX} flexDirection="column">
      {statusText
        ? // Ink's `truncate` wrap treats the whole string as one line, so each
          // output line must be its own <Text> to keep multi-line scripts intact.
          // Ink の truncate は文字列全体を1行として扱う。
          // 複数行を返すスクリプトの出力をそのまま表示するため、各行を個別の Text に入れる。
          statusText.split('\n').map((line, index) => (
            <Text key={index} wrap="truncate">
              <Ansi dimColor>{line}</Ansi>
            </Text>
          ))
        : null}
    </Box>
  );
};

// 【補足】memo で包むと、親が再描画されても props が変わらない限りこのコンポーネントは再描画されない（props はないので
// 実質、使っている Context の値が変わったときだけ再描画される）。
export const StatusLine = memo(StatusLineInner);
