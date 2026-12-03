/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as acp from '@agentclientprotocol/sdk';
import {
  CoreToolCallStatus as Status,
  InMemoryToolCallSnapshotStore,
  Kind,
  type ToolCall,
} from '@qwen-code/core';
import { AcpToolCallPublisher } from './toolCallPublisher.js';
import { projectToolCall } from './toolProjection.js';

// 【補足】このファイルの役割: toolCallPublisher.ts の AcpToolCallPublisher のユニットテスト。
// このクラスは 1 ターン中のツール呼び出しの進行を ACP の session/update 通知（tool_call = 宣言 /
// tool_call_update = 状態・結果の更新）として IDE へ送る。情報源が 2 つあり、
//   (a) Core のツールスケジューラーの状態スナップショット（InMemoryToolCallSnapshotStore で再現）
//   (b) acpSessionHost からの declare()（宣言）/ result()（SDK 結果）呼び出し
// のどちらから先に届いても、重複なく・逆戻りなく・正しい順序で通知されることが検証の中心。
// ACP の状態の流れ: pending（宣言）→ in_progress（実行中）→ completed / failed（終端）。

// 【補足】テスト用の ToolCall（Core のスケジューラーが持つツール呼び出し状態）を作るヘルパー。
// request.message_id='turn' はこのターンの呼び出しであることを示す。response には出力 "<id> output" と
// エラーオブジェクトを常に入れておき、status と isError（ツールは成功したが結果が意味的にエラー）で挙動を切り替える。
function call(
  id: string,
  status: Status,
  name = 'test_tool',
  isError = false,
): ToolCall {
  return {
    status,
    request: {
      callId: id,
      name,
      args: {},
      prompt_id: 'prompt',
      message_id: 'turn',
    },
    tool: { kind: Kind.Other },
    response: {
      callId: id,
      responseParts: [{ text: `${id} output` }],
      error: new Error('execution failed'),
      isError,
    },
  } as ToolCall;
}

// 【補足】作った publisher を記録し、各テスト後に必ず dispose()（スナップショット購読の解除）する。
// splice(0) は配列を空にしつつ全要素を取り出す書き方。
const publishers: AcpToolCallPublisher[] = [];
afterEach(() => {
  for (const publisher of publishers.splice(0)) publisher.dispose();
});

// 【補足】共通セットアップ。スコープ 'scheduler'・ターン 'turn' を購読する publisher を作り、次を返す:
//   publish(...calls): スナップショットストアに状態を発行する（スケジューラーの状態変化を再現）。
//   updates(): send（IDE への送信）に渡された通知を、呼ばれた順に配列で取り出す。
// terminal=true はクライアントが端末出力の埋め込み表示に対応している場合を表す。
// send は既定で即座に成功するモック。テストによっては遅延・失敗する send を渡す。
function setup(
  terminal = false,
  send = vi
    .fn<(update: acp.SessionUpdate) => Promise<void>>()
    .mockResolvedValue(undefined),
) {
  const snapshots = new InMemoryToolCallSnapshotStore();
  const publisher = new AcpToolCallPublisher(
    snapshots,
    'scheduler',
    'turn',
    terminal,
    send,
  );
  publishers.push(publisher);
  const publish = (...toolCalls: ToolCall[]) =>
    snapshots.publishToolCallSnapshot({ toolCallScopeId: 'scheduler', toolCalls });
  const updates = () => send.mock.calls.map(([update]) => update);
  return { snapshots, publisher, publish, send, updates };
}

// 【補足】declare() に渡す「ツール呼び出しの宣言」（pending 状態の tool_call 通知）を toolProjection で作る。
function declaration(id: string, name = 'test_tool') {
  return projectToolCall({
    toolCallId: id,
    name,
    input: {},
    status: 'pending',
  });
}

describe('AcpToolCallPublisher', () => {
  // 【補足】Scheduled（予定）や AwaitingApproval（承認待ち）の間は pending のまま追加通知を出さず（宣言の 1 件だけ）、
  // Executing になったら in_progress を 1 回だけ送る（同じ状態のスナップショットが 2 回来ても重複しない）。
  // 出力がまだ無くても実行開始は通知されること。
  it('keeps waiting tools pending and reports execution once, even without output', async () => {
    const { publisher, publish, updates } = setup();
    await publisher.declare(declaration('tool'), 'test_tool');
    publish(call('tool', Status.Scheduled));
    publish(call('tool', Status.AwaitingApproval));
    await publisher.flush();
    expect(updates()).toHaveLength(1);
    publish(call('tool', Status.Executing));
    publish(call('tool', Status.Executing));
    await publisher.flush();
    expect(updates()).toHaveLength(2);
    expect(updates()[1]).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool',
      status: 'in_progress',
    });
  });

  // 【補足】並列実行中、遅いツール（slow）が終わるのを待たずに、先に終わったツール（fast）の completed を送ること。
  // 宣言が無くてもスナップショットから pending → in_progress → completed を補って送る。
  // その後に遅れて届いた declare() / result() は既に送った内容と同じなので、追加の通知を出さない（件数 5 のまま）。
  it('publishes a fast tool result while another tool is still running', async () => {
    const { publisher, publish, updates } = setup();
    publish(call('slow', Status.Executing), call('fast', Status.Executing));
    publish(call('slow', Status.Executing), call('fast', Status.Success));
    await publisher.flush();
    expect(updates()).toEqual([
      expect.objectContaining({ toolCallId: 'slow', status: 'pending' }),
      expect.objectContaining({ toolCallId: 'slow', status: 'in_progress' }),
      expect.objectContaining({ toolCallId: 'fast', status: 'pending' }),
      expect.objectContaining({ toolCallId: 'fast', status: 'in_progress' }),
      expect.objectContaining({
        toolCallId: 'fast',
        status: 'completed',
        rawOutput: 'fast output',
      }),
    ]);
    // The assistant and SDK results can arrive after physical completion.
    // 実際の処理が終わった後に、アシスタントと SDK の結果が届く場合がある。
    await publisher.declare(declaration('fast'), 'test_tool');
    await publisher.result({ toolCallId: 'fast', content: 'fast output' });
    publish(call('slow', Status.Executing), call('fast', Status.Success));
    await publisher.flush();
    expect(updates()).toHaveLength(5);
  });

  // 【補足】Error（実行エラー）・Cancelled（取消）・Success だが isError=true（意味的なエラー）のいずれも
  // ACP では failed として送ること。また終端状態を送った後は、古い Executing スナップショットや
  // 遅れて届いた「成功」結果で状態を書き戻さない（通知は 2 件のまま）。
  it.each([
    [Status.Error, false],
    [Status.Cancelled, false],
    [Status.Success, true],
  ])('projects %s (semantic error: %s) as failed', async (status, isError) => {
    const { publisher, publish, updates } = setup();
    publish(call('tool', status, 'test_tool', isError));
    await publisher.flush();
    expect(updates()).toHaveLength(2);
    expect(updates()[1]).toMatchObject({
      toolCallId: 'tool',
      status: 'failed',
    });
    publish(call('tool', Status.Executing));
    await publisher.result({ toolCallId: 'tool', content: 'late success' });
    await publisher.flush();
    expect(updates()).toHaveLength(2);
  });

  // 【補足】権限確認（request_permission）を送ったツールは、その要求自体が IDE への「宣言」を兼ねるので、
  // 別途 tool_call（pending）を送らない。ただし利用者が拒否して Cancelled になったら、
  // tool_call_update で failed を送って IDE 上の表示を終わらせる。
  it('uses request_permission as the declaration and still reports rejection', async () => {
    const { publisher, publish, updates } = setup();
    publisher.permissionRequested('tool', 'test_tool');
    publish(call('tool', Status.AwaitingApproval));
    await publisher.flush();
    expect(updates()).toEqual([]);
    publish(call('tool', Status.Cancelled));
    await publisher.flush();
    expect(updates()).toEqual([
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        status: 'failed',
      }),
    ]);
  });

  // 【補足】シェル系ツール（Bash / PowerShell）でクライアントが端末表示に対応している場合、通知は 4 件:
  //   pending → in_progress → 端末出力（_meta.terminal_output）→ completed（_meta.terminal_exit で終了コード 0）。
  // 同じ結果やスナップショットが再度届いても、端末出力や終了通知を繰り返さない。
  it.each(['Bash', 'PowerShell'])(
    'does not repeat terminal output or exit for %s',
    async (name) => {
      const { publisher, publish, updates } = setup(true);
      publish(call('tool', Status.Executing, name));
      publish(call('tool', Status.Success, name));
      await publisher.flush();
      await publisher.result({
        toolCallId: 'tool',
        name,
        content: 'tool output',
      });
      publish(call('tool', Status.Success, name));
      await publisher.flush();
      expect(updates()).toHaveLength(4);
      expect(updates()[2]).toMatchObject({
        _meta: { terminal_output: { data: 'tool output' } },
      });
      expect(updates()[3]).toMatchObject({
        status: 'completed',
        _meta: { terminal_exit: { exit_code: 0 } },
      });
    },
  );

  // 【補足】スナップショットで completed を送った後、SDK の result() がより詳しい出力（enriched output）を持ってきたら、
  // status を含まない更新（rawOutput だけ）を 1 回送る。その後の古いスナップショットで出力を元に戻したり、
  // 同じ result で重複送信したりしない。
  it('allows SDK result enrichment without another terminal transition or stale snapshot overwrite', async () => {
    const { publisher, publish, updates } = setup();
    publish(call('tool', Status.Success));
    await publisher.flush();
    await publisher.result({ toolCallId: 'tool', content: 'enriched output' });
    publish(call('tool', Status.Success));
    await publisher.result({ toolCallId: 'tool', content: 'enriched output' });
    expect(updates()).toHaveLength(3);
    expect(updates()[2]).toMatchObject({ rawOutput: 'enriched output' });
    expect(updates()[2]).not.toHaveProperty('status');
  });

  // 【補足】画像を返すツール（例: MCP のスクリーンショット）。スナップショット段階では画像のバイト列（base64）を
  // 通知に含めず（巨大なデータを早期に送らない）、テキスト部分だけで completed を送る。
  // 後から届く SDK の最終結果（アップロード済み URL、または失敗時・カスタムプロバイダー用の base64）は
  // rawOutput の更新として送られる。また、元の ToolCall の responseParts から画像データを削除していない
  // （送信用に投影するだけで、元データは書き換えない）ことも確認する。
  it.each(['url', 'base64'] as const)(
    'omits eager image bytes and preserves the later %s result',
    async (sourceType) => {
      const { publisher, publish, updates } = setup();
      const completed = call(
        'image',
        Status.Success,
        'mcp__screenshots__capture',
      );
      if (completed.status !== Status.Success)
        throw new Error('Expected success');
      completed.response.responseParts = [
        { text: 'Screenshot captured' },
        { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
      ];
      publish(completed);
      await publisher.flush();
      expect(updates()[1]).toMatchObject({
        status: 'completed',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Screenshot captured' },
          },
        ],
        rawOutput: [{ type: 'text', text: 'Screenshot captured' }],
      });
      expect(JSON.stringify(updates())).not.toContain('aW1hZ2U=');
      // Uploaded URLs and the existing upload-failure/custom-provider fallback
      // both remain available through the final SDK result.
      // アップロードした URL も、アップロード失敗時やカスタムプロバイダー用の
      // 従来の代替経路も、最終的な SDK の結果で利用できる。
      const content = [
        { type: 'text', text: 'Screenshot captured' },
        {
          type: 'image',
          source:
            sourceType === 'url'
              ? { type: 'url', url: 'https://example.test/screenshot.png' }
              : { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
        },
      ];
      await publisher.result({ toolCallId: 'image', content });
      expect(updates()[2]).toMatchObject({ rawOutput: content });
      expect(updates()[2]).not.toHaveProperty('status');
      publish(completed);
      await publisher.result({ toolCallId: 'image', content });
      expect(updates()).toHaveLength(3);
      expect(completed.response.responseParts[1]).toHaveProperty(
        'inlineData.data',
        'aW1hZ2U=',
      );
    },
  );

  // 【補足】画像だけの結果でも completed は送る。テキストが無いので content は空配列になり、
  // 【推測】「[]」のような文字列を表示内容として描画しないことを意図している。画像バイトも通知に含まれないこと。
  it('publishes completion for an image-only result without rendering an empty array', async () => {
    const { publisher, publish, updates } = setup();
    const completed = call(
      'image',
      Status.Success,
      'mcp__screenshots__capture',
    );
    if (completed.status !== Status.Success)
      throw new Error('Expected success');
    completed.response.responseParts = [
      { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
    ];
    publish(completed);
    await publisher.flush();
    expect(updates()[1]).toMatchObject({ status: 'completed', content: [] });
    expect(JSON.stringify(updates())).not.toContain('aW1hZ2U=');
  });

  // 【補足】スナップショットが一度も届かない場合でも、declare() と result() だけで結果を送れること
  // （isError: true なら failed）。スナップショットはあくまで補助の情報源という位置付け。
  it('retains the SDK result fallback when no execution snapshot is available', async () => {
    const { publisher, updates } = setup();
    await publisher.declare(declaration('tool'), 'test_tool');
    await publisher.result({
      toolCallId: 'tool',
      content: 'fallback',
      isError: true,
    });
    expect(updates()[1]).toMatchObject({
      status: 'failed',
      rawOutput: 'fallback',
    });
  });

  // 【補足】無視すべきスナップショット: 別スコープ（サブエージェントのスケジューラー）、別ターン（message_id が違う）、
  // dispose() 後に届いたもの。dispose 直前に発行されたもの（queued）も、送信前に破棄されれば送らない。
  // 他のターンやサブエージェントのツールが、今の prompt の表示に混ざるのを防ぐため。
  it('ignores other schedulers, old turns and snapshots after disposal', async () => {
    const { snapshots, publisher, publish, updates } = setup();
    snapshots.publishToolCallSnapshot({
      toolCallScopeId: 'subagent',
      toolCalls: [call('tool', Status.Executing)],
    });
    const old = call('old', Status.Success);
    old.request.message_id = 'old-turn';
    publish(old);
    await publisher.flush();
    expect(updates()).toEqual([]);
    publish(call('queued', Status.Executing));
    publisher.dispose();
    publish(call('later', Status.Executing));
    await publisher.flush();
    expect(updates()).toEqual([]);
  });

  // 【補足】送信は Promise チェーンで直列化されている。1 件目（宣言）の送信が完了しない間に dispose() されたら、
  // 待ち行列にある 2 件目（in_progress）は送らないこと（送信済みは 1 件のまま）。
  // release を外から呼べるようにして、送信完了のタイミングをテストで制御している。
  it('does not send a queued update after disposal during an in-flight declaration', async () => {
    let release!: () => void;
    const send = vi
      .fn<(update: acp.SessionUpdate) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
    const { publisher, publish, updates } = setup(false, send);
    publish(call('tool', Status.Executing));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    publisher.dispose();
    release();
    await publisher.flush();
    expect(updates()).toHaveLength(1);
  });

  // 【補足】スナップショット購読のコールバック内で起きた送信失敗（接続切断など）は、その場では投げられないが、
  // 握りつぶさずにターン終了時の flush() でエラーとして表面化させること。
  it('surfaces asynchronous transport failures when the turn flushes', async () => {
    const send = vi
      .fn<(update: acp.SessionUpdate) => Promise<void>>()
      .mockRejectedValue(new Error('connection closed'));
    const { publisher, publish } = setup(false, send);
    publish(call('tool', Status.Executing));
    await expect(publisher.flush()).rejects.toThrow('connection closed');
  });
});
