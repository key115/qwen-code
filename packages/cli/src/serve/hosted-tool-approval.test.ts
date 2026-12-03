/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOSTED_APPROVAL_TIMEOUT_MS,
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  hostedActionAllowed,
  hostedApprovalAsks,
  hostedApprovalDefinition,
  parseHostedApprovalSettings,
  readHostedApprovalDefinition,
  parseHostedActionOptions,
  hostedLiveApprovalPoll,
} from './hosted-tool-approval.js';
import {
  HOSTED_WORKSPACE_READ_PROFILE,
  isHostedWorkspaceProfile,
  isHostedWorkspaceReadProfile,
  isHostedWorkspaceSearchProfile,
  isHostedWorkspaceGlobProfile,
  isHostedWorkspaceShellProfile,
} from './hosted-workspace-profiles.js';

// 【補足】このファイルの役割: hosted-tool-approval.ts（Hosted セッションでツール実行前に人の承認を
// 求める仕組み）の単体テスト。大きく 3 つのまとまりがある:
// 1. 承認設定（モードとタイムアウト）の解析と、モードごとに「どのツールで承認を求めるか」
// 2. 承認アクションに記録された決定（allow/deny）の判定
// 3. HostedApprovalWaiters（承認待ちの待機・起床・保留 park）のタイマー制御
// 承認モード: yolo = 全自動許可、default = 書き込み系とシェルで確認、auto-edit = 編集は自動許可で
// シェルは確認、auto = default と同じ扱い（Hosted では）。

// 【補足】承認設定の解析と、モード別の承認要否のテスト。
describe('Hosted tool approval settings', () => {
  // 【補足】未指定なら yolo + 既定タイムアウト 600 秒。Hosted で使えるモードだけ受け付け、
  // 'plan' や大文字・表記ゆれは拒否（undefined）。タイムアウトは 1 秒〜24 時間の整数ミリ秒のみ。
  // yolo は承認を求めないので、不正なタイムアウトでも既定値にして受け入れる。
  it('defaults to yolo and accepts only the modes a tool turn can ask in', () => {
    expect(parseHostedApprovalSettings(undefined, undefined)).toEqual({
      mode: 'yolo',
      timeoutMs: HOSTED_APPROVAL_TIMEOUT_MS,
    });
    expect(HOSTED_APPROVAL_TIMEOUT_MS).toBe(600_000);
    expect(parseHostedApprovalSettings('default', 1_000)).toEqual({
      mode: 'default',
      timeoutMs: 1_000,
    });
    expect(parseHostedApprovalSettings('auto-edit', 86_400_000)).toEqual({
      mode: 'auto-edit',
      timeoutMs: 86_400_000,
    });
    expect(parseHostedApprovalSettings('auto', 1000)).toEqual({
      mode: 'auto',
      timeoutMs: 1000,
    });
    for (const mode of ['plan', 'YOLO', 'auto_edit', 1, null])
      expect(parseHostedApprovalSettings(mode, undefined)).toBeUndefined();
    for (const timeout of [999, 86_400_001, 1_000.5, '1000', null]) {
      expect(parseHostedApprovalSettings('default', timeout)).toBeUndefined();
      expect(parseHostedApprovalSettings('yolo', timeout)).toEqual({
        mode: 'yolo',
        timeoutMs: HOSTED_APPROVAL_TIMEOUT_MS,
      });
    }
  });

  // 【補足】モードごとに承認を求めるツールの一覧を比較する。第 3 引数 search は、ワークスペース
  // プロファイルが検索に対応しているか（対応なら glob も事前承認）。MCP ツール（mcp_ 接頭辞）や
  // 未知の新ツールは、yolo 以外では安全側に倒して必ず確認する。
  it('asks before the tools each mode does not pre-approve', () => {
    const asked = (
      mode: 'yolo' | 'default' | 'auto-edit' | 'auto',
      search = false,
    ) =>
      [
        'read_file',
        'write_file',
        'edit',
        'run_shell_command',
        'glob',
        'todo_write',
      ].filter((tool) =>
        hostedApprovalAsks({ mode, timeoutMs: 1_000 }, tool, search),
      );
    expect(asked('yolo')).toEqual([]);
    // Only a profile that supports search pre-approves native glob.
    // ネイティブの glob を事前承認するのは、検索に対応したプロファイルだけ。
    expect(asked('default')).toEqual([
      'write_file',
      'edit',
      'run_shell_command',
      'glob',
    ]);
    expect(asked('default', true)).toEqual([
      'write_file',
      'edit',
      'run_shell_command',
    ]);
    expect(asked('auto-edit')).toEqual(['run_shell_command', 'glob']);
    expect(asked('auto-edit', true)).toEqual(['run_shell_command']);
    expect(asked('auto')).toEqual(asked('default'));
    expect(asked('auto', true)).toEqual(asked('default', true));
    expect(asked('yolo', true)).toEqual([]);
    for (const mode of ['default', 'auto-edit', 'auto'] as const)
      expect(
        hostedApprovalAsks(
          { mode, timeoutMs: 1_000 },
          `mcp_${'a'.repeat(32)}`,
          true,
        ),
      ).toBe(true);
    for (const mode of ['default', 'auto-edit', 'auto'] as const)
      expect(hostedApprovalAsks({ mode, timeoutMs: 1_000 }, 'new_tool')).toBe(
        true,
      );
    expect(
      hostedApprovalAsks({ mode: 'yolo', timeoutMs: 1_000 }, 'new_tool'),
    ).toBe(false);
  });

  // 【補足】cron の一覧・削除（定期実行の確認と取り消し）はどのモードでも承認不要（設計判断 D5）。
  // 【推測】止める操作に承認を挟むと、暴走した定期実行を即座に止められなくなるため。
  it('never asks before the loop cron list/cancel arm (D5)', () => {
    for (const mode of ['default', 'auto-edit', 'auto', 'yolo'] as const)
      for (const tool of ['cron_list', 'cron_delete'])
        expect(hostedApprovalAsks({ mode, timeoutMs: 1_000 }, tool)).toBe(
          false,
        );
  });

  // 【補足】requiresHumanDecision（人の判断が必須）フラグ付きの承認要求は、後から承認モードが
  // yolo に変わっても、自動許可のポーリング（hostedLiveApprovalPoll）で allow を書かない
  // （publish が呼ばれない）こと。また、このフラグに false を入れた不正な形式は拒否する。
  // session は必要なメソッドだけ持つスタブを as unknown as で型変換して渡している。
  it('retains a persisted human floor through Action parsing and live polling', async () => {
    const options = parseHostedActionOptions(
      Buffer.from(
        JSON.stringify({
          v: 3,
          requestId: 'request',
          turnId: 'turn',
          functionCallId: 'call',
          toolName: 'edit',
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
          inputRevision: 1,
          createdAt: 1,
          expiresAt: 1000,
          options: [
            { id: 'allow', label: 'Allow' },
            { id: 'deny', label: 'Deny' },
          ],
          requiresHumanDecision: true,
        }),
      ),
    );
    const publish = vi.fn();
    const session = {
      authority: {
        writesStopped: false,
        action: () => ({ state: 'requested' }),
      },
      resources: { publish },
    } as unknown as import('@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js').ManagedSession;
    await hostedLiveApprovalPoll(
      session,
      new HostedApprovalWaiters(),
      options,
      async () => ({ mode: 'yolo', timeoutMs: 1000 }),
      new AbortController().signal,
    )();
    expect(publish).not.toHaveBeenCalled();
    expect(() =>
      parseHostedActionOptions(
        Buffer.from(
          JSON.stringify({ ...options, requiresHumanDecision: false }),
        ),
      ),
    ).toThrow();
  });

  // #13753 I3: the read profile is a saved Workspace profile with glob and
  // no Shell, so a snapshot child is never asked about either read tool.
  // #13753 I3: 読み取りプロファイルは glob を持ちシェルを持たない保存済みワークスペースプロファイル。
  // そのためスナップショットで動く子エージェントは、どちらの読み取りツールでも承認を求められない。
  it('pre-approves both read tools on the read profile', () => {
    const profile = HOSTED_WORKSPACE_READ_PROFILE;
    expect(profile).toBe('hosted-workspace-read/1');
    expect(isHostedWorkspaceProfile(profile)).toBe(true);
    expect(isHostedWorkspaceReadProfile(profile)).toBe(true);
    expect(isHostedWorkspaceShellProfile(profile)).toBe(false);
    expect(isHostedWorkspaceReadProfile('hosted-workspace-files/2')).toBe(
      false,
    );
    for (const mode of ['default', 'auto-edit'] as const)
      for (const tool of ['read_file', 'glob'])
        expect(
          hostedApprovalAsks(
            { mode, timeoutMs: 1_000 },
            tool,
            isHostedWorkspaceGlobProfile(profile),
          ),
        ).toBe(false);
    expect(isHostedWorkspaceSearchProfile(profile)).toBe(false);
  });

  // 【補足】チーム機能のうち書き込み系（チーム作成/削除、タスク作成/更新、agent 起動）は確認し、
  // 読み取り（task_list）や計画関連（exit_plan_mode / team_plan_approval）は確認しない。
  it('asks before every team write and never before reading the board', () => {
    for (const mode of ['default', 'auto-edit'] as const) {
      expect(
        [
          'team_create',
          'team_delete',
          'task_create',
          'task_update',
          'task_list',
          'agent',
          'exit_plan_mode',
          'team_plan_approval',
        ].filter((tool) =>
          hostedApprovalAsks({ mode, timeoutMs: 1_000 }, tool),
        ),
      ).toEqual([
        'team_create',
        'team_delete',
        'task_create',
        'task_update',
        'agent',
      ]);
    }
  });

  // 【補足】セッション定義には、承認を求めるモードだけを固定（pin）して保存する。yolo は空オブジェクト。
  it('pins only a mode that asks in the Session definition', () => {
    expect(
      hostedApprovalDefinition({ mode: 'yolo', timeoutMs: 5_000 }),
    ).toEqual({});
    expect(
      hostedApprovalDefinition({ mode: 'auto-edit', timeoutMs: 5_000 }),
    ).toEqual({ approvalMode: 'auto-edit', approvalTimeoutMs: 5_000 });
  });

  // 【補足】Full Access（yolo）でも、選択されたタイムアウトを保存するよう指定した場合（第 2 引数 true）、
  // 定義を読み直して（cold read = プロセス再起動後など）も同じ値が復元されること。
  it('retains a selectable Full Access timeout through a cold definition read', () => {
    const settings = parseHostedApprovalSettings('yolo', 5_000)!;
    expect(settings.timeoutMs).toBe(5_000);
    expect(
      readHostedApprovalDefinition(hostedApprovalDefinition(settings, true)),
    ).toEqual({ mode: 'yolo', timeoutMs: 5_000 });
  });
});

// 【補足】承認アクションに記録された決定の判定。
describe('Hosted approval decisions', () => {
  // 【補足】決定リソースのダイジェスト（選択肢 ID・入力リビジョン・ポリシーリビジョンを含む JSON の
  // SHA-256）を照合して allow かを判定する。ポリシーリビジョンが違えば、同じ allow でも認めない
  // （古い規則の下で得た承認を新しい規則に流用させないため）。deny はもちろん false。
  it('recognises allow under the policy revision the Action recorded', () => {
    const decision = (optionId: string, policyRevision: string) =>
      createHash('sha256')
        .update(
          JSON.stringify({ v: 1, optionId, inputRevision: 1, policyRevision }),
        )
        .digest('hex');
    const action = (digest: string) => ({
      requestId: 'tool_approval_1',
      kind: 'permission',
      source: 'tool_call',
      inputRevision: 1,
      optionsRef: null,
      state: 'decided' as const,
      decisionRef: {
        resourceId: 'r',
        kind: 'managed-action-decision',
        schemaVersion: 1,
        byteLength: 1,
        digest,
      },
    });
    const next = 'hosted-tool-approval/2';
    expect(hostedActionAllowed(action(decision('allow', next)), next)).toBe(
      true,
    );
    expect(
      hostedActionAllowed(
        action(decision('allow', next)),
        HOSTED_TOOL_APPROVAL_POLICY,
      ),
    ).toBe(false);
    expect(hostedActionAllowed(action(decision('deny', next)), next)).toBe(
      false,
    );
  });
});

// 【補足】HostedApprovalWaiters（承認待ちの待機管理）のテスト。vi.useFakeTimers() で時計を
// 偽物に差し替え、advanceTimersByTimeAsync() で時間を進めて、タイマーの発火を決定的に検証する。
// 各テスト末尾の vi.getTimerCount() === 0 は、タイマーの解除漏れ（リーク）が無いことの確認。
describe('Hosted approval waiters', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】待機は「回答の通知（notify）」「中断シグナル（AbortSignal）」「期限切れ」の 3 通りで終わり、
  // それより前には終わらないこと（期限 1ms 前までは誰も起きない）。
  it('wakes on an answer, an abort or the expiry, and not before', async () => {
    vi.useFakeTimers();
    const waiters = new HostedApprovalWaiters();
    const settled: string[] = [];
    const controller = new AbortController();
    const expiresAt = Date.now() + 5_000;
    const answered = waiters
      .wait('a', expiresAt, new AbortController().signal, () => false)
      .then(() => settled.push('a'));
    const aborted = waiters
      .wait('b', expiresAt, controller.signal, () => false)
      .then(() => settled.push('b'));
    const expired = waiters
      .wait('c', expiresAt, new AbortController().signal, () => false)
      .then(() => settled.push('c'));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toEqual([]);
    waiters.notify('a');
    await answered;
    controller.abort();
    await aborted;
    expect(settled).toEqual(['a', 'b']);
    await vi.advanceTimersByTimeAsync(1);
    await expired;
    expect(settled).toEqual(['a', 'b', 'c']);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】通知が無くても、定期チェック（約 1 秒ごと）で isFinal() が true になったことに気付いて終わる
  // （別プロセスが回答した場合など、通知が届かないケースへの備え）。
  it('notices a final Action or a stopped Session on its next check', async () => {
    vi.useFakeTimers();
    const waiters = new HostedApprovalWaiters();
    let final = false;
    let settled = false;
    const waiting = waiters
      .wait('a', Date.now() + 60_000, new AbortController().signal, () => final)
      .then(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    final = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await waiting;
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】既に中断済みのシグナルを渡したら待たずに即座に終わること。
  it('does not wait once the signal has aborted', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort();
    let settled = false;
    const waiting = new HostedApprovalWaiters()
      .wait('a', Date.now() + 5_000, controller.signal, () => false)
      .then(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    await waiting;
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】onPoll（承認設定のポーリング）が終わらないうちは次のポーリングを始めない（重複実行しない）。
  // onPoll が失敗したら、そのエラーで待機自体を失敗させる（握りつぶさない）。
  it('does not overlap asynchronous policy polls and propagates a failed read', async () => {
    vi.useFakeTimers();
    let fail!: (error: Error) => void;
    const onPoll = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    const waiting = new HostedApprovalWaiters().wait(
      'policy',
      Date.now() + 60_000,
      new AbortController().signal,
      () => false,
      onPoll,
    );
    const failure = waiting.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onPoll).toHaveBeenCalledOnce();
    fail(new Error('writer fenced'));
    await expect(failure).resolves.toMatchObject({ message: 'writer fenced' });
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】park（保留）は、セッションを停止して Turn を凍結する際に使う。Promise は解決しないまま、
  // タイマーと登録をすべて外す。その後の notify や時間経過でも起きないこと。
  it('parks without resolving and removes every timer and registration', async () => {
    vi.useFakeTimers();
    const waiters = new HostedApprovalWaiters();
    let settled = false;
    void waiters
      .wait(
        'parked',
        Date.now() + 60_000,
        new AbortController().signal,
        () => false,
      )
      .then(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(waiters.park('parked')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    waiters.notify('parked');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
  });

  // 【補足】ポーリング実行中は安全に凍結できないので park を拒否（false）し、終わった後なら park できる。
  it('refuses to park while a policy poll is in flight', async () => {
    vi.useFakeTimers();
    const waiters = new HostedApprovalWaiters();
    let finish!: () => void;
    void waiters.wait(
      'policy',
      Date.now() + 60_000,
      new AbortController().signal,
      () => false,
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(waiters.park('policy')).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(waiters.park('policy')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】回答処理中（beginResolution〜endResolution）も park を拒否する。回答の途中で凍結されるのを防ぐ。
  it('refuses to park while a decision is being resolved', () => {
    const waiters = new HostedApprovalWaiters();
    void waiters.wait(
      'decision',
      Date.now() + 60_000,
      new AbortController().signal,
      () => false,
    );
    waiters.beginResolution('decision');
    expect(waiters.park('decision')).toBe(false);
    waiters.endResolution('decision');
    expect(waiters.park('decision')).toBe(true);
  });

  // 【補足】回答処理は参照カウントで管理する。2 つ重なって始まったら、2 つとも終わるまで park できない。
  it('keeps the park mutex until the last overlapping resolution ends', () => {
    const waiters = new HostedApprovalWaiters();
    void waiters.wait(
      'decision',
      Date.now() + 60_000,
      new AbortController().signal,
      () => false,
    );
    waiters.beginResolution('decision');
    waiters.beginResolution('decision');
    waiters.endResolution('decision');
    expect(waiters.park('decision')).toBe(false);
    waiters.endResolution('decision');
    expect(waiters.park('decision')).toBe(true);
  });

  // 【補足】最初から確定済み（isFinal が true）なら、タイマーを作らずに即座に終わる。
  it('does not wait for an Action that is already final', async () => {
    vi.useFakeTimers();
    const waiters = new HostedApprovalWaiters();
    await waiters.wait(
      'a',
      Date.now() + 5_000,
      new AbortController().signal,
      () => true,
    );
    expect(vi.getTimerCount()).toBe(0);
    waiters.notify('a');
  });
});
