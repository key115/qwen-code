/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ブラウザ上の端末（Web Shell のターミナル画面）用に、
// 長時間生きる対話型 PTY（擬似端末、pseudo-terminal）セッションを terminalId ごとに管理する
// レジストリ。生成（シェル起動）、出力のバッファリングと再接続時のリプレイ、入力の書き込みと
// バックプレッシャー（背圧）制御、リサイズ、終了・失敗の通知、解放（プロセスツリーの kill と
// Windows ConPTY 資源の後始末）、無接続状態が続いたセッションの自動回収を担う。
// 主な利用元: packages/cli/src/serve/routes/terminal.ts（WebSocket ルート）、
// packages/cli/src/serve/server.ts、packages/cli/src/serve/run-qwen-serve.ts、
// packages/cli/src/serve/managed-runtime-terminal.ts。
// PTY 実装は utils/getPty.js の loadPty() で node-pty／@lydell/node-pty／qwen-bun-pty から選ばれる。
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import type { Terminal } from '@xterm/headless';
import { loadPty, type PtyLoadResult } from '../utils/getPty.js';
import { collectPtyProcessTree } from '../utils/pty-process-tree.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  DEFAULT_WRITE_QUEUE_BYTES,
  getPtyBudgetStats,
  processPtyBudget,
} from '../utils/bun-pty.js';
import {
  createDebugLogger,
  isDebugLogFileEnabled,
} from '../utils/debugLogger.js';
import { loadXtermHeadless } from '../utils/load-xterm-headless.js';
import {
  getPtyInputQueueBytes,
  PTY_INPUT_QUEUE_FIELDS,
  type PtyInputQueueBytes,
  type PtyInputQueueInternals,
} from './pty-input-queue.js';
import {
  disposeConoutWorker,
  noteConPtyHostReleased,
  releaseConPtyHost,
} from './conpty-host.js';

/**
 * Minimal PTY surface used by the web terminal registry. Backed by node-pty.
 *
 * 日本語
 * Web ターミナルレジストリが使う最小限の PTY インターフェース。実体は node-pty。
 */
export interface WebTerminalPty {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  /**
   * Release node-pty's Windows conout worker without signalling the shell pid.
   * Used after the shell has exited, where `kill()` would reach a possibly
   * recycled pid, and on the live-release path where a deferred `kill()` would
   * otherwise strand the worker. When the kill is still deferred (the shell
   * has not emitted its first output byte) it disposes only the worker, leaving
   * the native ConPTY close to the queued `kill()` — see `disposeConoutWorker`
   * and `releaseConPtyHost`. No-op off Windows. See #11303.
   *
   * 日本語
   * シェルの pid にシグナルを送らずに、node-pty の Windows 用 conout ワーカーを解放する。
   * シェル終了後（`kill()` だと再利用された別プロセスの pid に届きうる）と、
   * 生存中の解放経路（遅延された `kill()` のままだとワーカーが取り残される）で使う。
   * kill がまだ遅延中（シェルが最初の出力バイトをまだ出していない）なら、ワーカーだけを
   * 破棄し、ネイティブの ConPTY クローズはキュー済みの `kill()` に任せる ──
   * `disposeConoutWorker` と `releaseConPtyHost` を参照。Windows 以外では何もしない。#11303 参照。
   * 【補足】メソッド名の後の `?` は「省略可能なメソッド」。呼び出し側は `releaseHost?.()` で呼ぶ。
   */
  releaseHost?(): void;
}

// 【補足】ブラウザのタブが再接続したときに返す端末の状態スナップショット。
// output はリプレイ用のスクロールバック、handlesPrimaryDa はサーバー側（ヘッドレス xterm）が
// Primary DA（端末識別問い合わせ）への応答を受け持っているかどうか（Windows のみ true になりうる）。
export interface WebTerminalSnapshot {
  output: string;
  exited: boolean;
  exitCode?: number;
  workspaceCwd: string;
  handlesPrimaryDa?: boolean;
  /**
   * Set when the PTY backend terminated the session itself — a resource
   * budget was exhausted (bounded write queue). The failure is
   * the terminal state; `exitCode` is deliberately absent because no native
   * exit status belongs to it.
   *
   * 日本語
   * PTY バックエンド自身がセッションを終了させたとき ── リソース予算（上限付きの書き込み
   * キュー）を使い切ったとき ── に設定される。この失敗が端末の最終状態であり、
   * 対応するネイティブの終了ステータスが無いので `exitCode` は意図的に付けない。
   */
  failed?: boolean;
  failureMessage?: string;
}

// 【補足】create() の引数。terminalId 省略時は自動採番。command 省略時は既定のシェル
// （resolveWebTerminalShell）を起動する。env 省略時は process.env を使う。
export interface CreateWebTerminalOptions {
  terminalId?: string;
  workspaceCwd: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  command?: { file: string; args: string[] };
}

export interface CreateWebTerminalResult {
  terminalId: string;
}

// 【補足】write() の結果。'written'=書き込み成功、'backpressure'=キューが詰まっているので
// 呼び出し側は送信を控えて再試行すべき、'unavailable'=端末が無い／終了済み／書き込み不能。
export type WebTerminalWriteResult = 'written' | 'backpressure' | 'unavailable';

/** Upper bound on replayed scrollback per PTY session (roughly 4 MB). （PTY セッションごとにリプレイするスクロールバックの上限（約 4MB）。） */
// 【補足】チャンク数 4000 とバイト数 4MB の両方で上限をかける。MAX_BUFFERED_INPUT_BYTES は
// PTY 側にまだ書き込まれず溜まっている入力の許容量、MAX_INPUT_FRAME_BYTES は 1 回の入力の上限、
// MAX_CONCURRENT_WEB_TERMINALS は同時に生存できる端末数の上限。
const MAX_BUFFER_CHUNKS = 4000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_BUFFERED_INPUT_BYTES = 256 * 1024;
const MAX_INPUT_FRAME_BYTES = 1024 * 1024;
export const MAX_CONCURRENT_WEB_TERMINALS = 8;
/**
 * The end evidence for a terminal the PTY backend ended by failure. The
 * backend has already torn the process tree down, so the terminal is
 * definitively gone; this registry-defined code lets the hold settle instead
 * of wedging on an unprovable end. It is not a claimed process exit status.
 *
 * 日本語
 * PTY バックエンドが失敗で終わらせた端末の「終了の証拠」。バックエンドは既に
 * プロセスツリーを片付けているので、端末は確実に消えている。このレジストリ独自の
 * コードにより、証明できない終了を待ち続けて固まる代わりに、保留（hold）を確定させられる。
 * 実際のプロセス終了ステータスを主張するものではない。
 */
export const WEB_TERMINAL_FAILURE_EXIT_CODE = 1;
/** Reclaim a PTY session after this long with no connected listener. （接続中のリスナーが無い状態がこの時間続いたら PTY セッションを回収する（15 分）。） */
const IDLE_RECLAIM_MS = 15 * 60 * 1000;

// 【補足】レジストリ内部で保持する 1 端末分の状態。buffer/bufferBytes はリプレイ用の出力履歴、
// *Listeners は WebSocket 接続ごとに登録されるコールバック、*Disposable はイベント購読の解除ハンドル、
// queryTerminal は Windows でサーバー側から端末問い合わせに応答するためのヘッドレス xterm。
interface PtySession {
  pty: WebTerminalPty;
  workspaceCwd: string;
  buffer: string[];
  bufferBytes: number;
  measureBufferedInputBytes(): PtyInputQueueBytes;
  maxInputQueueBytes?: number;
  exited: boolean;
  exitCode?: number;
  /** Set once the PTY backend terminated this session on a resource limit. （PTY バックエンドがリソース上限でこのセッションを終了させた時点で設定される。） */
  failure?: { message: string };
  outputListeners: Set<(data: string) => void>;
  exitListeners: Set<(e: { exitCode: number; signal?: number }) => void>;
  failureListeners: Set<(message: string) => void>;
  reclaimTimer?: ReturnType<typeof setTimeout>;
  dataDisposable?: { dispose(): void };
  exitDisposable?: { dispose(): void };
  errorDisposable?: { dispose(): void };
  queryTerminal?: Terminal;
  queryReplyDisposable?: { dispose(): void };
  /**
   * Set once the PTY-side resources above have been freed. The exit-time
   * release frees them while the session stays in the map for scrollback
   * replay, so a later `release()` — tab close, workspace drain, `dispose()`,
   * idle reclaim — must not free them a second time. See #11353.
   *
   * 日本語
   * 上記の PTY 側リソースを解放済みになった時点で設定される。終了時の解放はリソースを
   * 解放するが、スクロールバックのリプレイのためにセッションはマップに残る。そのため後の
   * `release()` ── タブを閉じる、ワークスペースのドレイン、`dispose()`、アイドル回収 ──
   * がそれらを二重に解放してはならない。#11353 参照。
   */
  ptyResourcesReleased: boolean;
}

// 【補足】spawn 直後の実体（node-pty 等）の型。公開インターフェース WebTerminalPty に加え、
// onData/onExit のイベント購読や `_isReady`（Windows で最初の出力が来るまで false の内部フラグ）
// など、バックエンド固有の機能を含む。
interface SpawnedWebTerminalPty extends WebTerminalPty, PtyInputQueueInternals {
  write(data: string | Buffer): void;
  _isReady?: boolean;
  onData(callback: (data: string) => void): { dispose(): void } | undefined;
  onExit(
    callback: (e: { exitCode: number; signal?: number }) => void,
  ): { dispose(): void } | undefined;
  /**
   * EventEmitter surface; used for structured PTY resource failures. The
   * return value is backend-specific — node-pty's Terminal proxies the
   * listener to its master socket and returns undefined, an EventEmitter
   * returns the emitter itself — so it is NOT a Disposable contract; see
   * subscribeToPtyError.
   *
   * 日本語
   * EventEmitter の API。構造化された PTY リソース失敗の受信に使う。戻り値は
   * バックエンド依存 ── node-pty の Terminal はリスナーをマスターソケットへ中継して
   * undefined を返し、EventEmitter は自分自身を返す ── なので、Disposable としての
   * 契約ではない。subscribeToPtyError を参照。
   */
  on?(event: 'error', listener: (err: Error) => void): unknown;
  off?(event: 'error', listener: (err: Error) => void): unknown;
  removeListener?(event: 'error', listener: (err: Error) => void): unknown;
}

const debugLogger = createDebugLogger('WEB_TERMINAL_REGISTRY');

// 【補足】エラーが「書き込みキュー上限超過（QWEN_PTY_WRITE_LIMIT）」ならそのメッセージを、
// 違えば undefined を返す。qwen-bun-pty バックエンドが出す構造化エラーの判別に使う。
const getPtyLimitMessage = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown }).code;
  if (code !== 'QWEN_PTY_WRITE_LIMIT') return undefined;
  return err instanceof Error ? err.message : String(err);
};

// 【補足】エラーが「同時稼働 PTY 数の上限（QWEN_PTY_ACTIVE_LIMIT）」によるものなら、
// 上限の種類と値を含む説明文を返す。spawn 失敗時にユーザーへ理由を伝えるために使う。
const getPtyAdmissionMessage = (err: unknown): string | undefined => {
  const failure = err as {
    code?: unknown;
    limitKind?: unknown;
    limit?: unknown;
  } | null;
  if (failure?.code !== 'QWEN_PTY_ACTIVE_LIMIT') return undefined;
  const details = [
    failure.code,
    typeof failure.limitKind === 'string' ? failure.limitKind : undefined,
    typeof failure.limit === 'number' ? `limit ${failure.limit}` : undefined,
  ]
    .filter((detail) => detail !== undefined)
    .join(', ');
  return `PTY capacity limit reached (${details}): ${getErrorMessage(err)}`;
};

/**
 * Subscribe to a PTY's `error` event and return a real Disposable. The two
 * backends disagree on what `on` hands back (see SpawnedWebTerminalPty.on), so
 * the return value must never be stored as the Disposable — an EventEmitter
 * returns the emitter itself, and calling `.dispose()` on it during release
 * crashes the host with a TypeError. A backend that does return a Disposable
 * is honored as-is; otherwise detachment goes through `off`/`removeListener`,
 * and a backend with neither leaves the subscription undisposed (the
 * pre-existing Node behavior).
 *
 * 日本語
 * PTY の `error` イベントを購読し、本物の Disposable（解除ハンドル）を返す。2 つの
 * バックエンドは `on` の戻り値について意見が分かれる（SpawnedWebTerminalPty.on 参照）ので、
 * 戻り値を Disposable として保存してはならない ── EventEmitter は自分自身を返し、解放時に
 * それに `.dispose()` を呼ぶとホストが TypeError でクラッシュする。Disposable を返す
 * バックエンドはそのまま尊重し、そうでなければ `off`/`removeListener` で購読解除する。
 * どちらも無いバックエンドでは購読は解除されないまま残る（従来の Node の挙動）。
 */
function subscribeToPtyError(
  pty: SpawnedWebTerminalPty,
  listener: (err: Error) => void,
): { dispose(): void } | undefined {
  if (typeof pty.on !== 'function') return undefined;
  const returned: unknown = pty.on('error', listener);
  if (
    returned !== null &&
    typeof returned === 'object' &&
    typeof (returned as { dispose?: unknown }).dispose === 'function'
  ) {
    return returned as { dispose(): void };
  }
  if (typeof pty.off === 'function') {
    const off = pty.off.bind(pty);
    return { dispose: () => off('error', listener) };
  }
  if (typeof pty.removeListener === 'function') {
    const removeListener = pty.removeListener.bind(pty);
    return { dispose: () => removeListener('error', listener) };
  }
  return undefined;
}

// 【補足】PTY 上のシェルとその子孫プロセスをすべて強制終了する。
// - Windows: taskkill /f /t でプロセスツリーごと終了。
// - POSIX: 子孫 pid を収集して末端（reverse 順）から SIGKILL し、さらにプロセスグループ
//   （負の pid）にも SIGKILL を送る。pid <= 1 は誤って init 等を殺さないよう除外。
// 最後に node-pty 自身の kill() でホスト側を片付ける。各段の例外は「既に終了済み」として無視。
function killPtyTree(pty: WebTerminalPty): void {
  if (process.platform === 'win32') {
    const taskkill = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;
    try {
      spawnSync(taskkill, ['/f', '/t', '/pid', String(pty.pid)], {
        windowsHide: true,
      });
    } catch {
      // Fall through to the node-pty host cleanup.
      // （下の node-pty ホスト側の後始末へ進む。）
    }
  } else {
    if (pty.pid > 1) {
      for (const pid of collectPtyProcessTree(pty.pid).pids.reverse()) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Process already exited.
          // （プロセスは既に終了している。）
        }
      }
      try {
        process.kill(-pty.pid, 'SIGKILL');
      } catch {
        // Fall through when the process group has already exited.
        // （プロセスグループが既に終了していればそのまま進む。）
      }
    }
  }
  try {
    pty.kill();
  } catch {
    // Already gone.
    // （既に消えている。）
  }
}

// 【補足】既定で起動するシェルを決める。Windows は COMSPEC（通常 cmd.exe）、それ以外は
// SHELL 環境変数（無ければ /bin/sh）。`??` は左辺が null/undefined のときだけ右辺を使う演算子。
export function resolveWebTerminalShell(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): { file: string; args: string[] } {
  return platform === 'win32'
    ? { file: env['COMSPEC'] ?? 'cmd.exe', args: [] }
    : { file: env['SHELL'] ?? '/bin/sh', args: [] };
}

/**
 * Long-lived interactive PTY sessions keyed by `terminalId` for the browser
 * terminal WebSocket route.
 *
 * 日本語
 * ブラウザ端末の WebSocket ルート用に、`terminalId` をキーとして長時間生存する
 * 対話型 PTY セッションを保持する。
 * 【補足】状態を表す主なコレクション:
 *   - sessions: 生成済みセッション（終了後もリプレイ用に回収まで残る）
 *   - creating: 生成中（loadPty 等の await 中）の terminalId → ワークスペース cwd
 *   - cancelledCreations: 生成中に release() されたもの（生成完了時に破棄する）
 *   - released / failedCreations: セッションが無い id について「正常に解放された」のか
 *     「生成に失敗した」のかを区別する受領記録（呼び出し側の状態問い合わせ用）
 */
export class WebTerminalRegistry {
  private readonly sessions = new Map<string, PtySession>();
  private readonly creating = new Map<string, string>();
  private readonly cancelledCreations = new Set<string>();
  // Terminals this registry released while live. A released terminal and a
  // failed spawn both leave no session, but only the former has a proven
  // release receipt; the distinction keeps a failed spawn from being reported
  // as a clean exit.
  //
  // 日本語
  // このレジストリが生存中に解放した端末。解放された端末も spawn に失敗した端末も
  // セッションは残らないが、証明された解放の受領記録を持つのは前者だけ。この区別に
  // より、spawn 失敗が正常終了として報告されるのを防ぐ。
  private readonly released = new Set<string>();
  // Creations that ended without a session and were not released (a failed
  // load/spawn). They carry a failure end receipt so the hold settles instead
  // of answering unknown forever — but never the clean release code.
  //
  // 日本語
  // セッションを作らずに終わり、かつ解放されたわけでもない生成（load/spawn の失敗）。
  // 失敗による終了の受領記録を持たせることで、保留がいつまでも「不明」と答え続けずに
  // 確定する ── ただし正常解放のコードは決して付けない。
  private readonly failedCreations = new Set<string>();
  private disposed = false;

  // 【補足】即時実行関数（IIFE）でクロージャ内にカウンタを閉じ込めた ID 生成器。
  // "web-term-<時刻>-<連番>" 形式の一意な ID を返す（Java の AtomicInteger 付きファクトリに相当）。
  private readonly nextId = (() => {
    let counter = 0;
    return () => `web-term-${Date.now()}-${++counter}`;
  })();

  // 【補足】新しい PTY 端末を生成する。成功時は { terminalId }、失敗時は { error, retryable? } を返す
  // （例外ではなく戻り値でエラーを表す設計）。処理の流れ:
  //   1. 破棄済み・ID 重複・生成中・同時数上限をチェック（上限は retryable）。
  //   2. creating に登録し、古い受領記録を消す。
  //   3. await loadPty() で PTY 実装を読み込む。await の後は release()/dispose() が割り込んで
  //      いる可能性があるので、cancelledCreations と disposed を再確認する。
  //   4. Windows ではヘッドレス xterm を用意（同様に await 後に再確認）。
  //   5. PTY を spawn（Windows 同梱 ConPTY で失敗したら標準 ConPTY で 1 回だけ再試行）し、
  //      data/exit/error を購読する。
  //   6. セッションを登録し、セッション登録前に届いた出力・終了・失敗を再生してから回収タイマーを開始。
  async create(
    options: CreateWebTerminalOptions,
  ): Promise<CreateWebTerminalResult | { error: string; retryable?: boolean }> {
    if (this.disposed) return { error: 'Web terminal registry disposed' };
    const terminalId = options.terminalId ?? this.nextId();
    if (this.sessions.has(terminalId)) {
      return { error: `Web terminal ${terminalId} already exists` };
    }
    if (this.creating.has(terminalId)) {
      return {
        error: `Web terminal ${terminalId} is being created`,
        retryable: true,
      };
    }
    const liveSessions = [...this.sessions.values()].filter(
      (session) => !session.exited && !session.failure,
    ).length;
    if (liveSessions + this.creating.size >= MAX_CONCURRENT_WEB_TERMINALS) {
      return { error: 'Web terminal limit reached', retryable: true };
    }
    this.creating.set(terminalId, options.workspaceCwd);
    // A new lifecycle revokes any stale release receipt for this id: the Web
    // Shell reuses one terminal id across panel reopenings, so an id released
    // once must not keep certifying a later failed re-spawn as a proven exit.
    // Clear only at creation admission — control() still needs the receipt of
    // an already-released terminal until it consumes it.
    //
    // 日本語
    // 新しいライフサイクルが始まると、この id の古い解放受領記録は無効にする: Web Shell は
    // パネルを開き直しても同じ terminal id を再利用するので、一度解放された id が後の
    // 再 spawn 失敗を「証明された終了」と認定し続けてはならない。消すのは生成の受け付け時
    // だけ ── control() は既に解放済みの端末の受領記録を、消費するまで必要とする。
    this.released.delete(terminalId);
    this.failedCreations.delete(terminalId);
    let ptyLoad: PtyLoadResult;
    try {
      ptyLoad = await loadPty();
    } catch (error) {
      this.finishCreating(terminalId);
      return {
        error: `PTY not available: PTY support failed to load on ${os.platform()}/${os.arch()}: ${getErrorMessage(error)}`,
      };
    }
    if (this.cancelledCreations.has(terminalId)) {
      this.finishCreating(terminalId);
      return { error: 'Web terminal creation cancelled' };
    }
    if (this.disposed) {
      this.finishCreating(terminalId);
      return { error: 'Web terminal registry disposed' };
    }
    if (!ptyLoad.impl) {
      this.finishCreating(terminalId);
      // loadPty() reports an absent backend and an unloadable one (a prebuild
      // that fails to dlopen) the same way, so name the cause that same call
      // recorded instead of claiming no module was found.
      // （loadPty() はバックエンドが存在しない場合と読み込めない場合（dlopen に失敗する
      //   プリビルド）を同じように報告するので、「モジュールが見つからない」と決めつけず、
      //   同じ呼び出しが記録した原因を示す。）
      const loadError = ptyLoad.loadError;
      return {
        error: `PTY not available: no loadable PTY backend (@lydell/node-pty or node-pty) for ${os.platform()}/${os.arch()}${loadError ? `: ${loadError}` : ''}`,
      };
    }
    const ptyImpl = ptyLoad.impl;

    // 【補足】環境変数をコピーし、色出力の挙動を上書きする NO_COLOR/FORCE_COLOR と、npm 実行時に
    // 混入しうる npm_config_prefix を取り除く（serve プロセス側の設定をユーザーのシェルに
    // 持ち込まないため【推測】）。
    const env = { ...(options.env ?? process.env) };
    const { file, args } =
      options.command ?? resolveWebTerminalShell(process.platform, env);
    delete env['NO_COLOR'];
    delete env['FORCE_COLOR'];
    delete env['npm_config_prefix'];
    const useBundledConpty = os.platform() === 'win32';
    // PowerShell can probe primary DA before a browser attaches. The bundled
    // backend needs a server answer; renderer-dependent queries stay client-owned.
    // （PowerShell はブラウザが接続する前に Primary DA（Device Attributes、端末識別の問い合わせ）を
    //   送ることがある。同梱バックエンドではサーバー側の応答が必要。描画に依存する問い合わせは
    //   引き続きクライアント側が受け持つ。）
    let queryTerminal: Terminal | undefined;
    if (useBundledConpty) {
      // `loadXtermHeadless` is a suspension point AFTER the getPty() re-checks
      // above: a release()/releaseWorkspace()/dispose() landing during it must
      // cancel the spawn here, or create() would leak a PTY the caller already
      // gave up on. The rejection arm is folded into the same re-check — no
      // responder is still a valid terminal, but a cancelled one is not.
      //
      // 日本語
      // `loadXtermHeadless` は上の getPty() 再確認の「後」にある中断点（await）である:
      // その最中に release()/releaseWorkspace()/dispose() が来たら、ここで spawn を取り消さねば
      // ならない。さもないと create() は呼び出し側が既に諦めた PTY を漏らしてしまう。
      // 読み込み失敗（reject）側も同じ再確認にまとめている ── 応答役が無くても端末としては
      // 有効だが、キャンセルされた端末は有効でない。
      const headlessModule = await loadXtermHeadless().catch(() => undefined);
      if (this.cancelledCreations.has(terminalId)) {
        this.finishCreating(terminalId);
        return { error: 'Web terminal creation cancelled' };
      }
      if (this.disposed) {
        this.finishCreating(terminalId);
        return { error: 'Web terminal registry disposed' };
      }
      if (headlessModule) {
        queryTerminal = new headlessModule.Terminal({
          allowProposedApi: true,
          cols: 80,
          rows: 24,
          scrollback: 0,
          logLevel: 'off',
        });
      }
      // Without headless, the browser answers live DA; startup may time out.
      // （ヘッドレス端末が無い場合はブラウザが DA に応答する。起動がタイムアウトする可能性がある。）
    }
    let spawned: SpawnedWebTerminalPty;
    let proc: WebTerminalPty;
    let queryReplyDisposable: { dispose(): void } | undefined;
    // 【補足】spawn 直後からイベントが届きうるが、セッションオブジェクトはまだ作られていない。
    // そのため sessionRef を後から埋める参照箱とし、それまでに届いた出力・終了・失敗は
    // earlyOutput/earlyExit/earlyFailure に退避して、セッション登録後に再生する。
    const sessionRef: { current?: PtySession } = {};
    const earlyOutput: string[] = [];
    let earlyExit: { exitCode: number; signal?: number } | undefined;
    let earlyFailure: string | undefined;
    const handleFailure = (message: string) => {
      const session = sessionRef.current;
      if (!session) {
        earlyFailure = message;
        return;
      }
      if (session.failure) return;
      session.failure = { message };
      // Failure remains exclusive even if a real exit was observed first.
      // （先に本当の終了を観測していても、失敗状態が排他的に優先される。）
      session.exited = false;
      delete session.exitCode;
      // Logical failure stops further I/O. Release the session's resources
      // without signalling a pid whose native exit may already be recorded.
      // （論理的な失敗で以後の入出力は止まる。ネイティブの終了が既に記録されているかも
      //   しれない pid にシグナルを送らずに、セッションのリソースを解放する。）
      setImmediate(() => this.releasePtyResources(session));
      for (const listener of [...session.failureListeners]) {
        try {
          listener(message);
        } catch {
          // One disconnected client must not suppress other clients' failure
          // notifications or the already scheduled resource release.
          // （切断済みのクライアント 1 つが、他のクライアントへの失敗通知や、既に予定済みの
          //   リソース解放を妨げてはならない。）
        }
      }
    };
    // 【補足】PTY 出力の受信処理: ヘッドレス端末へ流して DA 応答を生成させ、リプレイ用バッファに
    // 追加し（1 チャンクが 4MB を超えたら末尾 4MB だけ残してバッファを作り直す。UTF-8 の
    // 文字境界で壊れた場合に備えて先頭を 1 文字ずつ削る）、上限を超えた古いチャンクを捨ててから、
    // 接続中の全リスナー（WebSocket）へ配信する。
    const handleData = (data: string) => {
      const session = sessionRef.current;
      if (!session) {
        earlyOutput.push(data);
        return;
      }
      if (queryTerminal) {
        try {
          queryTerminal.write(data);
        } catch {
          // Terminal disposed mid-stream (release raced a trailing chunk).
          // （ストリーム途中で端末が破棄された（release が末尾チャンクと競合した）。）
        }
      }
      let buffered = data;
      if (Buffer.byteLength(buffered) > MAX_BUFFER_BYTES) {
        buffered = Buffer.from(buffered)
          .subarray(-MAX_BUFFER_BYTES)
          .toString('utf8');
        while (Buffer.byteLength(buffered) > MAX_BUFFER_BYTES)
          buffered = buffered.slice(1);
        session.buffer = [];
        session.bufferBytes = 0;
      }
      session.buffer.push(buffered);
      session.bufferBytes += Buffer.byteLength(buffered);
      while (
        session.buffer.length > MAX_BUFFER_CHUNKS ||
        session.bufferBytes > MAX_BUFFER_BYTES
      ) {
        const dropped = session.buffer.shift();
        if (dropped !== undefined) {
          session.bufferBytes -= Buffer.byteLength(dropped);
        }
      }
      for (const listener of session.outputListeners) listener(buffered);
    };
    const handleExit = (e: { exitCode: number; signal?: number }) => {
      const session = sessionRef.current;
      if (!session) {
        earlyExit = e;
        return;
      }
      // `failed` is the exclusive terminal state: a native exit that races
      // a resource failure (the backend's parked-exit path) must not also
      // latch `exited`, or a snapshot would report both.
      // （`failed` は排他的な最終状態: リソース失敗と競合したネイティブ終了（バックエンドの
      //   保留された終了経路）で `exited` まで立ててはならない。さもないとスナップショットが両方を報告する。）
      if (session.failure) return;
      session.exited = true;
      session.exitCode = e.exitCode;
      for (const listener of [...session.exitListeners]) listener(e);
      // Nothing needs the PTY once the shell is gone: write() and resize()
      // already short-circuit on `exited`, and readSnapshot() replays the
      // JS-side `buffer`, not the console. Waiting for release() instead left
      // every exited web terminal holding node-pty's conout worker — and, on
      // the inbox ConPTY backend, its conhost.exe (microsoft/node-pty#965);
      // the bundled backend this registry now spawns with releases its host
      // reference at spawn, so the conhost half survives only on the inbox
      // retry fallback — for up to IDLE_RECLAIM_MS, because the
      // route keeps the session alive for scrollback and the client treats the
      // 4000 close as non-retryable, so only a tab close releases it. Exited
      // sessions also do not count against the admission cap, so accumulation
      // inside that window was unbounded. See #11303 / #11353.
      //
      // Deferred one turn rather than run inline: onExit can arrive slightly
      // before late PTY data is processed, the same race shellExecutionService
      // drains before finalizing. setImmediate runs after the poll-phase
      // callbacks already queued this tick, so trailing output still reaches
      // `buffer` before the data listener is detached. handleData is fully
      // synchronous, so one turn is enough — there is no chain to flush.
      //
      // 日本語
      // シェルが消えたら PTY は誰も必要としない: write() と resize() は `exited` で即座に
      // 抜けるし、readSnapshot() はコンソールではなく JS 側の `buffer` を再生する。
      // release() を待つ方式だと、終了した Web 端末がすべて node-pty の conout ワーカーを
      // ── 標準（inbox）ConPTY バックエンドでは conhost.exe も（microsoft/node-pty#965）──
      // 保持し続けた。このレジストリが現在 spawn に使う同梱バックエンドは spawn 時にホスト参照を
      // 解放するので、conhost 側が残るのは標準バックエンドへの再試行フォールバック時だけ。
      // 保持期間は最大 IDLE_RECLAIM_MS に及ぶ。ルートがスクロールバックのためにセッションを
      // 生かし続け、クライアントは 4000 番クローズを再試行不可として扱うので、解放されるのは
      // タブを閉じたときだけだからである。さらに終了済みセッションは受け付け上限に数えられない
      // ため、その期間中の蓄積は無制限だった。#11303 / #11353 参照。
      //
      // インラインではなく 1 ターン遅らせて実行する: onExit は遅れて来た PTY データの処理より
      // わずかに先に届くことがある（shellExecutionService が確定前にドレインしているのと同じ競合）。
      // setImmediate はこのティックで既にキューされたポーリングフェーズのコールバックの後に
      // 走るので、末尾の出力はデータリスナーが外される前に `buffer` に届く。handleData は完全に
      // 同期的なので 1 ターンで十分 ── 流し出すべき連鎖は無い。
      setImmediate(() => this.releasePtyResources(session));
    };
    let dataDisposable: { dispose(): void } | undefined;
    let exitDisposable: { dispose(): void } | undefined;
    let deferredInputBytes = 0;
    let warnedInputQueue = false;
    let warnedInputQueueOnStderr = false;
    let errorDisposable: { dispose(): void } | undefined;
    const spawnPty = (useBundled: boolean) =>
      ptyImpl.module.spawn(file, args, {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: options.workspaceCwd,
        env: {
          ...env,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          CLICOLOR: '1',
          PROMPT_EOL_MARK: '',
        },
        // Windows: with the inbox ConPTY backend a natural shell exit orphans
        // the `conhost.exe --headless` it spawned (microsoft/node-pty#965);
        // the bundled backend releases its host reference right after spawn.
        // Mirrors the #11497 shell path. Off Windows the option is inert:
        // `useConptyDll` appears nowhere in the POSIX prebuilds.
        // （Windows: 標準 ConPTY バックエンドでは、シェルが自然終了すると、それが起動した
        //   `conhost.exe --headless` が孤児になる（microsoft/node-pty#965）。同梱バックエンドは
        //   spawn 直後にホスト参照を解放する。#11497 のシェル経路と同じ。Windows 以外では
        //   このオプションは無効: POSIX 用プリビルドには `useConptyDll` は存在しない。）
        useConptyDll: useBundled,
      });
    try {
      try {
        spawned = spawnPty(useBundledConpty) as SpawnedWebTerminalPty;
      } catch (firstError) {
        // The bundled backend adds a synchronous throw point: its conpty.dll
        // missing or unloadable. A web terminal has no child_process
        // fallback, so retry once on the inbox backend — the pre-fix leaking
        // behavior beats a terminal that cannot start at all. A failed spawn
        // produced no child process, so the retry cannot double-spawn (the
        // `ptySpawned` argument from #11497).
        // （同梱バックエンドには同期的な例外発生点が増える: conpty.dll が無い／読み込めない場合。
        //   Web 端末には child_process へのフォールバックが無いので、標準バックエンドで 1 回だけ
        //   再試行する ── 修正前のリークする挙動でも、端末がまったく起動できないよりはまし。
        //   失敗した spawn は子プロセスを作っていないので、再試行で二重起動にはならない
        //   （#11497 の `ptySpawned` の議論）。）
        // 【補足】Windows 以外、または同時稼働数の上限エラー（getPtyAdmissionMessage が値を返す）は
        // 再試行しても無駄なので、そのまま再送出する。
        if (
          !useBundledConpty ||
          getPtyAdmissionMessage(firstError) !== undefined
        )
          throw firstError;
        spawned = spawnPty(false) as SpawnedWebTerminalPty;
      }
      dataDisposable = spawned.onData(handleData);
      exitDisposable = spawned.onExit(handleExit);
      errorDisposable = subscribeToPtyError(spawned, (err: Error) => {
        const message = getPtyLimitMessage(err);
        if (message !== undefined) {
          handleFailure(message);
          return;
        }
        const code = (err as { code?: unknown }).code;
        // EIO/EAGAIN on a dead child is the expected teardown race node-pty
        // deliberately swallows; the session converges through the exit path.
        // （死んだ子プロセスでの EIO/EAGAIN は、node-pty が意図的に握りつぶす想定内の後片付けの
        //   競合。セッションは終了経路を通って収束する。）
        if (code === 'EIO' || code === 'EAGAIN') return;
        // Anything else must not escape this emit either: a throw here leaves
        // the backend's fs callback as an uncaught exception and kills the
        // whole serve daemon. Route it to the diagnostic sink — the same
        // fallback the backend itself uses when nobody listens.
        // （それ以外もこの emit から外へ漏らしてはならない: ここで throw するとバックエンドの
        //   fs コールバックが捕捉されない例外となり、serve デーモン全体が落ちる。診断用の出力先へ
        //   回す ── 誰も購読していないときにバックエンド自身が使うのと同じフォールバック。）
        debugLogger.warn(`web terminal pty error: ${getErrorMessage(err)}`);
      });
      // 【補足】spawned を公開インターフェース WebTerminalPty に適合させるラッパー。
      // write は `_isReady === false`（Windows で未準備）の間に書いた量を deferredInputBytes に数え、
      // 入力キュー量の計測（measureBufferedInputBytes）に使う。
      proc = {
        pid: spawned.pid,
        write: (data) => {
          const deferred = spawned._isReady === false;
          spawned.write(Buffer.from(data));
          if (deferred) deferredInputBytes += Buffer.byteLength(data);
        },
        resize: (cols, rows) => spawned.resize(cols, rows),
        kill: () => {
          spawned.kill();
          // Mirror the cancel path (shellExecutionService.performCancelKill):
          // node-pty's WindowsTerminal.kill() defers its whole teardown while
          // `_isReady` is false, so note the close only when kill() really ran.
          // release() then disposes the worker a deferred kill left behind,
          // without double-closing a pseudo-console kill() already closed.
          // （キャンセル経路（shellExecutionService.performCancelKill）と同じ: node-pty の
          //   WindowsTerminal.kill() は `_isReady` が false の間は後片付け全体を遅延させるので、
          //   kill() が実際に実行されたときだけクローズ済みと記録する。その後 release() が、遅延 kill が
          //   残したワーカーを、kill() が既に閉じた擬似コンソールを二重に閉じることなく破棄する。）
          if (spawned._isReady !== false) {
            noteConPtyHostReleased(spawned);
          }
        },
        releaseHost: () => {
          // Branches on `_isReady` alone, and release() reaches it from BOTH
          // arms — the live one and the already-exited one — with a different
          // reason on each.
          //
          // LIVE: node-pty's WindowsTerminal.kill() defers its whole teardown
          // while `_isReady` is false, so killPtyTree has just queued a kill()
          // in `_deferreds`. That queued teardown runs the native
          // ClosePseudoConsole when it fires, so closing the pseudo-console
          // here would double-close the same HPCON. Dispose only the conout
          // worker now — the one resource a deferred kill can strand, and an
          // idempotent one — and leave the native close to the queued kill().
          //
          // EXITED: no kill() ran and nothing is queued, because release() only
          // calls killPtyTree on the live arm. The native exit-watcher has
          // already erased the baton, so a native close here would no-op rather
          // than double-close; the conout worker is still the one resource
          // node-pty never releases on a natural exit, and this branch frees
          // it. Same outcome releaseConPtyHost would have had on that arm,
          // reached for a different reason.
          //
          // 日本語
          // `_isReady` だけで分岐する。release() は生存中と終了済みの「両方」の分岐から
          // ここに来るが、理由はそれぞれ異なる。
          //
          // 生存中: node-pty の WindowsTerminal.kill() は `_isReady` が false の間は後片付け全体を
          // 遅延させるので、killPtyTree が直前に `_deferreds` へ kill() を積んでいる。積まれた後片付けは
          // 実行時にネイティブの ClosePseudoConsole を呼ぶので、ここで擬似コンソールを閉じると同じ
          // HPCON を二重に閉じてしまう。今は conout ワーカーだけを破棄し（遅延 kill が取り残しうる
          // 唯一の資源で、冪等）、ネイティブのクローズはキュー済みの kill() に任せる。
          //
          // 終了済み: release() は生存中の分岐でしか killPtyTree を呼ばないので、kill() は実行されて
          // おらずキューも空。ネイティブの終了監視が既にバトン（ハンドル）を消しているので、ここでの
          // ネイティブクローズは二重クローズではなく何もしない動作になる。conout ワーカーは node-pty が
          // 自然終了時に決して解放しない唯一の資源であり、この分岐がそれを解放する。その分岐で
          // releaseConPtyHost を使った場合と同じ結果に、別の理由で到達している。
          if (spawned._isReady === false) {
            disposeConoutWorker(spawned);
            return;
          }
          releaseConPtyHost(spawned);
        },
      };
      if (queryTerminal) {
        queryReplyDisposable = queryTerminal.onData((reply) => {
          // Only primary DA is independent of the browser's size, modes and theme.
          // （ブラウザのサイズ・モード・テーマに依存しないのは Primary DA だけ。）
          // 【補足】'\x1b[?1;2c' は「Advanced Video Option 付きの VT100」を意味する Primary DA 応答のエスケープシーケンス。
          if (reply !== '\x1b[?1;2c') return;
          try {
            proc.write(reply);
          } catch {
            // A reply racing shell exit finds a dead PTY — drop it.
            // （シェル終了と競合した応答は死んだ PTY に当たる ── 捨てる。）
          }
        });
      }
    } catch (error) {
      queryReplyDisposable?.dispose();
      queryTerminal?.dispose();
      this.finishCreating(terminalId);
      const admissionMessage = getPtyAdmissionMessage(error);
      if (admissionMessage !== undefined) {
        debugLogger.warn(admissionMessage);
        return { error: admissionMessage };
      }
      return { error: 'Failed to spawn shell' };
    }

    const session: PtySession = {
      pty: proc,
      workspaceCwd: options.workspaceCwd,
      buffer: [],
      bufferBytes: 0,
      maxInputQueueBytes:
        ptyImpl.name === 'qwen-bun-pty' ? DEFAULT_WRITE_QUEUE_BYTES : undefined,
      // 【補足】PTY にまだ流れていない入力の量を返す。未準備中は自前で数えた量、準備後は
      // バックエンド内部のキュー長（pty-input-queue.ts の getPtyInputQueueBytes）を返す。計測できない
      // （undefined）場合は 1 回だけ警告を出す（デバッグログが有効ならそこへ、無ければ stderr へ）。
      measureBufferedInputBytes: () => {
        if (spawned._isReady === false) return deferredInputBytes;
        deferredInputBytes = 0;
        const bytes = getPtyInputQueueBytes(spawned);
        if (bytes === undefined && !warnedInputQueue) {
          const message = `Web terminal ${JSON.stringify(terminalId)}: cannot inspect ${ptyImpl.name} input queue; expected ${PTY_INPUT_QUEUE_FIELDS.join(', ')}. Input admission is unavailable.`;
          if (isDebugLogFileEnabled() && debugLogger.isEnabled()) {
            warnedInputQueue = true;
            debugLogger.warn(message);
          } else if (!warnedInputQueueOnStderr) {
            // The default serve daemon has no bound debug-log session.
            // （既定の serve デーモンにはデバッグログのセッションが紐づいていない。）
            warnedInputQueueOnStderr = true;
            process.stderr.write(message + '\n');
          }
        }
        return bytes;
      },
      exited: false,
      outputListeners: new Set(),
      exitListeners: new Set(),
      failureListeners: new Set(),
      dataDisposable,
      exitDisposable,
      errorDisposable,
      queryTerminal,
      queryReplyDisposable,
      ptyResourcesReleased: false,
    };
    sessionRef.current = session;
    this.sessions.set(terminalId, session);
    this.finishCreating(terminalId);
    for (const data of earlyOutput) handleData(data);
    if (earlyExit) handleExit(earlyExit);
    if (earlyFailure !== undefined) handleFailure(earlyFailure);
    this.scheduleReclaim(terminalId, session);

    return { terminalId };
  }

  // 【補足】出力リスナー（WebSocket 接続 1 本に相当）を登録し、解除関数を返す。登録中は
  // アイドル回収タイマーを止め、最後のリスナーが外れたら回収タイマーを再開する。
  // 解除関数は、その間にセッションが置き換わっていたら何もしない（古いセッションを触らない）。
  addOutputListener(
    terminalId: string,
    listener: (data: string) => void,
  ): (() => void) | undefined {
    const session = this.sessions.get(terminalId);
    if (!session) return undefined;
    session.outputListeners.add(listener);
    this.clearReclaim(session);
    return () => {
      if (this.sessions.get(terminalId) !== session) return;
      session.outputListeners.delete(listener);
      if (session.outputListeners.size === 0)
        this.scheduleReclaim(terminalId, session);
    };
  }

  addExitListener(
    terminalId: string,
    listener: (e: { exitCode: number; signal?: number }) => void,
  ): (() => void) | undefined {
    const session = this.sessions.get(terminalId);
    if (!session) return undefined;
    session.exitListeners.add(listener);
    return () => session.exitListeners.delete(listener);
  }

  /** Observe a backend-side resource failure (bounded hold / write queue). （バックエンド側のリソース失敗（上限付きの保留／書き込みキュー）を監視する。） */
  addFailureListener(
    terminalId: string,
    listener: (message: string) => void,
  ): (() => void) | undefined {
    const session = this.sessions.get(terminalId);
    if (!session) return undefined;
    session.failureListeners.add(listener);
    return () => {
      if (this.sessions.get(terminalId) === session)
        session.failureListeners.delete(listener);
    };
  }

  /**
   * Whether a terminal is mid-creation: admitted by the caller but not yet
   * registered. A missing snapshot during this window is not a proven exit.
   *
   * 日本語
   * 端末が生成途中か: 呼び出し側には受け付けられたが、まだ登録されていない状態。
   * この間にスナップショットが無くても、それは終了の証明ではない。
   */
  isCreating(terminalId: string): boolean {
    return this.creating.has(terminalId);
  }

  /** Read buffered output and exit state when a browser tab reconnects. （ブラウザのタブが再接続したときに、バッファ済み出力と終了状態を読む。） */
  readSnapshot(terminalId: string): WebTerminalSnapshot | undefined {
    const session = this.sessions.get(terminalId);
    if (!session) return undefined;
    return {
      output: session.buffer.join(''),
      exited: session.exited,
      workspaceCwd: session.workspaceCwd,
      ...(session.queryTerminal ? { handlesPrimaryDa: true } : {}),
      ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
      ...(session.failure
        ? { failed: true, failureMessage: session.failure.message }
        : {}),
    };
  }

  /**
   * Read only the lifecycle state, without materializing the scrollback.
   * Admission and maintenance polls need just these booleans; joining the
   * whole replay buffer for them is O(scrollback) per call.
   *
   * 日本語
   * スクロールバックを組み立てずに、ライフサイクルの状態だけを読む。受け付け判定や
   * 保守のためのポーリングにはこれらの真偽値だけで足り、そのためにリプレイバッファ全体を
   * 連結すると 1 回ごとに O(スクロールバック) のコストがかかる。
   */
  readState(
    terminalId: string,
  ): { exited: boolean; failed: boolean; exitCode?: number } | undefined {
    const session = this.sessions.get(terminalId);
    if (!session) return undefined;
    if (session.failure) {
      return {
        exited: false,
        failed: true,
        exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE,
      };
    }
    return {
      exited: session.exited,
      failed: false,
      ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
    };
  }

  /**
   * Whether this registry released the terminal while it was live. A released
   * terminal has a proven release receipt; a failed spawn leaves no session
   * but was never released, so it must not be reported as a clean exit.
   *
   * 日本語
   * このレジストリが、端末を生存中に解放したかどうか。解放された端末には証明された
   * 解放の受領記録がある。spawn に失敗した端末はセッションを残さないが解放されたわけでは
   * ないので、正常終了として報告してはならない。
   */
  isReleased(terminalId: string): boolean {
    return this.released.has(terminalId);
  }

  /** Whether a creation ended without a session and was not released (a failed
   * load/spawn). It carries a failure end, never the clean release code.
   * （生成がセッションを作らずに終わり、かつ解放されていない（load/spawn に失敗した）か。
   *   失敗による終了として扱い、正常解放のコードは決して付けない。） */
  isFailedCreation(terminalId: string): boolean {
    return this.failedCreations.has(terminalId);
  }

  // 【補足】端末への入力書き込み。バックプレッシャー判定の流れ:
  //   1. 端末が無い／終了／失敗なら 'unavailable'。
  //   2. 復旧用制御文字（Ctrl+C/D/Z/\ の 1 文字）以外で 1 フレームが 1MB を超えたら 'backpressure'。
  //   3. bun-pty（maxInputQueueBytes あり）では、プロセス全体の書き込みキュー予算を確認。通常入力は
  //      1 キュー分を他の PTY のために残すが、復旧用制御文字はその予備枠も使える
  //      （詰まった端末でも Ctrl+C で止められるようにするため）。
  //   4. セッション単位のキュー量を測り、上限超過なら 'backpressure'、計測不能なら 'unavailable'。
  //   5. 問題なければ書き込み 'written'。
  write(terminalId: string, data: string): WebTerminalWriteResult {
    const session = this.sessions.get(terminalId);
    if (!session || session.exited || session.failure) return 'unavailable';
    const bytes = Buffer.byteLength(data);
    const isRecoveryControl =
      data.length === 1 && '\x03\x04\x1a\x1c'.includes(data);
    if (!isRecoveryControl && bytes > MAX_INPUT_FRAME_BYTES) {
      return 'backpressure';
    }
    // Ordinary input leaves one native queue for other PTYs; recovery controls
    // may use that reserve without exceeding the backend process limit.
    // （通常の入力は他の PTY のためにネイティブキュー 1 つ分を残す。復旧用制御文字は、
    //   バックエンドのプロセス全体の上限を超えない範囲でその予備を使ってよい。）
    if (
      session.maxInputQueueBytes !== undefined &&
      getPtyBudgetStats().writeQueueBytes + bytes >
        processPtyBudget.totalWriteQueueBytes -
          (isRecoveryControl ? 0 : DEFAULT_WRITE_QUEUE_BYTES)
    ) {
      return 'backpressure';
    }
    if (!isRecoveryControl || session.maxInputQueueBytes !== undefined) {
      const bufferedBytes = session.measureBufferedInputBytes();
      if (
        session.maxInputQueueBytes !== undefined &&
        (bytes > session.maxInputQueueBytes ||
          (typeof bufferedBytes === 'number' &&
            bufferedBytes + bytes > session.maxInputQueueBytes))
      ) {
        return 'backpressure';
      }
      if (!isRecoveryControl) {
        if (bufferedBytes === undefined) return 'unavailable';
        if (
          bufferedBytes === 'saturated' ||
          (bufferedBytes !== 0 &&
            bufferedBytes + bytes > MAX_BUFFERED_INPUT_BYTES)
        ) {
          return 'backpressure';
        }
      }
    }
    try {
      session.pty.write(data);
      return 'written';
    } catch {
      return 'unavailable';
    }
  }

  resize(terminalId: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(terminalId);
    if (!session || session.exited || session.failure) return false;
    try {
      session.pty.resize(cols, rows);
      return true;
    } catch {
      return false;
    }
  }

  // 【補足】レジストリ全体の破棄（serve 停止時など）。以後の create() を拒否し、全セッションを解放する。
  dispose(): void {
    this.disposed = true;
    for (const terminalId of [...this.sessions.keys()])
      this.release(terminalId);
  }

  // 【補足】端末を解放する。workspaceCwd を渡すと、そのワークスペースの端末である場合に限り解放する
  // （別ワークスペースの端末を誤って閉じない安全策）。
  //   - 生成中なら cancelledCreations に入れるだけ（create() 側が await 後に気付いて中止する）。
  //   - 生存中なら exit リスナーへ SIGTERM 相当（exitCode 143, signal 15）を通知し、プロセスツリーを kill。
  //   - いずれもリスナーを全解除し、PTY 資源を解放し、released に受領記録を残す。
  release(terminalId: string, workspaceCwd?: string): boolean {
    const creatingWorkspaceCwd = this.creating.get(terminalId);
    if (creatingWorkspaceCwd !== undefined) {
      if (workspaceCwd !== undefined && workspaceCwd !== creatingWorkspaceCwd) {
        return false;
      }
      this.cancelledCreations.add(terminalId);
      return true;
    }
    const session = this.sessions.get(terminalId);
    if (
      !session ||
      (workspaceCwd !== undefined && workspaceCwd !== session.workspaceCwd)
    ) {
      return false;
    }
    this.clearReclaim(session);
    this.sessions.delete(terminalId);
    this.released.add(terminalId);
    if (!session.exited && !session.failure) {
      for (const listener of session.exitListeners) {
        listener({ exitCode: 143, signal: 15 });
      }
    }
    session.outputListeners.clear();
    session.exitListeners.clear();
    session.failureListeners.clear();
    if (!session.exited && !session.failure) {
      // killPtyTree has to run before releasePtyResources: its pty.kill()
      // defers the whole teardown while `_isReady` is false, so a terminal
      // released before its shell's first output byte (tab closed during slow
      // pwsh startup, or a workspace drain) still has a kill() queued in
      // node-pty's `_deferreds`. The wrapper's kill() notes the close only when
      // it really ran; releaseHost then disposes the worker a deferred kill
      // would strand, and skips the native close so the queued kill() stays the
      // single closer — never a second close.
      //
      // A failed session skips this on purpose: the backend already
      // terminated the whole tree before reporting the failure, so
      // re-signaling the pid would reach a possibly recycled one — the same
      // reason the exited path never signals.
      //
      // 日本語
      // killPtyTree は releasePtyResources より前に実行しなければならない: その中の pty.kill() は
      // `_isReady` が false の間は後片付け全体を遅延させるので、シェルの最初の出力バイトより前に
      // 解放された端末（pwsh の遅い起動中にタブを閉じた、ワークスペースのドレイン等）には、node-pty の
      // `_deferreds` に kill() が積まれたままになっている。ラッパーの kill() は実際に実行されたときだけ
      // クローズを記録し、releaseHost は遅延 kill が取り残すワーカーを破棄しつつネイティブのクローズを
      // 省くので、キュー済みの kill() が唯一のクローズ役のままになる ── 二重クローズは起きない。
      //
      // 失敗したセッションはここを意図的に飛ばす: バックエンドは失敗を報告する前にツリー全体を
      // 既に終了させているので、pid に再度シグナルを送ると再利用された別の pid に届きうる ──
      // 終了済みの経路がシグナルを送らないのと同じ理由。
      killPtyTree(session.pty);
    }
    this.releasePtyResources(session);
    return true;
  }

  // 【補足】指定ワークスペースに属する全端末（生成中を含む）を解放する。ワークスペースの
  // ドレイン（ランタイム停止）時に serve 側から呼ばれる。
  releaseWorkspace(workspaceCwd: string): void {
    for (const [terminalId, creatingWorkspaceCwd] of this.creating) {
      if (creatingWorkspaceCwd === workspaceCwd) {
        this.release(terminalId, workspaceCwd);
      }
    }
    for (const [terminalId, session] of this.sessions) {
      if (session.workspaceCwd === workspaceCwd) {
        this.release(terminalId, workspaceCwd);
      }
    }
  }

  private finishCreating(terminalId: string): void {
    // A creation that ends without a session must leave a provable end receipt
    // so the hold settles instead of answering unknown forever: a cancelled
    // creation was released (clean release code), a failed load/spawn is a
    // failure end. A successful creation already has its session, so no receipt.
    // （セッションを作らずに終わった生成には、保留がいつまでも「不明」と答え続けずに確定するよう、
    //   証明可能な終了の受領記録を残さねばならない: キャンセルされた生成は解放扱い（正常解放コード）、
    //   load/spawn の失敗は失敗による終了。成功した生成は既にセッションがあるので受領記録は不要。）
    if (!this.sessions.has(terminalId)) {
      if (this.cancelledCreations.has(terminalId)) {
        this.released.add(terminalId);
      } else {
        this.failedCreations.add(terminalId);
      }
    }
    this.creating.delete(terminalId);
    this.cancelledCreations.delete(terminalId);
  }

  /**
   * Free a session's PTY-side resources exactly once: detach the data/exit
   * listeners, dispose the bundled-backend query responder, then release the
   * ConPTY host / conout worker that node-pty strands on a natural exit.
   * Without the second half every terminal the user exits leaks a worker for
   * the life of the CLI — the same defect the shell-tool path has. On the
   * bundled ConPTY backend this registry spawns with, the host reference is
   * already released at spawn, so only the conout worker is left to free here;
   * the conhost.exe half survives solely on the inbox spawn-failure retry,
   * where the native baton is already gone. See releaseConPtyHost and #11303.
   *
   * Deliberately leaves the session's map entry and its `buffer` alone, and
   * never signals the pid: on the exited path the shell is gone and its pid may
   * be recycled, which is why #11313 added `releaseHost` instead of reusing
   * `kill()`. Keeping the entry is what lets `readSnapshot()` still replay the
   * scrollback after an exit-time release.
   *
   * Called from `handleExit` (deferred one turn, so an exited web terminal
   * stops holding the worker for the whole idle-reclaim window — #11353) and
   * from `release()` on both of its arms, where the flag keeps a release that
   * follows an exit-time release from disposing anything twice.
   *
   * 日本語
   * セッションの PTY 側リソースをちょうど 1 回だけ解放する: data/exit リスナーを外し、
   * 同梱バックエンド用の問い合わせ応答役を破棄し、最後に node-pty が自然終了時に取り残す
   * ConPTY ホスト／conout ワーカーを解放する。後半が無いと、ユーザーが終了させた端末ごとに
   * ワーカーが CLI の寿命いっぱいリークする ── シェルツール経路と同じ欠陥。このレジストリが
   * spawn に使う同梱 ConPTY バックエンドでは、ホスト参照は spawn 時に既に解放されているので、
   * ここで解放すべきは conout ワーカーだけ。conhost.exe 側が残るのは、ネイティブのバトンが既に
   * 消えている標準バックエンドへの spawn 失敗時再試行の場合だけである。releaseConPtyHost と #11303 参照。
   *
   * セッションのマップ上のエントリと `buffer` は意図的にそのまま残し、pid には決して
   * シグナルを送らない: 終了済みの経路ではシェルは消えておりその pid は再利用されうる。
   * それが #11313 で `kill()` を流用せず `releaseHost` を追加した理由。エントリを残すことで、
   * 終了時の解放後も `readSnapshot()` がスクロールバックを再生できる。
   *
   * `handleExit` から（1 ターン遅延で。終了した Web 端末がアイドル回収期間中ずっと
   * ワーカーを握らないように ── #11353）と、`release()` の両方の分岐から呼ばれる。
   * フラグにより、終了時の解放の後に続く release が何かを二重に破棄することはない。
   */
  private releasePtyResources(session: PtySession): void {
    if (session.ptyResourcesReleased) return;
    session.ptyResourcesReleased = true;
    session.dataDisposable?.dispose();
    session.exitDisposable?.dispose();
    session.errorDisposable?.dispose();
    session.queryReplyDisposable?.dispose();
    session.queryTerminal?.dispose();
    session.pty.releaseHost?.();
  }

  private clearReclaim(session: PtySession): void {
    if (session.reclaimTimer) {
      clearTimeout(session.reclaimTimer);
      session.reclaimTimer = undefined;
    }
  }

  // 【補足】IDLE_RECLAIM_MS 後に、リスナーが 0 のままなら端末を解放するタイマーを設定する。
  // `unref()` はこのタイマーだけが残っていても Node プロセスの終了を妨げないようにする指定。
  private scheduleReclaim(terminalId: string, session: PtySession): void {
    if (session.reclaimTimer) clearTimeout(session.reclaimTimer);
    session.reclaimTimer = setTimeout(() => {
      if (
        !this.disposed &&
        this.sessions.get(terminalId) === session &&
        session.outputListeners.size === 0
      ) {
        this.release(terminalId);
      }
    }, IDLE_RECLAIM_MS);
    session.reclaimTimer.unref?.();
  }
}
