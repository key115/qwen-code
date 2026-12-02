/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * PTY backend for the Bun runtime.
 *
 * `@lydell/node-pty`'s own wrapper pumps master-fd output through a
 * `tty.ReadStream`. Node's stream treats the `EAGAIN` of the non-blocking
 * master fd as "no data yet", but Bun surfaces it as an `error` event and
 * destroys the stream, which closes the master fd: the child keeps running
 * with no output ever delivered (`onData` never fires) and `resize` fails
 * with `EBADF` — the "hangs under Desktop's runtime" that kept PTY disabled
 * under Bun.
 *
 * This backend drives the same pinned `@lydell/node-pty` native addon
 * directly and pumps the master fd with async `fs.read` calls: with no
 * `tty.ReadStream` constructed, the runtime never attaches a watcher that
 * misreads `EAGAIN` into a close. `EAGAIN` (child alive, no data) is retried
 * on a short timer; `EIO` (child exited, slave closed) or `EBADF` ends the
 * pump.
 *
 * Exit detection and reading: on this macOS host a child that leaves output
 * undrained on the pty produces the addon's native exit callback only around
 * master-fd read activity, while a child with nothing pending delivers its
 * callback even at zero reads (control probes, Node and Bun alike). Keeping
 * the pump reading is therefore what makes exits of producing children
 * observable — so `pause()` does not stop the pump while the hold has room,
 * and a paused child's exit still reaches `onExit`, closes the fd, and lets
 * the host drain.
 *
 * Bounded pause hold: paused output is held in memory for the resume flush
 * inside a budget — per-pty bytes (default 4 MiB) and process-wide bytes
 * across every live pty (default 32 MiB). The hold coalesces read chunks
 * into fixed 64 KiB blocks, so the ledger stays in data bytes while
 * per-Buffer overhead is bounded by one partial block; the fixed read buffer
 * and the string decoder are separate line items. A full hold parks the
 * pump: no further master-fd read is issued until `resume()`, so the kernel
 * pty buffer fills and the child blocks on write — the backpressure the
 * wrapper's paused socket applies from the first byte. Nothing is dropped,
 * nothing is killed, and pause is never released automatically. While
 * parked, exit detection is the wrapper's: a child that dies with output
 * undrained may only finish exiting once reads resume.
 *
 * The write queue is budgeted with an explicit failure instead: queued input
 * past its cap terminates the pty — child process tree killed (SIGTERM, then
 * SIGKILL after a 500ms grace), master fd closed, every drain path ended —
 * and a structured `QWEN_PTY_WRITE_LIMIT` error is emitted once. `onExit`
 * stays reserved for real native exits: a terminated pty converges through
 * the error terminal state, and a native callback that still arrives is only
 * recorded, never turned into a fabricated exit code. The number of live
 * ptys in this process is capped too (`QWEN_PTY_ACTIVE_LIMIT`).
 *
 * The observable contract mirrors the POSIX `IPty` surface the consumers
 * use: `pid`, `cols`, `rows`, `process`, `handleFlowControl`, `onData`,
 * `onExit`, `resize`, `clear`, `write`, `kill`, `pause`, `resume`, plus the
 * `error` event that ShellExecutionService and the web terminal registry
 * subscribe to.
 * POSIX only — Windows keeps the Bun gate in `getPty.ts` until ConPTY is
 * validated under Bun.
 *
 * 日本語
 * Bun ランタイム向けの PTY（疑似端末, pseudo-terminal）バックエンド。
 *
 * `@lydell/node-pty` 自身のラッパーは、マスター fd の出力を `tty.ReadStream` 経由で汲み上げる。Node のストリームは
 * ノンブロッキングなマスター fd の `EAGAIN` を「まだデータがない」と扱うが、Bun はそれを `error` イベントとして
 * 表面化させてストリームを破棄し、マスター fd を閉じてしまう。その結果、子プロセスは動き続けるのに出力が一切
 * 届かず（`onData` が発火しない）、`resize` も `EBADF` で失敗する。これが「Desktop のランタイムでハングする」
 * 問題で、Bun 上で PTY が無効化されたままになっていた理由である。
 *
 * このバックエンドは、同じバージョン固定の `@lydell/node-pty` ネイティブアドオンを直接操作し、マスター fd を
 * 非同期の `fs.read` 呼び出しで汲み上げる。`tty.ReadStream` を作らないので、ランタイムが `EAGAIN` を
 * close と誤読する監視（watcher）を付けることはない。`EAGAIN`（子は生存、データなし）は短いタイマーで
 * 再試行し、`EIO`（子が終了しスレーブ側が閉じた）または `EBADF` で汲み上げを終了する。
 *
 * 終了検出と読み取り: この macOS ホストでは、pty 上に未読の出力を残したまま終了する子プロセスは、マスター fd の
 * 読み取りが行われているときにしかアドオンのネイティブな終了コールバックを発生させない。一方、保留中の出力が
 * ない子は読み取りがゼロでもコールバックを届ける（対照実験で確認、Node でも Bun でも同様）。したがって、
 * 出力を出す子の終了を観測可能にしているのは「読み取りを続けること」そのものである。そのため `pause()` は
 * 保持領域（hold）に余裕がある間は汲み上げを止めず、一時停止中の子の終了も `onExit` に届き、fd を閉じ、
 * ホストが処理を完了できる。
 *
 * 上限付きの一時停止保持: 一時停止中の出力は、resume 時に一括送出するためメモリ上に予算内で保持される。
 * 予算は pty ごとのバイト数（既定 4 MiB）と、稼働中の全 pty を合わせたプロセス全体のバイト数（既定 32 MiB）。
 * 保持領域は読み取ったチャンクを固定 64 KiB のブロックにまとめるので、台帳（ledger）はデータのバイト数で
 * 管理しつつ、Buffer ごとのオーバーヘッドは部分的なブロック 1 つ分に抑えられる。固定の読み取りバッファと
 * 文字列デコーダーは別勘定。保持領域が満杯になると汲み上げを「駐車（park）」する: `resume()` まで次の
 * マスター fd の読み取りを発行しないので、カーネルの pty バッファが埋まり、子は write でブロックする。
 * これはラッパーの一時停止したソケットが最初の 1 バイトからかけるのと同じ背圧（backpressure）である。
 * 何も捨てず、何も kill せず、一時停止が自動的に解除されることもない。駐車中の終了検出はラッパーと同じ挙動になる:
 * 未読の出力を残して死んだ子は、読み取りが再開されて初めて終了を完了できる場合がある。
 *
 * 書き込みキューのほうは、明示的な失敗で予算管理する: 上限を超えてキューに積まれた入力は pty を終了させる
 * （子プロセスツリーを kill（SIGTERM の後、500ms の猶予を経て SIGKILL）、マスター fd を閉じ、すべての出力処理経路を
 * 終了）。そして構造化された `QWEN_PTY_WRITE_LIMIT` エラーを 1 回だけ発行する。`onExit` は本物のネイティブ終了専用に
 * とっておく: 強制終了された pty はエラーの終端状態に収束し、それでも届いたネイティブのコールバックは記録される
 * だけで、でっち上げの終了コードに変換されることはない。このプロセス内で稼働する pty の数にも上限がある
 * （`QWEN_PTY_ACTIVE_LIMIT`）。
 *
 * 観測可能な契約（公開インターフェース）は、利用側が使う POSIX の `IPty` の面をそのまま再現する:
 * `pid`, `cols`, `rows`, `process`, `handleFlowControl`, `onData`, `onExit`, `resize`, `clear`, `write`,
 * `kill`, `pause`, `resume`、および ShellExecutionService と Web ターミナルレジストリが購読する `error` イベント。
 * POSIX 専用。Windows では、Bun 上で ConPTY が検証されるまで `getPty.ts` の Bun 用の制限を維持する。
 *
 * 【補足】このファイルの役割と位置付け:
 * - packages/core/src/utils/getPty.ts の loadPty() が、Bun ランタイムかつ POSIX のときに本モジュールを
 *   'qwen-bun-pty' という名前の PTY 実装として選ぶ。
 * - 利用側: packages/core/src/services/shellExecutionService.ts（シェルツールのコマンド実行）、
 *   packages/core/src/services/web-terminal-registry.ts（Web ターミナル）。
 * - 主要な状態: 出力の汲み上げ（pump）、一時停止保持（paused hold）、書き込みキュー（write queue）、
 *   終了処理（native exit → 残り出力の排出 → onExit）、そしてプロセス全体の予算（budget）。
 */

import { EventEmitter, errorMonitor } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { getErrorMessage } from './errors.js';
import {
  collectPtyProcessTree,
  type PtyProcessTree,
} from './pty-process-tree.js';

/** Mirrors `@lydell/node-pty`'s `IPtyForkOptions` (POSIX subset). （`@lydell/node-pty` の `IPtyForkOptions`（POSIX の部分集合）を写したもの。） */
export interface BunPtyForkOptions {
  name?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: { [key: string]: string | undefined };
  encoding?: string | null;
  uid?: number;
  gid?: number;
  handleFlowControl?: boolean;
  flowControlPause?: string;
  flowControlResume?: string;
  /** Per-pty resource budget overrides (defaults below). （pty ごとのリソース予算の上書き（既定値は下記）。） */
  limits?: BunPtyLimits;
}

// 【補足】pty ごとの上限設定。
export interface BunPtyLimits {
  /** Output bytes held while this pty is paused before its reads park. （この pty の一時停止中に、読み取りを駐車するまでに保持する出力バイト数。） */
  pausedHoldBytes?: number;
  /** Cap on queued, not-yet-written input bytes for this pty. （この pty でキューに積まれた未書き込みの入力バイト数の上限。） */
  writeQueueBytes?: number;
}

export interface BunPtyExitEvent {
  exitCode: number;
  signal?: number;
}

export interface IDisposable {
  dispose(): void;
}

// 【補足】上限エラーの安定した理由コード。利用側（web-terminal-registry.ts 等）はこれで分岐する。
export type PtyLimitCode = 'QWEN_PTY_WRITE_LIMIT' | 'QWEN_PTY_ACTIVE_LIMIT';

export type PtyLimitKind =
  | 'write-queue-per-pty'
  | 'write-queue-process'
  | 'active-pty-count';

/**
 * Structured resource-limit failure. `code` is the stable reason consumers
 * branch on; the remaining fields are the diagnostics the failure contract
 * requires (limit, accepted bytes, whether undelivered data was discarded).
 *
 * 日本語
 * 構造化されたリソース上限の失敗。`code` は利用側が分岐に使う安定した理由で、残りのフィールドは失敗の契約が
 * 要求する診断情報（上限値、受け付けたバイト数、未配送のデータを破棄したか）。
 */
export class PtyLimitError extends Error {
  readonly code: PtyLimitCode;
  readonly limitKind: PtyLimitKind;
  readonly limit: number;
  readonly acceptedBytes: number;
  readonly hasUndeliveredData: boolean;

  constructor(details: {
    code: PtyLimitCode;
    limitKind: PtyLimitKind;
    limit: number;
    acceptedBytes: number;
    hasUndeliveredData: boolean;
    pid?: number;
  }) {
    super(
      `qwen-bun-pty resource limit reached (${details.limitKind}, limit ${details.limit}` +
        `${details.pid !== undefined ? `, pid ${details.pid}` : ''}): ` +
        (details.code === 'QWEN_PTY_ACTIVE_LIMIT'
          ? // A refusal happens before anything exists: no termination tail. （起動拒否は何も存在しない段階で起きるので、終了に関する後半の文言は付けない。）
            'no free pty slot in this process; no pty was spawned'
          : `${details.acceptedBytes} bytes accepted` +
            '; the pty was terminated with an explicit failure instead of ' +
            'growing without bound' +
            (details.hasUndeliveredData
              ? '; undelivered input was discarded'
              : '')),
    );
    this.name = 'PtyLimitError';
    this.code = details.code;
    this.limitKind = details.limitKind;
    this.limit = details.limit;
    this.acceptedBytes = details.acceptedBytes;
    this.hasUndeliveredData = details.hasUndeliveredData;
  }
}

/** Process-wide budget shared by every BunPtyProcess in this process. （このプロセス内のすべての BunPtyProcess で共有するプロセス全体の予算。） */
export interface PtyBudgetLimits {
  maxActivePtys: number;
  totalPausedHoldBytes: number;
  totalWriteQueueBytes: number;
}

/**
 * The process-wide budget, shared by every pty this module spawns. Production
 * code never mutates it; tests and probes may adjust and restore the values
 * to exercise the process-level caps with small numbers.
 *
 * `maxActivePtys` leaves headroom over the web-terminal admission cap
 * (`MAX_CONCURRENT_WEB_TERMINALS` = 8): a full house of legitimate terminals
 * must not starve the shell tool's spawns. The byte totals are the real
 * process-wide memory ceilings: per-pty caps engage first while up to eight
 * ptys are admitted, and once more are, the shared total can engage — the
 * pty whose own growth reaches it is the one that parks its reads (hold) or
 * is terminated (write queue).
 *
 * 日本語
 * このモジュールが起動するすべての pty で共有する、プロセス全体の予算。本番コードは決して変更しない。
 * テストやプローブ（検証用スクリプト）は、小さな値でプロセス単位の上限を試すために値を調整して元に戻すことがある。
 *
 * `maxActivePtys` は Web ターミナルの受け入れ上限（`MAX_CONCURRENT_WEB_TERMINALS` = 8）より余裕を持たせている:
 * 正当なターミナルで満員になっても、シェルツールの起動が締め出されてはならないため。バイト数の合計は
 * 実際のプロセス全体のメモリ上限である: 8 個までの pty が受け入れられている間は pty ごとの上限が先に効き、
 * それ以上になると共有の合計が効きうる。自身の増加で合計に達した pty が、読み取りを駐車する（保持の場合）か、
 * 終了させられる（書き込みキューの場合）。
 */
export const processPtyBudget: PtyBudgetLimits = {
  maxActivePtys: 64,
  totalPausedHoldBytes: 32 * 1024 * 1024,
  totalWriteQueueBytes: 8 * 1024 * 1024,
};

// 【補足】プロセス全体の現在の使用量（モジュールスコープの可変状態）。各 BunPtyProcess が増減させる。
const budget = {
  activePtys: 0,
  pausedHoldBytes: 0,
  writeQueueBytes: 0,
};

export interface PtyBudgetStats {
  activePtys: number;
  pausedHoldBytes: number;
  writeQueueBytes: number;
}

/** Process-wide held/queued/admitted counters, for probes and tests. （プローブやテスト用の、プロセス全体の保持中／キュー中／受け入れ済みのカウンター。） */
export function getPtyBudgetStats(): PtyBudgetStats {
  return {
    activePtys: budget.activePtys,
    pausedHoldBytes: budget.pausedHoldBytes,
    writeQueueBytes: budget.writeQueueBytes,
  };
}

export interface BunPtyStats {
  paused: boolean;
  pausedBytes: number;
  pausedSegments: number;
  /** Reads are parked because the paused hold has no room left. （一時停止保持に空きがないため、読み取りが駐車されている。） */
  readParked: boolean;
  writeQueuedBytes: number;
  readInFlight: boolean;
  writeActive: boolean;
  resourceFailed: boolean;
  /** Native exit has been observed and is awaiting terminal-output drain. （ネイティブの終了は観測済みで、端末出力の排出を待っている。） */
  pendingNativeExit: boolean;
  nativeExitRecord: { exitCode: number; signal: number } | null;
}

// 【補足】@lydell/node-pty のネイティブアドオン（C++ で実装された .node ファイル）が公開する関数の型。
// fork は疑似端末を作って子プロセスを起動し、pid とマスター側のファイルディスクリプタ（fd）を返す。
type NativeAddon = {
  fork(
    file: string,
    args: string[],
    env: string[],
    cwd: string,
    cols: number,
    rows: number,
    uid: number,
    gid: number,
    useUtf8: boolean,
    helperPath: string,
    onexit: (code: number, signal: number) => void,
  ): { pid: number; fd: number; pty: string };
  resize(
    fd: number,
    cols: number,
    rows: number,
    xPixel: number,
    yPixel: number,
  ): void;
  process(fd: number, ptyName?: string): string;
};

const DEFAULT_FILE = 'sh';
const DEFAULT_NAME = 'xterm';
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
// Default messages to indicate PAUSE/RESUME for automatic flow control,
// matching @lydell/node-pty's Terminal: XOFF and XON.
// 日本語: 自動フロー制御で PAUSE/RESUME を示す既定のメッセージ。@lydell/node-pty の Terminal と同じく XOFF（Ctrl+S）と XON（Ctrl+Q）。
const FLOW_CONTROL_PAUSE = '\x13';
const FLOW_CONTROL_RESUME = '\x11';

// The master fd is opened non-blocking by the native fork, so an idle read
// fails with EAGAIN. Retries back off on this timer: idle CPU stays at one
// timer hop per tick while keystroke-echo latency stays in the low
// milliseconds. Available data never waits — a read that returned data
// chains straight into the next one.
//
// 日本語
// マスター fd はネイティブの fork でノンブロッキングとして開かれるので、アイドル時の読み取りは EAGAIN で失敗する。
// 再試行はこのタイマー間隔で待つ: アイドル時の CPU 消費はティックごとにタイマー 1 回分に抑えつつ、キー入力の
// エコー遅延は数ミリ秒程度に保つ。データがあるときは待たない — データを返した読み取りはすぐ次の読み取りに連鎖する。
const READ_RETRY_MS = 4;

// 【補足】1 回の fs.read で使う固定の読み取りバッファサイズ。
const READ_BUFFER_BYTES = 64 * 1024;

// Upper bound for trailing output after the native exit callback — the
// counterpart of the wrapper's 200ms socket-destroy timeout. Normally the
// pump sees EIO within milliseconds of the last slave closing; this only
// covers a pump that stays silent (e.g. a grandchild holding the pty open).
//
// 日本語
// ネイティブの終了コールバックの後に続く出力を待つ上限時間 — ラッパーの 200ms のソケット破棄タイムアウトに相当する。
// 通常は最後のスレーブが閉じてから数ミリ秒以内に汲み上げが EIO を受け取る。これは汲み上げが沈黙し続ける場合
// （例: 孫プロセスが pty を開いたまま保持している）だけを対象にする。
const EXIT_DRAIN_TIMEOUT_MS = 500;

// Bounded pause hold. While paused the pump keeps reading at full speed (see
// the header: reading is what makes exits of children with undrained output
// observable), so paused output accumulates in memory. The hold is capped —
// per-pty bytes and process-wide bytes. A full hold parks the pump until
// resume(), handing backpressure to the kernel: nothing is dropped, the
// child is not killed, and pause is never released automatically.
//
// 日本語
// 上限付きの一時停止保持。一時停止中も汲み上げは全速で読み続ける（ヘッダー参照: 読み取ることが、未読出力を残した
// 子の終了を観測可能にしている）ので、一時停止中の出力はメモリに蓄積される。保持量には pty ごととプロセス全体の
// バイト上限がある。保持領域が満杯になると resume() まで汲み上げを駐車し、背圧をカーネルに委ねる: 何も捨てず、
// 子も kill せず、一時停止が自動解除されることもない。
const DEFAULT_PAUSED_HOLD_BYTES = 4 * 1024 * 1024;
// 【補足】pty ごとの書き込みキュー上限の既定値（1 MiB）。web-terminal-registry.ts からも参照される。
export const DEFAULT_WRITE_QUEUE_BYTES = 1024 * 1024;
// Paused data is coalesced into fixed-size blocks instead of retaining one
// Buffer per read: pty read sizes vary wildly with the producer (bulk awk
// floods arrive as ~0.5 KB reads, a `yes` drip as ~40 byte reads), so
// per-chunk retention would let tiny reads multiply per-Buffer overhead past
// the byte budget. Fixed blocks keep real memory within the charged data
// bytes plus one partial block, whatever the child's write pattern is.
//
// 日本語
// 一時停止中のデータは、読み取りごとに Buffer を 1 つ保持するのではなく、固定サイズのブロックにまとめる。
// pty の読み取りサイズは出力側によって大きく変わる（awk の大量出力は ~0.5 KB 単位、`yes` の少量出力は ~40 バイト単位）
// ため、チャンクごとに保持すると、小さな読み取りが Buffer ごとのオーバーヘッドを増やしてバイト予算を超えてしまう。
// 固定ブロックなら、子の書き込みパターンにかかわらず、実メモリは計上したデータバイト数＋部分ブロック 1 つ分に収まる。
const PAUSED_HOLD_BLOCK_BYTES = 64 * 1024;

// A resource-limit termination gives the child process tree this long to exit
// on SIGTERM before SIGKILL finishes the job.
// 日本語: リソース上限による終了では、SIGKILL で片付ける前に、SIGTERM で終了するための猶予をこの時間だけ子プロセスツリーに与える。
const RESOURCE_KILL_GRACE_MS = 500;

interface LoadedNative {
  addon: NativeAddon;
  helperPath: string;
}

let cachedNative: LoadedNative | null = null;

// 【補足】プラットフォーム別パッケージ（例: @lydell/node-pty-darwin-arm64）の prebuilds ディレクトリから
// pty.node（ネイティブアドオン）と spawn-helper（macOS で必要な補助実行ファイル）を探して読み込み、キャッシュする。
// ESM では require が使えないため createRequire(import.meta.url) で CommonJS の require を作っている。
function loadNativeAddon(): LoadedNative {
  if (cachedNative) return cachedNative;
  if (process.platform === 'win32') {
    throw new Error(
      'the Bun PTY backend is POSIX-only; Windows is not supported yet',
    );
  }
  const require = createRequire(import.meta.url);
  const platformPackage = `@lydell/node-pty-${process.platform}-${process.arch}`;
  const platformIndex = require.resolve(platformPackage);
  const platformDir = path.dirname(path.dirname(platformIndex));
  const prebuildDir = path.join(
    platformDir,
    'prebuilds',
    `${process.platform}-${process.arch}`,
  );
  const helperPath = path.join(prebuildDir, 'spawn-helper');
  // Linux needs no spawn-helper, so only darwin must find one on disk.
  // Linux では spawn-helper は不要なので、ディスク上に存在を確認する必要があるのは darwin（macOS）だけ。
  if (process.platform === 'darwin' && !fs.existsSync(helperPath)) {
    throw new Error(`spawn-helper is missing next to ${platformPackage}`);
  }
  // The .node addon is loaded by path on purpose: the specifier is computed
  // per-platform and esbuild must keep it out of the bundle (getPty externals).
  // 日本語: .node アドオンは意図的にパスで読み込む。指定子はプラットフォームごとに計算され、esbuild はそれをバンドルから除外しなければならない（getPty の externals）。
  // eslint-disable-next-line no-restricted-syntax
  const addon = require(
    path.join(prebuildDir, 'pty.node'),
  ) as unknown as NativeAddon;
  if (typeof addon.fork !== 'function' || typeof addon.resize !== 'function') {
    throw new Error(`${platformPackage} does not expose the pty native API`);
  }
  cachedNative = { addon, helperPath };
  return cachedNative;
}

/** Mirrors the wrapper's `_sanitizeEnv`, applied when env === process.env. （ラッパーの `_sanitizeEnv` を写したもの。env === process.env のときに適用する。） */
// 【補足】親が tmux / screen 内で動いている場合などの端末固有の環境変数を消し、子のシェルが誤った端末情報
// （ウィンドウサイズや多重化ソフトの存在）を信じないようにする。
function sanitizeEnv(env: { [key: string]: string | undefined }): void {
  delete env['TMUX'];
  delete env['TMUX_PANE'];
  delete env['STY'];
  delete env['WINDOW'];
  delete env['WINDOWID'];
  delete env['TERMCAP'];
  delete env['COLUMNS'];
  delete env['LINES'];
}

// 【補足】環境変数オブジェクトをネイティブアドオンが求める "KEY=VALUE" 文字列の配列に変換する（undefined は除外）。
function parseEnv(env: { [key: string]: string | undefined }): string[] {
  const pairs: string[] = [];
  for (const key of Object.keys(env)) {
    const value = env[key];
    if (value === undefined) continue;
    pairs.push(`${key}=${value}`);
  }
  return pairs;
}

/**
 * Load (and cache) the pinned native addon, throwing when its platform
 * prebuild is absent or unloadable. `loadPty()` calls this so a backend it
 * reports as loaded is one `spawn()` can actually use.
 *
 * 日本語
 * バージョン固定のネイティブアドオンを読み込み（キャッシュし）、プラットフォーム用のビルド済みバイナリが存在しないか
 * 読み込めない場合は例外を投げる。`loadPty()` がこれを呼ぶので、読み込み済みと報告されたバックエンドは
 * 実際に `spawn()` で使えるものになる。
 */
export function loadAddon(): void {
  loadNativeAddon();
}

// 【補足】node-pty の spawn() と同じシグネチャで pty を起動する入口。
// 1. ネイティブアドオンを取得 2. 環境変数を準備（PWD / TERM を設定）3. 稼働数の上限を確認（超過なら
// QWEN_PTY_ACTIVE_LIMIT の PtyLimitError）4. スロットを確保して BunPtyProcess を生成（失敗時はスロットを返却）。
export function spawn(
  file?: string,
  args?: string[],
  options: BunPtyForkOptions = {},
): BunPtyProcess {
  const { addon, helperPath } = loadNativeAddon();
  const cwd = options.cwd || process.cwd();
  const env = { ...(options.env ?? process.env) };
  // The wrapper sanitizes whenever the resolved env IS process.env — an
  // explicit pass-through or the default when the caller omits the option.
  // 日本語: ラッパーは、解決後の env が process.env そのもの（明示的に渡された場合や、呼び出し側がオプションを省略した既定の場合）であれば常に無害化する。
  if (options.env === undefined || options.env === process.env) {
    sanitizeEnv(env);
  }
  const name = options.name || env['TERM'] || DEFAULT_NAME;
  env['PWD'] = cwd;
  env['TERM'] = name;
  const encoding = options.encoding === undefined ? 'utf8' : options.encoding;
  if (budget.activePtys + 1 > processPtyBudget.maxActivePtys) {
    throw new PtyLimitError({
      code: 'QWEN_PTY_ACTIVE_LIMIT',
      limitKind: 'active-pty-count',
      limit: processPtyBudget.maxActivePtys,
      acceptedBytes: 0,
      hasUndeliveredData: false,
    });
  }
  budget.activePtys += 1;
  try {
    return new BunPtyProcess(
      addon,
      helperPath,
      file || DEFAULT_FILE,
      args ?? [],
      options,
      cwd,
      env,
      encoding,
    );
  } catch (error) {
    budget.activePtys -= 1;
    throw error;
  }
}

// 【補足】起動済みの 1 つの pty を表すクラス。EventEmitter（Node のイベント発行の基底クラス、Java の
// Observer パターンに相当）を継承し、'error' イベントを発行する。データと終了は onData / onExit で購読する。
// 主な内部状態:
// - paused / pausedBlocks / pausedBytes / readParked: 一時停止保持
// - readInFlight / pumpActive / retryTimer: 出力の汲み上げ
// - writeQueue / writeQueuedBytes / writeActive: 書き込みキュー
// - exited / exitFired / pendingExit / nativeExitRecord: 終了処理
// - fdClosed / closePending / resourceFailed: 終端状態
export class BunPtyProcess extends EventEmitter {
  readonly pid: number;
  readonly handleFlowControl: boolean;

  private readonly addon: NativeAddon;
  private readonly fd: number;
  private readonly ptyName: string;
  private readonly file: string;
  private readonly decoder: StringDecoder | null;
  private readonly encoding: string | null;
  private readonly readBuffer = Buffer.alloc(READ_BUFFER_BYTES);
  private readonly limits: Required<BunPtyLimits>;
  private paused = false;
  private readonly pausedBlocks: Buffer[] = [];
  private pausedFill = 0;
  private pausedBytes = 0;
  private readParked = false;
  private pumpActive = false;
  private readInFlight = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly writeQueue: Array<{ buffer: Buffer; offset: number }> = [];
  private writeQueuedBytes = 0;
  private writeActive = false;
  private writeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private exited = false;
  private exitFired = false;
  private fdClosed = false;
  private closePending = false;
  private resourceFailed = false;
  private nativeExitRecord: { exitCode: number; signal: number } | null = null;
  private pendingExit: {
    exitCode: number;
    signal: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private readonly dataListeners = new Set<(data: string | Buffer) => void>();
  private readonly exitListeners = new Set<(e: BunPtyExitEvent) => void>();
  private readonly flowControlPauseValue: string;
  private readonly flowControlResumeValue: string;
  private colsValue: number;
  private rowsValue: number;

  constructor(
    addon: NativeAddon,
    helperPath: string,
    file: string,
    args: string[],
    options: BunPtyForkOptions,
    cwd: string,
    env: { [key: string]: string | undefined },
    encoding: string | null,
  ) {
    super();
    this.addon = addon;
    this.file = file;
    this.handleFlowControl = !!options.handleFlowControl;
    this.flowControlPauseValue = options.flowControlPause || FLOW_CONTROL_PAUSE;
    this.flowControlResumeValue =
      options.flowControlResume || FLOW_CONTROL_RESUME;
    this.colsValue = options.cols || DEFAULT_COLS;
    this.rowsValue = options.rows || DEFAULT_ROWS;
    this.limits = {
      pausedHoldBytes:
        options.limits?.pausedHoldBytes ?? DEFAULT_PAUSED_HOLD_BYTES,
      writeQueueBytes:
        options.limits?.writeQueueBytes ?? DEFAULT_WRITE_QUEUE_BYTES,
    };
    this.decoder =
      encoding === null ? null : new StringDecoder(encoding as BufferEncoding);
    this.encoding = encoding;

    // A native exit carries (code, signal) and the wrapper forwards both
    // unchanged into the exit event.
    // ネイティブの終了は (code, signal) を持ち、ラッパーは両方をそのまま exit イベントに渡す。
    const term = addon.fork(
      file,
      args,
      parseEnv(env),
      cwd,
      this.colsValue,
      this.rowsValue,
      options.uid ?? -1,
      options.gid ?? -1,
      encoding === 'utf8',
      helperPath,
      (exitCode: number, signal: number) => {
        this.handleNativeExit(exitCode, signal);
      },
    );
    this.pid = term.pid;
    this.fd = term.fd;
    this.ptyName = term.pty;
    // Pump from the start regardless of listeners: an unpumped fd would
    // never reach EIO, never close, and keep the runtime's loop alive.
    // 日本語: リスナーの有無にかかわらず最初から汲み上げる。汲み上げない fd は EIO に到達せず、閉じられず、ランタイムのイベントループを生かし続けてしまう。
    this.startPump();
  }

  get cols(): number {
    return this.colsValue;
  }

  get rows(): number {
    return this.rowsValue;
  }

  // 【補足】pty の前面で動いているプロセス名（例: vim, node）。macOS では補助プロセス名が返ることがあるのでファイル名で代替する。
  get process(): string {
    if (process.platform === 'darwin') {
      const title = this.addon.process(this.fd);
      return title !== 'kernel_task' && title !== 'spawn_helper'
        ? title
        : this.file;
    }
    return this.addon.process(this.fd, this.ptyName) || this.file;
  }

  /** Per-pty resource counters, for probes and tests. （プローブやテスト用の、pty ごとのリソースカウンター。） */
  get stats(): BunPtyStats {
    return {
      paused: this.paused,
      pausedBytes: this.pausedBytes,
      pausedSegments: this.pausedBlocks.length,
      readParked: this.readParked,
      writeQueuedBytes: this.writeQueuedBytes,
      readInFlight: this.readInFlight,
      writeActive: this.writeActive,
      resourceFailed: this.resourceFailed,
      pendingNativeExit: this.pendingExit !== null,
      nativeExitRecord: this.nativeExitRecord
        ? { ...this.nativeExitRecord }
        : null,
    };
  }

  // 【補足】出力リスナーを登録し、解除用の IDisposable を返す（node-pty と同じ API 形）。
  // アロー関数のプロパティにしているので、`pty.onData` を切り離して渡しても this が保たれる。
  readonly onData = (
    listener: (data: string | Buffer) => void,
  ): IDisposable => {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  };

  readonly onExit = (listener: (e: BunPtyExitEvent) => void): IDisposable => {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  };

  // 【補足】入力を書き込みキューに積む。フロー制御メッセージなら pause/resume に変換し、上限超過なら
  // pty ごと／プロセス全体の順に確認して terminateResourceFailure で終了させる。
  write(data: string | Buffer): void {
    if (this.handleFlowControl) {
      // PAUSE/RESUME messages are not forwarded to the pty.
      // PAUSE/RESUME のメッセージは pty には転送しない。
      if (data === this.flowControlPauseValue) {
        this.pause();
        return;
      }
      if (data === this.flowControlResumeValue) {
        this.resume();
        return;
      }
    }
    if (this.fdClosed || this.resourceFailed) return;
    const buffer =
      typeof data === 'string'
        ? Buffer.from(data, (this.encoding ?? undefined) as BufferEncoding)
        : data;
    if (buffer.byteLength === 0) return;
    // Input beyond the write budget is an explicit failure, not a silent
    // drop and not a fake backpressure acknowledgement: the pty is
    // terminated with a structured error.
    // 日本語: 書き込み予算を超えた入力は明示的な失敗とする。黙って捨てることも、偽りの背圧の受領応答を返すこともせず、構造化エラーで pty を終了させる。
    if (
      this.writeQueuedBytes + buffer.byteLength >
      this.limits.writeQueueBytes
    ) {
      this.terminateResourceFailure(
        new PtyLimitError({
          code: 'QWEN_PTY_WRITE_LIMIT',
          limitKind: 'write-queue-per-pty',
          limit: this.limits.writeQueueBytes,
          acceptedBytes: this.writeQueuedBytes,
          hasUndeliveredData: this.writeQueuedBytes > 0,
          pid: this.pid,
        }),
      );
      return;
    }
    if (
      budget.writeQueueBytes + buffer.byteLength >
      processPtyBudget.totalWriteQueueBytes
    ) {
      this.terminateResourceFailure(
        new PtyLimitError({
          code: 'QWEN_PTY_WRITE_LIMIT',
          limitKind: 'write-queue-process',
          limit: processPtyBudget.totalWriteQueueBytes,
          acceptedBytes: budget.writeQueueBytes,
          hasUndeliveredData: this.writeQueuedBytes > 0,
          pid: this.pid,
        }),
      );
      return;
    }
    this.writeQueuedBytes += buffer.byteLength;
    budget.writeQueueBytes += buffer.byteLength;
    this.writeQueue.push({ buffer, offset: 0 });
    this.drainWriteQueue();
  }

  resize(
    columns: number,
    rows: number,
    pixelSize?: { width: number; height: number },
  ): void {
    if (
      columns <= 0 ||
      rows <= 0 ||
      Number.isNaN(columns) ||
      Number.isNaN(rows) ||
      columns === Infinity ||
      rows === Infinity
    ) {
      throw new Error('resizing must be done using positive cols and rows');
    }
    // A terminated or closed pty has no window left to resize; write()
    // already treats this state as a no-op rather than an EBADF throw.
    // 日本語: 終了済み・クローズ済みの pty にはサイズ変更するウィンドウがない。write() もこの状態を EBADF を投げずに何もしない扱いにしている。
    if (this.fdClosed || this.resourceFailed) return;
    this.addon.resize(
      this.fd,
      columns,
      rows,
      pixelSize?.width ?? 0,
      pixelSize?.height ?? 0,
    );
    this.colsValue = columns;
    this.rowsValue = rows;
  }

  /** POSIX ptys have no internal ConPTY buffer; nothing to clear. （POSIX の pty には ConPTY のような内部バッファがないので、クリアするものはない。） */
  clear(): void {}

  kill(signal?: string): void {
    // Native exit already reaped the leader, or resource failure owns its
    // termination. A later caller must not signal a potentially reused pid.
    // 日本語: ネイティブの終了で先頭プロセスは既に回収済みか、リソース失敗の処理が終了を担っている。後から呼んだ側が、再利用されたかもしれない pid にシグナルを送ってはならない。
    if (this.exited || this.resourceFailed) return;
    try {
      process.kill(this.pid, signal || 'SIGHUP');
    } catch {
      // Already gone.
      // 既に存在しない。
    }
  }

  // 【補足】一時停止はフラグを立てるだけ。読み取りは続き、データは保持領域に溜まる（pump / holdPaused 参照）。
  pause(): void {
    this.paused = true;
  }

  // 【補足】保持していたブロックを順に emitData で送出し、予算を返却して汲み上げを再開する。
  resume(): void {
    if (!this.paused || this.resourceFailed) return;
    this.paused = false;
    const blocks = this.pausedBlocks.splice(0);
    const fill = this.pausedFill;
    this.pausedFill = 0;
    for (let i = 0; i < blocks.length; i += 1) {
      // A data listener that terminates this pty mid-replay must not keep
      // receiving the remaining held bytes after the structured error.
      // 日本語: 再送出の途中でデータリスナーがこの pty を終了させた場合、構造化エラーの後に残りの保持バイトを受け取り続けてはならない。
      if (this.resourceFailed) break;
      const block = blocks[i]!;
      this.emitData(i === blocks.length - 1 ? block.subarray(0, fill) : block);
    }
    // The replay is charged until the last chunk has been handed out: the
    // bytes leave the hold as they are delivered, not before.
    // 日本語: 最後のチャンクを渡し終えるまで再送出分は予算に計上したままにする。バイトは配送された時点で保持から離れるのであって、その前ではない。
    budget.pausedHoldBytes -= this.pausedBytes;
    this.pausedBytes = 0;
    this.pump();
  }

  private reportError(error: Error): void {
    // A consumer exception must not escape an I/O callback or prevent other
    // consumers from seeing the original structured error. rawListeners keeps
    // EventEmitter's once wrappers and their receiver intact.
    //
    // 日本語
    // 利用側の例外が I/O コールバックの外へ漏れたり、他の利用側が元の構造化エラーを見られなくなったりしてはならない。
    // rawListeners を使うと、EventEmitter の once ラッパーとその this（receiver）がそのまま保たれる。
    // 【補足】errorMonitor は 'error' リスナーより先に呼ばれる監視専用のシンボルイベント。通常の emit('error') だと
    // リスナーが無い場合に例外が投げられ、リスナーが例外を投げると後続が呼ばれないため、手動で 1 つずつ呼んでいる。
    for (const event of [errorMonitor, 'error'] as const) {
      const listeners = this.rawListeners(event);
      if (event === 'error' && listeners.length === 0) {
        try {
          // Same fallback as the @lydell/node-pty wrapper for unhandled errors.
          // 未処理エラーに対する @lydell/node-pty ラッパーと同じフォールバック（コンソールに出力）。
          // eslint-disable-next-line no-console
          console.error(error);
        } catch {
          // A failing diagnostic sink must not interrupt resource cleanup.
          // 診断の出力先が失敗しても、リソースの後始末を中断してはならない。
        }
      }
      for (const listener of listeners) {
        try {
          listener.call(this, error);
        } catch {
          // Keep notifying the remaining consumers; do not recursively emit.
          // 残りの利用側への通知を続ける。再帰的に emit はしない。
        }
      }
    }
  }

  // 【補足】汲み上げを開始する（二重開始を防止）。コンストラクターから呼ばれる。
  private startPump(): void {
    if (this.pumpActive || this.fdClosed) return;
    this.pumpActive = true;
    this.pump();
  }

  private pump(): void {
    // Reads keep going while paused: the native exit callback only fires
    // around master-fd read activity for children that leave output
    // undrained, so a paused pump would never learn about such an exit —
    // no onExit, an open master fd, and a host that cannot drain. Paused
    // data is held inside the bounded pause hold instead, and each paused
    // read asks for no more than the hold still has room for.
    // One read at a time: every read targets the shared this.readBuffer, so
    // a second overlapping read (e.g. resume() chaining straight into pump())
    // would have its callback observe the other read's bytes.
    //
    // 日本語
    // 一時停止中も読み取りは続ける: 未読の出力を残した子については、ネイティブの終了コールバックがマスター fd の
    // 読み取り時にしか発火しないので、汲み上げを止めるとそうした終了を検知できない — onExit が来ず、マスター fd は
    // 開いたままで、ホストは処理を完了できない。代わりに一時停止中のデータは上限付きの保持領域に保持し、一時停止中の
    // 各読み取りは保持領域の残り容量を超えない量だけ要求する。
    // 読み取りは一度に 1 つだけ: すべての読み取りが共有の this.readBuffer を対象とするので、重なった 2 つ目の読み取り
    // （例: resume() からそのまま pump() へ連鎖した場合）があると、そのコールバックがもう一方の読み取りのバイトを見てしまう。
    // 【補足】pump は「1 回読む → コールバックで次の pump を呼ぶ」という再帰的な非同期ループ。
    if (!this.pumpActive || this.fdClosed || this.readInFlight) return;
    let readLength = this.readBuffer.length;
    if (this.paused) {
      const room = Math.min(
        this.limits.pausedHoldBytes - this.pausedBytes,
        processPtyBudget.totalPausedHoldBytes - budget.pausedHoldBytes,
      );
      if (room <= 0) {
        // A full hold parks the pump instead of terminating the pty: the
        // kernel buffer fills and the child blocks on write, as it would
        // behind the wrapper's paused socket. resume() restarts the reads;
        // a pty parked by the shared total stays parked until then too.
        // 日本語: 保持領域が満杯なら pty を終了させずに汲み上げを駐車する。カーネルのバッファが埋まり、ラッパーの一時停止したソケットの背後と同様に子は write でブロックする。resume() で読み取りが再開される。共有の合計によって駐車された pty も、それまで駐車されたままになる。
        this.readParked = true;
        return;
      }
      readLength = Math.min(readLength, room);
    }
    this.readParked = false;
    this.readInFlight = true;
    fs.read(
      this.fd,
      this.readBuffer,
      0,
      readLength,
      null,
      (error, bytesRead) => {
        this.readInFlight = false;
        this.settleCloseAfterOp();
        if (!this.pumpActive) return;
        if (error) {
          if (error.code === 'EAGAIN') {
            this.schedulePumpRetry();
            return;
          }
          // EIO is the normal end of the terminal once the child exits and the
          // slave side closes; EBADF means the master was closed underneath us.
          // 日本語: EIO は子が終了してスレーブ側が閉じたときの正常な端末の終わり。EBADF は知らないうちにマスターが閉じられたことを意味する。
          this.endPump();
          return;
        }
        if (bytesRead === 0) {
          this.endPump();
          return;
        }
        const chunk = Buffer.from(this.readBuffer.subarray(0, bytesRead));
        // A failure terminated this pty while this read was in flight; the
        // fd is already closed, so the bytes must neither be delivered nor
        // re-charged to the (already released) hold budget.
        // 日本語: この読み取りの実行中に失敗によって pty が終了された。fd は既に閉じているので、このバイトは配送してはならず、（返却済みの）保持予算に再計上してもならない。
        if (this.resourceFailed) return;
        // A throwing error listener must not strand the pump: emitData
        // reports listener failures through reportError, whose 'error'
        // subscribers can themselves throw, and without the finally that
        // throw escapes this fs.read callback with no read outstanding and
        // no retry armed — output stalls and no exit is ever detected.
        //
        // 日本語
        // 例外を投げる error リスナーが汲み上げを立ち往生させてはならない: emitData はリスナーの失敗を reportError で報告し、
        // その 'error' 購読者自身が例外を投げることもある。finally がなければ、その例外は実行中の読み取りもリトライの
        // 予約もない状態でこの fs.read コールバックから漏れ出し、出力が止まって終了も検知されなくなる。
        try {
          if (this.paused) {
            this.holdPaused(chunk);
          } else {
            this.emitData(chunk);
          }
        } finally {
          this.pump();
        }
      },
    );
  }

  private holdPaused(chunk: Buffer): void {
    // The ledger stays in data bytes, and the hold copies chunks into fixed
    // blocks, so nothing bypasses the budget however small the reads are.
    // pump() sizes paused reads to the remaining room, so a chunk can only
    // overshoot a cap when its read was already in flight as pause() landed,
    // or when another pty's paused read landed against the shared total
    // first — by at most one read. It is held all the same: bytes already
    // taken from the master are never dropped.
    //
    // 日本語
    // 台帳はデータのバイト数で管理し、保持領域はチャンクを固定ブロックにコピーするので、読み取りがどれだけ小さくても
    // 予算を迂回するものはない。pump() は一時停止中の読み取りを残り容量に合わせるので、チャンクが上限を超えうるのは、
    // pause() が実行された時点で読み取りが既に実行中だった場合か、別の pty の一時停止中の読み取りが先に共有の合計に
    // 計上された場合だけで、超過は最大でも読み取り 1 回分。それでも保持する: マスターから取り出したバイトは決して捨てない。
    this.pausedBytes += chunk.byteLength;
    budget.pausedHoldBytes += chunk.byteLength;
    let src = chunk;
    while (src.byteLength > 0) {
      if (
        this.pausedBlocks.length === 0 ||
        this.pausedFill === PAUSED_HOLD_BLOCK_BYTES
      ) {
        this.pausedBlocks.push(Buffer.alloc(PAUSED_HOLD_BLOCK_BYTES));
        this.pausedFill = 0;
      }
      const block = this.pausedBlocks[this.pausedBlocks.length - 1]!;
      const take = Math.min(
        PAUSED_HOLD_BLOCK_BYTES - this.pausedFill,
        src.byteLength,
      );
      src.copy(block, this.pausedFill);
      this.pausedFill += take;
      src = src.subarray(take);
    }
  }

  // 【補足】保持中のデータを破棄し、計上していたバイト数をプロセス全体の予算から差し引く。
  private discardPausedHold(): void {
    this.pausedBlocks.length = 0;
    this.pausedFill = 0;
    if (this.pausedBytes !== 0) {
      budget.pausedHoldBytes -= this.pausedBytes;
      this.pausedBytes = 0;
    }
  }

  // 【補足】未書き込みの入力を破棄し、予算を返却する。
  private clearWriteQueue(): void {
    this.writeQueue.length = 0;
    if (this.writeQueuedBytes !== 0) {
      budget.writeQueueBytes -= this.writeQueuedBytes;
      this.writeQueuedBytes = 0;
    }
  }

  private scheduleWriteRetry(): void {
    if (this.writeRetryTimer) return;
    this.writeRetryTimer = setTimeout(() => {
      this.writeRetryTimer = null;
      if (!this.resourceFailed && !this.fdClosed) this.drainWriteQueue();
    }, READ_RETRY_MS);
  }

  private schedulePumpRetry(): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.pump();
    }, READ_RETRY_MS);
  }

  // 【補足】汲み上げの終了（EIO / EBADF など EAGAIN 以外の読み取りエラー、0 バイト読み取り、または終了待ちのタイムアウト）時の後始末。
  // タイマー停止 → 保持破棄 → 書き込みキュー破棄 → fd クローズ → 残り出力と保留中の終了イベントの送出。
  private endPump(): void {
    this.pumpActive = false;
    this.readParked = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.writeRetryTimer) {
      clearTimeout(this.writeRetryTimer);
      this.writeRetryTimer = null;
    }
    // The wrapper's paused ReadStream loses its buffered data when the
    // socket is destroyed on exit; the pause hold is discarded for parity —
    // resume() after exit replays nothing.
    // 日本語: ラッパーの一時停止した ReadStream は、終了時にソケットが破棄されるとバッファ内のデータを失う。同等の挙動にするため保持領域を破棄する — 終了後の resume() は何も再送出しない。
    this.discardPausedHold();
    // Pending input can no longer reach a child that is gone.
    // 保留中の入力は、既にいない子にはもう届かない。
    this.clearWriteQueue();
    this.closeFd();
    this.finishOutput();
  }

  /**
   * Explicit resource-failure termination (write queue exhausted). Runs
   * once: stops the pump and every timer, discards the hold and the queued
   * writes with their budget releases, terminates the child process tree by
   * real ownership, closes the master fd, ends every drain path, and only
   * then reports the structured error as the product-visible terminal event.
   * Never gated on `paused` — a paused pty is terminated the same way,
   * without auto-resuming or replaying anything — and never fires `onExit`:
   * the exit event stays reserved for real native exits, and the error
   * terminal state is what consumers converge on.
   *
   * 日本語
   * 明示的なリソース失敗による終了（書き込みキューの枯渇）。一度だけ実行される: 汲み上げとすべてのタイマーを止め、
   * 保持領域とキュー中の書き込みを予算の返却とともに破棄し、実際の所有関係に基づいて子プロセスツリーを終了させ、
   * マスター fd を閉じ、すべての出力処理経路を終え、最後に構造化エラーを製品上で観測できる終端イベントとして報告する。
   * `paused` の状態に左右されない — 一時停止中の pty も、自動 resume や再送出なしに同じ方法で終了させる —
   * そして `onExit` は発火しない: exit イベントは本物のネイティブ終了専用にとっておき、利用側はエラーの終端状態に収束する。
   */
  private terminateResourceFailure(error: PtyLimitError): void {
    if (this.resourceFailed) return;
    this.resourceFailed = true;
    this.pumpActive = false;
    this.readParked = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.writeRetryTimer) {
      clearTimeout(this.writeRetryTimer);
      this.writeRetryTimer = null;
    }
    if (this.pendingExit) {
      // The native exit was already observed and reaped — waitpid fired and
      // only the trailing-output drain was still pending — so there is no
      // live leader to signal (the pid may already be recycled). Deliver the
      // parked real exit alongside the structured failure instead of
      // discarding it into diagnostics-only, and skip the signal volley.
      //
      // 日本語
      // ネイティブの終了は既に観測・回収済み（waitpid が発火し、残り出力の排出だけが保留されていた）なので、
      // シグナルを送るべき生存中の先頭プロセスはない（pid は既に再利用されているかもしれない）。駐車していた本物の終了を
      // 診断専用として捨てるのではなく、構造化された失敗と一緒に届け、シグナルの一斉送信は省略する。
      const { exitCode, signal } = this.pendingExit;
      clearTimeout(this.pendingExit.timer);
      this.nativeExitRecord = { exitCode, signal };
      this.pendingExit = null;
      this.discardPausedHold();
      this.clearWriteQueue();
      this.closeFd();
      this.finishOutput();
      // Failure first: consumers settle once per session, and the exit
      // listener detaches the failure listener before it can run.
      // 日本語: 失敗を先に通知する。利用側はセッションごとに一度だけ確定し、exit リスナーは失敗リスナーが実行される前にそれを取り外してしまうため。
      try {
        this.reportError(error);
      } finally {
        this.fireExit(exitCode, signal);
      }
      return;
    }
    this.discardPausedHold();
    this.clearWriteQueue();
    // Signal what the pty owns, not only the leader's process group: an
    // interactive shell runs each foreground job in its own group, so a job
    // that ignores SIGTERM would outlive both passes. The tree is listed
    // while the leader is unreaped, so its session and tty still name it.
    //
    // 日本語
    // 先頭プロセスのプロセスグループだけでなく、pty が所有するものにシグナルを送る: 対話シェルはフォアグラウンドの
    // ジョブをそれぞれ別のグループで動かすので、SIGTERM を無視するジョブは両方の送信を生き延びてしまう。ツリーは
    // 先頭プロセスが未回収のうちに列挙するので、そのセッションと tty はまだ先頭プロセスを指している。
    // 【補足】process.kill(-pid, sig) のように負の pid を渡すと、プロセスグループ全体にシグナルを送る（POSIX の慣例）。
    const tree = collectPtyProcessTree(this.pid);
    const signalTree = (sig: NodeJS.Signals, owned: PtyProcessTree): void => {
      if (!this.exited) {
        try {
          process.kill(-this.pid, sig);
        } catch {
          // Process group already gone.
          // プロセスグループは既に存在しない。
        }
      }
      for (const pid of owned.pids) {
        // A reaped leader's pid may already belong to another process.
        // 回収済みの先頭プロセスの pid は、既に別のプロセスのものになっているかもしれない。
        if (pid === this.pid && this.exited) continue;
        try {
          process.kill(pid, sig);
        } catch {
          // Already gone.
          // 既に存在しない。
        }
      }
    };
    signalTree('SIGTERM', tree);
    // Unref'd: the SIGKILL is a safety net for children that ignore SIGTERM.
    // If the host drains earlier, SIGTERM already did the job; keeping the
    // loop alive for the grace period would only delay it. The tree is
    // listed again for it: members forked during the grace period, and jobs
    // the session still holds after its leader died, are found by scope;
    // earlier members are kept only while they are still the same process.
    //
    // 日本語
    // unref 済み: SIGKILL は SIGTERM を無視する子のための安全網。ホストがそれより早く処理を終えるなら SIGTERM で
    // 既に片付いており、猶予期間のためにイベントループを生かし続けても遅らせるだけである。SIGKILL のためにツリーを
    // 再度列挙する: 猶予期間中に fork されたメンバーや、先頭プロセスが死んだ後もセッションが保持しているジョブは
    // スコープによって見つかる。それ以前のメンバーは、まだ同じプロセスである間だけ対象に残す。
    // 【補足】timer.unref() はそのタイマーだけではプロセスを終了待ちさせない（Node が終了可能になる）設定。
    setTimeout(
      () =>
        signalTree(
          'SIGKILL',
          collectPtyProcessTree(this.pid, tree, this.exited),
        ),
      RESOURCE_KILL_GRACE_MS,
    ).unref();
    this.closeFd();
    this.reportError(error);
  }

  // 【補足】書き込みキューの先頭から非同期の fs.write で 1 つずつ書き込む。部分書き込みなら offset を進めて続きを書き、
  // 書き終えたらキューから外して予算を返却し、次へ進む。EAGAIN（子が stdin を読んでいない）はタイマーで再試行。
  private drainWriteQueue(): void {
    if (this.writeActive) return;
    const task = this.writeQueue[0];
    if (!task) return;
    this.writeActive = true;
    fs.write(this.fd, task.buffer, task.offset, (error, written) => {
      this.writeActive = false;
      this.settleCloseAfterOp();
      if (error) {
        if (error.code === 'EAGAIN') {
          // Same bounded-cadence retry as the read side: a bare
          // setImmediate turns a child that stops draining stdin into a
          // hot write spin on the event loop every other pty shares.
          // 日本語: 読み取り側と同じ一定間隔の再試行。素の setImmediate だと、stdin を読まなくなった子が、他のすべての pty が共有するイベントループ上で書き込みの空回り（ビジーループ）を引き起こしてしまう。
          this.scheduleWriteRetry();
          return;
        }
        this.clearWriteQueue();
        if (!this.resourceFailed && !this.fdClosed) {
          // EIO/EBADF on a write is the expected teardown race — the child
          // is gone and the pump's read side ends the session — so it is not
          // reported, matching the wrapper's swallowed EIO. Any other failure
          // keeps its errno `code`: every downstream classifier
          // (isExpectedPtyRaceError, getPtyLimitMessage) keys on it.
          //
          // 日本語
          // 書き込み時の EIO/EBADF は想定内の後始末時の競合 — 子は既にいなくなり、汲み上げの読み取り側がセッションを終える —
          // なので報告しない。ラッパーが EIO を握りつぶすのと同じ。それ以外の失敗は errno の `code` を保持する: 後段の
          // すべての分類器（isExpectedPtyRaceError, getPtyLimitMessage）がそれをキーにしているため。
          if (error.code !== 'EIO' && error.code !== 'EBADF') {
            this.reportError(
              Object.assign(
                new Error(`pty write failed: ${getErrorMessage(error)}`),
                { code: error.code },
              ),
            );
          }
        }
        return;
      }
      task.offset += written ?? 0;
      if (task.offset < task.buffer.byteLength) {
        if (!this.resourceFailed && !this.fdClosed) this.drainWriteQueue();
        return;
      }
      if (this.writeQueue[0] === task) {
        this.writeQueue.shift();
        this.writeQueuedBytes -= task.buffer.byteLength;
        budget.writeQueueBytes -= task.buffer.byteLength;
      }
      if (!this.resourceFailed && !this.fdClosed) this.drainWriteQueue();
    });
  }

  // 【補足】出力をリスナーに配送する。encoding 指定時は StringDecoder でマルチバイト文字の分断を考慮して文字列化する
  // （チャンク境界で切れた UTF-8 の途中バイトは次回まで持ち越される）。リスナーの例外は reportListenerError へ。
  private emitData(chunk: Buffer): void {
    const payload: string | Buffer = this.decoder
      ? this.decoder.write(chunk)
      : chunk;
    if (payload.length === 0) return;
    for (const listener of [...this.dataListeners]) {
      try {
        listener(payload);
      } catch (error) {
        this.reportListenerError('data', error);
      }
    }
  }

  private reportListenerError(kind: 'data' | 'exit', error: unknown): void {
    try {
      this.reportError(
        new Error(`pty ${kind} listener threw: ${getErrorMessage(error)}`),
      );
    } catch {
      // An error subscriber (or the fallback sink) can itself throw. It must
      // not interrupt delivery, pause-ledger refunds, or real exit cleanup.
      // 日本語: error の購読者（またはフォールバックの出力先）自体が例外を投げることがある。それが配送・一時停止台帳の返却・本物の終了の後始末を中断してはならない。
    }
  }

  // 【補足】ネイティブアドオンから子プロセスの終了が通知されたときの処理。
  // - リソース失敗後なら記録のみ。
  // - 汲み上げが終わっていれば即座に後始末して onExit を発火。
  // - 汲み上げ中なら、残り出力を排出し終える（EIO）まで終了を保留し、最大 EXIT_DRAIN_TIMEOUT_MS 待つ。
  private handleNativeExit(exitCode: number, signal: number): void {
    if (this.exited) return;
    this.exited = true;
    if (this.resourceFailed) {
      // The failure already converged this pty's product state. A native
      // callback racing the termination is recorded for diagnostics only —
      // never delivered as a second terminal event, never faked into an
      // exit code.
      // 日本語: 失敗の処理が既にこの pty の製品上の状態を確定させている。終了処理と競合したネイティブのコールバックは診断用に記録するだけ — 2 つ目の終端イベントとして配送することも、終了コードに偽装することもしない。
      this.nativeExitRecord = { exitCode, signal };
      return;
    }
    if (!this.pumpActive) {
      // No pump left to drain: still close the fd and flush the decoder so
      // every exit path ends with the same cleanup (and no leaked master fd).
      // 日本語: 排出する汲み上げが残っていない。それでも fd を閉じデコーダーをフラッシュして、すべての終了経路が同じ後始末で終わる（マスター fd も漏れない）ようにする。
      this.closeFd();
      this.finishOutput();
      this.fireExit(exitCode, signal);
      return;
    }
    // Park the exit until the pump has delivered the trailing output and
    // reached EIO (which runs the full endPump cleanup). The fallback below
    // is kept intentionally ref'd: exit delivery must not depend on a timer
    // the runtime is free to drop, and its endPump closes the fd and stops
    // the retry timer so a host blocked on this pty can still drain when the
    // pump stays silent (e.g. a grandchild holding the slave open).
    //
    // 日本語
    // 汲み上げが残り出力を届けて EIO に到達する（そこで endPump の完全な後始末が走る）まで終了を保留する。下のフォールバック
    // タイマーは意図的に ref したままにする: 終了の配送が、ランタイムが自由に捨ててよいタイマーに依存してはならないため。
    // その endPump が fd を閉じリトライタイマーを止めるので、汲み上げが沈黙し続ける場合（例: 孫プロセスがスレーブを
    // 開いたまま保持）でも、この pty を待っているホストは処理を完了できる。
    const timer = setTimeout(() => {
      this.pendingExit = null;
      this.endPump();
      this.fireExit(exitCode, signal);
    }, EXIT_DRAIN_TIMEOUT_MS);
    this.pendingExit = { exitCode, signal, timer };
  }

  // 【補足】デコーダーに残った末尾のバイトを送出し（一時停止中は除く）、保留中の終了があれば onExit を発火する。
  private finishOutput(): void {
    const tail = this.paused ? null : this.decoder?.end();
    if (tail) {
      this.emitData(Buffer.from(tail));
    }
    const pending = this.pendingExit;
    if (pending) {
      this.pendingExit = null;
      clearTimeout(pending.timer);
      this.fireExit(pending.exitCode, pending.signal);
    }
  }

  private fireExit(exitCode: number, signal?: number): void {
    if (this.exitFired) return;
    this.exitFired = true;
    for (const listener of [...this.exitListeners]) {
      try {
        listener({ exitCode, signal });
      } catch (error) {
        // A throwing exit listener must not break the others.
        // 例外を投げる exit リスナーが他のリスナーを妨げてはならない。
        this.reportListenerError('exit', error);
      }
    }
  }

  private closeFd(): void {
    if (this.fdClosed) return;
    this.fdClosed = true;
    // The admission slot is released now, not at the real close: a deferred
    // close must not hold one of the process-wide slots for the extra window.
    // 日本語: 受け入れスロットは実際の close 時ではなく、この時点で返却する。遅延した close が、その追加の期間までプロセス全体のスロットを 1 つ占有してはならない。
    budget.activePtys -= 1;
    // Never close while a libuv read or write still owns the fd: POSIX hands
    // the freed number to the next open(), and the outstanding op would then
    // hit a recycled descriptor — a queued write would inject this session's
    // input into an unrelated one. The last settling callback performs the
    // close. No new op can be dispatched in between: pump() is gated on
    // fdClosed, write() returns early on it, and every closeFd() caller
    // cleared the write queue first.
    //
    // 日本語
    // libuv の読み取りや書き込みがまだ fd を使っている間は決して閉じない: POSIX は解放された番号を次の open() に渡すので、
    // 実行中の操作は再利用された記述子に当たってしまう — キュー中の書き込みがこのセッションの入力を無関係なセッションに
    // 注入してしまう。最後に完了したコールバックが close を行う（settleCloseAfterOp）。その間に新しい操作が発行されることは
    // ない: pump() は fdClosed で止まり、write() はそれで早期リターンし、closeFd() を呼ぶすべての箇所は先に書き込みキューを
    // 空にしている。
    if (this.readInFlight || this.writeActive) {
      this.closePending = true;
      return;
    }
    this.closeFdNow();
  }

  private closeFdNow(): void {
    try {
      fs.closeSync(this.fd);
    } catch {
      // Already closed.
      // 既に閉じている。
    }
  }

  // 【補足】読み取り／書き込みのコールバック完了時に呼ばれ、保留中の close があれば実行する。
  private settleCloseAfterOp(): void {
    if (this.closePending && !this.readInFlight && !this.writeActive) {
      this.closePending = false;
      this.closeFdNow();
    }
  }
}
