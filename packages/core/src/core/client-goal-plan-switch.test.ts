/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  Config,
  ApprovalMode,
  deriveApprovalModeConfig,
} from '../config/config.js';
import { createGoalRuntime } from '../goals/goal-runtime.js';
import { LlmClient } from './client.js';

// 【補足】このファイルの役割: ユーザーが承認した Goal（propose_goal ツールで提案された長期目標）の
// 「保留中の承認（pending goal proposal）」と Plan モード（読み取り専用の計画モード）の相互作用を検証する。
// 対象は ./client.ts の LlmClient.settlePendingGoalProposal()（ターン終了時に保留承認を確定させる private メソッド）。
// 仕組み（config/config.ts）:
//   - setPendingGoalProposal() は承認ごとに AbortController を作り、その signal を approvalSignal として保存する。
//   - setApprovalMode(PLAN) に入ると（派生 Config でなければ）その controller を abort して承認を「取り消し」にする。
//   - goals/goal-tools.ts の applyPendingGoalProposal() は approvalSignal が abort 済みなら
//     「approval was revoked」を返して Goal を作らない。
// Plan モードは「何も変更しない」ことを保証するモードなので、承認済みでも Goal 作成という
// 状態変更を起こしてはならない、というのが検証の主旨。

describe('approved Goal proposals and Plan mode', () => {
  // 【補足】テストごとに作った一時ディレクトリ。afterEach で splice(0)（配列を空にしつつ中身を取り出す）して削除する。
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      directories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  // 【補足】共通セットアップ:
  // 1. 一時ディレクトリを作業ディレクトリとして本物の Config を生成（モデル通信は行わない）。
  // 2. createGoalRuntime() で Goal ランタイムを作る。journal（永続化先）はモックで、
  //    recordGoalState を vi.fn にして「保存中」のタイミングに割り込めるようにしている。
  // 3. 'approved-turn' というターンキーで承認済み提案を保留しておく。
  // 4. settle() は private メソッドをブラケット記法 client['...'] で呼ぶヘルパー
  //    （TypeScript の private はコンパイル時だけの制約なので、この書き方で型検査を回避できる）。
  //    引数 true は「ターンが終了した」、loadRuntime は Goal ランタイムの遅延読み込み関数。
  async function setup() {
    const directory = await mkdtemp(path.join(tmpdir(), 'goal-plan-switch-'));
    directories.push(directory);
    const config = new Config({
      cwd: directory,
      targetDir: directory,
      model: 'test-model',
      approvalMode: ApprovalMode.DEFAULT,
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      overrideExtensions: [],
    });
    const recordGoalState = vi.fn(async (): Promise<void> => undefined);
    const runtime = createGoalRuntime({
      journal: {
        getTranscriptCursor: () => ({ recordId: 'test-cursor' }),
        recordGoalState,
      },
    });
    const client = new LlmClient(config);
    config.setPendingGoalProposal({
      objective: 'Verify the approved objective.',
      turnKey: 'approved-turn',
      reviewedGoal: null,
    });
    const reportFailure = vi.fn();
    const settle = (loadRuntime = async () => runtime) =>
      client['settlePendingGoalProposal'](
        true,
        new AbortController().signal,
        loadRuntime,
        'approved-turn',
        reportFailure,
      );
    return { config, runtime, settle, recordGoalState, reportFailure };
  }

  // 【補足】確定前に Plan モードへ入ると承認が取り消され、Goal は作られず、
  // reportFailure に「approval was revoked」を含むメッセージが渡されることを確認。
  it('does not create a Goal after the user enters Plan mode before settlement', async () => {
    const { config, runtime, settle, reportFailure } = await setup();
    config.setApprovalMode(ApprovalMode.PLAN);
    await settle();
    expect(runtime.getSnapshot().goal).toBeNull();
    expect(reportFailure).toHaveBeenCalledWith(
      expect.stringContaining('approval was revoked'),
    );
  });

  // 【補足】一度取り消された承認は、Plan モードを抜けて DEFAULT に戻っても復活しないことを確認
  // （abort 済みの AbortSignal は元に戻らない）。
  it('does not revive the approval after leaving Plan mode', async () => {
    const { config, runtime, settle } = await setup();
    config.setApprovalMode(ApprovalMode.PLAN);
    config.setApprovalMode(ApprovalMode.DEFAULT);
    await settle();
    expect(runtime.getSnapshot().goal).toBeNull();
  });

  // 【補足】Goal ランタイムの非同期読み込み中（await の間）に Plan モードへ入った場合も Goal を作らない。
  // 承認の取り出し後に起きた競合（race）でも取り消しが効くことの検証。
  it('does not create a Goal when Plan mode begins while its runtime loads', async () => {
    const { config, runtime, settle } = await setup();
    await settle(async () => {
      config.setApprovalMode(ApprovalMode.PLAN);
      return runtime;
    });
    expect(runtime.getSnapshot().goal).toBeNull();
  });

  // 【補足】正常系: Plan モードが絡まなければ Goal が active で作られる。settle() を 2 回呼んでも
  // 保留承認は 1 回目で取り出し済み（take）なので dispatch は 1 回だけ（二重作成しない）。
  it('creates an ordinary approved Goal exactly once', async () => {
    const { runtime, settle } = await setup();
    const dispatch = vi.spyOn(runtime, 'dispatch');
    await settle();
    await settle();
    expect(runtime.getSnapshot().goal).toMatchObject({
      objective: 'Verify the approved objective.',
      status: 'active',
    });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      action: 'create',
      objective: 'Verify the approved objective.',
    });
  });

  // 【補足】Goal の保存（recordGoalState）中に Plan モードへ入った場合は、既に作成済みの Goal を
  // 取り消せないため、client.ts 側で pause を dispatch して status が 'paused' になることを確認。
  it('pauses creation if Plan mode begins while the Goal is being saved', async () => {
    const { config, runtime, settle, recordGoalState } = await setup();
    recordGoalState.mockImplementationOnce(async () => {
      config.setApprovalMode(ApprovalMode.PLAN);
    });
    await settle();
    expect(runtime.getSnapshot().goal?.status).toBe('paused');
  });

  // 【補足】Plan モードで取り消された後でも、Plan モードを抜けてから新たに承認された提案は
  // 新しい AbortController で保留されるので、正常に Goal 化されることを確認。
  it('permits a newly approved proposal after leaving Plan mode', async () => {
    const { config, runtime, settle } = await setup();
    config.setApprovalMode(ApprovalMode.PLAN);
    await settle();
    config.setApprovalMode(ApprovalMode.DEFAULT);
    config.setPendingGoalProposal({
      objective: 'A newly approved objective.',
      turnKey: 'approved-turn',
      reviewedGoal: null,
    });
    await settle();
    expect(runtime.getSnapshot().goal).toMatchObject({
      objective: 'A newly approved objective.',
      status: 'active',
    });
  });

  // 【補足】既に Plan モード中に承認が保存された（遅れて届いた）場合、setPendingGoalProposal() が
  // その場で signal を abort するため Goal は作られないことを確認。
  // 最初の takePendingGoalProposal() は setup() で積んだ提案を消して、新しい提案を積めるようにするため。
  it('rejects approval that reaches the store after Plan mode was entered', async () => {
    const { config, runtime, settle } = await setup();
    config.takePendingGoalProposal();
    config.setApprovalMode(ApprovalMode.PLAN);
    config.setPendingGoalProposal({
      objective: 'Approval delivered too late.',
      turnKey: 'approved-turn',
      reviewedGoal: null,
    });
    await settle();
    expect(runtime.getSnapshot().goal).toBeNull();
  });

  // 【補足】サブエージェント用に deriveApprovalModeConfig() で派生させた Config が Plan モードに
  // 入っても、親（メインセッション）の承認は取り消されないことを確認（config.ts の isDerivedConfig 判定）。
  // 子の Plan モードは子だけの承認状態であり、親の Goal 作成を妨げてはならないため。
  it('keeps the parent approval when a derived agent enters Plan mode', async () => {
    const { config, runtime, settle } = await setup();
    const child = deriveApprovalModeConfig(config, ApprovalMode.DEFAULT);
    child.config.setApprovalMode(ApprovalMode.PLAN);
    await settle();
    expect(runtime.getSnapshot().goal?.status).toBe('active');
    child.cleanup();
  });
});
