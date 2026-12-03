/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 対話モード（TUI）の起動処理。Ink（React で端末 UI を描く
// ライブラリ）の render() を呼び、AppContainer を多数の Context Provider で包んで描画する。
// 主な呼び出し元: src/startup/route/interactiveRouteRunner.ts（動的 import して startInteractiveUI() を呼ぶ）。
// 関連: interactiveProjectRuntime.ts（プロジェクト切り替え時の再構築）、
// ui/hooks/useInteractiveProject.ts（再構築状態を React に橋渡しするフック）、
// ui/permissions/permissionQueueStore.ts（ツール実行の承認ダイアログ用キュー）、utils/cleanup.ts（終了時処理の登録）。

import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { render, Text, useInput } from 'ink';
import type { AppContainerComponent } from './ui/AppContainerProps.js';
import { FoldStateProvider } from './ui/contexts/FoldStateContext.js';
import { ConsolePatcher } from './ui/utils/ConsolePatcher.js';
import {
  registerCleanup,
  setupTtyCheck,
  gracefulExit,
} from './utils/cleanup.js';
import {
  type I18nService,
  type StartupWarning,
  type Config,
  type SessionResumeData,
  coreEvents,
  createWorkingStdio,
  disableMouseEvents,
  enableMouseEvents,
  disableLineWrapping,
  enableLineWrapping,
  shouldEnterAlternateScreen,
  writeToStdout,
  getVersion,
  markStartupMilestone,
  rememberApproval,
  createPermissionRequestHookBridge,
  permissionPromptNotifier,
  BRAND_CLI_NAME,
} from '@qwen-code/core';
import type { LoadedSettings } from './config/settings.js';
import type { SessionUiBinding } from './ui/session/prepareSessionUi.js';
import type { StartupCoordinator } from './startup/startupCoordinator.js';
import { SettingsContext } from './ui/contexts/SettingsContext.js';
import {
  detectSystemUiLocale,
  T,
  I18nServiceProvider,
} from './ui/i18n/index.js';
import { bindI18nSettings } from './ui/i18n/bindI18nSettings.js';
import { bindUiLocale } from './ui/i18n/uiLocaleState.js';
import { MouseProvider } from './ui/contexts/MouseContext.js';
import { StreamingState } from './ui/types.js';
import { computeTerminalTitle } from './utils/windowTitle.js';

import { SessionStatsProvider } from './ui/contexts/SessionContext.js';
import { VimModeProvider } from './ui/contexts/VimModeContext.js';
import { KeyMatchersProvider } from './ui/hooks/useKeyMatchers.js';
import { loadKeyMatchers } from './ui/key/keyMatchers.js';
import { KeypressProvider } from './ui/contexts/KeypressContext.js';
import { useKittyKeyboardProtocol } from './ui/hooks/useKittyKeyboardProtocol.js';
import { terminalCapabilityManager } from './ui/utils/terminalCapabilityManager.js';
import { ScrollProvider } from './ui/contexts/ScrollProvider.js';
import { TerminalProvider } from './ui/contexts/TerminalContext.js';
import { OverflowProvider } from './ui/contexts/OverflowContext.js';
import { KeyboardContextProvider } from './ui/contexts/KeyboardContextRegistry.js';
import { ActionHandlerRegistryProvider } from './ui/contexts/ActionHandlerRegistry.js';
import { AppFocusProvider } from './ui/state/AppFocusContext.js';
import { AlternateScreen } from './ink/components/AlternateScreen.js';
import { profiler } from './ui/components/profiler-state.js';
import {
  createPermissionQueueStore,
  createContinuationPresenter,
} from './ui/permissions/permissionQueueStore.js';
import { PermissionQueueProvider } from './ui/permissions/PermissionQueueContext.js';
import { initializeConsoleStore } from './ui/hooks/useConsoleMessages.js';
import type { SessionBrowserOpenOptions } from './ui/hooks/useSessionBrowser.js';
import type { WorktreeStartupRequest } from './utils/worktreeStartupRequest.js';
import type { RebuildInteractiveProject } from './interactiveProjectRuntime.js';
import { useInteractiveProject } from './ui/hooks/useInteractiveProject.js';

import {
  CliApplicationContext,
  type CliApplicationView,
} from './ui/contexts/CliApplicationContext.js';
import { configureTuiEnvironment } from './ui/utils/tuiEnvironment.js';

function createTuiPermissionQueue(config: Config) {
  // 权限队列随项目重建，并在渲染前接好 Hook 与审批持久化，避免沿用旧项目权限。
  // Hook 拒绝并要求中断时，桥接层默认读取本次重建所属 Config 的中断槽位：
  // 当前轮次的 abort 由编排器挂载后装进同一个 Config，桥接层建得更早也拿得到，
  // 而项目重建换掉 Config 后，旧树的卸载清理不会误伤新树的桥接。
  //
  // 日本語
  // 権限キューはプロジェクトの再構築ごとに作り直し、描画前に Hook と承認の永続化を接続する。
  // こうして旧プロジェクトの権限設定を引き継いでしまうのを防ぐ。
  // Hook が拒否して中断を要求したとき、ブリッジ層は既定で「この再構築に属する Config」の中断スロットを読む。
  // 現在のターンの abort（中断）はオーケストレーターがマウント後に同じ Config へ設定するので、
  // ブリッジがそれより早く作られていても取得できる。
  // また再構築で Config が差し替わった後、旧ツリーのアンマウント時の後片付けが新ツリーのブリッジを壊すことはない。
  // 【補足】戻り値の permissionQueueStore は AppWrapper 内の useMemo で runtime ごとに 1 回だけ作られ、
  // PermissionQueueProvider 経由で承認ダイアログ UI に渡される。
  // config.setPermissionAskHandler() により、core 側のツール実行で「確認が必要」になると
  // このキューに要求が積まれ、利用者の応答を待つ（Promise が解決されるまでツール実行が保留される）。
  const tuiHookBridge = createPermissionRequestHookBridge(config);
  const permissionQueueStore = createPermissionQueueStore({
    hookBridge: tuiHookBridge,
    onPromptShown: permissionPromptNotifier(config),
    getCurrentMode: () => config.getPermissionMode(),
    askFacts: config.permissionAskChannel.askFacts,
    onRemember: (scope, suggestions) => {
      // 队列早于会话权限对象创建；记住审批时才解析当前模块。
      // キューはセッションの権限オブジェクトより先に作られるため、承認を記憶する時点で初めて現在のモジュールを取得する。
      // 【補足】「常に許可」などを選んだときに呼ばれ、rememberApproval() が設定ファイルへの書き込みや
      // 権限モード変更（例: 自動承認モードへの切り替え）を行う。
      const permission = config.permission;
      if (!permission) return;
      rememberApproval({
        permission,
        scope,
        suggestions,
        settingsWriter: permission.getSettingsWriter?.(),
        onModeChange: (mode) =>
          config.setPermissionMode(mode, { trigger: 'tool' }),
      });
    },
  });
  config.setPermissionAskHandler(permissionQueueStore.askHandler);
  // 重复调用保护也使用同一确认队列。
  // 重複呼び出しの保護（同じツール呼び出しの繰り返し検知時の続行確認）も同じ確認キューを使う。
  config.confirmContinuation =
    createContinuationPresenter(permissionQueueStore);
  return permissionQueueStore;
}

// 【補足】対話 UI を起動する入口。処理の流れ:
//   1. 代替画面（alternate screen）やマウスイベントの有効化を判断する
//   2. キーバインド設定・バージョン・ウィンドウタイトル・console のフック（ConsolePatcher）を準備する
//   3. i18n（表示言語）を設定に結び付ける
//   4. AppWrapper（Provider 群 + AppContainer）を Ink の render() で描画する
//   5. 終了時の後片付け（アンマウント、行折り返しの復元、TTY 監視の解除）を registerCleanup() に登録する
// render() は描画を開始するだけで、この関数は UI の終了を待たずに戻る（アプリは React のイベントループで動き続ける）。
// sessionUi があるのは外部 UI とセッションを共有する場合で、そのときは表示言語を 'en' に固定する。
export async function startInteractiveUI(
  AppContainer: AppContainerComponent,
  i18nService: I18nService,
  config: Config,
  settings: LoadedSettings,
  startupWarnings: StartupWarning[],
  _workspaceRoot: string = process.cwd(),
  resumedSessionData: SessionResumeData | undefined,
  themeError: string | null,
  initialSessionTitle: string | undefined,
  initialSessionBrowserOptions?: SessionBrowserOpenOptions,
  startupCoordinator?: StartupCoordinator,
  worktreeStartupRequest?: WorktreeStartupRequest,
  rebuildProject?: RebuildInteractiveProject,
  application?: CliApplicationView,
  sessionUi?: SessionUiBinding,
) {
  const hasSessionBinding = !!sessionUi;
  initializeConsoleStore();

  // Never enter Ink alternate buffer mode when screen reader mode is enabled
  // as there is no benefit of alternate buffer mode when using a screen reader
  // and the Ink alternate buffer mode requires line wrapping harmful to
  // screen readers.
  // スクリーンリーダーモードでは Ink の
  // 代替画面バッファーを使わない。読み上げでは利点がなく、
  // 代替画面のための行折り返しが読み上げを
  // 妨げるため。
  // 【補足】代替画面（alternate screen）は vim や less のように、終了すると元の端末表示に戻る全画面モード。
  // マウス操作（スクロール等）もこのモードのときだけ有効にする。
  const useAlternateBuffer = shouldEnterAlternateScreen(
    config.getUseAlternateBuffer(),
    config.getScreenReader(),
  );
  const mouseEventsEnabled = useAlternateBuffer;
  if (mouseEventsEnabled) {
    enableMouseEvents();
    registerCleanup(() => {
      disableMouseEvents();
    });
  }

  const {
    matchers,
    config: keyBindingConfig,
    errors,
  } = await loadKeyMatchers();
  errors.forEach((error) => {
    coreEvents.emitFeedback('warning', error);
  });

  const version = await getVersion();
  setWindowTitle(initialSessionTitle ?? BRAND_CLI_NAME, settings);

  const consolePatcher = new ConsolePatcher({
    onNewMessage: (msg) => {
      coreEvents.emitConsoleLog(msg.type, msg.content);
    },
    debugMode: config.getDebugMode(),
  });
  consolePatcher.patch();
  // Use process 'exit' event instead of registerCleanup so consolePatcher stays
  // active throughout all async cleanup (hooks, et al.) and only restores
  // console at the very end — preventing debug/warn leaks to terminal on exit.
  // registerCleanup の代わりに process の 'exit' イベントに登録する。
  // フックなどの非同期終了処理の間も consolePatcher を有効に保ち、
  // 最後にだけ console を戻すことで、終了時に debug や warn の出力が端末に漏れないようにする。
  process.on('exit', consolePatcher.cleanup);

  const { stdout: inkStdout, stderr: inkStderr } = createWorkingStdio();

  const isShpool = !!process.env['SHPOOL_SESSION_NAME'];
  const systemUiLocale = hasSessionBinding ? undefined : detectSystemUiLocale();

  const localeOptions = {
    forcedLocale: hasSessionBinding ? ('en' as const) : undefined,
    systemLocale: systemUiLocale,
    dynamicContentEnabled: !hasSessionBinding,
  };
  bindI18nSettings(i18nService, settings, localeOptions)();
  registerCleanup(bindUiLocale(i18nService));

  // Create wrapper component to use hooks inside render
  // render の中でフックを使えるよう、ラッパーコンポーネントを作る。
  // 【補足】React のフック（useMemo, useEffect など）は関数コンポーネント内でしか呼べないため、
  // startInteractiveUI のローカル変数をクロージャで参照するコンポーネントをここで定義している。
  // useInteractiveProject() は /resume 等で別プロジェクトに切り替えるときに runtime（Config + 設定）を
  // 作り直し、再構築中は runtime が undefined になる。その間は「復元中…」または失敗メッセージを表示し、
  // Ctrl+C だけを受け付ける（useInput の isActive: !runtime）。
  const AppWrapper = () => {
    useKittyKeyboardProtocol();
    const project = useInteractiveProject(
      { config, settings, themeError },
      rebuildProject,
    );
    const runtime = project.runtime;
    const permissionQueueStore = useMemo(
      () => (runtime ? createTuiPermissionQueue(runtime.config) : undefined),
      [runtime],
    );
    const activeConfig = runtime?.config;
    const activeSettings = runtime?.settings;
    const lastSettings = useRef(settings);
    useEffect(() => {
      if (activeSettings) lastSettings.current = activeSettings;
    }, [activeSettings]);
    useLayoutEffect(
      () =>
        bindI18nSettings(
          i18nService,
          activeSettings ?? lastSettings.current,
          localeOptions,
        ),
      [activeSettings],
    );
    useInput(
      (input, key) => {
        if (key.ctrl && input === 'c') void gracefulExit(1);
      },
      { isActive: !runtime },
    );

    const content =
      activeConfig && activeSettings && permissionQueueStore ? (
        <KeyMatchersProvider value={matchers} config={keyBindingConfig}>
          <KeypressProvider config={activeConfig}>
            <MouseProvider mouseEventsEnabled={mouseEventsEnabled}>
              <TerminalProvider>
                <ScrollProvider>
                  <OverflowProvider>
                    <SessionStatsProvider
                      getSessionId={() => activeConfig.getSessionId()}
                    >
                      <VimModeProvider>
                        <KeyboardContextProvider>
                          <AppFocusProvider>
                            <ActionHandlerRegistryProvider>
                              <FoldStateProvider>
                                <PermissionQueueProvider
                                  store={permissionQueueStore}
                                >
                                  <AppContainer
                                    config={activeConfig}
                                    startupWarnings={startupWarnings}
                                    version={version}
                                    resumedSessionData={
                                      project.resumedSessionData ??
                                      resumedSessionData
                                    }
                                    sessionUi={sessionUi}
                                    themeError={runtime.themeError}
                                    initialSessionTitle={
                                      project.resumedSessionData
                                        ? undefined
                                        : initialSessionTitle
                                    }
                                    initialSessionBrowserOptions={
                                      project.resumedSessionData
                                        ? undefined
                                        : initialSessionBrowserOptions
                                    }
                                    worktreeStartupRequest={
                                      project.resumedSessionData
                                        ? undefined
                                        : worktreeStartupRequest
                                    }
                                    onProjectResume={
                                      rebuildProject
                                        ? project.resume
                                        : undefined
                                    }
                                    initialResumeOptions={project.resumeOptions}
                                    onInitialResumeComplete={
                                      project.resumedSessionData
                                        ? project.onInitialResumeComplete
                                        : undefined
                                    }
                                    initialPromptSubmittedRef={
                                      project.initialPromptSubmitted
                                    }
                                  />
                                </PermissionQueueProvider>
                              </FoldStateProvider>
                            </ActionHandlerRegistryProvider>
                          </AppFocusProvider>
                        </KeyboardContextProvider>
                      </VimModeProvider>
                    </SessionStatsProvider>
                  </OverflowProvider>
                </ScrollProvider>
              </TerminalProvider>
            </MouseProvider>
          </KeypressProvider>
        </KeyMatchersProvider>
      ) : (
        <Text>
          <T
            id={
              project.error
                ? 'session.projectRestore.failed'
                : 'session.projectRestore.loading'
            }
          />
        </Text>
      );

    // 旧项目卸载后仍保留语言设置，恢复中和失败提示不依赖已释放的 Config。
    // 旧プロジェクトをアンマウントした後も言語設定は保持し、復元中・失敗時の表示が解放済みの Config に依存しないようにする。
    // 【補足】そのため activeSettings が無い間は lastSettings（最後に有効だった設定を保持する useRef）を使う。
    const localizedContent = (
      <SettingsContext.Provider value={activeSettings ?? lastSettings.current}>
        <I18nServiceProvider service={i18nService}>
          <CliApplicationContext.Provider value={application}>
            {content}
          </CliApplicationContext.Provider>
        </I18nServiceProvider>
      </SettingsContext.Provider>
    );

    if (useAlternateBuffer) {
      return (
        <AlternateScreen mouseTracking={mouseEventsEnabled}>
          {localizedContent}
        </AlternateScreen>
      );
    }

    return localizedContent;
  };

  if (isShpool) {
    // Wait a moment for shpool to stabilize terminal size and state.
    // shpool 側で端末のサイズと状態が落ち着くまで少し待つ。
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // 【補足】stopDraining() は、起動中に stdin へ付けていた「データを読み捨てるだけのリスナー」を外す
  // （terminalCapabilityManager.ts）。以降の入力は Ink の render() が受け取る。
  // DEBUG 環境変数があるときは React.StrictMode で包み、副作用の二重実行などの問題を検出しやすくする。
  // onRender では最初の 1 フレームだけ起動計測のマイルストーン（tui_first_frame）を記録する。
  terminalCapabilityManager.stopDraining();
  configureTuiEnvironment({});
  let markedFirstFrame = false;

  const instance = render(
    process.env['DEBUG'] ? (
      <React.StrictMode>
        <AppWrapper />
      </React.StrictMode>
    ) : (
      <AppWrapper />
    ),
    {
      stdout: inkStdout,
      stderr: inkStderr,
      stdin: process.stdin,
      exitOnCtrlC: false,
      isScreenReaderEnabled: config.getScreenReader(),
      onRender: () => {
        if (!markedFirstFrame) {
          markedFirstFrame = true;
          markStartupMilestone('tui_first_frame', undefined, {
            alternate_buffer: useAlternateBuffer,
          });
        }
        profiler.reportFrameRendered();
      },
      // CC Ink engine deprecations: terminalBuffer, renderProcess,
      // incrementalRendering, standardReactLayoutTiming are no longer needed —
      // the engine uses in-process double buffering, cell-level diffing, and
      // microtask-deferred rendering by default.
      // CC Ink では terminalBuffer、renderProcess、
      // incrementalRendering、standardReactLayoutTiming は
      // 不要になった。プロセス内のダブルバッファー、セル単位の差分、
      // マイクロタスクに遅延した描画を標準で使うため。
      patchConsole: false,
      alternateBuffer: useAlternateBuffer,
    },
  );

  startupCoordinator?.startAfterFirstRenderCleanup(config, {
    // The session browser may still need any historical transcript. Avoid
    // recording project cleanup as complete until a later normal startup.
    // セッション一覧から過去のどの記録を開く可能性もある。
    // 次の通常起動までは、プロジェクトの片付けが完了したと記録しない。
    includeProjectCleanup: initialSessionBrowserOptions === undefined,
  });

  if (useAlternateBuffer) {
    disableLineWrapping();
    registerCleanup(() => {
      enableLineWrapping();
    });
  }

  registerCleanup(() => instance.unmount());

  registerCleanup(setupTtyCheck());
}

// 【補足】端末のウィンドウタイトルを OSC エスケープシーケンス（ESC ] 0 ; タイトル BEL）で設定する。
// プロセス終了時には空タイトルを書き込んで元に戻す。設定 ui.hideWindowTitle が true なら何もしない。
function setWindowTitle(title: string, settings: LoadedSettings) {
  if (!settings.merged.ui.hideWindowTitle) {
    // Initial state before React loop starts
    // React の処理ループ開始前の初期状態。
    const windowTitle = computeTerminalTitle({
      streamingState: StreamingState.Idle,
      isConfirming: false,
      sessionTitle: title,
      useDynamicTitle: settings.merged.ui.dynamicWindowTitle,
    });
    writeToStdout(`\x1b]0;${windowTitle}\x07`);

    process.on('exit', () => {
      writeToStdout(`\x1b]0;\x07`);
    });
  }
}
