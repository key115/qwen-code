/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「セッション単位」の情報（セッション ID・プロジェクトディレクトリ・
// 有効なモデル）を、プロセス全体のグローバル変数ではなくセッションごとに保持するための小さな仕組み。
// 1 プロセスで複数セッションを扱うデーモンモード（packages/cli/src/serve/**）で、各セッションが
// 起動するシェル/サブプロセスへ正しい値を環境変数として渡すために使う。
// 読み取り側: packages/core/src/services/shellContextEnv.ts（getShellContextEnvVars）。
// 書き込み側: マップ登録は packages/core/src/config/config.ts、sessionIdContext.run() は
// packages/cli/src/serve/managed-runtime-*.ts や packages/cli/src/acp-integration/acpAgent.ts など。

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-async-context session ID, mirroring {@link promptIdContext}.
 *
 * `QWEN_CODE_SESSION_ID` historically lived only in `process.env`, which is
 * a single process-global slot. That is fine for the interactive CLI (one
 * session per process, switched via `Config.startNewSession()`), but breaks
 * in daemon mode where one process hosts many concurrent sessions: only the
 * first `Config` ever claims the env slot (see `sessionEnvClaimed` in
 * config.ts), so shells spawned by every later session would read a stale
 * session ID.
 *
 * Daemon-style hosts should wrap each session's execution entry points in
 * `sessionIdContext.run(sessionId, ...)`. `getShellContextEnvVars()` prefers
 * this context over `process.env`, falling back to the env var so the
 * single-session CLI behavior is unchanged.
 *
 * 日本語
 * 非同期コンテキストごとのセッション ID。{@link promptIdContext} と同じ仕組み。
 *
 * `QWEN_CODE_SESSION_ID` は歴史的に `process.env` にのみ置かれてきたが、これはプロセス全体で
 * 1 つしかない枠である。対話型 CLI（1 プロセス 1 セッションで、`Config.startNewSession()` で
 * 切り替える）ではそれで問題ないが、1 プロセスが多数のセッションを同時に抱えるデーモンモードでは
 * 破綻する: env の枠を確保できるのは最初の `Config` だけ（config.ts の `sessionEnvClaimed` 参照）
 * なので、以降のセッションが起動するシェルは古いセッション ID を読んでしまう。
 *
 * デーモン型のホストは、各セッションの実行エントリーポイントを
 * `sessionIdContext.run(sessionId, ...)` で囲むべきである。`getShellContextEnvVars()` は
 * `process.env` よりこのコンテキストを優先し、無ければ環境変数にフォールバックするので、
 * 単一セッションの CLI の挙動は変わらない。
 *
 * 【補足】AsyncLocalStorage は Java の ThreadLocal に相当する Node.js の仕組みで、run() の中で
 * 開始された非同期処理（await の続き・コールバック）からも getStore() で同じ値を取り出せる。
 * 読み取り側: packages/core/src/services/shellContextEnv.ts の getShellContextEnvVars()。
 */
export const sessionIdContext = new AsyncLocalStorage<string>();

/**
 * Each session's project dir, keyed by its session id.
 *
 * A subprocess needs this to find the harness's records for *its* session, and
 * cannot recompute it: the project dir is derived from the session's launch cwd,
 * and a subprocess may have `cd`-ed elsewhere (the /review skill moves into a PR
 * worktree). So it is passed down through the environment.
 *
 * A single process-global slot would be wrong for the same reason a single
 * session-id slot is: in daemon mode one process serves many sessions, the slot
 * holds whichever booted first, and every later session would hand its
 * subprocesses another session's directory. Keyed on the session, it is right for
 * all of them.
 *
 * 日本語
 * 各セッションのプロジェクトディレクトリ。セッション ID をキーにする。
 *
 * サブプロセスは「自分の」セッションに対応するハーネスの記録を見つけるためにこれを必要とし、
 * 自力では再計算できない: プロジェクトディレクトリはセッション起動時の cwd から導出されるが、
 * サブプロセスは別の場所へ `cd` しているかもしれない（/review スキルは PR のワークツリーへ移動する）。
 * そのため環境変数を通じて渡す。
 *
 * プロセス全体で 1 つの枠にするのは、セッション ID の枠が 1 つではいけないのと同じ理由で誤り:
 * デーモンモードでは 1 プロセスが多数のセッションを処理し、枠には最初に起動したセッションの値が入り、
 * 以降のすべてのセッションが自分のサブプロセスに他セッションのディレクトリを渡してしまう。
 * セッションをキーにすれば全セッションで正しくなる。
 * 【補足】読み取り側: packages/core/src/services/shellContextEnv.ts（getSessionProjectDir）。
 */
const projectDirBySession = new Map<string, string>();

// 【補足】登録。空文字の sessionId / projectDir は無視する。
// 呼び出し元: packages/core/src/config/config.ts（Config 初期化時に this.storage.getProjectDir() を登録）。
export function registerSessionProjectDir(
  sessionId: string,
  projectDir: string,
): void {
  if (sessionId && projectDir) projectDirBySession.set(sessionId, projectDir);
}

export function getSessionProjectDir(sessionId: string): string | undefined {
  return projectDirBySession.get(sessionId);
}

/**
 * Drop a session's entry when it ends.
 *
 * The map would otherwise grow one entry per session for the life of a daemon
 * process. A session's own dispose path calls this; a single-session CLI never
 * needs to, since the process is the session.
 *
 * 日本語
 * セッション終了時にそのエントリーを削除する。
 *
 * そうしないと、デーモンプロセスの存続期間中、セッションごとに 1 エントリーずつマップが増え続ける
 * （メモリリーク）。セッション自身の破棄（dispose）処理がこれを呼ぶ。単一セッションの CLI では
 * プロセス＝セッションなので呼ぶ必要はない。
 */
export function unregisterSessionProjectDir(sessionId: string): void {
  projectDirBySession.delete(sessionId);
}

/**
 * Each session's active model id, keyed by its session id.
 *
 * A subprocess that reports which model ran (the /review compose step) needs
 * the model that is ACTIVE in this session, and settings files are not a
 * substitute: they miss /model switches and, under QWEN_HOME isolation,
 * describe a different home entirely. So the live model is passed down through
 * the environment.
 *
 * Keyed on the session for the same reason the project dir is: a single
 * process-global slot holds whichever session booted first, and in daemon mode
 * every later session would then hand its subprocesses another session's model
 * — a confidently-wrong id, worse than an absent one.
 *
 * 日本語
 * 各セッションで現在有効なモデル ID。セッション ID をキーにする。
 *
 * どのモデルで実行したかを報告するサブプロセス（/review の compose ステップ）は、このセッションで
 * 「現在有効な」モデルを必要とし、設定ファイルでは代用できない: 設定ファイルには /model による切り替えが
 * 反映されず、QWEN_HOME による分離下ではまったく別のホームを記述している。そのため実際のモデルを
 * 環境変数経由で渡す。
 *
 * プロジェクトディレクトリと同じ理由でセッションをキーにする: プロセス全体で 1 つの枠には最初に起動した
 * セッションの値が入り、デーモンモードでは以降の全セッションが他セッションのモデルを
 * サブプロセスに渡してしまう — 自信満々に間違った ID は、ID が無いよりも悪い。
 */
const modelBySession = new Map<string, string>();

/**
 * The same model qualified by WHERE it resolves — `<model>@<8 hex of
 * authType+baseUrl>` — keyed per session for the reason above, and for one
 * more: a bare id is unique only inside one provider configuration, so a
 * session handed ANOTHER session's qualification is handed a confidently
 * wrong answer that passes gates the coarse id would have failed.
 *
 * 日本語
 * 同じモデルを「どこで解決されるか」で修飾したもの — `<model>@<authType+baseUrl の 16 進 8 桁>` —。
 * 上記の理由に加えてもう 1 つの理由でセッションごとに保持する: 素の ID は 1 つのプロバイダー設定の
 * 中でしか一意でないため、他セッションの修飾付き ID を渡されたセッションは、粗い ID なら通らなかった
 * チェック（ゲート）を通過してしまう、自信満々に間違った答えを渡されることになる。
 */
const modelIdentityBySession = new Map<string, string>();

// 【補足】モデル（と任意の識別子）を登録する。
// 呼び出し元: packages/core/src/config/config.ts（モデル確定・切り替え時に
// registerSessionModel(this.sessionId, model, this.resolvedModelIdentity()) を呼ぶ）。
export function registerSessionModel(
  sessionId: string,
  model: string,
  identity?: string,
): void {
  if (!sessionId || !model) return;
  modelBySession.set(sessionId, model);
  // Registered together, dropped together: an identity left behind by an
  // earlier model would qualify the wrong one.
  // モデルと識別子は一緒に登録し、一緒に削除する: 以前のモデルの識別子が残っていると、
  // 別のモデルを誤って修飾してしまう。
  if (identity) modelIdentityBySession.set(sessionId, identity);
  else modelIdentityBySession.delete(sessionId);
}

export function getSessionModel(sessionId: string): string | undefined {
  return modelBySession.get(sessionId);
}

export function getSessionModelIdentity(sessionId: string): string | undefined {
  return modelIdentityBySession.get(sessionId);
}

/**
 * Drop a session's entry when it ends, for the same reason as
 * {@link unregisterSessionProjectDir}: the map would otherwise grow one entry
 * per session for the life of a daemon process.
 *
 * 日本語
 * セッション終了時にそのエントリーを削除する。理由は {@link unregisterSessionProjectDir} と同じ:
 * そうしないとデーモンプロセスの存続期間中、セッションごとに 1 エントリーずつマップが増え続ける。
 */
export function unregisterSessionModel(sessionId: string): void {
  modelBySession.delete(sessionId);
  modelIdentityBySession.delete(sessionId);
}
