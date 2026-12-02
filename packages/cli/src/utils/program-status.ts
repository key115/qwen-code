/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Process-wide OSC 7501 reporter.
 *
 * `useProgramStatus` decides what the record should be; this module owns
 * what has actually been written, so code that hands the terminal to a
 * child process (external editors) can take the record down and put it
 * back without knowing the current state.
 *
 * 日本語
 * プロセス全体で使用する OSC 7501 の状態通知。
 * `useProgramStatus` は通知すべきレコードを決め、このモジュールは実際に書き込んだ状態を管理する。
 * 外部エディターなどの子プロセスに端末を渡す処理は、現在の状態に詳しくなくても、
 * レコードを取り除いて後で戻すことができる。
 */

import {
  oscProgramStatus,
  oscProgramStatusClear,
  type ProgramStatus,
} from './osc.js';

type Write = (sequence: string) => void;

const defaultWrite: Write = (sequence) => {
  process.stdout.write(sequence);
};

let desired: ProgramStatus | undefined;
/** The sequence currently on the terminal, if any. （現在の端末に送信済みのシーケンス。なければ未設定。） */
let written: string | undefined;
let released = false;

function isEnabled(): boolean {
  // Never write escape sequences into piped or redirected output.
  //
  // 日本語
  // パイプやリダイレクト先にはエスケープシーケンスを書き込まない。
  return !!process.stdout?.isTTY;
}

function send(sequence: string, write: Write): void {
  if (sequence === written) return;
  try {
    write(sequence);
    written = sequence;
  } catch {
    // Leave `written` unchanged so the next report retries.
    //
    // 日本語
    // 次の通知で再試行できるように `written` は変えない。
  }
}

/** Set the record. Writes only when it differs from what is on screen. （レコードを設定する。端末に表示中のレコードと異なる場合だけ書き込む。） */
export function reportProgramStatus(
  status: ProgramStatus,
  write: Write = defaultWrite,
): void {
  desired = status;
  if (!isEnabled() || released) return;
  send(oscProgramStatus(status), write);
}

/**
 * Remove the record while another program owns the terminal. Reports made
 * meanwhile are remembered and written by `restoreProgramStatus`.
 *
 * 日本語
 * 別のプログラムが端末を使用する間はレコードを取り除く。
 * その間の通知は記憶し、`restoreProgramStatus` で書き込む。
 */
export function releaseProgramStatus(write: Write = defaultWrite): void {
  released = true;
  if (!isEnabled() || written === undefined) return;
  try {
    write(oscProgramStatusClear());
    written = undefined;
  } catch {
    // Nothing else to do; the terminal drops working/blocked on its own
    // once the child exits or a shell prompt appears.
    //
    // 日本語
    // ここから先の処理は不要。端末は
    // 子プロセスの終了やシェルプロンプトの表示を検知すると、working と blocked の状態を自動で消す。
  }
}

/** Take the terminal back and rewrite the latest record. （端末を取り戻し、最新のレコードを書き直す。） */
export function restoreProgramStatus(write: Write = defaultWrite): void {
  released = false;
  if (!isEnabled() || !desired) return;
  send(oscProgramStatus(desired), write);
}

/** Rewrite the record even if it looks unchanged (e.g. after SIGCONT). （内容が変わっていないように見えてもレコードを書き直す。SIGCONT の受信後などに使う。） */
export function resendProgramStatus(write: Write = defaultWrite): void {
  written = undefined;
  restoreProgramStatus(write);
}

/**
 * Called on exit. `done` and `error` stay so the user can still see how
 * the last turn ended after the CLI is gone; anything else is cleared so a
 * tab does not keep showing a stale idle record.
 *
 * 日本語
 * 終了時に呼び出す。CLI 終了後も最後のターンの結果をユーザーが確認できるよう、
 * `done` と `error` は残す。それ以外を消して、タブに古い待機中のレコードが
 * 表示され続けないようにする。
 */
export function finalizeProgramStatus(write: Write = defaultWrite): void {
  const keep = desired?.state === 'done' || desired?.state === 'error';
  if (!isEnabled() || keep || written === undefined) return;
  try {
    write(oscProgramStatusClear());
    written = undefined;
  } catch {
    // stdout may already be closed during shutdown.
    //
    // 日本語
    // 終了処理中は標準出力がすでに閉じている場合がある。
  }
}

/** Test-only: forget all reporter state. （テスト専用。通知の状態をすべてリセットする。） */
export function resetProgramStatusForTest(): void {
  desired = undefined;
  written = undefined;
  released = false;
}
