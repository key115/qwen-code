/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Broadcast delivery-outcome contract for send_message(to: "*") — #10072.
 *
 * Uses the real TeamManager (via TeamCoordinationHarness) so a delivery
 * rejects the same way it does in production: a recipient terminates
 * between the member snapshot and the send, its per-agent queue is
 * dropped, and sendMessage refuses the delivery.
 *
 * 日本語
 * send_message(to: "*")（全チームメイトへのブロードキャスト）の配送結果に関する契約テスト（#10072）。
 *
 * 本物の TeamManager を（TeamCoordinationHarness 経由で）使うので、配送の失敗は本番と同じ形で起きる:
 * メンバー一覧のスナップショットを取ってから送信するまでの間に受信者が終了し、
 * そのエージェント専用のキューが破棄され、sendMessage が配送を拒否する。
 *
 * 【補足】検証するのは 3 パターン:
 *   1. 一部だけ失敗 → エラーにはしないが「全員に送った」とは言わず、届かなかった相手の名前を出す
 *   2. 全員成功 → 「Message broadcast to all teammates.」と報告する
 *   3. 全員失敗 → エラーとして報告し、全員の名前を出す
 * 一部失敗を成功と報告すると、モデルが「全員が知っている」前提で作業を進めてしまうため重要。
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { SendMessageTool } from './send-message.js';
import { BackgroundTaskRegistry } from '../agents/background-tasks.js';
import type { ApprovalMode, Config } from '../config/config.js';
import type { TeamManager } from '../agents/team/TeamManager.js';
import { TeamCoordinationHarness } from '../agents/team/test-utils/coordination-harness.js';

// Mock Storage so all file I/O uses the harness's temp dir.
// Storage をモック化し、すべてのファイル I/O がハーネスの一時ディレクトリを使うようにする。
// 【補足】importOriginal で本物のモジュールを読み込み、getGlobalQwenDir だけ差し替える。
// __setMockGlobalDir はテストから一時ディレクトリを後から設定するための、テスト専用の裏口関数。
vi.mock('../config/storage.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../config/storage.js')>();
  let mockGlobalDir = '';
  return {
    ...original,
    Storage: {
      ...original.Storage,
      getGlobalQwenDir: () => mockGlobalDir,
      __setMockGlobalDir: (dir: string) => {
        mockGlobalDir = dir;
      },
    },
  };
});

import { Storage } from '../config/storage.js';

// 【補足】Storage の型には __setMockGlobalDir が無いので、キャストしてから呼ぶ。
function setMockDir(dir: string): void {
  (
    Storage as unknown as {
      __setMockGlobalDir: (d: string) => void;
    }
  ).__setMockGlobalDir(dir);
}

function makeConfig(teamManager: TeamManager): Config {
  return {
    getTeamManager: () => teamManager,
    getBackgroundTaskRegistry: () => new BackgroundTaskRegistry(),
    getApprovalMode: () => 'default' as ApprovalMode,
  } as unknown as Config;
}

describe('SendMessageTool — broadcast delivery outcomes (#10072)', () => {
  let harness: TeamCoordinationHarness | undefined;

  // 【補足】各テストの後に一時ディレクトリとスポーンしたチームメイトを片付ける。
  afterEach(async () => {
    await harness?.cleanup();
    harness = undefined;
  });

  async function createHarness(): Promise<TeamCoordinationHarness> {
    const h = await TeamCoordinationHarness.create();
    setMockDir(h.tmpDir);
    harness = h;
    return h;
  }

  // 【補足】to: '*' でブロードキャストの呼び出し（invocation）を組み立てる共通ヘルパー。
  function broadcastInvocation(h: TeamCoordinationHarness) {
    const tool = new SendMessageTool(makeConfig(h.teamManager));
    return tool.build({ to: '*', message: 'sync for everyone' });
  }

  it('does not claim complete success when a delivery is rejected', async () => {
    const h = await createHarness();
    await h.spawnTeammate('alice');
    const bob = await h.spawnTeammate('bob');

    // bob terminates between the member snapshot and the send: its
    // queue is dropped, so its delivery rejects while alice's lands.
    // bob はメンバー一覧のスナップショット後・送信前に終了する。キューが破棄されるので
    // bob への配送は拒否され、alice への配送だけが届く。
    await bob.shutdown();

    const result = await broadcastInvocation(h).execute(
      new AbortController().signal,
    );

    expect(result.error).toBeUndefined();
    // Must not claim that every teammate received the message…
    // 全チームメイトがメッセージを受け取ったと主張してはならない…
    expect(result.llmContent).not.toBe('Message broadcast to all teammates.');
    // …and must name the recipient that was not reached.
    // …そして届かなかった受信者の名前を示さなければならない。
    expect(String(result.llmContent)).toContain('bob');
  });

  it('still reports complete success when every delivery lands', async () => {
    const h = await createHarness();
    const alice = await h.spawnTeammate('alice');
    await h.spawnTeammate('bob');

    const result = await broadcastInvocation(h).execute(
      new AbortController().signal,
    );

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toBe('Message broadcast to all teammates.');
    await h.waitForMessages('alice', 1);
    await h.waitForMessages('bob', 1);
    expect(alice.getReceivedMessages()).toHaveLength(1);
  });

  it('reports failure when no delivery lands', async () => {
    const h = await createHarness();
    const alice = await h.spawnTeammate('alice');
    const bob = await h.spawnTeammate('bob');
    await alice.shutdown();
    await bob.shutdown();

    const result = await broadcastInvocation(h).execute(
      new AbortController().signal,
    );

    expect(result.error).toBeDefined();
    expect(result.llmContent).not.toBe('Message broadcast to all teammates.');
    expect(String(result.llmContent)).toContain('alice');
    expect(String(result.llmContent)).toContain('bob');
  });
});
