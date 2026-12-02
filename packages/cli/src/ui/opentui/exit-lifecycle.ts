/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Exit drain for the OpenTUI renderer (ink parity).
 *
 * The ink tree routes every exit through `runExitCleanup()` (utils/cleanup):
 * chat-recording flush, `config.shutdown()` (MCP subprocess stop + telemetry
 * shutdown), session-usage persisting, Kitty flag pop and the resume hint
 * echo are all registered cleanup steps (gemini.tsx + startInteractiveUI).
 * The original OpenTUI backend called `renderer.destroy()` +
 * `process.exit(0)` directly, so none of those ever ran: session jsonl
 * write queues were not flushed (hurting `--resume` recoverability), MCP
 * children leaked, and usage was never persisted.
 *
 * Every OpenTUI exit path (Ctrl+C/Ctrl+D double press, /quit, render-error
 * bailout) must go through `exitSession()`, which signals the client to stop
 * spawning background work, drains the shared cleanup chain first and only then
 * exits with the caller’s code. Confirmed keyboard exits and /quit use 0;
 * actual OS-signal exits retain signal-style codes (130/143).
 *
 * 日本語
 * OpenTUI レンダラー向けの終了時の後始末（drain）処理（ink と同等の挙動）。
 *
 * ink のツリーはすべての終了を `runExitCleanup()`（utils/cleanup）経由で行う:
 * チャット記録のフラッシュ、`config.shutdown()`（MCP サブプロセスの停止 + テレメトリの
 * 停止）、セッション使用量の保存、Kitty キーボードフラグの復元（pop）、再開（resume）ヒントの
 * 表示は、すべて登録済みの後始末ステップである（gemini.tsx + startInteractiveUI）。
 * 当初の OpenTUI バックエンドは `renderer.destroy()` + `process.exit(0)` を直接呼んでいたため、
 * これらは一切実行されなかった: セッションの jsonl 書き込みキューがフラッシュされず
 * （`--resume` での復元性を損なう）、MCP の子プロセスが残り、使用量も保存されなかった。
 *
 * OpenTUI のあらゆる終了経路（Ctrl+C/Ctrl+D の 2 回押し、/quit、描画エラー時の脱出）は
 * `exitSession()` を通らなければならない。これはクライアントにバックグラウンド処理の
 * 新規起動をやめるよう通知し、共有の後始末連鎖を先に実行し終えてから、呼び出し側が
 * 指定した終了コードで終了する。確定済みのキーボード操作による終了と /quit は 0 を使い、
 * 実際の OS シグナルによる終了はシグナル流の終了コード（130/143）を保つ。
 */

// 【補足】このファイルの役割: OpenTUI 版 UI の唯一の終了口 exitSession() を提供する。
// 呼び出し元: start-opentui-ui.tsx（2 回押し確定時・/quit 時は 0、描画エラー時は 1 で呼ぶ）。
// 実際の後始末の中身は packages/cli/src/utils/cleanup.ts に登録された処理群で、
// 最終的な process.exit は packages/cli/src/utils/processUtils.ts の exitCleanly() が行う。

import type { Config } from '@qwen-code/qwen-code-core';
import { prepareFileWatchersForProcessExit } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import { runExitCleanup } from '../../utils/cleanup.js';
import { exitCleanly } from '../../utils/processUtils.js';

/** Exit code for actual SIGINT-style termination, not confirmed keyboard exit. （実際の SIGINT 型の中断終了で使う終了コード。確定済みのキーボード操作による終了では使わない） */
// 【補足】130 = 128 + SIGINT(2)、143 = 128 + SIGTERM(15)。Unix シェルの慣習に合わせた値。
export const EXIT_CODE_INTERRUPT = 130;
/** Exit code for termination-style exits (SIGTERM semantics). （終了要求型の終了で使う終了コード。SIGTERM の意味） */
export const EXIT_CODE_TERMINATED = 143;

// 【補足】モジュールレベルの変数（プロセス内で 1 つだけ）で、終了処理の多重実行を防ぐラッチ（latch）。
let exitInProgress = false;

/** True once an `exitSession` drain has started (guards re-entrancy). （`exitSession` の後始末が始まっていれば true。再入防止用） */
export function isExitInProgress(): boolean {
  return exitInProgress;
}

/**
 * Tell the client to stop spawning background work, drain the registered
 * exit-cleanup chain, then `process.exit(code)`.
 *
 * Prepare file watchers before any shutdown work can close them synchronously.
 * `requestShutdown()` then sets the client's shutdown flag and cancels the
 * pending memory prefetch, so extract / dream / skill-review work cannot be
 * spawned *during* the drain — which is what makes the process able to exit.
 * ink signals it on its quit path only; every exit here means "this process is
 * going down", so the signal belongs to the shared drain rather than to one
 * handler.
 *
 * Idempotent: a second call while a drain is in flight hangs (returns a
 * promise that never resolves) instead of racing the first drain — the
 * process is going down either way, and the hanging branch never re-signals.
 *
 * 日本語
 * クライアントにバックグラウンド処理の新規起動をやめるよう伝え、登録済みの終了時
 * 後始末連鎖を実行し、その後 `process.exit(code)` する。
 *
 * どの停止処理もファイル監視（file watcher）を同期的に閉じ得るので、その前にファイル監視の
 * 終了準備をしておく。続いて `requestShutdown()` がクライアントのシャットダウンフラグを立て、
 * 保留中のメモリの先読み（prefetch）を取り消すので、後始末の「最中」に extract / dream /
 * skill-review の処理が起動されることはない。これがあるからプロセスは終了できる。
 * ink は自身の終了経路でのみこの合図を送るが、ここでのすべての終了は「このプロセスが
 * 終わる」ことを意味するので、この合図は特定のハンドラーではなく共有の後始末処理に属する。
 *
 * 冪等（idempotent）: 後始末の実行中に 2 回目の呼び出しがあると、最初の後始末と競合させずに
 * 待ち続ける（決して解決しない Promise を返す）。どちらにせよプロセスは終了するし、
 * 待ち続ける側の分岐が合図を再送することもない。
 * 【補足】戻り値型 Promise<never> は「正常には戻ってこない」ことを表す（never は値が存在しない型）。
 * 手順: 1) 再入チェック 2) ファイル監視の終了準備 3) LLM クライアントへ停止要求
 * 4) runExitCleanup() を await 5) exitCleanly(code) でプロセス終了。
 * `config.getLlmClient()?.` のオプショナルチェーンは、クライアント未初期化（null/undefined）なら呼ばない。
 */
export async function exitSession(
  config: Config,
  code: number,
): Promise<never> {
  if (exitInProgress) {
    // The first drain owns the exit; never run the chain twice.
    // 終了の主導権は最初の後始末が持つ。連鎖を 2 回実行してはならない。
    return new Promise<never>(() => {});
  }
  exitInProgress = true;
  prepareFileWatchersForProcessExit();
  config.getLlmClient()?.requestShutdown();
  try {
    await runExitCleanup();
  } catch {
    // runExitCleanup swallows per-cleanup errors already; belt and braces.
    // runExitCleanup は個々の後始末のエラーを既に握りつぶしているが、念のための二重の備え。
  }
  return exitCleanly(code);
}

/** TEST ONLY: reset the module-level exit latch between cases. （テスト専用: テストケース間でモジュールレベルの終了ラッチをリセットする） */
export function _resetExitLifecycleForTest(): void {
  exitInProgress = false;
}
