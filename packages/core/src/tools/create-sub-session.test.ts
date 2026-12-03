/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  CreateSubSessionTool,
  MAX_SUB_SESSION_PROMPT_CHARS,
} from './create-sub-session.js';
import { ToolConfirmationOutcome } from './tools.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { confirmAutomaticReviewOnAllow } from '../permissions/autoMode.js';
import type {
  Config,
  SubSessionSpawner,
  SubSessionWorkspaceBinding,
} from '../config/config.js';

// 【補足】このファイルの役割: create_sub_session ツール（create-sub-session.ts）の単体テスト。
// このツールは `qwen serve`（デーモン）配下でのみ登録され、新しいトップレベルのサブセッションを作って
// プロンプトを実行する（sessionId 指定時は既存セッションへの追加プロンプト）。
// 本番ではデーモンへの橋渡しをする spawner とワークスペース解決関数を
// packages/cli/src/acp-integration/session/Session.ts が Config に設定するが、ここでは vi.fn() のモックで置き換える。
// 主な検証観点:
// - 引数検証（model・prompt・workspace・sessionId の形式と長さ）
// - 別ワークスペース（workspace 指定）での実行に必要な「一度きりの人手承認」と、承認モード
//   （DEFAULT / AUTO_EDIT / AUTO / YOLO / PLAN）や ask/deny 権限ルールとの組み合わせ
// - 承認が一度で消費され再利用されないこと、承認後に状況（ルール・モード）が変わったら再確認すること
// - ワークスペース解決中や実行中の中断（AbortSignal）の扱い
// - 完了モード（'sent' / 'first-turn'）やタイムアウト時の結果文
// 権限まわりの判定は呼び出し順（getDefaultPermission → getConfirmationDetails → onConfirm → execute）に
// 状態を持ち回るため、多くのテストは本番のツールスケジューラと同じ順番でメソッドを呼んでいる。

// 【補足】Config スタブを作る。
// - spawner: サブセッションを生成する関数（未指定なら「デーモン外」を再現）
// - approvalMode: 現在の承認モード
// - sameWorkspace: ワークスペース解決関数が返す「宛先が現在のワークスペースと同じか」
// ワークスペース解決関数は常に repo-b（パスに空白を含む '/canonical/other repo'）を返すよう固定している。
function makeConfig(
  spawner?: SubSessionSpawner,
  approvalMode = ApprovalMode.DEFAULT,
  sameWorkspace = false,
): Config {
  return {
    getApprovalMode: () => approvalMode,
    getSubSessionSpawner: () => spawner,
    getSubSessionWorkspaceResolver: () => async () => ({
      workspaceId: 'repo-b',
      workspaceCwd: '/canonical/other repo',
      workspaceGeneration: 'generation-b',
      sameWorkspace,
    }),
  } as unknown as Config;
}

describe('CreateSubSessionTool', () => {
  it('has the correct name', () => {
    expect(new CreateSubSessionTool(makeConfig()).name).toBe(
      'create_sub_session',
    );
  });

  // 【補足】デーモン側と同じ基準（256 文字以下・制御文字なし）でモデル ID を build() 時点で弾くことを確認する。
  // デーモンに送ってから拒否されるより、早い段階でモデルに分かりやすいエラーを返すため。
  it('rejects an unsafe model id at validation, matching the daemon boundary', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    expect(() =>
      tool.build({ prompt: 'do X', model: 'm'.repeat(257) }),
    ).toThrow(/at most 256 characters/);
    expect(() => tool.build({ prompt: 'do X', model: 'bad\nmodel' })).toThrow(
      /control characters/,
    );
  });

  // 【補足】別ワークスペース指定の基本フロー:
  //   1. 確認ダイアログを取得（この時点で宛先が解決され、説明文に正規化後のパスが出る）
  //   2. 承認前に execute() すると「一度きりの承認が必要」で拒否され、spawner は呼ばれない
  //   3. ProceedOnce で承認 → execute() で spawner に workspace と workspaceGeneration が渡る
  //   4. もう一度 execute() すると承認は消費済みなので再び拒否される（承認の使い回し防止）
  // また、結果表示には Web シェル用のセッションリンク（qwen-session://...?workspace=...）が URL エンコード付きで入る。
  // workspaceGeneration は宛先ワークスペースの世代 ID で、承認後にワークスペースが作り直されていないかを
  // デーモン側で検証するのに使われる【推測】。
  it('passes a target workspace to the spawner and names it for the approver', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-1',
      result: 'ok',
      workspaceCwd: '/canonical/other repo',
    }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const invocation = tool.build({ prompt: 'do X', workspace: '/repos/b' });
    const signal = new AbortController().signal;
    const confirmation = await invocation.getConfirmationDetails(signal);
    expect(invocation.getDescription()).toBe(
      '[first-turn] in "/canonical/other repo": do X',
    );
    expect((await invocation.execute(signal)).error?.message).toContain(
      'requires one-time approval',
    );
    expect(spawner).not.toHaveBeenCalled();
    await confirmation!.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect(
      tool.toAutoClassifierInput({ prompt: 'do X', workspace: '/repos/b' }),
    ).toMatchObject({ workspace: '/repos/b' });
    const res = await invocation.execute(new AbortController().signal);
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
    });
    expect((await invocation.execute(signal)).error?.message).toContain(
      'requires one-time approval',
    );
    expect(spawner).toHaveBeenCalledOnce();
    expect(res.returnDisplay).toContain(
      'qwen-session://sub-1?workspace=%2Fcanonical%2Fother+repo)',
    );
  });

  // 【補足】workspace を指定したときだけ人手の承認（requiresUserInteraction）が必要になり、
  // ダイアログは exec 型・「常に許可」非表示・保存ルールなしになることを確認する。
  // 「常に許可」を出さないのは、ツール単位のルールではどのワークスペースを承認したかを記録できないため。
  // workspace 未指定なら通常の info 型ダイアログ。
  it('requires one-shot approval only for an explicit workspace', async () => {
    const tool = new CreateSubSessionTool(makeConfig());
    const signal = new AbortController().signal;
    const remote = tool.build({ prompt: 'do X', workspace: '/repos/b' });
    const local = tool.build({ prompt: 'do X' });

    expect(remote.requiresUserInteraction?.()).toBe(true);
    expect(await remote.getConfirmationDetails(signal)).toMatchObject({
      type: 'exec',
      title: '[first-turn] in "/canonical/other repo": do X',
      command: 'do X',
      hideAlwaysAllow: true,
      permissionRules: [],
    });
    expect(await remote.getDefaultPermission()).toBe('ask');
    expect(local.requiresUserInteraction?.()).toBe(false);
    expect(await local.getConfirmationDetails(signal)).toMatchObject({
      type: 'info',
    });
  });

  it.each([
    ApprovalMode.DEFAULT,
    ApprovalMode.AUTO_EDIT,
    ApprovalMode.AUTO,
    ApprovalMode.YOLO,
  ])(
    // 【補足】明示的に指定したワークスペースが現在のワークスペースと同じ（sameWorkspace: true）なら、
    // どの承認モードでも未指定時と同じ通常フロー（人手承認不要・info ダイアログ）になることを確認する。
    // YOLO モードでは、デーモン側でも YOLO であることを要求する requiresYolo: true が付く。
    'treats an explicit current workspace like an omitted one in %s mode',
    async (approvalMode) => {
      const spawner = vi.fn(async () => ({
        sessionId: 'sub-1',
        result: 'current result',
      }));
      const invocation = new CreateSubSessionTool(
        makeConfig(spawner, approvalMode, true),
      ).build({ prompt: 'do X', workspace: '/repos/a' });
      await invocation.getDefaultPermission();
      expect(invocation.requiresUserInteraction?.()).toBe(false);
      await expect(
        invocation.getConfirmationDetails(new AbortController().signal),
      ).resolves.toMatchObject({ type: 'info' });
      await expect(
        invocation.execute(new AbortController().signal),
      ).resolves.toMatchObject({
        llmContent: expect.stringContaining('current result'),
      });
      expect(spawner).toHaveBeenCalledWith({
        prompt: 'do X',
        completion: 'first-turn',
        workspace: '/repos/a',
        workspaceGeneration: 'generation-b',
        ...(approvalMode === ApprovalMode.YOLO ? { requiresYolo: true } : {}),
      });
    },
  );

  // 【補足】本物の PermissionManager を使い、ask/deny ルールを途中で追加・削除しても、
  // getDefaultPermission() のたびに最新のルールで再評価されることを確認する。
  // ルールはパス（/canonical/current repo）でも ID（repo-a）でも一致する。
  // 一方、ワークスペース解決（デーモンへの問い合わせ）は最初の 1 回だけでキャッシュされる（toHaveBeenCalledTimes(1)）。
  it('re-evaluates a resolved workspace ask without re-resolving', async () => {
    const permissions = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => ['create_sub_session(workspace:repo-a)'],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.DEFAULT,
    });
    permissions.initialize();
    const config = makeConfig();
    config.getPermissionManager = () => permissions;
    const resolveWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'repo-a',
      workspaceCwd: '/canonical/current repo',
      workspaceGeneration: 'generation-a',
      sameWorkspace: true,
    });
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/a',
    });

    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    permissions.removePersistentRule(
      'create_sub_session(workspace:repo-a)',
      'ask',
    );
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(false);
    permissions.addPersistentRule(
      'create_sub_session(workspace:repo-a)',
      'ask',
    );
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    for (const selector of ['/canonical/current repo', 'repo-a']) {
      const denyRule = `create_sub_session(workspace:${selector})`;
      permissions.addPersistentRule(denyRule, 'deny');
      await expect(invocation.getDefaultPermission()).rejects.toThrow('denied');
      permissions.removePersistentRule(denyRule, 'deny');
      await expect(invocation.getDefaultPermission()).resolves.toBe('ask');
    }
    expect(resolveWorkspace).toHaveBeenCalledTimes(1);
  });

  // 【補足】AUTO モードで、権限判定後・自動承認前に ask ルールが追加された場合、
  // confirmAutomaticReviewOnAllow()（packages/core/src/permissions/autoMode.ts）が 'requires-human' を返し、
  // 人手で承認するまで spawner が呼ばれないことを確認する。人手承認後は正常に実行される。
  it('requires human approval for an ask added before automatic confirmation', async () => {
    const permissions = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.AUTO,
    });
    permissions.initialize();
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.AUTO);
    config.getPermissionManager = () => permissions;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    const signal = new AbortController().signal;
    await invocation.getDefaultPermission(signal);
    permissions.addPersistentRule(
      'create_sub_session(workspace:repo-b)',
      'ask',
    );

    await expect(
      confirmAutomaticReviewOnAllow(config, invocation, signal),
    ).resolves.toBe('requires-human');
    expect(spawner).not.toHaveBeenCalled();
    const confirmation = await invocation.getConfirmationDetails(signal);
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const result = await invocation.execute(signal);
    expect(result.error).toBeUndefined();
    expect(spawner).toHaveBeenCalledExactlyOnceWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
    });
  });

  // 【補足】自動承認（'confirmed'）の後、実行前に ask ルールが追加された場合でも、execute() 内で
  // ルールを再確認して拒否することを確認する（承認と実行の間の隙間を突かれないようにする）。
  it('rechecks a new workspace ask after automatic confirmation', async () => {
    const permissions = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.AUTO,
    });
    permissions.initialize();
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.AUTO);
    config.getPermissionManager = () => permissions;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    const signal = new AbortController().signal;
    await invocation.getDefaultPermission(signal);
    await expect(
      confirmAutomaticReviewOnAllow(config, invocation, signal),
    ).resolves.toBe('confirmed');
    permissions.addPersistentRule(
      'create_sub_session(workspace:/canonical/other repo)',
      'ask',
    );

    const result = await invocation.execute(signal);
    expect(result.error?.message).toContain('one-time human approval');
    expect(spawner).not.toHaveBeenCalled();
  });

  // 【補足】現在のワークスペースを明示した場合、ダイアログの onAutoConfirm（ルール等による自動承認）で
  // 通常どおり実行できることを確認する。別ワークスペース用の厳しい制約が誤って適用されないことの確認。
  it('preserves ordinary current-workspace automatic approval', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-current' }));
    const invocation = new CreateSubSessionTool(
      makeConfig(spawner, ApprovalMode.DEFAULT, true),
    ).build({ prompt: 'summarize', workspace: '/repos/a' });
    const signal = new AbortController().signal;
    await invocation.getDefaultPermission(signal);
    const confirmation = await invocation.getConfirmationDetails(signal);
    expect(confirmation.onAutoConfirm).toBeTypeOf('function');
    await confirmation.onAutoConfirm?.(ApprovalMode.DEFAULT);

    const result = await invocation.execute(signal);
    expect(result.error).toBeUndefined();
    expect(spawner).toHaveBeenCalledExactlyOnceWith({
      prompt: 'summarize',
      completion: 'first-turn',
      workspace: '/repos/a',
      workspaceGeneration: 'generation-b',
    });
  });

  // 【補足】allow 判定でも AUTO モードの分類器審査（requiresAutoReviewOnAllow）が必要なのは、
  // 別ワークスペースを指定した場合だけであることを確認する。
  it('requires AUTO review only for a named remote workspace', async () => {
    const tool = new CreateSubSessionTool(
      makeConfig(undefined, ApprovalMode.AUTO),
    );
    const remote = tool.build({ prompt: 'do X', workspace: '/repos/b' });
    await remote.getDefaultPermission();
    expect(remote.requiresAutoReviewOnAllow?.()).toBe(true);

    const current = new CreateSubSessionTool(
      makeConfig(undefined, ApprovalMode.AUTO, true),
    ).build({ prompt: 'do X', workspace: '/repos/a' });
    await current.getDefaultPermission();
    expect(current.requiresAutoReviewOnAllow?.()).toBe(false);
    expect(tool.build({ prompt: 'do X' }).requiresAutoReviewOnAllow?.()).toBe(
      false,
    );
  });

  // 【補足】AUTO モードで自動承認された別ワークスペース実行には requiresAutoMode: true が付き、
  // デーモン側で「今も AUTO モードか」を再検証できるようにすることを確認する。
  it('marks a remote automatic AUTO approval for daemon revalidation', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const invocation = new CreateSubSessionTool(
      makeConfig(spawner, ApprovalMode.AUTO),
    ).build({ prompt: 'do X', workspace: '/repos/b' });
    await invocation.getDefaultPermission();
    await invocation.execute(new AbortController().signal);
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
      requiresAutoMode: true,
    });
  });

  it.each([ApprovalMode.DEFAULT, ApprovalMode.YOLO])(
    // 【補足】権限判定時は DEFAULT/YOLO だったが、自動承認時・実行時に YOLO になったケース。
    // YOLO による自動承認で実行するなら requiresYolo: true を付け、デーモン側でも YOLO を要求することを確認する。
    // approvalMode を vi.fn() にして途中で戻り値を変え、モード変更を再現している。
    'keeps the launcher YOLO guard after a %s permission snapshot',
    async (permissionMode) => {
      const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
      const approvalMode = vi.fn().mockReturnValue(permissionMode);
      const config = makeConfig(spawner);
      config.getApprovalMode = approvalMode;
      const invocation = new CreateSubSessionTool(config).build({
        prompt: 'do X',
        workspace: '/repos/b',
      });
      await invocation.getDefaultPermission();
      const confirmation = await invocation.getConfirmationDetails(
        new AbortController().signal,
      );
      expect(confirmation.onAutoConfirm).toBeDefined();
      approvalMode.mockReturnValue(ApprovalMode.YOLO);
      await confirmation.onAutoConfirm!(ApprovalMode.YOLO);
      await invocation.execute(new AbortController().signal);
      expect(spawner).toHaveBeenCalledWith({
        prompt: 'do X',
        completion: 'first-turn',
        workspace: '/repos/b',
        workspaceGeneration: 'generation-b',
        requiresYolo: true,
      });
    },
  );

  // 【補足】PLAN モード（計画のみで実行しない）では、現在のワークスペースを明示しても人手承認が必要で、
  // 承認なしの execute() は拒否される。PLAN 中に名前付きワークスペースで勝手に実行させないため。
  it('keeps an explicitly named current workspace blocked in Plan mode', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const invocation = new CreateSubSessionTool(
      makeConfig(spawner, ApprovalMode.PLAN, true),
    ).build({ prompt: 'do X', workspace: '/repos/a' });
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    await expect(
      invocation.getConfirmationDetails(new AbortController().signal),
    ).resolves.toMatchObject({ type: 'exec' });
    await expect(
      invocation.execute(new AbortController().signal),
    ).resolves.toMatchObject({
      error: { message: expect.stringContaining('one-time approval') },
    });
    expect(spawner).not.toHaveBeenCalled();
  });

  // 【補足】PLAN モードでも workspace 未指定なら通常フロー（info ダイアログ）のまま実行できることを確認する。
  it('keeps the omitted-selector ordinary flow in Plan mode', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const invocation = new CreateSubSessionTool(
      makeConfig(spawner, ApprovalMode.PLAN, true),
    ).build({ prompt: 'do X' });
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(false);
    await expect(
      invocation.getConfirmationDetails(new AbortController().signal),
    ).resolves.toMatchObject({ type: 'info' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
    });
  });

  // 【補足】既に中断済みの AbortSignal で呼ぶと、ワークスペース解決を開始せず中断理由（'stop'）で失敗する。
  it('does not start workspace resolution for an already-cancelled call', async () => {
    const config = makeConfig();
    const resolveWorkspace = vi.fn();
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    const controller = new AbortController();
    controller.abort('stop');
    await expect(
      invocation.getDefaultPermission(controller.signal),
    ).rejects.toThrow('stop');
    expect(resolveWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース解決が永遠に終わらない（決して解決しない Promise）状態で中断した場合、
  // getDefaultPermission() がすぐに中断理由で失敗することを確認する。
  // 50ms のタイムアウト Promise と Promise.race で競わせ、中断が効かなければテストが失敗するようにしている。
  it('cancels permission evaluation while the workspace resolver is pending', async () => {
    const spawner = vi.fn();
    const controller = new AbortController();
    const resolveWorkspace = vi.fn(
      () => new Promise<SubSessionWorkspaceBinding>(() => {}),
    );
    const config = makeConfig(spawner);
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });

    const permissions = invocation.getDefaultPermission(controller.signal);
    await vi.waitFor(() => expect(resolveWorkspace).toHaveBeenCalledOnce());
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error('workspace resolution did not cancel')),
        50,
      );
    });
    controller.abort('cancelled while resolving');

    await expect(Promise.race([permissions, timeout])).rejects.toThrow(
      'cancelled while resolving',
    );
    expect(spawner).not.toHaveBeenCalled();
  });

  // 【補足】上と同じ状況を execute() で確認する。execute() は例外ではなく、returnDisplay: 'Cancelled' と
  // interruptedBeforeCompletion: true（スケジューラに「完了扱いしないで」と伝える印）を持つ結果を返す。
  it('cancels execution while the workspace resolver is pending', async () => {
    const spawner = vi.fn();
    const controller = new AbortController();
    const resolveWorkspace = vi.fn(
      () => new Promise<SubSessionWorkspaceBinding>(() => {}),
    );
    const config = makeConfig(spawner);
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });

    const execution = invocation.execute(controller.signal);
    await vi.waitFor(() => expect(resolveWorkspace).toHaveBeenCalledOnce());
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error('workspace resolution did not cancel')),
        50,
      );
    });
    controller.abort('cancelled while resolving');

    await expect(Promise.race([execution, timeout])).resolves.toMatchObject({
      returnDisplay: 'Cancelled',
      interruptedBeforeCompletion: true,
    });
    expect(spawner).not.toHaveBeenCalled();
  });

  // 【補足】中断した後で解決結果が届いても、その古い宛先をキャッシュしないことを確認する。
  // 再試行時にはワークスペースを解決し直し（呼び出し 2 回目）、新しい世代（generation-b-fresh）が spawner に渡る。
  // 古い宛先を使い回すと、作り直されたワークスペースに対して古い承認情報で実行してしまう恐れがある。
  it('does not retain a destination resolved after cancellation', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-after-cancel',
      result: 'ok',
    }));
    const controller = new AbortController();
    let resolveBinding!: (value: SubSessionWorkspaceBinding) => void;
    const binding = new Promise<SubSessionWorkspaceBinding>((resolve) => {
      resolveBinding = resolve;
    });
    const resolveWorkspace = vi.fn(() => binding);
    const config = makeConfig(spawner);
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });

    const permissions = invocation.getDefaultPermission(controller.signal);
    await vi.waitFor(() => expect(resolveWorkspace).toHaveBeenCalledOnce());
    controller.abort('cancelled while resolving');
    resolveBinding({
      workspaceId: 'repo-b-id',
      workspaceCwd: '/repos/b',
      workspaceGeneration: 'generation-b',
      sameWorkspace: false,
    });

    await expect(permissions).rejects.toThrow('cancelled while resolving');
    expect(spawner).not.toHaveBeenCalled();

    resolveWorkspace.mockResolvedValue({
      workspaceId: 'repo-b-id',
      workspaceCwd: '/repos/b',
      workspaceGeneration: 'generation-b-fresh',
      sameWorkspace: false,
    });
    config.getApprovalMode = () => ApprovalMode.YOLO;
    const retryController = new AbortController();
    await invocation.getDefaultPermission(retryController.signal);
    const confirmation = await invocation.getConfirmationDetails(
      retryController.signal,
    );
    expect(confirmation.onAutoConfirm).toBeTypeOf('function');
    await confirmation.onAutoConfirm?.(ApprovalMode.YOLO);
    const result = await invocation.execute(retryController.signal);

    expect(resolveWorkspace).toHaveBeenCalledTimes(2);
    expect(result.error).toBeUndefined();
    expect(spawner).toHaveBeenCalledExactlyOnceWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b-fresh',
      requiresYolo: true,
    });
  });

  // 【補足】解決が完了した直後（binding.then のコールバック内）に中断が起きた場合も、宛先をキャッシュしないことを確認する。
  // resolveDestination() は解決後にもう一度 throwIfAborted() で中断を確認しているため、この経路も保護される。
  it('does not cache a destination when cancellation follows resolution', async () => {
    let resolveBinding!: (value: SubSessionWorkspaceBinding) => void;
    const binding = new Promise<SubSessionWorkspaceBinding>((resolve) => {
      resolveBinding = resolve;
    });
    const resolveWorkspace = vi.fn(() => binding);
    const spawner = vi.fn(async () => ({ sessionId: 'sub-after-cancel' }));
    const config = makeConfig(spawner);
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    config.getApprovalMode = () => ApprovalMode.YOLO;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    const controller = new AbortController();

    const permissions = invocation.getDefaultPermission(controller.signal);
    await Promise.resolve();
    binding.then(() =>
      controller.abort('cancelled after destination resolved'),
    );
    resolveBinding({
      workspaceId: 'repo-b-id',
      workspaceCwd: '/repos/b',
      workspaceGeneration: 'generation-b',
      sameWorkspace: false,
    });
    await expect(permissions).rejects.toThrow(
      'cancelled after destination resolved',
    );

    resolveWorkspace.mockResolvedValue({
      workspaceId: 'repo-b-id',
      workspaceCwd: '/repos/b',
      workspaceGeneration: 'generation-b-fresh',
      sameWorkspace: false,
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(resolveWorkspace).toHaveBeenCalledTimes(2);
    expect(spawner).toHaveBeenCalledExactlyOnceWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b-fresh',
      requiresYolo: true,
    });
  });

  // 【補足】YOLO モードでは別ワークスペースでも確認プロンプトなしで実行され、requiresYolo: true が付く。
  // ただし実行前に YOLO を抜けると（AUTO_EDIT へ変更）、再び一度きりの承認が必要になることも確認する。
  it('runs a named workspace without a prompt in YOLO mode', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1', result: 'ok' }));
    let mode = ApprovalMode.YOLO;
    const config = makeConfig(spawner);
    config.getApprovalMode = () => mode;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });

    expect(invocation.requiresUserInteraction?.()).toBe(false);
    expect((await invocation.execute(new AbortController().signal)).error).toBe(
      undefined,
    );
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
      requiresYolo: true,
    });

    // Leaving YOLO before the call runs brings the approval back.
    // 呼び出しの実行前に YOLO を抜けると、承認の要求が復活する。
    mode = ApprovalMode.AUTO_EDIT;
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    expect(
      (await invocation.execute(new AbortController().signal)).error?.message,
    ).toContain('requires one-time approval');
    expect(spawner).toHaveBeenCalledOnce();
  });

  // 【補足】権限判定時は YOLO だったが実行時に AUTO へ切り替わった場合、AUTO の分類器による承認を
  // 受けていないので、それを承認済みとは見なさず拒否することを確認する。
  it('does not treat switching to AUTO after YOLO approval as classifier approval', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.YOLO);
    const approvalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    config.getApprovalMode = approvalMode;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    await invocation.getDefaultPermission();
    approvalMode.mockReturnValue(ApprovalMode.AUTO);
    await expect(
      invocation.execute(new AbortController().signal),
    ).resolves.toMatchObject({
      error: { message: expect.stringContaining('one-time approval') },
    });
    expect(spawner).not.toHaveBeenCalled();
  });

  // 【補足】AUTO モードで自動承認された後、実行前に DEFAULT へ変わった場合は
  // 「承認モードが変わったので再試行して」というエラー（execution_denied）で拒否する。
  // 自動承認はそのモードを前提にしたものなので、モードが変われば無効にする。
  it('rejects an automatic approval when the mode changes before execution', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.AUTO);
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    await invocation.getDefaultPermission();
    const confirmation = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    await confirmation.onAutoConfirm!(ApprovalMode.AUTO);
    config.getApprovalMode = () => ApprovalMode.DEFAULT;

    await expect(
      invocation.execute(new AbortController().signal),
    ).resolves.toMatchObject({
      error: {
        message: 'Approval mode changed before execution. Please retry.',
        type: 'execution_denied',
      },
    });
    expect(spawner).not.toHaveBeenCalled();
  });

  // 【補足】自動承認の後に人手で ProceedOnce と承認した場合は、人手の承認が優先され、モードが
  // DEFAULT に変わっていても実行できる（requiresYolo / requiresAutoMode も付かない）ことを確認する。
  it('lets a human confirmation override an earlier automatic grant', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.AUTO);
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    await invocation.getDefaultPermission();
    const confirmation = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    await confirmation.onAutoConfirm!(ApprovalMode.AUTO);
    config.getApprovalMode = () => ApprovalMode.DEFAULT;
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);

    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
    });
  });

  // 【補足】AUTO から YOLO へのモード変更は許可が広がる方向なので、そのまま実行でき、requiresYolo: true が付く。
  it('supports switching from AUTO to YOLO before execution', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const approvalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
    const config = makeConfig(spawner);
    config.getApprovalMode = approvalMode;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    await invocation.getDefaultPermission();
    approvalMode.mockReturnValue(ApprovalMode.YOLO);
    await expect(
      invocation.execute(new AbortController().signal),
    ).resolves.not.toMatchObject({
      error: { message: expect.stringContaining('one-time approval') },
    });
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
      requiresYolo: true,
    });
  });

  // 【補足】execute() 開始時は YOLO だったが、ワークスペース解決を待っている間に DEFAULT へ戻った場合、
  // 解決後の判定は最新のモードで行われ、一度きりの承認を要求して spawner を呼ばないことを確認する。
  it('requires approval if YOLO ends while the named workspace resolves', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    let resolveBinding!: (value: SubSessionWorkspaceBinding) => void;
    const binding = new Promise<SubSessionWorkspaceBinding>((resolve) => {
      resolveBinding = resolve;
    });
    const resolveWorkspace = vi.fn(() => binding);
    let mode = ApprovalMode.YOLO;
    const config = makeConfig(spawner);
    config.getApprovalMode = () => mode;
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'summarize',
      workspace: 'repo-b',
    });

    const result = invocation.execute(new AbortController().signal);
    expect(resolveWorkspace).toHaveBeenCalledOnce();
    mode = ApprovalMode.DEFAULT;
    resolveBinding({
      workspaceId: 'repo-b',
      workspaceCwd: '/repos/b',
      workspaceGeneration: 'generation-b',
      sameWorkspace: false,
    });

    expect((await result).error?.message).toContain(
      'requires one-time approval',
    );
    expect(spawner).not.toHaveBeenCalled();
  });

  // 【補足】YOLO モードでも、宛先に一致する deny ルールは必ず適用される（deny は全モードで最優先）。
  // ルールは表示名 'CreateSubSession' で書いても、解決後のパスに一致すれば効くことも確認している。
  it('applies destination deny rules in YOLO mode', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.YOLO);
    const permissionManager = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.YOLO,
    });
    permissionManager.initialize();
    permissionManager.addSessionDenyRule(
      'CreateSubSession(workspace:/canonical/other repo)',
    );
    config.getPermissionManager = () => permissionManager;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'summarize',
      workspace: 'repo-b',
    });

    expect(
      (await invocation.execute(new AbortController().signal)).error?.message,
    ).toContain('denied by permission rules');
    expect(spawner).not.toHaveBeenCalled();
  });

  // 【補足】確認ダイアログを表示している間に deny ルールが追加された場合、ユーザーが承認しても
  // execute() 時の最終チェックで拒否されることを確認する。
  it('honors a destination deny rule added while approval is pending', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner);
    const permissionManager = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.DEFAULT,
    });
    permissionManager.initialize();
    config.getPermissionManager = () => permissionManager;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'summarize',
      workspace: 'repo-b',
    });
    const signal = new AbortController().signal;
    const confirmation = await invocation.getConfirmationDetails(signal);
    permissionManager.addSessionDenyRule(
      'CreateSubSession(workspace:/canonical/other repo)',
    );
    await confirmation!.onConfirm(ToolConfirmationOutcome.ProceedOnce);

    expect((await invocation.execute(signal)).error?.message).toContain(
      'denied by permission rules',
    );
    expect(spawner).not.toHaveBeenCalled();
  });

  // 【補足】sessionId を指定した「既存サブセッションへの追加プロンプト（follow-up）」の検証:
  // - 説明文・承認ダイアログに送信先セッション（"kid"）が表示される
  // - spawner に sessionId が渡り、結果文は 'first-turn result' ではなく 'result' と表現される
  // - 'sent' モードでは「キューに受け付けた（queued）」と報告する
  // - sessionId に制御文字は不可、model / name とは併用不可（既存セッションの設定は変えられないため）
  // - spawner のエラー（例: 他人のセッション）は「sub-session kid への送信エラー」として返る
  it('sends a follow-up to an earlier sub-session and words the result as one', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'kid', result: 'done' }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const invocation = tool.build({
      prompt: 'and now?',
      sessionId: 'kid',
      workspace: '/repos/b',
    });
    const signal = new AbortController().signal;
    const confirmation = await invocation.getConfirmationDetails(signal);
    expect(invocation.getDescription()).toBe(
      '[first-turn] to "kid" in "/canonical/other repo": and now?',
    );
    // The approver sees which session the prompt goes to.
    // 承認者には、プロンプトがどのセッションに送られるかが見える。
    expect(confirmation).toMatchObject({
      approvalText: expect.stringContaining('Session: "kid"'),
    });
    await confirmation!.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const res = await invocation.execute(signal);
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'and now?',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
      sessionId: 'kid',
    });
    expect(res.llmContent).toContain('result');
    expect(res.llmContent).not.toContain('first-turn result');
    const sent = await tool
      .build({ prompt: 'p', sessionId: 'kid', completion: 'sent' })
      .execute(new AbortController().signal);
    expect(sent.llmContent).toContain('accepted the prompt into its queue');
    expect(sent.returnDisplay).toMatch(/ queued$/);
    expect(() => tool.build({ prompt: 'p', sessionId: 'a\nb' })).toThrow(
      /sessionId/,
    );
    expect(() =>
      tool.build({ prompt: 'p', sessionId: 'kid', model: 'm1' }),
    ).toThrow(/cannot be combined/);
    expect(() =>
      tool.build({ prompt: 'p', sessionId: 'kid', name: 'n' }),
    ).toThrow(/cannot be combined/);
    spawner.mockRejectedValueOnce(new Error('not yours'));
    const refused = await tool
      .build({ prompt: 'p', sessionId: 'kid' })
      .execute(new AbortController().signal);
    expect(refused.llmContent).toBe(
      'Error sending to sub-session kid: not yours',
    );
  });

  it('rejects an empty or unsafe workspace at validation', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    expect(() => tool.build({ prompt: 'do X', workspace: ' ' })).toThrow(
      /workspace/,
    );
    expect(() => tool.build({ prompt: 'do X', workspace: 'a\nb' })).toThrow(
      /control characters/,
    );
  });

  // 【補足】YOLO モードでも同一ワークスペースに ask ルールがあれば人手承認が必要になる。
  // その人手承認で実行した場合は、「YOLO による自動承認」と誤ってラベル付けせず、requiresYolo を付けないことを確認する。
  it('does not label a same-workspace human approval as an automatic YOLO waiver', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.YOLO, true);
    const permissions = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => ['create_sub_session(workspace:repo-b)'],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.YOLO,
    });
    permissions.initialize();
    config.getPermissionManager = () => permissions;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/a',
    });
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    const confirmation = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    expect(confirmation).toMatchObject({ type: 'info' });
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    await invocation.execute(new AbortController().signal);
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/a',
      workspaceGeneration: 'generation-b',
    });
  });

  // 【補足】既定の権限は 'allow' ではなく 'ask'。'allow' だと AUTO モードで分類器の審査を飛ばしてしまい、
  // モデルが書いた委譲プロンプトが誰にも審査されずに実行されるため。
  it('defaults to ask permission so delegated prompts face classifier review', async () => {
    const tool = new CreateSubSessionTool(makeConfig());
    const invocation = tool.build({ prompt: 'do X' });
    expect(await invocation.getDefaultPermission()).toBe('ask');
  });

  // 【補足】spawner が無い（対話型 TUI / ヘッドレス相当）場合は「qwen serve 専用」というエラーを返す。
  it('reports daemon-only when no spawner is wired (interactive / headless)', async () => {
    const tool = new CreateSubSessionTool(makeConfig(undefined));
    const res = await tool
      .build({ prompt: 'do X' })
      .execute(new AbortController().signal);
    expect(res.error?.message).toContain('qwen serve');
    expect(res.returnDisplay).toContain('daemon-only');
  });

  // 【補足】既定の 'first-turn' モード: プロンプトを trim して model / name とともに spawner に渡し、
  // サブセッションの最初のターンの結果をモデル向けの出力に含める。
  it('first-turn (default): passes trimmed params to the spawner and returns its result', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-1',
      result: 'the answer',
      stopReason: 'end_turn',
    }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: '  summarize  ', model: 'm1', name: 'digest' })
      .execute(new AbortController().signal);

    expect(spawner).toHaveBeenCalledWith({
      prompt: 'summarize',
      completion: 'first-turn',
      model: 'm1',
      name: 'digest',
    });
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('the answer');
    expect(res.llmContent).toContain('sub-1');
  });

  // 【補足】'sent' モード（送りっぱなし）: 結果を待たずにセッション ID だけを返し、表示は
  // クリック可能なセッションリンク + 'started' になる。
  it('sent: returns immediately with the session id, not a result', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-2' }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: 'go', completion: 'sent' })
      .execute(new AbortController().signal);

    expect(spawner).toHaveBeenCalledWith({ prompt: 'go', completion: 'sent' });
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('sub-2');
    expect(res.llmContent).toMatch(/did not wait/i);
    expect(res.returnDisplay).toBe('[sub-2](qwen-session://sub-2) started');
  });

  // 【補足】ターンは完了したがテキスト出力が空だった場合も、エラーにせず「出力なし」と伝える。
  it('reports a completed-but-empty first turn without an error', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-3',
      result: '',
      stopReason: 'end_turn',
    }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: 'x' })
      .execute(new AbortController().signal);
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('no text output');
  });

  it.each(['', 'partial answer'])(
    // 【補足】追加プロンプトの待機がタイムアウトした場合、エラーにせず「元のプロンプトはまだキューにあるか
    // 実行中かもしれない」と伝え、途中までの出力があれば添えることを、出力あり/なしの 2 パターンで確認する。
    'reports a timed-out follow-up with partial output %j',
    async (result) => {
      const spawner = vi.fn(async () => ({
        sessionId: 'sub-3',
        result,
        stopReason: 'timeout',
      }));
      const res = await new CreateSubSessionTool(makeConfig(spawner))
        .build({ prompt: 'summarize', sessionId: 'sub-3' })
        .execute(new AbortController().signal);

      expect(res.returnDisplay).toBe('[sub-3](qwen-session://sub-3) timed out');
      expect(res.llmContent).toBe(
        'Timed out waiting for [sub-3](qwen-session://sub-3). The original prompt may still be queued or running.' +
          (result ? `\n\nPartial output:\n\n${result}` : ''),
      );
    },
  );

  it('first-turn: warns when the parent link is live-only (parentSessionPersisted:false)', async () => {
    // The daemon reported the parent lineage was NOT durably written — surface
    // the degraded link so the caller knows it won't survive a daemon restart.
    // デーモンは親子関係が永続的に書き込まれなかったと報告した ―― リンクが劣化していることを表に出し、
    // デーモン再起動後には残らないことを呼び出し元に知らせる。
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-9',
      result: 'the answer',
      stopReason: 'end_turn',
      parentSessionPersisted: false,
    }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: 'x' })
      .execute(new AbortController().signal);
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('live-only');
    expect(res.llmContent).toContain('will not survive a daemon restart');
  });

  // 【補足】同じ警告が 'sent' モードの結果にも付くことを確認する。
  it('sent: warns when the parent link is live-only (parentSessionPersisted:false)', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-10',
      parentSessionPersisted: false,
    }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: 'go', completion: 'sent' })
      .execute(new AbortController().signal);
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('live-only');
    expect(res.llmContent).toContain('will not survive a daemon restart');
  });

  it('does NOT warn about the parent link when it persisted (or is unreported)', async () => {
    // parentSessionPersisted:true → durable link, no warning.
    // parentSessionPersisted:true → 永続化されたリンクなので警告なし。
    const persisted = vi.fn(async () => ({
      sessionId: 'sub-11',
      result: 'ok',
      stopReason: 'end_turn',
      parentSessionPersisted: true,
    }));
    const okRes = await new CreateSubSessionTool(makeConfig(persisted))
      .build({ prompt: 'x' })
      .execute(new AbortController().signal);
    expect(okRes.llmContent).not.toContain('live-only');

    // Field absent (no parent, or a non-reporting path) → also no warning.
    // フィールドが無い（親が無い、または報告しない経路）→ これも警告なし。
    const unreported = vi.fn(async () => ({
      sessionId: 'sub-12',
      result: 'ok',
      stopReason: 'end_turn',
    }));
    const unreportedRes = await new CreateSubSessionTool(makeConfig(unreported))
      .build({ prompt: 'x' })
      .execute(new AbortController().signal);
    expect(unreportedRes.llmContent).not.toContain('live-only');
  });

  // 【補足】spawner が例外を投げた場合、例外を外へ漏らさず error 付きのツール結果に変換することを確認する。
  it('surfaces a spawner error as a tool error', async () => {
    const spawner = vi.fn(async () => {
      throw new Error('spawn boom');
    });
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: 'x' })
      .execute(new AbortController().signal);
    expect(res.error?.message).toContain('spawn boom');
  });

  it('returns as soon as the turn is cancelled, without waiting for the spawn', async () => {
    // Session.ts awaits execute() without racing the abort, so a tool that
    // ignores its signal pins the caller's tool loop until the daemon's
    // 5-minute first-turn ceiling. This spawner never settles.
    //
    // 日本語
    // Session.ts は中断と競わせずに execute() を await するので、シグナルを無視するツールは、
    // デーモンの最初のターン上限（5 分）まで呼び出し元のツールループを止めてしまう。
    // この spawner は決して決着しない（resolve も reject もしない）。
    let rejectSpawn!: (err: Error) => void;
    const spawner = vi.fn(
      () =>
        new Promise<{ sessionId: string }>((_, reject) => {
          rejectSpawn = reject;
        }),
    );
    const ac = new AbortController();
    const tool = new CreateSubSessionTool(makeConfig(spawner));

    const settled = tool.build({ prompt: 'x' }).execute(ac.signal);
    ac.abort();
    const res = await settled;

    expect(res.returnDisplay).toBe('Cancelled');
    expect(res.llmContent).toMatch(/cancelled/i);
    // Returned, not thrown: the scheduler must be told the call did not finish.
    // 例外ではなく結果として返す: スケジューラには「呼び出しが完了しなかった」と伝える必要がある。
    expect(res.interruptedBeforeCompletion).toBe(true);
    // The sub-session is NOT cancelled — it has no abort seam — so the tool
    // must say so rather than implying the work was undone.
    // サブセッション自体はキャンセルされない ―― 中断の仕組みが無い ―― ので、作業が取り消されたかのように
    // 匂わせず、その旨をはっきり伝えなければならない。
    expect(res.llmContent).toMatch(/runs independently|not cancelled/i);
    // The abandoned spawn must not raise an unhandled rejection.
    // 見捨てられた spawn が後で失敗しても、未処理の Promise 拒否（unhandled rejection）を起こしてはならない。
    // 【補足】setTimeout(0) で 1 ティック待ち、未処理拒否が発生すれば vitest が検出できるようにしている。
    rejectSpawn(new Error('late failure nobody is listening for'));
    await new Promise((r) => setTimeout(r, 0));
  });

  it('never calls the spawner when the signal is already aborted', async () => {
    // The abort must be checked BEFORE the spawn starts. Passing `spawner(…)`
    // as an argument evaluates it first, so a pre-cancelled turn would still
    // create a sub-session on the daemon (and consume its concurrency slot)
    // before reporting itself cancelled.
    //
    // 日本語
    // 中断の確認は spawn の開始より「前」に行わなければならない。`spawner(…)` を引数として渡すと
    // それが先に評価されるため、開始前に中断されたターンでもデーモン上にサブセッションが作られ
    // （同時実行枠も消費し）、その後でキャンセルされたと報告することになってしまう。
    // 【補足】そのため実装は raceCancellation(() => spawner(...)) のように関数として渡し、遅延評価している。
    const spawner = vi.fn(async () => ({ sessionId: 'sub-should-not-exist' }));
    const ac = new AbortController();
    ac.abort();

    const res = await new CreateSubSessionTool(makeConfig(spawner))
      .build({ prompt: 'x' })
      .execute(ac.signal);

    expect(spawner).not.toHaveBeenCalled();
    expect(res.returnDisplay).toBe('Cancelled');
    // Nothing was created, so the message must not hedge.
    // 何も作られていないので、メッセージで「作られたかもしれない」とぼかしてはならない。
    expect(res.llmContent).toMatch(/no sub-session was created/i);
    expect(res.llmContent).not.toMatch(/may already have been created/i);
  });

  // 【補足】追加プロンプトの送信中に中断した場合は、「追加プロンプトはすでにキューに入っていて実行されうる」と伝える。
  it('reports that a cancelled follow-up may already be queued', async () => {
    const spawner: SubSessionSpawner = () => new Promise(() => {});
    const ac = new AbortController();
    const result = new CreateSubSessionTool(makeConfig(spawner))
      .build({ prompt: 'x', sessionId: 'kid' })
      .execute(ac.signal);
    ac.abort();

    await expect(result).resolves.toMatchObject({
      llmContent: expect.stringContaining(
        'follow-up prompt may already be queued',
      ),
      interruptedBeforeCompletion: true,
    });
  });

  // 【補足】中断されずに spawn が先に完了した場合は、通常の結果を返す（誤ってキャンセル扱いしない）。
  it('does not report cancellation when the spawn wins the race', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-7', result: 'done' }));
    const ac = new AbortController();
    const res = await new CreateSubSessionTool(makeConfig(spawner))
      .build({ prompt: 'x' })
      .execute(ac.signal);
    expect(res.returnDisplay).not.toBe('Cancelled');
    expect(res.llmContent).toContain('done');
  });

  // 【補足】プロンプトの文字数上限を超えると build() で拒否される（spawner は呼ばれない）。
  // 上限ちょうどは受け付ける境界値テストも行う。
  it('rejects a prompt over the character limit before reaching the spawner', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-8' }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    expect(() =>
      tool.build({ prompt: 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS + 1) }),
    ).toThrow(new RegExp(`${MAX_SUB_SESSION_PROMPT_CHARS}`));
    expect(spawner).not.toHaveBeenCalled();
    // The boundary itself is accepted.
    // 境界値（上限ちょうど）は受け付けられる。
    expect(() =>
      tool.build({ prompt: 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS) }),
    ).not.toThrow();
  });
});
