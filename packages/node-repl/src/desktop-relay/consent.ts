/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: macOS の osascript（AppleScript）でネイティブダイアログ/通知を出す。
// - askConsent(): /connect 要求を許可するかを手元のユーザーに尋ねる（agent.ts の handleHttpRequest
//   から AgentContext.askConsent 経由で呼ばれる。配線は runtime.ts の runAgent()）。
// - notify(): 接続開始/終了の通知（runtime.ts の runRelay() から呼ばれる）。
// 【補足】セキュリティ上の要: Web ページは OS ネイティブのダイアログを描画もクリックもできないため、
// リモートのページが勝手に「許可」することはできない。
import { execFile } from 'node:child_process';

/**
 * The person at this computer decides, not the remote page: every connection
 * is approved in a native dialog, which a web page cannot draw or click.
 *
 * 日本語
 * 決めるのはリモートのページではなく、このコンピューターの前にいる人。すべての接続は
 * ネイティブダイアログで承認される。Web ページはそのダイアログを描画することもクリックすることもできない。
 */

// 【補足】osascript 実行関数の型。テスト（consent.test.ts）では差し替え可能にするため引数で注入する。
export type RunOsascript = (
  args: string[],
  timeoutMs: number,
) => Promise<{ code: number; stdout: string; stderr: string }>;

// 【補足】本番用の実装。execFile はシェルを経由しないため、引数のエスケープ問題が起きない。
// 失敗しても reject せず、終了コード（数値でなければ 1）と stdout/stderr を resolve する。
export const runOsascript: RunOsascript = (args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      '/usr/bin/osascript',
      args,
      { timeout: timeoutMs },
      (error, stdout, stderr) => {
        const code =
          error === null
            ? 0
            : typeof (error as { code?: unknown }).code === 'number'
              ? (error as { code: number }).code
              : 1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

const DIALOG_SECONDS = 60;

/** Script lines passed with `-e`; the message arrives as `argv` so it needs no quoting. （スクリプト各行を `-e` で渡す。メッセージは `argv` として渡すのでクォート処理が不要） */
// 【補足】メッセージ（リモート由来の文字列を含む）を AppleScript のソースに埋め込まないことで、
// スクリプトインジェクションを防いでいる。
function script(lines: string[], message: string): string[] {
  return [...lines.flatMap((line) => ['-e', line]), message];
}

/**
 * Resolves true only for an explicit Allow; Deny, time-out and errors refuse.
 * A dialog that could not run (osascript missing, blocked, or erroring) is
 * reported on stderr — the log a launchd-spawned relay is diagnosed through —
 * because the caller can only present a refusal, and a failure is not one.
 *
 * 日本語
 * 明示的に「Allow」が押された場合のみ true で解決する。Deny、タイムアウト、エラーはすべて拒否扱い。
 * ダイアログ自体を実行できなかった場合（osascript が無い、ブロックされた、エラーになった）は
 * stderr に報告する（launchd から起動されたリレーを診断する手段はそのログだけ）。呼び出し側は
 * 「拒否」としてしか提示できないが、失敗は拒否とは別物なので、ここで記録しておく。
 * 【補足】既定ボタンもキャンセルボタンも「Deny」にしており、Enter/Esc の誤操作で許可されない。
 * `giving up after` で 60 秒応答が無ければ自動的に閉じる。
 */
export async function askConsent(
  message: string,
  run: RunOsascript = runOsascript,
): Promise<boolean> {
  const { code, stdout, stderr } = await run(
    script(
      [
        'on run argv',
        'activate',
        `display dialog (item 1 of argv) with title "Qwen Code" buttons {"Deny", "Allow"} default button "Deny" cancel button "Deny" with icon caution giving up after ${DIALOG_SECONDS}`,
        'return (button returned of result) & "|" & (gave up of result)',
        'end run',
      ],
      message,
    ),
    (DIALOG_SECONDS + 10) * 1000,
  );
  const answer = stdout.trim();
  if (code === 0 && answer === 'Allow|false') return true;
  // Deny is the cancel button, which osascript reports as "User canceled.
  // (-128)"; a dialog nobody answered returns `...|true` after giving up.
  // Deny はキャンセルボタンなので osascript は "User canceled. (-128)" と報告する。
  // 誰も応答しなかったダイアログは、時間切れ後に `...|true` を返す。
  const refused = stderr.includes('-128') || (code === 0 && answer !== '');
  if (!refused) {
    process.stderr.write(
      `desktop-relay: consent dialog failed (exit ${String(code)}): ${
        stderr.trim() || answer || 'no output'
      }\n`,
    );
  }
  return false;
}

// 【補足】通知センターへのお知らせ。結果は確認しない（表示できなくてもリレー動作には影響しない）。
export async function notify(
  message: string,
  run: RunOsascript = runOsascript,
): Promise<void> {
  await run(
    script(
      [
        'on run argv',
        'display notification (item 1 of argv) with title "Qwen Code"',
        'end run',
      ],
      message,
    ),
    10_000,
  );
}
