/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config 初期化後に 1 度だけ走らせる「起動後の準備処理」をまとめる。
// 現状はシェル（bash）のスナップショット事前作成と、システムプロンプトに入れる git 状態の
// 事前取得（prewarm）の 2 つ。どちらも結果を待たない「撃ちっぱなし（fire-and-forget）」で、
// 起動の待ち時間と重ねて実行することで最初の応答を速くする。
// 呼び出し元: startup/startupCoordinator.ts の runAfterConfigInitializedStartup() /
// runAfterAuthAttemptStartup()。

import {
  getSystemContext,
  prewarmShellProvider,
  runLogger,
  startupTaskId,
  type Config,
} from '@qwen-code/core';
import { registerCleanup } from '../utils/cleanup.js';

// 【補足】起動タスクの識別子。startupRuntime.runOnce() はこの ID ごとに Promise を記録するので、
// 何度呼ばれても実処理は 1 回だけになる（2 回目以降は同じ Promise を返す）。
const POST_CONFIG_STARTUP_TASK = startupTaskId<boolean>(
  'lifecycle:post-config',
);

// 【補足】認証試行後のフック。オープンソース版では何もしない（製品版で処理を差し込むための口【推測】）。
export function runAfterAuthAttemptStartup(_config: Config): Promise<void> {
  return Promise.resolve();
}

export function runAfterConfigInitializedStartup(
  config: Config,
): Promise<boolean> {
  if (!config.isInitialized?.()) {
    runLogger.debug(
      '[startup] Skipping config-initialized lifecycle before config.initialize()',
    );
    return Promise.resolve(false);
  }

  // 【補足】組み込みプラグインの登録が済んでいれば、ホスト（CLI）側の準備完了を通知する。
  if (config.getBuiltinPluginContributions()?.isReady())
    config.getBuiltinPluginContributions()!.markHostReady();

  // 【補足】runOnceWhenReady('base', ...) は起動ゲート 'base' が開くのを待ってから、
  // taskId 単位で 1 回だけ処理を実行する（packages/harness/core/src/startup/startupRuntime.ts）。
  return config
    .getStartupRuntime()
    .runOnceWhenReady(
      'base',
      { taskId: POST_CONFIG_STARTUP_TASK },
      async () => {
        await runAfterConfigInitializedStartupOnce(config);
        return true;
      },
    );
}

async function runAfterConfigInitializedStartupOnce(
  config: Config,
): Promise<void> {
  startShellSnapshotPrewarm(config);

  // Git status is part of the system prompt, so the first turn cannot start
  // until it has been collected. Collecting it here overlaps the git commands
  // with the rest of startup instead of the user's first request — most
  // visible under `-p`, where startup is immediately followed by a submit and
  // nothing masks the latency.
  // Git の状態はシステムプロンプトの一部なので、
  // 初回ターンは取得完了を待つ。起動処理と並行して git
  // コマンドを実行すれば、最初のリクエストが待たずに済む。
  // 起動直後に送信する `-p` では、待ち時間の違いが
  // 特に分かりやすい。
  startGitSystemContextPrewarm(config);
}

function startGitSystemContextPrewarm(config: Config): void {
  try {
    // Running git against a directory the user has not approved yet would put
    // repository probing ahead of the trust decision. Untrusted folders keep
    // paying the collection cost on their first turn instead.
    // 未承認のディレクトリで先に git を実行すると、
    // 信頼判定より先にリポジトリを調べてしまう。未信頼フォルダーは
    // 従来どおり、初回ターンの開始時に取得する。
    if (!config.isTrustedFolder()) {
      runLogger.debug(
        '[system-context] git prewarm skipped: folder not trusted',
      );
      return;
    }

    const startedAt = Date.now();
    const sessionId = config.getSessionId();
    const cwd = config.getWorkingDir();
    // 【補足】CLI 終了時（cleanup）に実行中の git コマンドを中断できるよう AbortController を作る。
    // AbortController は中断要求を出す側、signal は受け取る側（Java の Future.cancel に近い仕組み）。
    const abortController = new AbortController();
    registerCleanup(() =>
      abortController.abort(
        new Error('Git system context prewarm cancelled during cleanup'),
      ),
    );

    runLogger.log(
      `[system-context] git prewarm scheduled session_id=${sessionId} cwd=${cwd}`,
    );

    // No need to wait for worktree settings: resolving them only fills in
    // metadata and never changes the working directory. The paths that do move
    // it (worktree enter/exit/resume) clear the prompt caches explicitly, and
    // the snapshot is keyed by directory, so a stale prewarm goes unused rather
    // than describing the wrong repository.
    // ワークツリーの設定を解決しても、メタデータが埋まるだけで
    // 作業ディレクトリは変わらないので待つ必要はない。enter/exit/resume の
    // ように実際に移動する経路はプロンプトのキャッシュを明示的に消す。
    // スナップショットもディレクトリ単位なので、事前取得が古くなっても別の
    // リポジトリの情報を使うことはない。
    // 【補足】`void` は Promise を待たずに捨てることを明示する書き方（lint の floating promise 警告対策）。
    // 結果は getSystemContext 側でキャッシュされ、初回ターンのプロンプト生成時に再利用される【推測】。
    void getSystemContext(sessionId, cwd, {
      signal: abortController.signal,
    }).then(
      (systemContext) => {
        runLogger.log(
          `[system-context] git prewarm completed duration_ms=${Date.now() - startedAt} has_git_status=${'gitStatus' in systemContext}`,
        );
      },
      (err: unknown) => {
        if (abortController.signal.aborted) {
          runLogger.log(
            `[system-context] git prewarm cancelled duration_ms=${Date.now() - startedAt}`,
          );
          return;
        }
        runLogger.warn(
          `[system-context] git prewarm failed duration_ms=${Date.now() - startedAt}:`,
          err instanceof Error ? err.message : err,
        );
      },
    );
  } catch (err) {
    runLogger.warn(
      '[system-context] git prewarm scheduling failed:',
      err instanceof Error ? err.message : err,
    );
  }
}

// 【補足】Bash ツールが登録されていれば、シェル環境のスナップショット（初期化済みの環境変数や
// エイリアスなど）を事前に作っておき、最初のシェルコマンド実行を速くする。失敗しても debug ログのみ。
function startShellSnapshotPrewarm(config: Config): void {
  try {
    if (!config.getToolRegistry().getTool('Bash')) {
      return;
    }

    const abortController = new AbortController();
    registerCleanup(() => abortController.abort());
    void prewarmShellProvider('bash', {
      signal: abortController.signal,
    }).catch((err: unknown) => {
      runLogger.debug(
        '[Shell] snapshot prewarm failed:',
        err instanceof Error ? err.message : err,
      );
    });
  } catch (err) {
    runLogger.debug(
      '[Shell] snapshot prewarm scheduling failed:',
      err instanceof Error ? err.message : err,
    );
  }
}
