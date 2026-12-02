/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { render } from 'ink';
import React from 'react';
import {
  createDebugLogger,
  getLastPeerInboxFailure,
  type InboundPolicy,
  parseHeldExpiry,
  type PeerInboxStartFailure,
  isDebugLogFileEnabled,
  registerSession,
  type Config,
  writeRuntimeStatus,
} from '@qwen-code/qwen-code-core';
import { PeerMessaging } from '../peerMessaging/peer-messaging.js';
import {
  PeerInboxFailureContext,
  PeerMessagingContext,
} from '../peerMessaging/PeerMessagingContext.js';
import { inboundPolicyScope } from '../peerMessaging/inbound-policy-scope.js';
import {
  isCrossSessionMessagingActive,
  isCrossSessionMessagingOptedIn,
} from '../peerMessaging/enabled.js';
import type { LoadedSettings } from '../config/settings.js';
import { isValidSessionId } from '../config/config.js';
import type { InitializationResult } from '../core/initializer.js';
import type { ExtensionRefreshState } from '../config/extension-refresh-state.js';
import { DualOutputBridge } from '../dualOutput/DualOutputBridge.js';
import { DualOutputContext } from '../dualOutput/DualOutputContext.js';
import { RemoteInputWatcher } from '../remoteInput/RemoteInputWatcher.js';
import { RemoteInputContext } from '../remoteInput/RemoteInputContext.js';
import { AppContainer } from './AppContainer.js';
import { KeypressProvider } from './contexts/KeypressContext.js';
import { SessionStatsProvider } from './contexts/SessionContext.js';
import { SettingsContext } from './contexts/SettingsContext.js';
import { VimModeProvider } from './contexts/VimModeContext.js';
import { AgentViewProvider } from './contexts/AgentViewContext.js';
import { BackgroundTaskViewProvider } from './contexts/BackgroundTaskViewContext.js';
import { useKittyKeyboardProtocol } from './hooks/useKittyKeyboardProtocol.js';
import {
  disableKittyProtocol,
  pushKittyProtocolFlags,
} from './utils/kittyProtocolDetector.js';
import { installTerminalRedrawOptimizer } from './utils/terminalRedrawOptimizer.js';
import { installTerminalResizeReflow } from './utils/terminal-resize-reflow.js';
import { installSynchronizedOutput } from './utils/synchronizedOutput.js';
import {
  isInteractiveTerminal,
  shouldUseVirtualViewport,
} from './utils/terminal-buffer.js';
import {
  ErrorBoundary,
  consumeLastRenderError,
} from './components/shared/ErrorBoundary.js';
import { registerCleanup, runExitCleanup } from '../utils/cleanup.js';
import { stopAndGetCapturedInput } from '../utils/earlyInputCapture.js';
import { t } from '../i18n/index.js';
import { profileCheckpoint } from '../utils/startupProfiler.js';
import { writeStderrLine, writeStdoutLine } from '../utils/stdioHelpers.js';
import { sanitizeTerminalText } from './utils/textUtils.js';
import { startPostRenderPrefetches } from '../startup/startup-prefetch.js';
import { computeWindowTitle, writeTerminalTitle } from './utils/windowTitle.js';
import { getCliVersion } from '../utils/version.js';
import { primeGitBranchName } from './hooks/useGitBranchName.js';

// 【補足】このファイルの役割: 対話モード（TUI）の Ink 版 UI を起動するエントリーポイント。
// src/llm.tsx の対話モード分岐から startInteractiveUI() が呼ばれ、次を順に行う。
// 1. 端末タイトル設定・runtime.json（PID とセッションの対応表）の書き出し
// 2. 端末出力の最適化ラッパー（再描画最適化・同期出力・リサイズ時のリフロー対策）の導入
// 3. --json-fd/--json-file（二重出力）や --input-file（外部からの入力）の受け口の作成
// 4. 各種 Context Provider で AppContainer を包み、Ink の render() で描画開始
// 5. 描画後の先読み（IDE 接続・テレメトリ初期化）とメモリ圧迫チェックの定期実行
// 6. 終了時のクリーンアップ（アンマウント、端末状態の復元、再開コマンドの表示）を登録
// 7. セッションレジストリへの登録と、セッション間メッセージング（peer messaging）受信箱の起動
// OpenTUI 版のレンダラーは別実装（ui/opentui/**）で、こちらは ink 版。

const debugLogger = createDebugLogger('STARTUP');

// The tool scheduler only runs a pressure check after a tool call, so a long
// interactive conversation with no tool calls would never reclaim and could
// grow toward the V8 heap limit. This interval closes that gap.
// ツールスケジューラはツール呼び出しの後にしかメモリ圧迫チェックを行わないため、
// ツール呼び出しのない長い対話が続くとメモリ回収が一度も行われず、V8 のヒープ上限に近づきうる。
// この一定間隔のチェックがその抜けを埋める。
const PRESSURE_CHECK_INTERVAL_MS = 30_000;

// 【補足】起動オプション。postRender* は「初回描画の後に」IDE 接続やテレメトリ初期化を行うかどうか
// （起動を速く見せるため、重い処理を描画後へ遅らせる）。extensionRefreshState は拡張機能の
// 再読み込み状態を AppContainer へ引き渡すためのもの。
export interface StartInteractiveUIOptions {
  postRenderConnectIde?: boolean;
  postRenderInitializeTelemetry?: boolean;
  extensionRefreshState?: ExtensionRefreshState;
}

export async function startInteractiveUI(
  config: Config,
  settings: LoadedSettings,
  startupWarnings: string[],
  workspaceRoot: string = process.cwd(),
  initializationResult: InitializationResult,
  options: StartInteractiveUIOptions = {},
) {
  // 【補足】git ブランチ名の取得を先に開始しておき（await しない）、render() 直前で待ち合わせる。
  // CLI バージョン取得などと並行させて起動時間を短縮しつつ、初回描画にブランチ名を間に合わせるため。
  // 失敗しても起動を止めないよう catch で握りつぶしている。
  const branchPrimed = primeGitBranchName(config.getTargetDir()).catch(
    () => {},
  );
  const version = await getCliVersion();
  setWindowTitle(settings, basename(workspaceRoot));

  // Write a small runtime.json sidecar next to the chat log so external
  // tools (terminal multiplexers, IDE integrations, status daemons) can
  // map the running PID back to its session id and work directory.
  // Best-effort: a read-only filesystem must not prevent the UI from
  // starting up. Marking the runtime status as enabled is what arms the
  // session-swap refresh in `Config.refreshSessionId()` — without this
  // call, the sidecar would never update on `/clear` or `/resume`.
  //
  // 日本語
  // チャットログの隣に小さな runtime.json（サイドカーファイル）を書き出し、外部ツール
  // （端末マルチプレクサ、IDE 連携、ステータス常駐プロセスなど）が実行中の PID から
  // セッション ID と作業ディレクトリを引けるようにする。
  // ベストエフォート: 読み取り専用のファイルシステムでも UI の起動を妨げてはならない。
  // ランタイム状態を有効としてマークすることで、`Config.refreshSessionId()` のセッション切り替え時の
  // 更新処理が有効になる。この呼び出しが無いと、`/clear` や `/resume` でサイドカーが更新されない。
  try {
    const sessionId = config.getSessionId();
    const runtimeStatusPath = config.storage.getRuntimeStatusPath(sessionId);
    await writeRuntimeStatus(runtimeStatusPath, {
      sessionId,
      workDir: config.getTargetDir(),
      qwenVersion: version,
    });
    config.markRuntimeStatusEnabled();
  } catch {
    // ignored: best-effort, never block UI startup.
    // 無視する: ベストエフォートであり、UI の起動を決して妨げない。
  }

  // 【補足】TTY（実際の端末）で、かつスクリーンリーダーモードでない場合だけ、stdout.write を
  // ラップする出力最適化を入れる。戻り値はラップを外す復元関数で、終了時クリーンアップで呼ぶ。
  // 対象外の場合は何もしない関数 `() => {}` を入れて、呼び出し側の分岐を不要にしている。
  const restoreTerminalRedrawOptimizer =
    process.stdout.isTTY && !config.getScreenReader()
      ? installTerminalRedrawOptimizer(process.stdout)
      : () => {};
  const restoreSynchronizedOutput =
    process.stdout.isTTY && !config.getScreenReader()
      ? installSynchronizedOutput(process.stdout)
      : () => {};

  // Create dual output bridge if --json-fd or --json-file is specified.
  // Errors are caught so a bad fd/path degrades gracefully instead of
  // preventing the TUI from launching.
  // --json-fd または --json-file が指定されていれば二重出力ブリッジを作る。
  // 不正な fd やパスでも TUI の起動を止めず機能を縮退させるよう、エラーは捕捉する。
  // 【補足】二重出力（dual output）: TUI 表示と並行して、イベントを JSON 形式で別の出力先にも流す仕組み。
  // 外部ツールが TUI セッションの内容を機械可読な形で受け取るために使う。
  // `config.getJsonFd?.()` の `?.()` はメソッド自体が無い場合（テストのモック等）に呼び出しを省く書き方。
  let dualOutputBridge: DualOutputBridge | null = null;
  const jsonFd = config.getJsonFd?.();
  const jsonFile = config.getJsonFile?.();
  try {
    if (jsonFd != null) {
      dualOutputBridge = new DualOutputBridge(
        config,
        { fd: jsonFd },
        { version },
      );
    } else if (jsonFile != null) {
      dualOutputBridge = new DualOutputBridge(
        config,
        { filePath: jsonFile },
        { version },
      );
    }
  } catch (err) {
    debugLogger.error('Failed to initialize dual output bridge:', err);
    writeStderrLine(
      `Warning: dual output disabled — ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Create remote input watcher if --input-file is specified.
  // This enables bidirectional sync: an external process writes JSONL
  // commands to this file, and the TUI processes them as user messages.
  // --input-file が指定されていればリモート入力ウォッチャーを作る。
  // これにより双方向の同期が可能になる: 外部プロセスがこのファイルに JSONL 形式のコマンドを書き込み、
  // TUI がそれをユーザーメッセージとして処理する。
  let remoteInputWatcher: RemoteInputWatcher | null = null;
  const inputFile = config.getInputFile?.();
  if (inputFile) {
    try {
      remoteInputWatcher = new RemoteInputWatcher(inputFile);
    } catch (err) {
      debugLogger.error('Failed to initialize remote input watcher:', err);
      writeStderrLine(
        `Warning: remote input disabled — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Drain the early-captured input exactly once, before any React rendering.
  // Must be outside any component/effect so StrictMode's mount/cleanup/remount
  // always reads from the same stable prop rather than the (now empty) module buffer.
  // 起動直後に先行キャプチャした入力を、React の描画より前にちょうど 1 回だけ取り出す。
  // コンポーネントや effect の外で行う必要がある。そうすれば StrictMode のマウント／クリーンアップ／
  // 再マウントのどの時点でも、（取り出し後は空になる）モジュール内バッファではなく、同じ安定した prop から読める。
  // 【補足】起動処理中（UI 表示前）にユーザーが打ち込んだキー入力を失わないための仕組み
  // （utils/earlyInputCapture.ts）。取り出した入力は KeypressProvider に渡される。
  const initialCapturedInput = stopAndGetCapturedInput();

  // 【補足】仮想ビューポート（virtual viewport, VP）を使うかの判定。VP モードでは代替画面
  // （alternate screen。vim などのように全画面を占有し、終了時に元の画面へ戻る端末機能）に描画し、
  // スクロール等をアプリ側で管理する。設定 ui.useTerminalBuffer、スクリーンリーダー、端末が対話的かで決まる。
  const useVP = shouldUseVirtualViewport(
    settings.merged.ui?.useTerminalBuffer,
    config.getScreenReader(),
    isInteractiveTerminal(),
  );

  // On width shrink the terminal reflows the printed frame into more physical
  // rows than Ink's stale erase count (issue #8557); amplify the clear to the
  // reflowed height. Installed before render() so the resize listener runs
  // ahead of Ink's resized().
  // 端末の幅が縮むと、端末は表示済みのフレームを折り返し直して、Ink が覚えている（古い）消去行数より
  // 多くの物理行にしてしまう（issue #8557）。そこで消去範囲を折り返し後の高さまで広げる。
  // リサイズのリスナーが Ink の resized() より先に動くよう、render() の前に導入する。
  const resizeReflow =
    process.stdout.isTTY && !config.getScreenReader()
      ? installTerminalResizeReflow(process.stdout, { virtualViewport: useVP })
      : { restore: () => {}, repaint: () => {} };

  // Cross-session messaging (on by default; see peerMessaging/enabled.ts). The inbox is
  // owned outside React — bound once per process by the block at the end of
  // this function — and this promise is how the bound instance (or null,
  // when the feature is off or the socket could not be bound) reaches the
  // tree.
  // セッション間メッセージング（既定で有効。peerMessaging/enabled.ts 参照）。受信箱（inbox）は React の外が
  // 所有し、この関数末尾のブロックでプロセスにつき 1 回だけバインドされる。この Promise は、バインドされた
  // インスタンス（機能がオフ、またはソケットをバインドできなかった場合は null）を React ツリーへ届ける経路である。
  // 【補足】`new Promise` の resolve 関数を外側の変数 publishPeerMessaging に取り出しておき、後で
  // 関数末尾から呼んで値を「公開」するパターン（Java の CompletableFuture.complete() に相当）。
  let publishPeerMessaging: (
    messaging: PeerMessaging | null,
  ) => void = () => {};
  const peerMessagingReady = new Promise<PeerMessaging | null>((resolve) => {
    publishPeerMessaging = resolve;
  });

  // Create wrapper component to use hooks inside render
  // render の中でフックを使うためにラッパーコンポーネントを作る
  // 【補足】React のフック（useState / useEffect など）は関数コンポーネント内でしか呼べないため、
  // この関数の変数（config, settings 等）をクロージャで参照するコンポーネントをここで定義している。
  const AppWrapper = () => {
    const kittyProtocolStatus = useKittyKeyboardProtocol();
    const nodeMajorVersion = parseInt(process.versions.node.split('.')[0], 10);

    // Subscribe only. Binding the inbox from an effect would bind it twice
    // under StrictMode's mount/unmount/remount, and both mounts resolve the
    // same PID-keyed socket path: the first instance's deferred close()
    // unlinks the socket file the second one just bound, leaving a server
    // listening where no peer can reach it.
    // ここでは購読（subscribe）のみ行う。受信箱のバインドを effect から行うと、StrictMode の
    // マウント／アンマウント／再マウントで 2 回バインドされ、両方のマウントが同じ PID ベースの
    // ソケットパスを使う。すると 1 つ目のインスタンスの遅延した close() が、2 つ目がバインドしたばかりの
    // ソケットファイルを削除してしまい、どのピアからも到達できない場所でサーバーが待ち受け続けることになる。
    const [peerMessaging, setPeerMessaging] =
      React.useState<PeerMessaging | null>(null);
    const [peerInboxFailure, setPeerInboxFailure] =
      React.useState<PeerInboxStartFailure | null>(null);
    // 【補足】alive フラグは、アンマウント後に Promise が解決しても setState しないためのガード
    // （アンマウント済みコンポーネントの状態更新を防ぐ定番パターン）。依存配列 [] なのでマウント時に 1 回だけ実行。
    React.useEffect(() => {
      let alive = true;
      void peerMessagingReady.then((messaging) => {
        if (!alive) return;
        setPeerMessaging(messaging);
        // A null inbox for a session that takes part is a bind that failed;
        // the cause is what the user needs, not the null. A session that
        // does not take part — the setting off, or `--bare`/`--safe-mode` —
        // publishes null on purpose and has no failure to explain.
        // 参加すべきセッションで受信箱が null なのは、バインドが失敗したということ。
        // ユーザーに必要なのは null ではなくその原因である。参加しないセッション（設定がオフ、
        // または `--bare`/`--safe-mode`）は意図的に null を公開しており、説明すべき失敗はない。
        if (
          messaging === null &&
          isCrossSessionMessagingActive(settings.merged, config)
        ) {
          const failure = getLastPeerInboxFailure();
          // A different question from the helper above: not "is messaging
          // on", which an unset key also answers yes, but "did a person
          // write `true`" — in their user settings or this workspace's, not
          // in an operator's defaults, which merged settings cannot tell
          // apart. The switch is on by default, so a platform with no inbox
          // transport would otherwise greet every one of its users with a
          // failure about a feature they never asked for; that one is said
          // only to someone who opted in by hand. A bind that failed where
          // it should have worked is said to everyone: they are
          // unreachable, and this line is the only place they learn it.
          // 上のヘルパーとは別の問い。「メッセージングがオンか」（未設定のキーでも yes になる）ではなく、
          // 「人が `true` と書いたか」— それもユーザー設定かこのワークスペースの設定で。運用者の既定値の中ではない
          // （マージ済み設定ではそれらを区別できない）。このスイッチは既定でオンなので、受信箱の通信手段が
          // 無いプラットフォームでは、頼んでもいない機能の失敗メッセージを全ユーザーに見せることになってしまう。
          // そのため、その失敗（unsupported_platform）は手動でオプトインした人にだけ伝える。一方、
          // 本来動くはずの場所でバインドが失敗した場合は全員に伝える。その人には他から到達できず、
          // この表示がそれを知る唯一の場所だからである。
          const optedInByHand = isCrossSessionMessagingOptedIn(settings);
          if (
            failure !== null &&
            (failure.cause !== 'unsupported_platform' || optedInByHand)
          ) {
            setPeerInboxFailure(failure);
          }
        }
      });
      return () => {
        alive = false;
      };
    }, []);

    return (
      <PeerInboxFailureContext.Provider value={peerInboxFailure}>
        <PeerMessagingContext.Provider value={peerMessaging}>
          <RemoteInputContext.Provider value={remoteInputWatcher}>
            <DualOutputContext.Provider value={dualOutputBridge}>
              <SettingsContext.Provider value={settings}>
                <KeypressProvider
                  kittyProtocolEnabled={kittyProtocolStatus.enabled}
                  config={config}
                  debugKeystrokeLogging={
                    settings.merged.general?.debugKeystrokeLogging
                  }
                  pasteWorkaround={
                    process.platform === 'win32' || nodeMajorVersion < 20
                  }
                  initialCapturedInput={initialCapturedInput}
                >
                  <SessionStatsProvider sessionId={config.getSessionId()}>
                    <VimModeProvider settings={settings}>
                      <AgentViewProvider config={config}>
                        <BackgroundTaskViewProvider config={config}>
                          <AppContainer
                            config={config}
                            settings={settings}
                            startupWarnings={startupWarnings}
                            version={version}
                            initializationResult={initializationResult}
                            initialUseVirtualViewport={useVP}
                            extensionRefreshState={
                              options.extensionRefreshState
                            }
                            repaintViewport={resizeReflow.repaint}
                          />
                        </BackgroundTaskViewProvider>
                      </AgentViewProvider>
                    </VimModeProvider>
                  </SessionStatsProvider>
                </KeypressProvider>
              </SettingsContext.Provider>
            </DualOutputContext.Provider>
          </RemoteInputContext.Provider>
        </PeerMessagingContext.Provider>
      </PeerInboxFailureContext.Provider>
    );
  };

  // 【補足】JSX の Provider の入れ子（上の return）について: 外側から順に、peer messaging の失敗情報、
  // peer messaging 本体、リモート入力、二重出力、設定、キー入力、セッション統計、Vim モード、
  // エージェント表示、バックグラウンドタスク表示の各 Context を提供し、最内側で AppContainer
  // （UI 本体。ui/AppContainer.tsx）を描画する。pasteWorkaround は Windows や Node 20 未満で
  // 貼り付け入力を正しく扱うための回避策を有効にするフラグ。

  const stdoutMaxListeners = process.stdout.getMaxListeners();
  if (useVP) {
    // Visible VP rows each subscribe to resize through Ink's useBoxMetrics.
    // Node's default warning writes into the alternate screen and shifts mouse
    // coordinates even though these listeners are owned and cleaned up.
    // 表示中の VP の各行は、Ink の useBoxMetrics を通じてリサイズイベントを購読する。
    // Node の既定の警告（リスナー数上限超過の MaxListenersExceededWarning）は代替画面に書き込まれて
    // マウス座標をずらしてしまう。これらのリスナーは管理されクリーンアップされるにもかかわらず、である。
    // 【補足】そのため setMaxListeners(0)（無制限）にして警告を抑止し、終了時に元の値へ戻す。
    process.stdout.setMaxListeners(0);
  }
  await branchPrimed;
  // 【補足】ErrorBoundary は描画中の例外を捕捉する React コンポーネント（Java の try/catch を
  // コンポーネントツリーに対して行うイメージ）。recordForExitEcho により、捕捉したエラーを
  // 終了時に stderr へ再表示できるよう記録する（下のクリーンアップで consumeLastRenderError() が読む）。
  const appTree = (
    <ErrorBoundary
      recordForExitEcho
      onError={(error, info) => {
        debugLogger.error(
          `[FATAL_RENDER_ERROR] ${error.message}\n${info.componentStack ?? ''}\n${error.stack ?? ''}`,
        );
        // The fallback replaces AppWrapper, unmounting KeypressProvider and
        // Ctrl+C handling. Schedule a graceful exit so the session does not
        // hang (e.g. under the Kitty keyboard protocol where Ctrl+C is a
        // keypress, not SIGINT).
        // フォールバック表示は AppWrapper を置き換えるため、KeypressProvider と Ctrl+C の処理が
        // アンマウントされる。セッションが固まらないよう、正常終了を予約する（たとえば Kitty キーボード
        // プロトコル下では Ctrl+C は SIGINT ではなくキー入力として届く）。
        // 【補足】5 秒待つのはエラー表示をユーザーが読めるようにするため【推測】。
        setTimeout(() => {
          void runExitCleanup().then(() => process.exit(1));
        }, 5000);
      }}
    >
      <AppWrapper />
    </ErrorBoundary>
  );
  // 【補足】Ink の render() で React ツリーを端末に描画する。DEBUG 環境変数があれば StrictMode
  // （開発時に副作用の問題を検出するため、マウント処理を 2 回実行するモード）で包む。
  // exitOnCtrlC: false で Ctrl+C の処理をアプリ側（KeypressProvider 等）に任せる。
  // `...(useVP ? { maxFps: 60 } : {})` は条件付きでプロパティを追加するスプレッド構文。
  const instance = render(
    process.env['DEBUG'] ? (
      <React.StrictMode>{appTree}</React.StrictMode>
    ) : (
      appTree
    ),
    {
      exitOnCtrlC: false,
      isScreenReaderEnabled: config.getScreenReader(),
      alternateScreen: useVP,
      ...(useVP ? { maxFps: 60 } : {}),
    },
  );
  if (useVP) {
    // Ink entered the alternate screen synchronously inside render() above.
    // The Kitty keyboard flags were pushed at startup on the main screen, and
    // the spec tracks them per screen, so re-push them onto the alternate
    // screen now — otherwise Shift+Enter (and other modified keys) arrive
    // without their modifier and degrade to a bare Enter or an orphaned Escape.
    // The push is ordered after Ink's enter-alternate-screen write, and Ink
    // discards the alternate screen (and its flag stack) on unmount, so the
    // startup main-screen push remains balanced by disableKittyProtocol() below.
    // Ink は上の render() の中で同期的に代替画面へ切り替え済み。Kitty キーボードのフラグは起動時に
    // メイン画面へ push されており、仕様上フラグは画面ごとに管理されるので、ここで代替画面にも push し直す。
    // そうしないと Shift+Enter（など修飾キー付きのキー）が修飾なしで届き、ただの Enter や孤立した Escape に劣化する。
    // この push は Ink の代替画面切り替えの書き込みより後に行われ、Ink はアンマウント時に代替画面（とその
    // フラグスタック）を破棄するので、起動時のメイン画面への push は下の disableKittyProtocol() で釣り合いが取れる。
    pushKittyProtocolFlags();
  }
  // Records the moment Ink's `render()` call has returned, which is
  // synchronous and happens before React reconciliation actually pushes
  // bytes to the terminal. We intentionally keep the legacy name
  // `first_paint` for backward compatibility with previously-collected
  // profile files; the value is best read as "render call returned"
  // rather than literal pixel paint. AppContainer's mount effect runs
  // after this — it carries the `config_initialize_*` and
  // `input_enabled` checkpoints that complete the first-screen picture.
  //
  // 日本語
  // Ink の `render()` 呼び出しが返った時点を記録する。これは同期的で、React の差分反映（reconciliation）が
  // 実際に端末へバイト列を送るより前に起こる。以前に収集したプロファイルファイルとの後方互換のため、
  // あえて旧名 `first_paint` を使い続けている。値は文字どおりの描画ではなく「render 呼び出しが返った」と
  // 読むのが適切。AppContainer のマウント effect はこの後に動き、初回画面の全体像を補う
  // `config_initialize_*` と `input_enabled` のチェックポイントを記録する。
  profileCheckpoint('first_paint');

  // 【補足】初回描画後に IDE 接続やテレメトリ初期化などの重い処理を開始する（startup/startup-prefetch.ts）。
  // 結果を await しないので、UI の操作開始を遅らせない。
  startPostRenderPrefetches(config, settings, {
    connectIde: options.postRenderConnectIde ?? false,
    initializeTelemetry:
      options.postRenderInitializeTelemetry ??
      config.isTelemetryInitializationDeferred(),
  });

  // Periodic memory-pressure check for the interactive session. The interval
  // is unref'd (can't keep the loop alive on its own) and cleared on cleanup.
  // 対話セッション向けの定期的なメモリ圧迫チェック。このインターバルは unref 済み（それ単体では
  // イベントループを生かし続けない）で、クリーンアップ時に解除される。
  // 【補足】unref() しないと、このタイマーだけが残っている場合に Node プロセスが終了できなくなる。
  const pressureMonitor = config.getMemoryPressureMonitor?.();
  let pressureCheckTimer: NodeJS.Timeout | undefined;
  if (pressureMonitor) {
    pressureCheckTimer = setInterval(() => {
      try {
        pressureMonitor.performCheck();
      } catch {
        // Best-effort: a failing pressure check must not break the UI loop.
        // ベストエフォート: 圧迫チェックの失敗で UI のループを壊してはならない。
      }
    }, PRESSURE_CHECK_INTERVAL_MS);
    pressureCheckTimer.unref?.();
  }

  // 【補足】終了時クリーンアップを登録する（utils/cleanup.ts の runExitCleanup() が原則登録順に実行。`{ first: true }` 指定のものだけ先頭に入る）。
  // 端末の状態（Kitty プロトコル、stdout ラッパー、代替画面）を正しい順序で元に戻すことが重要で、
  // 順序を誤るとユーザーのシェルに制御文字が漏れ続けるなどの不具合になる。
  registerCleanup(async () => {
    if (pressureCheckTimer) clearInterval(pressureCheckTimer);
    // Best-effort reclaim before unmounting the React tree. Runs the
    // synchronous cache-eviction step (and schedules compact_history) so a
    // near-limit heap is not pushed over the edge by React reconciliation
    // during unmount.
    // React ツリーをアンマウントする前に、ベストエフォートでメモリを回収する。同期的なキャッシュ破棄の
    // 処理を実行し（compact_history も予約する）、上限近くまで膨らんだヒープがアンマウント中の
    // React の差分反映で上限を超えてしまわないようにする。
    try {
      pressureMonitor?.performCheck();
    } catch {
      // Best-effort: ignore.
      // ベストエフォート: 無視する。
    }
    remoteInputWatcher?.shutdown();
    await dualOutputBridge?.shutdown();
    instance.unmount();
    // Pop the Kitty keyboard protocol only after Ink has unmounted. The
    // protocol was enabled on the main screen before render, and the kitty
    // spec tracks keyboard flags per screen: with alternateScreen enabled, a
    // pop written before unmount lands on the alternate screen's (empty)
    // stack, unmount then leaves the alternate screen, and the main screen's
    // flags stay set — the user's shell keeps receiving kitty escape codes
    // (e.g. "9;5u" on Ctrl-C) after exit.
    // Kitty キーボードプロトコルの pop は Ink のアンマウント後にだけ行う。このプロトコルは描画前に
    // メイン画面で有効化されており、kitty の仕様ではキーボードフラグは画面ごとに管理される。
    // alternateScreen 有効時にアンマウント前に pop を書くと、代替画面の（空の）スタックに対して行われ、
    // その後アンマウントで代替画面を抜けても、メイン画面のフラグは立ったまま残る。その結果、終了後も
    // ユーザーのシェルが kitty のエスケープコード（例: Ctrl-C で "9;5u"）を受け取り続けてしまう。
    disableKittyProtocol();
    if (useVP) {
      process.stdout.setMaxListeners(stdoutMaxListeners);
    }
    // Unwind the stdout.write wrapper stack in LIFO order (resizeReflow is
    // installed last / outermost); the identity-guarded restores silently
    // no-op and leak wrappers otherwise.
    // stdout.write のラッパーのスタックを LIFO（後入れ先出し）順に巻き戻す（resizeReflow が最後に
    // 導入された最も外側のラッパー）。順序が違うと、同一性をチェックする復元処理が黙って何もせず、
    // ラッパーが残り続けてしまう。
    resizeReflow.restore();
    restoreSynchronizedOutput();
    restoreTerminalRedrawOptimizer();
    // If the ErrorBoundary caught a rendering error, echo it to stderr
    // now that we are back on the main screen buffer. In VP mode the
    // fallback UI was drawn on the alternate screen and is gone.
    // ErrorBoundary が描画エラーを捕捉していた場合、メイン画面バッファに戻った今そのエラーを stderr に表示する。
    // VP モードではフォールバック UI は代替画面に描かれていたため、もう消えている。
    // 【補足】sanitizeTerminalText() でエラーメッセージ中の制御文字を無害化してから出力する。
    const renderError = consumeLastRenderError();
    if (renderError) {
      const loggedHint = isDebugLogFileEnabled()
        ? ' (logged to debug file)'
        : '';
      writeStderrLine(
        `\nRendering error${loggedHint}: ${sanitizeTerminalText(renderError.message)}`,
      );
    }
    // Same reasoning as the render-error echo above: the quit screen (with
    // its resume hint) is drawn on the alternate screen in VP mode and is
    // discarded on teardown, so echo the resume command here where it
    // survives exit and can be copied from the terminal scrollback.
    // --resume lookup is cwd-scoped, so the hint assumes it is pasted in
    // the session's working directory. Sessions keyed elsewhere share this
    // limitation with the in-TUI hint — notably --worktree startup, which
    // chdirs into the worktree while the user's shell stays at the launch
    // directory.
    //
    // 日本語
    // 上の描画エラー再表示と同じ理由: VP モードでは終了画面（再開方法のヒント付き）は代替画面に描かれ、
    // 終了処理で破棄される。そこで再開コマンドをここで出力し、終了後も残って端末のスクロールバックから
    // コピーできるようにする。--resume の検索はカレントディレクトリ単位なので、このヒントはセッションの
    // 作業ディレクトリで貼り付けられる前提である。別の場所をキーにしたセッションは TUI 内のヒントと同じ
    // 制約を持つ。特に --worktree 起動では、ユーザーのシェルは起動ディレクトリのままなのに、CLI は
    // worktree へ chdir している。
    try {
      if (process.stdout.isTTY && config.getChatRecordingService()) {
        const sessionId = config.getSessionId();
        const sessionFile = config.getTranscriptPath();
        // The echoed ID is paste-into-shell text, and resume reads session
        // IDs from transcript contents any user-level process can write.
        // Gate to the canonical shape `--resume` itself accepts
        // (isValidSessionId): a single token with no newlines, escapes, or
        // leading dash, which also keeps the echoed command from falling
        // through to title matching on paste. Require a non-empty
        // transcript too: the recorder creates the file before the first
        // record lands, and `--resume` refuses to load an empty one.
        // Non-emptiness here relies on config.shutdown() flushing the
        // recorder first — it is registered earlier in the cleanup chain
        // in llm.tsx; keep that registration order.
        //
        // 日本語
        // 表示する ID はシェルに貼り付けられるテキストであり、resume はユーザー権限の任意のプロセスが
        // 書き込める transcript の内容からセッション ID を読む。そこで `--resume` 自身が受け付ける
        // 正規の形（isValidSessionId）に限定する。改行・エスケープ・先頭のダッシュを含まない単一トークンであり、
        // 貼り付けたコマンドがタイトル一致検索へ流れてしまうことも防ぐ。transcript が空でないことも要求する。
        // 記録サービスは最初のレコードが書かれる前にファイルを作るが、`--resume` は空のファイルを読み込まない。
        // ここでの「空でない」判定は、config.shutdown() が先に記録サービスをフラッシュすることに依存している。
        // それは llm.tsx のクリーンアップチェーンでより先に登録されているので、その登録順を保つこと。
        // 【補足】端末へ出力する文字列に悪意ある値（エスケープシーケンスやオプション注入）が混ざらないための
        // セキュリティ上の検証でもある。
        if (isValidSessionId(sessionId) && (await stat(sessionFile)).size > 0) {
          writeStdoutLine(
            `\n${t('To continue this session, run')}\nqwen --resume ${sessionId}`,
          );
        }
      }
    } catch {
      // Best-effort: a hint must never block or break exit.
      // ベストエフォート: ヒント表示で終了処理を妨げたり壊したりしてはならない。
    }
  });

  // Announce this session only after the terminal teardown cleanup above is
  // armed. Registration writes HOME and can stall independently of the
  // project filesystem, so startup and terminal restoration must not await it.
  // Config owns the ordering with /clear, /cd, and exit: transitions queued
  // while registration is pending run after it, and unregister runs last.
  // このセッションの告知（登録）は、上の端末後始末クリーンアップの登録が済んでから行う。
  // 登録処理は HOME 配下に書き込み、プロジェクトのファイルシステムとは無関係に停止しうるので、
  // 起動処理や端末の復元がそれを待ってはならない。/clear、/cd、終了との順序は Config が管理する:
  // 登録待ちの間にキューに積まれた遷移は登録後に実行され、登録解除は最後に実行される。
  // 【補足】セッションレジストリ: 実行中の qwen セッションの一覧（/peers などで使う）。
  // registerSession() の Promise を trackSessionRegistration() に渡すだけで await しない。
  config.trackSessionRegistration(
    registerSession({
      sessionId: config.getSessionId(),
      cwd: config.getTargetDir(),
      qwenVersion: version,
      kind: 'tui',
    }),
  );

  // Bind the peer-messaging inbox, strictly after the registration above was
  // queued: the inbox advertises its address by patching this session's
  // registry record, and `patchSessionRecord` no-ops when there is no record
  // yet, so binding any earlier would publish the socket path into nothing.
  // Not awaited — startup must never block on binding a socket.
  // Off when the setting says so, or when the session was started with it
  // suppressed: `--bare` and `--safe-mode` turn messaging off whatever the
  // setting says, and the same predicate answers for `/peers` and for the
  // ACP agent's hosted sessions.
  //
  // 日本語
  // peer messaging の受信箱をバインドする。上の登録がキューに積まれた後でなければならない:
  // 受信箱はこのセッションのレジストリレコードを書き換えて自分のアドレスを公開するが、
  // `patchSessionRecord` はレコードがまだ無いと何もしないため、早くバインドするとソケットパスが
  // どこにも公開されない。await はしない — 起動処理をソケットのバインドで止めてはならない。
  // 設定がオフの場合、または機能を抑止してセッションを起動した場合はオフ: `--bare` と `--safe-mode` は
  // 設定に関わらずメッセージングをオフにし、同じ判定関数が `/peers` や ACP エージェントがホストする
  // セッションでも使われる。
  if (!isCrossSessionMessagingActive(settings.merged, config)) {
    publishPeerMessaging(null);
  } else {
    // 【補足】exiting は起動処理中に終了が始まったことを示すフラグ。起動が終わった時点で終了中なら、
    // 作った受信箱をすぐ閉じて null を返す（ソケットファイルを残さないため）。
    // `(async () => {...})()` は即時実行の非同期関数（IIFE）で、結果の Promise を peerMessagingStart に保持する。
    let exiting = false;
    const peerMessagingStart = (async (): Promise<PeerMessaging | null> => {
      try {
        const registered = await config.whenSessionRegistered();
        if (!registered || exiting) return null;
        const peerMessaging = await PeerMessaging.start({
          getApprovalMode: () => {
            try {
              return config.getApprovalMode();
            } catch {
              // An unreadable mode must read as unknown, which the gate
              // treats as "hold", not as "accept".
              // 読めない承認モードは「不明」として扱わねばならず、ゲートはそれを「受理」ではなく
              // 「保留」として扱う。
              // 【補足】他セッションからのメッセージを自動受理するか保留するかの判断に承認モードを使うため、
              // 安全側（保留）に倒している。
              return null;
            }
          },
          getPolicySetting: () =>
            settings.merged.agents?.crossSessionInbound as
              | InboundPolicy
              | undefined,
          getHeldExpiryMs: () =>
            parseHeldExpiry(settings.merged.agents?.crossSessionHeldExpiry),
          getPolicyScope: () => inboundPolicyScope(settings),
          updateSessionRegistryIpcPath: (ipcPath, ipcToken) =>
            config.updateSessionRegistryIpcPath(ipcPath, ipcToken),
          getSessionId: () => config.getSessionId(),
          reassertSessionRecord: () => config.reassertSessionRegistryRecord(),
        });
        if (exiting) {
          await peerMessaging?.close();
          return null;
        }
        return peerMessaging;
      } catch (error) {
        debugLogger.error('Failed to start cross-session messaging:', error);
        return null;
      }
    })();
    registerCleanup(async () => {
      exiting = true;
      // Awaited, unlike a fire-and-forget close on unmount: the socket file
      // and the record's ipcPath have to be gone before the process exits.
      // runExitCleanup caps every entry, so a stuck close cannot hang exit.
      // アンマウント時の投げっぱなしの close とは違い、ここでは await する。ソケットファイルと
      // レコードの ipcPath はプロセス終了前に消えていなければならない。runExitCleanup は各エントリに
      // 時間制限をかけるので、close が詰まっても終了がハングすることはない。
      await (await peerMessagingStart)?.close();
    });
    void (async () => {
      publishPeerMessaging(await peerMessagingStart);
    })();
  }
  // The peer cleanup is registered first so its final ipcPath clear stays
  // inside Config's serial registry queue before unregister removes the
  // record. With messaging disabled this remains the next cleanup entry.
  // peer のクリーンアップを先に登録しているので、最後の ipcPath クリアは、登録解除がレコードを消す前に
  // Config の直列なレジストリキューの中で実行される。メッセージングが無効なら、これが次のクリーンアップになる。
  registerCleanup(() => config.unregisterSessionRegistry());
}

// 【補足】端末のウィンドウタイトルをフォルダ名入りのものに設定し、プロセス終了時に空へ戻す。
// 設定 ui.hideWindowTitle が true、または ui.showStatusInTitle が false なら何もしない。
function setWindowTitle(settings: LoadedSettings, folderName?: string) {
  if (
    settings.merged.ui?.hideWindowTitle ||
    settings.merged.ui?.showStatusInTitle === false
  ) {
    return;
  }
  const windowTitle = computeWindowTitle(folderName);
  writeTerminalTitle((value) => process.stdout.write(value), windowTitle);

  process.on('exit', () => {
    try {
      writeTerminalTitle((value) => process.stdout.write(value), '');
    } catch {
      // Best-effort: clearing the title during exit must not produce
      // a visible error (e.g. EPIPE if stdout is already closed).
      // ベストエフォート: 終了時のタイトル消去で目に見えるエラー（例: stdout が既に閉じている場合の EPIPE）を
      // 出してはならない。
    }
  });
}
