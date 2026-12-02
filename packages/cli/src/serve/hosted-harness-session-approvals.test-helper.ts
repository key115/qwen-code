/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SESSION_ID,
  settleTimeoutMs,
  state,
} from './hosted-harness-session.test-helper.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

// 【補足】このファイルの役割: Hosted ハーネスセッションのツール承認（approval）系テストで共有するテスト補助。
// 共通の土台（state・SESSION_ID 等）は hosted-harness-session.test-helper.ts にあり、ここはその上に
// 「外部ワークスペース（HostedWorkspaceBroker）を常に成功するモックに差し替える」準備をまとめている。
// 利用元: hosted-harness-session.approvals.test.ts、extensions.test.ts、file-rewind.test.ts、mcp-management.test.ts。
// テストファイルではないので、それ自体は describe/it を持たない（*.test-helper.ts）。

// 【補足】describe ブロック内で呼ぶと、各テスト前後のセットアップ／後片付けを登録する関数。
// beforeEach: 一時ディレクトリを作って state.root に設定し、モデルモック（state.model）を初期化し、
//   Broker の各メソッド（workspaceContext / fileHistory / warm / acquire / prepare / execute 等）を
//   vi.spyOn(...prototype, ...) で成功応答に差し替える。実際のランタイムやネットワークに依存せず、
//   承認フローのロジックだけを検証するため。
// afterEach: モックを戻し、一時ディレクトリを削除する。
function useToolApprovals() {
  beforeEach(async () => {
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'workspaceContext',
    ).mockResolvedValue([]);
    state.root = await mkdtemp(path.join(tmpdir(), 'hosted-harness-test-'));
    state.model.mockReset();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'fileHistory').mockResolvedValue({
      ownerSessionId: SESSION_ID,
      snapshots: [],
      files: {},
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockImplementation(
      async () => randomUUID(),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(state.root, {
      recursive: true,
      force: true,
      // A wake pump's final writes can still be in flight at teardown.
      // 後片付けの時点でも、ウェイクポンプ（起床処理）の最後の書き込みがまだ進行中のことがある（ので削除を再試行する）。
      maxRetries: 5,
      retryDelay: 100,
    });
  });
}

// Turns commit and sync several records, which can take over a second
// on a busy host.
// ターンは複数の記録をコミット・同期するので、負荷の高いホストでは 1 秒以上かかることがある。
// 【補足】vi.waitFor は check が例外を投げなくなる（または値を返す）までポーリングで待つ Vitest のユーティリティ。
// タイムアウトはテストタスクの制限時間から算出した settleTimeoutMs() に合わせる。
const waitFor = <T>(check: () => T | Promise<T>) =>
  vi.waitFor(check, { timeout: settleTimeoutMs() });

// 【補足】ファイル系ワークスペースプロファイル名。テストでセッション作成時のプロファイル指定に使う。
const files = 'hosted-workspace-files/1';

export { files, waitFor, useToolApprovals };
