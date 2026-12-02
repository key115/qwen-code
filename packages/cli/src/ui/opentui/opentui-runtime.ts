/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI runtime sidecar — the framework-neutral, out-of-React-tree
 * infrastructure that `startInteractiveUI.tsx` sets up before and after it
 * renders the ink tree. Batch 5 extracts ONLY the pieces the OpenTUI backend
 * reuses as-is (dual-output bridge, remote input watcher, runtime.json sidecar,
 * periodic memory-pressure monitor) so the composition root does not depend on
 * the ink entry point. Peer-messaging bootstrap, kitty negotiation, terminal
 * optimizer install/restore, session registration and the exit-echo teardown
 * stay with the Batch 6 entry wiring that owns the real terminal.
 *
 * 日本語
 * OpenTUI の実行時サイドカー。`startInteractiveUI.tsx` が ink ツリーの描画前後に用意する、
 * フレームワーク非依存で React ツリーの外にあるインフラ部分である。Batch 5 では
 * OpenTUI バックエンドがそのまま再利用する部品だけ（デュアル出力ブリッジ、リモート入力
 * ウォッチャー、runtime.json サイドカー、定期的なメモリ逼迫モニター）を切り出し、
 * 合成ルート（composition root）が ink のエントリーポイントに依存しないようにしている。
 * ピアメッセージングの初期化、kitty キーボードプロトコルのネゴシエーション、端末最適化の
 * 導入と復元、セッション登録、終了時のエラー再出力を伴う後始末は、実際の端末を所有する
 * Batch 6 のエントリー配線側に残している。
 *
 * 【補足】このファイルの役割: OpenTuiRuntime クラスを提供する。
 * packages/cli/src/ui/opentui/start-opentui-ui.tsx で `OpenTuiRuntime.create()` により
 * 1 回だけ生成され、opentui-app-shell.tsx の OpenTuiApp に props `runtime` として渡される。
 *   - DualOutputBridge: `--json-fd` / `--json-file` 指定時、UI と並行して JSON イベントを外部へ出力する
 *   - RemoteInputWatcher: `--input-file` 指定時、ファイル経由で外部から入力を受け取る
 */

import {
  createDebugLogger,
  writeRuntimeStatus,
  type Config,
} from '@qwen-code/qwen-code-core';
import { DualOutputBridge } from '../../dualOutput/DualOutputBridge.js';
import { RemoteInputWatcher } from '../../remoteInput/RemoteInputWatcher.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

const debugLogger = createDebugLogger('OPEN_TUI_RUNTIME');

// The tool scheduler only runs a pressure check after a tool call, so a long
// conversation with no tool calls could grow toward the V8 heap limit. This
// interval closes that gap. Mirrors startInteractiveUI.tsx.
// ツールスケジューラーはツール呼び出しの後にしかメモリ逼迫チェックを行わないため、
// ツール呼び出しの無い長い会話では V8 のヒープ上限に向かってメモリが増え続けうる。
// この一定間隔のチェックがその隙間を埋める。startInteractiveUI.tsx と同じ挙動。
const PRESSURE_CHECK_INTERVAL_MS = 30_000;

export interface OpenTuiRuntimeOptions {
  config: Config;
  version: string;
}

/**
 * Owns the non-React infrastructure shared by every OpenTUI screen. Created
 * once by the entry wiring (Batch 6), passed down through the app shell, and
 * torn down via {@link shutdown} on exit.
 *
 * 日本語
 * すべての OpenTUI 画面で共有される、React 外のインフラを所有する。エントリー配線（Batch 6）
 * が 1 回だけ生成し、アプリシェルを通じて下位へ渡され、終了時に {@link shutdown} で破棄される。
 *
 * 【補足】コンストラクタは private で、生成は静的ファクトリ create() 経由に限定している
 * （Java の static factory パターンと同じ）。コンストラクタ引数に `private readonly` を
 * 付けると、TypeScript ではそれだけで同名フィールドの宣言と代入が行われる（parameter property）。
 */
export class OpenTuiRuntime {
  readonly dualOutputBridge: DualOutputBridge | null;
  readonly remoteInputWatcher: RemoteInputWatcher | null;

  private pressureCheckTimer: NodeJS.Timeout | undefined;

  private constructor(
    private readonly config: Config,
    private readonly version: string,
    dualOutputBridge: DualOutputBridge | null,
    remoteInputWatcher: RemoteInputWatcher | null,
  ) {
    this.dualOutputBridge = dualOutputBridge;
    this.remoteInputWatcher = remoteInputWatcher;
  }

  /**
   * Builds the optional bridges, degrading gracefully: a bad `--json-fd` /
   * `--json-file` / `--input-file` must warn on stderr, not prevent startup.
   *
   * 日本語
   * 任意のブリッジ類を構築する。失敗しても穏当に機能を落とす（graceful degradation）。
   * 不正な `--json-fd` / `--json-file` / `--input-file` は stderr に警告を出すべきであり、
   * 起動を妨げてはならない。
   */
  static create(options: OpenTuiRuntimeOptions): OpenTuiRuntime {
    const { config, version } = options;

    // 【補足】`config.getJsonFd?.()` はオプショナルチェーン付きの呼び出しで、メソッドが
    // 存在しなければ undefined を返す（【推測】テスト用の部分的な Config モックでも落ちないようにするため）。
    // `!= null` は null と undefined の両方を除外する JS の慣用句。fd 指定がファイル指定より優先。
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

    return new OpenTuiRuntime(
      config,
      version,
      dualOutputBridge,
      remoteInputWatcher,
    );
  }

  /**
   * Writes the runtime.json sidecar next to the chat log so external tools can
   * map the PID back to its session id and working directory, then arms the
   * session-swap refresh in `Config.refreshSessionId()`. Best-effort: a
   * read-only filesystem must never block startup.
   *
   * 日本語
   * チャットログの隣に runtime.json サイドカーを書き出し、外部ツールが PID からセッション ID と
   * 作業ディレクトリを逆引きできるようにする。その後 `Config.refreshSessionId()` での
   * セッション切り替え時の更新を有効化する。ベストエフォート: 読み取り専用のファイルシステムで
   * あっても起動を妨げてはならない。
   */
  async writeRuntimeSidecar(): Promise<void> {
    try {
      const sessionId = this.config.getSessionId();
      const runtimeStatusPath =
        this.config.storage.getRuntimeStatusPath(sessionId);
      await writeRuntimeStatus(runtimeStatusPath, {
        sessionId,
        workDir: this.config.getTargetDir(),
        qwenVersion: this.version,
      });
      this.config.markRuntimeStatusEnabled();
    } catch {
      // ignored: best-effort, never block startup.
      // 無視する: ベストエフォートであり、起動を妨げない。
    }
  }

  /**
   * Arms the periodic memory-pressure check. Returns the interval handle (or
   * undefined when no monitor is configured) and is idempotent — a second call
   * returns the already-running timer rather than stacking intervals.
   *
   * 日本語
   * 定期的なメモリ逼迫チェックを開始する。インターバルのハンドルを返す（モニターが
   * 設定されていなければ undefined）。冪等（idempotent）であり、2 回目の呼び出しは
   * インターバルを重ねて登録せず、既に動いているタイマーを返す。
   *
   * 【補足】`timer.unref()` により、このタイマーだけが残っている状態では Node.js の
   * イベントループがプロセスを生かし続けない（終了をブロックしない）。
   */
  startPressureMonitor(): NodeJS.Timeout | undefined {
    if (this.pressureCheckTimer) {
      return this.pressureCheckTimer;
    }
    const monitor = this.config.getMemoryPressureMonitor?.();
    if (!monitor) {
      return undefined;
    }
    const timer = setInterval(() => {
      try {
        monitor.performCheck();
      } catch {
        // Best-effort: a failing pressure check must not break the UI loop.
        // ベストエフォート: 逼迫チェックが失敗しても UI のループを壊してはならない。
      }
    }, PRESSURE_CHECK_INTERVAL_MS);
    timer.unref?.();
    this.pressureCheckTimer = timer;
    return timer;
  }

  /**
   * Aggregate teardown, ordered to mirror the ink cleanup chain: stop the
   * timer, do a final best-effort reclaim, then shut the watchers down (the
   * dual-output bridge is awaited; the remote input watcher is not).
   *
   * 日本語
   * まとめて行う後始末。ink のクリーンアップ連鎖と同じ順序にしている。タイマーを止め、
   * 最後にベストエフォートでメモリ回収を行い、その後ウォッチャー類を停止する
   * （デュアル出力ブリッジは完了を await するが、リモート入力ウォッチャーは待たない）。
   */
  async shutdown(): Promise<void> {
    if (this.pressureCheckTimer) {
      clearInterval(this.pressureCheckTimer);
      this.pressureCheckTimer = undefined;
    }
    try {
      this.config.getMemoryPressureMonitor?.()?.performCheck();
    } catch {
      // Best-effort: ignore.
      // ベストエフォート: 無視する。
    }
    this.remoteInputWatcher?.shutdown();
    await this.dualOutputBridge?.shutdown();
  }
}
