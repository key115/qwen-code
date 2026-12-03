import { describe, expect, it } from 'vitest';
import type { ManagedAgentSessionEvent } from './managed-agent-provider';
import {
  createManagedMessageProjector,
  managedEventsToMessages,
  mergeManagedEvents,
} from './managed-session-messages';
import { result } from './managed-tool-result.test-fixtures';

// 【補足】このファイルの役割: managed-session-messages.ts のテスト。
// サーバーから届く Managed セッションのイベント列（ManagedAgentSessionEvent[]）を、
// チャット画面（MessageList）用の Message[] に変換する処理を検証する。
// - mergeManagedEvents: 既存イベントと新着イベントの結合（id 順・重複排除・追記チェーンの「エポック」管理）
// - managedEventsToMessages: 全件を一括変換する状態を持たない版
// - createManagedMessageProjector: 追記分だけを差分処理する版（use-managed-chat-controller.ts、
//   ManagedSessionsPage.tsx から使われる）。差分処理が一括変換と同じ結果になることが重要な観点。
// 他に、ターン（Turn）境界の扱い、ツール呼び出しの状態遷移（pending → in_progress → completed/failed）、
// 実行時間（startTime/endTime）の決め方、サーバー確定のツール結果（tool_result_updated）の検証を確認する。

// 【補足】テスト用イベントを作るヘルパー。at（発生時刻）は id × 100 になるので、
// 期待値の startTime/endTime（例: 200, 400）は「何番目のイベントか」を表す。
// tool_ で始まる型には既定の itemId 'item-1' を補う（data 側で上書き可能）。turnId の既定は 'p1'。
function event(
  id: number,
  type: ManagedAgentSessionEvent['type'],
  data?: Record<string, unknown>,
  turnId = 'p1',
): ManagedAgentSessionEvent {
  return {
    id,
    at: id * 100,
    type,
    sessionId: 's1',
    turnId,
    data: type.startsWith('tool_') ? { itemId: 'item-1', ...data } : data,
  };
}

// 【補足】イベント → メッセージ変換（射影、projection）全般のテスト群。
describe('Managed transcript projection', () => {
  it.each([
    // 【補足】同じイベント id（10）を持つ別アイテム（itemId 違い）を itemPages=true で結合すると、
    // 両方が残り、itemId の UTF-8 バイト順（サーバーの SQL と同じ順序）で並ぶことを検証する。
    // 例: 'Z'(0x5A) < 'z'(0x7A)、U+E000（UTF-8 で EE..）< U+1F600 絵文字（F0..）。
    // 最後のケースは JS の文字列比較（UTF-16 単位では絵文字のサロゲート D83D が先）と結果が逆になる。
    // itemPages を省略した場合は id だけで重複排除され、後から来た second だけが残ることも確認する。
    ['A', 'B', 'AB'],
    ['B', 'A', 'AB'],
    ['z', 'Z', 'Zz'],
    ['\u{1f600}', '\ue000', '\ue000\u{1f600}'],
  ])(
    'keeps distinct Item identities in SQL order for %s then %s',
    (left, right, expected) => {
      const first = {
        ...event(10, 'assistant_delta', { itemId: left, text: left }),
        assembledFromItem: true,
      };
      const second = {
        ...event(10, 'assistant_delta', { itemId: right, text: right }),
        assembledFromItem: true,
      };
      const merged = mergeManagedEvents([first], [second], true);
      expect(merged).toHaveLength(2);
      expect(managedEventsToMessages(merged)).toEqual([
        expect.objectContaining({ role: 'assistant', content: expected }),
      ]);
      expect(mergeManagedEvents([first], [second])).toEqual([second]);
    },
  );
  // 【補足】toolCallId（モデルが付けた呼び出し ID）が同じでも itemId が違えば別ツールとして扱い、
  // callId は「ターン ID:アイテム ID」になることを検証する。toolCallId で同一視すると
  // 2 つのツールの開始・終了時刻が混ざってしまうため。
  it('keeps distinct Items separate even when their tool call id matches', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_started', {
          itemId: 'first',
          toolCallId: 'shared',
          toolName: 'read_file',
        }),
        event(2, 'tool_started', {
          itemId: 'second',
          toolCallId: 'shared',
          toolName: 'read_file',
        }),
        event(3, 'tool_completed', { itemId: 'second', toolCallId: 'shared' }),
        event(4, 'tool_completed', { itemId: 'first', toolCallId: 'shared' }),
      ],
      '[truncated]',
    );
    const tools = messages.flatMap((message) =>
      message.role === 'tool_group' ? message.tools : [],
    );
    expect(tools).toMatchObject([
      {
        callId: 'p1:first',
        toolCallId: 'shared',
        status: 'completed',
        startTime: 100,
        endTime: 400,
      },
      {
        callId: 'p1:second',
        toolCallId: 'shared',
        status: 'completed',
        startTime: 200,
        endTime: 300,
      },
    ]);
  });

  // 【補足】再生（replay）されたテスト部分の at が古い時刻（200）でも、ターン完了後の最後の
  // アシスタントメッセージの timestamp は完了イベントの時刻（600）になり、ストリーミングが止まることを検証する。
  // ターン全体の所要時間表示が短く（誤って）計算されないようにするため。
  it('retains completed Turn duration when replayed text parts share their Item creation time', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ text: 'check' }] }),
        event(2, 'assistant_delta', { text: 'Starting' }),
        event(3, 'tool_started', {
          toolCallId: 'call',
          toolName: 'run_shell_command',
        }),
        event(4, 'tool_completed', { toolCallId: 'call' }),
        { ...event(5, 'assistant_delta', { text: 'Finished' }), at: 200 },
        event(6, 'completed', {}),
      ],
      '[truncated]',
    );
    expect(messages[0].timestamp).toBe(100);
    expect(messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Finished',
      timestamp: 600,
      isStreaming: false,
    });
  });

  // 【補足】同じツールの tool_started が繰り返し届いても開始時刻は最初（200）のまま保たれ、
  // ツールの前後のアシスタント発言は別メッセージ（assistant / tool_group / assistant）に分かれることを検証する。
  it('keeps the original tool clock through repeated progress and separates commentary', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'assistant_delta', { text: 'Starting' }),
        event(2, 'tool_started', {
          toolCallId: 'call',
          toolName: 'run_shell_command',
        }),
        event(3, 'tool_started', {
          toolCallId: 'call',
          toolName: 'run_shell_command',
        }),
        event(4, 'tool_completed', { toolCallId: 'call' }),
        event(5, 'assistant_delta', { text: 'Finished' }),
      ],
      '[truncated]',
    );
    expect(messages.map((message) => message.role)).toEqual([
      'assistant',
      'tool_group',
      'assistant',
    ]);
    expect(messages[1]).toMatchObject({
      tools: [{ startTime: 200, endTime: 400, status: 'completed' }],
    });
  });
  // 【補足】tool_completed で完全な出力を受け取った後、プレビューの無い／短い抜粋だけの確定結果
  // （tool_result_updated）が来ても、表示用の rawOutput を短い方で上書きしないことを検証する。
  it('preserves existing output when a result has no preview or a shorter excerpt', () => {
    const source = { ...result, session_id: 's1', turn_id: 'p1' };
    const output = 'complete output';
    for (const preview of [undefined, { text: 'partial', truncated: true }]) {
      const messages = managedEventsToMessages(
        [
          event(1, 'tool_completed', { toolCallId: 'call', output }),
          event(2, 'tool_result_updated', {
            itemId: 'item-1',
            toolCallId: 'call',
            result: { ...source, preview },
          }),
        ],
        '[truncated]',
      );
      expect(messages[0]).toMatchObject({ tools: [{ rawOutput: output }] });
    }
  });

  // 【補足】確定結果の抜粋（preview）しか無い場合は切り詰めラベルを付けて表示し、
  // 後から完全な出力（tool_completed）が届いたらそちらに置き換わることを検証する。
  it('marks a result-only excerpt as truncated and accepts later complete output', () => {
    const source = {
      ...result,
      session_id: 's1',
      turn_id: 'p1',
      preview: { text: 'partial', truncated: true },
    };
    const update = event(1, 'tool_result_updated', {
      itemId: 'item-1',
      toolCallId: 'call',
      result: source,
    });
    expect(managedEventsToMessages([update], '[truncated]')[0]).toMatchObject({
      tools: [{ rawOutput: 'partial\n[truncated]' }],
    });
    expect(
      managedEventsToMessages(
        [
          update,
          event(2, 'tool_completed', {
            toolCallId: 'call',
            output: 'complete output',
          }),
        ],
        '[truncated]',
      )[0],
    ).toMatchObject({ tools: [{ rawOutput: 'complete output' }] });
  });

  // 【補足】p1 のツール結果が p2（次のターン）のストリーミング中に遅れて届いても、
  // p1 のツールグループに紐づき、p2 の応答（'Working now'）を途中で確定・分割しないことを検証する。
  it('attaches a late result to its original turn without settling a new response', () => {
    const source = { ...result, session_id: 's1', turn_id: 'p1' };
    const events = [
      event(1, 'accepted', { prompt: [{ type: 'text', text: 'First' }] }),
      event(2, 'tool_completed', {
        toolCallId: 'call',
        toolName: 'run_shell_command',
      }),
      event(3, 'completed'),
      event(
        4,
        'accepted',
        { prompt: [{ type: 'text', text: 'Second' }] },
        'p2',
      ),
      event(5, 'assistant_delta', { text: 'Working' }, 'p2'),
      event(6, 'tool_result_updated', {
        itemId: 'item-1',
        toolCallId: 'call',
        result: source,
      }),
      event(7, 'assistant_delta', { text: ' now' }, 'p2'),
    ];
    const messages = managedEventsToMessages(events, 'truncated');
    expect(messages).toHaveLength(4);
    expect(messages[1]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'p1:item-1', toolResult: source }],
    });
    expect(messages[3]).toMatchObject({
      role: 'assistant',
      content: 'Working now',
      isStreaming: true,
    });
  });

  // 【補足】tool_result_updated だけで初めて現れたツールも元のターン（p1）の位置に置かれること、
  // および projection_revision が古い（2 → 1）結果は無視されることを検証する。
  // サーバーからの再送で古い状態に巻き戻らないようにするため。
  it('places a result-only tool in its original turn and ignores older projection revisions', () => {
    const source = {
      ...result,
      session_id: 's1',
      turn_id: 'p1',
      projection_revision: 2,
    };
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'First' }] }),
        event(2, 'completed'),
        event(
          3,
          'accepted',
          { prompt: [{ type: 'text', text: 'Second' }] },
          'p2',
        ),
        event(4, 'tool_result_updated', { itemId: 'item-1', result: source }),
        event(5, 'tool_result_updated', {
          itemId: 'item-1',
          result: {
            ...source,
            projection_revision: 1,
            execution_status: 'error',
          },
        }),
      ],
      'truncated',
    );
    expect(messages).toHaveLength(3);
    expect(messages[1]).toMatchObject({
      role: 'tool_group',
      tools: [{ status: 'completed', toolResult: source }],
    });
    expect(messages[2]).toMatchObject({ role: 'user', content: 'Second' });
  });
  // 【補足】ユーザーのプロンプトに含まれるインライン画像（base64）が、ユーザーメッセージの images に残ることを検証する。
  it('preserves inline images admitted through the Managed API in user history', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', {
          prompt: [
            { type: 'text', text: 'Inspect this' },
            { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
          ],
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      role: 'user',
      content: 'Inspect this',
      images: [{ mimeType: 'image/png', data: 'aW1hZ2U=' }],
    });
  });

  // 【補足】重複するイベント（id 3, 4）を含むページを結合しても重複せず、別ターンの応答は 1 つに
  // まとめられないこと、メッセージ ID が一意であること（React の key に使われる）を検証する。
  it('deduplicates replay and preserves distinct turns without merging their answers', () => {
    const events = [
      event(1, 'accepted', { prompt: [{ type: 'text', text: 'First' }] }),
      event(2, 'assistant_delta', { text: 'Hello ' }),
      event(3, 'assistant_delta', { text: 'world' }),
      event(4, 'completed'),
      event(5, 'accepted', { prompt: [{ type: 'text', text: 'Again' }] }, 'p2'),
      event(6, 'assistant_delta', { text: 'Second' }, 'p2'),
    ];
    const merged = mergeManagedEvents(events.slice(0, 4), events.slice(2));
    const messages = managedEventsToMessages(merged, '[truncated]');
    expect(messages).toMatchObject([
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'Hello world', isStreaming: false },
      { role: 'user', content: 'Again' },
      { role: 'assistant', content: 'Second', isStreaming: true },
    ]);
    expect(new Set(messages.map((message) => message.id)).size).toBe(4);
  });

  // 【補足】新着分がすべて既存より新しい場合は単純連結の高速経路を通り、既存イベントのオブジェクトが
  // 同一参照のまま再利用されることを検証する（`===` で比較）。
  it('appends a strictly-newer tail while preserving existing event identity', () => {
    const base = [
      event(1, 'accepted'),
      event(2, 'assistant_delta'),
      event(3, 'assistant_delta'),
    ];
    const merged = mergeManagedEvents(base, [
      event(4, 'assistant_delta'),
      event(5, 'completed'),
    ]);
    expect(merged.map((item) => item.id)).toEqual([1, 2, 3, 4, 5]);
    expect(
      merged.slice(0, 3).every((item, index) => item === base[index]),
    ).toBe(true);
  });

  // 【補足】mergeManagedEvents で作った追記チェーン（同じエポック）なら、プロジェクターは新着分だけを
  // 処理し、既存イベントの data を読み直さないことを検証する。
  // data をゲッター（get data()）にして読み取り回数（priorReads）を数えるのがポイント。
  it('folds only newly appended event payloads on a proven chain', () => {
    let priorReads = 0;
    const prior = {
      ...event(1, 'assistant_delta', { text: 'A' }),
      get data() {
        priorReads += 1;
        return { text: 'A' };
      },
    };
    const initial = mergeManagedEvents([], [prior]);
    const projector = createManagedMessageProjector();
    expect(projector(initial, '[truncated]')).toMatchObject([
      { role: 'assistant', content: 'A' },
    ]);
    priorReads = 0;

    const appended = mergeManagedEvents(initial, [
      event(2, 'assistant_delta', { text: 'B' }),
    ]);
    expect(projector(appended, '[truncated]')).toMatchObject([
      { role: 'assistant', content: 'AB' },
    ]);
    expect(priorReads).toBe(0);
  });

  it('rebuilds when a later raw array carries no epoch token', () => {
    // use-managed-session stores a full transcript snapshot's events array
    // directly (it never passed through mergeManagedEvents), so two
    // consecutive reads are two unregistered arrays of equal length. The
    // projector must treat the second as unproven continuity and rebuild
    // rather than reuse the first projection.
    //
    // 日本語
    // use-managed-session はトランスクリプト全体のスナップショットのイベント配列を直接保存する
    // （mergeManagedEvents を通らない）ため、連続する 2 回の読み込みは、同じ長さの未登録配列 2 つになる。
    // プロジェクターは 2 つ目を「連続性が証明されていない」ものとして扱い、最初の射影を再利用せず
    // 作り直さなければならない。
    // 【補足】同じ長さの配列でも、エポックが無ければ差分処理を行わず全件再変換されることを検証する。
    const firstRead = [event(1, 'assistant_delta', { text: 'A' })];
    const secondRead = [event(1, 'assistant_delta', { text: 'B' })];
    const projector = createManagedMessageProjector();
    expect(projector(firstRead, '[truncated]')).toMatchObject([
      { role: 'assistant', content: 'A' },
    ]);
    expect(projector(secondRead, '[truncated]')).toMatchObject([
      { role: 'assistant', content: 'B' },
    ]);
  });

  // 【補足】同じ root から分岐した 2 つの追記ブランチ（長さは同じ）を順に渡したとき、
  // 2 つ目を 1 つ目の続きとみなさず作り直すことを検証する。carryManagedEventEpoch が
  // 旧配列からエポックを外すので、2 つ目の分岐は新しいエポックになり差分処理されない。
  it('rebuilds a sibling append branch instead of reusing the first branch', () => {
    const root = mergeManagedEvents(
      [],
      [event(1, 'accepted', { prompt: [{ text: 'prompt' }] })],
    );
    const firstBranch = mergeManagedEvents(root, [
      event(2, 'assistant_delta', { text: 'first branch' }),
    ]);
    const secondBranch = mergeManagedEvents(root, [
      event(3, 'assistant_delta', { text: 'second branch' }),
    ]);
    expect(firstBranch).toHaveLength(secondBranch.length);

    const projector = createManagedMessageProjector();
    expect(projector(firstBranch, '[truncated]')).toMatchObject([
      { role: 'user', content: 'prompt' },
      { role: 'assistant', content: 'first branch' },
    ]);
    const second = projector(secondBranch, '[truncated]');
    expect(second).toEqual(
      managedEventsToMessages(secondBranch, '[truncated]'),
    );
    expect(second).toMatchObject([
      { role: 'user', content: 'prompt' },
      { role: 'assistant', content: 'second branch' },
    ]);
  });

  // 【補足】差分処理で内部状態を書き換えても、前回返したスナップショット（before）のオブジェクトは
  // 変化しないことを検証する。React は参照の変化で再描画を判断するため、古いオブジェクトを
  // 書き換えると描画漏れや不整合の原因になる。
  it('does not mutate an earlier assistant or tool snapshot after append', () => {
    const projector = createManagedMessageProjector();
    let events = mergeManagedEvents(
      [],
      [
        event(1, 'tool_requested', {
          toolCallId: 'call',
          toolName: 'run_shell_command',
        }),
      ],
    );
    const before = projector(events, '[truncated]');
    if (before[0]?.role !== 'tool_group')
      throw new Error('expected a tool group snapshot');
    const beforeTool = before[0].tools[0]!;
    expect(beforeTool).toMatchObject({ status: 'pending' });

    events = mergeManagedEvents(events, [
      event(2, 'tool_started', {
        toolCallId: 'call',
        toolName: 'run_shell_command',
      }),
    ]);
    const after = projector(events, '[truncated]');
    if (after[0]?.role !== 'tool_group')
      throw new Error('expected a tool group snapshot');
    const afterTool = after[0].tools[0]!;
    expect(afterTool).toMatchObject({ status: 'in_progress', startTime: 200 });
    expect(before[0]).not.toBe(after[0]);
    expect(beforeTool).not.toBe(afterTool);
    expect(beforeTool).toMatchObject({ status: 'pending' });
  });

  // 【補足】追記チェーンが崩れる 4 パターン（スナップショット差し替え・既存 id の上書き・
  // 古い id の前置・切り詰めラベル（言語）の変更）で、差分処理の結果が一括変換と一致することを検証する。
  it('rebuilds after replacement, overlap, prepend, or label changes', () => {
    const sharedLast = event(2, 'completed');
    const initial = mergeManagedEvents(
      [],
      [event(1, 'assistant_delta', { text: 'old' }), sharedLast],
    );
    const projector = createManagedMessageProjector();
    projector(initial, '[truncated]');

    // The first and last IDs remain the same and the last event object is
    // reused, but the raw snapshot is a new chain before its tail arrives.
    // 先頭と末尾の ID は同じで末尾のイベントオブジェクトも再利用されているが、
    // 生のスナップショットは末尾が届く前の新しいチェーンである（エポックが異なるので作り直す必要がある）。
    const snapshot = [event(1, 'assistant_delta', { text: 'new' }), sharedLast];
    const appended = mergeManagedEvents(snapshot, [
      event(3, 'assistant_delta', { text: 'tail' }),
    ]);
    expect(projector(appended, '[truncated]')).toEqual(
      managedEventsToMessages(appended, '[truncated]'),
    );

    const overwritten = mergeManagedEvents(appended, [
      event(1, 'assistant_delta', { text: 'replacement' }),
    ]);
    expect(projector(overwritten, '[truncated]')).toEqual(
      managedEventsToMessages(overwritten, '[truncated]'),
    );

    const prepended = mergeManagedEvents(overwritten, [
      event(0, 'accepted', { prompt: [{ text: 'Earlier' }] }, 'p0'),
    ]);
    expect(projector(prepended, '[truncated]')).toEqual(
      managedEventsToMessages(prepended, '[truncated]'),
    );

    const labelEvents = mergeManagedEvents(
      [],
      [
        event(1, 'tool_started', {
          toolCallId: 'call',
          toolName: 'run_shell_command',
          input: 'partial input',
          truncated: true,
        }),
      ],
    );
    projector(labelEvents, 'old label');
    const relabeled = projector(labelEvents, 'new label');
    expect(relabeled).toEqual(
      managedEventsToMessages(labelEvents, 'new label'),
    );
    expect(relabeled[0]).toMatchObject({
      tools: [{ args: { input: 'partial input\nnew label' } }],
    });
  });

  // 【補足】新着分が既存と重なる・順序が乱れている場合は、低速経路で id 順に並べ直し、
  // 同じ id は新着側（text: 'newer'）を優先して重複排除することを検証する。
  it('still reorders and deduplicates an overlapping or disordered tail', () => {
    const merged = mergeManagedEvents(
      [event(1, 'accepted'), event(3, 'assistant_delta')],
      [
        event(3, 'assistant_delta', { text: 'newer' }),
        event(2, 'assistant_delta'),
        event(4, 'completed'),
      ],
    );
    expect(merged.map((item) => item.id)).toEqual([1, 2, 3, 4]);
    expect(merged[2]?.data).toEqual({ text: 'newer' });
  });

  // 【補足】新着が空なら現在の配列の内容をそのまま返すこと（空配列同士も含む）。
  it('returns the current events unchanged for an empty incoming page', () => {
    expect(
      mergeManagedEvents([event(1, 'accepted'), event(2, 'completed')], []).map(
        (item) => item.id,
      ),
    ).toEqual([1, 2]);
    expect(mergeManagedEvents([], []).map((item) => item.id)).toEqual([]);
  });

  // 【補足】現在が空のとき、最初のストリームイベントが単純に追加されること。
  it('appends the first stream event onto an empty current list', () => {
    expect(
      mergeManagedEvents([], [event(1, 'accepted')]).map((item) => item.id),
    ).toEqual([1]);
  });

  // 【補足】新着ページが既存より新しくても内部で順序が乱れていれば（5, 3）、並べ替えられること。
  it('sorts an incoming page that is newer but internally disordered', () => {
    expect(
      mergeManagedEvents(
        [event(1, 'accepted')],
        [event(5, 'assistant_delta'), event(3, 'assistant_delta')],
      ).map((item) => item.id),
    ).toEqual([1, 3, 5]);
  });

  // 【補足】境界の id（3）が重複した場合、新着側のイベントが採用されること。
  it('deduplicates an equal boundary id in favour of the incoming event', () => {
    const merged = mergeManagedEvents(
      [event(1, 'accepted'), event(3, 'assistant_delta')],
      [event(3, 'assistant_delta', { text: 'newer' }), event(4, 'completed')],
    );
    expect(merged.map((item) => item.id)).toEqual([1, 3, 4]);
    expect(merged[1]?.data).toEqual({ text: 'newer' });
  });

  // 【補足】承認（action_updated、turnId が空）イベントがストリーミング中のターンに割り込んでも、
  // アシスタント応答が 2 つに分割されず 'Asking first' のまま続くことを検証する。
  it('keeps approval updates out of the Turn being streamed', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Edit it' }] }),
        event(2, 'assistant_delta', { text: 'Asking ' }),
        event(3, 'action_updated', { actionId: 'a1', state: 'requested' }, ''),
        event(4, 'assistant_delta', { text: 'first' }),
      ],
      '[truncated]',
    );
    expect(messages).toMatchObject([
      { role: 'user', content: 'Edit it' },
      { role: 'assistant', content: 'Asking first', isStreaming: true },
    ]);
    expect(messages).toHaveLength(2);
  });

  // 【補足】ツールの状態遷移を検証する: tool_requested → pending（引数表示あり）、
  // tool_started → in_progress（開始時刻 200）、tool_completed → completed（終了時刻 300）。
  // truncated: true の出力には切り詰めラベルが改行付きで付与される。
  it('shows requested tools as pending until tool_started and renders bounded results', () => {
    const request = event(1, 'tool_requested', {
      toolCallId: 'call',
      toolName: 'read_file',
      input: { path: 'README.md' },
    });
    expect(managedEventsToMessages([request], '[truncated]')[0]).toMatchObject({
      tools: [{ status: 'pending', args: { path: 'README.md' } }],
    });
    const started = event(2, 'tool_started', {
      toolCallId: 'call',
      toolName: 'read_file',
    });
    expect(
      managedEventsToMessages([request, started], '[truncated]')[0],
    ).toMatchObject({ tools: [{ status: 'in_progress', startTime: 200 }] });
    const done = event(3, 'tool_completed', {
      toolCallId: 'call',
      toolName: 'read_file',
      output: 'contents',
      truncated: true,
    });
    expect(
      managedEventsToMessages([request, started, done], '[truncated]')[0],
    ).toMatchObject({
      tools: [
        {
          status: 'completed',
          rawOutput: 'contents\n[truncated]',
          endTime: 300,
        },
      ],
    });
  });

  // 【補足】完了済みの応答の後に runtime_failed が来ても応答は確定のまま（isStreaming: false）であること、
  // また cancelled でターンが取り消されると、未完了ツールは failed かつ wasCancelled になることを検証する。
  it('settles cancellation and keeps late Runtime failure separate from a completed answer', () => {
    const events = [
      event(1, 'assistant_delta', { text: 'Done' }),
      event(2, 'completed'),
      event(3, 'runtime_failed', { message: 'Warmup failed' }),
    ];
    expect(managedEventsToMessages(events, '[truncated]')).toMatchObject([
      { role: 'assistant', content: 'Done', isStreaming: false },
    ]);
    expect(
      managedEventsToMessages(
        [
          event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
          event(2, 'cancelled'),
        ],
        '[truncated]',
      )[0],
    ).toMatchObject({ tools: [{ status: 'failed', wasCancelled: true }] });
  });

  // 【補足】ツール入力（引数）がサーバー側で切り詰められている場合、結果が届く前から入力表示に
  // 切り詰めラベルが付くことを検証する。
  it('marks a truncated input summary before a tool result exists', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_started', {
          toolCallId: 'c',
          toolName: 'run',
          input: 'partial input',
          truncated: true,
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [
        {
          status: 'in_progress',
          args: { input: 'partial input\n[truncated]' },
        },
      ],
    });
  });

  it.each([
    // 【補足】古いターン（p1）の制御イベントが新しいターン（p2）のデルタの間に挟まっても、
    // p2 のストリーミング応答が分割されないこと（'AB' のまま）を各イベント種別で検証する。
    'runtime_starting',
    'runtime_ready',
    'runtime_released',
    'runtime_failed',
    'stream_gap',
    'cancelling',
  ] as const)(
    'does not split the streamed answer on a stale-Turn %s',
    (type) => {
      // The server appends an old Turn's control event above the new Turn's
      // deltas; only consumed types may settle the Turn boundary.
      // サーバーは古いターンの制御イベントを新しいターンのデルタより後ろに追記することがある。
      // ターン境界を確定できるのは、処理対象として消費される種別のイベントだけである。
      const messages = managedEventsToMessages(
        [
          event(
            1,
            'accepted',
            { prompt: [{ type: 'text', text: 'Go' }] },
            'p2',
          ),
          event(2, 'assistant_delta', { text: 'A' }, 'p2'),
          event(3, type, { message: 'old control event' }, 'p1'),
          event(4, 'assistant_delta', { text: 'B' }, 'p2'),
        ],
        '[truncated]',
      );
      expect(messages).toMatchObject([
        { role: 'user', content: 'Go' },
        { role: 'assistant', content: 'AB', isStreaming: true },
      ]);
      expect(messages).toHaveLength(2);
    },
  );

  // 【補足】実行中のターンで runtime_failed が来たら、その時点までのストリーミング応答を確定
  // （isStreaming: false）させることを検証する（スピナーが回り続けないようにする）。
  it('settles the streamed tail when the active Turn reports a Runtime failure', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Go' }] }),
        event(2, 'assistant_delta', { text: 'A' }),
        event(3, 'runtime_failed', { message: 'warmup died' }),
      ],
      '[truncated]',
    );
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'A',
      isStreaming: false,
    });
  });

  // 【補足】実行中のターンの runtime_failed で、未完了（pending）のツールが failed 表示になることを検証する。
  it('fails pending tools when the active Turn reports a Runtime failure', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({ tools: [{ status: 'failed' }] });
  });

  // 【補足】診断的な失敗（runtime_failed）で一旦 failed になったツールが、その後再開して確定結果を得た場合、
  // completed になり、開始は再開時刻（300）、終了は結果イベントの時刻（400）になることを検証する。
  it('stamps the result-supplied end time on a diagnostic-failed tool that recovers', () => {
    // environment.failed is a non-fatal diagnostic: the Turn keeps running
    // and the tool recovers, so its end is the result's own timestamp.
    // environment.failed は致命的でない診断情報である: ターンは継続し、ツールも回復するので、
    // ツールの終了時刻は結果自身のタイムスタンプになる。
    const source = { ...result, session_id: 's1', turn_id: 'p1' };
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
        event(3, 'tool_started', { toolCallId: 'c', toolName: 'run' }),
        event(4, 'tool_result_updated', {
          itemId: 'item-1',
          toolCallId: 'c',
          result: source,
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'completed', startTime: 300, endTime: 400 }],
    });
  });

  // 【補足】診断で failed になったツールは、その後ターンが取り消されると wasCancelled（取り消し扱い）に
  // 付け替えられることを検証する（まだ確定結果が無いため）。
  it('re-marks a diagnostic-failed tool when the Turn is cancelled afterwards', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
        event(3, 'cancelled'),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', wasCancelled: true }],
    });
  });

  it('stamps the Turn end on a diagnostic-failed tool that never reported', () => {
    // The diagnostic only floors the end; the terminal Turn event moves it
    // to the Turn's own end, so the duration cannot grow with the clock.
    // 診断は終了時刻の下限を与えるだけで、ターンの終端イベントがそれをターン自身の終了時刻へ移す。
    // そのため所要時間が時計の進みとともに伸び続けることはない。
    // 【補足】ここでは completed（400）がツールの終了時刻になることを確認している。
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'tool_started', { toolCallId: 'c', toolName: 'run' }),
        event(3, 'runtime_failed', { message: 'warmup died' }),
        event(4, 'completed'),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', startTime: 200, endTime: 400 }],
    });
  });

  // 【補足】ターンが終わらないままの場合、診断イベントの時刻（300）を終了時刻として固定し、
  // 経過時間表示が際限なく増えないことを検証する。
  it('bounds a diagnostic-failed tool at the diagnostic when the Turn never ends', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'tool_started', { toolCallId: 'c', toolName: 'run' }),
        event(3, 'runtime_failed', { message: 'warmup died' }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', startTime: 200, endTime: 300 }],
    });
  });

  it('keeps the completion end time when a later result re-delivers the call', () => {
    // The projector emits tool_completed and tool_result_updated as
    // independent server events: the completion's authoritative end must
    // survive the later result.
    // プロジェクター（サーバー側）は tool_completed と tool_result_updated を独立したイベントとして送る:
    // 完了イベントが示す正式な終了時刻は、後から届く結果によって上書きされてはならない。
    const source = { ...result, session_id: 's1', turn_id: 'p1' };
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'tool_completed', { toolCallId: 'c', output: 'done' }),
        event(3, 'tool_result_updated', {
          itemId: 'item-1',
          toolCallId: 'c',
          result: source,
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'completed', endTime: 200, toolResult: source }],
    });
  });

  // 【補足】同じターンで診断（runtime_failed）が 2 回来ても、終了時刻は最初の診断時刻（300）のままであること。
  it('keeps the first diagnostic end time when a second one lands on the same Turn', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'tool_started', { toolCallId: 'c', toolName: 'run' }),
        event(3, 'runtime_failed', { message: 'warmup died' }),
        event(4, 'runtime_failed', { message: 'warmup died again' }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', startTime: 200, endTime: 300 }],
    });
  });

  it('lifts the diagnostic end-time floor when the same tool resumes', () => {
    // The Turn keeps streaming after the non-fatal diagnostic: a tool that
    // starts again must tick against now, not render an end before its own
    // start.
    // 致命的でない診断の後もターンはストリーミングを続ける: 再び開始したツールは
    // 現在時刻に対して経過時間を刻むべきで、自身の開始より前の終了時刻を表示してはならない。
    // 【補足】endTime が undefined（実行中）に戻ることを確認している。
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
        event(3, 'tool_started', { toolCallId: 'c', toolName: 'run' }),
      ],
      '[truncated]',
    );
    expect(messages).toHaveLength(1);
    const group = messages[0];
    const tool = group?.role === 'tool_group' ? group.tools[0] : undefined;
    expect(tool).toMatchObject({ status: 'in_progress', startTime: 300 });
    expect(tool?.endTime).toBeUndefined();
  });

  it('keeps an authoritatively failed tool failed when the Turn is cancelled afterwards', () => {
    // tool_completed already resolved the failure: the diagnostic booking
    // is retired, so the Turn's cancellation cannot relabel it.
    // tool_completed が既に失敗を確定させている: 診断による記録（booking）は破棄済みなので、
    // ターンの取り消しでラベル（wasCancelled）が付け替えられることはない。
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
        event(3, 'tool_completed', {
          toolCallId: 'c',
          failed: true,
          cancelled: false,
          output: 'boom exit 1',
        }),
        event(4, 'cancelled'),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [
        {
          status: 'failed',
          wasCancelled: false,
          endTime: 300,
          rawOutput: 'boom exit 1',
        },
      ],
    });
  });

  // 【補足】確定結果（tool_result_updated）が error の場合も同様に、後のターン取り消しで
  // wasCancelled に変わらず、終了時刻も結果の時刻（300）のままであることを検証する。
  it('keeps an error result authoritative when the Turn is cancelled afterwards', () => {
    const source = {
      ...result,
      session_id: 's1',
      turn_id: 'p1',
      execution_status: 'error',
    };
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }),
        event(2, 'runtime_failed', { message: 'warmup died' }),
        event(3, 'tool_result_updated', {
          itemId: 'item-1',
          toolCallId: 'c',
          result: source,
        }),
        event(4, 'cancelled'),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', wasCancelled: false, endTime: 300 }],
    });
  });

  it('does not re-mark a tool when a different Turn is cancelled', () => {
    // The diagnostic books the p1 tool under p2 (the Turn it arrived on);
    // the authoritative completion retires the booking, so p2's
    // cancellation cannot reach back into p1.
    // 診断は p1 のツールを、それが届いたターンである p2 の下に記録する。正式な完了でその記録は
    // 破棄されるので、p2 の取り消しが p1 に遡って影響することはない。
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_requested', { toolCallId: 'c', toolName: 'run' }, 'p1'),
        event(
          2,
          'accepted',
          { prompt: [{ type: 'text', text: 'Next' }] },
          'p2',
        ),
        event(3, 'runtime_failed', { message: 'warmup died' }, 'p2'),
        event(5, 'tool_completed', { toolCallId: 'c', failed: true }, 'p1'),
        event(6, 'cancelled', undefined, 'p2'),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ status: 'failed', wasCancelled: false, endTime: 500 }],
    });
  });

  it('does not split the streamed answer when the active Turn reports a Runtime failure', () => {
    // environment.failed is a non-fatal diagnostic; the Turn keeps streaming.
    // environment.failed は致命的でない診断であり、ターンはストリーミングを続ける。
    // 【補足】runtime_failed の後に届いたデルタ 'B' も同じ応答に連結されることを検証する。
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Go' }] }),
        event(2, 'assistant_delta', { text: 'A' }),
        event(3, 'runtime_failed', { message: 'warmup died' }),
        event(4, 'assistant_delta', { text: 'B' }),
      ],
      '[truncated]',
    );
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'AB',
      isStreaming: true,
    });
  });

  // 【補足】ターンの failed イベントは、エラー表示（role: system, variant: error）のメッセージになること。
  it('renders the failed event message as an error bubble', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'accepted', { prompt: [{ type: 'text', text: 'Go' }] }),
        event(2, 'failed', { message: 'boom' }),
      ],
      '[truncated]',
    );
    expect(messages[1]).toMatchObject({
      role: 'system',
      variant: 'error',
      content: 'boom',
    });
  });

  // 【補足】連続する思考（assistant_thought）デルタが 1 つの thinking メッセージに連結されること。
  it('coalesces two assistant_thought deltas into one thinking message', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'assistant_thought', { text: 'plan ' }),
        event(2, 'assistant_thought', { text: 'step' }),
      ],
      '[truncated]',
    );
    expect(messages).toMatchObject([
      { role: 'thinking', content: 'plan step', isStreaming: true },
    ]);
    expect(messages).toHaveLength(1);
  });

  // 【補足】tool_completed の failed: true フラグからツールが failed 状態になること。
  it('marks a failed tool completed from its failed flag', () => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_started', { toolCallId: 'c' }),
        event(2, 'tool_completed', { toolCallId: 'c', failed: true }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({ tools: [{ status: 'failed' }] });
  });
});

// 【補足】同じターン内で「発言 → ツール結果 → 発言」の順にイベントが来たとき、
// メッセージもその順（assistant / tool_group / assistant）に並ぶことを検証する。
// ここでは at = id とするローカル版の event ヘルパーを使っている（外側の event を隠す）。
it('preserves the order of assistant / current-turn result / assistant', () => {
  const event = (
    id: number,
    type: ManagedAgentSessionEvent['type'],
    data: unknown,
  ): ManagedAgentSessionEvent => ({
    id,
    at: id,
    type,
    sessionId: 's1',
    turnId: 'p1',
    data,
  });
  const messages = managedEventsToMessages(
    [
      event(1, 'assistant_delta', { text: 'Before' }),
      event(2, 'tool_result_updated', {
        itemId: 'item-1',
        result: {
          ...result,
          session_id: 's1',
          turn_id: 'p1',
          artifacts: result.artifacts.map((a) => ({ ...a, session_id: 's1' })),
        },
      }),
      event(3, 'assistant_delta', { text: 'After' }),
    ],
    '[truncated]',
  );
  expect(messages.map(({ role }) => role)).toEqual([
    'assistant',
    'tool_group',
    'assistant',
  ]);
  expect(messages[0]).toMatchObject({ content: 'Before' });
  expect(messages[2]).toMatchObject({ content: 'After' });
});

// 【補足】確定結果の識別子・状態が不正な各パターン（id が数値や空文字、別セッション／別ターン／別アイテム、
// projection_revision が 0・小数・安全な整数の範囲外、未知の execution_status、artifacts がオブジェクト）
// をすべて拒否し、toolResult として採用しないことを検証する。サーバー応答を信用しすぎない防御的検証。
it('rejects every documented malformed result identity/status arm', () => {
  const source = { ...result, session_id: 's1', turn_id: 'p1' };
  const invalid = [
    { id: 1 },
    { id: '' },
    { session_id: 'foreign' },
    { turn_id: 'foreign' },
    { item_id: 'foreign' },
    { projection_revision: 0 },
    { projection_revision: 1.5 },
    { projection_revision: 9007199254740992 },
    { execution_status: 'unknown' },
    { execution_status: ['success'] },
    { execution_status: ['cancelled'] },
    { artifacts: {} },
  ];
  for (const change of invalid) {
    const messages = managedEventsToMessages(
      [
        {
          id: 1,
          at: 1,
          type: 'tool_result_updated',
          sessionId: 's1',
          turnId: 'p1',
          data: { itemId: 'item-1', result: { ...source, ...change } },
        },
      ],
      '[truncated]',
    );
    expect(
      messages
        .flatMap((message) => ('tools' in message ? (message.tools ?? []) : []))
        .map((tool) => tool.toolResult)
        .filter(Boolean),
    ).toEqual([]);
  }
});

it.each([undefined, null, '', 1, ['item-1'], {}])(
  // 【補足】itemId が不正（未定義・null・空文字・数値・配列・オブジェクト）なら、toolCallId で代用せず
  // イベント自体を無視する（メッセージが 0 件）ことを検証する。%j は値を JSON 表記でテスト名に埋め込む書式。
  'rejects matching malformed Item identities %j instead of using the call ID',
  (itemId) => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_result_updated', {
          itemId,
          toolCallId: 'call',
          result: {
            ...result,
            session_id: 's1',
            turn_id: 'p1',
            item_id: itemId,
          },
        }),
      ],
      '[truncated]',
    );
    expect(messages).toEqual([]);
  },
);

it.each([undefined, null, '', 1, ['committed'], {}, 'purged'])(
  // 【補足】delivery_status が仕様外の値なら確定結果として採用しない（toolResult が undefined）こと。
  'rejects an unknown delivery status %j',
  (delivery_status) => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_result_updated', {
          itemId: 'item-1',
          result: {
            ...result,
            session_id: 's1',
            turn_id: 'p1',
            delivery_status,
          },
        }),
      ],
      '[truncated]',
    );
    expect(
      messages[0].role === 'tool_group' && messages[0].tools[0].toolResult,
    ).toBeUndefined();
  },
);

it.each(['pending', 'committed', 'blocked'])(
  // 【補足】仕様にある delivery_status（pending / committed / blocked）は受け入れること。
  'accepts the documented delivery status %s',
  (delivery_status) => {
    const source = {
      ...result,
      session_id: 's1',
      turn_id: 'p1',
      delivery_status,
    };
    const messages = managedEventsToMessages(
      [event(1, 'tool_result_updated', { itemId: 'item-1', result: source })],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({ tools: [{ toolResult: source }] });
  },
);

it.each([true, false, 'yes', 1, {}, null, undefined])(
  // 【補足】preview.truncated が厳密に true（boolean）の場合だけ切り詰めラベルを付けること。
  // 'yes' や 1 のような truthy な値で誤って付かないことを確認する。
  'marks a preview as truncated only for boolean true: %j',
  (truncated) => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_result_updated', {
          itemId: 'item-1',
          result: {
            ...result,
            session_id: 's1',
            turn_id: 'p1',
            preview: { text: 'abc', truncated },
          },
        }),
      ],
      '[truncated]',
    );
    expect(messages[0]).toMatchObject({
      tools: [{ rawOutput: truncated === true ? 'abc\n[truncated]' : 'abc' }],
    });
  },
);

it.each([{}, 'abc', { truncated: true }, { text: 1 }])(
  // 【補足】preview の形が不正（text が無い・文字列でない等）なら出力表示（rawOutput）には使わないが、
  // 結果自体（toolResult）は保持されることを検証する。
  'ignores malformed preview text %j',
  (preview) => {
    const messages = managedEventsToMessages(
      [
        event(1, 'tool_result_updated', {
          itemId: 'item-1',
          result: { ...result, session_id: 's1', turn_id: 'p1', preview },
        }),
      ],
      '[truncated]',
    );
    const tools = messages.flatMap((message) =>
      'tools' in message ? (message.tools ?? []) : [],
    );
    expect(tools).toHaveLength(1);
    expect(tools[0].rawOutput).toBeUndefined();
    expect(tools[0].toolResult).toBeDefined();
  },
);
