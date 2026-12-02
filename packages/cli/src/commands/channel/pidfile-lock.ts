// 【補足】このファイルの役割: PID ファイル（チャネルサービスの稼働情報を書いたファイル）を
// 複数プロセスから安全に読み書きするためのプロセス間ロック（排他制御）。
// - 実装は npm パッケージ proper-lockfile（<ファイル>.lock ディレクトリの作成でロックを表す）。
// - 呼び出し元: pidfile.ts の各 PID ファイル操作、serve/server/pr-watch-store.ts。
// - すべて同期（sync）処理で、ロック中の操作は短時間で終わる前提。
import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';

// 【補足】ロック競合時の待ち時間（ミリ秒）。最大 5 回再試行し、合計 150ms 待っても取れなければ諦める。
// as const は配列を読み取り専用のタプル型（各要素がリテラル型）にする指定。
const RETRY_DELAYS_MS = [10, 20, 30, 40, 50] as const;
// proper-lockfile stamps the lock mtime once at acquisition and never refreshes
// it during a synchronous hold, so an operation outlasting this window lets a
// second process take the lock over mid-operation. Every locked pidfile
// operation must stay a bounded handful of local syscalls.
// proper-lockfile は取得時に1回だけロックの更新時刻を記録し、同期的に保持する間は更新しない。
// 処理がこの期間を超えると実行途中でも別のプロセスがロックを引き継げてしまうので、ロックを取る PID ファイルの操作は少数のローカルシステムコールで終わる範囲に限る。
const STALE_LOCK_MS = 10_000;
const sleepState = new Int32Array(new SharedArrayBuffer(4));

// 【補足】同期的なスリープ。JS には Thread.sleep() が無いため、Atomics.wait() で値 0 が変わるのを
// 最大 ms ミリ秒待つ（誰も値を変えないので必ずタイムアウトする）ことでスレッドを止める。
// イベントループも止まるが、ロック処理全体を同期 API で書くためにあえて使っている。
function sleepSync(ms: number): void {
  Atomics.wait(sleepState, 0, 0, ms);
}

/**
 * Run a short synchronous pidfile operation under proper-lockfile's atomic,
 * stale-recoverable lock directory. The dependency's sync API rejects its own
 * retries option, so brief contention is retried explicitly here.
 */
// proper-lockfile の不可分に作成できるロックディレクトリを使い、放置されたロックを回収できる状態で短い同期処理を実行する。
// 依存先の同期 API は自身の retries オプションを拒否するため、一時的な競合はこちらで明示的に再試行する。
export function withChannelPidfileLock<T>(
  filePath: string,
  operation: () => T,
  options: { dirMode?: number } = {},
): T {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, {
      recursive: true,
      ...(options.dirMode !== undefined ? { mode: options.dirMode } : {}),
    });
  }

  // 【補足】ロック取得ループ。ELOCKED（他プロセスが保持中）以外のエラーは即座に投げ直す。
  // 再試行回数を使い切ったら、code: 'ELOCKED' を付けた分かりやすいエラーを投げる
  // （Object.assign で Error オブジェクトに code プロパティを後付けしている）。
  // stale: 10 秒より古いロックは放置されたものとみなし、proper-lockfile が奪い取る。
  let release: (() => void) | undefined;
  for (let attempt = 0; ; attempt += 1) {
    try {
      release = lockfile.lockSync(filePath, {
        realpath: false,
        stale: STALE_LOCK_MS,
      });
      break;
    } catch (error) {
      const lockError = error as NodeJS.ErrnoException;
      if (lockError.code !== 'ELOCKED') {
        throw error;
      }
      if (attempt >= RETRY_DELAYS_MS.length) {
        throw Object.assign(
          new Error(
            `Channel pidfile lock ${filePath}.lock is held; an abandoned lock recovers automatically after ${STALE_LOCK_MS / 1000} seconds.`,
            { cause: error },
          ),
          { code: 'ELOCKED' },
        );
      }
      sleepSync(RETRY_DELAYS_MS[attempt]!);
    }
  }

  // 【補足】ループを break で抜けた時点で release は必ず代入済み（TypeScript もフロー解析でそれを認識する）。
  // 操作が例外を投げても finally で必ずロックを解放する（Java の try-finally と同じ）。
  try {
    return operation();
  } finally {
    release();
  }
}
