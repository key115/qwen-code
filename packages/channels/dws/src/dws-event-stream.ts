/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `dws` CLI のイベント購読コマンド（長時間動き続ける子プロセス）を起動し、
// その標準出力を 1 行ずつ（JSON 行）呼び出し元へ渡す。標準エラー出力からは
// 「準備完了（`[event] ready`）」の合図と、再試行可否などを含むエラー JSON を読み取る。
// 呼び出し元: dws-client.ts の subscribeToIm() 等（DwsClient が eventProcessStarter として使用）、
// 最終的には dws-channel.ts の startImSource() が受信メッセージ処理と再起動制御を行う。
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { sanitizeLogText } from '@qwen-code/channel-base';
import { dwsProcessEnvironment } from './dws-environment.js';

// 【補足】READY_TIMEOUT_MS: 起動後この時間内に ready 合図が来なければ起動失敗とみなす。
// STOP_TIMEOUT_MS: SIGTERM 送信後この時間が経っても終了しなければ SIGKILL で強制終了する。
// （`15_000` の `_` は数値の桁区切りで、Java の 15_000 と同じ）
const READY_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 5_000;

// 【補足】イベント購読プロセスのエラー。retryable（再試行してよいか）と retryAfterMs（何ミリ秒後に
// 再試行すべきか）を持ち、dws-channel.ts の再起動スケジューラ（scheduleImRestart 等）が
// バックオフ判断に使う。retryable が undefined の場合は「不明」として扱われる。
// コンストラクタ引数の `readonly` はパラメータプロパティ（宣言と代入を兼ねる TS 独自の省略記法）。
export class DwsEventProcessError extends Error {
  constructor(
    message: string,
    readonly retryable?: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'DwsEventProcessError';
  }
}

// 【補足】起動に成功した購読のハンドル。stop() で子プロセスを止め、closed は
// プロセス終了かつ処理中の行がすべて捌けた時点で解決する Promise。
export interface DwsEventSubscription {
  stop(): void;
  closed: Promise<void>;
}

// 【補足】購読プロセスを起動する関数の型。テストではこの型に合う偽の関数を注入して
// 実プロセスを起動せずに検証できる（依存性注入のための関数型エイリアス）。
// onLine: 標準出力 1 行ごとのコールバック（Promise を返せば完了まで次の行を待たせる）。
// onError: 起動後に発生したエラーの通知先。戻り値の Promise は ready 到達で解決、起動失敗で reject。
export type DwsEventProcessStarter = (
  executable: string,
  args: string[],
  onLine: (line: string) => void | Promise<void>,
  onError: (error: Error) => void,
) => Promise<DwsEventSubscription>;

function processError(code?: number | null): DwsEventProcessError {
  return new DwsEventProcessError(
    `DWS event consumer stopped${code === undefined || code === null ? '' : ` (${code})`}.`,
  );
}

// 【補足】`value is Record<...>` は型ガード（戻り値が true なら呼び出し側で value の型が絞り込まれる）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】ネストした JSON（オブジェクト・配列）を明示的なスタック（pending）で深さ優先に探索し、
// keys のいずれかに一致する最初のキーの値を返す。再帰を使わないので深いネストでもスタック溢れしない。
// 逆順に push しているのは、pop したときに元の並び順（先頭から）で調べるため。
function findValue(value: unknown, keys: ReadonlySet<string>): unknown {
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index--) {
        pending.push(current[index]);
      }
      continue;
    }
    if (!isRecord(current)) continue;
    for (const [key, candidate] of Object.entries(current)) {
      if (keys.has(key)) return candidate;
    }
    const values = Object.values(current);
    for (let index = values.length - 1; index >= 0; index--) {
      pending.push(values[index]);
    }
  }
  return undefined;
}

// 【補足】stderr の 1 行からエラー JSON を取り出して DwsEventProcessError に変換する。
// 1. 行内の最初の `{` 以降を JSON としてパース（ログの接頭辞を読み飛ばすため）。失敗したら undefined。
// 2. retryable / retry_after_seconds / next_retry_at（スネーク・キャメル両表記）を探す。
//    どれも無ければ「エラー情報ではない行」として undefined。
// 3. 再試行待ち時間は秒数指定を優先し、無ければ ISO 時刻と現在時刻の差から求める（負値は 0 に丸める）。
// 4. メッセージは sanitizeLogText で制御文字除去・300 文字に切り詰め（ログ注入対策）。
function parseEventError(line: string): DwsEventProcessError | undefined {
  const jsonStart = line.indexOf('{');
  if (jsonStart < 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(jsonStart)) as unknown;
  } catch {
    return undefined;
  }
  const retryable = findValue(parsed, new Set(['retryable']));
  const retryAfter = findValue(
    parsed,
    new Set(['retry_after_seconds', 'retryAfterSeconds']),
  );
  const nextRetry = findValue(
    parsed,
    new Set(['next_retry_at', 'nextRetryAt']),
  );
  const message = findValue(parsed, new Set(['message', 'hint']));
  if (
    typeof retryable !== 'boolean' &&
    typeof retryAfter !== 'number' &&
    typeof nextRetry !== 'string'
  ) {
    return undefined;
  }
  let retryAfterMs: number | undefined;
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter)) {
    retryAfterMs = Math.max(0, retryAfter * 1_000);
  } else if (typeof nextRetry === 'string') {
    const timestamp = Date.parse(nextRetry);
    if (Number.isFinite(timestamp))
      retryAfterMs = Math.max(0, timestamp - Date.now());
  }
  return new DwsEventProcessError(
    sanitizeLogText(
      typeof message === 'string' ? message : 'DWS event subscription failed.',
      300,
    ),
    typeof retryable === 'boolean' ? retryable : undefined,
    retryAfterMs,
  );
}

// 【補足】DwsEventProcessStarter の本番実装。処理の流れ:
// 1. dws を spawn（環境変数は dwsProcessEnvironment で絞り込み、Windows ではコンソール窓を出さない）。
// 2. stdout/stderr を readline で行単位に分割。
// 3. stderr に `[event] ready` が出たら state='ready' にして Promise を解決（購読ハンドルを返す）。
//    READY_TIMEOUT_MS 以内に来なければ停止して reject。
// 4. stdout の各行は lineQueue（Promise チェーン）で直列に onLine へ渡す。処理中は stdout を pause し、
//    完了後に resume することで背圧（backpressure）をかけ、メッセージの順序と取りこぼし防止を保証する。
// 5. プロセス終了（close）時は、残りの行処理が終わってから closed を解決し、エラーを報告する。
// state の遷移: 'pending'（起動中）→ 'ready'（稼働中）または 'failed'（起動失敗）。
export const startDwsEventProcess: DwsEventProcessStarter = (
  executable,
  args,
  onLine,
  onError,
) =>
  new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env: dwsProcessEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout = readline.createInterface({ input: child.stdout });
    const stderr = readline.createInterface({ input: child.stderr });
    let state: 'pending' | 'ready' | 'failed' = 'pending';
    let stopping = false;
    let lastError: DwsEventProcessError | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let lineQueue = Promise.resolve();
    // 【補足】`!`（definite assignment assertion）は「直後の Promise コンストラクタ内で必ず代入される」と
    // コンパイラに伝える記法。Promise の resolve 関数を外側へ取り出す定番パターン。
    let resolveClosed!: () => void;
    const closed = new Promise<void>((done) => {
      resolveClosed = done;
    });

    // 【補足】起動中（pending）の場合だけ一度だけ reject する。ready 後や二重呼び出しは無視する。
    const settleStartupError = (error: Error): void => {
      if (state !== 'pending') return;
      state = 'failed';
      clearTimeout(readyTimer);
      reject(error);
    };

    // 【補足】onError コールバック自体が例外を投げても購読処理を壊さないよう握りつぶす。
    const reportError = (error: unknown): void => {
      try {
        onError(error instanceof Error ? error : new Error(String(error)));
      } catch {
        return;
      }
    };

    // 【補足】停止処理（冪等）。stdin を閉じて SIGTERM を送り、STOP_TIMEOUT_MS 後もまだ動いていれば SIGKILL。
    // unref() によりこのタイマーだけが残っていても Node.js プロセスの終了を妨げない。
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      child.stdin.end();
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
        }, STOP_TIMEOUT_MS);
        killTimer.unref?.();
      }
    };

    const readyTimer = setTimeout(() => {
      stop();
      settleStartupError(
        new Error(
          `DWS event consumer did not become ready within ${READY_TIMEOUT_MS / 1000} seconds.`,
        ),
      );
    }, READY_TIMEOUT_MS);
    readyTimer.unref?.();

    // 【補足】プロセスが生きている間に新しい行が届いたら、以前の stderr エラーは古い（回復済み）とみなして消す。
    // プロセス終了後にバッファから遅れて届いた行では消さない（クラッシュ時のエラーを保持するため）。
    stdout.on('line', (line) => {
      if (child.exitCode === null && child.signalCode === null) {
        lastError = undefined;
      }
      child.stdout.pause();
      lineQueue = lineQueue
        .then(() => onLine(line))
        .catch((error: unknown) => {
          reportError(error);
        })
        .finally(() => {
          if (!stopping) child.stdout.resume();
        });
    });

    // 【補足】stderr は ready 合図の検出と、エラー JSON の記録（lastError）に使う。
    // `??` は左辺が null/undefined のときだけ右辺を使う演算子（解析できない行では直前のエラーを保持）。
    stderr.on('line', (line) => {
      if (line.includes('[event] ready') && state === 'pending') {
        state = 'ready';
        clearTimeout(readyTimer);
        resolve({ stop, closed });
        return;
      }
      lastError = parseEventError(line) ?? lastError;
    });

    // 【補足】'error' は実行ファイルが見つからない（ENOENT）等で spawn 自体に失敗したときに発火する。
    // 起動中なら reject、稼働中なら lastError に記録して close 時に報告させる。
    child.once('error', (error) => {
      const resolvedError = new DwsEventProcessError(
        `Failed to start DWS event consumer: ${sanitizeLogText(error.message, 300)}`,
      );
      if (state === 'pending') settleStartupError(resolvedError);
      else if (state === 'ready' && !stopping) lastError = resolvedError;
    });

    // 【補足】'close' はプロセス終了かつ stdio が閉じた後に一度だけ発火する。
    // `void` は Promise を意図的に待たないことを明示する（floating promise の lint 回避）。
    child.once('close', (code) => {
      clearTimeout(readyTimer);
      if (killTimer) clearTimeout(killTimer);
      void lineQueue.finally(() => {
        stdout.close();
        stderr.close();
        resolveClosed();
        if (state === 'pending') {
          settleStartupError(lastError ?? processError(code));
        } else if (state === 'ready' && !stopping) {
          // A clean exit certifies any recorded stderr error as stale: the
          // consumer chose to finish after writing it. The live-line clear in
          // the stdout handler cannot be relied on for the final line — on
          // Windows the pipe routinely drains only after `exitCode` is set,
          // so its liveness gate (which protects errors from being cleared
          // by lines buffered across a crash) also swallows that clear.
          //
          // 日本語
          // 正常終了（終了コード 0）は、記録済みの stderr エラーが古いものだと保証する。
          // コンシューマーはエラーを書いた後に自ら終了を選んだからである。stdout ハンドラー内の
          // 「稼働中の行でエラーを消す」処理は最終行については当てにできない。Windows では
          // `exitCode` が設定された後にパイプが排出されることがよくあり、その生存判定（クラッシュを
          // またいでバッファされた行でエラーが消されるのを防ぐためのもの）がその消去も握りつぶしてしまうためである。
          // 【補足】いずれの場合も ready 後の予期せぬ終了は onError で報告され、呼び出し側（dws-channel.ts）が再起動を判断する。
          reportError(
            code === 0 ? processError(code) : (lastError ?? processError(code)),
          );
        }
      });
    });
  });
