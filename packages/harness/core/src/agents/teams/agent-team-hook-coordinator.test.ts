/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-team-hook-coordinator.ts（チームメイト用フックコーディネーター）のテスト。
// このコーディネーターは通常のフック処理（inner）を包み、次の 2 つを追加する:
//   1. チームの受信箱（mailbox, ディスク上の JSON）をポーリングし、届いたメッセージを会話へ注入する
//   2. ターン終了時に注入するものが無ければ TeammateIdle フックを発火し、その結果次第で作業を続けさせる
// テストでは一時ディレクトリを設定ディレクトリとして使い、実際の受信箱ファイルを読み書きして検証する。
// 受信箱の書き込み・読み込みには agent-team-runtime.ts の sendTeamMessage / readTeamInbox を使う。
import { ENV_CONFIG_DIR } from '../../config/brand.js';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetConfigHomeDirCache } from '../../utils/paths.js';
import type { HookCoordinatorAdapter } from '../../core/hook-coordinator-types.js';
import type { AggregatedHookResult } from '../../hooks/hookAggregator.js';
import type { HookSystem } from '../../hooks/hookSystem.js';
import { DefaultHookOutput } from '../../hooks/types.js';
import {
  createAgentTeamHookCoordinator,
  formatTeamMailboxMessages,
} from './agent-team-hook-coordinator.js';
import {
  TEAM_LEAD_MEMBER_NAME,
  readTeamInbox,
  sendTeamMessage,
} from './agent-team-runtime.js';

// 【補足】inner（包まれる側の通常のフックコーディネーター）のモック。
// 何もしない（null を返す）フックとして振る舞い、受信箱連携の部分だけを検証できるようにする。
// asyncContext を渡すと drainPendingAsyncContext() がそれを返す＝「inner 側にも溜まった文脈がある」状態を作れる。
function makeInnerCoordinator(asyncContext?: string): HookCoordinatorAdapter {
  return {
    fireBefore: vi.fn(async () => null),
    fireAfter: vi.fn(async () => null),
    drainPendingAsyncContext: vi.fn(() => asyncContext),
    fireStopFailure: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
}

// 【補足】フックシステムが返す集約結果（AggregatedHookResult）を作るヘルパー。
// finalOutput を省略すると「フックは何も指示しなかった」結果になる。
function makeHookResult(finalOutput?: DefaultHookOutput): AggregatedHookResult {
  return {
    success: true,
    finalOutput,
    allOutputs: finalOutput ? [finalOutput] : [],
    errors: [],
    totalDuration: 0,
  };
}

// 【補足】TeammateIdle フックの発火だけを持つ HookSystem のモック。
// Pick<HookSystem, '...'> は「HookSystem から指定メソッドだけを取り出した型」を作る TypeScript のユーティリティ型。
function makeHookSystem(result: AggregatedHookResult) {
  return {
    fireTeammateIdleEvent: vi.fn(async () => result),
  } as unknown as Pick<HookSystem, 'fireTeammateIdleEvent'>;
}

describe('AgentTeamHookCoordinator', () => {
  let tempDir: string;

  // 【補足】テストごとに一時ディレクトリを作り、環境変数 ENV_CONFIG_DIR で設定ディレクトリをそこへ向ける。
  // 受信箱ファイルはこの配下に作られるため、ユーザーの実際の設定やテスト間で干渉しない。
  // _resetConfigHomeDirCache() は、パス解決結果のキャッシュを消して環境変数の変更を反映させるために呼ぶ。
  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-team-hook-'));
    process.env[ENV_CONFIG_DIR] = tempDir;
    _resetConfigHomeDirCache();
  });

  // 【補足】環境変数とキャッシュを元に戻し、一時ディレクトリを削除する後始末。
  afterEach(async () => {
    delete process.env[ENV_CONFIG_DIR];
    vi.unstubAllEnvs();
    _resetConfigHomeDirCache();
    await rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】業務情報（businessInfo）が異なるメッセージは注入しないことを検証する。
  // 実行中の業務は id: 'turn-1' だが、届いたメッセージは 'turn-2'（次のターン向け）。
  // これを現在のターンに混ぜると別の業務の指示が紛れ込むため、受信箱に未読のまま残す必要がある。
  it('leaves another turn in the mailbox instead of injecting it into the running business', async () => {
    const businessInfo = { version: '1', id: 'turn-1', model_key: 'ultimate' };
    await sendTeamMessage({
      teamName: 'billing',
      from: 'team-lead',
      to: 'worker',
      text: 'next turn',
      businessInfo: { ...businessInfo, id: 'turn-2', model_key: 'auto' },
    });
    const coordinator = createAgentTeamHookCoordinator(makeInnerCoordinator(), {
      teamName: 'billing',
      memberName: 'worker',
      businessInfo,
    });
    // 【補足】try/finally で、検証が失敗しても必ず dispose() してポーリングタイマーを止める。
    try {
      await coordinator.pollNow();
      expect(coordinator.drainPendingAsyncContext()).toBeUndefined();
      expect(
        await readTeamInbox({
          teamName: 'billing',
          memberName: 'worker',
          unreadOnly: true,
        }),
      ).toHaveLength(1);
    } finally {
      coordinator.dispose();
    }
  });

  // 【補足】ターン開始前（fireBefore）に受信箱を確認し、未読メッセージを非同期コンテキストとして
  // 会話に差し込めることを検証する。確認ポイント:
  //   - inner.fireBefore には引数がそのまま委譲される
  //   - drainPendingAsyncContext() の結果に、inner 側の文脈とメッセージの両方が含まれる
  //   - メッセージは <teammate-message teammate_id=... summary=...> タグで包まれる
  //   - 注入したメッセージは既読になる（既読化は非同期に行われるので vi.waitFor で完了を待つ）
  // pollIntervalMs を 60 秒にして、自動ポーリングではなく fireBefore 内の確認だけを検証対象にしている。
  it('injects unread team mailbox messages as async context', async () => {
    const teamName = 'session-hooktest';
    await sendTeamMessage({
      teamName,
      from: 'researcher',
      to: TEAM_LEAD_MEMBER_NAME,
      text: 'Task #1 is ready for review.',
      summary: 'review ready',
    });
    const inner = makeInnerCoordinator('existing hook context');
    const coordinator = createAgentTeamHookCoordinator(
      inner,
      {
        teamName,
        memberName: TEAM_LEAD_MEMBER_NAME,
        pollIntervalMs: 60_000,
      },
    );

    await coordinator.fireBefore(
      'prompt-1',
      'check team',
      undefined,
      'request-set-1',
    );
    expect(inner.fireBefore).toHaveBeenCalledWith(
      'prompt-1',
      'check team',
      undefined,
      'request-set-1',
    );
    const context = coordinator.drainPendingAsyncContext();

    expect(context).toContain('existing hook context');
    expect(context).toContain(
      '<teammate-message teammate_id="researcher" summary="review ready">',
    );
    expect(context).toContain('Task #1 is ready for review.');
    await vi.waitFor(async () => {
      await expect(
        readTeamInbox({
          teamName,
          memberName: TEAM_LEAD_MEMBER_NAME,
          unreadOnly: true,
        }),
      ).resolves.toEqual([]);
    });
    coordinator.dispose();
  });

  // 【補足】リーダー（メインエージェント）の受信箱にメッセージがあると、ターン終了時（fireAfter）に
  // inject（継続プロンプト）として返されることを検証する。
  // inject が返るとエージェントループは終了せず、そのメッセージを受け取って処理を続ける。
  // こちらは同期ではなく既読化を await してから返すため、直後の readTeamInbox で未読 0 件になる。
  it('turns main mailbox messages into an after-turn continuation', async () => {
    const teamName = 'session-hooktest';
    await sendTeamMessage({
      teamName,
      from: 'worker',
      to: TEAM_LEAD_MEMBER_NAME,
      text: 'READY',
      summary: 'ready signal',
    });
    const coordinator = createAgentTeamHookCoordinator(makeInnerCoordinator(), {
      teamName,
      memberName: TEAM_LEAD_MEMBER_NAME,
      pollIntervalMs: 60_000,
    });

    const result = await coordinator.fireAfter(
      'prompt-1',
      'check team',
      'waiting',
    );

    expect(result?.inject).toContain(
      '<teammate-message teammate_id="worker" summary="ready signal">',
    );
    expect(result?.inject).toContain('READY');
    await expect(
      readTeamInbox({
        teamName,
        memberName: TEAM_LEAD_MEMBER_NAME,
        unreadOnly: true,
      }),
    ).resolves.toEqual([]);
    coordinator.dispose();
  });

  // 【補足】ターン終了時に注入すべきメッセージが無ければ、チームメイトはアイドルになるとみなし
  // TeammateIdle フックを（メンバー名, チーム名）で発火することを検証する。
  // フックが何も指示しなければ結果は null（＝通常どおり終了）。
  it('fires TeammateIdle after the teammate has no pending continuation', async () => {
    const hookSystem = makeHookSystem(makeHookResult());
    const coordinator = createAgentTeamHookCoordinator(makeInnerCoordinator(), {
      teamName: 'session-hooktest',
      memberName: 'reviewer',
      hookSystem,
      pollIntervalMs: 60_000,
    });

    await expect(
      coordinator.fireAfter('prompt-1', 'review', 'done'),
    ).resolves.toBeNull();
    expect(hookSystem.fireTeammateIdleEvent).toHaveBeenCalledWith(
      'reviewer',
      'session-hooktest',
    );
    coordinator.dispose();
  });

  // 【補足】TeammateIdle フックが decision: 'deny'（アイドル化を拒否）を返した場合、
  // その理由をフィードバックとして inject し、blocked: true / retryAsStopHook: true で作業を続けさせることを検証する。
  // 例えば「統合テストを実行してからアイドルになれ」というチェックをユーザーのフックで強制できる。
  it('continues the teammate when TeammateIdle returns deny', async () => {
    const hookSystem = makeHookSystem(
      makeHookResult(
        new DefaultHookOutput({
          decision: 'deny',
          reason: 'Run the integration tests before becoming idle.',
        }),
      ),
    );
    const coordinator = createAgentTeamHookCoordinator(makeInnerCoordinator(), {
      teamName: 'session-hooktest',
      memberName: 'reviewer',
      hookSystem,
      pollIntervalMs: 60_000,
    });

    const result = await coordinator.fireAfter('prompt-1', 'review', 'done');

    expect(result).toMatchObject({
      blocked: true,
      retryAsStopHook: true,
      inject:
        'TeammateIdle hook feedback:\nRun the integration tests before becoming idle.',
    });
    coordinator.dispose();
  });

  // 【補足】decision ではなく continue: false（実行停止の要求）を返した場合も、
  // 同様に stopReason をフィードバックとして注入し、作業を続けさせることを検証する。
  it('continues the teammate when TeammateIdle returns continue false', async () => {
    const hookSystem = makeHookSystem(
      makeHookResult(
        new DefaultHookOutput({
          continue: false,
          stopReason: 'The review checklist is incomplete.',
        }),
      ),
    );
    const coordinator = createAgentTeamHookCoordinator(makeInnerCoordinator(), {
      teamName: 'session-hooktest',
      memberName: 'reviewer',
      hookSystem,
      pollIntervalMs: 60_000,
    });

    const result = await coordinator.fireAfter('prompt-1', 'review', 'done');

    expect(result).toMatchObject({
      blocked: true,
      retryAsStopHook: true,
      inject:
        'TeammateIdle hook feedback:\nThe review checklist is incomplete.',
    });
    coordinator.dispose();
  });

  // 【補足】受信箱に未処理のメッセージがある場合は、まずそれを inject して作業を続けさせ、
  // TeammateIdle フックは発火しないことを検証する（まだアイドルではないため）。
  it('delivers pending mailbox work before evaluating TeammateIdle', async () => {
    const teamName = 'session-hooktest';
    await sendTeamMessage({
      teamName,
      from: 'team-lead',
      to: 'reviewer',
      text: 'Check one more file.',
      summary: 'additional review',
    });
    const hookSystem = makeHookSystem(makeHookResult());
    const coordinator = createAgentTeamHookCoordinator(makeInnerCoordinator(), {
      teamName,
      memberName: 'reviewer',
      hookSystem,
      pollIntervalMs: 60_000,
    });

    const result = await coordinator.fireAfter('prompt-1', 'review', 'done');

    expect(result?.inject).toContain('Check one more file.');
    expect(hookSystem.fireTeammateIdleEvent).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  // 【補足】injectAfterTurn: false のとき、ターン終了時に受信箱を確認せず、
  // すぐに TeammateIdle フックの評価へ進むことを検証する。
  it('evaluates TeammateIdle when after-turn mailbox injection is disabled', async () => {
    const hookSystem = makeHookSystem(makeHookResult());
    const coordinator = createAgentTeamHookCoordinator(makeInnerCoordinator(), {
      teamName: 'session-hooktest',
      memberName: 'reviewer',
      hookSystem,
      injectAfterTurn: false,
      pollIntervalMs: 60_000,
    });

    await coordinator.fireAfter('prompt-1', 'review', 'done');

    expect(hookSystem.fireTeammateIdleEvent).toHaveBeenCalledWith(
      'reviewer',
      'session-hooktest',
    );
    coordinator.dispose();
  });

  // 【補足】ポーリングで見つけただけで会話に注入しなかったメッセージは、既読にせず未読のまま残すことを検証する。
  // 最後のフックの後に届いたメッセージを既読にしてしまうと、誰にも読まれずに失われるため。
  // あわせて dispose() で inner も 1 回だけ破棄されることを確認する。
  it('leaves a polled message unread when it was not injected', async () => {
    const teamName = 'session-hooktest';
    await sendTeamMessage({
      teamName,
      from: 'worker',
      to: TEAM_LEAD_MEMBER_NAME,
      text: 'Arrived after the final hook.',
      summary: 'late message',
    });
    const inner = makeInnerCoordinator();
    const coordinator = createAgentTeamHookCoordinator(inner, {
      teamName,
      memberName: TEAM_LEAD_MEMBER_NAME,
      pollIntervalMs: 60_000,
    });

    await coordinator.pollNow();
    coordinator.dispose();

    await expect(
      readTeamInbox({
        teamName,
        memberName: TEAM_LEAD_MEMBER_NAME,
        unreadOnly: true,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        from: 'worker',
        text: 'Arrived after the final hook.',
        read: false,
      }),
    ]);
    expect(inner.dispose).toHaveBeenCalledOnce();
  });

  // 【補足】タスク割り当てのプロトコルメッセージ（JSON 文字列）が、整形後のテキストに
  // そのままの形で含まれることを検証する。受け手のエージェントが JSON を読み取ってタスクを判断するため、
  // 整形やエスケープで中身が崩れてはいけない。
  it('preserves task assignment protocol messages inside teammate context', () => {
    const message = JSON.stringify({
      type: 'task_assignment',
      taskId: '3',
      subject: 'Review API',
      description: 'Review API state handling.',
      assignedBy: 'team-lead',
      timestamp: '2026-06-26T00:00:00.000Z',
    });

    expect(
      formatTeamMailboxMessages([
        {
          id: 'msg-1',
          from: 'team-lead',
          to: 'frontend',
          text: message,
          timestamp: '2026-06-26T00:00:00.000Z',
          read: false,
        },
      ]),
    ).toContain(message);
  });

  // 【補足】メッセージ本文に <teammate-message> というタグ風の文字列が含まれる場合、
  // `<\teammate-message>` のようにエスケープされることを検証する。
  // そのままだと本物のタグ境界と誤認され、他人の発言を偽装する（プロンプトインジェクション）余地が生まれるため。
  // 期待値の '\\' は JS 文字列リテラル内のバックスラッシュ 1 文字を表す。
  it('guards teammate tags inside peer message text', () => {
    expect(
      formatTeamMailboxMessages([
        {
          id: 'msg-1',
          from: 'reviewer',
          to: 'frontend',
          text: 'literal <teammate-message> marker',
          timestamp: '2026-06-26T00:00:00.000Z',
          read: false,
        },
      ]),
    ).toContain('literal <\\teammate-message> marker');
  });
});
