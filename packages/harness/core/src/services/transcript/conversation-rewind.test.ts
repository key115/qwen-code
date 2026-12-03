/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createToolResultMessage,
  createUserMessage,
} from '../../protocol/transcript/conversions.js';
import { buildSlashCommandMetadata } from '../../constants/xmlTags.js';
import type {
  Message,
  SystemMessage,
  UserMessage,
} from '../../protocol/transcript/message.js';
import type { TranscriptMessage } from '../../protocol/transcript/entry.js';
import {
  ConversationRewindError,
  executeConversationRewind,
  getRewindCandidates,
  planHistoricalConversationRewind,
  planConversationRewind,
  type ConversationRewindAdapter,
  type ConversationRewindState,
} from './conversation-rewind.js';

// 【補足】このファイルの役割: conversation-rewind.ts（会話の巻き戻し＝Rewind 機能）の単体テスト。
// Rewind は「過去のユーザー入力の 1 つを選び、その入力より前の状態まで会話を戻し、その入力を入力欄に再セット（prefill）する」機能。
// packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts や
// packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts から executeConversationRewind が呼ばれる。
// テスト対象:
//   - getRewindCandidates: 巻き戻し先として選べる「人間の入力」だけを抽出する
//   - planConversationRewind / planHistoricalConversationRewind: 何を残し何を消すかの計画を立てる（純粋関数）
//   - executeConversationRewind: 計画を「ファイルへの永続化 → 実行時状態への反映」の順で実行し、失敗時は補償（元に戻す）する
// ファイル I/O や UI 状態は adapter / writer のモック（vi.fn）で置き換え、呼び出し順と引数だけを検証する。
//
// 【補足】ユーザーメッセージを作るヘルパー。options で humanInput や isMeta などのフラグを上書きできる（Partial<T> は全プロパティを任意にした型）。
function user(
  uuid: string,
  content: string,
  options: Partial<UserMessage> = {},
): UserMessage {
  return {
    ...createUserMessage(content, { uuid }),
    ...options,
  };
}

// 【補足】最小構成のアシスタント（LLM 応答）メッセージを作るヘルパー。本文は uuid と同じテキスト。
function assistant(uuid: string): Message {
  return {
    type: 'assistant',
    uuid,
    timestamp: '2026-08-04T00:00:01.000Z',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: `provider-${uuid}`,

      model: 'test-model',
      stop_reason: 'end_turn',

      content: [{ type: 'text', text: uuid }],
    },
  };
}

// 【補足】メッセージに transcript ファイル上の付帯情報（parentUuid など）を付けた TranscriptMessage を作る。
// logicalParentUuid は compact（会話圧縮）境界で物理的な親を null にした際に「論理的な直前のメッセージ」を指すためのもの。
function transcript(
  message: Message,
  parentUuid: string | null,
  logicalParentUuid?: string,
): TranscriptMessage {
  return {
    ...message,
    parentUuid,
    ...(logicalParentUuid ? { logicalParentUuid } : {}),
    isSidechain: false,
    cwd: '/workspace',
    sessionId: 'session-1',
    userType: 'external',
    version: '1.0.0',
  } as TranscriptMessage;
}

// 【補足】ConversationRewindState（巻き戻し対象となる実行時状態）を作る。leafUuid は現在の会話の末端、
// guardRevision は状態が変わるたびに増えるリビジョン番号で、処理中に状態が変わっていないかの検出に使う。
function state(
  messages: readonly Message[],
  overrides: Partial<ConversationRewindState> = {},
): ConversationRewindState {
  return {
    sessionId: 'session-1',
    messages,
    leafUuid: messages.at(-1)?.uuid ?? null,
    guardRevision: 1,
    ...overrides,
  };
}

// 【補足】ConversationRewindAdapter のモックを作る。readState は呼ばれるたびに states を順番に返し
// （最後の要素以降は最後の要素を返し続ける）、途中で状態が変わるシナリオを再現できる。
// assertReady/commit/restore は何もしない vi.fn で、呼ばれたかどうかを検証に使う。
function adapterFor(
  states: readonly ConversationRewindState[],
  overrides: Partial<ConversationRewindAdapter> = {},
): ConversationRewindAdapter {
  let index = 0;
  return {
    readState: vi.fn(() => states[Math.min(index++, states.length - 1)]),
    assertReady: vi.fn(),
    commit: vi.fn(),
    restore: vi.fn(),
    ...overrides,
  };
}

// 【補足】外から resolve/reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// 非同期処理を任意のタイミングで止めて、途中の状態を検証するために使う。
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('getRewindCandidates', () => {
  // 【補足】humanInput（ユーザーが実際に打ち込んだ原文のスナップショット）がある場合:
  //   - displayText（一覧表示用）は空白・改行を 1 つのスペースに畳んだもの
  //   - prefillText（入力欄に戻す文字列）は原文そのまま（空白や改行を保持）
  //   - inputMode は通常入力なら 'prompt'、シェル（! コマンド）なら 'bash'
  // スラッシュコマンドも展開後のプロンプトではなく、打ち込んだ '/skill ...' を返すことを確認する。
  it('uses exact snapshots for normal, slash and shell human inputs', () => {
    const normal = user('normal', 'normalized', {
      humanInput: { text: 'line 1\n  line 2', mode: 'prompt' },
    });
    const slash = user('slash', 'expanded model prompt', {
      humanInput: {
        text: '/skill   keep\nspacing',
        mode: 'prompt',
      },
    });
    const shell = user('shell', '<bash-input>npm test</bash-input>', {
      isMeta: true,
      humanInput: { text: 'npm   test', mode: 'bash' },
    });

    expect(getRewindCandidates([normal, slash, shell])).toEqual([
      expect.objectContaining({
        message: normal,
        displayText: 'line 1 line 2',
        prefillText: 'line 1\n  line 2',
        inputMode: 'prompt',
      }),
      expect.objectContaining({
        message: slash,
        displayText: '/skill keep spacing',
        prefillText: '/skill   keep\nspacing',
        inputMode: 'prompt',
      }),
      expect.objectContaining({
        message: shell,
        displayText: 'npm test',
        prefillText: 'npm   test',
        inputMode: 'bash',
      }),
    ]);
  });

  // 【補足】humanInput が無い古い形式のメッセージでも候補にできること。bash 入力は <bash-input> タグの中身を取り出し、
  // 存在しない入力構文（'!' 接頭辞など）を勝手に付け足さないことを確認する。
  it('supports legacy human and bash messages without inventing input syntax', () => {
    const legacy = user('legacy', 'legacy\n  prompt');
    const legacyBash = user(
      'legacy-bash',
      '<bash-input>echo  two</bash-input>',
      { isMeta: true },
    );

    expect(getRewindCandidates([legacy, legacyBash])).toEqual([
      expect.objectContaining({
        message: legacy,
        displayText: 'legacy prompt',
        prefillText: 'legacy\n  prompt',
        inputMode: 'prompt',
      }),
      expect.objectContaining({
        message: legacyBash,
        displayText: 'echo two',
        prefillText: 'echo  two',
        inputMode: 'bash',
      }),
    ]);
  });

  // 【補足】ツール結果、タスク通知、ブリッジ経由、compact の要約、サブエージェント／エージェントのメッセージ、
  // メタ情報、内部用スラッシュコマンド、画像だけの入力、未実行のキュー済みコマンドなど、
  // 「人間が直接打ち込んだテキスト入力」ではないものは巻き戻し候補から除外されることを確認する。
  it('excludes internal, non-human and content-free records', () => {
    const toolResult = createToolResultMessage(
      [
        {
          type: 'tool_result',
          tool_use_id: 'tool-1',
          content: 'done',
          is_error: false,
        },
      ],
      'assistant-1',
    );
    const textualToolResult = user('textual-tool-result', 'tool output');
    textualToolResult.toolUseResult = { result: 'done' };
    const pureImage = createUserMessage([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'aW1n' },
      },
    ]);
    const internalSlashCommand = user(
      'internal-slash-command',
      buildSlashCommandMetadata('rewind'),
    );
    const excluded: Message[] = [
      toolResult,
      textualToolResult,
      user('task', 'task', { origin: { kind: 'task-notification' } }),
      user('bridge', 'bridge', { origin: { kind: 'bridge' } }),
      user('compact', 'summary', { isCompactSummary: true }),
      user('transcript-only', 'hidden', {
        isVisibleInTranscriptOnly: true,
      }),
      user('sub-agent', 'delegated', { parent_tool_use_id: 'tool-1' }),
      user('agent', 'agent', { agentId: 'agent-1' }),
      user('meta', 'internal', { isMeta: true }),
      internalSlashCommand,
      pureImage,
      {
        type: 'attachment',
        uuid: 'queued',
        timestamp: '2026-08-04T00:00:00.000Z',
        attachment: { type: 'queued_command', prompt: 'not executed' },
      },
    ];

    expect(getRewindCandidates(excluded)).toEqual([]);
  });
});

describe('planConversationRewind', () => {
  // 【補足】userB を選ぶと、userB 自身とその後（assistantB）が削除対象になり、直前の assistantA が新しい末端になる。
  // 入力欄には userB の原文（'B  exact'）が戻ることも確認する。
  it('retains messages strictly before the selected human turn', () => {
    const userA = user('user-a', 'A', {
      humanInput: { text: 'A', mode: 'prompt' },
    });
    const assistantA = assistant('assistant-a');
    const userB = user('user-b', 'expanded B', {
      humanInput: { text: 'B  exact', mode: 'prompt' },
    });
    const assistantB = assistant('assistant-b');

    const plan = planConversationRewind(
      [userA, assistantA, userB, assistantB],
      userB.uuid,
    );

    expect(plan.retainedMessages).toEqual([userA, assistantA]);
    expect(plan.retainedLeafUuid).toBe(assistantA.uuid);
    expect(plan.removedMessageIds).toEqual([userB.uuid, assistantB.uuid]);
    expect(plan.target.prefillText).toBe('B  exact');
  });

  // 【補足】最初のユーザー入力まで戻すと残るメッセージは無く、末端は「無し」を明示する null になる（undefined ではない）。
  it('uses an explicit null leaf when rewinding the first user turn', () => {
    const first = user('first', 'first');

    expect(
      planConversationRewind([first, assistant('reply')], first.uuid),
    ).toMatchObject({ retainedMessages: [], retainedLeafUuid: null });
  });

  // 【補足】存在しない uuid や、候補から除外されたメッセージ（isMeta）を指定すると code: 'target-not-found' で失敗する。
  it('rejects unknown and excluded targets', () => {
    const internal = user('internal', 'hidden', { isMeta: true });

    for (const targetUuid of ['missing', internal.uuid]) {
      expect(() => planConversationRewind([internal], targetUuid)).toThrowError(
        expect.objectContaining({ code: 'target-not-found' }),
      );
    }
  });
});

describe('planHistoricalConversationRewind', () => {
  // 【補足】compact（会話圧縮）を挟んだ履歴を用意する。構造:
  //   oldUser → oldAssistant →（compact_boundary: 物理的な親は null、論理的な親は oldAssistant）→ summary → postAssistant → postUser
  const oldUser = user('old-user', 'old');
  const oldAssistant = assistant('old-assistant');
  const boundary: SystemMessage = {
    type: 'system',
    uuid: 'boundary',
    timestamp: '2026-08-04T00:00:02.000Z',
    subtype: 'compact_boundary',
    content: 'Conversation compacted',
    level: 'info',
    isCompactSummary: true,
  };
  const summary = user('summary', 'summary', { isCompactSummary: true });
  const postAssistant = assistant('post-assistant');
  const postUser = user('post-user', 'post', {
    humanInput: { text: 'post exact', mode: 'prompt' },
  });
  const lineage = [
    transcript(oldUser, null),
    transcript(oldAssistant, oldUser.uuid),
    transcript(boundary, null, oldAssistant.uuid),
    transcript(summary, boundary.uuid),
    transcript(postAssistant, summary.uuid),
    transcript(postUser, postAssistant.uuid),
  ];

  // 【補足】圧縮境界より前の oldUser まで戻す場合は、圧縮前の生の親チェーンを使って計画する。
  // 残るメッセージは無く、境界以降の実メッセージ（postAssistant, postUser）も削除対象に含まれる。
  it('uses the raw parent chain when rewinding before Compact Boundary', () => {
    const plan = planHistoricalConversationRewind(lineage, oldUser.uuid);

    expect(plan.retainedMessages).toEqual([]);
    expect(plan.retainedLeafUuid).toBeNull();
    expect(plan.removedMessageIds).toEqual([
      oldUser.uuid,
      oldAssistant.uuid,
      postAssistant.uuid,
      postUser.uuid,
    ]);
  });

  // 【補足】圧縮境界より後の postUser まで戻す場合は、実行時と同じ「境界＋要約」から始まる履歴を残す
  // （圧縮前の古いメッセージは実行時の履歴には含まれないため）。
  it('keeps the compact runtime prefix when rewinding after Compact Boundary', () => {
    const plan = planHistoricalConversationRewind(lineage, postUser.uuid);

    expect(plan.retainedMessages.map((message) => message.uuid)).toEqual([
      boundary.uuid,
      summary.uuid,
      postAssistant.uuid,
    ]);
    expect(plan.retainedLeafUuid).toBe(postAssistant.uuid);
    expect(plan.removedMessageIds).toEqual([postUser.uuid]);
    expect(plan.target.prefillText).toBe('post exact');
  });
});

describe('executeConversationRewind', () => {
  const userA = user('user-a', 'A');
  const assistantA = assistant('assistant-a');
  const userB = user('user-b', 'B');
  const messages = [userA, assistantA, userB];
  // 【補足】executeConversationRewind の流れ（実装 conversation-rewind.ts より）:
  //   1. writer が無ければ 'not-ready'
  //   2. 状態を読み（readState）、計画を立てる
  //   3. 永続化前に状態を読み直し、変化していれば 'state-changed'（ファイルには何も書かない）
  //   4. writer.recordActiveLeaf で新しい末端をファイルに記録（rewound: true）
  //   5. もう一度状態を確認し、問題なければ adapter.commit で実行時状態に反映
  //   6. 4 の後で失敗したら、元の末端を記録し直し（補償 = compensation）、実行時状態を restore する
  // readState が 3 回呼ばれる前提なので、adapterFor には 3 つの状態を渡している。
  const before = state(messages, { leafUuid: userB.uuid });

  // 【補足】ファイルへの記録（recordActiveLeaf）が完了するまで commit が呼ばれないことを確認する。
  // 逆順だと、画面上は巻き戻ったのにファイルには反映されず、再起動後に食い違う恐れがある。
  it('persists the new leaf before committing runtime state', async () => {
    const marker = deferred<void>();
    const writer = { recordActiveLeaf: vi.fn(() => marker.promise) };
    const adapter = adapterFor([before, before, before]);

    const pending = executeConversationRewind({
      targetUuid: userB.uuid,
      writer,
      adapter,
    });
    await vi.waitFor(() => expect(writer.recordActiveLeaf).toHaveBeenCalled());
    expect(adapter.commit).not.toHaveBeenCalled();

    marker.resolve();
    const plan = await pending;

    expect(adapter.commit).toHaveBeenCalledWith(plan);
    expect(writer.recordActiveLeaf).toHaveBeenCalledWith(assistantA.uuid, {
      explicit: true,
      rewound: true,
      durable: true,
    });
  });

  // 【補足】成功時に onOutcome（計測・テレメトリ用のコールバック）へ、対象メッセージ・タスク ID（requestSetId）・
  // 巻き戻し前後のメッセージ数・結果が渡されることを確認する。
  it('reports a successful rewind with target correlation and message counts', async () => {
    const target = user('user-task-b', 'B', { requestSetId: 'task-b' });
    const currentMessages = [userA, assistantA, target];
    const currentState = state(currentMessages, { leafUuid: target.uuid });
    const writer = { recordActiveLeaf: vi.fn().mockResolvedValue(undefined) };
    const adapter = adapterFor([currentState, currentState, currentState]);
    const onOutcome = vi.fn();

    await executeConversationRewind({
      targetUuid: target.uuid,
      writer,
      adapter,
      onOutcome,
    });

    expect(onOutcome).toHaveBeenCalledWith({
      rewindId: expect.any(String),
      targetMessageId: target.uuid,
      targetTaskId: 'task-b',
      preMessageCount: 3,
      postMessageCount: 2,
      outcome: 'success',
    });
  });

  // 【補足】失敗時も onOutcome が呼ばれ、正規化されたエラーコードが報告されることを確認する。
  it('reports a failed rewind with a normalized error code', async () => {
    const writer = { recordActiveLeaf: vi.fn() };
    const adapter = adapterFor([before]);
    const onOutcome = vi.fn();

    await expect(
      executeConversationRewind({
        targetUuid: 'missing',
        writer,
        adapter,
        onOutcome,
      }),
    ).rejects.toMatchObject({ code: 'target-not-found' });

    expect(onOutcome).toHaveBeenCalledWith({
      rewindId: expect.any(String),
      targetMessageId: 'missing',
      targetTaskId: undefined,
      preMessageCount: 3,
      outcome: 'failed',
      errorCode: 'target-not-found',
    });
  });

  // 【補足】transcript の writer が無い（まだセッションが準備できていない）場合は 'not-ready' で失敗し、その旨が報告される。
  it('reports not-ready when no transcript writer is available', async () => {
    const onOutcome = vi.fn();

    await expect(
      executeConversationRewind({
        targetUuid: userB.uuid,
        writer: undefined,
        adapter: adapterFor([before]),
        onOutcome,
      }),
    ).rejects.toMatchObject({ code: 'not-ready' });
    expect(onOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        targetMessageId: userB.uuid,
        outcome: 'failed',
        errorCode: 'not-ready',
      }),
    );
  });

  // 【補足】報告用コールバックが例外を投げても、巻き戻し自体は成功扱いにする（計測の不具合で本機能を壊さない）。
  it('does not fail the rewind when outcome reporting fails', async () => {
    const writer = { recordActiveLeaf: vi.fn().mockResolvedValue(undefined) };
    const adapter = adapterFor([before, before, before]);

    await expect(
      executeConversationRewind({
        targetUuid: userB.uuid,
        writer,
        adapter,
        onOutcome: () => {
          throw new Error('outcome failed');
        },
      }),
    ).resolves.toBeDefined();
  });

  // 【補足】最初の永続化が失敗したら、実行時状態には一切手を付けない（commit も restore もしない）。
  it('does not commit or restore when initial persistence fails', async () => {
    const writer = {
      recordActiveLeaf: vi.fn().mockRejectedValue(new Error('disk failed')),
    };
    const adapter = adapterFor([before, before]);

    await expect(
      executeConversationRewind({ targetUuid: userB.uuid, writer, adapter }),
    ).rejects.toMatchObject({ code: 'persistence-failed' });
    expect(adapter.commit).not.toHaveBeenCalled();
    expect(adapter.restore).not.toHaveBeenCalled();
  });

  // 【補足】計画を立ててから永続化するまでの間に状態が変わった（guardRevision が増えた）ら、ファイルに何も書かず中止する。
  it('writes no marker when state changes before persistence', async () => {
    const changed = state(messages, { guardRevision: 2 });
    const writer = { recordActiveLeaf: vi.fn() };
    const adapter = adapterFor([before, changed]);

    await expect(
      executeConversationRewind({ targetUuid: userB.uuid, writer, adapter }),
    ).rejects.toMatchObject({ code: 'state-changed' });
    expect(writer.recordActiveLeaf).not.toHaveBeenCalled();
  });

  // 【補足】永続化した後に状態変化が見つかった場合は、元の末端（userB, rewound: false）を記録し直してファイル側を元に戻し、
  // 実行時状態も restore する。recordActiveLeaf の呼び出し履歴（mock.calls）で「記録 → 補償」の順序を確認している。
  it('compensates to the old leaf when state changes after persistence', async () => {
    const changed = state(messages, { guardRevision: 2 });
    const writer = { recordActiveLeaf: vi.fn().mockResolvedValue(undefined) };
    const adapter = adapterFor([before, before, changed]);

    await expect(
      executeConversationRewind({ targetUuid: userB.uuid, writer, adapter }),
    ).rejects.toMatchObject({ code: 'state-changed' });

    expect(writer.recordActiveLeaf.mock.calls).toEqual([
      [assistantA.uuid, { explicit: true, rewound: true, durable: true }],
      [userB.uuid, { explicit: true, rewound: false, durable: true }],
    ]);
    expect(adapter.commit).not.toHaveBeenCalled();
    expect(adapter.restore).toHaveBeenCalledOnce();
  });

  // 【補足】commit（実行時状態への反映）が例外を投げた場合も、restore と元の末端の再記録で補償する。
  it('restores runtime state and compensates when commit throws', async () => {
    const writer = { recordActiveLeaf: vi.fn().mockResolvedValue(undefined) };
    const adapter = adapterFor([before, before, before], {
      commit: vi.fn(() => {
        throw new Error('commit failed');
      }),
    });

    await expect(
      executeConversationRewind({ targetUuid: userB.uuid, writer, adapter }),
    ).rejects.toBeInstanceOf(ConversationRewindError);
    expect(adapter.restore).toHaveBeenCalledOnce();
    expect(writer.recordActiveLeaf).toHaveBeenLastCalledWith(userB.uuid, {
      explicit: true,
      rewound: false,
      durable: true,
    });
  });

  // 【補足】補償の記録自体も失敗した場合は 'compensation-failed' とし、元の原因（cause）と補償失敗の原因
  // （compensationCause）の両方をエラーに保持する（調査時にどちらも追えるように）。
  it('reports compensation failure with both original and compensation causes', async () => {
    const commitError = new Error('commit failed');
    const compensationError = new Error('compensation failed');
    const writer = {
      recordActiveLeaf: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(compensationError),
    };
    const adapter = adapterFor([before, before, before], {
      commit: vi.fn(() => {
        throw commitError;
      }),
    });

    await expect(
      executeConversationRewind({ targetUuid: userB.uuid, writer, adapter }),
    ).rejects.toMatchObject({
      code: 'compensation-failed',
      cause: commitError,
      compensationCause: compensationError,
    });
  });
});
