/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド /goal（goalCommand.ts）の単体テスト。
// /goal は「セッションの目標（Goal）」を設定・編集・一時停止・再開・解除するコマンドで、
// 実際の状態管理は core の GoalRuntime（getSnapshot() で現在状態を読み、dispatch() で変更要求を送る）が行う。
// 検証内容:
// 1. parseGoalCommand(): 引数文字列 → 操作種別（status/set/edit/pause/resume/clear/error）への変換
// 2. goalCommand.action(): 操作種別 → GoalRuntime への要求（create/replace/edit/pause/resume/clear）への変換、
//    楽観的排他制御用の expectedGoalId / expectedRevision の付与、信頼されていないフォルダでの拒否、
//    永続化（persistence）が使えないときの縮退動作
// GoalRuntime と Config はモックで、実際のファイル保存は行わない。
import { describe, expect, it, vi } from 'vitest';
import type {
  Config,
  GoalRuntime,
  GoalSnapshotV2,
  GoalStateResponse,
} from '@qwen-code/qwen-code-core';
import {
  emptyGoalSnapshot,
  GOAL_PAUSE_REASON_COMMAND,
  GoalPersistenceUnavailableError,
} from '@qwen-code/qwen-code-core';
import { goalCommand, parseGoalCommand } from './goalCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】テスト用の「目標あり」スナップショットを作る。goalId='goal-1'・revision=4 が既定値で、
// 多くのテストが dispatch に渡される expectedGoalId / expectedRevision をこの値と比較する。
// Partial<NonNullable<...>> は「goal の各フィールドを任意で上書きできる」型（Java の Builder 的な使い方）。
function goalSnapshot(
  overrides: Partial<NonNullable<GoalSnapshotV2['goal']>> = {},
): GoalSnapshotV2 {
  return {
    v: 2,
    activity: 'idle',
    goal: {
      goalId: 'goal-1',
      revision: 4,
      objective: 'Ship Goal v3',
      status: 'active',
      evidenceCursor: { recordId: 'cursor-1' },
      turnCount: 3,
      activeTimeMs: 1_000,
      tokensUsed: 0,
      createdAt: 10,
      updatedAt: 20,
      ...overrides,
    },
  };
}

// 【補足】目標が未設定（goal: null）のスナップショット。
function noGoalSnapshot(): GoalSnapshotV2 {
  return { v: 2, goal: null, activity: 'idle' };
}

// 【補足】GoalRuntime のモック。getSnapshot は渡されたスナップショットのコピーを返し、
// dispatch は response のコピーで resolve する。structuredClone でディープコピーするのは、
// コマンド側が返り値を書き換えてもテストの期待値が汚れないようにするため。
function makeRuntime(
  snapshot: GoalSnapshotV2,
  response: GoalStateResponse = { snapshot },
) {
  const getSnapshot = vi.fn(() => structuredClone(snapshot));
  const dispatch = vi.fn().mockResolvedValue(structuredClone(response));
  const runtime = { getSnapshot, dispatch } as unknown as GoalRuntime;
  return { dispatch, getSnapshot, runtime };
}

// 【補足】コマンド実行コンテキストのモック。trusted でフォルダ信頼状態、executionMode で
// 対話（interactive）/ 非対話（non_interactive）/ ACP（エディタ連携プロトコル）の実行モードを切り替える。
// getGoalRuntimeReady() は「GoalRuntime の準備（永続データの復元など）が終わるまで待つ」非同期 API。
function makeContext(
  runtime: GoalRuntime,
  {
    trusted = true,
    executionMode = 'interactive',
  }: {
    trusted?: boolean;
    executionMode?: 'interactive' | 'non_interactive' | 'acp';
  } = {},
) {
  const getGoalRuntimeReady = vi.fn().mockResolvedValue(runtime);
  const isTrustedFolder = vi.fn(() => trusted);
  const config = { getGoalRuntimeReady, isTrustedFolder } as unknown as Config;
  const context = createMockCommandContext({
    executionMode,
    services: { config },
  });
  return { context, getGoalRuntimeReady, isTrustedFolder };
}

// 引数文字列の構文解析（パース）だけを検証するグループ。GoalRuntime は使わない。
describe('parseGoalCommand', () => {
  // 【補足】it.each で表形式のケースを一括検証する。ポイント:
  // - 引数なし → status（現在の目標を表示）
  // - サブコマンド名以外の文字列 → set（そのまま目標文として扱う）
  // - 'set pause' のように set を前置すると、予約語 pause でも目標文として扱える
  // - stop/off/reset/none/cancel は clear の別名。ただし 'cancel after tests' のように後ろに語が続くと目標文になる
  // - 先頭の '/goal' が付いていても同じ結果になる
  it.each([
    ['', { kind: 'status' }],
    ['   ', { kind: 'status' }],
    ['ship Goal v3', { kind: 'set', objective: 'ship Goal v3' }],
    ['set ship Goal v3', { kind: 'set', objective: 'ship Goal v3' }],
    ['set pause', { kind: 'set', objective: 'pause' }],
    ['edit ship it better', { kind: 'edit', objective: 'ship it better' }],
    ['pause', { kind: 'pause' }],
    ['resume', { kind: 'resume' }],
    ['clear', { kind: 'clear' }],
    ['stop', { kind: 'clear' }],
    ['off', { kind: 'clear' }],
    ['reset', { kind: 'clear' }],
    ['none', { kind: 'clear' }],
    ['cancel', { kind: 'clear' }],
    ['cancel after tests', { kind: 'set', objective: 'cancel after tests' }],
    ['pause after tests', { kind: 'set', objective: 'pause after tests' }],
    ['/goal', { kind: 'status' }],
    ['/goal ship it', { kind: 'set', objective: 'ship it' }],
    ['/goal set ship it', { kind: 'set', objective: 'ship it' }],
    ['/goal set pause', { kind: 'set', objective: 'pause' }],
    ['/goal edit revised', { kind: 'edit', objective: 'revised' }],
    ['/goal pause', { kind: 'pause' }],
    ['/goal resume', { kind: 'resume' }],
    ['/goal clear', { kind: 'clear' }],
    ['/goal stop', { kind: 'clear' }],
  ] as const)('parses %j', (args, expected) => {
    expect(parseGoalCommand(args)).toEqual(expected);
  });

  // set / edit の後ろに目標文が無い（空白のみ含む）場合はエラーにすること。
  it.each(['set', 'set   ', 'edit', ' edit\n\t'])(
    'rejects an empty objective for %j',
    (args) => {
      expect(parseGoalCommand(args)).toMatchObject({
        kind: 'error',
        message: expect.stringMatching(/requires an objective/i),
      });
    },
  );

  // 【補足】目標文の長さに上限を設けていないこと（4,000 文字超でも切り詰めない）。
  it('does not impose an objective length cap', () => {
    const objective = `${'x'.repeat(4_001)}-end`;
    expect(parseGoalCommand(`set ${objective}`)).toEqual({
      kind: 'set',
      objective,
    });
  });
});

describe('goalCommand', () => {
  // /goal が 3 つの実行モードすべてで使えること。
  it('is available in interactive, non-interactive, and ACP modes', () => {
    expect(goalCommand.supportedModes).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  // 【補足】非対話モードでも、編集・一時停止・再開は正規の GoalRuntime（canonical runtime）に
  // dispatch されることを確認する。pause には「/goal pause で止めた」ことを示す理由文字列が付く。
  it.each([
    [
      'edit revised',
      {
        action: 'edit',
        objective: 'revised',
        expectedGoalId: 'goal-1',
        expectedRevision: 4,
      },
    ],
    [
      'pause',
      {
        action: 'pause',
        expectedGoalId: 'goal-1',
        expectedRevision: 4,
        reason: GOAL_PAUSE_REASON_COMMAND,
      },
    ],
    [
      'resume',
      {
        action: 'resume',
        expectedGoalId: 'goal-1',
        expectedRevision: 4,
      },
    ],
  ] as const)(
    'uses the canonical runtime for non-interactive /goal %s',
    async (args, expectedRequest) => {
      const { dispatch, runtime } = makeRuntime(goalSnapshot());
      const { context } = makeContext(runtime, {
        executionMode: 'non_interactive',
      });

      const result = await goalCommand.action!(context, args);

      expect(dispatch).toHaveBeenCalledWith(expectedRequest);
      expect(result).toMatchObject({ type: 'goal_control' });
    },
  );

  // 【補足】ACP モードでの各操作について、dispatch への要求内容と、コマンドの戻り値
  // （type: 'goal_control'。UI/クライアント側に「操作・応答・原因（cause）」を伝えるオブジェクト）を検証する。
  // 既存の目標があるため set は replace（置き換え）になる。
  it.each([
    [
      'set Ship it',
      { action: 'replace', objective: 'Ship it' },
      { kind: 'set', objective: 'Ship it' },
    ],
    [
      'edit revised',
      { action: 'edit', objective: 'revised' },
      { kind: 'edit', objective: 'revised' },
    ],
    [
      'pause',
      { action: 'pause', reason: GOAL_PAUSE_REASON_COMMAND },
      { kind: 'pause' },
    ],
    ['resume', { action: 'resume' }, { kind: 'resume' }],
    ['clear', { action: 'clear' }, { kind: 'clear' }],
  ] as const)(
    'uses the canonical runtime for ACP /goal %s',
    async (args, request, operation) => {
      const snapshot = goalSnapshot();
      const { dispatch, runtime } = makeRuntime(snapshot);
      const { context, getGoalRuntimeReady } = makeContext(runtime, {
        executionMode: 'acp',
      });

      const result = await goalCommand.action!(context, args);

      expect(dispatch).toHaveBeenCalledWith({
        ...request,
        expectedGoalId: 'goal-1',
        expectedRevision: 4,
      });
      expect(result).toEqual({
        type: 'goal_control',
        operation,
        response: { snapshot },
        cause: request.action,
      });
      expect(getGoalRuntimeReady).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】目標文が空の set / edit は、GoalRuntime の準備待ち（runtime admission）に入る前に弾くこと。
  // 無駄に永続データの読み込みを起こさないための確認。
  it('rejects invalid set and edit commands before runtime admission', async () => {
    const { runtime } = makeRuntime(noGoalSnapshot());
    const { context, getGoalRuntimeReady } = makeContext(runtime);

    for (const args of ['set', 'edit   ']) {
      const result = await goalCommand.action!(context, args);
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringMatching(/requires an objective/i),
      });
    }
    expect(getGoalRuntimeReady).not.toHaveBeenCalled();
  });

  // 【補足】引数なし（status）は、準備完了を待ってから getSnapshot() で正式な状態を読むだけで、
  // dispatch（状態変更）は行わないこと。invocationCallOrder で「準備待ち → 読み取り」の呼び出し順も検証している。
  it('awaits runtime readiness and reads authoritative status without dispatch', async () => {
    const snapshot = goalSnapshot({ status: 'paused' });
    const { dispatch, getSnapshot, runtime } = makeRuntime(snapshot);
    const { context, getGoalRuntimeReady } = makeContext(runtime);

    const result = await goalCommand.action!(context, '');

    expect(result).toEqual({
      type: 'goal_control',
      operation: { kind: 'status' },
      response: { snapshot },
    });
    expect(getGoalRuntimeReady).toHaveBeenCalledTimes(1);
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(getGoalRuntimeReady.mock.invocationCallOrder[0]).toBeLessThan(
      getSnapshot.mock.invocationCallOrder[0]!,
    );
    expect(dispatch).not.toHaveBeenCalled();
  });

  // 目標が無いときの set は create（新規作成）要求になること。結果は addItem ではなく戻り値で返すこと。
  it('maps a set operation to create when no Goal exists', async () => {
    const before = noGoalSnapshot();
    const after = goalSnapshot({ objective: 'Ship it', revision: 1 });
    const { dispatch, runtime } = makeRuntime(before, { snapshot: after });
    const { context } = makeContext(runtime);

    const result = await goalCommand.action!(context, 'Ship it');

    expect(dispatch).toHaveBeenCalledWith({
      action: 'create',
      objective: 'Ship it',
    });
    expect(result).toEqual({
      type: 'goal_control',
      operation: { kind: 'set', objective: 'Ship it' },
      response: { snapshot: after },
      cause: 'create',
    });
    expect(result).not.toHaveProperty('content');
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  // 【補足】目標が既にあるときの set は replace になり、現在の goalId / revision を付けて送ること。
  // （他の操作と競合して revision が変わっていたら runtime 側で拒否できる＝楽観的排他制御）
  it('maps set to a versioned replace when a Goal exists', async () => {
    const before = goalSnapshot();
    const after = goalSnapshot({
      goalId: 'goal-2',
      revision: 1,
      objective: 'Replace it',
    });
    const { dispatch, runtime } = makeRuntime(before, { snapshot: after });
    const { context } = makeContext(runtime);

    const result = await goalCommand.action!(context, 'set Replace it');

    expect(dispatch).toHaveBeenCalledWith({
      action: 'replace',
      objective: 'Replace it',
      expectedGoalId: 'goal-1',
      expectedRevision: 4,
    });
    expect(result).toEqual({
      type: 'goal_control',
      operation: { kind: 'set', objective: 'Replace it' },
      response: { snapshot: after },
      cause: 'replace',
    });
  });

  // edit / pause / resume / clear がそれぞれ版数付き（goalId + revision）の要求として dispatch されること。
  it('dispatches versioned edit, pause, resume, and clear requests', async () => {
    const cases = [
      [
        'edit Better objective',
        { kind: 'edit', objective: 'Better objective' },
        {
          action: 'edit',
          objective: 'Better objective',
          expectedGoalId: 'goal-1',
          expectedRevision: 4,
        },
      ],
      [
        'pause',
        { kind: 'pause' },
        {
          action: 'pause',
          expectedGoalId: 'goal-1',
          expectedRevision: 4,
          reason: GOAL_PAUSE_REASON_COMMAND,
        },
      ],
      [
        'resume',
        { kind: 'resume' },
        {
          action: 'resume',
          expectedGoalId: 'goal-1',
          expectedRevision: 4,
        },
      ],
      [
        'clear',
        { kind: 'clear' },
        {
          action: 'clear',
          expectedGoalId: 'goal-1',
          expectedRevision: 4,
        },
      ],
    ] as const;

    for (const [args, operation, request] of cases) {
      const snapshot = goalSnapshot();
      const { dispatch, runtime } = makeRuntime(snapshot);
      const { context } = makeContext(runtime);

      const result = await goalCommand.action!(context, args);

      expect(dispatch).toHaveBeenCalledWith(request);
      expect(result).toEqual({
        type: 'goal_control',
        operation,
        response: { snapshot },
        cause: request.action,
      });
      expect(result).not.toHaveProperty('content');
    }
  });

  // 対象の目標が無いのに edit / pause / resume しようとしたらエラーを返し、dispatch しないこと。
  it.each(['edit new objective', 'pause', 'resume'])(
    'rejects %j when no Goal exists',
    async (args) => {
      const { dispatch, runtime } = makeRuntime(noGoalSnapshot());
      const { context } = makeContext(runtime);

      const result = await goalCommand.action!(context, args);

      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringMatching(/no goal/i),
      });
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  // 【補足】目標が無いときの clear はエラーにせず、dispatch もせず、現状のスナップショットを返すこと（何もしない成功扱い）。
  it('treats clear with no Goal as an authoritative no-op status response', async () => {
    const snapshot = noGoalSnapshot();
    const { dispatch, runtime } = makeRuntime(snapshot);
    const { context } = makeContext(runtime);

    const result = await goalCommand.action!(context, 'clear');

    expect(result).toEqual({
      type: 'goal_control',
      operation: { kind: 'clear' },
      response: { snapshot },
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  // フック（hook）関連のサービスが無くても目標を作成できること。
  it('creates a Goal without requiring hook services', async () => {
    const before = noGoalSnapshot();
    const after = goalSnapshot({ objective: 'Bare Goal', revision: 1 });
    const { dispatch, runtime } = makeRuntime(before, { snapshot: after });
    const { context } = makeContext(runtime);

    const result = await goalCommand.action!(context, 'set Bare Goal');

    expect(dispatch).toHaveBeenCalledWith({
      action: 'create',
      objective: 'Bare Goal',
    });
    expect(result).toMatchObject({ type: 'goal_control' });
  });

  // 【補足】信頼されていないワークスペースでは、目標を「進める」操作（set / edit / resume）を拒否すること。
  // 目標が有効だとエージェントが自律的に作業を続けるため、未信頼フォルダでは許可しない設計【推測】。
  it.each(['set Ship it', 'edit Better', 'resume'])(
    'rejects %j in an untrusted workspace before runtime admission',
    async (args) => {
      const { dispatch, runtime } = makeRuntime(goalSnapshot());
      const { context, getGoalRuntimeReady } = makeContext(runtime, {
        trusted: false,
      });

      const result = await goalCommand.action!(context, args);

      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringMatching(/trusted workspaces/i),
      });
      expect(getGoalRuntimeReady).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  // 【補足】逆に、状態表示・解除・一時停止は「止める側」の安全な操作なので、未信頼フォルダでも許可されること。
  it.each(['', 'clear', 'pause'])(
    'still allows %j in an untrusted workspace',
    async (args) => {
      const { runtime } = makeRuntime(goalSnapshot());
      const { context } = makeContext(runtime, { trusted: false });

      const result = await goalCommand.action!(context, args);

      expect(result).toMatchObject({ type: 'goal_control' });
    },
  );

  // 【補足】GoalRuntime の準備で例外が出た場合、エラーメッセージを返すだけで、状態（response）を含めず UI にも追記しないこと。
  it('maps runtime errors to the existing error action without state', async () => {
    const failure = new Error('Goal persistence is unavailable');
    const getGoalRuntimeReady = vi.fn().mockRejectedValue(failure);
    const config = {
      getGoalRuntimeReady,
      isTrustedFolder: () => true,
    } as unknown as Config;
    const context = createMockCommandContext({ services: { config } });

    const result = await goalCommand.action!(context, 'status objective');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Goal persistence is unavailable',
    });
    expect(result).not.toHaveProperty('response');
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  describe('goal persistence unavailable', () => {
    // In ACP an error return throws out of `#processSlashCommandResult`, so
    // failing here fails the user's whole prompt request — and a sticky
    // `recoveryError` keeps failing it for the rest of the session, while
    // `GET /goals` answers the same question fine. The sibling
    // `sessionGoalGet`/`sessionGoalClear` ext methods already degrade.
    // 日本語
    // ACP ではエラーを返すと `#processSlashCommandResult` から例外として外へ投げられるため、ここで失敗すると
    // ユーザーのプロンプト要求全体が失敗する。さらに一度記録された `recoveryError` が残り続け、そのセッションの
    // 残りの間ずっと失敗させてしまう。一方 `GET /goals` は同じ問いに問題なく答えられる。
    // 兄弟の ext メソッド `sessionGoalGet` / `sessionGoalClear` は既に縮退（degrade）動作をする。
    // 【補足】unavailableContext() は「永続化が使えない（GoalPersistenceUnavailableError）」かつ
    // 会話記録サービス（getChatRecordingService）が無い＝保存済みの目標が残っている可能性がない状況を作る。
    function unavailableContext() {
      const getGoalRuntimeReady = vi
        .fn()
        .mockRejectedValue(
          new GoalPersistenceUnavailableError('no transcript'),
        );
      const config = {
        getGoalRuntimeReady,
        getChatRecordingService: () => undefined,
        isTrustedFolder: () => true,
      } as unknown as Config;
      return createMockCommandContext({
        executionMode: 'acp',
        services: { config },
      });
    }

    // status / clear は、空のスナップショットを返して成功扱いにすること（失敗させない）。
    it.each(['', 'clear'])(
      'answers %j with an empty snapshot instead of failing',
      async (args) => {
        const result = await goalCommand.action!(unavailableContext(), args);

        expect(result).toEqual({
          type: 'goal_control',
          operation: parseGoalCommand(args),
          response: { snapshot: emptyGoalSnapshot() },
        });
      },
    );

    // 【補足】記録サービスが存在する（＝永続化済みの目標が残っている可能性がある）状態で復元に失敗した場合は、
    // 「目標なし」と偽らずにエラーを返すこと。
    it.each(['', 'clear'])(
      'fails %j when recovery fails while persisted Goal state may remain',
      async (args) => {
        const getGoalRuntimeReady = vi
          .fn()
          .mockRejectedValue(
            new GoalPersistenceUnavailableError('migration write failed'),
          );
        const config = {
          getGoalRuntimeReady,
          getChatRecordingService: () => ({}),
          isTrustedFolder: () => true,
        } as unknown as Config;
        const context = createMockCommandContext({ services: { config } });

        const result = await goalCommand.action!(context, args);

        expect(result).toEqual({
          type: 'message',
          messageType: 'error',
          content: 'migration write failed',
        });
        expect(result).not.toHaveProperty('response');
      },
    );

    // set / edit / resume は本当に永続化が必要なので、引き続きエラーにすること。
    it.each(['Ship it', 'edit revised', 'resume'])(
      'still fails %j, which genuinely needs persistence',
      async (args) => {
        const result = await goalCommand.action!(unavailableContext(), args);

        expect(result).toMatchObject({
          type: 'message',
          messageType: 'error',
        });
      },
    );

    // 【補足】clear の dispatch 自体が失敗したら成功と報告しないこと。スナップショットも変更されていないことを確認する。
    it('does not report a failed clear dispatch as successful', async () => {
      const snapshot = goalSnapshot();
      const { dispatch, runtime } = makeRuntime(snapshot);
      dispatch.mockRejectedValue(
        new GoalPersistenceUnavailableError('journal write failed'),
      );
      const { context } = makeContext(runtime);

      const result = await goalCommand.action!(context, 'clear');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'journal write failed',
      });
      expect(result).not.toHaveProperty('response');
      expect(runtime.getSnapshot()).toEqual(snapshot);
    });
  });

  // Config が無い場合はエラーを返すこと。
  it('rejects when config is missing', async () => {
    const context = createMockCommandContext();
    const result = await goalCommand.action!(context, 'Ship it');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Configuration is not available.',
    });
  });
});
