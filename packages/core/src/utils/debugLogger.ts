/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import util from 'node:util';
import { Storage } from '../config/storage.js';
import { updateSymlink } from './symlink.js';
import {
  getTraceContext,
  type TraceContext,
} from '../telemetry/trace-context.js';
import { sessionIdContext } from './sessionIdContext.js';

// 【補足】このファイルの役割: セッションごとのデバッグログファイル
// （<ランタイムベースディレクトリ>/debug/<sessionId>.txt）への書き込みを担うロガー。
// - createDebugLogger(tag) でタグ付きロガーを作り、コードベース全体（600 ファイル以上）から使われる。
// - 書き込み先セッションは AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ仕組み。Java の
//   ThreadLocal に近いが、スレッドではなく async 呼び出しの連鎖単位）で解決するため、1 プロセスで
//   複数セッションを扱うデーモン（qwen serve / ACP）でもログが混ざらない。
// - 書き込みは非同期の撃ちっぱなし（fire-and-forget）で、失敗しても例外を投げずフラグを立てるだけ。
// - `latest` シンボリックリンクを常に最新の書き込み先ログファイルに向け直す。
// 主な関連箇所: packages/core/src/config/config.ts（setDebugLogSession）、
// packages/cli/src/ui/components/DebugModeNotification.tsx（isDebugLoggingDegraded）、
// packages/cli/src/serve/routes/session.ts（runWithoutDebugLogSession）。

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

// 【補足】ログの書き込み先を決めるセッション。Config クラスがこのインターフェースを満たす
// （構造的型付けなので implements 宣言がなくても getSessionId を持てば代入できる）。
export interface DebugLogSession {
  getSessionId: () => string;
}

// 【補足】createDebugLogger が返すロガーの型。console.log と同様に任意個の引数を受け取る。
export interface DebugLogger {
  isEnabled: () => boolean;
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  /**
   * Best-effort WARN that reports whether this particular write reached the
   * debug log file. Optional so logger mocks that only implement the base
   * methods keep working.
   *
   * 日本語
   * ベストエフォートの WARN 出力で、この書き込みがデバッグログファイルに届いたかどうかを
   * コールバックで報告する。基本メソッドだけを実装したロガーのモックが引き続き動くよう、
   * 省略可能（optional）にしている。
   */
  warnWithDelivery?: (
    onDelivery: (delivered: boolean) => void,
    ...args: unknown[]
  ) => void;
}

// 【補足】以下はモジュールスコープのプロセス全体の状態（Java の static フィールドに相当）。
// - ensureDebugDirPromise / ensuredDebugDirPath: debug ディレクトリ作成（mkdir）を 1 回にまとめるためのキャッシュ。
// - hasWriteFailure: 一度でも書き込みに失敗したか（UI の「劣化モード」表示に使う）。
// - globalSession: setDebugLogSession で設定されるプロセス全体の既定セッション。
// - lastAliasedKey / aliasGeneration / aliasFailureStreak / aliasChain: `latest` リンク更新の
//   重複排除・世代管理・連続失敗回数・直列化用の Promise チェーン。
// - sessionContext: 非同期コンテキストに紐づくセッション。false は「ログ出力を抑止」を意味する。
let ensureDebugDirPromise: Promise<void> | null = null;
let ensuredDebugDirPath: string | null = null;
let hasWriteFailure = false;
let globalSession: DebugLogSession | null = null;
let lastAliasedKey: string | null = null;
let aliasGeneration = 0;
let aliasFailureStreak = 0;
let aliasChain: Promise<void> = Promise.resolve();
const sessionContext = new AsyncLocalStorage<DebugLogSession | false>();

// 【補足】環境変数 QWEN_DEBUG_LOG_FILE でファイル出力の有効／無効を判定する。
// 未設定なら無効、"0" "false" "off" "no"（大小文字・前後空白は無視）なら無効、それ以外は有効。
// デバッグモード時は packages/cli/src/config/config.ts が未設定の場合に '1' を設定する。
export function isDebugLogFileEnabled(): boolean {
  const value = process.env['QWEN_DEBUG_LOG_FILE'];
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return !['', '0', 'false', 'off', 'no'].includes(normalized);
}

// 【補足】現在の書き込み先セッションを解決する（優先順位は createDebugLogger の説明を参照）。
// null を返した場合、そのログは出力されない。
function getActiveSession(): DebugLogSession | null {
  const contextSession = sessionContext.getStore();
  if (contextSession === false) return null;
  if (contextSession) return contextSession;

  // In daemon/ACP mode one process hosts many concurrent sessions. The async
  // context already carries the owning session ID via sessionIdContext, so
  // prefer it over the process-wide session set by Config creation. Without
  // this, creating a Config for session B would redirect logs belonging to
  // session A's in-flight work into session B's debug log file.
  //
  // 日本語
  // デーモン／ACP モードでは 1 プロセスが多数のセッションを同時にホストする。非同期コンテキストは
  // sessionIdContext 経由で所有セッションの ID をすでに保持しているので、Config 生成時に設定される
  // プロセス全体のセッションよりそちらを優先する。これがないと、セッション B 用の Config を作った
  // 時点で、セッション A の処理中の作業のログがセッション B のデバッグログファイルに流れ込んでしまう。
  const sessionId = sessionIdContext.getStore();
  if (sessionId) {
    return { getSessionId: () => sessionId };
  }

  return globalSession;
}

// 【補足】現在のセッションのデバッグログファイルのパスを返す（セッションがなければ null）。
// `getActiveSession()?.getSessionId()` はオプショナルチェーンで、null なら undefined になる。
export function getActiveDebugSessionLogPath(): string | null {
  const activeSessionId = getActiveSession()?.getSessionId();
  return activeSessionId === undefined
    ? null
    : Storage.getDebugLogPath(activeSessionId);
}

// 【補足】debug ディレクトリを（再帰的に）作成する。同じパスなら作成中／作成済みの Promise を使い回し、
// 毎回 mkdir を発行しないようにしている。ランタイムのベースディレクトリが変わった場合は作り直す。
// 失敗時は例外を投げず hasWriteFailure を立て、キャッシュを捨てて次回に再試行させる。
function ensureDebugDirExists(): Promise<void> {
  const debugDirPath = Storage.getGlobalDebugDir();
  if (!ensureDebugDirPromise || ensuredDebugDirPath !== debugDirPath) {
    ensuredDebugDirPath = debugDirPath;
    ensureDebugDirPromise = fs
      .mkdir(debugDirPath, { recursive: true })
      .then(() => undefined)
      .catch(() => {
        hasWriteFailure = true;
        ensureDebugDirPromise = null;
        ensuredDebugDirPath = null;
      });
  }
  return ensureDebugDirPromise ?? Promise.resolve();
}

// 【補足】ログ引数を 1 行の文字列にする。Error はスタックトレース、文字列はそのまま、
// それ以外のオブジェクトは util.inspect（console.log と同じ整形）で文字列化し、スペースで連結する。
function formatArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (arg instanceof Error) {
        return arg.stack ?? `${arg.name}: ${arg.message}`;
      }
      return arg;
    })
    .map((arg) => (typeof arg === 'string' ? arg : util.inspect(arg)))
    .join(' ');
}

/**
 * Builds a log line in the format:
 * `2026-01-23T06:58:02.011Z [DEBUG] [TAG] [trace_id=xxx span_id=yyy] message`
 *
 * Tag and trace context are optional.
 *
 * 日本語
 * 次の形式のログ行を組み立てる:
 * `2026-01-23T06:58:02.011Z [DEBUG] [TAG] [trace_id=xxx span_id=yyy] message`
 *
 * タグとトレースコンテキスト（OpenTelemetry のトレース ID / スパン ID）は省略可能。
 */
function buildLogLine(
  level: LogLevel,
  message: string,
  tag?: string,
  traceCtx?: TraceContext | null,
): string {
  const timestamp = new Date().toISOString();
  const tagPart = tag ? ` [${tag}]` : '';
  const tracePart = traceCtx
    ? ` [trace_id=${traceCtx.traceId} span_id=${traceCtx.spanId}]`
    : '';
  return `${timestamp} [${level}]${tagPart}${tracePart} ${message}\n`;
}

// 【補足】1 行分のログを指定セッションのログファイルへ非同期に追記する。
// onDelivery が渡されていれば、書き込み成功／失敗（または無効化で書かなかった）を一度だけ通知する。
// 呼び出し元は待たない（戻り値は void）ので、ログ出力が本処理を遅らせることはない。
function writeLog(
  session: DebugLogSession,
  level: LogLevel,
  tag: string | undefined,
  args: unknown[],
  onDelivery?: (delivered: boolean) => void,
): void {
  if (!isDebugLogFileEnabled()) {
    onDelivery?.(false);
    return;
  }

  const sessionId = session.getSessionId();
  const logFilePath = Storage.getDebugLogPath(sessionId);
  const message = formatArgs(args);
  const traceCtx = getTraceContext();
  const line = buildLogLine(level, message, tag, traceCtx);

  // In a multi-session daemon the active session can change between writes.
  // Keep the `latest` alias pointed at the file that is actually receiving
  // logs right now, not just the last Config that was constructed.
  //
  // 日本語
  // 複数セッションを扱うデーモンでは、書き込みごとにアクティブなセッションが変わりうる。
  // `latest` エイリアスは、最後に生成された Config ではなく、いま実際にログを受け取っている
  // ファイルを指すように保つ。
  updateLatestDebugLogAlias(sessionId);

  // 【補足】onDelivery を二重に呼ばないためのガード（成功・失敗のどちらか一度だけ通知）。
  let reportedDelivery = false;
  const reportDelivery = (delivered: boolean) => {
    if (reportedDelivery) return;
    reportedDelivery = true;
    onDelivery?.(delivered);
  };

  void ensureDebugDirExists()
    // Debug logs are best-effort diagnostic output: 1050+ call sites,
    // default-enabled, fire-and-forget. Per-line fsync would force
    // continuous I/O pressure / SSD wear without user benefit — losing
    // the last few hundred ms of debug output on crash is acceptable
    // and the module already tracks `hasWriteFailure` for the
    // degraded-mode UI. Kernel page-cache flush is sufficient here.
    // (JSONL session writes via writeLine/writeLineSync DO use
    // flush:true — those are the actual closure target.)
    //
    // 日本語
    // デバッグログはベストエフォートの診断出力である（呼び出し箇所は 1050 以上、既定で有効、
    // 撃ちっぱなし）。1 行ごとに fsync すると、ユーザーに利点がないまま継続的な I/O 負荷や
    // SSD の摩耗を招く。クラッシュ時に最後の数百ミリ秒分のデバッグ出力を失うのは許容範囲で、
    // このモジュールは劣化モード UI 用に `hasWriteFailure` をすでに追跡している。ここでは
    // カーネルのページキャッシュからのフラッシュで十分。
    // （writeLine/writeLineSync による JSONL のセッション書き込みは flush:true を使っており、
    // 確実な永続化が必要なのはそちらの方である。）
    // 【補足】`void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告を抑える）。
    .then(() => fs.appendFile(logFilePath, line, 'utf8'))
    .then(
      () => reportDelivery(true),
      () => {
        hasWriteFailure = true;
        reportDelivery(false);
      },
    )
    // A throwing delivery observer is not a failed filesystem append.
    // 配信通知のコールバックが例外を投げても、それはファイル追記の失敗ではない（ので握りつぶす）。
    // 【補足】上の .then(成功, 失敗) の第 2 引数は appendFile の失敗だけを受けるので、
    // reportDelivery 内の例外はここで捕捉され、hasWriteFailure は立たない。
    .catch(() => {});
}

/**
 * Returns true if any debug log write has failed.
 * Used by the UI to show a degraded mode notice on startup.
 *
 * 日本語
 * デバッグログの書き込みが一度でも失敗していれば true を返す。
 * UI が起動時に劣化モード（degraded mode）の通知を表示するのに使う
 * （packages/cli/src/ui/components/DebugModeNotification.tsx、packages/cli/src/llm.tsx）。
 */
export function isDebugLoggingDegraded(): boolean {
  return hasWriteFailure;
}

/**
 * Resets the write failure tracking state.
 * Primarily useful for testing.
 *
 * 日本語
 * 書き込み失敗の追跡状態をリセットする。
 * 主にテスト用。
 * 【補足】aliasGeneration を進めることで、実行中の古い alias 更新処理が状態を書き換えないようにする。
 */
export function resetDebugLoggingState(): void {
  hasWriteFailure = false;
  ensureDebugDirPromise = null;
  ensuredDebugDirPath = null;
  lastAliasedKey = null;
  aliasGeneration += 1;
  aliasFailureStreak = 0;
  aliasChain = Promise.resolve();
}

// 【補足】debug ディレクトリ内に作る「最新ログ」へのシンボリックリンク名と、
// セッション ID として受け付ける UUID 形式。UUID 以外の ID ではリンクを更新しない。
const DEBUG_LATEST_ALIAS = 'latest';
const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// After this many consecutive alias-update failures the dedup marker stays
// sticky (one attempt per session change, the pre-retry behavior) instead of
// retrying on every write — bounds the cost on hosts where symlinks always
// fail. A single success resets the streak.
//
// 日本語
// エイリアス更新がこの回数連続で失敗したら、重複排除マーカーを固定したままにし
// （セッションが変わるたびに 1 回だけ試す、リトライ導入前の挙動）、書き込みごとの再試行をやめる。
// シンボリックリンクが常に失敗する環境でのコストを抑えるため。1 回でも成功すれば連続失敗数はリセットされる。
const MAX_CONSECUTIVE_ALIAS_FAILURES = 3;

// 【補足】`latest` リンクを指定セッションのログファイルへ向け直し、実際に正しい相対パスを
// 指しているかを readlink で確認して true/false を返す。fallbackCopy: false なので、
// シンボリックリンクが作れない環境でもファイルのコピーで代用はしない。
async function doUpdateLatestDebugLogAlias(
  sessionId: string,
): Promise<boolean> {
  const aliasPath = path.join(Storage.getGlobalDebugDir(), DEBUG_LATEST_ALIAS);
  const targetPath = Storage.getDebugLogPath(sessionId);

  await ensureDebugDirExists();
  await updateSymlink(aliasPath, targetPath, { fallbackCopy: false });
  try {
    const actualTarget = await fs.readlink(aliasPath);
    return actualTarget === path.relative(path.dirname(aliasPath), targetPath);
  } catch {
    return false;
  }
}

function updateLatestDebugLogAlias(sessionId: string): void {
  if (!isDebugLogFileEnabled()) {
    return;
  }
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    return;
  }

  // Key by directory + id so runtime base dir changes still get their own
  // alias; skip when the alias already points at the same file.
  // ディレクトリ + ID をキーにすることで、ランタイムのベースディレクトリが変わった場合も
  // 別のエイリアスとして扱う。エイリアスがすでに同じファイルを指していれば何もしない。
  const key = path.join(Storage.getGlobalDebugDir(), sessionId);
  if (key === lastAliasedKey) {
    return;
  }
  lastAliasedKey = key;
  const generation = ++aliasGeneration;

  // Serialize alias updates so interleaved writes from different sessions
  // don't race unlink/symlink into an inconsistent state.
  // エイリアス更新を直列化し、異なるセッションからの書き込みが交互に起きても
  // unlink/symlink が競合して不整合な状態にならないようにする。
  // 【補足】aliasChain に .then で処理をつなげていくことで、Promise をキュー（ミューテックス代わり）として使っている。
  aliasChain = aliasChain.then(async () => {
    let updated = false;
    try {
      updated = await doUpdateLatestDebugLogAlias(sessionId);
    } catch {
      // Best-effort; don't degrade overall logging
      // ベストエフォート。ログ全体を劣化扱いにはしない
    }
    if (updated) {
      aliasFailureStreak = 0;
      return;
    }
    // Clearing the marker lets the session's next write retry a transient
    // failure — but only below the streak cap: where symlinks never work
    // (e.g. Windows without symlink privilege) the marker must stay sticky,
    // or every debug line would re-run a doomed unlink/symlink cycle.
    //
    // 日本語
    // マーカーをクリアすれば、そのセッションの次の書き込みで一時的な失敗を再試行できる。ただし
    // 連続失敗の上限未満の場合に限る。シンボリックリンクが決して使えない環境（例: シンボリックリンク
    // 権限のない Windows）ではマーカーを固定したままにしないと、デバッグ出力 1 行ごとに失敗確定の
    // unlink/symlink を繰り返すことになる。
    // 【補足】aliasGeneration === generation の確認は、この非同期処理の間に別セッションへの更新や
    // リセットが起きていれば、古い処理が新しいマーカーを消さないようにするためのもの。
    aliasFailureStreak += 1;
    if (
      aliasFailureStreak < MAX_CONSECUTIVE_ALIAS_FAILURES &&
      aliasGeneration === generation
    ) {
      lastAliasedKey = null;
    }
  });
}

/**
 * Sets the process-wide debug log session used by createDebugLogger().
 *
 * This is the fallback used when neither runWithDebugLogSession() nor
 * sessionIdContext has bound an async-local session.
 *
 * 日本語
 * createDebugLogger() が使う、プロセス全体のデバッグログセッションを設定する。
 *
 * runWithDebugLogSession() も sessionIdContext も非同期ローカルなセッションを
 * バインドしていない場合のフォールバックとして使われる。
 * 【補足】packages/core/src/config/config.ts で Config 自身（this）を渡して呼ばれる。
 */
export function setDebugLogSession(
  session: DebugLogSession | null | undefined,
) {
  globalSession = session ?? null;
  if (session) {
    updateLatestDebugLogAlias(session.getSessionId());
  }
}

/**
 * Runs a function with a session bound to the current async context.
 *
 * This overrides both sessionIdContext and the process-wide session set via
 * setDebugLogSession().
 *
 * 日本語
 * 現在の非同期コンテキストにセッションをバインドした状態で関数を実行する。
 *
 * sessionIdContext と、setDebugLogSession() で設定したプロセス全体のセッションの両方より優先される。
 * 【補足】fn の中から（await をまたいでも）呼ばれたロガーはすべてこのセッションに書き込む。
 */
export function runWithDebugLogSession<T>(
  session: DebugLogSession,
  fn: () => T,
): T {
  return sessionContext.run(session, fn);
}

// 【補足】fn の実行中はデバッグログを出力しない（コンテキストに false をバインドする）。
// デーモンで特定のセッションに属さない処理（設定読み込みなど）のログが、別セッションの
// ログファイルに紛れ込むのを防ぐために使われる（packages/cli/src/serve/server.ts など）。
export function runWithoutDebugLogSession<T>(fn: () => T): T {
  return sessionContext.run(false, fn);
}

/**
 * Creates a debug logger that writes to the current debug log session.
 *
 * Session resolution order:
 * 1) async-local suppression or session (runWithoutDebugLogSession / runWithDebugLogSession)
 * 2) async-local session ID from the daemon context (sessionIdContext)
 * 3) process-wide session (setDebugLogSession)
 *
 * 日本語
 * 現在のデバッグログセッションに書き込むデバッグロガーを作成する。
 *
 * セッションの解決順序:
 * 1) 非同期ローカルな抑止またはセッション（runWithoutDebugLogSession / runWithDebugLogSession）
 * 2) デーモンのコンテキストに入っている非同期ローカルなセッション ID（sessionIdContext）
 * 3) プロセス全体のセッション（setDebugLogSession）
 *
 * 【補足】セッションはログ出力のたびに解決するので、モジュールのトップレベルで
 * `const debugLogger = createDebugLogger('TAG')` と一度だけ作っておけばよい。
 * セッションがなければ何も出力しない（no-op）。
 */
export function createDebugLogger(tag?: string): DebugLogger {
  return {
    isEnabled: () => getActiveSession() !== null,
    debug: (...args: unknown[]) => {
      const session = getActiveSession();
      if (!session) return;
      writeLog(session, 'DEBUG', tag, args);
    },
    info: (...args: unknown[]) => {
      const session = getActiveSession();
      if (!session) return;
      writeLog(session, 'INFO', tag, args);
    },
    warn: (...args: unknown[]) => {
      const session = getActiveSession();
      if (!session) return;
      writeLog(session, 'WARN', tag, args);
    },
    warnWithDelivery: (onDelivery, ...args) => {
      const session = getActiveSession();
      if (!session) {
        onDelivery(false);
        return;
      }
      writeLog(session, 'WARN', tag, args, onDelivery);
    },
    error: (...args: unknown[]) => {
      const session = getActiveSession();
      if (!session) return;
      writeLog(session, 'ERROR', tag, args);
    },
  };
}
