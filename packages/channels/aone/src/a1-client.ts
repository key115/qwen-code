/**
 * Async a1 CLI transport for the Aone channel. Re-implements the transport
 * shape of packages/cli/src/serve/server/aone-mrs.ts locally: channel
 * packages cannot import from packages/cli, and the review subsystem's
 * aone-client.ts is execFileSync with blocking retries — unacceptable on
 * a polling channel's event loop.
 *
 * Error contract (probed 2026-11-16): a1 answers some errors with an
 * `a1.error/v1` object at exit 0 and others at exit 1 with the same object
 * on stdout — the parsed shape, not the exit code, is the error signal.
 * Reads ride the poll loop's own backoff; writes are never retried here
 * (a retried write could double-post a comment).
 *
 * 日本語
 * Aone チャネル用の非同期 a1 CLI トランスポート。packages/cli/src/serve/server/aone-mrs.ts の
 * トランスポートの形をこのパッケージ内で再実装している。チャネルパッケージは packages/cli から
 * import できず、またレビュー機能側の aone-client.ts は execFileSync（同期実行）でブロッキングな
 * リトライを行うため、ポーリングするチャネルのイベントループ上では使えないからである。
 *
 * エラーの契約（2026-11-16 に実測）: a1 はエラーによって、終了コード 0 で `a1.error/v1` オブジェクトを
 * 返す場合と、終了コード 1 で同じオブジェクトを stdout に出す場合がある。つまりエラーの判定材料は
 * 終了コードではなく、パースした JSON の形である。読み取り系はポーリングループ自身のバックオフに
 * 任せ、書き込み系はここでは決してリトライしない（リトライするとコメントが二重投稿され得る）。
 */

// 【補足】このファイルの役割: 外部コマンド `a1`（Aone の公式 CLI）を子プロセスとして非同期実行し、
// JSON 出力をパースして返す薄いクライアント。
// 主な呼び出し元: packages/channels/aone/src/AoneAdapter.ts（イベント取得 fetchEventsPage、
// コメント投稿 sendThreadMessage / postErrorComment、MR 情報 fetchView、起動時の aoneWhoamiAccount）。
// 認証は a1 自身の設定（`a1 auth login`）に任せ、このコードはトークンを扱わない。

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// 【補足】promisify はコールバック形式の関数を Promise を返す関数に変換する。execFile はシェルを
// 介さずにコマンドを起動するので、引数に任意の文字列（コメント本文など）を渡してもシェル注入が起きない。
// A1_TIMEOUT_MS: 1 回の a1 実行の上限時間、A1_MAX_BUFFER: stdout の最大サイズ（16MiB）、
// A1_ERROR_MESSAGE_MAX: エラーメッセージを切り詰める長さ。
const execFileAsync = promisify(execFile);

export const A1_TIMEOUT_MS = 20_000;
export const A1_MAX_BUFFER = 16 * 1024 * 1024;
const A1_ERROR_MESSAGE_MAX = 512;

/**
 * Test seam for the exec layer: the a1 spawn, resolved to stdout. Errors
 * keep the exec shape (code/stdout/stderr/killed) the contract keys on.
 *
 * 日本語
 * exec 層のテスト用差し替え口（test seam）: a1 を起動し、stdout を返すもの。エラーは、契約が
 * 判定に使う exec のエラー形状（code/stdout/stderr/killed）を保ったまま投げる。
 */
export type A1Exec = (
  args: readonly string[],
  options: { timeout: number; maxBuffer?: number },
) => Promise<{ stdout: string }>;

const defaultA1Exec: A1Exec = async (args, options) => {
  const { stdout } = await execFileAsync('a1', [...args], {
    ...options,
    encoding: 'utf8',
    windowsHide: true,
    // No env override: a1 authenticates through its own `a1 auth login`
    // config; there is no A1_* token convention.
    // 環境変数は上書きしない: a1 は自身の `a1 auth login` 設定で認証し、
    // A1_* のようなトークン用環境変数の慣習は無い。
  });
  return { stdout };
};

let a1Exec: A1Exec = defaultA1Exec;

/** Test seam: swaps the a1 spawn (pass nothing to restore the default). （テスト用差し替え口: a1 の起動処理を差し替える。引数なしで既定に戻す。） */
export function setA1ExecForTest(exec?: A1Exec): void {
  a1Exec = exec ?? defaultA1Exec;
}

// 【補足】a1 が未インストール（PATH 上に無い）場合のエラーと、a1 コマンド自体の失敗を表すエラー。
// 中身は空だが、呼び出し側が instanceof で種類を区別できるようにクラスを分けている。
export class AoneCliUnavailableError extends Error {}
export class AoneCommandError extends Error {}

// 【補足】a1 の構造化エラー（schemaVersion が 'a1.error/v1' のオブジェクト）かを判定する型ガード。
function isA1ErrorObject(
  value: unknown,
): value is { schemaVersion: string; message?: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)['schemaVersion'] === 'a1.error/v1'
  );
}

// 【補足】exec のエラーから人が読めるメッセージを作る。タイムアウトで kill された場合は専用文言、
// それ以外は stderr（空なら例外メッセージ）を使い、空白・改行を 1 つの空白にまとめて 512 文字に切り詰める。
function a1ErrorMessage(error: unknown): string {
  if ((error as { killed?: unknown } | null)?.killed === true) {
    return `a1 timed out after ${A1_TIMEOUT_MS / 1000}s`;
  }
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const raw =
    typeof stderr === 'string' && stderr.trim()
      ? stderr
      : error instanceof Error
        ? error.message
        : String(error);
  return raw.replace(/\s+/g, ' ').trim().slice(0, A1_ERROR_MESSAGE_MAX);
}

/** Run `a1 … --format json` and return the parsed body. （`a1 … --format json` を実行し、パース済みの本文を返す。） */
// 【補足】処理の流れ:
//   1. a1 を実行（引数末尾に --no-update-check --format json を付与）
//   2. 起動失敗: ENOENT（コマンドが見つからない）なら AoneCliUnavailableError。
//      それ以外は stdout に a1.error/v1 があればその message、無ければ stderr 等から AoneCommandError
//   3. 正常終了: stdout を JSON パース。パース不能、または a1.error/v1 の形なら AoneCommandError
//   4. それ以外は T として返す（<T> は呼び出し側が期待する型。実行時の検証は無いので呼び出し側で確認する）
// リトライは一切しない（読み取りはポーリングループのバックオフに任せ、書き込みは二重投稿防止のため）。
export async function runA1Json<T>(args: readonly string[]): Promise<T> {
  let stdout: string;
  try {
    // --no-update-check: a days-long poller must not pick up an update
    // banner mid-run (a1's documented automation switch); it also skips
    // the update-check network I/O on every call.
    // --no-update-check: 何日も動き続けるポーラーが実行途中で更新通知のバナーを拾ってはならない
    // （これは a1 が文書化している自動化向けスイッチ）。毎回の更新確認のネットワーク I/O も省ける。
    // 【補足】`({ stdout } = await ...)` は宣言済み変数への分割代入。文の先頭が { だとブロックと
    // 解釈されるため、全体を括弧で囲む必要がある。
    ({ stdout } = await a1Exec(
      [...args, '--no-update-check', '--format', 'json'],
      {
        timeout: A1_TIMEOUT_MS,
        maxBuffer: A1_MAX_BUFFER,
      },
    ));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new AoneCliUnavailableError(
        'a1 CLI not installed or not on PATH; install it and run `a1 auth login` on the channel host.',
      );
    }
    // Exit-1 errors carry the structured cause on stdout.
    // 終了コード 1 のエラーは、構造化された原因を stdout に載せている。
    // 【補足】内側の catch は JSON パース失敗を握りつぶすためのもの。ただし直前で自分が投げた
    // AoneCommandError まで握りつぶさないよう、その場合だけ投げ直している。
    const errorStdout = (error as { stdout?: unknown } | null)?.stdout;
    if (typeof errorStdout === 'string' && errorStdout.trim()) {
      try {
        const parsed: unknown = JSON.parse(errorStdout);
        if (isA1ErrorObject(parsed)) {
          throw new AoneCommandError(parsed.message || 'a1 command failed');
        }
      } catch (parseError) {
        if (parseError instanceof AoneCommandError) throw parseError;
      }
    }
    throw new AoneCommandError(a1ErrorMessage(error));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new AoneCommandError('a1 returned non-JSON output');
  }
  if (isA1ErrorObject(parsed)) {
    throw new AoneCommandError(parsed.message || 'a1 command failed');
  }
  return parsed as T;
}

/**
 * The authenticated a1 account — the bot identity. A missing or unreadable
 * account THROWS: an empty identity would disable the self-comment filter
 * and let the bot answer its own replies in a loop.
 *
 * 日本語
 * 認証済みの a1 アカウント、つまりボットの身元を返す。アカウントが無い・読めない場合は例外を投げる。
 * 空の身元を許すと自分自身のコメントを除外するフィルタが無効になり、ボットが自分の返信に
 * 応答し続けるループに陥るためである。
 * 【補足】呼び出し元: AoneAdapter.ts の connect()。結果は小文字化して botAccount に保存される。
 */
export async function aoneWhoamiAccount(): Promise<string> {
  const out = await runA1Json<{ account?: unknown } | null>(['auth', 'whoami']);
  if (
    out === null ||
    typeof out.account !== 'string' ||
    out.account.trim() === ''
  ) {
    throw new AoneCommandError('a1 auth whoami returned no account');
  }
  return out.account.trim();
}
