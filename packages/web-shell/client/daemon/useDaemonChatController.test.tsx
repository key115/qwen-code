// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useReducer } from 'react';
import type {
  DaemonInputAnnotation,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import type { SessionChatController } from '../chat-core/contract.js';
import type { PromptFile, PromptImage } from '../adapters/promptTypes.js';

// 【補足】このファイルの役割: ./useDaemonChatController.ts のフック（useDaemonChatController /
// useDaemonChatControllerFromState）の単体テスト。これらは daemon セッションの状態（接続・
// トランスクリプト・保留中の権限要求）を、バックエンド非依存のチャットコントローラー
// （SessionChatController, ../chat-core/contract.ts）に結び付け、App.tsx や components/ChatPane.tsx の
// チャット画面（../chat-core/ChatSurface）が使う。
// 主な検証観点:
// - 送信（submit）・中断（cancel）・権限承認（respondApproval）・質問回答（respondQuestion）が
//   正しい daemon 操作に変換され、受付結果（admission: accepted / rejected / unknown）を返すこと
// - 各操作の進行状態（operations の state: running → established / failed / unsettled）が、
//   daemon からの終了イベントや保留中権限の消滅に応じて正しく遷移すること
// - セッション切替（s1 → s2 → s1）でコントローラーが作り直されても、実行中のターン情報が失われないこと
//
// 【補足】harness は DaemonSessionProvider のフックが返す値をテストから書き換えるための共有状態。
// vi.mock() のファクトリーはファイル読み込み時（import より前）に実行されるので、そこから参照する
// オブジェクトは vi.hoisted() で先に作っておく必要がある。promptSettledListener には、コントローラーが
// 登録した「プロンプト完了イベント」のリスナーが入り、テストが直接呼んで daemon からの通知を再現する。
const harness = vi.hoisted(() => ({
  connection: {
    sessionId: 's1',
    workspaceCwd: '/w',
    loadingTranscript: false,
    missingSession: false,
    error: undefined as string | undefined,
    capabilities: { features: [] as string[] },
  } as Record<string, unknown>,
  submitPrompt: vi.fn(async () => ({ promptId: 'p1' })),
  cancel: vi.fn(async () => {}),
  submitPermission: vi.fn(async () => true),
  respondToPermission: vi.fn(async () => true),
  blocks: [] as readonly DaemonTranscriptBlock[],
  pendingPermissions: [] as readonly DaemonTranscriptBlock[],
  promptSettledListener: undefined as ((event: unknown) => void) | undefined,
  history: {
    loadMore: vi.fn(async () => {}),
    hasMore: false,
    loading: false,
    capacityReached: false,
    paginationError: false,
  },
  surfaceEditor: null as Record<string, unknown> | null,
}));

// 【補足】DaemonSessionProvider（実際の daemon 接続を管理するプロバイダー）のフックをすべて harness の
// 値を返すモックに置き換える。これにより daemon も React のプロバイダーも無しでコントローラーだけを試せる。
// 以下の i18n・メッセージ変換・各 UI 部品のモックも、テスト対象と無関係な依存を切り離すためのもの。
// ChatEditor のモックだけは受け取った props（onSubmit / onCancel など）を harness.surfaceEditor に
// 保存し、ChatSurface 経由の操作をテストから呼べるようにしている。
vi.mock('./session/DaemonSessionProvider.js', () => ({
  useDaemonConnection: () => harness.connection,
  useDaemonActions: () => ({
    submitPrompt: harness.submitPrompt,
    cancel: harness.cancel,
    submitPermission: harness.submitPermission,
    respondToPermission: harness.respondToPermission,
  }),
  useDaemonTranscriptBlocks: () => harness.blocks,
  useDaemonPendingPermissions: () => harness.pendingPermissions,
  useDaemonTranscriptHistory: () => harness.history,
  useDaemonPromptSettled: (listener: unknown) => {
    harness.promptSettledListener = listener as (event: unknown) => void;
  },
  useOptionalDaemonPromptSettled: (listener: unknown) => {
    harness.promptSettledListener = listener as (event: unknown) => void;
  },
}));
vi.mock('../i18n.js', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../hooks/useMessages.js', () => ({
  useMessagesFromBlocks: () => [],
}));
vi.mock('../hooks/useComposerCore.js', () => ({
  getComposerDraftStorageKey: (sessionId: string) => `draft:${sessionId}`,
}));
vi.mock('../components/TranscriptViewport.js', () => ({
  TranscriptViewport: () => null,
}));
vi.mock('../components/messages/ToolApproval.js', () => ({
  ToolApproval: () => null,
}));
vi.mock('../components/messages/AskUserQuestion.js', () => ({
  AskUserQuestion: () => null,
}));
vi.mock('../components/ChatEditor.js', () => ({
  ChatEditor: (props: Record<string, unknown>) => {
    harness.surfaceEditor = props;
    return null;
  },
}));

import { ChatSurface } from '../chat-core/ChatSurface.js';
import * as permissionSignals from './permission-signals.js';
import {
  useDaemonChatController,
  useDaemonChatControllerFromState,
  type DaemonChatControllerFromStateOptions,
} from './useDaemonChatController.js';
import { cleanupReact, mountReact } from '../test/reactHarness.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】Probe はテスト対象のフックを呼んで、その戻り値（コントローラー）を外部変数に書き出す
// 観測用コンポーネント。forceRerender() で強制的に再描画し、harness を書き換えた後のフックの
// 挙動（コントローラーの参照が維持されるか・値が更新されるか）を確認する。
let controller: SessionChatController | undefined;
let forceRerender: (() => void) | undefined;
function Probe() {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  forceRerender = () => act(() => bump());
  controller = useDaemonChatController();
  return null;
}

// 【補足】トランスクリプト上の「権限要求」ブロック（エージェントがツール実行の許可などを求めるもの）を
// 作るテスト用ファクトリー。opts で種類を切り替える。
// - 既定: 通常のツール承認（rawInput が空）
// - questions: true: ユーザーへの質問（AskUserQuestion。rawInput.questions に質問の配列）
// - plan: true: プランモード終了の承認（exit_plan_mode）
// - allowOnce: false: 「1 回だけ許可（allow_once）」の選択肢を持たない
function permissionBlock(
  requestId: string,
  opts: { questions?: boolean; allowOnce?: boolean; plan?: boolean } = {},
): DaemonTranscriptBlock {
  const options = [
    ...(opts.allowOnce === false
      ? []
      : [{ optionId: 'submit', label: 'Submit', raw: { kind: 'allow_once' } }]),
    { optionId: 'cancel', label: 'Cancel', raw: { kind: 'reject_once' } },
  ];
  const toolCall = opts.plan
    ? {
        kind: 'switch_mode',
        _meta: { toolName: 'exit_plan_mode' },
        rawInput: {},
      }
    : opts.questions
      ? { rawInput: { questions: [{ question: 'Q0?' }, { question: 'Q1?' }] } }
      : { rawInput: {} };
  return {
    id: `perm-${requestId}`,
    kind: 'permission',
    requestId,
    sessionId: 's1',
    title: 'permission',
    resolved: undefined,
    options,
    toolCall,
    preview: { kind: 'generic' },
    createdAt: 1,
    updatedAt: 1,
  } as unknown as DaemonTranscriptBlock;
}

// 【補足】各テストの前に harness を初期状態（セッション s1、保留中権限なし、各操作は成功）に戻す。
beforeEach(() => {
  harness.connection.sessionId = 's1';
  harness.connection.loadingTranscript = false;
  harness.connection.missingSession = false;
  harness.connection.error = undefined;
  harness.connection.planExecutionMode = undefined;
  harness.connection.capabilities = { features: [] };
  harness.submitPrompt.mockClear();
  harness.submitPrompt.mockResolvedValue({ promptId: 'p1' });
  harness.cancel.mockClear();
  harness.cancel.mockResolvedValue(undefined);
  harness.submitPermission.mockClear();
  harness.submitPermission.mockResolvedValue(true);
  harness.respondToPermission.mockClear();
  harness.respondToPermission.mockResolvedValue(true);
  harness.blocks = [];
  harness.pendingPermissions = [];
  harness.promptSettledListener = undefined;
  harness.history.loadMore.mockClear();
  controller = undefined;
  forceRerender = undefined;
});

afterEach(() => {
  cleanupReact();
});

describe('useDaemonChatController', () => {
  // 【補足】送信時の入力注釈（@ファイル参照などの位置と参照先）が submitPrompt にそのまま渡ること。
  it('forwards inputAnnotations to the submit action', async () => {
    mountReact(<Probe />);
    const annotations: DaemonInputAnnotation[] = [
      {
        type: 'reference',
        start: 0,
        end: 5,
        text: '@a.ts',
        reference: { id: 'ref-1', kind: 'file', value: '/w/a.ts' },
      },
    ];
    await controller!.submit({
      text: 'hi',
      metadata: { inputAnnotations: annotations },
    });
    expect(harness.submitPrompt).toHaveBeenCalledWith(
      'hi',
      expect.objectContaining({ inputAnnotations: annotations }),
    );
  });

  it('binds loadOlder to the transcript history loader and forwards retry options', async () => {
    mountReact(<Probe />);
    // Dropping the loadOlder binding leaves the capability undefined, so the
    // surface would silently lose older-history pagination; dropping the
    // options parameter loses { force: true } on pagination-error retries;
    // dropping the per-render ref update pins the mount-time history handle.
    // loadOlder の結び付けを外すとこの機能が undefined になり、画面は古い履歴のページングを黙って
    // 失ってしまう。options 引数を外すと、ページング失敗時の再試行で { force: true } が失われる。
    // 描画ごとの ref 更新を外すと、マウント時の履歴ハンドルに固定されてしまう。
    // 【補足】そのため、再描画後に差し替えた新しい loadMore が呼ばれることまで確認している。
    expect(controller!.loadOlder).toBeDefined();
    await controller!.loadOlder!();
    expect(harness.history.loadMore).toHaveBeenCalledTimes(1);
    expect(harness.history.loadMore).toHaveBeenLastCalledWith(undefined);
    const originalHistory = harness.history;
    const nextLoadMore = vi.fn(async () => {});
    harness.history = { ...originalHistory, loadMore: nextLoadMore };
    try {
      forceRerender!();
      await controller!.loadOlder!({ force: true });
      expect(originalHistory.loadMore).toHaveBeenCalledTimes(1);
      expect(nextLoadMore).toHaveBeenCalledTimes(1);
      expect(nextLoadMore).toHaveBeenLastCalledWith({ force: true });
    } finally {
      harness.history = originalHistory;
    }
  });

  // 【補足】履歴ページングの状態（さらに古い履歴があるか・読み込み中か・保持上限に達したか・
  // ページング失敗か）の 4 つのフラグが、それぞれ独立にコントローラーへ反映されることを確認する。
  // コントローラーの参照は同じセッションの間は変わらず（toBe(initialController)）、getter が
  // 毎回最新値を読む設計になっている。
  it('projects reactive transcript history pagination facts through the session-stable controller', () => {
    mountReact(<Probe />);
    const initialController = controller!;
    expect([
      initialController.hasOlderHistory,
      initialController.loadingOlderHistory,
      initialController.historyCapacityReached,
      initialController.historyPaginationError,
    ]).toEqual([false, false, false, false]);
    const originalHistory = harness.history;
    const cases: Array<{
      wire: 'hasMore' | 'loading' | 'capacityReached' | 'paginationError';
      expected: [boolean, boolean, boolean, boolean];
    }> = [
      { wire: 'hasMore', expected: [true, false, false, false] },
      { wire: 'loading', expected: [false, true, false, false] },
      { wire: 'capacityReached', expected: [false, false, true, false] },
      { wire: 'paginationError', expected: [false, false, false, true] },
    ];
    try {
      for (const { wire, expected } of cases) {
        harness.history = {
          ...originalHistory,
          hasMore: false,
          loading: false,
          capacityReached: false,
          paginationError: false,
          [wire]: true,
        };
        forceRerender!();
        expect(controller).toBe(initialController);
        expect([
          controller!.hasOlderHistory,
          controller!.loadingOlderHistory,
          controller!.historyCapacityReached,
          controller!.historyPaginationError,
        ]).toEqual(expected);
      }
    } finally {
      harness.history = originalHistory;
    }
  });

  // 【補足】保留中の権限要求を「質問（pendingQuestions）」と「ツール承認（pendingApprovals）」に
  // 振り分けること。画面ではそれぞれ別の UI（AskUserQuestion / ToolApproval）で表示される。
  it('splits question permissions from tool approvals', () => {
    harness.pendingPermissions = [
      permissionBlock('q1', { questions: true }),
      permissionBlock('a1'),
    ];
    mountReact(<Probe />);
    expect(controller!.pendingQuestions.map((q) => q.id)).toEqual(['q1']);
    expect(controller!.pendingApprovals.map((a) => a.id)).toEqual(['a1']);
    // The render-ready request payload is pinned, not just the ids: emptying
    // request.options at the binding must turn this red.
    // 描画に使う要求の中身まで固定して検証する（id だけではない）: 結び付けの箇所で request.options を
    // 空にする変更をすれば、このテストは失敗しなければならない。
    expect(
      controller!.pendingApprovals[0].request.options.map((o) => o.id),
    ).toEqual(['submit', 'cancel']);
    expect(
      (
        controller!.pendingQuestions[0].request.rawInput as {
          questions?: unknown;
        }
      ).questions,
    ).toEqual([{ question: 'Q0?' }, { question: 'Q1?' }]);
  });

  it('refreshes the cached request when a re-emitted payload changes under the same id', () => {
    harness.pendingPermissions = [permissionBlock('a1')];
    mountReact(<Probe />);
    const before = controller!.pendingApprovals[0].request;
    expect(before.title).toBe('permission');
    // The daemon re-emits permission.request for the same requestId with a
    // changed title and a bumped revision; id and classification are unchanged.
    // daemon は同じ requestId で permission.request を再送することがあり、そのときタイトルが変わり
    // リビジョン（updatedAt）が上がる。id と分類（承認か質問か）は変わらない。
    // 【補足】コントローラーは参照の安定のため要求オブジェクトをキャッシュしているので、内容が変わったら
    // キャッシュを作り直す必要がある。以下 4 テストは、そのリビジョン判定（pendingPermissionRevision）の
    // 各要素（updatedAt・title・選択肢 ID）がそれぞれ必要であることを確認する。
    harness.pendingPermissions = [
      {
        ...permissionBlock('a1'),
        title: 'Run ls',
        updatedAt: 2,
      } as DaemonTranscriptBlock,
    ];
    forceRerender!();
    const after = controller!.pendingApprovals[0].request;
    expect(after.title).toBe('Run ls');
    expect(after).not.toBe(before);
  });

  it('refreshes the cached request on a rawInput-only re-emit via the updatedAt term', () => {
    harness.pendingPermissions = [permissionBlock('a1')];
    mountReact(<Probe />);
    expect(
      (controller!.pendingApprovals[0].request.rawInput as { command?: string })
        .command,
    ).toBeUndefined();
    // Same id, title and option ids; only toolCall.rawInput changes and the
    // revision bumps. Only the updatedAt term can catch this shape, so dropping
    // it from the revision must turn this red.
    // id・タイトル・選択肢 ID は同じで、toolCall.rawInput だけが変わりリビジョンが上がる。この形を
    // 検出できるのは updatedAt の要素だけなので、それをリビジョンから外せばこのテストは失敗しなければならない。
    harness.pendingPermissions = [
      {
        ...permissionBlock('a1'),
        toolCall: { rawInput: { command: 'pwd' } },
        updatedAt: 2,
      } as DaemonTranscriptBlock,
    ];
    forceRerender!();
    expect(
      (controller!.pendingApprovals[0].request.rawInput as { command?: string })
        .command,
    ).toBe('pwd');
  });

  it('refreshes the cached request on a title-only re-emit at the same revision', () => {
    harness.pendingPermissions = [permissionBlock('a1')];
    mountReact(<Probe />);
    // Same updatedAt and option ids; only the title changes. Only the title term
    // can catch this shape, so dropping it from the revision must turn this red.
    // updatedAt と選択肢 ID は同じで、タイトルだけが変わる。この形を検出できるのはタイトルの要素だけなので、
    // それをリビジョンから外せばこのテストは失敗しなければならない。
    harness.pendingPermissions = [
      { ...permissionBlock('a1'), title: 'Run pwd' } as DaemonTranscriptBlock,
    ];
    forceRerender!();
    expect(controller!.pendingApprovals[0].request.title).toBe('Run pwd');
  });

  it('refreshes the cached request on an option-id-only re-emit at the same revision', () => {
    harness.pendingPermissions = [permissionBlock('a1')];
    mountReact(<Probe />);
    expect(
      controller!.pendingApprovals[0].request.options.map((o) => o.id),
    ).toEqual(['submit', 'cancel']);
    // Same updatedAt and title; only the option ids change. Only the option-id
    // term can catch this shape, so dropping it must turn this red.
    // updatedAt とタイトルは同じで、選択肢 ID だけが変わる。この形を検出できるのは選択肢 ID の要素だけ
    // なので、それを外せばこのテストは失敗しなければならない。
    harness.pendingPermissions = [
      {
        ...permissionBlock('a1'),
        options: [
          { optionId: 'allow', label: 'Allow', raw: { kind: 'allow_once' } },
          { optionId: 'deny', label: 'Deny', raw: { kind: 'reject_once' } },
        ],
      } as DaemonTranscriptBlock,
    ];
    forceRerender!();
    expect(
      controller!.pendingApprovals[0].request.options.map((o) => o.id),
    ).toEqual(['allow', 'deny']);
  });

  // 【補足】質問への回答は、その権限要求の allow_once（1 回だけ許可）選択肢への投票として送り、回答は
  // 「質問の番号 → 回答」のオブジェクトにする。次の 2 テストは、questionId が番号でない場合や
  // allow_once 選択肢が無い場合に、送信せず rejected を返すことを確認する。
  it('answers a question by voting its allow_once option with indexed answers', async () => {
    harness.pendingPermissions = [permissionBlock('q1', { questions: true })];
    mountReact(<Probe />);
    const result = await controller!.respondQuestion('q1', [
      { questionId: '0', value: 'Alice' },
      { questionId: '1', value: 'Bob' },
    ]);
    expect(result.admission).toBe('accepted');
    expect(harness.submitPermission).toHaveBeenCalledWith('q1', 'submit', {
      '0': 'Alice',
      '1': 'Bob',
    });
  });

  it('rejects a question answer whose questionId is not a valid index', async () => {
    harness.pendingPermissions = [permissionBlock('q1', { questions: true })];
    mountReact(<Probe />);
    const result = await controller!.respondQuestion('q1', [
      { questionId: 'not-an-index', value: 'Alice' },
    ]);
    expect(result.admission).toBe('rejected');
    expect(harness.submitPermission).not.toHaveBeenCalled();
  });

  it('rejects a question with no allow_once submit option', async () => {
    harness.pendingPermissions = [
      permissionBlock('q1', { questions: true, allowOnce: false }),
    ];
    mountReact(<Probe />);
    const result = await controller!.respondQuestion('q1', [
      { questionId: '0', value: 'Alice' },
    ]);
    expect(result.admission).toBe('rejected');
    expect(harness.submitPermission).not.toHaveBeenCalled();
  });

  // 【補足】セッションが daemon に存在しない場合、トランスクリプトの状態は 'error' になる。
  it('reports an error transcript state for a missing session', () => {
    harness.connection.missingSession = true;
    mountReact(<Probe />);
    expect(controller!.transcriptState).toBe('error');
  });

  // 【補足】capabilities.features に 'toString' や '__proto__' のような Object.prototype の
  // プロパティ名が来ても、機能フラグの対応表を引くときに誤って真と判定したり例外を投げたりしないこと
  // （プロトタイプ汚染対策）。
  it('skips Object.prototype feature tags without throwing', () => {
    harness.connection.capabilities = { features: ['toString', '__proto__'] };
    mountReact(<Probe />);
    expect(controller!.capabilities.modelSelection).toBe(false);
  });

  it('settles a submitted prompt when its terminal event arrives', async () => {
    mountReact(<Probe />);
    const result = await controller!.submit({ text: 'hi' });
    expect(result.admission).toBe('accepted');
    // Admission is not establishment: the turn runs until its terminal event.
    // 受付（admission）は確立（establishment）ではない: ターンは終了イベントが届くまで実行中のまま。
    // 【補足】daemon から完了イベント（promptSettled）が届いて初めて submit が established になり、
    // phase が idle に戻る。
    expect(controller!.phase).toBe('running');
    expect(
      controller!.operations.find((op) => op.kind === 'submit')?.state,
    ).toBe('running');
    act(() => {
      harness.promptSettledListener!({ promptId: 'p1', outcome: 'completed' });
    });
    expect(
      controller!.operations.find((op) => op.kind === 'submit')?.state,
    ).toBe('established');
    expect(controller!.phase).toBe('idle');
  });

  // 【補足】通信自体が例外になった場合は、daemon に届いたかどうか分からないので rejected ではなく
  // unknown を返す（以下の承認・質問・中断でも同じ方針）。一方、daemon が「適用しなかった」と
  // 明示的に答えた（submitPermission が false）場合は rejected で、操作の記録も残さない。
  it('reports an unknown submit admission when the prompt transport throws', async () => {
    harness.submitPrompt.mockRejectedValue(new Error('network'));
    mountReact(<Probe />);
    const result = await controller!.submit({ text: 'hi' });
    expect(result.admission).toBe('unknown');
  });

  it('reports a rejected approval admission when the vote is not applied', async () => {
    harness.pendingPermissions = [permissionBlock('a1')];
    harness.submitPermission.mockResolvedValue(false);
    mountReact(<Probe />);
    const result = await controller!.respondApproval('a1', 'submit');
    expect(result.admission).toBe('rejected');
    expect(controller!.operations.some((op) => op.kind === 'approval')).toBe(
      false,
    );
  });

  it('reports an unknown approval admission when the vote throws', async () => {
    harness.pendingPermissions = [permissionBlock('a1')];
    harness.submitPermission.mockRejectedValue(new Error('network'));
    mountReact(<Probe />);
    const result = await controller!.respondApproval('a1', 'submit');
    expect(result.admission).toBe('unknown');
  });

  it('establishes an answered approval when its permission leaves the pending set', async () => {
    harness.pendingPermissions = [permissionBlock('a1')];
    mountReact(<Probe />);
    const result = await controller!.respondApproval('a1', 'submit');
    expect(result.admission).toBe('accepted');
    expect(
      controller!.operations.find((op) => op.kind === 'approval')?.state,
    ).toBe('unsettled');
    // The daemon resolved the answered permission: the derived decision
    // settlement must reach the controller and establish the attempt.
    // daemon が回答済みの権限要求を処理した: そこから導かれる「決定済み」の通知がコントローラーに届き、
    // その試行を確立（established）させなければならない。
    // 【補足】承認の確立は「保留中の一覧からその要求が消えたこと」で判定する。
    harness.pendingPermissions = [];
    forceRerender!();
    expect(
      controller!.operations.find((op) => op.kind === 'approval')?.state,
    ).toBe('established');
  });

  // 【補足】プランモード終了の承認だけは、submitPermission ではなく respondToPermission を使い、
  // 現在の実行モード（expectedPlanExecutionMode）を一緒に送る。承認時点でモードが変わっていたら
  // daemon 側で不一致を検出できるようにするため。
  it('votes a plan approval through respondToPermission with the current mode', async () => {
    harness.connection.planExecutionMode = 'default';
    harness.pendingPermissions = [permissionBlock('plan1', { plan: true })];
    mountReact(<Probe />);
    const result = await controller!.respondApproval('plan1', 'submit');
    expect(result.admission).toBe('accepted');
    expect(harness.respondToPermission).toHaveBeenCalledWith('plan1', {
      outcome: { outcome: 'selected', optionId: 'submit' },
      expectedPlanExecutionMode: 'default',
    });
    expect(harness.submitPermission).not.toHaveBeenCalled();
  });

  it('does not establish an approval answered after its request was superseded', async () => {
    harness.pendingPermissions = [permissionBlock('a1')];
    mountReact(<Probe />);
    // a1 leaves the pending set without an answer: superseded, no decision.
    // a1 が回答されないまま保留中の一覧から消えた: 置き換えられた（superseded）のであって、決定ではない。
    // 【補足】その後で回答しても established にはならず unsettled のまま（誤って「承認済み」と表示しない）。
    harness.pendingPermissions = [];
    forceRerender!();
    const result = await controller!.respondApproval('a1', 'submit');
    expect(result.admission).toBe('accepted');
    forceRerender!();
    expect(
      controller!.operations.find((op) => op.kind === 'approval')?.state,
    ).toBe('unsettled');
  });

  it('keeps the approval/question arrays stable when the provider re-selects the same pending content', () => {
    const approval = permissionBlock('a1');
    const question = permissionBlock('q1', { questions: true });
    harness.pendingPermissions = [approval, question];
    mountReact(<Probe />);
    const approvals = controller!.pendingApprovals;
    const questions = controller!.pendingQuestions;
    // The provider's uncached selector hands out a fresh array on every
    // streaming delta even when the pending content is unchanged.
    // プロバイダーのキャッシュしないセレクターは、保留中の内容が変わらなくても、ストリーミングの差分が
    // 来るたびに新しい配列を渡してくる。
    // 【補足】それでもコントローラーは同じ配列参照を返し続けること（無駄な再描画を防ぐ）を確認する。
    harness.pendingPermissions = [approval, question];
    forceRerender!();
    expect(controller!.pendingApprovals).toBe(approvals);
    expect(controller!.pendingQuestions).toBe(questions);
  });

  // 【補足】同じ requestId でも中身が承認から質問に変われば、分類し直すこと。
  it('reclassifies a permission whose payload changes under the same request id', () => {
    harness.pendingPermissions = [permissionBlock('a1')];
    mountReact(<Probe />);
    expect(controller!.pendingApprovals.map((a) => a.id)).toEqual(['a1']);
    expect(controller!.pendingQuestions).toHaveLength(0);
    harness.pendingPermissions = [permissionBlock('a1', { questions: true })];
    forceRerender!();
    expect(controller!.pendingApprovals).toHaveLength(0);
    expect(controller!.pendingQuestions.map((q) => q.id)).toEqual(['a1']);
  });

  // 【補足】接続エラー（例: 別クライアントとの書き込み競合）があってもセッション自体は生きているなら、
  // トランスクリプトは 'ready' のまま読めること。次のテストは読み込み中は 'loading' になること。
  it('keeps the transcript readable under a connection error with a live session', () => {
    harness.connection.error = 'session_writer_conflict';
    mountReact(<Probe />);
    expect(controller!.transcriptState).toBe('ready');
  });

  it('reports loading while the transcript loads', () => {
    harness.connection.loadingTranscript = true;
    mountReact(<Probe />);
    expect(controller!.transcriptState).toBe('loading');
  });

  it('forwards images and files to the submit action', async () => {
    mountReact(<Probe />);
    const images: PromptImage[] = [{ data: 'aW1n', media_type: 'image/png' }];
    const files: PromptFile[] = [{ name: 'a.ts', media_type: 'text/plain' }];
    await controller!.submit({
      text: 'hi',
      images,
      files,
    });
    expect(harness.submitPrompt).toHaveBeenCalledWith(
      'hi',
      expect.objectContaining({ images, files }),
    );
  });

  // 【補足】中断（cancel）の確立条件のテスト群。中断要求が受け付けられると phase は 'cancelling' になり、
  // ターンが 'cancelled' で終われば中断は established。ターンが自然に 'completed' で終わった場合は
  // 中断は failed（送信側は established）。実行中のターンが無いときの中断も failed になる。
  it('establishes a cancel only when the turn ends cancelled', async () => {
    mountReact(<Probe />);
    await controller!.submit({ text: 'hi' });
    const result = await controller!.cancel();
    expect(result.admission).toBe('accepted');
    expect(controller!.phase).toBe('cancelling');
    act(() => {
      harness.promptSettledListener!({ promptId: 'p1', outcome: 'cancelled' });
    });
    expect(
      controller!.operations.find((op) => op.kind === 'cancel')?.state,
    ).toBe('established');
    expect(controller!.phase).toBe('idle');
  });

  it('fails a cancel when the turn completes on its own', async () => {
    mountReact(<Probe />);
    await controller!.submit({ text: 'hi' });
    await controller!.cancel();
    act(() => {
      harness.promptSettledListener!({ promptId: 'p1', outcome: 'completed' });
    });
    expect(
      controller!.operations.find((op) => op.kind === 'cancel')?.state,
    ).toBe('failed');
    expect(
      controller!.operations.find((op) => op.kind === 'submit')?.state,
    ).toBe('established');
  });

  it('settles a cancel with no live turn as failed', async () => {
    mountReact(<Probe />);
    const result = await controller!.cancel();
    expect(result.admission).toBe('accepted');
    expect(
      controller!.operations.find((op) => op.kind === 'cancel')?.state,
    ).toBe('failed');
    expect(controller!.phase).toBe('idle');
  });

  it('reports an unknown cancel admission when the cancel transport throws', async () => {
    harness.cancel.mockRejectedValue(new Error('network'));
    mountReact(<Probe />);
    const result = await controller!.cancel();
    expect(result.admission).toBe('unknown');
  });

  // 【補足】質問の回答も承認と同様、保留中の一覧から消えた時点で established になる。
  // 続く 2 テストは、適用されなかった場合の rejected と、通信例外の unknown を確認する。
  it('establishes an answered question when its permission leaves the pending set', async () => {
    harness.pendingPermissions = [permissionBlock('q1', { questions: true })];
    mountReact(<Probe />);
    const result = await controller!.respondQuestion('q1', [
      { questionId: '0', value: 'Alice' },
    ]);
    expect(result.admission).toBe('accepted');
    expect(
      controller!.operations.find((op) => op.kind === 'question')?.state,
    ).toBe('unsettled');
    harness.pendingPermissions = [];
    forceRerender!();
    expect(
      controller!.operations.find((op) => op.kind === 'question')?.state,
    ).toBe('established');
  });

  it('reports a rejected question admission when the vote is not applied', async () => {
    harness.pendingPermissions = [permissionBlock('q1', { questions: true })];
    harness.submitPermission.mockResolvedValue(false);
    mountReact(<Probe />);
    const result = await controller!.respondQuestion('q1', [
      { questionId: '0', value: 'Alice' },
    ]);
    expect(result.admission).toBe('rejected');
  });

  it('reports an unknown question admission when the vote throws', async () => {
    harness.pendingPermissions = [permissionBlock('q1', { questions: true })];
    harness.submitPermission.mockRejectedValue(new Error('network'));
    mountReact(<Probe />);
    const result = await controller!.respondQuestion('q1', [
      { questionId: '0', value: 'Alice' },
    ]);
    expect(result.admission).toBe('unknown');
  });

  it('establishes an approval applied while its vote is still in flight', async () => {
    harness.pendingPermissions = [permissionBlock('a1')];
    let resolveVote: ((applied: boolean) => void) | undefined;
    harness.submitPermission.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveVote = resolve;
        }),
    );
    mountReact(<Probe />);
    let result:
      | ReturnType<SessionChatController['respondApproval']>
      | undefined;
    await act(async () => {
      result = controller!.respondApproval('a1', 'submit');
      await Promise.resolve();
    });
    // The daemon applies the permission and drops it before the POST resolves;
    // the answer must already be tracked so this reads as a decision, not a
    // supersession.
    // daemon は POST の応答より先に権限を適用して一覧から消すことがある。回答はその時点で既に
    // 追跡されていなければならず、そうすればこれは「置き換え」ではなく「決定」として扱われる。
    // 【補足】回答の送信開始時点で記録しておかないと、応答待ちの間に消えた要求を誤って superseded と判定してしまう。
    harness.pendingPermissions = [];
    forceRerender!();
    await act(async () => {
      resolveVote!(true);
      await result;
    });
    expect((await result)!.admission).toBe('accepted');
    expect(
      controller!.operations.find((op) => op.kind === 'approval')?.state,
    ).toBe('established');
  });

  // 【補足】上の承認と同じ「応答待ちの間に適用・消滅した」ケースを、質問の回答で確認する。
  it('establishes a question applied while its vote is still in flight', async () => {
    harness.pendingPermissions = [permissionBlock('q1', { questions: true })];
    let resolveVote: ((applied: boolean) => void) | undefined;
    harness.submitPermission.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveVote = resolve;
        }),
    );
    mountReact(<Probe />);
    let result:
      | ReturnType<SessionChatController['respondQuestion']>
      | undefined;
    await act(async () => {
      result = controller!.respondQuestion('q1', [
        { questionId: '0', value: 'Alice' },
      ]);
      await Promise.resolve();
    });
    harness.pendingPermissions = [];
    forceRerender!();
    await act(async () => {
      resolveVote!(true);
      await result;
    });
    expect((await result)!.admission).toBe('accepted');
    expect(
      controller!.operations.find((op) => op.kind === 'question')?.state,
    ).toBe('established');
  });

  // 【補足】activeTurnId（現在実行中のターン＝プロンプト ID）の追跡。ターンが実行中に次の送信をすると
  // 待ち行列に入り、activeTurnId は先頭（p1）のまま。中断の対象も p1 になる。p1 が完了すると p2 に、
  // p2 も完了すると undefined に変わることを確認する。
  it('tracks activeTurnId across admitted prompts and prompt settlements', async () => {
    mountReact(<Probe />);
    expect(controller!.activeTurnId).toBeUndefined();
    harness.submitPrompt.mockResolvedValueOnce({ promptId: 'p1' });
    await controller!.submit({ text: 'turn 1' });
    expect(controller!.activeTurnId).toBe('p1');
    harness.submitPrompt.mockResolvedValueOnce({ promptId: 'p2' });
    await controller!.submit({ text: 'turn 2' });
    expect(controller!.activeTurnId).toBe('p1');
    harness.cancel.mockRejectedValueOnce(new Error('cancel timeout'));
    const cancelRes = await controller!.cancel();
    expect(cancelRes.admission).toBe('unknown');
    expect(cancelRes.target.turnId).toBe('p1');
    harness.promptSettledListener?.({ promptId: 'p1', outcome: 'completed' });
    expect(controller!.activeTurnId).toBe('p2');
    harness.promptSettledListener?.({ promptId: 'p2', outcome: 'completed' });
    expect(controller!.activeTurnId).toBeUndefined();
  });

  it('preserves activeTurnId across a session switch round-trip and clears it when settled away (R2-1)', async () => {
    mountReact(<Probe />);
    const first = controller!;
    harness.submitPrompt.mockResolvedValueOnce({ promptId: 'p1' });
    await first.submit({ text: 'turn 1' });
    expect(first.activeTurnId).toBe('p1');
    // Switch s1 -> s2 -> s1: each switch rebuilds the controller, yet the
    // returned s1 controller must still report p1 as its active turn.
    // s1 → s2 → s1 と切り替える: 切替のたびにコントローラーは作り直されるが、戻ってきた s1 の
    // コントローラーは引き続き p1 を実行中のターンとして報告しなければならない。
    harness.connection.sessionId = 's2';
    forceRerender!();
    const second = controller!;
    expect(second).not.toBe(first);
    expect(second.activeTurnId).toBeUndefined();
    harness.connection.sessionId = 's1';
    forceRerender!();
    const third = controller!;
    expect(third).not.toBe(first);
    expect(third.activeTurnId).toBe('p1');
    // If p1 settles while viewing s2, returning to s1 must report undefined.
    // s2 を表示している間に p1 が完了したなら、s1 に戻ったときは undefined を報告しなければならない。
    harness.connection.sessionId = 's2';
    forceRerender!();
    harness.promptSettledListener?.({
      sessionId: 's1',
      promptId: 'p1',
      outcome: 'completed',
    });
    harness.connection.sessionId = 's1';
    forceRerender!();
    expect(controller!.activeTurnId).toBeUndefined();
  });

  // 【補足】実際の ChatSurface を組み合わせた結合寄りのテスト。手順:
  // 1. エディターの onSubmit で送信し（p1 が実行中）、onCancel で中断を要求する（応答は保留）
  // 2. 中断の応答待ちの間に s1 → s2 → s1 と切り替え、コントローラーを作り直させる
  // 3. 遅れて中断の通信が失敗する
  // 4. 作り直し後でも、その失敗が onError（'chat.stopNotConfirmed'＝停止を確認できなかった）として
  //    1 回だけ通知されること（停止したと誤解させないため）
  it('reports a delayed stop failure after a real s1 -> s2 -> s1 controller rebuild round-trip (R2-1 / F1)', async () => {
    const onError = vi.fn();
    let rerenderSurface: (() => void) | undefined;
    function ComposedSurface() {
      const [, bump] = useReducer((x: number) => x + 1, 0);
      rerenderSurface = () => act(() => bump());
      const bound = useDaemonChatController();
      return <ChatSurface controller={bound} onError={onError} />;
    }
    harness.surfaceEditor = null;
    mountReact(<ComposedSurface />);
    harness.submitPrompt.mockResolvedValueOnce({ promptId: 'p1' });
    await act(async () => {
      (
        harness.surfaceEditor?.onSubmit as (
          text: string,
          images?: unknown,
          files?: unknown,
          commitAccepted?: () => void,
        ) => unknown
      )('turn 1', undefined, undefined, vi.fn());
    });
    let rejectCancel!: (err: unknown) => void;
    harness.cancel.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCancel = reject;
        }),
    );
    await act(async () => {
      (harness.surfaceEditor?.onCancel as () => void)();
    });
    // Switch s1 -> s2 -> s1 while p1 is still running on the daemon:
    // useDaemonChatController builds a brand-new controller for s1 on return.
    // p1 が daemon 上でまだ実行中の間に s1 → s2 → s1 と切り替える:
    // useDaemonChatController は、戻ったときに s1 用のまったく新しいコントローラーを作る。
    harness.connection.sessionId = 's2';
    rerenderSurface!();
    harness.connection.sessionId = 's1';
    rerenderSurface!();
    await act(async () => {
      rejectCancel(new Error('stop transport timeout'));
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('chat.stopNotConfirmed');
  });

  it('does not seed a prompt that already settled before submitPrompt resolved', async () => {
    mountReact(<Probe />);
    let resolveSubmit!: (value: { promptId: string }) => void;
    harness.submitPrompt.mockImplementationOnce(
      () =>
        new Promise<{ promptId: string }>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const pending = controller!.submit({ text: 'fast turn' });
    // Terminal settlement arrives while the submit POST is still in flight.
    // 送信の POST がまだ応答待ちの間に、終了の通知が届く。
    harness.promptSettledListener?.({
      sessionId: 's1',
      promptId: 'p-fast',
      outcome: 'completed',
    });
    resolveSubmit({ promptId: 'p-fast' });
    await pending;
    // Round-trip s1 -> s2 -> s1: p-fast must NOT be seeded into the rebuilt
    // controller (dropping !settledDuringSubmit.has(accepted.promptId) latches
    // p-fast permanently as activeTurnId).
    // s1 → s2 → s1 と往復する: p-fast を作り直したコントローラーに初期値として渡してはならない
    // （!settledDuringSubmit.has(accepted.promptId) の条件を外すと、p-fast が activeTurnId として
    // 永久に残ってしまう）。
    harness.connection.sessionId = 's2';
    forceRerender!();
    harness.connection.sessionId = 's1';
    forceRerender!();
    expect(controller!.activeTurnId).toBeUndefined();
  });
});

// 【補足】ここから下は useDaemonChatControllerFromState のテスト群。こちらは呼び出し側（App.tsx /
// components/ChatPane.tsx）がすでに読み出した状態（接続・保留中の承認/質問・その署名 pendingSignature・
// トランスクリプト状態など）を引数で受け取る版で、コンテキストを二重に購読しないために使われる。
// 引数で渡した上書き（submitPermission / cancelPrompt / transcriptState / responding）が
// 既定の振る舞いより優先されることを主に確認する。
describe('useDaemonChatControllerFromState', () => {
  beforeEach(() => {
    harness.connection = {
      sessionId: 's-shared',
      workspaceCwd: '/w',
      loadingTranscript: false,
      missingSession: false,
      error: undefined,
      capabilities: { features: [] },
    };
    harness.submitPrompt.mockReset();
    harness.cancel.mockReset().mockResolvedValue(undefined);
    harness.submitPermission.mockReset().mockResolvedValue(true);
    harness.respondToPermission.mockReset().mockResolvedValue(true);
    harness.history.loadMore.mockReset().mockResolvedValue(undefined);
    harness.promptSettledListener = undefined;
  });

  afterEach(() => {
    cleanupReact();
  });

  // 【補足】複数の観点をまとめて確認する長いテスト。順に:
  // 1. transcriptState の上書きが、接続状態からの導出より常に優先されること
  // 2. actions に submitPrompt が無ければ、submit() は安全側に倒して rejected を返すこと（fail-closed）
  // 3. 独自の submitPermission が rejected を返したら回答済みの記録を消し、再試行で accepted →
  //    要求が一覧から消えたら established になること
  // 4. 質問の回答で番号の範囲外（'9'）は rejected、正しい番号なら allow_once 選択肢で送信されること
  // 5. cancel と loadOlder が、呼び出し側から渡された actions / 履歴に委譲されること
  it('binds caller-owned state, routes custom submitPermission + questions + cancel + loadOlder, derives permission settlement, and rejects submit when submitPrompt is omitted', async () => {
    let controller: SessionChatController | undefined;
    let rerender!: () => void;
    let pendingApprovals: DaemonChatControllerFromStateOptions['pendingApprovals'] =
      [
        {
          id: 'perm-1',
          status: 'pending',
          request: {
            id: 'perm-1',
            toolName: 'write_file',
            content: [],
            options: [{ id: 'allow-1', label: 'Allow', kind: 'allow_once' }],
            rawInput: {},
          },
        },
      ];
    let pendingQuestions: DaemonChatControllerFromStateOptions['pendingQuestions'] =
      [];
    let pendingSignature = 'a:perm-1';
    const customSubmitPermission = vi
      .fn<
        NonNullable<DaemonChatControllerFromStateOptions['submitPermission']>
      >()
      .mockResolvedValueOnce('rejected')
      .mockResolvedValueOnce('accepted');

    let transcriptStateOverride: SessionChatController['transcriptState'] =
      'loading';
    function SharedProbe() {
      const [, bump] = useReducer((n: number) => n + 1, 0);
      rerender = () => act(() => bump());
      controller = useDaemonChatControllerFromState({
        connection:
          harness.connection as unknown as DaemonChatControllerFromStateOptions['connection'],
        actions: {
          cancel: harness.cancel,
          submitPermission: harness.submitPermission,
          respondToPermission: harness.respondToPermission,
        },
        transcriptHistory: harness.history,
        messages: [],
        pendingApprovals,
        pendingQuestions,
        pendingSignature,
        transcriptState: transcriptStateOverride,
        submitPermission: customSubmitPermission,
      });
      return null;
    }

    mountReact(<SharedProbe />);
    expect(controller!.sessionId).toBe('s-shared');
    // Connection has loadingTranscript=false / missingSession=false (would
    // derive 'ready'); explicit override must win in both directions.
    // 接続状態は loadingTranscript=false / missingSession=false（そのままなら 'ready' と導出される）。
    // 明示的な上書きは、どちらの方向でも優先されなければならない。
    expect(controller!.transcriptState).toBe('loading');
    harness.connection = { ...harness.connection, missingSession: true };
    transcriptStateOverride = 'ready';
    rerender();
    expect(controller!.transcriptState).toBe('ready');
    harness.connection = { ...harness.connection, missingSession: false };
    rerender();

    // Omitting actions.submitPrompt rejects submit() fail-closed.
    // actions.submitPrompt を省略すると、submit() は安全側に倒して（fail-closed）拒否される。
    const submitRes = await controller!.submit({ text: 'hi' });
    expect(submitRes.admission).toBe('rejected');

    // First custom submitPermission rejects -> clears answered tracking so a
    // retry succeeds and settles as established once perm-1 leaves pending.
    // 最初の独自 submitPermission は拒否する → 回答済みの追跡を消すので、再試行は成功し、perm-1 が
    // 保留中の一覧から消えた時点で established として確定する。
    const rejected = await controller!.respondApproval('perm-1', 'allow-1');
    expect(rejected.admission).toBe('rejected');
    expect(customSubmitPermission).toHaveBeenCalledTimes(1);

    const accepted = await controller!.respondApproval('perm-1', 'allow-1');
    expect(accepted.admission).toBe('accepted');
    expect(accepted.outcome).toBe('unsettled');

    pendingApprovals = [];
    pendingSignature = '';
    rerender();
    expect(
      controller!.operations.find((op) => op.kind === 'approval')?.state,
    ).toBe('established');

    // Question answers validate decimal indices and forward submitPermission.
    // 質問の回答は 10 進の番号として検証され、submitPermission に転送される。
    pendingQuestions = [
      {
        id: 'q-1',
        request: {
          id: 'q-1',
          content: [],
          options: [
            { id: 'submit-opt', label: 'Submit', kind: 'allow_once' },
            { id: 'ignore-opt', label: 'Ignore', kind: 'reject_once' },
          ],
          rawInput: {
            questions: [{ question: 'Choose', options: [{ label: 'One' }] }],
          },
        },
      },
    ];
    pendingSignature = 'q:q-1';
    rerender();

    const invalidQ = await controller!.respondQuestion('q-1', [
      { questionId: '9', value: 'One' },
    ]);
    expect(invalidQ.admission).toBe('rejected');
    expect(harness.submitPermission).not.toHaveBeenCalled();

    const validQ = await controller!.respondQuestion('q-1', [
      { questionId: '0', value: 'One' },
    ]);
    expect(validQ.admission).toBe('accepted');
    expect(harness.submitPermission).toHaveBeenCalledWith('q-1', 'submit-opt', {
      '0': 'One',
    });

    // Cancel and loadOlder delegate cleanly to caller-owned actions/history.
    // cancel と loadOlder は、呼び出し側が所有する actions / 履歴にそのまま委譲される。
    await controller!.cancel();
    expect(harness.cancel).toHaveBeenCalledTimes(1);
    await controller!.loadOlder?.({ force: true });
    expect(harness.history.loadMore).toHaveBeenCalledWith({ force: true });
  });

  // 【補足】submitPermission の上書きが無い場合、プランモード終了の承認（toolName が exit_plan_mode）は
  // 引数の pendingApprovals から判定され、現在の実行モード付きで respondToPermission に送られること。
  it('routes ExitPlanMode approval through respondToPermission using pendingApprovals when submitPermission override is omitted', async () => {
    harness.connection.planExecutionMode = 'auto-edit';
    let controller: SessionChatController | undefined;
    const planApprovals: DaemonChatControllerFromStateOptions['pendingApprovals'] =
      [
        {
          id: 'plan-shared',
          status: 'pending',
          request: {
            id: 'plan-shared',
            toolName: 'exit_plan_mode',
            toolKind: 'switch_mode',
            content: [],
            options: [
              { id: 'approve-plan', label: 'Approve', kind: 'allow_once' },
            ],
            rawInput: {},
          },
        },
      ];
    function DefaultPlanProbe() {
      controller = useDaemonChatControllerFromState({
        connection:
          harness.connection as unknown as DaemonChatControllerFromStateOptions['connection'],
        actions: {
          cancel: harness.cancel,
          submitPermission: harness.submitPermission,
          respondToPermission: harness.respondToPermission,
        },
        transcriptHistory: harness.history,
        messages: [],
        pendingApprovals: planApprovals,
        pendingQuestions: [],
        pendingSignature: 'a:plan-shared',
      });
      return null;
    }

    mountReact(<DefaultPlanProbe />);
    const res = await controller!.respondApproval(
      'plan-shared',
      'approve-plan',
    );
    expect(res.admission).toBe('accepted');
    expect(harness.respondToPermission).toHaveBeenCalledWith('plan-shared', {
      outcome: { outcome: 'selected', optionId: 'approve-plan' },
      expectedPlanExecutionMode: 'auto-edit',
    });
    expect(harness.submitPermission).not.toHaveBeenCalled();
  });

  // 【補足】prevPendingRef は「前回描画時の保留中権限」で、今回との差分から「要求が消えた＝決定/置き換え」を
  // 導出するのに使う。セッションを切り替えたとき、pendingSignature（保留中一覧の要約文字列）が
  // たまたま同じでも、この基準を新しいセッション用に作り直すこと。作り直さないと、切替後の回答が
  // 消えたときに正しく established にならない。
  it('re-seeds prevPendingRef across a session switch even when both sessions share the same pendingSignature', async () => {
    let controller: SessionChatController | undefined;
    let rerender!: () => void;
    let pendingApprovals: DaemonChatControllerFromStateOptions['pendingApprovals'] =
      [
        {
          id: 'shared-perm',
          status: 'pending',
          request: {
            id: 'shared-perm',
            toolName: 'write_file',
            content: [],
            options: [{ id: 'allow-1', label: 'Allow', kind: 'allow_once' }],
            rawInput: {},
          },
        },
      ];
    let pendingSignature = 'a:shared-perm';

    function SwitchProbe() {
      const [, bump] = useReducer((n: number) => n + 1, 0);
      rerender = () => act(() => bump());
      controller = useDaemonChatControllerFromState({
        connection:
          harness.connection as unknown as DaemonChatControllerFromStateOptions['connection'],
        actions: {
          cancel: harness.cancel,
          submitPermission: harness.submitPermission,
          respondToPermission: harness.respondToPermission,
        },
        transcriptHistory: harness.history,
        messages: [],
        pendingApprovals,
        pendingQuestions: [],
        pendingSignature,
      });
      return null;
    }

    mountReact(<SwitchProbe />);
    // Switch from s-shared -> s-other while pendingSignature stays 'a:shared-perm'.
    // pendingSignature を 'a:shared-perm' のまま、s-shared から s-other に切り替える。
    harness.connection = { ...harness.connection, sessionId: 's-other' };
    rerender();

    const accepted = await controller!.respondApproval(
      'shared-perm',
      'allow-1',
    );
    expect(accepted.admission).toBe('accepted');

    pendingApprovals = [];
    pendingSignature = '';
    rerender();
    expect(
      controller!.operations.find((op) => op.kind === 'approval')?.state,
    ).toBe('established');
  });

  // 【補足】独自 submitPermission の結果が unknown（届いたか不明）だった場合、回答済みの記録を消すこと。
  // その後で要求が一覧から消えても「適用された決定（decisions）」ではなく「もう最新ではない
  // （currency が false）」とだけ通知される。届いたか分からない回答を「承認された」と表示しないため。
  // vi.spyOn で permission-signals.ts の derivePermissionSignals() の戻り値を直接検証している。
  it('clears answered tracking after an unknown custom submitPermission so supersession emits currency false instead of applied decision', async () => {
    let controller: SessionChatController | undefined;
    let rerender!: () => void;
    let pendingApprovals: DaemonChatControllerFromStateOptions['pendingApprovals'] =
      [
        {
          id: 'perm-unk',
          status: 'pending',
          request: {
            id: 'perm-unk',
            toolName: 'write_file',
            content: [],
            options: [{ id: 'allow-1', label: 'Allow', kind: 'allow_once' }],
            rawInput: {},
          },
        },
      ];
    let pendingSignature = 'a:perm-unk';
    const customSubmitPermission = vi.fn(async () => 'unknown' as const);
    const deriveSpy = vi.spyOn(permissionSignals, 'derivePermissionSignals');

    function UnknownProbe() {
      const [, bump] = useReducer((n: number) => n + 1, 0);
      rerender = () => act(() => bump());
      controller = useDaemonChatControllerFromState({
        connection:
          harness.connection as unknown as DaemonChatControllerFromStateOptions['connection'],
        actions: {
          cancel: harness.cancel,
          submitPermission: harness.submitPermission,
          respondToPermission: harness.respondToPermission,
        },
        transcriptHistory: harness.history,
        messages: [],
        pendingApprovals,
        pendingQuestions: [],
        pendingSignature,
        submitPermission: customSubmitPermission,
      });
      return null;
    }

    try {
      mountReact(<UnknownProbe />);
      const outcome = await controller!.respondApproval('perm-unk', 'allow-1');
      expect(outcome.admission).toBe('unknown');

      deriveSpy.mockClear();
      pendingApprovals = [];
      pendingSignature = '';
      rerender();
      expect(deriveSpy).toHaveBeenCalledTimes(1);
      expect(deriveSpy.mock.results[0]?.value).toEqual({
        currency: [['perm-unk', false]],
        decisions: [],
        answered: new Set(),
      });
    } finally {
      deriveSpy.mockRestore();
    }
  });

  // 【補足】質問に allow_once 選択肢が無い場合と、存在しない要求 ID の場合は、送信せず rejected を返すこと。
  it('rejects respondQuestion when no allow_once option exists or request id is unknown', async () => {
    let controller: SessionChatController | undefined;
    const rejectOnlyQuestions: DaemonChatControllerFromStateOptions['pendingQuestions'] =
      [
        {
          id: 'q-no-allow',
          request: {
            id: 'q-no-allow',
            content: [],
            options: [
              { id: 'reject-opt', label: 'Cancel', kind: 'reject_once' },
            ],
            rawInput: {
              questions: [{ question: 'Choose', options: [{ label: 'A' }] }],
            },
          },
        },
      ];

    function QuestionGuardProbe() {
      controller = useDaemonChatControllerFromState({
        connection:
          harness.connection as unknown as DaemonChatControllerFromStateOptions['connection'],
        actions: {
          cancel: harness.cancel,
          submitPermission: harness.submitPermission,
          respondToPermission: harness.respondToPermission,
        },
        transcriptHistory: harness.history,
        messages: [],
        pendingApprovals: [],
        pendingQuestions: rejectOnlyQuestions,
        pendingSignature: 'q:q-no-allow',
      });
      return null;
    }

    mountReact(<QuestionGuardProbe />);
    const noAllowRes = await controller!.respondQuestion('q-no-allow', [
      { questionId: '0', value: 'A' },
    ]);
    expect(noAllowRes.admission).toBe('rejected');

    const unknownRes = await controller!.respondQuestion('q-missing', [
      { questionId: '0', value: 'A' },
    ]);
    expect(unknownRes.admission).toBe('rejected');
    expect(harness.submitPermission).not.toHaveBeenCalled();
  });

  // 【補足】この版では、プロンプト完了イベントを useOptionalDaemonPromptSettled（プロバイダーが無くても
  // 使える任意版のフック）経由で受け取る。完了イベントで activeTurnId が消え、submit が established に
  // なることを確認する。
  it('delivers prompt settlements through useOptionalDaemonPromptSettled in useDaemonChatControllerFromState', async () => {
    harness.submitPrompt.mockResolvedValueOnce({ promptId: 'p-shared-1' });
    let controller: SessionChatController | undefined;

    function PromptSettledProbe() {
      controller = useDaemonChatControllerFromState({
        connection:
          harness.connection as unknown as DaemonChatControllerFromStateOptions['connection'],
        actions: {
          submitPrompt: harness.submitPrompt,
          cancel: harness.cancel,
          submitPermission: harness.submitPermission,
          respondToPermission: harness.respondToPermission,
        },
        transcriptHistory: harness.history,
        messages: [],
        pendingApprovals: [],
        pendingQuestions: [],
        pendingSignature: '',
      });
      return null;
    }

    mountReact(<PromptSettledProbe />);
    const submitted = await controller!.submit({ text: 'hi shared' });
    expect(submitted.admission).toBe('accepted');
    expect(controller!.activeTurnId).toBe('p-shared-1');
    expect(
      controller!.operations.find((op) => op.kind === 'submit')?.state,
    ).toBe('running');

    act(() => {
      harness.promptSettledListener?.({
        sessionId: 's-shared',
        promptId: 'p-shared-1',
        outcome: 'completed',
      });
    });
    expect(controller!.activeTurnId).toBeUndefined();
    expect(
      controller!.operations.find((op) => op.kind === 'submit')?.state,
    ).toBe('established');
  });

  // 【補足】呼び出し側が渡す responding（応答生成中か）が phase（'running' / 'idle'）に反映されること、
  // 中断は独自の cancelPrompt に委譲され、既定の actions.cancel は呼ばれないことを確認する。
  it('reflects caller responding state in controller.phase and delegates cancelPrompt override', async () => {
    let controller: SessionChatController | undefined;
    let rerender!: () => void;
    let responding = true;
    const cancelPrompt = vi.fn(async () => 'unknown' as const);

    function RespondingProbe() {
      const [, bump] = useReducer((n: number) => n + 1, 0);
      rerender = () => act(() => bump());
      controller = useDaemonChatControllerFromState({
        connection:
          harness.connection as unknown as DaemonChatControllerFromStateOptions['connection'],
        actions: {
          cancel: harness.cancel,
          submitPermission: harness.submitPermission,
          respondToPermission: harness.respondToPermission,
        },
        transcriptHistory: harness.history,
        messages: [],
        pendingApprovals: [],
        pendingQuestions: [],
        pendingSignature: '',
        responding,
        cancelPrompt,
      });
      return null;
    }

    mountReact(<RespondingProbe />);
    expect(controller!.phase).toBe('running');

    const result = await controller!.cancel();
    expect(cancelPrompt).toHaveBeenCalledTimes(1);
    expect(harness.cancel).not.toHaveBeenCalled();
    expect(result.admission).toBe('unknown');

    responding = false;
    rerender();
    expect(controller!.phase).toBe('idle');
  });
});
