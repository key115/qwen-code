import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonEvent,
  DaemonSessionToolCalls,
} from '@qwen-code/sdk/daemon';
import transcriptPage from '../../trajectory/__fixtures__/transcript-page.json' with { type: 'json' };
import { loadTurnCalls } from './loadTurnCalls';

// 【補足】このファイルの役割: loadTurnCalls.ts の loadTurnCalls()（1 ターン分のツール呼び出し一覧を
// daemon から取得し、表示用の行データに変換する関数。TurnCallsPanel.tsx から呼ばれる）のテスト。
// readCalls（daemon API 呼び出し）を vi.fn() のモックや async 関数で差し替えて、
// ターンの境界判定・入れ子の深さ・所要時間（timing）の対応付け・エラー伝播を検証する。
// `with { type: 'json' }` は JSON ファイルを ES モジュールとして import するための import 属性。
// transcript-page.json は実際に記録されたトランスクリプトのフィクスチャ。

// 【補足】以下はテスト用イベントの生成ヘルパー:
// - response(): daemon の getSessionToolCalls 応答（DaemonSessionToolCalls）を組み立てる
// - user(): ユーザー発話イベント。_meta の sourceRecordIds でターンの起点（record ID）を表す。
//   source を付けると割り込みメッセージ（mid_turn_message_injected）や定期実行（cron）を模倣できる
// - tool(): 完了済みのツール呼び出しイベント。parentToolCallId で親子（入れ子）関係を作れる

const recordedEvents = transcriptPage.events as unknown as DaemonEvent[];
const recordId = 'd18a3a3b-0648-4dfb-a6c9-b4ea9e9fc6b1';

function response(
  events: DaemonEvent[],
  turnId = recordId,
): DaemonSessionToolCalls {
  return { v: 1, sessionId: 'session', turnId, events };
}

function user(id: string, source?: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: id },
      _meta: {
        ...(source ? { source } : {}),
        qwenTranscript: { sourceRecordIds: [id], segmentId: `${id}:0` },
        'qwen.session.recordId': id,
      },
    },
  };
}

function tool(id: string, parentToolCallId?: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'tool_call',
      toolCallId: id,
      status: 'completed',
      title: 'ReadFile: file.txt',
      rawInput: { file_path: 'file.txt' },
      _meta: {
        toolName: 'read_file',
        ...(parentToolCallId ? { parentToolCallId } : {}),
      },
    },
  };
}

describe('loadTurnCalls', () => {
  // 【補足】実記録のイベント列の後ろに次のターン（user('next') と別ツール）を足しても、
  // (1) readCalls は引数なしで 1 回だけ呼ばれる、(2) 選択ターンの 2 件だけが返る、
  // (3) 完了状態・所要時間・ツール結果が正しく対応付けられる、ことを検証する。
  it('reads the complete turn once and pairs completion and timing without mixing the next turn', async () => {
    const readCalls = vi
      .fn()
      .mockResolvedValue(
        response([...recordedEvents, user('next'), tool('other-turn')]),
      );
    const rows = await loadTurnCalls(readCalls, recordId);
    expect(readCalls.mock.calls).toEqual([[]]);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.block.status)).toEqual([
      'completed',
      'completed',
    ]);
    expect(rows.map((row) => row.timing?.durationMs)).toEqual([35, 20]);
    expect(rows.map((row) => row.toolStatus)).toEqual(['success', 'success']);
  });

  // 【補足】_meta.timing で明示された開始時刻（startedAt）と所要時間が、SDK の解析と
  // 軌跡（trajectory）への変換を経てもそのまま行データに残ることを確認する。
  it('preserves an explicit per-call start through SDK parsing and trajectory projection', async () => {
    const rows = await loadTurnCalls(
      async () =>
        response(
          [
            user('selected'),
            tool('call'),
            {
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '' },
                _meta: {
                  timing: {
                    kind: 'tool',
                    callId: 'call',
                    startedAt: 1_750_000_000_000,
                    durationMs: 4000,
                  },
                },
              },
            },
          ],
          'selected',
        ),
      'selected',
    );
    expect(rows[0]?.timing).toEqual({
      startedAt: 1_750_000_000_000,
      durationMs: 4000,
    });
  });

  // 【補足】ターン途中に割り込んだユーザーメッセージ（mid_turn_message_injected）は新しいターンの開始と
  // みなさず、その後のツール呼び出しも同じターンに含めること、子ツールの深さが 1 になること、
  // timing 情報が無ければ勝手に作らない（undefined のまま）ことを検証する。次のターンのツールは除外される。
  it('retains calls after injected user messages and retains child depth without inventing timing', async () => {
    const readCalls = vi
      .fn()
      .mockResolvedValue(
        response(
          [
            user('selected'),
            tool('parent'),
            user('injected', 'mid_turn_message_injected'),
            tool('child', 'parent'),
            user('next'),
            tool('excluded'),
          ],
          'selected',
        ),
      );
    const rows = await loadTurnCalls(readCalls, 'selected');
    expect(rows.map((row) => [row.block.toolCallId, row.depth])).toEqual([
      ['parent', 0],
      ['child', 1],
    ]);
    expect(rows.every((row) => row.timing === undefined)).toBe(true);
  });

  // 【補足】定期実行（cron）由来のプロンプトが起点となるターンでも、その起点を見つけて
  // ツール呼び出しを読み込めることを確認する。
  it('loads a scheduled prompt whose anchor is a cron source block', async () => {
    const readCalls = vi
      .fn()
      .mockResolvedValue(
        response(
          [
            user('scheduled-record', 'cron'),
            tool('scheduled-call'),
            user('next'),
            tool('next-call'),
          ],
          'scheduled-record',
        ),
      );
    const rows = await loadTurnCalls(readCalls, 'scheduled-record');
    expect(rows.map((row) => row.block.toolCallId)).toEqual(['scheduled-call']);
    expect(readCalls.mock.calls).toEqual([[]]);
  });

  // 【補足】起点となるユーザー発話が応答に見つからない場合、空の結果を返すのではなくエラーにすることを確認する
  // （空表示だと「ツール呼び出しが無かった」と誤解させるため）。
  it('rejects a missing anchor instead of returning an empty turn', async () => {
    await expect(
      loadTurnCalls(
        async () => response([user('different')], 'selected'),
        'selected',
      ),
    ).rejects.toThrow('Turn not found');
  });

  // 【補足】応答の turnId が要求したターンと異なる場合はエラーにすることを確認する。
  it('rejects a response for another turn', async () => {
    await expect(
      loadTurnCalls(
        async () => response([user('selected')], 'different'),
        'selected',
      ),
    ).rejects.toThrow('Tool calls belong to another turn');
  });

  // 【補足】daemon 側の失敗（再生サイズ上限超過など）は握りつぶさずにそのまま reject として伝播し、
  // リトライもしない（呼び出しは 1 回）ことを確認する。
  it('propagates API replay and size-limit failures instead of displaying an empty turn', async () => {
    const readCalls = vi
      .fn()
      .mockRejectedValue(new Error('Turn exceeds replay size limit'));
    await expect(loadTurnCalls(readCalls, 'selected')).rejects.toThrow(
      'Turn exceeds replay size limit',
    );
    expect(readCalls).toHaveBeenCalledTimes(1);
  });

  // 【補足】以前はページ単位で取得していた名残の回帰テスト。300 件のツール呼び出しを含む応答でも
  // 1 回の呼び出しで全件をそのまま返す（途中で切り捨てない）ことを確認する。
  it('keeps a complete response larger than the former page size', async () => {
    const calls = Array.from({ length: 300 }, (_, index) =>
      tool(`call-${index}`),
    );
    const readCalls = vi
      .fn()
      .mockResolvedValue(response([user('selected'), ...calls], 'selected'));
    const rows = await loadTurnCalls(readCalls, 'selected');
    expect(rows.map((row) => row.block.toolCallId)).toEqual(
      calls.map((_, index) => `call-${index}`),
    );
    expect(readCalls.mock.calls).toEqual([[]]);
  });
});

// 【補足】親→子→孫の 3 段の入れ子で深さが 0/1/2 になること、所要時間 0 ms が「値なし」と混同されず
// 0 のまま保持されることを確認する（0 は falsy なので `||` 等で誤って捨てやすい値）。
it('retains full nesting depth and zero durations in historical calls', async () => {
  const events = [
    user('selected'),
    tool('parent'),
    tool('child', 'parent'),
    tool('grandchild', 'child'),
  ];
  events.push({
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: {
          kind: 'tool',
          callId: 'parent',
          toolName: 'read_file',
          durationMs: 0,
          startedAt: 1000,
          toolStatus: 'success',
        },
      },
    },
  });
  const rows = await loadTurnCalls(
    async () => response(events, 'selected'),
    'selected',
  );
  expect(rows.map((row) => row.depth)).toEqual([0, 1, 2]);
  expect(rows[0].timing).toMatchObject({ durationMs: 0, startedAt: 1000 });
});
