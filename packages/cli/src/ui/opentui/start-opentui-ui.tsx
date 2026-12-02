/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI entry wiring (Batch 6) — the opentui-side peer of
 * `startInteractiveUI.tsx`. llm.tsx calls this only after
 * `selectTuiRenderer()` picked opentui; returning `false` here (the renderer
 * failed to initialize) falls back to ink, which stays the default renderer.
 *
 * Owns everything the shell names as entry seams: the native renderer
 * lifecycle, the runtime sidecar, the live model turn, tool/shell/action
 * confirmation delivery, the two-press exit guard, the update-notification
 * wiring, startup-warning and resume replay, and the exit-echo cleanup chain
 * (render-error echo + resume hint, ink parity).
 *
 * 日本語
 * OpenTUI のエントリー配線（Batch 6）。`startInteractiveUI.tsx`（ink 版）に対応する OpenTUI 側の対等物。
 * llm.tsx は `selectTuiRenderer()` が opentui を選んだときだけこれを呼ぶ。ここで `false` を返す
 * （レンダラーの初期化に失敗した）と ink にフォールバックし、ink はデフォルトのレンダラーのままである。
 *
 * シェル（opentui-app-shell.tsx）がエントリーの継ぎ目として名指しするものをすべて所有する:
 * ネイティブレンダラーのライフサイクル、ランタイムのサイドカー、ライブのモデルターン、
 * ツール/シェル/アクションの確認の配送、2 回押しの終了ガード、アップデート通知の配線、
 * 起動時警告と再開履歴の再生、そして終了時エコーの後始末チェーン（描画エラーのエコー + 再開ヒント、ink と同等）。
 */

// 【補足】このファイルの役割: OpenTUI 版対話 UI の起動処理（startOpenTuiUI）と、そのルートコンポーネント
// （OpenTuiEntryApp）を提供する。呼び出し元: packages/cli/src/llm.tsx（動的 import して startOpenTuiUI を呼ぶ）。
// 構成:
//   - startOpenTuiUI(): ネイティブレンダラー生成 → テーマ適用 → スクリーンリーダー準備 → ランタイム生成 →
//     React ツリーを描画 → 終了時の後始末（cleanup）を登録 → セッション登録。失敗したら後片付けして false
//   - OpenTuiEntryApp: LLM とのターン（useOpenTuiLiveTurn、live-turn.ts）を保持し、各種フック（Vim、
//     フォローアップ提案、離席要約、アップデート通知、終了ガード）を配線して、画面本体 OpenTuiApp
//     （opentui-app-shell.tsx）に props として渡す
// `@jsxImportSource @opentui/react` により、このファイルの JSX は OpenTUI の要素（<box> 等）として扱われる。

import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { modsWanted } from '../../services/display-translation-mod.js';
import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
// Must evaluate before '@opentui/core': the asset-root side effect has to be
// in place before @opentui/core's module evaluation resolves the native
// library path (see opentui-assets.ts).
// '@opentui/core' より先に評価されなければならない。@opentui/core のモジュール評価がネイティブライブラリの
// パスを解決する前に、アセットのルートを設定する副作用が済んでいる必要があるため（opentui-assets.ts 参照）。
// 【補足】ESM の import は記述順に評価されるので、この行の位置そのものに意味がある。並べ替えてはいけない。
import './opentui-assets.js';
import {
  createCliRenderer,
  type CliRenderer,
  type KeyEvent,
} from '@opentui/core';
import {
  createRoot,
  useKeyboard,
  useTerminalDimensions,
  useRenderer,
} from '@opentui/react';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import { modBandInput } from '../utils/mod-band-tree.js';
import type { PartListUnion } from '@google/genai';
import {
  createDebugLogger,
  initShellAstParser,
  isDebugLogFileEnabled,
  registerSession,
  SessionEndReason,
  ToolConfirmationOutcome,
  type Config,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import {
  VimModeProvider,
  useVimModeActions,
  useVimModeState,
} from '../contexts/VimModeContext.js';
import { isValidSessionId } from '../../config/config.js';
import type { InitializationResult } from '../../core/initializer.js';
import type { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import { registerCleanup } from '../../utils/cleanup.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import { profileCheckpoint } from '../../utils/startupProfiler.js';
import { startPostRenderPrefetches } from '../../startup/startup-prefetch.js';
import {
  computeWindowTitle,
  writeTerminalTitle,
} from '../utils/windowTitle.js';
import { getCliVersion } from '../../utils/version.js';
import { sanitizeTerminalText } from '../utils/textUtils.js';
import { t } from '../../i18n/index.js';
import {
  SessionStatsProvider,
  useSessionStats,
} from '../contexts/SessionContext.js';
import {
  MessageType,
  type HistoryItem,
  type HistoryItemWithoutId,
} from '../types.js';
import { useUpdateNoticeFlush } from './use-update-notice-flush.js';
import { applyOpenTuiTheme } from './theme.js';
import {
  ScreenReaderOutputWriter,
  resolveScreenReaderPolicy,
  screenReaderRendererOptions,
} from './a11y-screen-reader.js';
import { ScreenReaderPresentation } from './screen-reader-presentation.js';
import { getActiveOpenTuiTheme } from './theme-parity.js';
import { useLogger } from '../hooks/useLogger.js';
import { useVim, type VimBuffer } from '../hooks/vim.js';
import { createVimBuffer } from './vim-buffer.js';
import { useAwaySummary } from '../hooks/useAwaySummary.js';
import type { UpdateObject } from '../utils/updateCheck.js';
import { OpenTuiApp } from './opentui-app-shell.js';
import { useFollowupSuggestionGeneration } from './followup-generation.js';
import { useTerminalFocus } from './focus-tracking.js';
import type { OpenTuiDialogRequest } from './commands-registry.js';
import { OpenTuiRuntime } from './opentui-runtime.js';
import { OpenTuiTranscriptView } from './transcript-view.js';
import {
  foldBatch,
  useOpenTuiLiveTurn,
  type OpenTuiSubmitOptions,
  type ForegroundShellOwner,
} from './live-turn.js';
import type { LiveHistoryItem } from './live-session-model.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import { ensureConfigInitialized } from './live-session.js';
import { consumeLastRenderError } from './opentui-error-boundary.js';
import { createExitGuard, exitGuardHint } from './exit-guard.js';
import { exitSession } from './exit-lifecycle.js';
import { OpenTuiSlashGateway } from './slash-gateway.js';
import { Command, matchesCommand } from './key-map.js';
import {
  returnToComposer,
  type OpenTuiComposerSlot,
} from './input-submission.js';
import { buildUiHistoryItems } from './session-switch.js';
import { projectHistoryToStreamEvents } from './item-projection.js';
import {
  armCapturedInputInjection,
  drainCapturedInputAsText,
} from './early-input.js';

const debugLogger = createDebugLogger('OPEN_TUI_START');

// 【補足】起動後（初回描画後）に行う処理のオプション。IDE 接続やテレメトリ初期化を描画後に遅延させるかどうか。
export interface StartOpenTuiUIOptions {
  postRenderConnectIde?: boolean;
  postRenderInitializeTelemetry?: boolean;
  extensionRefreshState?: ExtensionRefreshState;
}

// 【補足】ルートコンポーネントの props。startupHistory は再開時の履歴、startupWarnings は起動時の警告。
interface OpenTuiEntryAppProps {
  config: Config;
  settings: LoadedSettings;
  runtime: OpenTuiRuntime;
  startupWarnings: readonly string[];
  startupHistory: HistoryItem[];
  extensionRefreshState?: ExtensionRefreshState;
  /** Decoded early-captured keystrokes; injected into the composer once. （起動中に先行して捕捉したキー入力をデコードしたもの。入力欄に 1 回だけ注入する） */
  capturedText: string;
  /** Boot-computed auth auto-open request (U-6); null when none. （起動時に算出した、認証ダイアログを自動で開く要求（U-6）。無ければ null） */
  initialDialog: OpenTuiDialogRequest | null;
  screenReaderPresentation?: ScreenReaderPresentation;
}

// 【補足】OpenTUI 版のルートコンポーネント。LLM ターンの状態（live）と各種フックを束ね、OpenTuiApp に渡す。
function OpenTuiEntryApp({
  config,
  settings,
  runtime,
  startupWarnings,
  startupHistory,
  extensionRefreshState,
  capturedText,
  initialDialog,
  screenReaderPresentation,
}: OpenTuiEntryAppProps) {
  const { width, height } = useTerminalDimensions();
  const { toggleVimEnabled } = useVimModeActions();
  const { vimEnabled, vimMode } = useVimModeState();
  const renderer = useRenderer();
  // 【補足】Mod（拡張 UI）に、全画面（代替スクリーン）表示かどうかと端末幅を伝える。
  useEffect(() => {
    getInteractiveModSession(config)?.setPresentation({
      isFullscreen: renderer.screenMode === 'alternate-screen',
      columns: width,
    });
  }, [config, renderer, width]);
  const { stats, startNewSession } = useSessionStats();
  const logger = useLogger(config.storage, config.getSessionId());
  // A prompt handed back while a dialog has the composer unmounted waits in
  // the slot's `returned`.
  // ダイアログが入力欄をアンマウントしている間に差し戻されたプロンプトは、スロットの `returned` で待機する。
  // 【補足】composerHandle は入力欄コンポーネントの操作口（ref）。下の useOpenTuiLiveTurn は LLM とのターン
  // （送信・ストリーミング・ツール確認・中断）を管理するフックで、items が画面に表示する履歴項目の配列。
  const composerHandle: OpenTuiComposerSlot =
    useRef<OpenTuiComposerSlot['current']>(null);
  const live = useOpenTuiLiveTurn({
    config,
    logger,
    dualOutput: runtime.dualOutputBridge,
    onPromptReturned: (submission) =>
      returnToComposer(composerHandle, submission),
  });
  const {
    applyEvent,
    submit,
    interrupt,
    resetTranscript: resetLiveTranscript,
    settleWaitingCall,
  } = live;
  // 【補足】イベントを適用した直後の最新 items を ref にも反映し、再描画を待たずに参照できるようにする。
  const liveItemsRef = useRef(live.items);
  liveItemsRef.current = live.items;
  const appendTranscript = useCallback(
    (event: OpenTuiStreamEvent) => {
      const items = applyEvent(event);
      if (items) liveItemsRef.current = items;
      return items;
    },
    [applyEvent],
  );
  // The session the transcript belongs to, taken each time it is replaced:
  // a session switch replaces it after the core adopted the new session.
  // トランスクリプトが属するセッション。トランスクリプトが置き換えられるたびに取得し直す。
  // セッション切り替えは、core が新しいセッションを採用した後にトランスクリプトを置き換える。
  const [transcriptSessionId, setTranscriptSessionId] = useState(() =>
    config.getSessionId(),
  );
  const resetTranscript = useCallback(
    (events: OpenTuiStreamEvent[]) => {
      resetLiveTranscript(events);
      setTranscriptSessionId(config.getSessionId());
    },
    [config, resetLiveTranscript],
  );
  // The Mods' band above the prompt. OpenTUI has no session survey.
  // 入力欄の上に表示される Mod の帯（バンド）。OpenTUI にはセッションアンケートが無い。
  useEffect(() => {
    getInteractiveModSession(config)?.setRenderInput(
      modBandInput({
        columns: width,
        rows: height,
        isFullscreen: renderer.screenMode === 'alternate-screen',
        hasSurvey: false,
        isWorking: live.streaming,
      }),
    );
  }, [config, renderer, width, height, live.streaming]);

  // 【補足】入力履歴（↑キーで呼び出す過去のプロンプト）。モデルに送られたユーザー発言だけを集める。
  // 内容が変わらなければ同じ配列インスタンスを返し、下流コンポーネントの不要な再描画を防ぐ。
  const userMessagesRef = useRef<readonly string[]>([]);
  const userMessages = useMemo(() => {
    const next = live.items.flatMap((item) =>
      item.kind === 'user' &&
      item.sentToModel !== false &&
      (item.recallText ?? item.text).trim()
        ? [item.recallText ?? item.text]
        : [],
    );
    if (
      next.length !== userMessagesRef.current.length ||
      next.some((text, index) => text !== userMessagesRef.current[index])
    ) {
      userMessagesRef.current = next;
    }
    return userMessagesRef.current;
  }, [live.items]);

  // U-7: generate follow-up suggestions on the streaming→idle edge — the
  // entry owns that edge, the shell stays stream-state-free.
  // U-7: ストリーミング中→待機中に切り替わる瞬間にフォローアップの提案を生成する。
  // その切り替わりはエントリーが所有し、シェルはストリーム状態を持たないままにする。
  const { promptSuggestion, abortPromptSuggestion, dismissPromptSuggestion } =
    useFollowupSuggestionGeneration({
      config,
      settings,
      streaming: live.streaming,
      items: live.items,
      waitingCalls: live.waitingCalls,
    });

  // --- away recap (ink AppContainer's useAwaySummary parity) ----------------
  // The entry owns the live transcript and the streaming→idle edge, so the
  // hook mounts here rather than in the shell. The gate reads only
  // {type, sentToModel}, which the live rows carry under `kind`.
  // --- 離席時の要約（ink AppContainer の useAwaySummary と同等）---
  // エントリーがライブのトランスクリプトとストリーミング中→待機中の切り替わりを所有するので、
  // このフックはシェルではなくここにマウントする。判定が読むのは {type, sentToModel} だけで、
  // ライブの行ではそれを `kind` の下に持っている。
  const isFocused = useTerminalFocus();
  const recapActivity = useMemo(
    () =>
      live.items.flatMap((item) =>
        item.kind === 'user'
          ? [{ type: 'user', sentToModel: item.sentToModel }]
          : item.kind === 'away-recap'
            ? [{ type: 'away_recap' }]
            : [],
      ),
    [live.items],
  );
  const addRecapItem = useCallback(
    (item: HistoryItemWithoutId) => {
      if (item.type === 'away_recap') {
        applyEvent({ type: 'away-recap', text: item.text });
      }
      return 0;
    },
    [applyEvent],
  );
  useAwaySummary({
    enabled: settings.merged.general?.showSessionRecap ?? false,
    config,
    isFocused,
    isIdle: !live.streaming,
    addItem: addRecapItem,
    history: recapActivity,
    awayThresholdMinutes:
      settings.merged.general?.sessionRecapAwayThresholdMinutes,
  });

  // 【補足】最新のセッション統計を ref 経由で返す関数。参照が変わらないので props として安定して渡せる。
  const statsRef = useRef(stats);
  useEffect(() => {
    statsRef.current = stats;
  }, [stats]);
  const getSessionStats = useCallback(() => statsRef.current, []);

  // --- early-input injection (ink initialCapturedInput parity) -------------
  // --- 先行入力の注入（ink の initialCapturedInput と同等）---
  // 【補足】Vim モード用のバッファも用意する。vimComposerBuffer は入力欄がマウントされたときに設定される。
  const vimComposerBuffer = useRef<VimBuffer | null>(null);
  const vimBuffer = useMemo(
    () => createVimBuffer(() => vimComposerBuffer.current!),
    [],
  );
  const { handleInput: handleVimInput } = useVim(
    vimBuffer,
    (text) => {
      void composerHandle.current?.submitDraft?.(text);
    },
    () => composerHandle.current?.invalidateImportedInput?.(),
  );
  useEffect(
    () => armCapturedInputInjection(() => composerHandle.current, capturedText),
    [capturedText],
  );

  // --- startup warnings + resume replay --------------------------------------
  // --- 起動時の警告 + 再開履歴の再生 ---
  // 【補足】マウント時に 1 回だけ実行（依存配列が空）。再開履歴をトランスクリプトに流し、警告を表示し、
  // Mod からの通知を購読する（戻り値の購読解除関数がアンマウント時に呼ばれる）。
  useEffect(() => {
    if (startupHistory.length) {
      resetTranscript(projectHistoryToStreamEvents(startupHistory, { config }));
    }
    for (const warning of startupWarnings) {
      applyEvent({ type: 'warning', text: warning });
    }
    return getInteractiveModSession(config)?.subscribe((text) => {
      applyEvent({ type: 'info', text });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- update-notification wiring (ink AppContainer parity) -----------------
  // --- アップデート通知の配線（ink AppContainer と同等）---
  // 【補足】待機中（ストリーミングしていない）のときに、溜まっていた通知を履歴に流す。
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);
  const isIdleRef = useRef(true);
  useEffect(() => {
    isIdleRef.current = !live.streaming;
  }, [live.streaming]);
  const addUpdateItem = useCallback(
    (item: HistoryItemWithoutId) => {
      if (item.type === MessageType.INFO) {
        applyEvent({ type: 'info', text: item.text });
      } else if (item.type === MessageType.WARNING) {
        applyEvent({ type: 'warning', text: item.text });
      } else if (item.type === MessageType.ERROR) {
        applyEvent({ type: 'error', text: item.text });
      }
    },
    [applyEvent],
  );
  const setUpdateInfo = useCallback((info: UpdateObject | null) => {
    setUpdateNotice(info?.message ?? null);
  }, []);
  useUpdateNoticeFlush(addUpdateItem, setUpdateInfo, isIdleRef, live.streaming);

  // --- two-press exit guard (ink useDoublePress parity) ---------------------
  // --- 2 回押しの終了ガード（ink useDoublePress と同等）---
  // 【補足】Ctrl+C / Ctrl+D を一定時間内に 2 回押すと終了する。1 回目はヒントを表示するだけ。
  // slashGateway（slash-gateway.ts）はここで 1 つだけ生成し、OpenTuiApp に渡す。
  const slashGateway = useMemo(() => new OpenTuiSlashGateway(), []);
  const [exitHint, setExitHint] = useState<string | null>(null);
  const exitGuard = useMemo(
    () => createExitGuard({ onWindowExpired: () => setExitHint(null) }),
    [],
  );
  useEffect(() => () => exitGuard.dispose(), [exitGuard]);
  const streamingRef = useRef(live.streaming);
  useEffect(() => {
    streamingRef.current = live.streaming;
  }, [live.streaming]);
  const waitingCallsRef = useRef(live.waitingCalls);
  useEffect(() => {
    waitingCallsRef.current = live.waitingCalls;
  }, [live.waitingCalls]);
  // ink AppContainer's ctrl+O / alt+T toggle: one app-wide flag that forces
  // every committed thought open. It lives here rather than in the transcript
  // so the keystroke still lands while a dialog or a confirmation owns the
  // screen, the way ink's app-level handler does.
  // ink AppContainer の ctrl+O / alt+T のトグル: コミット済みのすべての思考（thought）を強制的に展開する、
  // アプリ全体で 1 つのフラグ。トランスクリプトではなくここに置くことで、ダイアログや確認画面が画面を
  // 占有している間もキー入力が届く（ink のアプリレベルのハンドラーと同じ）。
  const [thoughtsExpanded, setThoughtsExpanded] = useState(false);
  useKeyboard((key: KeyEvent) => {
    if (!matchesCommand(Command.TOGGLE_THINKING_EXPANDED, key)) return;
    key.preventDefault();
    setThoughtsExpanded((prev) => !prev);
  });
  // 【補足】Ctrl+C / Ctrl+D の処理:
  //   - キーを離したイベントや、終了系以外のキーは無視。コマンドの確定処理中も無視
  //   - Ctrl+D は入力欄に文字があれば無視（文字削除として扱われる）
  //   - Ctrl+C、またはツール確認待ち（parked）中、またはストリーミングしていないときは終了ガードを押す
  //     （2 回目なら終了、1 回目ならヒント表示）
  //   - ツール確認待ちなら Ctrl+C でその確認をキャンセル
  //   - ストリーミング中ならターンを中断
  useKeyboard((key: KeyEvent) => {
    if (
      key.eventType === 'release' ||
      (!matchesCommand(Command.QUIT, key) && !matchesCommand(Command.EXIT, key))
    )
      return;
    if (slashGateway.isCommitInProgress()) return;
    if (key.name === 'd' && composerHandle.current?.getText()) return;
    const guardKey = key.name === 'd' ? 'ctrl-d' : 'ctrl-c';
    const parked = waitingCallsRef.current[0];
    // Ink pre-arms C before cleanup; D only arms at an idle/confirmation boundary.
    // ink は C を後始末の前に先行して構える。D が構えられるのは、待機中か確認待ちの区切りのときだけ。
    if (key.name === 'c' || parked || !streamingRef.current) {
      if (exitGuard.press(guardKey) === 'exit') {
        if (slashGateway.isBusy()) slashGateway.cancel();
        void exitSession(config, 0);
        return;
      }
      setExitHint(exitGuardHint(guardKey));
    }
    if (parked) {
      if (key.name === 'c') {
        void parked.confirmationDetails
          .onConfirm(ToolConfirmationOutcome.Cancel)
          .catch(() => {});
        settleWaitingCall(parked.callId);
      }
      return;
    }
    if (streamingRef.current) {
      if (composerHandle.current?.cancelTurn)
        composerHandle.current.cancelTurn();
      else interrupt();
    }
  });

  // --- seams handed to the shell ---------------------------------------------
  // --- シェルに渡す継ぎ目 ---
  const modsEnabled = modsWanted(settings);
  const modRows = useMemo(
    () =>
      modsEnabled ? { config, sessionId: transcriptSessionId } : undefined,
    [config, modsEnabled, transcriptSessionId],
  );
  // The quit summary shares this seam: the screen-reader reseed matches
  // spoken rows by rendered text, so divergent display options would
  // re-announce the whole window before exit.
  // 終了時のサマリーもこの継ぎ目を共有する。スクリーンリーダーの再シード（reseed）は読み上げ済みの行を
  // 描画テキストで照合するので、表示オプションが食い違うと、終了前に窓全体が再び読み上げられてしまう。
  // 日本語（下の JSX 内のコメントの訳）: トランスクリプトの box は左右それぞれ 2 桁の余白を持つので、
  // 内容に使える幅は端末幅より 4 少ない。
  const renderTranscript = useCallback(
    (
      items: readonly LiveHistoryItem[],
      shell?: { owner: ForegroundShellOwner | null; focused: boolean },
    ) => (
      <box id="screen-reader-history" flexDirection="column">
        {/* The transcript box carries two columns of margin on each side, so
            its content budget is 4 short of the terminal width. */}
        <OpenTuiTranscriptView
          screenReader={Boolean(screenReaderPresentation)}
          items={items}
          modRows={modRows}
          availableWidth={Math.max(0, width - 4)}
          availableTerminalHeight={height}
          thoughtsExpanded={thoughtsExpanded}
          showToolCallArgs={settings.merged.ui?.showToolCallArgs === true}
          showTimestamps={settings.merged.output?.showTimestamps === true}
          showToolCallDetails={
            settings.merged.ui?.showToolCallDetails !== false
          }
          mouseTracking={settings.merged.ui?.mouseTracking !== false}
          awaitingCallId={live.waitingCalls[0]?.callId}
          activeShellCallId={shell?.owner?.callId}
          focusedShellCallId={shell?.focused ? shell.owner?.callId : undefined}
        />
      </box>
    ),
    [
      live.waitingCalls,
      width,
      height,
      thoughtsExpanded,
      settings,
      modRows,
      screenReaderPresentation,
    ],
  );
  const renderMain = useCallback(
    (shell?: { owner: ForegroundShellOwner | null; focused: boolean }) =>
      renderTranscript(live.items, shell),
    [renderTranscript, live.items],
  );

  // 【補足】描画中の致命的エラー（エラーバウンダリーが捕捉）時の処理。ログに残し、5 秒後に終了する。
  const handleRenderError = useCallback(
    (error: Error) => {
      debugLogger.error(
        `[FATAL_RENDER_ERROR] ${error.message}\n${error.stack ?? ''}`,
      );
      // ink parity: the fallback unmounted the composer and Ctrl+C handling;
      // schedule a graceful exit so the session cannot hang.
      // ink と同等: フォールバック表示は入力欄と Ctrl+C の処理をアンマウントしてしまうので、
      // セッションが固まらないよう穏やかな終了を予約する。
      setTimeout(() => {
        void exitSession(config, 1);
      }, 5000);
    },
    [config],
  );

  const handleStartNewSession = useCallback(
    (sessionId: string) => startNewSession(sessionId),
    [startNewSession],
  );

  const handleSubmitPrompt = useCallback(
    (
      content: PartListUnion,
      imagePaths?: readonly string[],
      options?: OpenTuiSubmitOptions,
    ) => submit(content, imagePaths, options),
    [submit],
  );

  // 【補足】終了処理: /quit 時に終了サマリー（統計など）を表示用項目に変換して quittingItems に入れ、
  // 画面を終了サマリーだけに切り替えた後、100ms 後に exitSession で終了する（サマリーを描画する猶予）。
  // スクリーンリーダー時は、/quit の発言を既存の行と同一オブジェクトに差し替えて再読み上げを防ぐ。
  const [quittingItems, setQuittingItems] = useState<
    readonly LiveHistoryItem[] | null
  >(null);
  const screenReaderOwner = useMemo(
    () => [config, transcriptSessionId],
    [config, transcriptSessionId],
  );
  // 【補足】useLayoutEffect は描画の確定前（DOM 更新直後・ペイント前）に同期実行されるフック。
  // 次のフレームの読み上げより前に、スクリーンリーダー側の履歴情報を確実に更新するために使う。
  useLayoutEffect(() => {
    screenReaderPresentation?.setHistory(
      screenReaderOwner,
      quittingItems ?? live.items,
      quittingItems !== null,
    );
  }, [screenReaderPresentation, screenReaderOwner, live.items, quittingItems]);

  const quitRequested = useRef(false);
  const handleQuit = useCallback(
    (messages: readonly HistoryItem[], invocationItemId?: number) => {
      if (quitRequested.current) return;
      quitRequested.current = true;
      if (!messages.length) {
        void exitSession(config, 0);
        return;
      }
      let items = foldBatch(
        projectHistoryToStreamEvents(messages, {
          config,
          stats: getSessionStats(),
        }),
      );
      if (screenReaderPresentation && invocationItemId !== undefined) {
        const invocation = liveItemsRef.current.find(
          (item) =>
            item.kind === 'user' &&
            (item.canonicalHistoryItem?.id ?? item.historyId) ===
              invocationItemId,
        );
        const closingUser = messages[0];
        if (invocation && closingUser?.type === 'user') {
          items = items.map((item) =>
            item.kind === 'user' && item.historyId === closingUser.id
              ? invocation
              : item,
          );
        }
      }
      setQuittingItems(items);
      config.getLlmClient()?.requestShutdown();
    },
    [config, getSessionStats, screenReaderPresentation],
  );
  useEffect(() => {
    if (quittingItems === null) return;
    const timer = setTimeout(() => {
      void exitSession(config, 0);
    }, 100);
    return () => clearTimeout(timer);
  }, [config, quittingItems]);

  if (quittingItems !== null) {
    return renderTranscript(quittingItems);
  }

  // 【補足】画面本体（opentui-app-shell.tsx の OpenTuiApp）に、ターン状態・コールバック・設定をまとめて渡す。

  return (
    <OpenTuiApp
      screenReader={Boolean(screenReaderPresentation)}
      config={config}
      settings={settings}
      logger={logger}
      startupHistory={startupHistory}
      getSessionStats={getSessionStats}
      sessionStats={stats}
      runtime={runtime}
      slashGateway={slashGateway}
      extensionRefreshState={extensionRefreshState}
      initialDialog={initialDialog}
      renderMain={renderMain}
      onSubmitPrompt={handleSubmitPrompt}
      onScheduleTool={live.scheduleTool}
      onRunModPrompt={live.runModPrompt}
      onRetryPrompt={live.retryLastPrompt}
      onInputProcessed={live.notifyInputProcessed}
      onQuit={handleQuit}
      onToggleVim={toggleVimEnabled}
      vimMode={vimEnabled ? vimMode : undefined}
      onTranscriptReset={resetTranscript}
      onTranscriptEvent={appendTranscript}
      onStartNewSession={handleStartNewSession}
      updateNotice={updateNotice}
      exitHint={exitHint}
      streaming={live.streaming}
      streamingCharsRef={live.streamingCharsRef}
      isReceivingContent={live.isReceivingContent}
      onInterrupt={interrupt}
      userMessages={userMessages}
      historyItems={live.items}
      isCurrentHistory={live.isCurrentHistory}
      onRewindTranscript={live.rewindTranscript}
      approvalMode={config.getApprovalMode()}
      messageQueue={live.messageQueue}
      onPopQueue={live.popQueue}
      foregroundShellControl={live}
      waitingToolCalls={live.waitingCalls}
      onToolCallSettled={live.settleWaitingCall}
      onRenderError={handleRenderError}
      composerHandle={composerHandle}
      vim={{
        buffer: vimComposerBuffer,
        handleInput: (key) =>
          Boolean(vimComposerBuffer.current) && handleVimInput(key),
        enabled: vimEnabled,
      }}
      promptSuggestion={promptSuggestion}
      onPromptSuggestionDismiss={dismissPromptSuggestion}
      onPromptSuggestionAbort={abortPromptSuggestion}
    />
  );
}

/**
 * Boots the OpenTUI backend. Returns `false` when the OpenTUI boot cannot
 * complete (renderer creation, runtime sidecar, or first render) so the
 * caller falls back to ink — startup must never die here.
 *
 * 日本語
 * OpenTUI バックエンドを起動する。OpenTUI の起動を完了できない場合（レンダラー生成、ランタイムの
 * サイドカー、初回描画のいずれかの失敗）は `false` を返し、呼び出し側が ink にフォールバックする。
 * 起動処理がここで落ちてプロセスが死ぬことは決してあってはならない。
 *
 * 【補足】処理手順:
 *   1. シェル構文解析器（tree-sitter）を先に温める
 *   2. createCliRenderer でネイティブレンダラーを生成（失敗なら false）
 *   3. テーマを適用し、スクリーンリーダーモードなら読み上げ用の仕組みを接続
 *   4. config の初期化を開始、端末タイトル設定、ランタイム（サイドカーファイル・メモリ監視）生成
 *   5. 先行入力の回収、認証ダイアログの要否判定、再開履歴の構築
 *   6. React ツリーを描画し、描画後のプリフェッチを開始
 *   7. 終了時の後始末（レンダラー破棄・エラー表示・再開ヒント・SessionEnd フック・セッション登録解除）を登録
 *   失敗時は作ったものを片付けて false を返す。
 */
export async function startOpenTuiUI(
  config: Config,
  settings: LoadedSettings,
  startupWarnings: string[],
  workspaceRoot: string = process.cwd(),
  initializationResult: InitializationResult,
  options: StartOpenTuiUIOptions = {},
): Promise<boolean> {
  // The renderer's constructor installs a bare `globalThis.window` to hang its
  // requestAnimationFrame shim on. web-tree-sitter's UMD wrapper probes
  // `window.document.currentScript` when it is first evaluated, so evaluating
  // it after that point throws — and the parser latches that failure
  // permanently, silently downgrading permission rules, read-only detection
  // and command-safety classification to their fallbacks for the whole
  // session. Warm it while `window` is still undefined.
  // レンダラーのコンストラクターは、requestAnimationFrame の代替実装をぶら下げるために素の
  // `globalThis.window` を設置する。web-tree-sitter の UMD ラッパーは最初の評価時に
  // `window.document.currentScript` を調べるので、それ以降に評価すると例外になる。しかもパーサーは
  // その失敗を恒久的に記憶し、権限ルール・読み取り専用判定・コマンド安全性の分類を、セッション全体を通じて
  // 黙ってフォールバック動作に格下げしてしまう。`window` がまだ未定義のうちに温めておく。
  await initShellAstParser().catch((err) => {
    debugLogger.warn('Shell AST parser warm-up failed:', err);
  });

  const screenReader = config.getScreenReader();
  let renderer: CliRenderer;
  try {
    renderer = await createCliRenderer({
      exitOnCtrlC: false,
      // The shared SIGINT handler confirms exit before running renderer cleanup.
      // Preserve the other OpenTUI 0.5.10 defaults.
      // 共通の SIGINT ハンドラーが、レンダラーの後始末を実行する前に終了を確認する（そのため SIGINT は外す）。
      // それ以外は OpenTUI 0.5.10 のデフォルトを保つ。
      exitSignals: [
        'SIGTERM',
        'SIGQUIT',
        'SIGABRT',
        'SIGHUP',
        'SIGPIPE',
        'SIGBREAK',
        'SIGBUS',
      ],
      // ink's ui.mouseTracking gate: off means no SGR mouse mode, so the
      // terminal keeps native right-click menus and OSC 8 link clicks.
      // ink の ui.mouseTracking による切り替え: オフなら SGR マウスモードを使わないので、
      // 端末本来の右クリックメニューや OSC 8 リンクのクリックが使える。
      // 【補足】スクリーンリーダーモードでは、出力をメモリにバッファし、画面を消さない設定にする
      // （読み上げ用テキストは ScreenReaderOutputWriter が別途 stdout に書く）。
      useMouse: !screenReader && settings.merged.ui?.mouseTracking !== false,
      ...(screenReader
        ? {
            ...screenReaderRendererOptions(
              resolveScreenReaderPolicy({ screenReader }),
            ),
            bufferedOutput: 'memory' as const,
            externalOutputMode: 'passthrough' as const,
            consoleMode: 'disabled' as const,
            clearOnShutdown: false,
          }
        : {}),
    });
  } catch (err) {
    debugLogger.error('OpenTUI renderer initialization failed:', err);
    writeStderrLine(
      `Warning: OpenTUI renderer unavailable — ${err instanceof Error ? err.message : String(err)} (falling back to ink)`,
    );
    return false;
  }

  // llm.tsx drained the deferred auto-theme probe before dispatching here, so
  // the active ink theme is final; mapping it once is enough for first paint.
  // llm.tsx はここへ振り分ける前に、遅延していた自動テーマ判定を済ませているので、
  // 有効な ink テーマは確定している。初回描画には 1 回変換するだけで十分。
  applyOpenTuiTheme(getActiveOpenTuiTheme());

  // Everything past renderer creation is also fallible (sidecar I/O, render,
  // prefetch wiring); a rejection must tear the renderer down and fall back
  // to ink instead of crashing the process (B2).
  // レンダラー生成以降もすべて失敗し得る（サイドカーの I/O、描画、プリフェッチの配線）。
  // 失敗したらプロセスをクラッシュさせずに、レンダラーを破棄して ink にフォールバックしなければならない（B2）。
  const root = createRoot(renderer);
  let runtime: OpenTuiRuntime | null = null;
  const presentation = screenReader
    ? new ScreenReaderPresentation(
        new ScreenReaderOutputWriter(
          (text) => {
            process.stdout.write(text);
          },
          () => process.stdout.columns ?? 80,
        ),
      )
    : undefined;
  const detachScreenReader = presentation?.observeFrames(
    renderer,
    () => renderer.root,
  );
  try {
    // Start the one shared initialization flight before anything can load
    // commands or submit; the turn path and the registry loader both await
    // (or join) this same flight via ensureConfigInitialized.
    // コマンドの読み込みや送信が始まる前に、共有の初期化処理を 1 本だけ開始する。ターンの経路と
    // レジストリのローダーは、どちらも ensureConfigInitialized 経由でこの同じ処理を待つ（または合流する）。
    // 【補足】ここでは await せず Promise を保持するだけ（再開セッションがある場合のみ下で待つ）。
    const initialization = ensureConfigInitialized(config);
    const version = await getCliVersion();
    if (
      !screenReader &&
      !settings.merged.ui?.hideWindowTitle &&
      settings.merged.ui?.showStatusInTitle !== false
    ) {
      writeTerminalTitle(
        (value) => process.stdout.write(value),
        computeWindowTitle(basename(workspaceRoot)),
      );
    }

    runtime = OpenTuiRuntime.create({ config, version });
    await runtime.writeRuntimeSidecar();
    runtime.startPressureMonitor();

    // 【補足】上の 3 行はランタイム生成、外部ツールが PID からセッション ID 等を逆引きするための runtime.json
    // サイドカーの書き出し、メモリ逼迫の定期監視の開始。
    // 下では、再開セッションがあれば初期化完了を待ってから読み直す（【推測】初期化中に内容が更新され得るため）。
    let resumedSession = config.getResumedSessionData();
    if (resumedSession) {
      await initialization;
      resumedSession = config.getResumedSessionData();
    }

    // Drain the early-captured input exactly once, before the renderer takes
    // over stdin; the decoded text is injected into the composer after mount.
    // レンダラーが stdin を引き継ぐ前に、先行して捕捉した入力をちょうど 1 回だけ回収する。
    // デコードしたテキストはマウント後に入力欄へ注入される。
    const capturedText = drainCapturedInputAsText();

    // 【補足】認証エラーがあるか認証方式が未設定なら、起動直後に認証ダイアログを開く。
    const initialDialog: OpenTuiDialogRequest | null =
      !initializationResult.skipStartupAuthDialog &&
      (initializationResult.authError || config.getAuthType() === undefined)
        ? {
            dialog: 'auth',
            initialError: initializationResult.authError ?? undefined,
          }
        : null;

    const startupHistory = resumedSession
      ? buildUiHistoryItems(resumedSession, { config, settings })
      : [];

    root.render(
      // children must sit in the props object: the provider declares it as a
      // required prop, which createElement's rest-children overloads can't fill.
      // children は props オブジェクトの中に置かなければならない。プロバイダーはそれを必須の prop として
      // 宣言しており、createElement の可変長 children のオーバーロードでは満たせないため。
      // eslint-disable-next-line react/no-children-prop
      createElement(SessionStatsProvider, {
        sessionId: config.getSessionId(),
        children: (
          <VimModeProvider settings={settings}>
            <OpenTuiEntryApp
              config={config}
              settings={settings}
              runtime={runtime}
              startupWarnings={startupWarnings}
              startupHistory={startupHistory}
              extensionRefreshState={options.extensionRefreshState}
              capturedText={capturedText}
              initialDialog={initialDialog}
              screenReaderPresentation={presentation}
            />
          </VimModeProvider>
        ),
      }),
    );
    profileCheckpoint('first_paint');

    startPostRenderPrefetches(config, settings, {
      connectIde: options.postRenderConnectIde ?? false,
      initializeTelemetry:
        options.postRenderInitializeTelemetry ??
        config.isTelemetryInitializationDeferred(),
    });

    // 【補足】終了時の後始末（utils/cleanup.ts の registerCleanup で登録し、プロセス終了時に順に実行される）。
    // `runtime!` の `!` は「ここでは null ではない」と TypeScript に伝える非 null アサーション。
    registerCleanup(async () => {
      runtime!.dualOutputBridge?.finalizeAssistantMessage();
      detachScreenReader?.();
      presentation?.dispose();
      root.unmount();
      renderer.destroy();
      await runtime!.shutdown();
      // If the error boundary caught a render crash, echo it now that the
      // renderer is torn down (ink startInteractiveUI parity).
      // エラーバウンダリーが描画のクラッシュを捕捉していたら、レンダラーを破棄した今それを表示する
      // （ink の startInteractiveUI と同等）。
      const renderError = consumeLastRenderError();
      if (renderError) {
        const loggedHint = isDebugLogFileEnabled()
          ? ' (logged to debug file)'
          : '';
        writeStderrLine(
          `\nRendering error${loggedHint}: ${sanitizeTerminalText(renderError.message)}`,
        );
      }
      // The resume hint survives exit only on the main screen; the alt-screen
      // transcript is discarded with the renderer. Mirrors the ink echo,
      // including the sessionId-shape and non-empty-transcript gates.
      // 再開のヒントが終了後も残るのは通常スクリーンの場合だけで、代替スクリーンのトランスクリプトは
      // レンダラーと一緒に破棄される。ink のエコーを、セッション ID の形式チェックと
      // トランスクリプトが空でないことのチェックも含めて再現する。
      try {
        if (process.stdout.isTTY && config.getChatRecordingService()) {
          const sessionId = config.getSessionId();
          const sessionFile = config.getTranscriptPath();
          if (
            isValidSessionId(sessionId) &&
            (await stat(sessionFile)).size > 0
          ) {
            writeStdoutLine(
              `\n${t('To continue this session, run')}\nqwen --resume ${sessionId}`,
            );
          }
        }
      } catch {
        // Best-effort: a hint must never block or break exit.
        // ベストエフォート: ヒントのせいで終了が妨げられたり壊れたりしてはならない。
      }
    });

    // SessionEnd hook parity (ink AppContainer registers the same cleanup):
    // user-configured SessionEnd hooks must fire on exit from this entry too.
    // SessionEnd フックの同等性（ink AppContainer も同じ後始末を登録する）:
    // ユーザーが設定した SessionEnd フックは、このエントリーからの終了時にも発火しなければならない。
    registerCleanup(async () => {
      try {
        await config
          .getHookSystem()
          ?.fireSessionEndEvent(SessionEndReason.PromptInputExit);
      } catch (err) {
        debugLogger.error(`SessionEnd hook failed: ${err}`);
      }
    });

    // Announce this session only after the teardown cleanup above is armed
    // (ink startInteractiveUI ordering).
    // 上の破棄用の後始末が登録された後で、初めてこのセッションを公表する（ink の startInteractiveUI と同じ順序）。
    // 【補足】registerSession は実行中セッションの一覧（レジストリ）に登録する。終了時に登録解除する。
    config.trackSessionRegistration(
      registerSession({
        sessionId: config.getSessionId(),
        cwd: config.getTargetDir(),
        qwenVersion: version,
        kind: 'tui',
      }),
    );
    registerCleanup(() => config.unregisterSessionRegistry());

    return true;
  } catch (err) {
    debugLogger.error('OpenTUI startup failed; falling back to ink:', err);
    writeStderrLine(
      `Warning: OpenTUI startup failed — ${err instanceof Error ? err.message : String(err)} (falling back to ink)`,
    );
    try {
      runtime?.dualOutputBridge?.finalizeAssistantMessage();
      detachScreenReader?.();
      presentation?.dispose();
      root.unmount();
      renderer.destroy();
      if (runtime) await runtime.shutdown();
    } catch {
      // Best-effort teardown; ink takes over from here.
      // ベストエフォートの片付け。ここから先は ink が引き継ぐ。
    }
    return false;
  }
}
