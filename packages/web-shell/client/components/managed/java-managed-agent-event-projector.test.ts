import { getLatestSuccessfulTodos } from '../../utils/todos';
import { describe, expect, it } from 'vitest';
import {
  projectJavaAgentEvent,
  projectJavaAgentItem,
} from './java-managed-agent-event-projector';
import { result } from './managed-tool-result.test-fixtures';
import { managedEventsToMessages } from './managed-session-messages';
import javaFixture from './managed-tool-result.java-fixture.json';
import type {
  JavaAgentEvent,
  JavaAgentItem,
} from './java-managed-agent-client';

// 【補足】このファイルの役割: java-managed-agent-event-projector.ts の単体テスト。
// projectJavaAgentEvent()（SSE で届く 1 イベントの変換）と projectJavaAgentItem()
// （永続化済みトランスクリプトアイテムからのイベント再構成）が、Java サーバーの
// ワイヤー形式を Web Shell 共通の ManagedAgentSessionEvent に正しく射影するかを検証する。
// 中心となる不変条件は「ライブ（イベント逐次受信）とスナップショット（リロード後の再構成）で
// 同じ画面表示になること」で、多くのテストが両経路を managedEventsToMessages()
// （managed-session-messages.ts、イベント列→チャットメッセージ変換）に通して比較している。
// managed-tool-result.java-fixture.json は Java 側の統合テストが書き出した実データで、
// TypeScript と Java の契約がずれていないかを確認するために使う。

describe('java managed agent event projector', () => {
  // 【補足】テキストを持たず添付（resource / image）だけのユーザー入力について、
  // アイテム側の attributes.inputAttachments から再構成した結果が、ライブの turn.accepted
  // イベントの data.input から作った結果と完全一致し、ファイル名のデコード（%20→空白）や
  // マルチバイト文字・base64 画像データが欠けないことを検証する。
  it('rebuilds attachment-only history from materialized and snapshot attributes without losing bytes', () => {
    const prompt = [
      {
        type: 'resource',
        resource: {
          uri: 'managed-input:///notes%201.md',
          mimeType: 'text/markdown',
          text: '你好\ncontents',
        },
      },
      { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
    ];
    const item: JavaAgentItem = {
      itemId: 'user-file',
      sessionId: 's',
      turnId: 't',
      type: 'message',
      role: 'user',
      status: 'completed',
      content: [],
      attributes: { inputAttachments: prompt },
      firstSequence: 2,
      lastSequence: 2,
      createdAt: 1,
      updatedAt: 1,
    };
    const snapshot = managedEventsToMessages(projectJavaAgentItem(item), '');
    const live = projectJavaAgentEvent({
      schemaVersion: 1,
      projectionVersion: 1,
      sequence: 2,
      eventId: 'accepted',
      sessionId: 's',
      turnId: 't',
      type: 'turn.accepted',
      createdAt: 1,
      terminal: false,
      data: { input: prompt },
    });
    expect(snapshot).toEqual(managedEventsToMessages([live!], ''));
    expect(snapshot[0]).toMatchObject({
      role: 'user',
      content: '',
      files: [
        {
          name: 'notes 1.md',
          mimeType: 'text/markdown',
          text: '你好\ncontents',
        },
      ],
      images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }],
    });
  });
  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // セッション単位の状態変化イベント 3 種が 'context_changed' に射影され、turnId が '' になること、
  // そしてストリーミング中のアシスタント発話の間に挟まっても、メッセージを新規作成したり
  // 確定（isStreaming を false に）したりしないことを検証する。
  it.each([
    'session.context.changed',
    'session.approval.changed',
    'session.updated',
  ])('projects %s without creating or settling a chat message', (type) => {
    const context = projectJavaAgentEvent({
      sequence: 2,
      eventId: 'e2',
      sessionId: 's1',
      type,
      createdAt: 2,
      terminal: false,
      data: {
        workspaceId: 'ws',
        cwdRelative: 'B',
        contextRevision: 2,
        operationId: 'op',
      },
    });
    expect(context).toMatchObject({ type: 'context_changed', turnId: '' });
    const delta = {
      id: 1,
      at: 1,
      sessionId: 's1',
      turnId: 't1',
      type: 'assistant_delta' as const,
      data: { text: 'hello' },
    };
    expect(
      managedEventsToMessages(
        [delta, context!, { ...delta, id: 3, data: { text: ' world' } }],
        '',
      ),
    ).toMatchObject([
      { role: 'assistant', content: 'hello world', isStreaming: true },
    ]);
  });
  // 【補足】Java 側の実データ（fixture）を使い、ライブイベント経路とトランスクリプト経路の
  // どちらからでも同じ 1 件のツール結果（tool_group）が復元されることを検証する。
  // callId は `<turn_id>:<item_id>` 形式で組み立てられる。
  it('recovers the same tool from real Java publication, snapshot and event responses', () => {
    // Exported by ManagedArtifactApiIntegrationTest after publication/receipt and SQL projection.
    // （この fixture は Java の ManagedArtifactApiIntegrationTest が、発行・受領と SQL 射影の後に書き出したもの）
    const live = javaFixture.events.flatMap((event) => {
      const projected = projectJavaAgentEvent(event as JavaAgentEvent);
      return projected ? [projected] : [];
    });
    const snapshot = javaFixture.transcript.items.flatMap((item) =>
      projectJavaAgentItem(item as JavaAgentItem),
    );
    const messages = managedEventsToMessages(live, '[truncated]');
    expect(messages).toEqual(managedEventsToMessages(snapshot, '[truncated]'));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: `${javaFixture.toolResult.result.turn_id}:${javaFixture.toolResult.result.item_id}`,
          toolName: 'run_shell_command',
          status: 'completed',
          rawOutput: 'abc',
          toolResult: javaFixture.toolResult.result,
        },
      ],
    });
    expect(
      javaFixture.toolResult.result.artifacts.map((entry) => entry.byte_length),
    ).toEqual([3, 0]);
  });

  // 【補足】キャンセルされたツール結果について、ライブの item.tool_result.updated と
  // 確定済みスナップショットのアイテムから同じ表示が得られ、status は 'failed'・
  // wasCancelled は true（UI ではキャンセルを失敗の一種として扱う）になることを検証する。
  it('renders the same canonical result from a live event and a settled snapshot', () => {
    const cancelled = { ...result, execution_status: 'cancelled' as const };
    const live = projectJavaAgentEvent({
      sequence: 4,
      eventId: 'event-4',
      sessionId: result.session_id,
      turnId: result.turn_id,
      itemId: result.item_id,
      type: 'item.tool_result.updated',
      createdAt: 40,
      terminal: false,
      data: {
        toolCallId: 'model-call',
        input: { command: 'echo test' },
        status: 'cancelled',
        result: cancelled,
      },
    });
    const snapshot = projectJavaAgentItem({
      itemId: result.item_id,
      sessionId: result.session_id,
      turnId: result.turn_id,
      type: 'tool_call',
      role: 'assistant',
      status: 'cancelled',
      content: [],
      attributes: {
        toolCallId: 'model-call',
        input: { command: 'echo test' },
        result: cancelled,
      },
      firstSequence: 4,
      lastSequence: 4,
      createdAt: 40,
      updatedAt: 40,
    });
    const liveMessages = managedEventsToMessages([live!], '[truncated]');
    expect(liveMessages).toEqual(
      managedEventsToMessages(snapshot, '[truncated]'),
    );
    expect(liveMessages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'turn-1:item-1',
          status: 'failed',
          wasCancelled: true,
          toolResult: cancelled,
          args: { command: 'echo test' },
        },
      ],
    });
  });

  it('rebuilds a durable user message prompt from its input_text parts', () => {
    // The durable user branch was only asserted on {id, type}: its prompt
    // must be rebuilt from every input_text part, in order.
    //
    // 日本語
    // 永続化されたユーザーメッセージの経路は、以前は {id, type} しか検証していなかった。
    // プロンプトはすべての input_text パートから、順序どおりに再構成されなければならない。
    // 【補足】output_text パートは無視される（ユーザー入力ではないため）。
    const projected = projectJavaAgentItem({
      itemId: 'user-1',
      sessionId: 's',
      turnId: 't',
      type: 'message',
      role: 'user',
      status: 'completed',
      content: [
        {
          partId: 'part-1',
          type: 'input_text',
          text: 'first',
          firstSequence: 1,
          lastSequence: 1,
        },
        {
          partId: 'part-2',
          type: 'output_text',
          text: 'ignored',
          firstSequence: 2,
          lastSequence: 2,
        },
        {
          partId: 'part-3',
          type: 'input_text',
          text: 'second',
          firstSequence: 3,
          lastSequence: 3,
        },
      ],
      attributes: {},
      firstSequence: 1,
      lastSequence: 3,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(projected).toHaveLength(1);
    expect(projected[0]).toEqual(
      expect.objectContaining({
        type: 'accepted',
        sessionId: 's',
        turnId: 't',
        assembledFromItem: true,
        data: expect.objectContaining({
          itemId: 'user-1',
          prompt: [
            { type: 'text', text: 'first' },
            { type: 'text', text: 'second' },
          ],
        }),
      }),
    );
  });

  // 【補足】status 'pending'（承認待ちなど未実行）のツールアイテムが、リロード後も
  // 'tool_requested'（要求済み・未開始）として再現されることを検証する。
  it('preserves pending tool state in a snapshot', () => {
    expect(
      projectJavaAgentItem({
        itemId: 'item-1',
        sessionId: 's',
        turnId: 't',
        type: 'tool_call',
        role: 'assistant',
        status: 'pending',
        content: [],
        attributes: {},
        firstSequence: 1,
        lastSequence: 1,
        createdAt: 1,
        updatedAt: 1,
      })[0]?.type,
    ).toBe('tool_requested');
  });

  it('replays a store-canonicalized pending tool as requested, not started', () => {
    // The store canonicalizes any unknown status to in_progress but keeps
    // the raw value in attributes.status; an approval-gated tool must not
    // come back as already running after a reload.
    //
    // 日本語
    // ストアは未知のステータスをすべて in_progress に正規化するが、生の値は attributes.status に残す。
    // 承認待ちのツールが、リロード後に「すでに実行中」として戻ってきてはならない。
    expect(
      projectJavaAgentItem({
        itemId: 'item-1',
        sessionId: 's',
        turnId: 't',
        type: 'tool_call',
        role: 'assistant',
        status: 'in_progress',
        content: [],
        attributes: { status: 'pending' },
        firstSequence: 1,
        lastSequence: 1,
        createdAt: 1,
        updatedAt: 1,
      })[0]?.type,
    ).toBe('tool_requested');
    // A genuinely running tool (no raw hint) still comes back as started.
    // 本当に実行中のツール（生の値のヒントが無い）は、従来どおり started として戻る。
    expect(
      projectJavaAgentItem({
        itemId: 'item-2',
        sessionId: 's',
        turnId: 't',
        type: 'tool_call',
        role: 'assistant',
        status: 'in_progress',
        content: [],
        attributes: {},
        firstSequence: 2,
        lastSequence: 2,
        createdAt: 2,
        updatedAt: 2,
      })[0]?.type,
    ).toBe('tool_started');
  });

  it('lets a settled canonical status outrank the raw hint', () => {
    // settleTurnItems rewrites item_status when the Turn ends without
    // touching attributes_json: a tool that was still pending at that
    // moment must replay by the canonical status, not its frozen hint.
    //
    // 日本語
    // settleTurnItems はターン終了時に attributes_json には触れずに item_status を書き換える。
    // そのとき pending のままだったツールは、凍結されたヒントではなく正規化済みステータスで再生されるべき。
    // 【補足】つまり「正規ステータスが終端（completed 等）ならそれが優先、in_progress のときだけ
    // attributes.status のヒントを見る」という優先順位を検証している。settleTurnItems は Java 側の処理。
    expect(
      projectJavaAgentItem({
        itemId: 'item-3',
        sessionId: 's',
        turnId: 't',
        type: 'tool_call',
        role: 'assistant',
        status: 'completed',
        content: [],
        attributes: { status: 'pending' },
        firstSequence: 3,
        lastSequence: 3,
        createdAt: 3,
        updatedAt: 3,
      })[0]?.type,
    ).toBe('tool_completed');
  });

  it('maps a stream.reconciled event to a stream_gap resynchronization', () => {
    // The Java side emits stream.reconciled on continuation retraction;
    // deleting this mapping once stayed invisible to every test.
    //
    // 日本語
    // Java 側は継続（continuation）の取り消し時に stream.reconciled を送出する。
    // 以前この対応付けを削除しても、どのテストも気付かなかった。
    // 【補足】'stream_gap' を受けた UI 側はストリームの抜けとみなして再同期（トランスクリプトの取り直し）を行う。
    expect(
      projectJavaAgentEvent({
        sequence: 9,
        eventId: 'evt_9',
        sessionId: 'session-1',
        turnId: 'turn-1',
        type: 'stream.reconciled',
        createdAt: '2026-09-18T00:00:00Z',
        data: {},
        terminal: false,
      }),
    ).toEqual(
      expect.objectContaining({
        id: 9,
        type: 'stream_gap',
        sessionId: 'session-1',
        turnId: 'turn-1',
      }),
    );
  });

  // 【補足】Java のイベント名（turn.accepted, item.tool_call.updated）が内部名（accepted,
  // tool_completed）に変換され、accepted では data.input が data.prompt にも複製されることを検証する。
  it('maps canonical events without exposing Java event names', () => {
    expect(
      projectJavaAgentEvent({
        sequence: 4,
        eventId: 'evt_4',
        sessionId: 'session-1',
        turnId: 'turn-1',
        type: 'turn.accepted',
        createdAt: '2026-09-18T00:00:00Z',
        data: { input: [{ type: 'text', text: 'hello' }] },
        terminal: false,
      }),
    ).toEqual(
      expect.objectContaining({
        id: 4,
        type: 'accepted',
        data: {
          input: [{ type: 'text', text: 'hello' }],
          prompt: [{ type: 'text', text: 'hello' }],
        },
      }),
    );

    expect(
      projectJavaAgentEvent({
        sequence: 5,
        eventId: 'evt_5',
        sessionId: 'session-1',
        turnId: 'turn-1',
        type: 'item.tool_call.updated',
        createdAt: 5,
        data: { status: 'completed', toolCallId: 'call-1' },
        terminal: false,
      })?.type,
    ).toBe('tool_completed');
  });

  // 【補足】承認（action）の更新はターンに属さない（turnId: null）。その場合でも捨てられず、
  // turnId を '' にそろえた 'action_updated' として射影されることを検証する。
  it('maps an approval update, which carries no Turn', () => {
    expect(
      projectJavaAgentEvent({
        sequence: 9,
        eventId: 'evt_9',
        sessionId: 'session-1',
        turnId: null,
        type: 'action.updated',
        createdAt: 9,
        data: { actionId: 'tool_approval_1', state: 'decided' },
        terminal: false,
      }),
    ).toEqual({
      id: 9,
      at: 9,
      type: 'action_updated',
      sessionId: 'session-1',
      turnId: '',
      data: { actionId: 'tool_approval_1', state: 'decided' },
    });
  });

  // 【補足】失敗したツール呼び出しが 'tool_completed' + failed: true になり、Java 側の別名フィールド
  // （callId / name）が内部名（toolCallId / toolName）に正規化されることを検証する。
  it('keeps failed tool status and identity in live events', () => {
    expect(
      projectJavaAgentEvent({
        sequence: 6,
        eventId: 'evt_6',
        sessionId: 'session-1',
        turnId: 'turn-1',
        type: 'item.tool_call.updated',
        createdAt: 6,
        terminal: false,
        data: { status: 'failed', callId: 'call-1', name: 'read_file' },
      }),
    ).toEqual(
      expect.objectContaining({
        type: 'tool_completed',
        data: expect.objectContaining({
          failed: true,
          toolCallId: 'call-1',
          toolName: 'read_file',
        }),
      }),
    );
  });

  // 【補足】永続化済みのアシスタントメッセージのパートは、細切れの差分ではなく
  // 全文を含む 1 件の assistant_delta として再構成される（id はパートの firstSequence）。
  it('projects a durable message part as one complete delta', () => {
    expect(
      projectJavaAgentItem({
        itemId: 'item-1',
        sessionId: 'session-1',
        turnId: 'turn-1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            partId: 'part-1',
            type: 'output_text',
            text: 'hello world',
            firstSequence: 2,
            lastSequence: 3,
          },
        ],
        attributes: {},
        firstSequence: 2,
        lastSequence: 4,
        createdAt: 20,
        updatedAt: 40,
      }),
    ).toEqual([
      expect.objectContaining({
        id: 2,
        type: 'assistant_delta',
        data: { itemId: 'item-1', text: 'hello world' },
      }),
    ]);
  });
});

// 【補足】以下 2 つは describe の外に置かれたトップレベルのテスト。
// 結果（result）を持たないまま中断されたツールについて、ライブ（tool_call 実行中 → turn.cancelled）と
// リロード後（status: cancelled のアイテム）のどちらでも「failed + wasCancelled」と表示されることを検証する。
it('reports cancellation consistently for live and restored result-less tools', () => {
  const live = [
    projectJavaAgentEvent({
      sequence: 1,
      eventId: 'e1',
      sessionId: 's',
      turnId: 't',
      itemId: 'i',
      type: 'item.tool_call.updated',
      createdAt: 100,
      terminal: false,
      data: {
        status: 'in_progress',
        toolCallId: 'call',
        toolName: 'run_shell_command',
      },
    })!,
    projectJavaAgentEvent({
      sequence: 2,
      eventId: 'e2',
      sessionId: 's',
      turnId: 't',
      type: 'turn.cancelled',
      createdAt: 200,
      terminal: true,
      data: {},
    })!,
  ];
  const snapshot = projectJavaAgentItem({
    itemId: 'i',
    sessionId: 's',
    turnId: 't',
    type: 'tool_call',
    role: 'assistant',
    status: 'cancelled',
    content: [],
    attributes: { toolCallId: 'call', toolName: 'run_shell_command' },
    firstSequence: 1,
    lastSequence: 2,
    createdAt: 100,
    updatedAt: 200,
  });
  const liveMessages = managedEventsToMessages(live, '[truncated]');
  const restoredMessages = managedEventsToMessages(snapshot, '[truncated]');
  expect(restoredMessages[0]).toMatchObject({
    tools: [{ status: 'failed', wasCancelled: true }],
  });
  expect(liveMessages[0]).toMatchObject({
    tools: [{ status: 'failed', wasCancelled: true }],
  });
});

// 【補足】todo_write ツールが確定させた Todo スナップショット（attributes.todoSnapshot、JSON 文字列）が、
// ライブイベントからもアイテム再生からも同じ内容で復元されることを検証する。
// さらに sourceSequence が古い（4 < 5）更新が後から届いても、新しいスナップショットを上書きしない
// （順序逆転への耐性）ことを確認している。getLatestSuccessfulTodos は utils/todos のヘルパー。
it('restores a committed Todo snapshot from live events and materialized Items', () => {
  const todos = [{ id: 'a', content: 'first', status: 'pending' }];
  const attributes = {
    kind: 'tool_call_update',
    toolCallId: 'call-1',
    name: 'todo_write',
    status: 'completed',
    sourceSequence: 5,
    itemId: 'todo-item',
    todoSnapshot: JSON.stringify(todos),
  };
  const live = projectJavaAgentEvent({
    sequence: 5,
    eventId: 'evt-5',
    sessionId: 's',
    turnId: 't',
    type: 'item.tool_call.updated',
    createdAt: 5,
    terminal: false,
    data: attributes,
  })!;
  const replay = projectJavaAgentItem({
    itemId: 'todo-item',
    sessionId: 's',
    turnId: 't',
    type: 'tool_call',
    role: 'assistant',
    status: 'completed',
    content: [],
    attributes,
    firstSequence: 5,
    lastSequence: 5,
    createdAt: 5,
    updatedAt: 5,
  });
  for (const events of [[live], replay]) {
    expect(
      getLatestSuccessfulTodos(managedEventsToMessages(events, '[truncated]')),
    ).toEqual(todos);
  }
  const stale = {
    ...live,
    id: 6,
    data: {
      ...attributes,
      toolName: 'todo_write',
      sourceSequence: 4,
      todoSnapshot: '[]',
    },
  };
  expect(
    getLatestSuccessfulTodos(
      managedEventsToMessages([live, stale], '[truncated]'),
    ),
  ).toEqual(todos);
});
