import { describe, expect, it, vi } from 'vitest';
import {
  createDaemonTranscriptState,
  findDaemonRewindUserBlock,
  reduceDaemonTranscriptEvents,
  selectUnrecognizedDiagnostics,
  UNRECOGNIZED_DIAGNOSTICS_LIMIT,
} from '../src/daemon/ui/transcript.js';
import type { DaemonUiEvent } from '../src/daemon/ui/types.js';
import { matchTurnEvent } from '../src/daemon/DaemonClient.js';
import { normalizeDaemonEvent } from '../src/daemon/ui/normalizer.js';

// 【補足】このファイルの役割: daemon UI 層の会話履歴（transcript）reducer（src/daemon/ui/transcript.ts）のテスト。
// reduceDaemonTranscriptEvents(state, events) は、normalizer.ts が生成した UI イベント（DaemonUiEvent）の列を
// 「表示用ブロック（user / assistant / thought / tool / status / error / debug …）の配列」に畳み込む純粋関数。
// web-shell や CLI の attach（packages/cli/src/commands/attach.ts）がこの状態を描画に使う。
// 主な検証テーマ:
//  1. 巻き戻し（rewind、session.rewound）: 指定ターン以降の削除、daemon が送る「正となる前半部分（authoritative prefix）」の差し替え、
//     保持上限（maxBlocks / maxRetainedBytes）と内部索引の再構築、再同期（resync）待ちとの関係
//  2. 分岐アンカー（branchRecordId）: 完了したターンのアシスタントブロックに、会話分岐用のチェックポイント記録 ID を付ける条件
//  3. status イベント・未認識の診断イベント（unrecognized diagnostics）が会話ブロックをどう区切る/区切らないか
//  4. ツールのライフサイクル情報（_meta.toolLifecycle）だけが運ぶツール名の扱い
// 【補足】rewind 系の describe。normalizeDaemonEvent で生フレームを UI イベントにしてから reducer に通すテストも含む。
describe('daemon transcript rewind', () => {
  // 【補足】Stop フック（ターン終了時に走る利用者定義フック）の通知が、アシスタントの回答に混ざらず別の status ブロックとして表示され、
  // 回答ブロックの分岐アンカー（branchRecordId）も回答側に正しく付くことを確認する。
  it('projects a Stop hook notice outside the assistant answer and its branch anchor', () => {
    const promptId = 'prompt';
    const notice = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      promptId,
      data: {
        sessionId: 'session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            source: 'stop_hook_notice',
            qwenDiscreteMessage: true,
            stopReason: 'Build is red.',
          },
        },
      },
    });
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'assistant.text.delta', text: '{"ok":true}', promptId },
      ...notice,
      {
        type: 'assistant.done',
        reason: 'end_turn',
        promptId,
        branchRecordId: 'model-record',
      },
    ]);

    expect(state.blocks).toMatchObject([
      {
        kind: 'assistant',
        text: '{"ok":true}',
        branchRecordId: 'model-record',
      },
      { kind: 'status', source: 'stop_hook_notice', text: 'Build is red.' },
    ]);
  });

  // 【補足】turn_error に付くサブスクリプションの利用枠情報（subscriptionQuota）が、正規化と畳み込みを経ても error ブロックの data に残ることを確認する
  // （UI が「枠超過のためフォールバックした」等を表示するのに必要）。
  it('retains subscription quota display context through normalization and replay', () => {
    const subscriptionQuota = {
      type: 'subscription_quota',
      memberType: 'pro',
      resetAt: 1800000000,
    };
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session',
        message: 'quota fallback',
        subscriptionQuota,
      },
    });
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'error',
      text: 'quota fallback',
      data: { subscriptionQuota },
    });
  });
  // 【補足】次の各フレームを replay（正となる前半部分）に含んだ session_rewound は採用しない（session.rewound イベントを出さない）ことを確認する:
  // 入れ子の session_rewound、別セッションの更新、別セッションの承認モード変更（永続化されないもの）。
  // 他セッションの内容で自分の履歴を書き換えてしまうのを防ぐため。%j は値を JSON 表記でテスト名に埋め込む書式。
  it.each([
    { v: 1, type: 'session_rewound', data: {} },
    { v: 1, type: 'session_update', data: { sessionId: 'other-session' } },
    {
      v: 1,
      type: 'approval_mode_changed',
      data: {
        sessionId: 'other-session',
        previous: 'default',
        next: 'plan',
        persisted: false,
      },
    },
  ])('rejects a nested or cross-session authoritative prefix: %j', (frame) => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_rewound',
      data: {
        sessionId: 'session',
        promptId: 'native-A',
        daemonPromptId: 'daemon-A',
        targetTurnIndex: 0,
        filesChanged: [],
        filesFailed: [],
        replay: [frame],
      },
    });
    expect(events.some((event) => event.type === 'session.rewound')).toBe(
      false,
    );
  });

  // 【補足】ただし、ワークスペース全体に永続化された承認モード変更（persisted: true）は、別セッション発でも全セッションに効くため
  // replay に含めて受理し、approvalMode が 'plan' に反映されることを確認する。
  it('accepts a persisted workspace approval broadcast in another session prefix', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_rewound',
      data: {
        sessionId: 'session',
        promptId: 'native-A',
        targetTurnIndex: 0,
        filesChanged: [],
        filesFailed: [],
        replay: [
          {
            v: 1,
            type: 'approval_mode_changed',
            data: {
              sessionId: 'other-session',
              previous: 'default',
              next: 'plan',
              persisted: true,
            },
          },
        ],
      },
    });
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );
    expect(events.some((event) => event.type === 'session.rewound')).toBe(true);
    expect(state.approvalMode).toBe('plan');
  });

  // 【補足】replay が末尾だけの置き換え（最古の記録 'root' はそのまま残る）なら、切り詰め通知 onTruncation に
  // 「最古は追い出していない（evictedOldest: false）」と報告されることを確認する。onTruncation は UI に「古い履歴は省略」等を出すためのコールバック。
  it('reports a tail-only replay replacement without evicting its oldest anchor', () => {
    const onTruncation = vi.fn();
    const before = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ onTruncation }),
      [
        { type: 'user.text.delta', text: 'ROOT', sourceRecordIds: ['root'] },
        { type: 'assistant.done' },
        { type: 'user.text.delta', text: 'A', promptId: 'a' },
      ],
    );
    onTruncation.mockClear();
    const after = reduceDaemonTranscriptEvents(before, [
      {
        type: 'session.rewound',
        promptId: 'a',
        targetTurnIndex: 1,
        replay: [
          { type: 'user.text.delta', text: 'ROOT', sourceRecordIds: ['root'] },
        ],
      },
    ]);
    expect(after.blocks.map((block) => 'text' in block && block.text)).toEqual([
      'ROOT',
    ]);
    expect(onTruncation).toHaveBeenCalledWith(
      expect.objectContaining({
        evictedOldest: false,
        oldestRetainedRecordId: 'root',
      }),
    );
  });

  // 【補足】ローカルでは maxBlocks: 4 により巻き戻し対象のターンがすでに追い出されていても、daemon が送る replay
  // （ROOT とその返答）で正しい前半部分を復元できることを確認する。手順:
  //  1. ROOT/A/B/C の 4 ターンを畳み込み、上限 4 ブロックで B, C だけが残る状態を作る
  //  2. replay 付きの session_rewound を正規化（自クライアントのユーザー入力のエコー抑止 suppressOwnUserEcho 付き）して適用
  //  3. 結果が ROOT と ROOT reply だけになり、索引・アクティブブロック・lastEventId・切り詰め通知が整合していることを確認
  //  4. 元の状態（before）は変更されていない（イミュータブル）、その後のターン D も続けて追加できる
  it('restores the authoritative prefix after the target was evicted locally', () => {
    const turns: DaemonUiEvent[] = ['ROOT', 'A', 'B', 'C'].flatMap((text) => [
      {
        type: 'user.text.delta',
        text,
        promptId: `daemon-${text}`,
        sourceRecordIds: [`record-${text}`],
      },
      { type: 'assistant.text.delta', text: `${text} reply` },
      { type: 'assistant.done' },
    ]);
    const onTruncation = vi.fn();
    const before = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ maxBlocks: 4, onTruncation }),
      turns,
    );
    expect(before.blocks.map((block) => 'text' in block && block.text)).toEqual(
      ['B', 'B reply', 'C', 'C reply'],
    );
    onTruncation.mockClear();
    const replay = [
      {
        v: 1,
        id: 100,
        type: 'session_update',
        promptId: 'daemon-ROOT',
        originatorClientId: 'own-client',
        data: {
          sessionId: 'session',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'ROOT' },
            _meta: { qwenTranscript: { sourceRecordIds: ['record-ROOT'] } },
          },
        },
      },
      {
        v: 1,
        id: 101,
        type: 'session_update',
        data: {
          sessionId: 'session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ROOT reply' },
          },
        },
      },
    ];
    const after = reduceDaemonTranscriptEvents(
      before,
      normalizeDaemonEvent(
        {
          v: 1,
          id: 102,
          type: 'session_rewound',
          data: {
            sessionId: 'session',
            promptId: 'native-A',
            daemonPromptId: 'daemon-A',
            targetTurnIndex: 7,
            filesChanged: [],
            filesFailed: ['locked.txt'],
            replay,
          },
        },
        { clientId: 'own-client', suppressOwnUserEcho: true },
      ),
    );
    expect(after.blocks.map((block) => 'text' in block && block.text)).toEqual([
      'ROOT',
      'ROOT reply',
    ]);
    expect(after.blocks[0]).toMatchObject({
      kind: 'user',
      promptId: 'daemon-ROOT',
    });
    expect(findDaemonRewindUserBlock(after.blocks, 'daemon-ROOT')).toBe(
      after.blocks[0],
    );
    expect(after.lastEventId).toBe(102);
    expect(after.activeUserBlockId).toBeUndefined();
    expect(after.activeAssistantBlockId).toBeUndefined();
    expect(onTruncation).toHaveBeenCalledTimes(1);
    expect(onTruncation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'blocks',
        blockCount: 2,
        evictedOldest: true,
        oldestRetainedRecordId: 'record-ROOT',
        retainedBytes: after.retainedBytes,
      }),
    );
    expect(before.blocks.map((block) => 'text' in block && block.text)).toEqual(
      ['B', 'B reply', 'C', 'C reply'],
    );
    const continued = reduceDaemonTranscriptEvents(after, [
      {
        type: 'user.text.delta',
        text: 'D',
        promptId: 'daemon-D',
        eventId: 103,
      },
    ]);
    expect(
      continued.blocks.map((block) => 'text' in block && block.text),
    ).toEqual(['ROOT', 'ROOT reply', 'D']);
  });

  it.each([
    { maxBlocks: 2, maxRetainedBytes: 1_000_000 },
    { maxBlocks: 100, maxRetainedBytes: 1 },
  ])(
    // 【補足】replay で前半部分を差し替える際にも保持上限（ブロック数 2 / 保持バイト数 1）が適用され、
    // blockIndexById・toolBlockByCallId といった内部索引が新しいブロック配列に合わせて作り直されることを確認する。
    // 期待値は「同じ上限で replay を最初から畳み込んだ状態」と一致すること。差し替え前の実行中ツールや書きかけの回答は捨てられる。
    // $maxBlocks はパラメータオブジェクトの値をテスト名に埋め込む書式。
    'applies retention and rebuilds indexes when installing a prefix ($maxBlocks blocks)',
    (budget) => {
      const replay: DaemonUiEvent[] = [
        {
          type: 'user.text.delta',
          text: 'ROOT',
          promptId: 'root',
          sourceRecordIds: ['root-record'],
        },
        { type: 'assistant.text.delta', text: 'root answer' },
        { type: 'assistant.done' },
        { type: 'user.text.delta', text: 'A', promptId: 'a' },
        {
          type: 'tool.update',
          toolCallId: 'kept-tool',
          status: 'completed',
          title: 'Read',
        },
        { type: 'assistant.text.delta', text: 'A answer' },
        { type: 'assistant.done' },
      ];
      const onTruncation = vi.fn();
      const before = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({
          ...budget,
          onTruncation,
        }),
        [
          {
            type: 'tool.update',
            toolCallId: 'discarded-tool',
            status: 'running',
            title: 'Old',
          },
          { type: 'assistant.text.delta', text: 'discarded streaming answer' },
        ],
      );
      onTruncation.mockClear();
      const after = reduceDaemonTranscriptEvents(before, [
        {
          type: 'session.rewound',
          promptId: 'native-B',
          targetTurnIndex: 5,
          eventId: 500,
          replay,
        },
      ]);
      const expected = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(budget),
        replay,
      );
      expect(after.blocks.map((block) => block.kind)).toEqual(
        expected.blocks.map((block) => block.kind),
      );
      expect(
        after.blocks.map((block) =>
          block.kind === 'tool'
            ? block.toolCallId
            : 'text' in block
              ? block.text
              : block.kind,
        ),
      ).toEqual(
        budget.maxBlocks === 2 ? ['kept-tool', 'A answer'] : ['A answer'],
      );
      expect(after.retainedBytes).toBe(expected.retainedBytes);
      expect(after.lastEventId).toBe(500);
      expect(after.toolBlockByCallId['discarded-tool']).toBeUndefined();
      expect(after.currentToolCallId).toBeUndefined();
      expect(after.activeAssistantBlockId).toBeUndefined();
      expect(after.activeUserBlockId).toBeUndefined();
      for (const [index, block] of after.blocks.entries()) {
        expect(after.blockIndexById[block.id]).toBe(index);
        if (block.kind === 'tool')
          expect(after.toolBlockByCallId[block.toolCallId]).toBe(block.id);
      }
      expect(onTruncation.mock.calls.length).toBeGreaterThan(0);
      for (const [notification] of onTruncation.mock.calls) {
        expect(notification.blockCount).toBe(after.blocks.length);
        expect(notification.retainedBytes).toBe(after.retainedBytes);
      }
    },
  );

  it.each([
    { name: 'empty', replay: [] },
    {
      name: 'non-empty',
      replay: [
        { type: 'user.text.delta', text: 'ROOT', promptId: 'daemon-ROOT' },
        { type: 'assistant.text.delta', text: 'ROOT reply' },
      ] satisfies DaemonUiEvent[],
    },
  ])(
    // 【補足】イベントの取りこぼしで「再同期が必要（state_resync_required）」状態（awaitingResync のラッチ）になっていても、
    // replay 付きの巻き戻しは正となる前半部分として採用され、ラッチが解除されて以後のイベントを受け付けることを確認する（空の replay も可）。
    // `satisfies DaemonUiEvent[]` は型を変えずに「この型として妥当か」だけを検査する TypeScript 4.9+ の構文。
    'installs a $name authoritative prefix over a resync latch',
    ({ name, replay }) => {
      const before = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        [
          {
            type: 'user.text.delta',
            text: 'paged stale turn',
            promptId: 'stale',
          },
          {
            type: 'session.state_resync_required',
            reason: 'test',
            lastDeliveredId: 2,
            earliestAvailableId: 9,
          },
        ],
      );
      const after = reduceDaemonTranscriptEvents(before, [
        {
          type: 'session.rewound',
          promptId: 'native-first',
          targetTurnIndex: 0,
          eventId: 20,
          replay,
        },
      ]);
      if (name === 'empty') {
        expect(after.blocks).toEqual([]);
        expect(after.retainedBytes).toBe(0);
        expect(Object.keys(after.blockIndexById)).toEqual([]);
      } else {
        expect(
          after.blocks.map((block) => 'text' in block && block.text),
        ).toEqual(['ROOT', 'ROOT reply']);
        expect(after.retainedBytes).toBeGreaterThan(0);
      }
      expect(after.awaitingResync).toBe(false);
      expect(after.lastResyncRequired).toBeUndefined();
      expect(after.lastEventId).toBe(20);
      const continued = reduceDaemonTranscriptEvents(after, [
        { type: 'user.text.delta', text: 'fresh' },
      ]);
      expect(continued.blocks).toHaveLength(name === 'empty' ? 1 : 3);
    },
  );

  // 【補足】一方、replay を持たない巻き戻しは、再同期待ちの間は適用しない（ローカルの履歴が信頼できないため、番号指定で削ると誤った位置を消しうる）。
  it('keeps a replay-less rewind blocked while resync is pending', () => {
    const before = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'user.text.delta', text: 'A' },
      { type: 'assistant.text.delta', text: 'A reply' },
      { type: 'user.text.delta', text: 'B' },
      {
        type: 'session.state_resync_required',
        reason: 'test',
        lastDeliveredId: 2,
        earliestAvailableId: 9,
      },
    ]);
    const after = reduceDaemonTranscriptEvents(before, [
      { type: 'session.rewound', promptId: 'native-A', targetTurnIndex: 0 },
    ]);
    expect(after.blocks).toEqual(before.blocks);
    expect(after.awaitingResync).toBe(true);
    expect(after.lastResyncRequired).toEqual(before.lastResyncRequired);
  });

  // 【補足】基本動作: targetTurnIndex 1（2 番目のユーザーターン）への巻き戻しで、そのユーザーブロック以降が削除され、アクティブなブロック指定もクリアされる。
  it('drops the target user turn and later transcript blocks', () => {
    const events: DaemonUiEvent[] = [
      { type: 'user.text.delta', text: 'first' },
      { type: 'assistant.text.delta', text: 'first answer' },
      { type: 'assistant.done' },
      { type: 'user.text.delta', text: 'second' },
      { type: 'assistant.text.delta', text: 'second answer' },
      { type: 'assistant.done' },
      {
        type: 'session.rewound',
        promptId: 'session########1',
        targetTurnIndex: 1,
      },
    ];

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
    ]);
    expect(
      state.blocks.map((block) => ('text' in block ? block.text : '')),
    ).toEqual(['first', 'first answer']);
    expect(state.activeUserBlockId).toBeUndefined();
    expect(state.activeAssistantBlockId).toBeUndefined();
  });

  // 【補足】ターン途中に差し込まれたユーザー行はターン番号に数えないことを確認する（下の英語コメント参照）。
  it('numbers a legacy rewind target past an injected mid-turn row', () => {
    // The renderer never numbers `mid_turn_message_injected` (it renders as a
    // system row), so the legacy turn index must skip it too: index 1 is the
    // second real prompt, not the row injected during the first turn.
    // 日本語
    // 描画側は `mid_turn_message_injected`（ターン途中に差し込まれたメッセージ）を番号付けしない（システム行として描画する）ため、
    // 旧方式のターン番号もそれを飛ばさなければならない: インデックス 1 は 2 番目の本物のプロンプトであり、
    // 1 ターン目の途中で差し込まれた行ではない。
    const events: DaemonUiEvent[] = [
      { type: 'user.text.delta', text: 'first' },
      { type: 'assistant.done' },
      {
        type: 'user.text.delta',
        text: 'injected',
        meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      },
      { type: 'user.text.delta', text: 'second' },
      { type: 'assistant.text.delta', text: 'second answer' },
      { type: 'assistant.done' },
      {
        type: 'session.rewound',
        promptId: 'session########1',
        targetTurnIndex: 1,
      },
    ];

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 1 },
    );

    expect(
      state.blocks.map((block) => ('text' in block ? block.text : '')),
    ).toEqual(['first', 'injected']);
  });

  // 【補足】バックグラウンド処理の完了通知（background_notification）とその返答は「ユーザーターン」ではないので番号に数えず、
  // 巻き戻しても対象より前にあるものは保持されることを確認する（巻き戻し結果が、通知まででリプレイした状態と一致する）。
  it('preserves earlier background notifications and replies when rewinding a user turn', () => {
    const retainedEvents: DaemonUiEvent[] = [
      { type: 'user.text.delta', text: 'review' },
      { type: 'assistant.text.delta', text: 'review conclusion' },
      { type: 'assistant.done' },
      {
        type: 'user.text.delta',
        text: 'typecheck completed',
        meta: { source: 'background_notification', qwenDiscreteMessage: true },
      },
      { type: 'assistant.text.delta', text: 'typecheck confirmed' },
      { type: 'assistant.done' },
      {
        type: 'user.text.delta',
        text: 'tests completed',
        meta: { source: 'background_notification', qwenDiscreteMessage: true },
      },
      { type: 'assistant.text.delta', text: '943 tests passed' },
      { type: 'assistant.done' },
    ];
    const replayed = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      retainedEvents,
      { now: 1 },
    );
    expect(replayed.blocks).toHaveLength(6);

    const rewound = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        ...retainedEvents,
        { type: 'user.text.delta', text: 'hello' },
        { type: 'assistant.text.delta', text: 'hello answer' },
        { type: 'assistant.done' },
        {
          type: 'session.rewound',
          promptId: 'session########1',
          targetTurnIndex: 1,
        },
      ],
      { now: 1 },
    );

    expect(rewound.blocks).toEqual(replayed.blocks);
    expect(rewound.activeUserBlockId).toBeUndefined();
    expect(rewound.activeAssistantBlockId).toBeUndefined();
  });

  // 【補足】未認識イベントの診断情報は会話ブロックとは別の「サイドチャネル」（unrecognizedDiagnostics）に溜まる。
  // 巻き戻しで会話ブロックは削られても、サイドチャネルは両方の診断を保持したままであることを確認する。
  it('preserves the unrecognized diagnostics sidechannel on rewind (#8823)', () => {
    // Diagnostics have no per-turn association to prune by. Keep the bounded
    // sidechannel intact instead of dropping retained-turn forward-compat
    // signals.
    // 日本語
    // 診断情報にはターン単位の紐付けがないため、ターンごとに刈り込むことができない。保持されたターンの
    // 前方互換シグナル（将来の新イベントの痕跡）を捨てるのではなく、上限付きのサイドチャネル（sidechannel）をそのまま残す。
    const turnEvents: DaemonUiEvent[] = [
      { type: 'user.text.delta', text: 'first' },
      {
        type: 'debug',
        debugReason: 'unrecognized_event',
        text: 'future frame during the retained turn',
      },
      { type: 'assistant.text.delta', text: 'first answer' },
      { type: 'assistant.done' },
      { type: 'user.text.delta', text: 'second' },
      {
        type: 'debug',
        debugReason: 'unrecognized_event',
        text: 'future frame during the erased turn',
      },
    ];

    const beforeRewind = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      turnEvents,
      { now: 1 },
    );
    expect(beforeRewind.unrecognizedDiagnostics).toHaveLength(2);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        ...turnEvents,
        {
          type: 'session.rewound',
          promptId: 'session########1',
          targetTurnIndex: 1,
        },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
    ]);
    expect(state.unrecognizedDiagnostics.map((entry) => entry.text)).toEqual([
      'future frame during the retained turn',
      'future frame during the erased turn',
    ]);
  });

  // 【補足】ここから分岐アンカー（branchRecordId）の付与条件のテスト。branchRecordId は「この回答の時点から会話を分岐できる」
  // チェックポイント記録の ID。正常終了（end_turn）した同じ promptId の assistant.done なら、アクティブな回答ブロックに付く。
  it('attaches a completed-turn branch anchor to the active Assistant block', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'answer',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'end_turn',
          promptId: 'prompt-1',
          sourceRecordIds: ['assistant-record'],
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      promptId: 'prompt-1',
      sourceRecordIds: ['assistant-record'],
      branchRecordId: 'checkpoint-record',
    });
  });

  // 【補足】受動的な観測者（passive_observer、他クライアントのターンを見ているだけの側）としての完了通知が先に来ても、
  // 後から来た end_turn の完了で同じブロックにアンカーが付くことを確認する。
  it('attaches a branch anchor after a passive observer completion', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'answer',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'passive_observer',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'end_turn',
          promptId: 'prompt-1',
          sourceRecordIds: ['assistant-record'],
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      promptId: 'prompt-1',
      branchRecordId: 'checkpoint-record',
    });
  });

  // 【補足】完了通知の promptId がブロックと違う場合は付けない（別ターンの回答に誤って付けないため）。
  it('does not attach a branch anchor when the completed prompt differs', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'answer',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'end_turn',
          promptId: 'prompt-2',
          sourceRecordIds: ['assistant-record'],
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks[0]).not.toHaveProperty('branchRecordId');
  });

  // 【補足】エラー終了した（不完全な）回答ブロックには付けない（壊れた地点から分岐させないため）。
  it('does not attach a branch anchor to an errored Assistant block', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'partial answer',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'error',
          promptId: 'prompt-1',
          sourceRecordIds: ['assistant-record'],
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks[0]).not.toHaveProperty('branchRecordId');
  });

  // 【補足】テキスト断片（delta）の結合規則: promptId が異なる断片は別ブロックになる。
  it('does not merge text deltas with different promptIds', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'first ',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.text.delta',
          text: 'second',
          promptId: 'prompt-2',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks).toHaveLength(2);
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'first ',
      promptId: 'prompt-1',
    });
    expect(state.blocks[1]).toMatchObject({
      kind: 'assistant',
      text: 'second',
      promptId: 'prompt-2',
    });
  });

  // 【補足】片方に promptId が無い場合は同じ回答の続きとみなして結合する。
  it('merges text deltas when one side lacks a promptId', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'first ',
        },
        {
          type: 'assistant.text.delta',
          text: 'second',
          promptId: 'prompt-1',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'first second',
    });
  });

  // 【補足】結合時に後から分かった promptId をブロックに補完（backfill）し、その後の assistant.done でアンカーが付けられることを確認する。
  it('backfills the merged promptId so assistant.done attaches the checkpoint', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'assistant.text.delta',
          text: 'first ',
        },
        {
          type: 'assistant.text.delta',
          text: 'second',
          promptId: 'prompt-1',
        },
        {
          type: 'assistant.done',
          reason: 'end_turn',
          promptId: 'prompt-1',
          sourceRecordIds: ['assistant-record'],
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'first second',
      promptId: 'prompt-1',
      sourceRecordIds: ['assistant-record'],
      branchRecordId: 'checkpoint-record',
    });
  });

  // 【補足】ユーザーブロックには branchRecordId を付けない（分岐アンカーはアシスタントの回答にのみ付く）。
  it('does not attach replay branch metadata to a user block', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'user.text.delta',
          text: 'question',
          branchRecordId: 'checkpoint-record',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks[0]).not.toHaveProperty('branchRecordId');
  });

  // 【補足】DaemonClient の matchTurnEvent() が turn_complete の branchPoint を検証することを確認する。
  // UUID 形式でない ID や、正常終了でない（error）ターンの branchPoint は捨て、stopReason だけを返す。
  it('drops malformed or non-completed branch point metadata', () => {
    for (const [stopReason, assistantRecordUuid, checkpointUuid] of [
      ['end_turn', '11111111-1111-4111-8111-111111111111', 'not-a-uuid'],
      [
        'error',
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
      ],
      ['end_turn', 'not-a-uuid', '22222222-2222-4222-8222-222222222222'],
    ] as const) {
      expect(
        matchTurnEvent(
          {
            v: 1,
            type: 'turn_complete',
            data: {
              promptId: 'prompt-1',
              stopReason,
              branchPoint: {
                assistantRecordUuid,
                checkpointUuid,
              },
            },
          },
          'prompt-1',
        ),
      ).toEqual({ stopReason });
    }
  });
});

// 【補足】回答のストリーミング途中に status（状態表示）イベントが挟まったときの扱い。
// clearActiveText（既定 true）で、アクティブなテキストブロックを確定させて区切るかどうかが変わる。
describe('status event while an assistant block is streaming', () => {
  // 【補足】既定では status で回答ブロックが確定し、その後の断片は新しい assistant ブロックになる。
  it('finalizes the active assistant block by default', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'answering' },
        { type: 'status', text: 'mid-stream status' },
        { type: 'assistant.text.delta', text: ' more' },
        { type: 'assistant.done' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
      'status',
      'assistant',
    ]);
  });

  // 【補足】clearActiveText: false なら回答ブロックはアクティブのまま続き、後続の断片とトークン使用量（usage）も同じブロックに入る。
  it('keeps the assistant block active when clearActiveText is false', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'answering' },
        { type: 'status', text: 'mid-stream status', clearActiveText: false },
        { type: 'assistant.text.delta', text: ' more' },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 3, outputTokens: 5 },
        },
        { type: 'assistant.done' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
      'status',
    ]);
    const assistant = state.blocks[1];
    if (assistant.kind !== 'assistant') throw new Error('expected assistant');
    expect(assistant.text).toBe('answering more');
    expect(assistant.usage).toEqual({
      inputTokens: 3,
      outputTokens: 5,
      cachedTokens: 0,
    });
  });

  // 【補足】ただしユーザーブロックのアクティブ指定は clearActiveText: false でも解除される（例: /stats コマンドの出力の後）。
  it('resets the active user block even when clearActiveText is false', () => {
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [{ type: 'user.text.delta', text: '/stats' }],
      { now: 1 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'stats output', clearActiveText: false }],
      { now: 1 },
    );

    expect(state.activeUserBlockId).toBeUndefined();

    // A peer client's prompt echo must open its own user block instead of
    // merging into the local command echo.
    // 他クライアント（peer）のプロンプトのエコーは、ローカルのコマンドのエコーに結合されず、自分専用のユーザーブロックを開かなければならない。
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'user.text.delta', text: 'fix the bug' }],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'status',
      'user',
    ]);
    expect(
      state.blocks.map((block) => ('text' in block ? block.text : '')),
    ).toEqual(['/stats', 'stats output', 'fix the bug']);
  });
});

// 【補足】思考（thought）ブロックのストリーミング中も、clearActiveText: false なら同じブロックに続けて書かれることを確認する。
describe('status event while a thought block is streaming', () => {
  it('keeps the thought block active when clearActiveText is false', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'thought.text.delta', text: 'thinking' },
        { type: 'status', text: 'mid-stream status', clearActiveText: false },
        { type: 'thought.text.delta', text: ' more' },
        { type: 'assistant.done' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'thought',
      'status',
    ]);
    const thought = state.blocks[1];
    if (thought.kind !== 'thought') throw new Error('expected thought');
    expect(thought.text).toBe('thinking more');
  });
});

// 【補足】SDK が知らない新種の daemon イベント（将来のバージョンで追加されたもの等）は debug イベント（debugReason: unrecognized_*）になる。
// これらはチャット欄には出さずサイドチャネル（unrecognizedDiagnostics）に回し、会話の流れを壊さないことを検証する。
// 一方、形の崩れたペイロード（malformed_payload）やクライアント自身が出した debug はチャット欄に残す。
describe('unrecognized diagnostics stay out of the chat transcript', () => {
  // 【補足】回答の途中に未認識イベントが挟まっても、回答ブロックは途切れず usage も同じブロックに付き、診断はサイドチャネルに入る。
  it('preserves the active assistant block and usage across an unrecognized diagnostic', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'hello' },
        {
          type: 'debug',
          text: 'language_changed (unrecognized daemon event): {"language":"en"}',
          debugReason: 'unrecognized_event',
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 10, outputTokens: 5 },
        },
        { type: 'assistant.done' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
    ]);
    const assistant = state.blocks[1];
    if (assistant.kind !== 'assistant') throw new Error('expected assistant');
    expect(assistant.text).toBe('hello');
    expect(assistant.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 0,
    });

    expect(state.unrecognizedDiagnostics).toHaveLength(1);
    expect(state.unrecognizedDiagnostics[0]?.debugReason).toBe(
      'unrecognized_event',
    );
    expect(state.unrecognizedDiagnostics[0]?.text).toBe(
      'language_changed (unrecognized daemon event): {"language":"en"}',
    );
  });

  // 【補足】サイドチャネルに回した診断は maxBlocks（表示ブロック数の上限）の計算に入らず、会話ブロックを押し出さない。
  it('does not let hidden diagnostics evict conversation blocks through maxBlocks', () => {
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'answer' },
        { type: 'assistant.done' },
      ],
      { now: 1, maxBlocks: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'debug',
          text: 'some_future_event (unrecognized daemon event): {"a":1}',
          debugReason: 'unrecognized_event',
        },
        {
          type: 'debug',
          text: 'some_future_update (unrecognized session update): {"b":2}',
          debugReason: 'unrecognized_session_update',
        },
      ],
      { now: 1, maxBlocks: 2 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'user',
      'assistant',
    ]);
    expect(
      state.blocks.map((block) => ('text' in block ? block.text : '')),
    ).toEqual(['question', 'answer']);
    expect(
      state.unrecognizedDiagnostics.map((entry) => entry.debugReason),
    ).toEqual(['unrecognized_event', 'unrecognized_session_update']);
  });

  // 【補足】診断がサイドチャネルに回されても、ユーザーブロックのアクティブ指定はリセットされる（2 つのコマンドが別ブロックになる）。
  it('resets the active user pointer across a sidechanneled diagnostic', () => {
    // The replaced `appendStatusBlock` path reset `activeUserBlockId` for
    // every non-user block; the sidechannel must keep that reset. Without
    // it, a later mergeable `user.text.delta` with no promptId stamp (e.g.
    // a peer client's `$ <cmd>` echo) appends onto the earlier user block
    // across the diagnostic, collapsing two user turns into one and
    // skewing `rewindTranscriptToUserTurn`'s turn indexing.
    // 日本語
    // 置き換え前の `appendStatusBlock` 経路は、ユーザー以外のブロックを追加するたびに `activeUserBlockId` をリセットしていた。
    // サイドチャネルもそのリセットを維持しなければならない。これが無いと、後から来る promptId の付いていない
    // 結合可能な `user.text.delta`（例: 他クライアントの `$ <cmd>` エコー）が、診断をまたいで前のユーザーブロックに追記され、
    // 2 つのユーザーターンが 1 つに潰れて `rewindTranscriptToUserTurn` のターン番号がずれてしまう。
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: '$ cmd1' },
        {
          type: 'debug',
          text: 'some_future_event (unrecognized daemon event): {"a":1}',
          debugReason: 'unrecognized_event',
        },
        { type: 'user.text.delta', text: '$ cmd2' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual(['user', 'user']);
    expect(
      state.blocks.map((block) => ('text' in block ? block.text : '')),
    ).toEqual(['$ cmd1', '$ cmd2']);
    // The pointer follows the latest user block, not the pre-diagnostic one.
    // アクティブ指定は診断より前のブロックではなく、最新のユーザーブロックを指す。
    expect(state.activeUserBlockId).toBe(state.blocks[1]?.id);
    expect(state.unrecognizedDiagnostics).toHaveLength(1);
  });

  // 【補足】既知のイベントなのにペイロードが壊れている場合（malformed_payload）は、利用者に見せるべき異常なので debug ブロックとして履歴に残す。
  it('keeps malformed-payload diagnostics in the transcript', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'answering' },
        {
          type: 'debug',
          text: 'session_rewound (malformed payload): {"oops":true}',
          debugReason: 'malformed_payload',
        },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'assistant',
      'debug',
    ]);
    expect(state.unrecognizedDiagnostics).toHaveLength(0);
    expect(state.activeAssistantBlockId).toBeUndefined();
  });

  // 【補足】debugReason の無い、クライアント自身が出した debug（例: モデル切り替えの通知）も履歴に残す。
  it('keeps client-dispatched debug events in the transcript', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'answering' },
        { type: 'debug', text: 'Model switched: qwen3-max' },
      ],
      { now: 1 },
    );

    expect(state.blocks.map((block) => block.kind)).toEqual([
      'assistant',
      'debug',
    ]);
    expect(state.unrecognizedDiagnostics).toHaveLength(0);
    expect(state.activeAssistantBlockId).toBeUndefined();
  });

  // 【補足】サイドチャネルは UNRECOGNIZED_DIAGNOSTICS_LIMIT 件までに制限され、超えた分は古い順に捨てられる（メモリ無制限増加の防止）。
  it('bounds the unrecognized diagnostics sidechannel', () => {
    const events: DaemonUiEvent[] = [];
    for (let index = 0; index < UNRECOGNIZED_DIAGNOSTICS_LIMIT + 5; index++) {
      events.push({
        type: 'debug',
        text: `event_${index} (unrecognized daemon event): {}`,
        debugReason: 'unrecognized_event',
      });
    }

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 1 },
    );

    expect(state.unrecognizedDiagnostics).toHaveLength(
      UNRECOGNIZED_DIAGNOSTICS_LIMIT,
    );
    expect(state.unrecognizedDiagnostics.at(-1)?.text).toBe(
      `event_${UNRECOGNIZED_DIAGNOSTICS_LIMIT + 4} (unrecognized daemon event): {}`,
    );
    expect(state.unrecognizedDiagnostics[0]?.text).toBe(
      'event_5 (unrecognized daemon event): {}',
    );
  });

  it('selectUnrecognizedDiagnostics returns the routed sidechannel itself', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'debug',
          text: 'language_changed (unrecognized daemon event): {"language":"en"}',
          debugReason: 'unrecognized_event',
        },
      ],
      { now: 1 },
    );

    // The documented read path must return the live sidechannel, not a copy
    // or a stub: `toBe` discriminates a `return []` or shallow-copy
    // regression that would compile and export green.
    // 日本語
    // 文書化された読み取り経路は、コピーや空のスタブではなく、実際のサイドチャネルそのものを返さなければならない。
    // `toBe`（同一オブジェクト判定）なら、コンパイルも公開も通ってしまう `return []` や浅いコピーへの退行を見分けられる。
    expect(selectUnrecognizedDiagnostics(state)).toBe(
      state.unrecognizedDiagnostics,
    );
    expect(selectUnrecognizedDiagnostics(state)).toHaveLength(1);
  });
});

// 【補足】ローカルコマンド（例: /tools）の入力と、その結果の status ブロックがどちらも同じ promptId（local-command:tools）を保ち、
// ブロック ID もその接頭辞付きで重複しないことを確認する（UI がコマンドと結果を対応付けて表示するため）。
it('preserves local command identity on read-only status results', () => {
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState({ now: 1 }),
    [
      {
        type: 'user.text.delta',
        text: '/tools',
        promptId: 'local-command:tools',
      },
      {
        type: 'status',
        text: 'Tools list',
        promptId: 'local-command:tools',
        clearActiveText: false,
      },
    ],
    { now: 1 },
  );
  expect(state.blocks.map((block) => block.promptId)).toEqual([
    'local-command:tools',
    'local-command:tools',
  ]);
  expect(
    state.blocks.every((block) => block.id.startsWith('local-command:tools:')),
  ).toBe(true);
  expect(new Set(state.blocks.map((block) => block.id)).size).toBe(2);
});

// 【補足】ツール名がライフサイクル情報（_meta.toolLifecycle.toolName）にしか載っていないフレームの扱い。
// producerFrame() は daemon 側（producer）が送るツール終了のライフサイクルフレーム、createdFrame は名前なしでツールカードを作るフレーム。
// 原則: 明示的な title や _meta.toolName が優先、ライフサイクル由来の名前は「まだ名前の無いブロック」を補うだけ。
// 名前しか持たないフレームはカード（ツールブロック）を新規作成せず、名前を一時保管（park）しておく。
describe('tool name carried only by the lifecycle metadata', () => {
  const producerFrame = (patch: Record<string, unknown> = {}) => ({
    v: 1 as const,
    id: 1,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: 'tool_call_update' as const,
        toolCallId: 'call-1',
        _meta: {
          toolLifecycle: {
            v: 1,
            kind: 'tool',
            sessionId: 'session',
            executionId: 'exec-1',
            callId: 'call-1',
            toolName: 'read_file',
            phase: 'ended',
            executionStatus: 'success',
            startedAt: 100,
            endedAt: 120,
            executionDurationMs: 20,
            outcome: 'success',
          },
        },
        ...patch,
      },
    },
  });
  const createdFrame = {
    v: 1 as const,
    id: 0,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: 'tool_call' as const,
        toolCallId: 'call-1',
        status: 'in_progress',
      },
    },
  };

  // 【補足】名前の無い既存ツールブロックに、ライフサイクルフレームの toolName が補われる（表示タイトル 'Tool' は置き換えない）。
  it('names an existing block from the producer lifecycle frame', () => {
    const created = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(createdFrame),
      { now: 1 },
    );
    expect(created.blocks).toHaveLength(1);
    expect(created.blocks[0]).toMatchObject({ kind: 'tool', title: 'Tool' });

    const named = reduceDaemonTranscriptEvents(
      created,
      normalizeDaemonEvent(producerFrame()),
      { now: 2 },
    );
    expect(named.blocks).toHaveLength(1);
    expect(named.blocks[0]).toMatchObject({
      kind: 'tool',
      toolName: 'read_file',
      // The human-readable title is never replaced by the bare tool name.
      // 人が読むためのタイトルが、素のツール名で置き換えられることはない。
      title: 'Tool',
    });
  });

  // 【補足】明示的な title と _meta.toolName がある場合は、そちらがライフサイクルの名前より優先される。
  it('keeps an explicit title and _meta.toolName ahead of the lifecycle name', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(
        producerFrame({
          status: 'completed',
          title: 'Output retained',
          _meta: {
            toolLifecycle: producerFrame().data.update._meta.toolLifecycle,
            toolName: 'explicit_tool',
          },
        }),
      ),
      { now: 1 },
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      toolName: 'explicit_tool',
      title: 'Output retained',
    });
  });

  // 【補足】すでに名前の付いたブロックは、後から来たライフサイクルフレームの名前で上書きされない。
  it('does not rename an already-named block from a later lifecycle frame', () => {
    const explicit = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(
        producerFrame({
          status: 'completed',
          title: 'Output retained',
          _meta: {
            toolLifecycle: producerFrame().data.update._meta.toolLifecycle,
            toolName: 'explicit_tool',
          },
        }),
      ),
      { now: 1 },
    );
    const afterLifecycle = reduceDaemonTranscriptEvents(
      explicit,
      // The lifecycle stream normally ends after the result frame; the name
      // must not overwrite the explicit one.
      // ライフサイクルのストリームは通常、結果フレームの後で終わる。その名前で明示的な名前を上書きしてはならない。
      normalizeDaemonEvent(producerFrame()),
      { now: 2 },
    );
    expect(afterLifecycle.blocks).toHaveLength(1);
    expect(afterLifecycle.blocks[0]).toMatchObject({
      kind: 'tool',
      toolName: 'explicit_tool',
      title: 'Output retained',
    });
  });

  // 【補足】ライフサイクル情報のバージョンが v1 でない場合、status 付きのフレームでもその名前は採用しない（検証ルールを経路間で一致させる）。
  it('drops a lifecycle name that fails the v1 validator when a status rides along', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(
        producerFrame({
          status: 'completed',
          title: 'Output retained',
          _meta: {
            // Schema bump: the metadata-only arm already rejects `v !== 1`;
            // the status-bearing path must make the same decision.
            // スキーマのバージョンが上がった場合: メタデータのみの経路はすでに `v !== 1` を拒否している。
            // status を伴う経路も同じ判断をしなければならない。
            toolLifecycle: {
              ...producerFrame().data.update._meta.toolLifecycle,
              v: 2,
            },
          },
        }),
      ),
      { now: 1 },
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      title: 'Output retained',
    });
    expect(state.blocks[0].toolName).toBeUndefined();
  });

  // Producer-shaped create frame: the literal `createTranscriptToolCallStartUpdate`
  // emits (title + content + locations + kind + rawInput + `_meta.toolName`).
  // producer と同じ形の作成フレーム: `createTranscriptToolCallStartUpdate` が実際に出力する形
  // （title + content + locations + kind + rawInput + `_meta.toolName`）そのもの。
  // 【補足】lifecycleFrame(phase) は名前だけを運ぶ開始/終了のライフサイクルフレームを作る。
  const startFrame = {
    v: 1 as const,
    id: 2,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: 'tool_call' as const,
        toolCallId: 'call-1',
        status: 'pending',
        title: 'Read file',
        content: [],
        locations: [],
        kind: 'read',
        rawInput: {},
        _meta: { toolName: 'read_file', provenance: 'builtin' },
      },
    },
  };
  const lifecycleFrame = (phase: 'started' | 'ended') => ({
    v: 1 as const,
    id: 3,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: 'tool_call_update' as const,
        toolCallId: 'call-1',
        _meta: {
          toolLifecycle: {
            v: 1,
            kind: 'tool',
            sessionId: 'session',
            executionId: 'exec-1',
            callId: 'call-1',
            toolName: 'read_file',
            phase,
            executionStatus: phase === 'ended' ? 'success' : 'running',
            startedAt: 100,
            ...(phase === 'ended'
              ? {
                  endedAt: 120,
                  executionDurationMs: 20,
                  outcome: 'success',
                }
              : {}),
          },
        },
      },
    },
  });

  // 【補足】未知の呼び出し ID への名前だけのフレームはカードを作らず、その後の作成フレームでは通常どおりカードが作られる。
  it('a name-only frame for an unseen call id creates no card and a later create frame still builds one', () => {
    const attached = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(lifecycleFrame('started')),
      { now: 1 },
    );
    // Name-only frames never create a card, even for an unseen call id.
    // 名前だけのフレームは、未知の呼び出し ID であってもカードを作らない。
    expect(attached.blocks).toHaveLength(0);

    const created = reduceDaemonTranscriptEvents(
      attached,
      normalizeDaemonEvent(startFrame),
      { now: 2 },
    );
    expect(created.blocks).toHaveLength(1);
    expect(created.blocks[0]).toMatchObject({
      kind: 'tool',
      toolName: 'read_file',
      title: 'Read file',
    });
  });

  // 【補足】一時保管しておいた名前は、後から来た名前なしの status フレームでカードが作られるときに使われる（title も名前で補われる）。
  it('seeds the late name when the status frame carries none', () => {
    const attached = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(lifecycleFrame('started')),
      { now: 1 },
    );
    const completed = reduceDaemonTranscriptEvents(
      attached,
      normalizeDaemonEvent({
        v: 1 as const,
        id: 4,
        type: 'session_update' as const,
        data: {
          update: {
            sessionUpdate: 'tool_call_update' as const,
            toolCallId: 'call-1',
            status: 'completed',
          },
        },
      }),
      { now: 2 },
    );
    expect(completed.blocks).toHaveLength(1);
    expect(completed.blocks[0]).toMatchObject({
      kind: 'tool',
      toolName: 'read_file',
      title: 'read_file',
      status: 'completed',
    });
  });

  // 【補足】一時保管する名前（pendingToolNameByCallId）は 256 件まで。257 件入れると最古の call-0 が追い出される。
  it('bounds the parked names and evicts the oldest first', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    for (let i = 0; i < 257; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          v: 1 as const,
          id: 100 + i,
          type: 'session_update' as const,
          data: {
            update: {
              sessionUpdate: 'tool_call_update' as const,
              toolCallId: `call-${i}`,
              _meta: {
                toolLifecycle: {
                  v: 1,
                  kind: 'tool',
                  sessionId: 'session',
                  executionId: `exec-${i}`,
                  callId: `call-${i}`,
                  toolName: 'read_file',
                  phase: 'started',
                  executionStatus: 'running',
                  startedAt: 100,
                },
              },
            },
          },
        }),
        { now: 2 },
      );
    }
    const parked = Object.keys(state.pendingToolNameByCallId);
    expect(parked).toHaveLength(256);
    // Oldest first: `call-0` is evicted, the newest entry survives.
    // 古い順に削除: `call-0` が追い出され、最新のエントリは残る。
    expect(state.pendingToolNameByCallId['call-0']).toBeUndefined();
    expect(state.pendingToolNameByCallId['call-256']).toBe('read_file');
    // Parking a name must never create a card on its own.
    // 名前を一時保管するだけでカードが作られてはならない。
    expect(state.blocks).toHaveLength(0);
  });
});
