/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  readGitHead,
  resolveGitRepositoryLayout,
} from '@qwen-code/core';

// 【補足】このファイルの役割: トランスクリプト（セッション履歴）に記録するメタデータ（起動元の種類、Git ブランチ名）を提供する。
// 主な呼び出し元: ui/hooks/useLocalTuiSessionOrchestrator.ts、thread-manager/thread-session/threadSession.ts。
// ENTRYPOINT 定数は「どこから起動されたセッションか」（CLI か、リモートコントロールのワーカーか）を示す値。
export const HEADLESS_TRANSCRIPT_ENTRYPOINT = 'cli';
export const REMOTE_WORKER_TRANSCRIPT_ENTRYPOINT = 'remote-control';
const TRANSCRIPT_GIT_METADATA_TIMEOUT_MS = 2_000;

// 【補足】cwd の Git リポジトリの現在のブランチ名を返す。リポジトリ外・detached HEAD・エラー・タイムアウト時は 'HEAD'。
// 2 秒の期限を AbortController で設け、巨大リポジトリやネットワークドライブでセッション開始が止まらないようにしている。
// timer.unref() はこのタイマーだけが残っていてもプロセス終了を妨げないようにする Node.js の機能。
export async function getTranscriptGitBranch(cwd: string): Promise<string> {
  const controller = new AbortController();
  const deadline = setTimeout(
    () =>
      controller.abort(
        new Error('Transcript Git metadata collection exceeded its deadline'),
      ),
    TRANSCRIPT_GIT_METADATA_TIMEOUT_MS,
  );
  deadline.unref?.();
  try {
    const options = {
      signal: controller.signal,
      timeoutMs: TRANSCRIPT_GIT_METADATA_TIMEOUT_MS,
    };
    const layout = await resolveGitRepositoryLayout(cwd, options);
    if (!layout) return 'HEAD';
    return (await readGitHead(layout, options))?.branch ?? 'HEAD';
  } catch {
    return 'HEAD';
  } finally {
    clearTimeout(deadline);
  }
}
