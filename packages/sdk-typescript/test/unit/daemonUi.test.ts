/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK の「daemon UI 層」（packages/sdk-typescript/src/daemon/ui/）の
// 単体テストをまとめた大きなファイル。daemon（`qwen serve` のサーバープロセス）から SSE で届く
// 生イベント（ワイヤ形式の DaemonEvent）が、UI に表示されるまでの全段階を検証する。
//   1. normalizer.ts の normalizeDaemonEvent(): 生イベント → 型付き UI イベント（DaemonUiEvent）の配列
//   2. transcript.ts の reduceDaemonTranscriptEvents(): UI イベント列 → 会話履歴ブロック
//      （DaemonTranscriptState.blocks。user / assistant / thought / tool / shell / permission 等）
//   3. store.ts の createDaemonTranscriptStore(): 2 を包んだ購読可能な外部ストア
//   4. toolPreview.ts / render.ts / terminal.ts: ツール表示プレビュー、Markdown/HTML/平文/端末文字列への変換
//   5. conformance.ts: 外部 UI アダプター向けの適合性（conformance）テスト枠組み
// これらは Web Shell（packages/web-shell/client/daemon/session/DaemonSessionProvider.tsx）や
// CLI の attach コマンド（packages/cli/src/commands/attach.ts）が使う公開 API なので、
// ここでの期待値は「SDK 利用者に約束している契約（contract）」そのものと考えてよい。
// テスト名にある "wenshao review" "R5" "PR-A" などは、どのレビュー指摘・PR で追加された回帰テストかを示す目印。
// テストの基本形は「normalizeDaemonEvent({ v: 1, type, data }) で生イベントを UI イベントにし、
// reduceDaemonTranscriptEvents(state, events) で状態に畳み込み、blocks の中身を toMatchObject で確認する」。
import { describe, expect, it, vi } from 'vitest';
import { parseQwenAgentMessageMeta } from '../../src/daemon/session-agents.js';
import {
  appendLocalUserTranscriptMessage,
  createDaemonToolPreview,
  createDaemonToolResultPreview,
  createDaemonTranscriptState,
  createDaemonTranscriptStore,
  daemonBlockToMarkdown,
  daemonBlockToPlainText,
  daemonUiEventToTerminalText,
  estimateDaemonTranscriptBlockBytes,
  extractTranscriptTiming,
  getOutputText,
  isDaemonRewindUserBlock,
  isDaemonUiSensitiveKey,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  sanitizeTerminalText,
  selectPendingPermissionBlocks,
  selectTranscriptBlocksOrderedByEventId,
} from '../../src/daemon/ui/index.js';
import type {
  DaemonTranscriptBlock,
  DaemonTranscriptState,
  DaemonUiEvent,
} from '../../src/daemon/ui/index.js';

// 【補足】メインのテスト群: 正規化（normalizer）とトランスクリプト reducer の基本動作。
// ストリーミングされたテキストの結合、ツールブロックの更新、使用量（usage）の集計、
// メモリ保護のためのブロック削除（trim/eviction）、秘密情報の伏せ字化などを幅広く検証する。
describe('daemon UI normalizer and transcript reducer', () => {
  // 【補足】sub_session_task_changed イベントが、どの呼び出し元セッション（caller）のサブセッションタスクが
  // 変わったのかを sessionId 付きで UI イベントに載せることを確認する。
  it('names the caller whose sent sub-session task changed', () => {
    expect(
      normalizeDaemonEvent({
        id: 7,
        v: 1,
        type: 'sub_session_task_changed',
        data: { sessionId: 'caller-1' },
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'session.sub_session_task.changed',
        sessionId: 'caller-1',
      }),
    ]);
  });

  // 【補足】config_option_update（設定オプション変更）は会話の中身でも進捗でもない状態メタデータなので、
  // UI イベントを 1 つも生成しない（空配列）ことを確認する。チャット欄に余計な行が出ないようにするため。
  it('treats config option updates as state metadata rather than chat or progress', () => {
    expect(
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session',
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [{ id: 'workflow_mode', currentValue: 'on' }],
          },
        },
      }),
    ).toEqual([]);
  });

  // 【補足】ツールブロックがどのプロンプト（promptId）に属するかという「所有権」が、
  // バイト予算超過による削除（eviction）や、後から別 promptId 付きで来た更新、
  // ジャーナルだけからのリプレイ（replay）を経ても最初の値のまま保たれることを確認する。
  // 所有権が変わると、UI がツールを別のターンに表示してしまう。
  it('retains tool prompt ownership after byte eviction and journal-only replay', () => {
    const event = {
      v: 1 as const,
      type: 'session_update' as const,
      promptId: 'active-prompt',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'retained-call',
          status: 'in_progress',
          rawInput: { command: 'x'.repeat(2000) },
          _meta: { toolName: 'run_shell_command' },
        },
      },
    };
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ maxRetainedBytes: 2000 }),
      [
        { type: 'user.text.delta', text: 'Start', promptId: 'active-prompt' },
        ...normalizeDaemonEvent(event),
      ],
    );
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      promptId: 'active-prompt',
      toolCallId: 'retained-call',
    });
    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'retained-call',
        status: 'completed',
        promptId: 'later-prompt',
      },
    ]);
    expect(state.blocks[0]).toMatchObject({
      promptId: 'active-prompt',
      status: 'completed',
    });
    const replay = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      normalizeDaemonEvent(event),
    );
    expect(replay.blocks[0]).toMatchObject({ promptId: 'active-prompt' });
  });

  // 【補足】promptId を持たないツールブロック（古い daemon 由来）は、後で来た最初の promptId で 1 回だけ補完（backfill）される。
  // 一方バックグラウンド実行のツールは backgroundTurn.turnId の所有を優先し、前景プロンプトの ID で上書きしない。
  // 最後に retainedBytes（保持バイト数の推定値）が全ブロックの推定値の合計と一致することも確認する。
  it('backfills tool prompt ownership once and preserves background ownership', () => {
    let state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'tool.update', toolCallId: 'legacy', status: 'pending' },
      {
        type: 'tool.update',
        toolCallId: 'background',
        status: 'in_progress',
        promptId: 'foreground-prompt',
        backgroundTurn: {
          turnId: 'background-prompt',
          taskId: 'agent-task',
          kind: 'agent',
          startedAt: 1,
        },
      },
    ]);
    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'legacy',
        promptId: 'owner-prompt',
      },
      { type: 'tool.update', toolCallId: 'legacy', status: 'completed' },
      {
        type: 'tool.update',
        toolCallId: 'background',
        promptId: 'foreground-prompt',
      },
    ]);
    expect(state.blocks.map((block) => block.promptId)).toEqual([
      'owner-prompt',
      'background-prompt',
    ]);
    expect(state.retainedBytes).toBe(
      state.blocks.reduce(
        (bytes, block) => bytes + estimateDaemonTranscriptBlockBytes(block),
        0,
      ),
    );
  });

  // 【補足】ツール呼び出しの開始時刻（startedAt）と所要時間（durationMs）が、途中の進捗更新でも消えずに保持され、
  // 完了時に揃うことを確認する。最初から completed で届くツールも両方を持つ。
  it('retains recorded live tool timing across progress and completion updates', () => {
    let state = createDaemonTranscriptState({ now: 9000 });
    for (const update of [
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'timed',
        status: 'pending',
        _meta: { startedAt: 1000 },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'timed',
        status: 'in_progress',
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'timed',
        status: 'completed',
        _meta: { durationMs: 4000 },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'already-finished',
        status: 'completed',
        _meta: { startedAt: 2000, durationMs: 500 },
      },
    ]) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          v: 1,
          type: 'session_update',
          data: { update },
        }),
        { now: 9000 },
      );
      expect(state.blocks[0]).toMatchObject({
        startedAt: 1000,
        clientReceivedAt: 9000,
      });
    }
    expect(state.blocks).toMatchObject([
      {
        toolCallId: 'timed',
        status: 'completed',
        startedAt: 1000,
        durationMs: 4000,
      },
      { toolCallId: 'already-finished', startedAt: 2000, durationMs: 500 },
    ]);
  });

  // 【補足】it.each は同じテストを複数の入力で回す仕組み（JUnit の @ParameterizedTest に相当）。
  // 負数・NaN・無限大・文字列といった不正なタイミング値は捨て、イベント自体は正常に生成されることを確認する。
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 'invalid'])(
    'ignores invalid live tool timing %s',
    (value) => {
      const events = normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'invalid',
            _meta: { startedAt: value, durationMs: value },
          },
        },
      });
      expect(events[0]).toMatchObject({
        type: 'tool.update',
        toolCallId: 'invalid',
      });
      expect(events[0]).not.toHaveProperty('startedAt');
      expect(events[0]).not.toHaveProperty('durationMs');
    },
  );

  // 【補足】最も基本的な流れ: ローカルで追加したユーザー発言の後に、agent_message_chunk（応答テキストの断片）が
  // 2 つ届くと、1 つの assistant ブロック 'hi there' に結合され、まだ streaming: true（生成中）であることを確認する。
  it('normalizes daemon stream chunks and merges assistant transcript blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'hello', { now: 2 });

    const first = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hi ' },
        },
      },
    });
    const second = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'there' },
        },
      },
    });

    state = reduceDaemonTranscriptEvents(state, [...first, ...second], {
      now: 3,
    });

    expect(state.lastEventId).toBe(2);
    expect(state.blocks).toMatchObject([
      { kind: 'user', text: 'hello' },
      { kind: 'assistant', text: 'hi there', streaming: true },
    ]);
  });

  // 【補足】同じプロンプト内でも、スラッシュコマンドの出力（_meta.source = 'slash_command'）とモデルの生成テキストは
  // 別々の assistant ブロックに分ける。混ざるとコマンドのお知らせがモデルの返答の一部に見えてしまうため。
  it('keeps slash-command output separate from model text in the same prompt', () => {
    const chunks = [
      { text: 'Earlier model text.' },
      { text: 'Skill notice. ', source: 'slash_command' },
      { text: 'Some skills omitted.', source: 'slash_command' },
      { text: 'Model ' },
      { text: 'reply.' },
    ];
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      chunks.flatMap(({ text, source }) =>
        normalizeDaemonEvent({
          v: 1,
          type: 'session_update',
          promptId: 'prompt-1',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
              ...(source ? { _meta: { source } } : {}),
            },
          },
        }),
      ),
    );

    expect(state.blocks).toMatchObject([
      { kind: 'assistant', text: 'Earlier model text.', streaming: false },
      {
        kind: 'assistant',
        text: 'Skill notice. Some skills omitted.',
        meta: { source: 'slash_command' },
        streaming: false,
      },
      { kind: 'assistant', text: 'Model reply.', streaming: true },
    ]);
    expect(state.blocks[0]).not.toHaveProperty('meta.source');
    expect(state.blocks[2]).not.toHaveProperty('meta.source');
  });

  // 【補足】チェックポイント済みの履歴レコードがリプレイで複数チャンクに分かれて届いた場合の検証。
  it('attaches branchRecordId when the decorated chunk merges into an existing block', () => {
    // A checkpointed record replayed as 2+ chunks creates its block from
    // the first (undecorated) chunk; the decorated final chunk must merge
    // into that block and carry the branchRecordId with it.
    // 日本語
    // チェックポイント済みのレコードが 2 つ以上のチャンクとしてリプレイされると、ブロックは最初の
    // （装飾なしの）チャンクから作られる。装飾付き（branchRecordId 付き）の最終チャンクはそのブロックに
    // 結合され、branchRecordId もそのブロックへ引き継がれなければならない。
    // 【補足】branchRecordId は会話の分岐（branch）元レコードを指す ID。引き継がれないと分岐操作の起点が分からなくなる。
    const first = normalizeDaemonEvent({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'historical ' },
          _meta: {
            qwenTranscript: { sourceRecordIds: ['record-1'] },
          },
        },
      },
    });
    const second = normalizeDaemonEvent({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'answer' },
          _meta: {
            qwenTranscript: {
              sourceRecordIds: ['record-1'],
              branchRecordId: 'checkpoint-record',
            },
          },
        },
      },
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [...first, ...second],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'assistant',
        text: 'historical answer',
        branchRecordId: 'checkpoint-record',
      },
    ]);
  });

  // 【補足】_meta.qwenTranscript.segmentId（記録上のセグメント識別子）はブロックに載せるが、ブロック ID 自体は
  // 従来どおりの連番（'assistant-<番号>'）のまま変えないことを確認する。イベント ID が違うリプレイでも同じ ID になる。
  it('carries source segment identity without changing legacy ordinal block IDs', () => {
    const project = (eventId: number) =>
      reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1 }),
        normalizeDaemonEvent({
          id: eventId,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'stable' },
              _meta: {
                qwenTranscript: { segmentId: 'record-1:0' },
              },
            },
          },
        }),
        { now: 2 },
      );

    const first = project(10);
    const replayed = project(999);

    expect(first.blocks[0]?.segmentId).toBe('record-1:0');
    expect(replayed.blocks[0]?.segmentId).toBe('record-1:0');
    expect(first.blocks[0]?.id).toMatch(/^assistant-\d+$/);
    expect(replayed.blocks[0]?.id).toBe(first.blocks[0]?.id);
  });

  // 【補足】segmentId が異なるチャンクは、連続して届いても別々のブロックに分ける（別の記録レコードの内容だから）。
  it('keeps distinct source segments in distinct transcript blocks', () => {
    const makeEvent = (segmentId: string, text: string) =>
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
            _meta: { qwenTranscript: { segmentId } },
          },
        },
      });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        ...makeEvent('record-1:0', 'first'),
        ...makeEvent('record-2:0', 'second'),
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { text: 'first', segmentId: 'record-1:0' },
      { text: 'second', segmentId: 'record-2:0' },
    ]);
  });

  // 【補足】無音のシェルコマンド実行中に定期的に届く「生きてます」通知（heartbeat、shellProgress のみ）は
  // ツールブロックを書き換えないよう捨てる。一方、同じ呼び出しの本当の完了通知は通常どおり正規化される。
  it('drops silent-shell heartbeat tool updates instead of rewriting the tool block', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'in_progress',
          _meta: {
            toolName: 'run_shell_command',
            shellProgress: { type: 'shell_progress', elapsedMs: 10_000 },
          },
        },
      },
    });

    expect(events).toEqual([]);

    // A real terminal update for the same call still normalizes.
    // 同じ呼び出しに対する本当の終了（terminal）更新は、引き続き正規化される。
    const completed = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'completed',
          _meta: { toolName: 'run_shell_command' },
        },
      },
    });
    expect(completed).toMatchObject([
      { type: 'tool.update', toolCallId: 'call-1', status: 'completed' },
    ]);
  });

  // 【補足】kind（ツール種別）を持たない in_progress のサブエージェント進捗フレームは捨てるが、
  // リプレイ時に親ツールブロックへ畳み込まれた（folded）内容は残ることを確認する。
  it('drops kind-less in_progress subagentProgress frames but keeps the folded parent block on replay', () => {
    const callId = 'parent-call-1';

    const progressFrame = {
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: 'in_progress',
          _meta: {
            subagentType: 'Explore',
            provenance: 'subagent',
            subagentProgress: true,
          },
        },
      },
    };
    expect(normalizeDaemonEvent(progressFrame)).toEqual([]);

    const foldedParentFrame = {
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          status: 'completed',
          kind: 'other',
          title: 'Agent',
          _meta: {
            toolName: 'agent',
            provenance: 'builtin',
            subagentType: 'Explore',
            subagentProgress: true,
          },
        },
      },
    };
    const events = normalizeDaemonEvent(foldedParentFrame);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0].type).toBe('tool.update');
  });

  // 【補足】後から来た更新がツール名しか持たない場合でも、最初に付いた分かりやすいタイトルを上書きしない。
  it('preserves the initial tool title when a later update only has a tool name', () => {
    const initial = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'tool_call',
        toolCallId: 'agent-1',
        title: 'agent: 查询阿里云官网信息',
        status: 'in_progress',
        _meta: { toolName: 'agent' },
      },
    });
    const completed = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
        status: 'failed',
        _meta: { toolName: 'agent' },
      },
    });

    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      ...initial,
      ...completed,
    ]);

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        title: 'agent: 查询阿里云官网信息',
        status: 'failed',
      },
    ]);
  });

  // 【補足】リプレイが tool_call ではなく tool_call_update から始まった場合は、タイトルの代わりにツール名を使う。
  it('uses the tool name when replay starts with a tool update', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
        status: 'in_progress',
        _meta: { toolName: 'agent' },
      },
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );

    expect(state.blocks).toMatchObject([
      { kind: 'tool', title: 'agent', status: 'in_progress' },
    ]);
  });

  // 【補足】上の heartbeat 破棄の条件が「kind が無いこと」に限定されていることを確認する逆側のテスト。
  it('normalizes an in_progress frame that carries a kind (the drop is scoped to kind-less heartbeats)', () => {
    // The `kind === undefined` condition is load-bearing: an in_progress
    // frame WITH a kind is not a bare heartbeat and must pass through to a
    // tool.update, even if it also carries shellProgress.
    // 日本語
    // `kind === undefined` という条件は重要（load-bearing）である。kind 付きの in_progress フレームは
    // 単なる heartbeat ではないので、たとえ shellProgress を持っていても tool.update として通過させなければならない。
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'in_progress',
          kind: 'execute',
          _meta: {
            toolName: 'run_shell_command',
            shellProgress: { type: 'shell_progress', elapsedMs: 10_000 },
          },
        },
      },
    });
    expect(events).toMatchObject([
      { type: 'tool.update', toolCallId: 'call-1', status: 'in_progress' },
    ]);
  });

  // 【補足】appendLocalUserTranscriptMessage()（送信直後に画面へ先に出すユーザー発言）に、
  // 入力注釈（input annotations、例: @ファイル参照の範囲など）が保存されることを確認する。
  it('stores input annotations on locally appended user messages', () => {
    const store = createDaemonTranscriptStore();
    const inputAnnotations = [
      {
        type: 'reference' as const,
        start: 6,
        end: 13,
        text: '@file/a',
        reference: {
          id: 'file:@file/a',
          kind: 'file',
          value: 'file/a',
          serialized: '@file/a',
        },
      },
    ];

    store.appendLocalUserMessage('hello @file/a', undefined, {
      inputAnnotations,
    });

    expect(store.getSnapshot().blocks[0]).toMatchObject({
      kind: 'user',
      meta: { inputAnnotations },
    });
  });

  // 【補足】ローカルのユーザー発言に、添付したテキストファイルのメタデータ（名前など）が保存されることを確認する。
  it('stores text file attachment metadata on local user messages', () => {
    const store = createDaemonTranscriptStore();

    store.appendLocalUserMessage('check this', undefined, undefined, [
      { name: 'app.log', mimeType: 'text/plain' },
    ]);

    expect(store.getSnapshot().blocks[0]).toMatchObject({
      kind: 'user',
      text: 'check this',
      files: [{ name: 'app.log', mimeType: 'text/plain' }],
    });
  });

  // 【補足】リプレイで届いたユーザー発言チャンク（user_message_chunk）からも入力注釈が復元されることを確認する。
  it('stores input annotations from replayed user message chunks', () => {
    const inputAnnotations = [
      {
        type: 'reference' as const,
        start: 0,
        end: 7,
        text: '@file/a',
        reference: {
          id: 'file:@file/a',
          kind: 'file',
          value: 'file/a',
          serialized: '@file/a',
        },
      },
    ];
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 's1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: '@file/a' },
            _meta: { inputAnnotations },
          },
        },
      }),
      { now: 2 },
    );

    expect(state.blocks[0]).toMatchObject({
      kind: 'user',
      meta: { inputAnnotations },
    });
  });

  // 【補足】送信者（sender）に関するメタデータと、SDK が付ける参照注釈（reference annotations）が混ざらず別々に保持されることを確認する。
  it('separates sender metadata from the SDK reference annotations', () => {
    const reference = {
      type: 'reference',
      start: 0,
      end: 7,
      text: '@file/a',
      reference: { id: 'file:@file/a' },
    };
    const source = {
      type: 'source',
      sessionId: 'caller',
      workspaceCwd: '/work/a',
      title: 'Caller',
    };
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '@file/a' },
          _meta: {
            inputAnnotations: [
              { type: 'source', sessionId: 3 },
              reference,
              source,
            ],
          },
        },
      },
    });

    const [message] = events;
    if (message?.type !== 'user.text.delta')
      throw new Error('Missing user message');
    expect(
      message.meta?.inputAnnotations?.map((item) => item.reference.id),
    ).toEqual(['file:@file/a']);
    expect(message.meta?.sourceAnnotation).toEqual(source);
    expect(
      reduceDaemonTranscriptEvents(createDaemonTranscriptState(), events)
        .blocks[0],
    ).toMatchObject({
      meta: { inputAnnotations: [reference], sourceAnnotation: source },
    });
  });

  // 【補足】他セッションへ送った記録（outgoing send record、/send 等）は、巻き戻し（rewind）対象のユーザーターンに含めない。
  // isDaemonRewindUserBlock() が false を返すことを確認する。
  it('excludes outgoing send records from rewindable user turns', () => {
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      { type: 'user.text.delta', text: 'A prompt', promptId: 'real-prompt' },
      {
        type: 'user.text.delta',
        text: 'An outgoing message',
        segmentId: 'mention:outgoing',
        meta: {
          source: 'agent_mention',
          qwenDiscreteMessage: true,
          qwenAgentMessage: {
            kind: 'agent_mention',
            sentTo: { sessionId: 'target', workspaceCwd: '/work/b' },
          },
        },
      },
    ]);

    expect(state.blocks).toHaveLength(2);
    expect(state.blocks.filter(isDaemonRewindUserBlock)).toMatchObject([
      { kind: 'user', promptId: 'real-prompt' },
    ]);
  });

  // 【補足】assistant メッセージに付いたメタデータ（_meta）が、トランスクリプトブロックの meta に保持されることを確認する。
  it('preserves assistant message metadata on transcript blocks', () => {
    const events = normalizeDaemonEvent({
      id: 10,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Background agent "x" completed.' },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: { taskId: 'task-1', status: 'completed' },
          },
        },
      },
    });

    expect(events[0]).toMatchObject({
      type: 'assistant.text.delta',
      meta: {
        source: 'background_notification',
        qwenDiscreteMessage: true,
        backgroundTask: { taskId: 'task-1', status: 'completed' },
      },
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 2 },
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      meta: {
        source: 'background_notification',
        qwenDiscreteMessage: true,
        backgroundTask: { taskId: 'task-1', status: 'completed' },
      },
    });
  });

  // 【補足】個別（discrete）に届いた思考（thought）メッセージは結合せず、それぞれのメタデータごと別ブロックにする。
  it('keeps discrete thought messages separate with their metadata', () => {
    const makeThought = (id: number, text: string, taskId: string) =>
      normalizeDaemonEvent({
        id,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text },
            _meta: {
              qwenDiscreteMessage: true,
              backgroundTask: { taskId },
            },
          },
        },
      });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        ...makeThought(11, 'first thought', 'task-a'),
        ...makeThought(12, 'second thought', 'task-b'),
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'thought',
        text: 'first thought',
        meta: {
          qwenDiscreteMessage: true,
          backgroundTask: { taskId: 'task-a' },
        },
      },
      {
        kind: 'thought',
        text: 'second thought',
        meta: {
          qwenDiscreteMessage: true,
          backgroundTask: { taskId: 'task-b' },
        },
      },
    ]);
  });

  // 【補足】個別に届いた assistant メッセージは、通常のストリーミングテキストブロックと混ぜずに別ブロックにする。
  it('keeps discrete assistant messages separate from normal text blocks', () => {
    const normalBefore = normalizeDaemonEvent({
      id: 11,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '前面的正常回复。' },
        },
      },
    });
    const notification = normalizeDaemonEvent({
      id: 12,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Background agent "x" completed.' },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: { taskId: 'task-1', status: 'completed' },
          },
        },
      },
    });
    const normalAfter = normalizeDaemonEvent({
      id: 13,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '后面的正常回复。' },
        },
      },
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [...normalBefore, ...notification, ...normalAfter],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'assistant', text: '前面的正常回复。' },
      {
        kind: 'assistant',
        text: 'Background agent "x" completed.',
        meta: { qwenDiscreteMessage: true },
      },
      { kind: 'assistant', text: '后面的正常回复。' },
    ]);
  });

  // 【補足】plan（計画）更新に agent が刻んだ統計スナップショット（stats）が、ツールブロックの rawOutput まで渡ることを確認する。
  it('passes the agent-stamped plan stats snapshot through to rawOutput', () => {
    const events = normalizeDaemonEvent({
      id: 5,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'plan',
          entries: [
            {
              content: 'Task',
              status: 'completed',
              priority: 'medium',
              _meta: {
                qwenTodo: { id: 'task', blockedBy: ['prepare'] },
              },
            },
          ],
          _meta: {
            qwenSessionWorkflow: true,
            qwenTodoPlan: { id: 'plan-1' },
            qwenTranscript: { planToolCallId: 'call-1' },
            stats: {
              promptTokens: 100,
              cachedTokens: 10,
              candidateTokens: 20,
              apiTimeMs: 500,
            },
          },
        },
      },
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'tool.update',
      toolName: 'todo_write',
      rawOutput: {
        entries: [
          {
            content: 'Task',
            status: 'completed',
            priority: 'medium',
            _meta: { qwenTodo: { id: 'task', blockedBy: ['prepare'] } },
          },
        ],
        plan: { id: 'plan-1', sourceCallId: 'call-1' },
        sessionWorkflow: true,
        stats: {
          promptTokens: 100,
          cachedTokens: 10,
          candidateTokens: 20,
          apiTimeMs: 500,
        },
      },
    });
  });

  // 【補足】更新に stats が無ければ、plan の rawOutput にも stats キー自体を作らない（undefined を入れない）。
  it('omits stats from a plan rawOutput when the update carries none', () => {
    const events = normalizeDaemonEvent({
      id: 6,
      v: 1,
      type: 'session_update',
      data: { update: { sessionUpdate: 'plan', entries: [] } },
    });

    const rawOutput = (events[0] as { rawOutput: Record<string, unknown> })
      .rawOutput;
    expect(rawOutput).toEqual({ entries: [] });
  });

  // 【補足】並べ替え時、楽観的に追加したローカルのユーザーブロック（イベント ID 無し）が、
  // その後に届いた daemon の返答より前に並ぶことを確認する。
  it('keeps optimistic local user blocks before daemon replies when sorting', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'hello', { now: 10 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'hi',
          eventId: 7,
          serverTimestamp: 11,
        },
      ],
      { now: 11 },
    );

    expect(selectTranscriptBlocksOrderedByEventId(state)).toMatchObject([
      { kind: 'user', text: 'hello' },
      { kind: 'assistant', text: 'hi' },
    ]);
  });

  // 【補足】assistant ブロックの streaming（生成中フラグ）は、明示的な完了イベント（assistant.done）でのみ false になる。
  // 途中で推測して閉じると、続きのチャンクが別ブロックになってしまう。
  it('marks assistant streaming complete only on explicit done events', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'done' },
          _meta: { usage: { outputTokens: 1 } },
        },
      },
    });

    expect(events).toMatchObject([
      { type: 'assistant.text.delta' },
      { type: 'assistant.usage', usage: { inputTokens: 0, outputTokens: 1 } },
    ]);

    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 2 },
    );

    expect(state.activeAssistantBlockId).toBe('assistant-1');
    expect(state.blocks).toMatchObject([
      { kind: 'assistant', text: 'done', streaming: true },
    ]);

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stop' }],
      { now: 3 },
    );

    expect(state.activeAssistantBlockId).toBeUndefined();
    expect(state.blocks).toMatchObject([
      { kind: 'assistant', text: 'done', streaming: false },
    ]);
  });

  // 【補足】テキストが空でも _meta.usage（トークン使用量）を持つチャンクからは assistant.usage イベントを出す。
  it('emits assistant.usage from an empty-text usage chunk (no text delta)', () => {
    const events = normalizeDaemonEvent({
      id: 9,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage: { inputTokens: 30, outputTokens: 12 } },
        },
      },
    });

    // The blank text would otherwise be dropped; the usage must still survive.
    // 空白だけのテキストはそれ以外の場合には捨てられるが、使用量（usage）は残らなければならない。
    expect(events).toMatchObject([
      { type: 'assistant.usage', usage: { inputTokens: 30, outputTokens: 12 } },
    ]);
  });

  // 【補足】_meta.usage を持たないチャンクからは使用量イベントを出さない。
  it('emits no usage event when the chunk carries no _meta.usage', () => {
    const events = normalizeDaemonEvent({
      id: 9,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    });

    expect(events).toMatchObject([{ type: 'assistant.text.delta' }]);
    expect(events).toHaveLength(1);
  });

  // 【補足】ラウンド（LLM 呼び出し 1 回）ごとの使用量を、現在アクティブな assistant ブロックに加算していくことを確認する。
  it('folds per-round usage onto the active assistant block, accumulating', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'answer' },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 100, outputTokens: 20 },
        },
        { type: 'assistant.usage', usage: { inputTokens: 5, outputTokens: 3 } },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'assistant',
        text: 'answer',
        usage: { inputTokens: 105, outputTokens: 23 },
      },
    ]);
  });

  // 【補足】ツール更新の後に届いた使用量も、同じターンの集計に含まれることを確認する。
  it('keeps usage emitted after a tool update in the current turn', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'checking' },
        {
          type: 'tool.update',
          toolCallId: 'tool-1',
          status: 'running',
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 80 },
        },
      ],
      { now: 2 },
    );

    expect(state.blocks[1]).toMatchObject({
      kind: 'assistant',
      text: 'checking',
      usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 80 },
    });

    const nextTurn = reduceDaemonTranscriptEvents(
      state,
      [
        { type: 'user.text.delta', text: 'next question' },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 5, outputTokens: 1 },
        },
      ],
      { now: 3 },
    );
    expect(nextTurn.blocks[1]).toMatchObject({
      usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 80 },
    });
  });

  // 【補足】サブエージェント（sub-agent）の使用量は、親の assistant ブロックへ勝手に回して（fall back して）加算しない。
  it('does not fall back sub-agent usage into the parent assistant block', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1, retainSubagentBlocks: true }),
      [
        { type: 'user.text.delta', text: 'question' },
        { type: 'assistant.text.delta', text: 'delegating' },
        {
          type: 'tool.update',
          toolCallId: 'sub-1',
          status: 'running',
        },
        {
          type: 'assistant.text.delta',
          text: 'child answer',
          parentToolCallId: 'sub-1',
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 5000, outputTokens: 800 },
          parentToolCallId: 'sub-1',
        },
      ],
      { now: 2 },
    );

    expect(state.blocks[1]).not.toHaveProperty('usage');
    expect(state.blocks[3]).not.toHaveProperty('usage');
  });

  // 【補足】永続化された（persisted）サブエージェント使用量がリプレイで二重計上されないことを、
  // 親の有無 × サブエージェントブロックを保持するか（retainSubagentBlocks）の 4 通りで確認する。
  it.each([
    [undefined, true],
    [undefined, false],
    ['sub-1', true],
    ['sub-1', false],
  ] as const)(
    'deduplicates persisted sub-agent usage (parent=%s, retain=%s)',
    (parentToolCallId, retainSubagentBlocks) => {
      const state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ now: 1, retainSubagentBlocks }),
        [
          { type: 'user.text.delta', text: 'question' },
          { type: 'assistant.text.delta', text: 'delegating' },
          {
            type: 'tool.update',
            toolCallId: 'sub-1',
            status: 'completed',
            sourceRecordIds: ['subagent-result'],
            rawOutput: {
              executionSummary: {
                inputTokens: 5000,
                outputTokens: 800,
                cachedTokens: 4500,
              },
            },
          },
          {
            type: 'assistant.usage',
            ...(parentToolCallId ? { parentToolCallId } : {}),
            usage: {
              inputTokens: 5000,
              outputTokens: 800,
              cachedTokens: 4500,
            },
            sourceRecordIds: ['subagent-result'],
          },
        ],
        { now: 2 },
      );

      expect(state.blocks[1]).not.toHaveProperty('usage');
      expect(state.blocks[2]).toHaveProperty('rawOutput.executionSummary', {
        inputTokens: 5000,
        outputTokens: 800,
        cachedTokens: 4500,
      });
    },
  );

  // 【補足】既定設定では、サブエージェントの使用量は親ターンの合計に含められることを確認する。
  it('keeps sub-agent usage in the parent turn total by default', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'answer' },
        // The parent's own round.
        // 親自身のラウンド。
        {
          type: 'assistant.usage',
          usage: { inputTokens: 100, outputTokens: 20 },
        },
        {
          type: 'assistant.text.delta',
          text: 'sub-agent answer',
          parentToolCallId: 'sub-1',
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 5000, outputTokens: 800 },
          parentToolCallId: 'sub-1',
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'assistant',
        text: 'answer',
        usage: { inputTokens: 5100, outputTokens: 820 },
      },
      {
        kind: 'assistant',
        text: 'sub-agent answer',
        parentToolCallId: 'sub-1',
      },
    ]);
  });

  // 【補足】キャッシュ読み込みトークン数（cached-read tokens、プロンプトキャッシュに当たった分）も運ばれ、累積されることを確認する。
  it('carries and accumulates cached-read tokens', () => {
    const events = normalizeDaemonEvent({
      id: 11,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            usage: { inputTokens: 30, outputTokens: 12, cachedReadTokens: 24 },
          },
        },
      },
    });
    expect(events).toMatchObject([
      {
        type: 'assistant.usage',
        usage: { inputTokens: 30, outputTokens: 12, cachedTokens: 24 },
      },
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'a' },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 30, outputTokens: 12, cachedTokens: 24 },
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 10, outputTokens: 3, cachedTokens: 8 },
        },
      ],
      { now: 2 },
    );
    expect(state.blocks[0]).toMatchObject({
      usage: { inputTokens: 40, outputTokens: 15, cachedTokens: 32 },
    });
  });

  // 【補足】アクティブな assistant ブロックが無いときの使用量は捨てる。使用量のためだけに空のブロックを作らない。
  it('drops usage with no active assistant block rather than minting one', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [{ type: 'assistant.usage', usage: { inputTokens: 9, outputTokens: 9 } }],
      { now: 2 },
    );

    expect(state.blocks).toHaveLength(0);
  });

  // 【補足】assistant ターンが終わったら、スカラー（親を持たない単一の）思考ブロックも streaming: false に確定させる。
  it('finalizes scalar thought blocks when the assistant turn finishes', () => {
    const streaming = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 100 }),
      [{ type: 'thought.text.delta', text: 'thinking' }],
      { now: 100 },
    );

    expect(streaming.blocks).toMatchObject([
      { kind: 'thought', text: 'thinking', streaming: true },
    ]);

    const finished = reduceDaemonTranscriptEvents(
      streaming,
      [{ type: 'assistant.done', reason: 'end_turn' }],
      { now: 200 },
    );

    expect(finished.blocks).toMatchObject([
      {
        kind: 'thought',
        text: 'thinking',
        streaming: false,
        updatedAt: 200,
      },
    ]);
    expect(finished.activeThoughtBlockId).toBeUndefined();
  });

  // 【補足】toolCallId が欠けたツール更新は例外にせず、回復可能なエラーとして UI に見せることを確認する。
  it('surfaces missing toolCallId as a recoverable error', () => {
    const events = normalizeDaemonEvent({
      id: 21,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          title: 'Run command',
          status: 'running',
          rawInput: { command: 'npm test' },
        },
      },
    });

    expect(events).toMatchObject([
      {
        type: 'error',
        recoverable: true,
        text: expect.stringContaining('missing toolCallId') as string,
      },
    ]);
  });

  // 【補足】session_closed（セッション終了）を、ユーザーに見える終了ステータスとして表示することを確認する。
  it('surfaces session_closed as a visible terminal status', () => {
    const events = normalizeDaemonEvent({
      id: 23,
      v: 1,
      type: 'session_closed',
      data: { reason: 'idle_timeout' },
    });

    expect(events).toMatchObject([
      {
        type: 'status',
        text: 'Session closed after idle timeout',
      },
    ]);
  });

  // 【補足】自分が送ったユーザー発言は daemon からエコー（echo）として戻ってくるため、ローカル追加分と二重表示にならないよう抑制する。
  // ただし抑制するのは内容が一致するエコーだけで、他クライアントの発言などは消さない。
  it('suppresses only matching own user echoes', () => {
    const event = {
      id: 22,
      v: 1,
      type: 'session_update',
      originatorClientId: 'client-a',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    } as const;

    expect(
      normalizeDaemonEvent(event, {
        clientId: 'client-a',
        suppressOwnUserEcho: true,
      }),
    ).toEqual([]);
    expect(
      normalizeDaemonEvent(event, {
        clientId: 'client-b',
        suppressOwnUserEcho: true,
      }),
    ).toMatchObject([{ type: 'user.text.delta', text: 'hello' }]);
    expect(
      normalizeDaemonEvent(event, {
        clientId: 'client-a',
        suppressOwnUserEcho: false,
      }),
    ).toMatchObject([{ type: 'user.text.delta', text: 'hello' }]);
  });

  // 【補足】ユーザーメッセージのメタデータがトランスクリプトブロックに保持されることを確認する。
  it('preserves user message metadata on transcript blocks', () => {
    const events = normalizeDaemonEvent({
      id: 23,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'scheduled prompt' },
          _meta: { source: 'cron' },
        },
      },
    } as const);

    expect(events).toMatchObject([
      {
        type: 'user.text.delta',
        text: 'scheduled prompt',
        meta: { source: 'cron' },
      },
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'user',
      text: 'scheduled prompt',
      meta: { source: 'cron' },
    });
  });

  // 【補足】ユーザーが打ったシェルコマンド（! で始まる入力等）のメタデータが、ユーザーシェルブロックへ運ばれることを確認する。
  it('carries user shell command metadata into user shell transcript blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    const commandEvents = normalizeDaemonEvent({
      id: 25,
      v: 1,
      type: 'user_shell_command',
      data: {
        sessionId: 'session-1',
        command: 'ls',
        cwd: '/workspace/project',
      },
    });
    const outputEvents = normalizeDaemonEvent({
      id: 26,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'shell_output',
          output: 'README.md\n',
          _meta: { source: 'user-shell' },
        },
      },
    });

    expect(commandEvents).toMatchObject([
      {
        type: 'user.shell.command',
        command: 'ls',
        cwd: '/workspace/project',
      },
      { type: 'user.text.delta', text: '$ ls' },
    ]);
    expect(outputEvents).toMatchObject([
      { type: 'user.shell.output', text: 'README.md\n' },
    ]);

    state = reduceDaemonTranscriptEvents(
      state,
      [...commandEvents, ...outputEvents],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'user', text: '$ ls' },
      {
        kind: 'user_shell',
        text: 'README.md\n',
        command: 'ls',
        cwd: '/workspace/project',
      },
    ]);
  });

  // 【補足】オプション指定時のみ、診断（デバッグ）用に生の daemon イベントを UI イベントに添付できることを確認する。
  it('optionally carries raw daemon events for diagnostics', () => {
    const event = {
      id: 24,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello' },
          rawInput: {
            apiKey: 'raw-event-secret',
          },
        },
      },
    } as const;

    const [withoutRaw] = normalizeDaemonEvent(event);
    expect(withoutRaw).toMatchObject({ type: 'assistant.text.delta' });
    expect(withoutRaw).not.toHaveProperty('rawEvent');
    const [withRaw] = normalizeDaemonEvent(event, { includeRawEvent: true });
    expect(withRaw).toMatchObject({
      type: 'assistant.text.delta',
      rawEvent: {
        ...event,
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'hello' },
            rawInput: {
              apiKey: '[redacted]',
            },
          },
        },
      },
    });
    expect(JSON.stringify(withRaw)).not.toContain('raw-event-secret');
  });

  // 【補足】AskUserQuestion ツール（ユーザーへの質問）を、意味のある（semantic）ツールプレビューに変換することを確認する。
  it('projects AskUserQuestion into a semantic tool preview', () => {
    const events = normalizeDaemonEvent({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'ask-1',
          name: 'AskUserQuestion',
          title: 'Ask user 1 question',
          status: 'completed',
          rawInput: {
            questions: [
              {
                header: '城市',
                question: '你想查询哪个城市的天气？',
                options: [
                  { label: '北京', description: '查询北京今日天气' },
                  { label: '上海', description: '查询上海今日天气' },
                ],
              },
            ],
          },
        },
      },
    });
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 10 }),
      events,
      { now: 10 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'ask-1',
        preview: {
          kind: 'ask_user_question',
          questions: [
            {
              header: '城市',
              question: '你想查询哪个城市的天气？',
              options: [
                { label: '北京', description: '查询北京今日天气' },
                { label: '上海', description: '查询上海今日天气' },
              ],
            },
          ],
        },
      },
    ]);
  });

  // 【補足】権限要求（permission request、ツール実行の承認待ち）が pending として出て、
  // 解決（resolved）イベントで結果が反映されること、selectPendingPermissionBlocks() で未解決分だけ取れることを確認する。
  it('tracks pending and resolved permissions', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 4,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'perm-1',
          sessionId: 'session-1',
          toolCall: {
            toolCallId: 'call-1',
            name: 'Bash',
            kind: 'execute',
            command: 'npm test',
            _meta: { toolName: 'run_shell_command' },
          },
          options: [{ optionId: 'allow', label: 'Allow', raw: null }],
        },
      }),
      { now: 2 },
    );

    expect(selectPendingPermissionBlocks(state)).toHaveLength(1);

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 5,
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: 'perm-1',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      }),
      { now: 3 },
    );

    expect(selectPendingPermissionBlocks(state)).toHaveLength(0);
    expect(state.blocks).toMatchObject([
      {
        kind: 'permission',
        requestId: 'perm-1',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        toolKind: 'execute',
        resolved: 'selected:allow',
      },
    ]);
  });

  // 【補足】権限要求にタイトルが無い場合、ツール名を安全な表示名の代替（fallback）として使う。
  it('uses the permission tool name as a safe identity fallback', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'perm-name',
          toolCall: { name: 'Bash' },
          options: [],
        },
      }),
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'permission', requestId: 'perm-name', toolName: 'Bash' },
    ]);
  });

  // 【補足】ツールブロックが toolCallId ごとに上書き更新（upsert）され、maxBlocks を超えて削られた古いブロックの
  // 索引（index）も掃除されることを確認する。
  it('upserts tool blocks and trims stale indexes', () => {
    let state = createDaemonTranscriptState({ maxBlocks: 1, now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 6,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-1',
            title: 'Run command',
            status: 'running',
            rawInput: { command: 'npm test' },
          },
        },
      }),
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 7,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-1',
            title: 'Run command',
            status: 'completed',
            rawOutput: 'ok',
          },
        },
      }),
      { now: 3 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'tool-1',
        status: 'completed',
        rawOutput: 'ok',
      },
    ]);
    expect(state.blocks[0]?.id).toBe('tool-1');
    expect(state.blockIndexById).toEqual({ 'tool-1': 0 });

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'trim tool' }],
      { now: 4 },
    );

    expect(state.blocks).toMatchObject([{ kind: 'status', text: 'trim tool' }]);
    expect(state.blockIndexById).toEqual({ 'status-2': 0 });
    expect(state.toolBlockByCallId['tool-1']).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 8,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-1',
            rawOutput: 'late',
          },
        },
      }),
      { now: 5 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'error',
        text: 'Tool tool-1 output trimmed (max blocks reached)',
        eventId: 8,
      },
    ]);
    expect(state.trimmedToolNotificationByCallId['tool-1']).toBe(true);

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 9,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-1',
            status: 'completed',
            rawOutput: 'late again',
          },
        },
      }),
      { now: 6 },
    );

    expect(state.blocks).toHaveLength(1);
    expect(state.blocks).toMatchObject([
      {
        kind: 'error',
        text: 'Tool tool-1 output trimmed (max blocks reached)',
        eventId: 8,
      },
    ]);
  });

  // 【補足】バックグラウンド実行のツールであることを示す印が、新規作成時と既存ブロック更新時の両方で付くことを確認する。
  it('stamps background tools on create and existing-block update paths', () => {
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'tool.update',
          toolCallId: 'background-create',
          status: 'completed',
          rawOutput: { status: 'background' },
        },
        {
          type: 'tool.update',
          toolCallId: 'background-update',
          status: 'in_progress',
          rawOutput: { status: 'running' },
        },
      ],
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'background-update',
          status: 'completed',
          rawOutput: { status: 'background' },
        },
      ],
      { now: 3 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'tool', toolCallId: 'background-create', background: true },
      { kind: 'tool', toolCallId: 'background-update', background: true },
    ]);
  });

  // 【補足】削除済みツールの索引は、センチネル値 '__trimmed_tool_block__' で「削除済み」と記録される。
  // その記録が無制限に増えないよう件数が抑えられつつ、直近の分は診断用に残ることを確認する。
  it('bounds trimmed tool indexes while keeping recent trimmed diagnostics', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ maxBlocks: 2, now: 1 }),
      Array.from({ length: 8 }, (_, index) => ({
        type: 'tool.update' as const,
        toolCallId: `tool-${index}`,
        title: `Tool ${index}`,
        status: 'running',
      })),
      { now: 2 },
    );

    const trimmedToolCallIds = Object.entries(state.toolBlockByCallId)
      .filter(([, blockId]) => blockId === '__trimmed_tool_block__')
      .map(([toolCallId]) => toolCallId);
    expect(trimmedToolCallIds).toHaveLength(2);
    expect(Object.keys(state.toolBlockByCallId)).toHaveLength(4);
  });

  // 【補足】ここから数テストはメモリ保護の「バイト予算（maxRetainedBytes）」による削除の検証。
  // ブロック数の上限（maxBlocks）とは別に、推定バイト数の合計が予算を超えたら古いブロックから捨てる。
  it('evicts oldest blocks to stay under the retention byte budget', () => {
    // The block-count window is not a memory ceiling: blocks carry raw tool
    // payloads. With a generous block window but a tight byte budget, heavy
    // blocks must still be evicted oldest-first.
    // 日本語
    // ブロック数の上限は、メモリ上限の代わりにはならない。ブロックは生のツールペイロードを抱えているため、
    // ブロック数の枠が十分でもバイト予算が厳しければ、重いブロックは古い順に追い出されなければならない。
    const large = 'x'.repeat(20_000);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 90_000,
      now: 1,
    });
    for (let index = 0; index < 4; index += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        [
          {
            type: 'tool.update',
            toolCallId: `tool-${index}`,
            title: `Tool ${index}`,
            status: 'completed',
            rawOutput: large,
          },
        ],
        { now: index + 2 },
      );
    }

    expect(state.blocks.length).toBeGreaterThan(0);
    expect(state.blocks.length).toBeLessThan(4);
    expect(state.retainedBytes).toBeLessThanOrEqual(90_000);
    // Most recent blocks survive eviction.
    // 最も新しいブロックは追い出されずに残る。
    const keptToolCallIds = state.blocks.map(
      (block) => (block as { toolCallId?: string }).toolCallId,
    );
    expect(keptToolCallIds).toContain('tool-3');
    expect(keptToolCallIds).not.toContain('tool-0');
    // The running estimate matches the blocks actually retained.
    // 保持中の推定値（retainedBytes）は、実際に残っているブロックの合計と一致する。
    const expected = state.blocks.reduce(
      (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
      0,
    );
    expect(state.retainedBytes).toBe(expected);
  });

  // 【補足】削除の境界を「記録レコードの途中」に置かないための後退処理（R12-21 の修正）の検証。
  it('backs the record-boundary snap off the floor instead of cutting mid-record (R12-21)', () => {
    // One persisted record can fan out into several blocks. When byte pressure
    // evicts down to the last block, the forward snap's at-least-one-block
    // floor stops it from advancing — even when the evicted penultimate block
    // shares the record with the survivor, which would ship a mid-record cut.
    // The snap must back off the floor and keep the record whole instead.
    // 日本語
    // 1 つの永続化レコードが複数のブロックに展開（fan out）されることがある。バイト圧力で最後の 1 ブロックまで
    // 追い出すと、境界を前方に寄せる処理（forward snap）は「最低 1 ブロックは残す」下限で止まってしまう。
    // 追い出された 1 つ前のブロックが生き残りと同じレコードに属していても止まるため、レコード途中で切れた状態が出荷される。
    // 境界寄せはこの下限から後退し、レコードをまるごと残さなければならない。
    // 【補足】途中で切れると、ページング（排他的な before 指定）で欠けた部分を後から取り直せなくなる。
    const large = 'x'.repeat(100_000);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      // Fits one ~100 KB block but not both, so the byte loop evicts to the
      // floor (one block left) and the snap is pinned there.
      // 日本語
      // 約 100 KB のブロック 1 つは収まるが 2 つは収まらない予算。そのためバイトのループは下限（残り 1 ブロック）まで
      // 追い出し、境界寄せはそこに固定される。
      maxRetainedBytes: 150_000,
      now: 1,
    });
    for (const toolCallId of ['tool-a', 'tool-b']) {
      state = reduceDaemonTranscriptEvents(
        state,
        [
          {
            type: 'tool.update',
            toolCallId,
            title: `Tool ${toolCallId}`,
            status: 'completed',
            rawOutput: large,
            sourceRecordIds: ['record-x'],
          },
        ],
        { now: 2 },
      );
    }

    // Both siblings of record-x stay: evicting only tool-a would leave a
    // mid-record cut that exclusive-before pagination can never re-fetch.
    // 日本語
    // record-x の兄弟ブロックは両方残る。tool-a だけを追い出すとレコード途中の切れ目ができ、
    // 排他的 before 指定のページングでは二度と取り直せない。
    const keptToolCallIds = state.blocks.map(
      (block) => (block as { toolCallId?: string }).toolCallId,
    );
    expect(keptToolCallIds).toEqual(['tool-a', 'tool-b']);
    expect(state.blocks).toHaveLength(2);
    for (const block of state.blocks) {
      expect(block.sourceRecordIds).toContain('record-x');
    }
  });

  // 【補足】上と同じ検証を、1 レコードが 3 ブロックに展開される場合で行う。
  it('backs the record-boundary snap off the floor across a 3-block record (R12-21)', () => {
    // A single record fans out into 3+ contiguous blocks; the floor back-off
    // must loop (not stop after one block) or the tail is still cut mid-record.
    // 日本語
    // 1 つのレコードが 3 つ以上の連続したブロックに展開される場合、下限からの後退はループでなければならない
    // （1 ブロック戻って止まると、末尾がまだレコード途中で切れてしまう）。
    const large = 'x'.repeat(100_000);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 150_000,
      now: 1,
    });
    for (const toolCallId of ['tool-a', 'tool-b', 'tool-c']) {
      state = reduceDaemonTranscriptEvents(
        state,
        [
          {
            type: 'tool.update',
            toolCallId,
            title: `Tool ${toolCallId}`,
            status: 'completed',
            rawOutput: large,
            sourceRecordIds: ['record-x'],
          },
        ],
        { now: 2 },
      );
    }
    // All three record-x siblings stay — the loop re-retains tool-a and tool-b
    // after the byte loop pins the cut to the floor.
    // 日本語
    // record-x の 3 つの兄弟ブロックがすべて残る。バイトのループが切れ目を下限に固定した後、ループが tool-a と tool-b を保持し直す。
    expect(
      state.blocks.map(
        (block) => (block as { toolCallId?: string }).toolCallId,
      ),
    ).toEqual(['tool-a', 'tool-b', 'tool-c']);
  });

  // 【補足】Blob/File（添付ファイル）のサイズが、保持バイト予算にきちんと計上されることを確認する。
  it('counts Blob-backed file payloads against the retention budget', () => {
    // Blob/File payloads live in non-enumerable internal slots, so a plain
    // record walk would only charge the fixed object overhead — an 8 MiB file
    // would count as ~64 bytes and the byte budget would never fire. Charge
    // their real size instead.
    // 日本語
    // Blob/File のデータは列挙できない内部スロットにあるため、単純にオブジェクトのプロパティを辿るだけでは
    // 固定のオブジェクトオーバーヘッドしか数えられない。8 MiB のファイルが約 64 バイト扱いになり、
    // バイト予算が永遠に発動しなくなる。代わりに実際のサイズ（size）を計上する。
    const eightMiB = new Blob([new Uint8Array(8 * 1024 * 1024)]);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 100_000_000,
      now: 1,
    });
    state = appendLocalUserTranscriptMessage(state, '', {
      files: [
        {
          name: 'big.bin',
          mimeType: 'application/octet-stream',
          data: eightMiB,
        },
      ],
    });
    expect(state.retainedBytes).toBeGreaterThanOrEqual(8 * 1024 * 1024);
  });

  // 【補足】Blob 付きのファイルブロックが予算を超えたら、実際に追い出されることを確認する。
  it('evicts Blob-backed file blocks that cross the retention budget', () => {
    const fourMiB = new Blob([new Uint8Array(4 * 1024 * 1024)]);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 9 * 1024 * 1024,
      now: 1,
    });
    for (let index = 0; index < 4; index += 1) {
      state = appendLocalUserTranscriptMessage(state, `attach ${index}`, {
        files: [
          {
            name: `f${index}.bin`,
            mimeType: 'application/octet-stream',
            data: fourMiB,
          },
        ],
      });
    }
    // 4 × 4 MiB = 16 MiB > 9 MiB budget: the byte trim must fire only because
    // the Blob payloads are counted. Without it, retainedBytes would stay at
    // the fixed record overhead and no block would be evicted.
    // 日本語
    // 4 × 4 MiB = 16 MiB は 9 MiB の予算を超える。バイト削除は Blob のペイロードが計上されているからこそ発動する。
    // 計上されなければ retainedBytes は固定のオーバーヘッドのままで、どのブロックも追い出されない。
    expect(state.blocks.length).toBeLessThan(4);
    expect(state.retainedBytes).toBeGreaterThan(4 * 1024 * 1024);
  });

  // 【補足】maxBlocks に 0 以下や小数などの不正値が渡されても、削除処理が例外を投げないことを確認する（R14-1 の修正）。
  it('tolerates a degenerate maxBlocks without crashing the trim (R14-1)', () => {
    // maxBlocks is a public option with no validated lower bound. A
    // non-positive value must not evict down to zero blocks — the record snap
    // would then read one past the end of the block array and throw on every
    // dispatch. Keep at least one block instead.
    // 日本語
    // maxBlocks は公開オプションで、下限が検証されていない。0 以下の値で 0 ブロックまで追い出してはいけない。
    // そうするとレコード境界寄せが配列の末尾を 1 つ越えて読み、dispatch のたびに例外になる。代わりに最低 1 ブロックは残す。
    const store = createDaemonTranscriptStore({ maxBlocks: 0 });
    expect(() =>
      store.dispatch({ type: 'user.text.delta', text: 'survives' }),
    ).not.toThrow();
    expect(store.getSnapshot().blocks).toHaveLength(1);
    // A second dispatch must not throw either (the crash repeated on every
    // dispatch before the floor clamp).
    // 日本語
    // 2 回目の dispatch でも例外になってはいけない（下限のクランプ前は、毎回の dispatch でクラッシュが繰り返された）。
    expect(() =>
      store.dispatch({ type: 'user.text.delta', text: 'still alive' }),
    ).not.toThrow();
    expect(store.getSnapshot().blocks.length).toBeGreaterThanOrEqual(1);

    // A positive fractional maxBlocks must also be integral-ized (R15-1):
    // without the floor, removeCount went fractional and the record snap read a
    // fractional index one past the end, throwing on later dispatches.
    // 日本語
    // 正の小数の maxBlocks も整数化しなければならない（R15-1）。切り捨てが無いと removeCount が小数になり、
    // レコード境界寄せが末尾を越えた小数インデックスを読んで、後続の dispatch で例外になった。
    const fractionalStore = createDaemonTranscriptStore({ maxBlocks: 2.5 });
    for (let index = 0; index < 5; index += 1) {
      expect(() =>
        fractionalStore.dispatch({
          type: 'user.text.delta',
          text: `delta ${index}`,
        }),
      ).not.toThrow();
    }
    expect(fractionalStore.getSnapshot().blocks.length).toBeGreaterThanOrEqual(
      1,
    );
  });

  // 【補足】ツールのペイロードが置き換えられたとき、古い分を差し引いて保持バイトの推定値が最新に保たれることを確認する。
  it('keeps the retention estimate current when a tool payload is replaced', () => {
    let state = createDaemonTranscriptState({
      maxBlocks: 10,
      maxRetainedBytes: 10_000_000,
      now: 1,
    });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'tool-a',
          title: 'Tool',
          status: 'running',
          rawOutput: 'small',
        },
      ],
      { now: 2 },
    );
    const before = state.retainedBytes;
    expect(before).toBeGreaterThan(0);

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'tool-a',
          status: 'completed',
          rawOutput: 'y'.repeat(50_000),
        },
      ],
      { now: 3 },
    );

    expect(state.blocks).toHaveLength(1);
    expect(state.retainedBytes).toBeGreaterThan(before);
    expect(state.retainedBytes).toBe(
      estimateDaemonTranscriptBlockBytes(state.blocks[0]!),
    );
  });

  // 【補足】予算を指定しなかったときに、既定のバイト予算が適用されることを確認する。
  it('applies the default retention budget when none is configured', () => {
    // The eviction comparison degrades to "never fires" if the creation-time
    // default is dropped, so pin the exact value for callers that rely on it.
    // 日本語
    // 作成時の既定値が落ちると、追い出しの比較は「絶対に発動しない」状態に劣化する。依存する呼び出し側のために正確な値を固定しておく。
    expect(createDaemonTranscriptState().maxRetainedBytes).toBe(
      128 * 1024 * 1024,
    );
    expect(createDaemonTranscriptStore().getSnapshot().maxRetainedBytes).toBe(
      128 * 1024 * 1024,
    );
  });

  // 【補足】ストアの reset() 後も、設定したバイト予算が引き継がれることを確認する。
  it('keeps a configured retention budget across store reset', () => {
    // reset() carries maxBlocks and retainSubagentBlocks forward from the
    // current state; maxRetainedBytes must behave the same or a custom
    // budget silently reverts to the default on every replay/session switch.
    // 日本語
    // reset() は maxBlocks と retainSubagentBlocks を現在の状態から引き継ぐ。maxRetainedBytes も同じ振る舞いでなければ、
    // リプレイやセッション切り替えのたびに独自の予算が黙って既定値に戻ってしまう。
    const store = createDaemonTranscriptStore({ maxRetainedBytes: 5_000_000 });
    expect(store.getSnapshot().maxRetainedBytes).toBe(5_000_000);
    store.reset();
    expect(store.getSnapshot().maxRetainedBytes).toBe(5_000_000);
  });

  // 【補足】seed（初期値）で渡した切り捨て通知リスナー onTruncation が、dispatch でも reset() 後でも呼ばれ続けることを確認する。
  it('keeps a seeded truncation listener across dispatches and resets', () => {
    // Store consumers (e.g. the session provider reconciling its pagination
    // anchor with eviction) register onTruncation through the seed; the
    // listener must fire on evictions and survive reset(), which replaces
    // the state wholesale.
    // 日本語
    // ストアの利用者（例: 追い出しに合わせてページングの基準点を調整するセッションプロバイダー）は、seed 経由で onTruncation を登録する。
    // このリスナーは追い出し時に呼ばれ、状態を丸ごと差し替える reset() の後も生き残らなければならない。
    const onTruncation = vi.fn();
    const store = createDaemonTranscriptStore({ maxBlocks: 2, onTruncation });
    const toolEvent = (index: number) => ({
      type: 'tool.update' as const,
      toolCallId: `tool-${index}`,
      title: `Tool ${index}`,
      status: 'completed' as const,
      sourceRecordIds: [`record-${index}`],
    });
    store.dispatch([toolEvent(0), toolEvent(1)]);
    expect(onTruncation).not.toHaveBeenCalled();
    store.dispatch(toolEvent(2));
    expect(onTruncation).toHaveBeenCalledTimes(1);
    expect(onTruncation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'blocks',
        oldestRetainedRecordId: 'record-1',
      }),
    );

    onTruncation.mockClear();
    store.reset({ maxBlocks: 2 });
    store.dispatch([toolEvent(3), toolEvent(4)]);
    expect(onTruncation).not.toHaveBeenCalled();
    store.dispatch(toolEvent(5));
    expect(onTruncation).toHaveBeenCalledTimes(1);
    expect(onTruncation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'blocks',
        oldestRetainedRecordId: 'record-4',
      }),
    );
  });

  // 【補足】ユーザーブロックに結合された画像はすべて保持バイト予算に計上される（1 枚目だけではない）ことを確認する。
  it('counts every image merged into a user block against the retention budget', () => {
    const data = 'I'.repeat(100_000);
    let state = createDaemonTranscriptState({
      maxBlocks: 10,
      maxRetainedBytes: 10_000_000,
      now: 1,
    });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'user.image.delta',
          data,
          mimeType: 'image/png',
          sourceRecordIds: ['record-1'],
        },
        {
          type: 'user.image.delta',
          data,
          mimeType: 'image/png',
          sourceRecordIds: ['record-1'],
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toHaveLength(1);
    const block = state.blocks[0]!;
    expect((block as { images?: unknown[] }).images).toHaveLength(2);
    expect(state.retainedBytes).toBe(estimateDaemonTranscriptBlockBytes(block));
  });

  // 【補足】巻き戻し（rewind）でブロックが捨てられたら、その分の保持バイトが解放されることを確認する。
  it('releases the retention budget when a rewind drops blocks', () => {
    const large = 'x'.repeat(100_000);
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 1_000_000,
      now: 1,
    });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'user.text.delta', text: 'turn zero' }],
      { now: 2 },
    );
    for (let index = 0; index < 3; index += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        [
          {
            type: 'tool.update',
            toolCallId: `tool-${index}`,
            title: `Tool ${index}`,
            status: 'completed',
            rawOutput: large,
          },
        ],
        { now: index + 3 },
      );
    }
    expect(state.blocks).toHaveLength(4);
    expect(state.retainedBytes).toBeGreaterThan(0);

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'session.rewound', promptId: 'prompt-1', targetTurnIndex: 0 }],
      { now: 9 },
    );
    expect(state.blocks).toHaveLength(0);
    expect(state.retainedBytes).toBe(0);

    // Ghost bytes from the dropped blocks must not collapse later growth:
    // with an inflated counter every dispatch looks over budget and evicts
    // the freshly appended blocks down to the last survivor.
    // 日本語
    // 捨てたブロックの「幽霊バイト」が残ってはいけない。カウンタが水増しされたままだと、以降の dispatch が毎回予算超過に見え、
    // 追加されたばかりのブロックを最後の 1 つまで追い出してしまう。
    for (let index = 0; index < 3; index += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        [
          {
            type: 'tool.update',
            toolCallId: `post-${index}`,
            title: `Post ${index}`,
            status: 'completed',
            rawOutput: large,
          },
        ],
        { now: index + 10 },
      );
    }
    expect(
      state.blocks.map(
        (block) => (block as { toolCallId?: string }).toolCallId,
      ),
    ).toEqual(['post-0', 'post-1', 'post-2']);
    const expected = state.blocks.reduce(
      (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
      0,
    );
    expect(state.retainedBytes).toBe(expected);
  });

  // 【補足】サブエージェントのツールブロックを捨てたときも、保持バイトが解放されることを確認する。
  it('releases the retention budget when a subagent tool block is discarded', () => {
    let state = createDaemonTranscriptState({
      maxBlocks: 10,
      maxRetainedBytes: 10_000_000,
      retainSubagentBlocks: false,
      now: 1,
    });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'sub-1',
          title: 'Subagent',
          status: 'running',
          rawOutput: 'y'.repeat(50_000),
        },
      ],
      { now: 2 },
    );
    expect(state.blocks).toHaveLength(1);
    expect(state.retainedBytes).toBeGreaterThan(0);

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'sub-1',
          parentToolCallId: 'parent-1',
          status: 'completed',
        },
      ],
      { now: 3 },
    );
    expect(state.blocks).toHaveLength(0);
    expect(state.retainedBytes).toBe(0);
  });

  // 【補足】ストリーミング中の assistant テキストも、バイト予算の計上対象になることを確認する。
  it('accounts streamed assistant text against the retention byte budget', () => {
    let state = createDaemonTranscriptState({
      maxBlocks: 100,
      maxRetainedBytes: 250_000,
      now: 1,
    });
    const chunk = 'A'.repeat(25_000);
    for (let blockIndex = 0; blockIndex < 2; blockIndex += 1) {
      for (let chunkIndex = 0; chunkIndex < 4; chunkIndex += 1) {
        state = reduceDaemonTranscriptEvents(
          state,
          [{ type: 'assistant.text.delta', text: chunk }],
          { now: blockIndex * 10 + chunkIndex + 2 },
        );
      }
      state = reduceDaemonTranscriptEvents(
        state,
        [{ type: 'assistant.done', reason: 'end_turn' }],
        { now: blockIndex * 10 + 8 },
      );
    }

    // Each text block caps at 100k chars (~200KB estimated), so the 250KB
    // budget cannot hold both streamed blocks and the older one is evicted.
    // 日本語
    // 各テキストブロックは 10 万文字（推定約 200KB）が上限なので、250KB の予算ではストリーミングされた 2 ブロックを両方は保持できず、古い方が追い出される。
    expect(state.blocks).toHaveLength(1);
    expect(state.retainedBytes).toBeLessThanOrEqual(250_000);
    const expected = state.blocks.reduce(
      (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
      0,
    );
    expect(state.retainedBytes).toBe(expected);
  });

  // 【補足】予算を超えていても何も追い出せない場合は、切り捨て通知（truncation）を出さないことを確認する。
  it('does not signal truncation when the byte budget cannot evict anything', () => {
    const onTruncation = vi.fn();
    let state = createDaemonTranscriptState({
      maxBlocks: 10,
      maxRetainedBytes: 100,
      now: 1,
      onTruncation,
    });
    // A single block whose estimate exceeds the budget can never be evicted
    // (the last block always survives).
    // 日本語
    // 推定値だけで予算を超える単独のブロックは、決して追い出せない（最後の 1 ブロックは必ず残るため）。
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'x'.repeat(100) }],
      { now: 2 },
    );
    expect(state.blocks).toHaveLength(1);
    onTruncation.mockClear();
    const blocksBefore = state.blocks;

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'session.metadata.changed', sessionId: 'session-1' }],
      { now: 3 },
    );

    expect(onTruncation).not.toHaveBeenCalled();
    expect(state.blocks).toBe(blocksBefore);
  });

  // 【補足】削除済みツールへの更新を報告するときでも、アクティブな assistant テキストブロックを閉じない（ストリーミングを継続する）。
  it('keeps active assistant text open when reporting trimmed tool updates', () => {
    let state = createDaemonTranscriptState({ maxBlocks: 2, now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 10,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-stream',
            title: 'Run command',
            status: 'running',
          },
        },
      }),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [
        { type: 'status', text: 'first trim filler' },
        { type: 'status', text: 'second trim filler' },
      ],
      { now: 3 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'streaming' }],
      { now: 4 },
    );

    const assistantBlockBeforeLateToolUpdate = state.blocks.find(
      (block) => block.kind === 'assistant',
    );
    expect(assistantBlockBeforeLateToolUpdate).toMatchObject({
      kind: 'assistant',
      streaming: true,
    });
    expect(state.activeAssistantBlockId).toBe(
      assistantBlockBeforeLateToolUpdate?.id,
    );

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 11,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-stream',
            rawOutput: 'late',
          },
        },
      }),
      { now: 5 },
    );

    const assistantBlockAfterLateToolUpdate = state.blocks.find(
      (block) => block.kind === 'assistant',
    );
    expect(assistantBlockAfterLateToolUpdate).toMatchObject({
      kind: 'assistant',
      text: 'streaming',
      streaming: true,
    });
    expect(state.activeAssistantBlockId).toBe(
      assistantBlockAfterLateToolUpdate?.id,
    );
  });

  // 【補足】出力だけを持つ更新が来ても、既にあるリッチなツールプレビューとステータスを失わないことを確認する。
  it('preserves rich tool preview and status on output-only updates', () => {
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        id: 41,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-preserve',
            title: 'Run command',
            status: 'running',
            rawInput: { command: 'npm test' },
          },
        },
      }),
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 42,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-preserve',
            title: 'Run command',
            rawOutput: 'ok',
          },
        },
      }),
      { now: 3 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        status: 'running',
        preview: { kind: 'command', command: 'npm test' },
        rawOutput: 'ok',
      },
    ]);
  });

  // 【補足】Web レンダラー向けに、daemon が送ったツールの content（内容）と locations（ファイル位置）を保持することを確認する。
  it('preserves daemon tool content and locations for web renderers', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        id: 46,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-rich',
            title: 'Read file',
            status: 'completed',
            content: [
              {
                type: 'content',
                content: { type: 'text', text: 'read ok' },
              },
            ],
            locations: [{ path: 'src/index.ts', line: 3 }],
          },
        },
      }),
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'tool-rich',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'read ok' },
          },
        ],
        locations: [{ path: 'src/index.ts', line: 3 }],
      },
    ]);
  });

  // 【補足】生の入出力から作る冗長なツール詳細（details）に、文字数上限がかかることを確認する。
  it('caps verbose tool details from raw input and output', () => {
    const [inputEvent] = normalizeDaemonEvent({
      id: 44,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'large-input',
          title: 'Large input',
          rawInput: { text: 'x'.repeat(5000), apiKey: 'input-secret' },
        },
      },
    });
    const [outputEvent] = normalizeDaemonEvent({
      id: 45,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'large-output',
          title: 'Large output',
          rawOutput: { text: 'y'.repeat(5000), token: 'output-secret' },
        },
      },
    });

    expect(inputEvent).toMatchObject({
      type: 'tool.update',
      details: expect.stringContaining('[truncated]') as string,
    });
    expect(outputEvent).toMatchObject({
      type: 'tool.update',
      details: expect.stringContaining('[truncated]') as string,
    });
    expect(
      inputEvent && 'details' in inputEvent ? inputEvent.details?.length : 0,
    ).toBeLessThan(4200);
    expect(
      outputEvent && 'details' in outputEvent ? outputEvent.details?.length : 0,
    ).toBeLessThan(4200);
    expect(
      inputEvent && 'details' in inputEvent ? inputEvent.details : '',
    ).not.toContain('input-secret');
    expect(
      outputEvent && 'details' in outputEvent ? outputEvent.details : '',
    ).not.toContain('output-secret');
  });

  // 【補足】ストリーミング中にツールが割り込んだら、アクティブな assistant ブロックを完了扱いにする（ツールの後のテキストは新しいブロックへ）。
  it('marks active assistant block complete when a tool interrupts the stream', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'Before tool' },
        {
          type: 'tool.update',
          toolCallId: 'tool-after-text',
          title: 'Run command',
          status: 'running',
        },
        { type: 'assistant.done', reason: 'stop' },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'assistant',
        text: 'Before tool',
        streaming: false,
      },
      {
        kind: 'tool',
        toolCallId: 'tool-after-text',
      },
    ]);
    expect(state.activeAssistantBlockId).toBeUndefined();
  });

  // 【補足】思考（thought）ブロックは、assistant テキストを挟んだら別ブロックに分かれることを確認する。
  it('splits thought blocks across assistant text boundaries', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'thought.text.delta', text: 'first thought' },
        { type: 'assistant.text.delta', text: 'answer' },
        { type: 'thought.text.delta', text: 'second thought' },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'thought', text: 'first thought' },
      { kind: 'assistant', text: 'answer' },
      { kind: 'thought', text: 'second thought' },
    ]);
  });

  // 【補足】テキストブロックに文字数上限をかけ、メモリが際限なく増えないことを確認する。
  it('caps text transcript blocks to prevent unbounded memory growth', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'assistant.text.delta', text: 'x'.repeat(160_000) },
        { type: 'assistant.text.delta', text: 'y'.repeat(80_000) },
      ],
      { now: 2 },
    );
    const [block] = state.blocks;

    expect(block).toMatchObject({ kind: 'assistant' });
    expect(
      block && 'text' in block ? block.text.length : 0,
    ).toBeLessThanOrEqual(100_000);
    expect(block && 'text' in block ? block.text : '').toContain('[truncated]');
  });

  // 【補足】シェル出力ブロックにも上限をかけ、出力が際限なく増えないことを確認する。
  it('caps shell transcript blocks to prevent unbounded output growth', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'shell.output', text: 'x'.repeat(160_000), stream: 'stdout' },
        { type: 'shell.output', text: 'y'.repeat(80_000), stream: 'stdout' },
      ],
      { now: 2 },
    );
    const [block] = state.blocks;

    expect(block).toMatchObject({ kind: 'shell', stream: 'stdout' });
    expect(
      block && 'text' in block ? block.text.length : 0,
    ).toBeLessThanOrEqual(100_000);
    expect(block && 'text' in block ? block.text : '').toContain('[truncated]');
  });

  // 【補足】フォールバックのエラー文に、生の daemon ペイロード（秘密情報を含みうる）を埋め込まないことを確認する。
  it('redacts raw daemon payloads from fallback error text', () => {
    const [event] = normalizeDaemonEvent({
      id: 43,
      v: 1,
      type: 'session_died',
      data: { token: 'secret-token' },
    });

    expect(event).toMatchObject({
      type: 'error',
      recoverable: false,
      text: 'Session died (no details available)',
    });
    expect(event && 'text' in event ? event.text : '').not.toContain(
      'secret-token',
    );
  });

  // 【補足】ここから数テストはターンエラー（turn error）の正規化。モデルのストリームが途中で切れた場合の
  // 構造化情報（エラー種別など）が UI イベントに保持されることを確認する。
  it('preserves structured model stream interruption turn errors', () => {
    expect(
      normalizeDaemonEvent({
        id: 44,
        v: 1,
        type: 'turn_error',
        data: {
          sessionId: 'session-1',
          message: 'terminated',
          code: '-32603',
          errorKind: 'model_stream_interrupted',
          promptId: 'prompt-1',
        },
      }),
    ).toMatchObject([
      {
        type: 'error',
        source: 'turn_error',
        recoverable: true,
        code: '-32603',
        errorKind: 'model_stream_interrupted',
        promptId: 'prompt-1',
        text: 'terminated',
      },
    ]);
  });

  // 【補足】上の構造化情報が、トランスクリプトブロックまで運ばれることを確認する。
  it('keeps structured model stream interruption on transcript blocks', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 100 }),
      normalizeDaemonEvent({
        id: 46,
        v: 1,
        type: 'turn_error',
        data: {
          sessionId: 'session-1',
          message: 'terminated',
          code: '-32603',
          errorKind: 'model_stream_interrupted',
          promptId: 'prompt-1',
        },
      }),
      { now: 101 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'error',
        source: 'turn_error',
        text: 'terminated',
        code: '-32603',
        errorKind: 'model_stream_interrupted',
        promptId: 'prompt-1',
      },
    ]);
  });

  // 【補足】ループ検出（同じツール呼び出しの繰り返しなど）でターンが止まった場合、検出器の名前と理由が保持されることを確認する。
  it('keeps the loop detector and its reason on loop-detected turn errors', () => {
    const turnError = {
      id: 48,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'Tool-call loop protection stopped this turn.',
        code: 'LOOP_DETECTED',
        errorKind: 'loop_detected',
        loopType: 'turn_tool_call_cap',
        loopReason: 'explicit_cap',
        toolCallCount: 4,
        toolCallLimit: 3,
        promptId: 'prompt-1',
      },
    } as const;
    const loop = {
      loopType: 'turn_tool_call_cap',
      loopReason: 'explicit_cap',
      toolCallCount: 4,
      toolCallLimit: 3,
    };

    expect(normalizeDaemonEvent(turnError)).toMatchObject([
      { type: 'error', errorKind: 'loop_detected', loop },
    ]);
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 100 }),
      normalizeDaemonEvent(turnError),
      { now: 101 },
    );
    expect(state.blocks).toMatchObject([
      { kind: 'error', errorKind: 'loop_detected', loop },
    ]);
  });

  // 【補足】古い形式のループ種別は残し、不正な呼び出し回数（call count）は捨てることを確認する。
  it('keeps a legacy loop type and drops a malformed call count', () => {
    const [event] = normalizeDaemonEvent({
      id: 49,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'stopped',
        errorKind: 'loop_detected',
        loopType: 'invalid_tool_params_stagnation',
        toolCallCount: 'many',
      },
    });

    expect(event).toMatchObject({
      loop: { loopType: 'invalid_tool_params_stagnation' },
    });
    expect(
      event && 'loop' in event ? event.loop : undefined,
    ).not.toHaveProperty('toolCallCount');
  });

  // 【補足】検出器名を持たないターンエラーには、ループ詳細を付け加えない。
  it('adds no loop detail to turn errors that name no detector', () => {
    const [event] = normalizeDaemonEvent({
      id: 50,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'stopped',
        errorKind: 'loop_detected',
      },
    });

    expect(event).not.toHaveProperty('loop');
  });

  // 【補足】ループ検出以外の種類のターンエラーにも、ループ詳細を付けない。
  it('adds no loop detail to turn errors of another kind', () => {
    const [event] = normalizeDaemonEvent({
      id: 51,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'stream ended',
        errorKind: 'model_stream_interrupted',
        loopType: 'turn_tool_call_cap',
      },
    });

    expect(event).not.toHaveProperty('loop');
  });

  // 【補足】古い daemon の「terminated」ターンエラーの文言は変更しない（後方互換）。
  it('keeps older daemon terminated turn error text unchanged', () => {
    expect(
      normalizeDaemonEvent({
        id: 45,
        v: 1,
        type: 'turn_error',
        data: {
          sessionId: 'session-1',
          message: 'terminated',
        },
      }),
    ).toMatchObject([
      {
        type: 'error',
        source: 'turn_error',
        text: 'terminated',
      },
    ]);
  });

  // 【補足】未知の errorKind 値はターンエラーイベントから落とす（UI が知らない値で分岐しないように）。
  it('drops unrecognized errorKind from turn error events', () => {
    const [event] = normalizeDaemonEvent({
      id: 47,
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session-1',
        message: 'some error',
        errorKind: 'some_future_kind',
      },
    });

    expect(event).toMatchObject({
      type: 'error',
      source: 'turn_error',
      text: 'some error',
    });
    expect(event).not.toHaveProperty('errorKind');
  });

  // 【補足】サブスクリプションのログアウト（subscriptionSignedOut）に伴って自動で起きたモデル変更は、
  // modelId が空でも 'bailian' でも、UI イベントを出さず静かに扱うことを確認する（ユーザー操作ではないため）。
  it.each(['', 'bailian'])(
    'keeps automatic logout model changes silent (%s)',
    (modelId) => {
      expect(
        normalizeDaemonEvent({
          v: 1,
          type: 'model_switched',
          data: { sessionId: 'session', modelId, subscriptionSignedOut: true },
        }),
      ).toEqual([]);
    },
  );

  // 【補足】セッションのライフサイクル（開始・終了など）や制御系のイベントを、まとめて正規化して確認する大きなテスト。
  it('normalizes daemon lifecycle and control events', () => {
    expect(
      normalizeDaemonEvent({
        id: 51,
        v: 1,
        type: 'model_switched',
        data: { modelId: 'qwen-plus' },
      }),
    ).toMatchObject([{ type: 'model.changed', modelId: 'qwen-plus' }]);
    expect(
      normalizeDaemonEvent({
        id: 52,
        v: 1,
        type: 'model_switch_failed',
        data: { error: 'no model' },
      }),
    ).toMatchObject([{ type: 'error', recoverable: true, text: 'no model' }]);
    expect(
      normalizeDaemonEvent({
        id: 53,
        v: 1,
        type: 'client_evicted',
        data: { reason: 'slow' },
      }),
    ).toMatchObject([{ type: 'error', recoverable: true, text: 'slow' }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(
        normalizeDaemonEvent({
          id: 54,
          v: 1,
          type: 'slow_client_warning',
          data: { queueSize: 200, maxQueued: 256 },
        }),
      ).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        '[daemon-ui] SSE stream is lagging',
        '{\n  "queueSize": 200,\n  "maxQueued": 256\n}',
      );
      warn.mockClear();
      expect(
        normalizeDaemonEvent({
          id: 54,
          v: 1,
          type: 'slow_client_warning',
          data: '\x1b[2J\x1b]52;c;SGVsbG8=\x07queue lag',
        }),
      ).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        '[daemon-ui] SSE stream is lagging',
        'queue lag',
      );
    } finally {
      warn.mockRestore();
    }
    expect(
      normalizeDaemonEvent({
        id: 55,
        v: 1,
        type: 'stream_error',
        data: { error: 'dropped' },
      }),
    ).toMatchObject([{ type: 'error', recoverable: true, text: 'dropped' }]);
    expect(
      normalizeDaemonEvent({
        id: 56,
        v: 1,
        type: 'permission_already_resolved',
        data: { requestId: 'perm-1', outcome: 'denied' },
      }),
    ).toMatchObject([
      { type: 'permission.resolved', requestId: 'perm-1', outcome: 'denied' },
    ]);
    expect(
      normalizeDaemonEvent({
        id: 59,
        v: 1,
        type: 'permission_already_resolved',
        data: { requestId: 'perm-2', status: 'already resolved' },
      }),
    ).toMatchObject([
      {
        type: 'permission.resolved',
        requestId: 'perm-2',
        outcome: 'already resolved',
      },
    ]);
    expect(
      normalizeDaemonEvent({
        id: 57,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'available_commands_update',
            // Raw command objects pass through to the typed event;
            // primitive entries (the legacy `['help', 'model']` shape) are
            // filtered since they cannot be projected as records.
            // 日本語
            // 生のコマンドオブジェクトは型付きイベントへそのまま渡す。プリミティブの要素（古い `['help', 'model']` 形式）は
            // レコードとして扱えないので除外される。
            availableCommands: [{ name: 'help' }, { name: 'model' }],
          },
        },
      }),
    ).toMatchObject([{ type: 'session.available_commands', count: 2 }]);
    // Known event type with malformed payload: normalizer drops to `debug`
    // with a `<type>: malformed payload` text. Crucially the raw `data` is
    // NOT dumped — `token: 'secret'` must not appear in the fallback text.
    // 日本語
    // 既知のイベント種別でペイロードが壊れている場合、normalizer は `<type>: malformed payload` という文言の `debug` に落とす。
    // 重要なのは生の `data` を出力しないこと。フォールバックの文言に `token: 'secret'` が現れてはならない。
    const malformed = normalizeDaemonEvent({
      id: 58,
      v: 1,
      type: 'mcp_budget_warning',
      data: { token: 'secret' },
    });
    expect(malformed).toEqual([
      expect.objectContaining({
        type: 'debug',
        text: expect.stringContaining('mcp_budget_warning'),
      }),
    ]);
    expect(malformed[0]).toMatchObject({ type: 'debug' });
    expect((malformed[0] as { text: string }).text).not.toContain('secret');
  });

  // 【補足】セッションの分岐（branch）イベントを、チャット欄ではなく構造化されたサイドチャネル（sidechannel）イベントとして正規化する。
  // サイドチャネル = ブロックを増やさず、状態の別フィールドだけを更新する経路。
  it('normalizes session branch events as structured sidechannel events', () => {
    const events = normalizeDaemonEvent({
      id: 59,
      v: 1,
      type: 'session_branched',
      data: {
        sourceSessionId: '9976ed52-1bd3-48cd-b8dc-0f045009ad7d',
        newSessionId: '7497af5d-b62f-42f4-82d7-6f2a81daf439',
        displayName: 'support-branch-new3 (Branch 2)',
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        type: 'session.branched',
        sourceSessionId: '9976ed52-1bd3-48cd-b8dc-0f045009ad7d',
        newSessionId: '7497af5d-b62f-42f4-82d7-6f2a81daf439',
        displayName: 'support-branch-new3 (Branch 2)',
      }),
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 2 },
    );
    expect(state.blocks).toEqual([
      expect.objectContaining({
        kind: 'status',
        source: 'session_branched',
        data: {
          sourceSessionId: '9976ed52-1bd3-48cd-b8dc-0f045009ad7d',
          newSessionId: '7497af5d-b62f-42f4-82d7-6f2a81daf439',
          displayName: 'support-branch-new3 (Branch 2)',
        },
      }),
    ]);
  });

  // 【補足】巻き戻し先のターン番号（targetTurnIndex）が範囲外なら、最後のユーザーターンまで巻き戻すことを確認する。
  it('rewinds to the last user turn when targetTurnIndex is out of range', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'first', { now: 2 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer one' }],
      { now: 3 },
    );
    state = appendLocalUserTranscriptMessage(state, 'second', { now: 4 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer two' }],
      { now: 5 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'session.rewound',
          promptId: 'prompt-2',
          targetTurnIndex: 99,
        },
      ],
      { now: 6 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'user', text: 'first' },
      { kind: 'assistant', text: 'answer one' },
    ]);
  });

  // 【補足】指定したユーザーターン番号へ正確に巻き戻すことを確認する。
  it('rewinds to an exact user turn index', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'first', { now: 2 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer one' }],
      { now: 3 },
    );
    state = appendLocalUserTranscriptMessage(state, 'second', { now: 4 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer two' }],
      { now: 5 },
    );
    state = appendLocalUserTranscriptMessage(state, 'third', { now: 6 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer three' }],
      { now: 7 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'session.rewound',
          promptId: 'prompt-2',
          targetTurnIndex: 1,
        },
      ],
      { now: 8 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'user', text: 'first' },
      { kind: 'assistant', text: 'answer one' },
    ]);
  });

  // 【補足】plan（計画）のセッション更新を、画面に見えるツールブロックとして正規化することを確認する。
  it('normalizes plan session updates as visible tool blocks', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        id: 60,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [
              { content: 'Design API', status: 'completed' },
              { content: 'Implement UI', status: 'in_progress' },
              { content: 'Add tests', status: 'pending' },
            ],
          },
        },
      }),
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'daemon-plan-60',
        toolKind: 'updated_plan',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: '- [x] Design API\n- [-] Implement UI\n- [ ] Add tests',
            },
          },
        ],
      },
    ]);
  });

  // 【補足】plan 更新は 1 つずつ別のブロックとして残す（上書きしない）。
  it('keeps each plan session update as a separate visible block', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 63,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Design API', status: 'in_progress' }],
          },
        },
      }),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 64,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Design API', status: 'completed' }],
          },
        },
      }),
      { now: 3 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'daemon-plan-63',
        toolKind: 'updated_plan',
      },
      {
        kind: 'tool',
        toolCallId: 'daemon-plan-64',
        toolKind: 'updated_plan',
      },
    ]);
  });

  // 【補足】正規化した plan の内容は、ツール content に保存する前に上限で切り詰める。
  it('caps normalized plan content before storing it in tool content', () => {
    const longPlan = 'x'.repeat(5_000);
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent({
        id: 62,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: longPlan, status: 'in_progress' }],
          },
        },
      }),
      { now: 2 },
    );

    const block = state.blocks[0];
    expect(block).toMatchObject({ kind: 'tool', toolKind: 'updated_plan' });
    if (block?.kind !== 'tool') throw new Error('expected plan tool block');
    const firstContent = (
      block.content as Array<Record<string, unknown>> | undefined
    )?.[0];
    expect(firstContent).toMatchObject({
      content: {
        type: 'text',
        text: expect.stringContaining('[truncated]') as string,
      },
    });
    expect(JSON.stringify(block.content).length).toBeLessThan(4_300);
  });

  // 【補足】トランスクリプトの削除後に plan 更新が来ても、合成（synthetic）の plan ブロックが作り直されることを確認する。
  it('recreates synthetic plan blocks after transcript trimming', () => {
    let state = createDaemonTranscriptState({ maxBlocks: 1, now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 60,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Design API', status: 'completed' }],
          },
        },
      }),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'trim plan block' }],
      { now: 3 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 61,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Implement UI', status: 'in_progress' }],
          },
        },
      }),
      { now: 4 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'tool',
        toolCallId: 'daemon-plan-61',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: '- [-] Implement UI',
            },
          },
        ],
      },
    ]);
  });

  // 【補足】出力テキストを再帰的に取り出す getOutputText() の深さに上限があることを確認する（深いネストでスタックを食い潰さないため）。
  it('caps recursive output extraction depth', () => {
    let nested: unknown = 'leaf';
    for (let i = 0; i < 70; i += 1) {
      nested = { content: nested };
    }

    expect(getOutputText(nested)).toBe('[output truncated]');
  });

  // 【補足】削除済みの権限要求に対する解決イベントは、黙って捨てることを確認する（wenshao のレビューで Critical 指摘）。
  it('drops resolution for trimmed permission requests (wenshao Critical)', () => {
    // Previously this test asserted that an orphan permission resolution
    // block was created when the original request had been trimmed.
    // wenshao's review (PR #4353) flagged that as a contract violation:
    // the resolution should be silently dropped, matching the existing
    // `upsertPermissionBlock` guard at the request side. Otherwise the
    // orphan wastes a block slot, accelerates further trimming, and
    // breaks the trimmed-block contract.
    // 日本語
    // 以前このテストは、元の要求が削除済みのときに「孤児（orphan）の権限解決ブロック」が作られることを期待していた。
    // wenshao のレビュー（PR #4353）でこれは契約違反だと指摘された。解決は黙って捨てるべきで、
    // 要求側にある既存の `upsertPermissionBlock` のガードと揃える必要がある。そうしないと孤児ブロックが
    // ブロック枠を浪費し、さらなる削除を早め、削除済みブロックの契約を壊す。
    let state = createDaemonTranscriptState({ maxBlocks: 1, now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 31,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'perm-trimmed',
          toolCall: { name: 'Bash', command: 'npm test' },
          options: [{ optionId: 'allow', label: 'Allow', raw: null }],
        },
      }),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'trim permission' }],
      { now: 3 },
    );
    // Second `permission_request` with same id is silently dropped because
    // the request side already guards against `TRIMMED_PERMISSION_BLOCK_ID`.
    // 日本語
    // 同じ id の 2 回目の `permission_request` は、要求側が既に `TRIMMED_PERMISSION_BLOCK_ID` をガードしているので黙って捨てられる。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 33,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'perm-trimmed',
          toolCall: { name: 'Bash', command: 'npm test' },
          options: [{ optionId: 'allow', label: 'Allow', raw: null }],
        },
      }),
      { now: 4 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'status', text: 'trim permission' },
    ]);

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 32,
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: 'perm-trimmed',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      }),
      { now: 5 },
    );

    // Resolution drops silently — no new permission block created.
    // 解決イベントは黙って捨てられ、新しい権限ブロックは作られない。
    expect(state.blocks).toMatchObject([
      { kind: 'status', text: 'trim permission' },
    ]);
    expect(state.blocks.find((b) => b.kind === 'permission')).toBeUndefined();
  });

  // 【補足】シェル出力の stream 種別（stdout / stderr）が正規化後も保持されることを確認する。
  it('preserves shell output streams while normalizing events', () => {
    const [stdout] = normalizeDaemonEvent({
      id: 8,
      v: 1,
      type: 'shell_output',
      data: { stream: 'stdout', text: 'out' },
    });
    const [stderr] = normalizeDaemonEvent({
      id: 9,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'shell_output',
          stream: 'stderr',
          text: 'err',
        },
      },
    });

    expect(stdout).toMatchObject({ type: 'shell.output', stream: 'stdout' });
    expect(stderr).toMatchObject({ type: 'shell.output', stream: 'stderr' });
  });

  // 【補足】連続するシェル出力は、同じ stream 同士、または stream 指定なし同士のときだけ 1 ブロックに結合する。
  it('merges consecutive same-stream and streamless shell output blocks only', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'shell.output', text: 'out-1', stream: 'stdout' },
        { type: 'shell.output', text: 'out-2', stream: 'stdout' },
        { type: 'shell.output', text: 'err-1', stream: 'stderr' },
        { type: 'shell.output', text: 'unknown-1' },
        { type: 'shell.output', text: 'unknown-2' },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'shell', text: 'out-1out-2', stream: 'stdout' },
      { kind: 'shell', text: 'err-1', stream: 'stderr' },
      { kind: 'shell', text: 'unknown-1unknown-2' },
    ]);
  });

  // 【補足】出力を生成したセグメント（producer segment）が変わったら、シェル出力ブロックを分ける。
  it('splits shell output when the producer segment changes', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'shell.output',
          text: 'first',
          stream: 'stdout',
          segmentId: 'segment-1',
        },
        {
          type: 'shell.output',
          text: 'second',
          stream: 'stdout',
          segmentId: 'segment-2',
        },
        {
          type: 'shell.output',
          text: ' third',
          stream: 'stdout',
          segmentId: 'segment-2',
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'shell', text: 'first', segmentId: 'segment-1' },
      { kind: 'shell', text: 'second third', segmentId: 'segment-2' },
    ]);
  });

  // 【補足】ユーザーシェル出力でも、producer segment が変わったらブロックを分ける。
  it('splits user shell output when the producer segment changes', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'user.shell.output',
          text: 'first',
          stream: 'stdout',
          segmentId: 'segment-1',
        },
        {
          type: 'user.shell.output',
          text: 'second',
          stream: 'stdout',
          segmentId: 'segment-2',
        },
        {
          type: 'user.shell.output',
          text: ' third',
          stream: 'stdout',
          segmentId: 'segment-2',
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'user_shell', text: 'first', segmentId: 'segment-1' },
      { kind: 'user_shell', text: 'second third', segmentId: 'segment-2' },
    ]);
  });

  // 【補足】フレームワーク非依存の外部ストア（getSnapshot / subscribe / dispatch）が、複数 dispatch を
  // まとめて（batched）1 回だけ購読者に通知することを確認する。通知はマイクロタスクで遅延するので async テストになっている。
  it('provides a batched framework-free external store', async () => {
    const store = createDaemonTranscriptStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });

    store.appendLocalUserMessage('hello');
    store.dispatch([
      {
        type: 'status',
        text: 'ready',
      },
      {
        type: 'status',
        text: 'still ready',
      },
    ]);

    expect(calls).toBe(0);
    await Promise.resolve();

    expect(calls).toBe(1);
    expect(store.getSnapshot().blocks).toMatchObject([
      { kind: 'user', text: 'hello' },
      { kind: 'status', text: 'ready' },
      { kind: 'status', text: 'still ready' },
    ]);

    store.reset();
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(store.getSnapshot().blocks).toEqual([]);

    unsubscribe();
    store.dispatch({ type: 'status', text: 'ignored listener' });
    await Promise.resolve();
    expect(calls).toBe(2);
  });

  // 【補足】購読者の 1 つが例外を投げても、他の購読者への通知は続くことを確認する。
  it('keeps notifying store listeners when one listener throws', async () => {
    const store = createDaemonTranscriptStore();
    const globalWithReportError = globalThis as typeof globalThis & {
      reportError?: (error: unknown) => void;
    };
    const originalReportError = globalWithReportError.reportError;
    const reportError = vi.fn();
    globalWithReportError.reportError = reportError;
    let calls = 0;
    store.subscribe(() => {
      throw new Error('listener failed');
    });
    store.subscribe(() => {
      calls += 1;
    });

    try {
      store.dispatch({ type: 'status', text: 'ready' });
      await Promise.resolve();
      expect(calls).toBe(1);
      expect(reportError).toHaveBeenCalledWith(expect.any(Error));
    } finally {
      if (originalReportError) {
        globalWithReportError.reportError = originalReportError;
      } else {
        delete (globalWithReportError as { reportError?: unknown }).reportError;
      }
    }
  });

  // 【補足】UI イベントを端末表示用の文字列（daemonUiEventToTerminalText）に変換し、制御文字が除去されることを確認する。
  it('renders UI events to sanitized terminal text', () => {
    const output = daemonUiEventToTerminalText({
      type: 'shell.output',
      text: '\u001b]0;bad\u0007ok\x00',
    });

    expect(output).toContain('shell');
    expect(output).toContain('ok');
    expect(output).not.toContain('bad');
    expect(output).not.toContain('\x00');
  });

  // 【補足】名前だけのライフサイクル用ツールイベントは、端末に何も出力しない。
  it('renders nothing for a lifecycle name-only tool event', () => {
    expect(
      daemonUiEventToTerminalText({
        type: 'tool.update',
        toolCallId: 'c',
        toolName: 'read_file',
        nameOnly: true,
      }),
    ).toBe('');
  });

  // 【補足】管理メモリ（managed memory）のイベント表示で、source が無いときに内部のフォールバック値が漏れ出さないことを確認する。
  it('renders managed memory events without a source fallback leak', () => {
    const output = daemonUiEventToTerminalText({
      type: 'workspace.memory.changed',
      scope: 'managed',
      touchedScopes: ['project'],
    });

    expect(output).toContain('managed_memory');
    expect(output).not.toContain('undefined');
  });

  // 【補足】拡張機能の失敗表示が「インストール失敗」だと決めつけた文言にならないことを確認する（更新や有効化の失敗もありうる）。
  it('renders extension failures without assuming install failed', () => {
    const output = daemonUiEventToTerminalText({
      type: 'workspace.extensions.changed',
      refreshed: 0,
      failed: 0,
      status: 'failed',
      name: 'test-extension',
      error: 'Extension mutation failed',
    });

    expect(output).toContain('extension action failed test-extension');
    expect(output).toContain('Extension mutation failed');
    expect(output).not.toContain('install failed');
  });

  // 【補足】端末制御シーケンスや、文字の表示順を偽装できる双方向制御文字（bidi）を除去することを確認する。
  it('strips terminal control and bidi spoofing sequences', () => {
    const output = sanitizeTerminalText(
      '\u202etxt.exe\u001b[31mred\roverwrite\u001bPhidden\u001b\\ok',
    );

    expect(output).toContain('txt.exe');
    expect(output).toContain('red');
    expect(output).toContain('overwrite');
    expect(output).toContain('ok');
    expect(output).not.toContain('\u202e');
    expect(output).not.toContain('\u001b[');
    expect(output).not.toContain('\r');
    expect(output).not.toContain('hidden');
  });

  // 【補足】ネストした daemon ペイロードの中の秘密情報らしきフィールドも伏せ字にすることを確認する。
  it('redacts nested sensitive daemon payload fields', () => {
    const events = normalizeDaemonEvent({
      id: 70,
      v: 1,
      type: 'future_event',
      data: {
        headers: {
          Authorization: 'Bearer secret',
          'x-api-key': 'key-secret',
        },
        nested: [{ client_secret: 'client-secret' }],
        credentials: { passphrase: 'pass-secret' },
      },
    });

    // wenshao R5 (qwen3.7-max): unrecognized daemon events now emit a
    // single `debug` block (was status + debug). The text prefix
    // `<event-type> (unrecognized daemon event)` carries the same
    // information without doubling block consumption.
    // 日本語
    // wenshao R5（qwen3.7-max）: 未認識の daemon イベントは、debug ブロック 1 つだけを出すようになった（以前は status + debug）。
    // 文言の接頭辞 `<event-type> (unrecognized daemon event)` が同じ情報を運ぶので、ブロックを 2 倍消費せずに済む。
    expect(events).toMatchObject([
      {
        type: 'debug',
        text: expect.stringContaining('[redacted]') as string,
      },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('debug');
    // `DaemonUiStatusEvent` has `type: 'status' | 'debug'` — both share a
    // `text` field. Cast through the union variant (not Extract on a
    // sub-literal, which yields `never`).
    // 日本語
    // `DaemonUiStatusEvent` は `type: 'status' | 'debug'` で、どちらも `text` フィールドを持つ。
    // ユニオンの部分リテラルに対する Extract（結果が `never` になる）ではなく、ユニオン型のままキャストする。
    const debug = events.find((event) => event.type === 'debug') as
      | (DaemonUiEvent & { text: string })
      | undefined;
    expect(debug?.text).not.toContain('Bearer secret');
    expect(debug?.text).not.toContain('key-secret');
    expect(debug?.text).not.toContain('client-secret');
    expect(debug?.text).not.toContain('pass-secret');
  });

  // 【補足】終端していない端末制御シーケンスを除去しても、その後ろの通常の出力まで飲み込まないことを確認する。
  it('sanitizes unterminated terminal control sequences without swallowing output', () => {
    const output = sanitizeTerminalText(
      `visible\u001b]${'x'.repeat(1000)}still-visible`,
    );

    expect(output).toContain('visible');
    expect(output).toContain('still-visible');
  });

  // 【補足】ネストしたツールプレビューを辿る深さに上限があることを確認する。
  it('caps nested tool preview traversal depth', () => {
    let nested: unknown = { command: 'npm test' };
    for (let i = 0; i < 20; i += 1) {
      nested = { rawInput: nested };
    }

    expect(createDaemonToolPreview(nested)).toMatchObject({
      kind: 'generic',
    });
  });

  // 【補足】汎用のツールプレビューでも秘密情報の値を伏せ字にすることを確認する。
  it('redacts sensitive values in generic tool previews', () => {
    expect(
      createDaemonToolPreview({
        apiKey: 'secret-key',
        password: 'secret-password',
        visible: 'ok',
      }),
    ).toMatchObject({
      kind: 'key_value',
      rows: [
        { label: 'apiKey', value: '[redacted]' },
        { label: 'password', value: '[redacted]' },
        { label: 'visible', value: 'ok' },
      ],
    });
  });

  // 【補足】汎用の key_value プレビューの値が巨大なら上限で切り詰めることを確認する。
  it('caps oversized generic key_value preview values', () => {
    // A generic tool input whose only usable field is one large primitive
    // string must not embed the full value in the preview row — the row value
    // is capped like other rendered detail strings.
    // 日本語
    // 使える項目が大きなプリミティブ文字列 1 つだけの汎用ツール入力でも、プレビュー行にその値全体を埋め込んではならない。
    // 行の値は、他の表示用詳細文字列と同様に上限がかかる。
    const preview = createDaemonToolPreview({
      someBigTextField: 'x'.repeat(100_000),
    });
    expect(preview.kind).toBe('key_value');
    const row = (
      preview as { rows?: Array<{ label: string; value: string }> }
    ).rows?.find((entry) => entry.label === 'someBigTextField');
    expect(row).toBeDefined();
    expect(row?.value.length).toBeLessThanOrEqual(
      4096 + '... [truncated]'.length,
    );
    expect(row?.value.endsWith('... [truncated]')).toBe(true);
  });

  // 【補足】よくある秘密情報キーの別名（apiKey / api_key / password など）を、プレビュー表示前に認識することを確認する。
  it('recognizes common secret-key aliases before rendering previews', () => {
    expect(
      [
        'secret_key',
        'access_key',
        'DATABASE_PASSWORD',
        'db_password',
        'aws_secret_access_key',
      ].every((key) => isDaemonUiSensitiveKey(key)),
    ).toBe(true);
    expect(
      createDaemonToolPreview({
        secret_key: 'secret-key',
        access_key: 'access-key',
        DATABASE_PASSWORD: 'database-password',
        db_password: 'db-password',
      }),
    ).toMatchObject({
      kind: 'key_value',
      rows: [
        { label: 'secret_key', value: '[redacted]' },
        { label: 'access_key', value: '[redacted]' },
        { label: 'DATABASE_PASSWORD', value: '[redacted]' },
        { label: 'db_password', value: '[redacted]' },
      ],
    });
  });

  // 【補足】tool.update の rawInput / rawOutput の秘密情報を、normalizer の境界（最初の変換時点）で伏せ字にすることを確認する（wenshao CRIT #2）。
  it('redacts sensitive fields in tool.update rawInput and rawOutput at normalizer boundary (wenshao CRIT #2)', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 't-secret',
          title: 'Run curl',
          status: 'completed',
          name: 'Bash',
          rawInput: {
            command: 'curl https://api.example.com',
            apiKey: 'sk-prod-do-not-leak',
            headers: { Authorization: 'Bearer secret-do-not-leak' },
          },
          rawOutput: {
            text: 'OK',
            token: 'returned-secret-do-not-leak',
          },
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                apiKey: 'content-secret-do-not-leak',
                text: 'visible content',
              },
            },
          ],
          locations: [
            {
              path: '/tmp/output.txt',
              access_key: 'location-secret-do-not-leak',
            },
          ],
        },
      },
    } as never);
    const event = events[0] as Extract<DaemonUiEvent, { type: 'tool.update' }>;

    expect(event.type).toBe('tool.update');
    expect(event.rawInput).toBeDefined();
    expect(event.rawOutput).toBeDefined();

    // Full-event string scan: no secret value can survive end-to-end.
    // Previously these leaked into `rawInput` / `rawOutput`, exposing them
    // to any UI component that JSON.stringify-ed the event or rendered
    // those fields in a debug panel.
    // 日本語
    // イベント全体を文字列として走査する。どの秘密情報の値も、最後まで残ってはならない。
    // 以前は `rawInput` / `rawOutput` に漏れており、イベントを JSON.stringify したりデバッグパネルで表示したりする
    // UI コンポーネントに露出していた。
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('sk-prod-do-not-leak');
    expect(serialized).not.toContain('Bearer secret-do-not-leak');
    expect(serialized).not.toContain('returned-secret-do-not-leak');

    // Structural keys preserved; only sensitive VALUES are redacted.
    // 構造上のキーは保持し、伏せ字にするのは秘密情報の「値」だけ。
    expect((event.rawInput as Record<string, unknown>)['apiKey']).toBe(
      '[redacted]',
    );
    expect(
      (
        (event.rawInput as Record<string, unknown>)['headers'] as Record<
          string,
          unknown
        >
      )['Authorization'],
    ).toBe('[redacted]');
    expect((event.rawOutput as Record<string, unknown>)['token']).toBe(
      '[redacted]',
    );
    // Non-sensitive fields survive verbatim.
    // 秘密情報でないフィールドはそのまま残る。
    expect((event.rawInput as Record<string, unknown>)['command']).toBe(
      'curl https://api.example.com',
    );
    expect((event.rawOutput as Record<string, unknown>)['text']).toBe('OK');
    expect(event.details).toContain('[redacted]');
    expect(event.details).not.toContain('sk-prod-do-not-leak');
    expect(event.details).not.toContain('Bearer secret-do-not-leak');
    expect(event.details).not.toContain('returned-secret-do-not-leak');
    expect(serialized).not.toContain('content-secret-do-not-leak');
    expect(serialized).not.toContain('location-secret-do-not-leak');
    expect(event.content).toMatchObject([
      {
        content: {
          apiKey: '[redacted]',
          text: 'visible content',
        },
      },
    ]);
    expect(event.locations).toMatchObject([
      {
        path: '/tmp/output.txt',
        access_key: '[redacted]',
      },
    ]);
  });

  // 【補足】権限要求に含まれるツール呼び出し情報も、normalizer の境界で伏せ字にすることを確認する。
  it('redacts permission tool calls at the normalizer boundary', () => {
    const [event] = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'perm-secret',
        toolCall: {
          name: 'Bash',
          rawInput: {
            command: 'curl https://api.example.com',
            Authorization: 'Bearer permission-secret-do-not-leak',
          },
        },
        options: [{ optionId: 'allow', label: 'Allow', raw: null }],
      },
    } as never);

    expect(event).toMatchObject({
      type: 'permission.request',
      toolCall: {
        rawInput: {
          command: 'curl https://api.example.com',
          Authorization: '[redacted]',
        },
      },
    });
    expect(JSON.stringify(event)).not.toContain(
      'Bearer permission-secret-do-not-leak',
    );
  });

  // 【補足】購読者のエラーを報告するグローバル関数 reportError が無い環境（古い Node.js 等）でも、
  // console.error にフォールバックしてエラーを報告することを確認する。vi.spyOn で console.error を差し替えて呼び出しを観測している。
  it('reports subscriber errors when reportError is unavailable', async () => {
    const previousReportError = (
      globalThis as typeof globalThis & {
        reportError?: (error: unknown) => void;
      }
    ).reportError;
    const consoleError = vi
      .spyOn(globalThis.console, 'error')
      .mockImplementation(() => {});
    try {
      delete (globalThis as { reportError?: unknown }).reportError;
      const store = createDaemonTranscriptStore();
      const listenerError = new Error('listener failed');
      store.subscribe(() => {
        throw listenerError;
      });

      store.dispatch({ type: 'status', text: 'notify' });
      await Promise.resolve();
      await Promise.resolve();

      expect(consoleError).toHaveBeenCalledWith(listenerError);
    } finally {
      consoleError.mockRestore();
      (
        globalThis as typeof globalThis & {
          reportError?: (error: unknown) => void;
        }
      ).reportError = previousReportError;
    }
  });

  // 【補足】ツールの content、locations、権限要求の toolCall ペイロードのすべてで伏せ字が効くことを確認する。
  it('redacts tool content, locations, and permission toolCall payloads', () => {
    const [toolEvent] = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 't-secret',
          title: 'Read secure file',
          status: 'completed',
          content: [{ text: 'ok', secret_key: 'content-secret' }],
          locations: [{ path: '/tmp/x', access_key: 'location-secret' }],
        },
      },
    } as never);
    const [permissionEvent] = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'perm-1',
        toolCall: {
          name: 'Bash',
          input: {
            DATABASE_PASSWORD: 'db-secret',
            db_password: 'db-secret-2',
            aws_secret_access_key: 'aws-secret',
          },
        },
      },
    } as never);

    const serialized = JSON.stringify([toolEvent, permissionEvent]);
    expect(serialized).not.toContain('content-secret');
    expect(serialized).not.toContain('location-secret');
    expect(serialized).not.toContain('db-secret');
    expect(serialized).not.toContain('db-secret-2');
    expect(serialized).not.toContain('aws-secret');
    expect(serialized).toContain('[redacted]');
  });
});

// 【補足】PR-A で追加された「Wave 3/4」のイベント群（セッションメタデータ、承認モード、メモリ、エージェント、
// MCP、拡張機能、デバイスフロー認証など）の正規化を網羅的に検証するテスト群。
// 多くはチャット欄にブロックを出さないサイドチャネルのイベントで、型付きの UI イベントになるかを確認する。
describe('daemon UI normalizer — Wave 3/4 event coverage (PR-A)', () => {
  // 【補足】テスト用の生イベント（エンベロープ）を組み立てるヘルパー。`as never` で型チェックを外し、
  // わざと不正な形のデータも渡せるようにしている。
  function envelopeOf<T>(type: string, data: T, id = 100) {
    return { id, v: 1 as const, type, data } as never;
  }

  // 【補足】session_metadata_updated を型付きのセッションメタデータイベントに正規化する。
  it('normalizes session_metadata_updated into a typed session-meta event', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('session_metadata_updated', {
        sessionId: 'sess-1',
        displayName: 'Fix login bug',
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'session.metadata.changed',
        sessionId: 'sess-1',
        displayName: 'Fix login bug',
      }),
    ]);
  });

  // 【補足】approval_mode_changed（承認モード変更）を、永続化されたかどうか（persisted）のフラグ付きで正規化する。
  it('normalizes approval_mode_changed with persisted flag', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('approval_mode_changed', {
        sessionId: 's1',
        previous: 'default',
        next: 'yolo',
        persisted: true,
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'session.approval_mode.changed',
        sessionId: 's1',
        previous: 'default',
        next: 'yolo',
        persisted: true,
      }),
    ]);
  });

  // 【補足】available_commands_update を、従来の status 文字列ではなく型付きイベントに格上げしたことを確認する。
  it('upgrades available_commands_update from status text to typed event', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('session_update', {
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'memory', description: 'Manage memory' },
            { name: 'mcp', description: 'Manage MCP' },
          ],
        },
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'session.available_commands',
        count: 2,
      }),
    ]);
  });

  // 【補足】usage_update は debug 用トランスクリプトイベントとしては表示しない。
  it('does not surface usage_update as a debug transcript event', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('session_update', {
        update: {
          sessionUpdate: 'usage_update',
          used: 46_351,
          size: 1_000_000,
        },
      }),
    );
    expect(events).toEqual([]);
  });

  // 【補足】session_info_update も debug 用トランスクリプトイベントとしては表示しない。
  it('does not surface session_info_update as a debug transcript event', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('session_update', {
        update: {
          sessionUpdate: 'session_info_update',
          title: 'Durable title',
        },
      }),
    );
    expect(events).toEqual([]);
  });

  // 【補足】Mod（プラグイン）のログ行（mod_log）が返答のストリーミング中に届いた場合、返答の下に表示されることを確認する。
  // 返答の途中に割り込むと、文章が 2 つに割れて見えるため。
  it("draws a Mod's log line below the reply it arrives during", () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        ...normalizeDaemonEvent(
          envelopeOf('session_update', {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Hello ' },
          }),
        ),
        ...normalizeDaemonEvent(
          envelopeOf('mod_log', {
            sessionId: 's1',
            plugin: 'zh-display',
            text: 'translated 1 row',
          }),
        ),
        ...normalizeDaemonEvent(
          envelopeOf('session_update', {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'world' },
          }),
        ),
      ],
    );
    expect(
      state.blocks.map((block) =>
        'text' in block ? [block.kind, block.text] : [block.kind],
      ),
    ).toEqual([
      ['assistant', 'Hello world'],
      ['status', '[Mod zh-display] translated 1 row'],
    ]);
    expect(state.blocks[1]).toMatchObject({
      source: 'mod_log',
      data: { plugin: 'zh-display', text: 'translated 1 row' },
    });
    expect(
      normalizeDaemonEvent(envelopeOf('mod_log', { sessionId: 's1' })),
    ).toEqual([
      expect.objectContaining({
        type: 'debug',
        debugReason: 'unrecognized_event',
      }),
    ]);
  });

  // 【補足】ブロック数上限でもバイト予算上限でも、削除時は永続化された会話（ユーザー/assistant）より先に Mod ログを捨てることを確認する。
  it.each(['block count', 'byte budget'] as const)(
    'trims Mod logs before persisted dialogue at the %s limit',
    (limit) => {
      const page: DaemonUiEvent[] = [
        { type: 'user.text.delta', text: 'Prompt', sourceRecordIds: ['r-1'] },
        {
          type: 'assistant.text.delta',
          text: 'Answer',
          sourceRecordIds: ['r-2'],
        },
      ];
      const logs = [1, 2].flatMap((id) =>
        normalizeDaemonEvent(
          envelopeOf(
            'mod_log',
            { sessionId: 's1', plugin: 'mod', text: `log ${id}` },
            id,
          ),
        ),
      );
      const pageBytes = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        page,
      ).retainedBytes;
      const onTruncation = vi.fn();
      const store = createDaemonTranscriptStore({
        ...(limit === 'block count'
          ? { maxBlocks: 2 }
          : { maxRetainedBytes: pageBytes }),
        onTruncation,
      });
      store.dispatch([...page, ...logs]);

      const snapshot = store.getSnapshot();
      expect(snapshot.blocks.map((block) => block.sourceRecordIds)).toEqual([
        ['r-1'],
        ['r-2'],
      ]);
      expect(snapshot.retainedBytes).toBe(pageBytes);
      expect(snapshot.lastEventId).toBe(2);
      expect(onTruncation).toHaveBeenCalledTimes(1);
      expect(onTruncation).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'blocks',
          oldestRetainedRecordId: 'r-1',
          evictedOldest: false,
          blockCount: 2,
        }),
      );
    },
  );

  // 【補足】ログを 1 つだけ捨てればよい場合は、最新の Mod ログを元の位置のまま残すことを確認する。
  // blockIndexById（ブロック ID → 配列位置の索引）が並びと一致していることも確認する。
  it('keeps the newest Mod log in place when only one log must be evicted', () => {
    const store = createDaemonTranscriptStore({ maxBlocks: 3 });
    const log = (id: number) =>
      normalizeDaemonEvent(
        envelopeOf(
          'mod_log',
          { sessionId: 's1', plugin: 'mod', text: `log ${id}` },
          id,
        ),
      );
    store.dispatch([
      ...log(1),
      { type: 'user.text.delta', text: 'Prompt' },
      ...log(2),
      { type: 'assistant.text.delta', text: 'Answer' },
    ]);

    const { blocks, blockIndexById } = store.getSnapshot();
    expect(blocks.map((block) => block.kind)).toEqual([
      'user',
      'status',
      'assistant',
    ]);
    expect(blocks[1]).toMatchObject({ eventId: 2 });
    expect(blocks.map((block) => blockIndexById[block.id])).toEqual([0, 1, 2]);
  });

  // 【補足】未認識の daemon イベントに debugReason（なぜ debug 表示になったかの分類）が付くことを確認する。
  it('stamps debugReason on unrecognized daemon events', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('some_future_event', { sessionId: 's1' }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        debugReason: 'unrecognized_event',
      }),
    ]);
  });

  // 【補足】未認識の session_update の種別にも debugReason が付くことを確認する。
  it('stamps debugReason on unrecognized session_update kinds', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('session_update', {
        update: { sessionUpdate: 'some_future_kind', payload: { a: 1 } },
      }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        debugReason: 'unrecognized_session_update',
      }),
    ]);
  });

  // 【補足】未認識 session_update の debug 文言に埋め込むペイロードに上限をかけることを確認する。
  it('caps the embedded payload of unrecognized session_update debug text', () => {
    // One transcript block per such frame is appended, so an unrecognized
    // kind streaming at high frequency must not embed its full payload
    // (up to 100KB wire frames) — the text is capped like tool details.
    // 日本語
    // こうしたフレームごとにトランスクリプトブロックが 1 つ追加されるので、高頻度で流れてくる未認識の種別が
    // ペイロード全体（最大 100KB のワイヤフレーム）を埋め込んではならない。文言はツール詳細と同様に上限がかかる。
    const events = normalizeDaemonEvent(
      envelopeOf('session_update', {
        update: {
          sessionUpdate: 'some_future_kind',
          payload: 'x'.repeat(100_000),
        },
      }),
    );

    expect(events).toHaveLength(1);
    const text = (events[0] as { text?: string }).text ?? '';
    expect(text.length).toBeLessThanOrEqual(4096 + '... [truncated]'.length);
    expect(text.endsWith('... [truncated]')).toBe(true);
  });

  // 【補足】同じ上限が、他の debug ブロック経路にもかかっていることを確認する。
  it('caps the embedded payload of the sibling debug-block paths too', () => {
    // The one-block-per-frame accumulation hazard is not specific to the
    // unrecognized session_update branch: every debug path that embeds the
    // raw payload must stay capped, or a high-frequency frame taking any
    // sibling path reproduces the same unbounded-growth OOM.
    // 日本語
    // 「フレームごとに 1 ブロック溜まる」危険は、未認識 session_update の分岐に限らない。生のペイロードを埋め込む
    // すべての debug 経路で上限が必要で、そうでなければ兄弟経路を通る高頻度フレームが同じ無制限増加によるメモリ不足（OOM）を再現してしまう。
    const large = 'x'.repeat(100_000);
    const expectCapped = (events: ReturnType<typeof normalizeDaemonEvent>) => {
      expect(events).toHaveLength(1);
      const text = (events[0] as { text?: string }).text ?? '';
      expect(text.length).toBeLessThanOrEqual(4096 + '... [truncated]'.length);
      expect(text.endsWith('... [truncated]')).toBe(true);
    };

    // Top-level unrecognized event type.
    // トップレベルの未認識イベント種別。
    expectCapped(
      normalizeDaemonEvent(envelopeOf('some_future_event', { payload: large })),
    );
    // session_update with a non-record payload (no usable update record).
    // レコードでないペイロードを持つ session_update（使える update レコードが無い）。
    expectCapped(normalizeDaemonEvent(envelopeOf('session_update', large)));
    // permission_request with a non-record payload and one without requestId.
    // レコードでないペイロードの permission_request と、requestId を持たない permission_request。
    expectCapped(normalizeDaemonEvent(envelopeOf('permission_request', large)));
    expectCapped(
      normalizeDaemonEvent(
        envelopeOf('permission_request', { payload: large }),
      ),
    );
    // permission_resolved without requestId.
    // requestId を持たない permission_resolved。
    expectCapped(
      normalizeDaemonEvent(
        envelopeOf('permission_resolved', { payload: large }),
      ),
    );
  });

  // 【補足】種別を判別する値（sessionUpdate）が使えない session_update は、「未認識（新しい daemon の新種別）」ではなく
  // 「壊れている（malformed）」と分類することを確認する。
  it('classifies a session_update with no usable discriminator as malformed', () => {
    // `getSessionUpdatePayload` accepts any record, so these reach the default
    // branch with `kind === undefined`. They are broken frames, not kinds from
    // a newer daemon — marking them unrecognized would let renderers hide the
    // only diagnostic they produce.
    // 日本語
    // `getSessionUpdatePayload` はどんなレコードも受け付けるので、これらは `kind === undefined` で default 分岐に到達する。
    // これらは新しい daemon の種別ではなく壊れたフレームである。未認識と印を付けると、レンダラーが
    // それらが生む唯一の診断情報を隠してしまう可能性がある。
    for (const update of [
      {},
      { sessionUpdate: 42 },
      { sessionUpdate: '' },
      // Truthy but no more usable than an empty string.
      // 真偽値としては真（truthy）だが、空文字列と同じく使い物にならない。
      { sessionUpdate: '   ' },
    ]) {
      expect(
        normalizeDaemonEvent(envelopeOf('session_update', { update })),
      ).toEqual([
        expect.objectContaining({
          type: 'debug',
          debugReason: 'malformed_payload',
        }),
      ]);
    }
  });

  // 【補足】既知イベントのペイロードが壊れている場合にも debugReason が付くことを確認する。
  it('stamps debugReason on malformed payloads of known events', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('memory_changed', { scope: 'not-a-scope' }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        debugReason: 'malformed_payload',
      }),
    ]);
  });

  // 【補足】未認識の診断情報は blocks[] ではなくサイドチャネル（unrecognizedDiagnostics）に入り、そこでも分類が保たれることを確認する。
  it('routes unrecognized diagnostics to the sidechannel with classification intact', () => {
    // The normalizer tests above inspect events directly and the Web Shell
    // adapter tests construct blocks by hand, so neither would notice if the
    // reducer dropped the field on the way across. Unrecognized diagnostics
    // are routed to `unrecognizedDiagnostics` instead of `blocks[]` (they
    // must not finalize a streaming assistant block or consume the
    // `maxBlocks` budget), so the classification must survive onto the
    // sidechannel entry.
    // 日本語
    // 上の normalizer のテストはイベントを直接調べ、Web Shell アダプターのテストはブロックを手で組み立てているため、
    // reducer が途中でこのフィールドを落としても、どちらも気付けない。未認識の診断情報は `blocks[]` ではなく
    // `unrecognizedDiagnostics` に送られる（ストリーミング中の assistant ブロックを確定させたり、`maxBlocks` の枠を
    // 消費したりしてはならないため）。だから分類はサイドチャネルの要素の上にも残らなければならない。
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      normalizeDaemonEvent(
        envelopeOf('some_future_event', { sessionId: 's1' }),
      ),
    );

    expect(state.blocks).toEqual([]);
    expect(state.unrecognizedDiagnostics).toEqual([
      expect.objectContaining({
        debugReason: 'unrecognized_event',
      }),
    ]);
  });

  // 【補足】サイドチャネル要素にも、イベントの位置情報（eventId 等）と相関用フィールドが載ることを確認する（#8823）。
  it('carries the envelope coordinates and correlation fields onto sidechannel entries (#8823)', () => {
    // Every field the type promises must actually land: a mutation deleting
    // any one spread (or swapping `clientReceivedAt` for a constant) used to
    // leave the whole suite green because only `debugReason` was asserted.
    // `now` is distinct from `serverTimestamp` and `eventId` so
    // `clientReceivedAt` discriminates.
    // 日本語
    // 型が約束するすべてのフィールドが実際に入らなければならない。以前は `debugReason` しか検証していなかったので、
    // どれか 1 つのスプレッドを消す（あるいは `clientReceivedAt` を定数に置き換える）改変をしてもテスト全体が通っていた。
    // `now` を `serverTimestamp` とも `eventId` とも違う値にして、`clientReceivedAt` を区別できるようにしている。
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      normalizeDaemonEvent({
        id: 42,
        v: 1,
        type: 'some_future_event',
        promptId: 'prompt-1',
        originatorClientId: 'client-9',
        serverTimestamp: 1234,
        data: {
          update: {
            sessionUpdate: 'mystery_kind',
            _meta: {
              qwenTranscript: {
                sourceRecordIds: ['rec-1', 'rec-2'],
                branchRecordId: 'branch-1',
              },
            },
          },
        },
      } as never),
      { now: 5 },
    );

    expect(state.unrecognizedDiagnostics).toEqual([
      {
        debugReason: 'unrecognized_event',
        text: expect.any(String),
        promptId: 'prompt-1',
        sourceRecordIds: ['rec-1', 'rec-2'],
        branchRecordId: 'branch-1',
        originatorClientId: 'client-9',
        eventId: 42,
        serverTimestamp: 1234,
        clientReceivedAt: 5,
      },
    ]);
  });

  // 【補足】サイドチャネルの文言にも、ブロックと同じ長さ上限がかかることを確認する（#8823）。
  it('caps sidechannel text at the block-length limit (#8823)', () => {
    // The replaced `appendStatusBlock` path truncated exactly these
    // diagnostics; the sidechannel must not admit unbounded strings.
    // 日本語
    // 置き換えられた `appendStatusBlock` の経路は、まさにこれらの診断情報を切り詰めていた。サイドチャネルも無制限の文字列を受け入れてはならない。
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'debug',
          debugReason: 'unrecognized_event',
          text: 'x'.repeat(110_000),
        },
      ],
    );

    const entry = state.unrecognizedDiagnostics[0];
    expect(entry).toBeDefined();
    expect(entry?.text.endsWith('\n[truncated]\n')).toBe(true);
    // Same total bound as the block path's `truncateText`: the suffix fits
    // within the cap, not on top of it.
    // 日本語
    // ブロック経路の `truncateText` と同じ「合計」の上限。末尾の省略記号（suffix）は上限の上に足されるのではなく、上限の中に収まる。
    expect(entry?.text.length).toBeLessThanOrEqual(100_000);
  });

  // 【補足】壊れたペイロードがブロック経路を通る場合も、debugReason が付き続けることを確認する（#8823）。
  it('still stamps debugReason on the block path for malformed payloads (#8823)', () => {
    // Block-level `debugReason` stays load-bearing for the events that still
    // take the block path (and for legacy persisted blocks): dropping the
    // stamp in `appendStatusBlock` must not ship green.
    // 日本語
    // ブロック単位の `debugReason` は、今もブロック経路を通るイベント（と、過去に永続化されたブロック）にとって重要なまま。
    // `appendStatusBlock` でこの刻印を落としても通ってしまうようではいけない。
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'debug',
          debugReason: 'malformed_payload',
          text: 'broken frame payload',
        },
      ],
    );

    expect(state.unrecognizedDiagnostics).toEqual([]);
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toEqual(
      expect.objectContaining({
        kind: 'debug',
        debugReason: 'malformed_payload',
      }),
    );
  });

  // 【補足】クライアント側から dispatch した debug ブロックには debugReason を付けないことを確認する（上のテストの裏返し）。
  it('leaves client-dispatched debug blocks without a debugReason', () => {
    // The mirror of the test above, and the invariant that keeps Web Shell's
    // model-switch summary visible. Without it, defaulting the field in
    // `appendStatusBlock` (e.g. `event.debugReason ?? 'unrecognized_event'`)
    // passes every other test in both suites while silently tagging the
    // summary as unrecognized, which Web Shell then filters out.
    // 日本語
    // 上のテストの鏡像であり、Web Shell のモデル切り替えサマリーを表示し続けるための不変条件。
    // これが無いと、`appendStatusBlock` でフィールドに既定値を入れる（例: `event.debugReason ?? 'unrecognized_event'`）変更が
    // 両方のテストスイートを通ったまま、サマリーを黙って「未認識」と印付けしてしまい、Web Shell がそれを除外してしまう。
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'debug',
          text: 'Model switched to qwen3-coder-plus',
          source: 'model_switch_summary',
        },
      ],
    );

    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toEqual(
      expect.objectContaining({
        kind: 'debug',
        source: 'model_switch_summary',
      }),
    );
    expect(state.blocks[0]).not.toHaveProperty('debugReason');
  });

  // 【補足】memory_changed を、閉じた列挙（closed-enum、決められた値だけ）の scope と mode で正規化する。
  it('normalizes memory_changed with closed-enum scope + mode', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('memory_changed', {
        scope: 'workspace',
        filePath: '/work/QWEN.md',
        mode: 'append',
        bytesWritten: 42,
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.memory.changed',
        scope: 'workspace',
        filePath: '/work/QWEN.md',
        mode: 'append',
        bytesWritten: 42,
      }),
    ]);
  });

  // 【補足】ワークスペースの remember 操作から来る管理メモリ（managed memory）の memory_changed を正規化する。
  it('normalizes managed memory_changed from workspace remember', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('memory_changed', {
        scope: 'managed',
        source: 'workspace_memory_remember',
        taskId: 'remember-123',
        touchedScopes: ['project'],
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.memory.changed',
        scope: 'managed',
        source: 'workspace_memory_remember',
        taskId: 'remember-123',
        touchedScopes: ['project'],
      }),
    ]);
  });

  // 【補足】壊れた管理メモリの memory_changed は受け付けない（debug に落とす）。
  it('rejects malformed managed memory_changed payloads', () => {
    for (const data of [
      {
        scope: 'managed',
        source: 'workspace_memory_remember',
        touchedScopes: ['project'],
      },
      {
        scope: 'managed',
        source: 'workspace_memory_remember',
        taskId: 'remember-123',
        touchedScopes: ['bad'],
      },
    ]) {
      const events = normalizeDaemonEvent(envelopeOf('memory_changed', data));
      expect(events[0]).toMatchObject({ type: 'debug' });
    }
  });

  // 【補足】agent_changed（サブエージェント定義の作成・更新・削除）を正規化する。
  it('normalizes agent_changed for create/update/delete', () => {
    for (const change of ['created', 'updated', 'deleted'] as const) {
      const events = normalizeDaemonEvent(
        envelopeOf('agent_changed', {
          change,
          name: 'reviewer',
          level: 'project',
        }),
      );
      expect(events).toEqual([
        expect.objectContaining({
          type: 'workspace.agent.changed',
          change,
          name: 'reviewer',
          level: 'project',
        }),
      ]);
    }
  });

  // 【補足】tool_toggled（ツールの有効/無効切り替え）を正規化する。
  it('normalizes tool_toggled', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('tool_toggled', { toolName: 'Bash', enabled: false }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.tool.toggled',
        toolName: 'Bash',
        enabled: false,
      }),
    ]);
  });

  // 【補足】settings_changed に付くスキル切り替えの変更メタデータを正規化する。
  it('normalizes skill-toggle mutation metadata on settings_changed', () => {
    const mutation = {
      id: 'mutation-1',
      kind: 'skill_toggle',
      skills: [{ name: 'web-search', enabled: true }],
      activation: 'applied',
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    };
    const events = normalizeDaemonEvent(
      envelopeOf('settings_changed', {
        key: 'skills.disabled',
        value: [],
        scope: 'workspace',
        mutation,
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.settings.changed',
        key: 'skills.disabled',
        scope: 'workspace',
        value: [],
        mutation,
      }),
    ]);
  });

  // 【補足】スキル切り替えメタデータが壊れていても、settings_changed イベント自体は残すことを確認する。
  it('keeps settings_changed when skill-toggle mutation metadata is malformed', () => {
    const validMutation = {
      id: 'mutation-1',
      kind: 'skill_toggle',
      skills: [{ name: 'web-search', enabled: true }],
      activation: 'applied',
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    };
    const malformed = [
      { kind: 'skill_toggle' },
      { ...validMutation, kind: 'other' },
      { ...validMutation, activation: 'soon' },
      { ...validMutation, skills: [] },
      { ...validMutation, skills: 'not-an-array' },
      { ...validMutation, sessionsFailed: Number.POSITIVE_INFINITY },
      { ...validMutation, skills: [{ name: '', enabled: true }] },
      {
        ...validMutation,
        skills: [{ name: 'web-search', enabled: 'yes' }],
      },
    ];
    for (const mutation of malformed) {
      const events = normalizeDaemonEvent(
        envelopeOf('settings_changed', {
          key: 'skills.disabled',
          value: ['skill-a'],
          scope: 'workspace',
          mutation,
        }),
      );
      expect(events).toEqual([
        expect.objectContaining({
          type: 'workspace.settings.changed',
          key: 'skills.disabled',
          value: ['skill-a'],
        }),
      ]);
      expect(events[0]).not.toHaveProperty('mutation');
    }
  });

  // 【補足】settings_reloaded を設定の再読み込み合図（refresh signal）として正規化する。
  it('normalizes settings_reloaded as a settings refresh signal', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('settings_reloaded', {
        env: { updatedKeys: ['OPENAI_API_KEY'], removedKeys: [] },
        changedKeys: ['env', 'hooks'],
        childReloaded: true,
        sessionsRefreshed: ['session-1'],
        sessionsSkipped: [],
      }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.settings.changed',
        key: 'settings_reloaded',
        scope: 'workspace',
        value: expect.objectContaining({
          childReloaded: true,
          sessionsRefreshed: ['session-1'],
        }) as unknown,
      }),
    ]);
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: 'debug' }),
    );
  });

  // 【補足】workspace_initialized（ワークスペース初期化）の操作内容を正規化する。
  it('normalizes workspace_initialized actions', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('workspace_initialized', { path: '/w', action: 'created' }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.initialized',
        path: '/w',
        action: 'created',
      }),
    ]);
  });

  // 【補足】trust_change_requested（フォルダー信頼設定の変更要求）を正規化する。
  it('normalizes trust_change_requested', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('trust_change_requested', {
        workspaceCwd: '/w',
        desiredState: 'untrusted',
        reason: 'remote client request',
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.trust.change.requested',
        workspaceCwd: '/w',
        desiredState: 'untrusted',
        reason: 'remote client request',
      }),
    ]);
  });

  // 【補足】github_setup_completed（GitHub 連携セットアップ完了）を正規化する。
  it('normalizes github_setup_completed', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('github_setup_completed', {
        releaseTag: 'v1.2.3',
        readmeUrl:
          'https://github.com/QwenLM/qwen-code-action/blob/v1.2.3/README.md#quick-start',
        workflows: [
          {
            path: '.github/workflows/qwen-dispatch.yml',
            status: 'written',
            sizeBytes: 12,
          },
        ],
        gitignore: { path: '.gitignore', status: 'updated' },
        warnings: [],
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.github.setup.completed',
        releaseTag: 'v1.2.3',
      }),
    ]);
  });

  // 【補足】mcp_budget_warning（MCP サーバーの資源予算の警告）を、mode の列挙値付きで正規化する。
  it('normalizes mcp_budget_warning with mode enum', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('mcp_budget_warning', {
        liveCount: 6,
        reservedCount: 2,
        budget: 8,
        thresholdRatio: 0.75,
        mode: 'warn',
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'workspace.mcp.budget_warning',
        liveCount: 6,
        budget: 8,
        mode: 'warn',
      }),
    ]);
  });

  // 【補足】mcp_child_refused_batch（起動を拒否された MCP 子プロセス）を、拒否されたサーバー一覧付きで正規化する。
  it('normalizes mcp_child_refused_batch with refusedServers list', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('mcp_child_refused_batch', {
        refusedServers: [
          { name: 'github', transport: 'stdio', reason: 'budget_exhausted' },
        ],
        budget: 4,
        liveCount: 4,
        reservedCount: 0,
        mode: 'enforce',
      }),
    );
    expect(events[0]).toMatchObject({
      type: 'workspace.mcp.child_refused',
      budget: 4,
      refusedServers: [
        { name: 'github', transport: 'stdio', reason: 'budget_exhausted' },
      ],
    });
  });

  // 【補足】MCP サーバーの再起動（mcp_server_restarted）と再起動拒否（restart_refused）を正規化する。
  it('normalizes mcp_server_restarted and restart_refused', () => {
    const restarted = normalizeDaemonEvent(
      envelopeOf('mcp_server_restarted', {
        serverName: 'github',
        durationMs: 142,
      }),
    );
    expect(restarted[0]).toMatchObject({
      type: 'workspace.mcp.server_restarted',
      serverName: 'github',
      durationMs: 142,
    });
    const refused = normalizeDaemonEvent(
      envelopeOf('mcp_server_restart_refused', {
        serverName: 'github',
        reason: 'in_flight',
      }),
    );
    expect(refused[0]).toMatchObject({
      type: 'workspace.mcp.server_restart_refused',
      reason: 'in_flight',
    });
  });

  // 【補足】拡張機能のインストールのライフサイクル（開始・成功・失敗など）の詳細を正規化する。
  it('normalizes extension install lifecycle details', () => {
    const installed = normalizeDaemonEvent(
      envelopeOf('extensions_changed', {
        refreshed: 1,
        failed: 0,
        status: 'installed',
        source: 'owner/repo',
        name: 'test-extension',
        version: '1.2.3',
      }),
    );
    expect(installed[0]).toMatchObject({
      type: 'workspace.extensions.changed',
      refreshed: 1,
      failed: 0,
      status: 'installed',
      source: 'owner/repo',
      name: 'test-extension',
      version: '1.2.3',
    });

    const updated = normalizeDaemonEvent(
      envelopeOf('extensions_changed', {
        refreshed: 1,
        failed: 0,
        status: 'updated',
        name: 'test-extension',
        version: '1.2.4',
      }),
    );
    expect(updated[0]).toMatchObject({
      type: 'workspace.extensions.changed',
      status: 'updated',
      name: 'test-extension',
      version: '1.2.4',
    });

    const failed = normalizeDaemonEvent(
      envelopeOf('extensions_changed', {
        refreshed: 0,
        failed: 0,
        status: 'failed',
        source: 'owner/repo',
        error: 'install failed',
      }),
    );
    expect(failed[0]).toMatchObject({
      type: 'workspace.extensions.changed',
      status: 'failed',
      source: 'owner/repo',
      error: 'install failed',
    });
  });

  // 【補足】デバイスフロー認証（device flow、別端末でコードを入力するログイン方式）のライフサイクル
  // （開始 → 待機要求（throttled）→ 承認）を正規化する。
  it('normalizes auth_device_flow lifecycle (started → throttled → authorized)', () => {
    const started = normalizeDaemonEvent(
      envelopeOf('auth_device_flow_started', {
        deviceFlowId: 'df-1',
        providerId: 'qwen',
        expiresAt: 1_900_000_000_000,
      }),
    );
    expect(started[0]).toMatchObject({
      type: 'auth.device_flow.started',
      providerId: 'qwen',
    });

    const throttled = normalizeDaemonEvent(
      envelopeOf('auth_device_flow_throttled', {
        deviceFlowId: 'df-1',
        intervalMs: 10_000,
      }),
    );
    expect(throttled[0]).toMatchObject({
      type: 'auth.device_flow.throttled',
      intervalMs: 10_000,
    });

    const authorized = normalizeDaemonEvent(
      envelopeOf('auth_device_flow_authorized', {
        deviceFlowId: 'df-1',
        providerId: 'qwen',
        accountAlias: 'alice',
      }),
    );
    expect(authorized[0]).toMatchObject({
      type: 'auth.device_flow.authorized',
      accountAlias: 'alice',
    });
  });

  // 【補足】auth_device_flow_failed を、閉じた列挙の errorKind 付きで正規化する。
  it('normalizes auth_device_flow_failed with closed-enum errorKind', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('auth_device_flow_failed', {
        deviceFlowId: 'df-1',
        errorKind: 'expired_token',
        hint: 'restart the device flow',
      }),
    );
    expect(events[0]).toMatchObject({
      type: 'auth.device_flow.failed',
      errorKind: 'expired_token',
      hint: 'restart the device flow',
    });
  });

  // 【補足】将来追加される未知の errorKind 値も捨てずに観測できるよう残すことを確認する（前方互換）。
  it('keeps future auth_device_flow_failed errorKind values observable', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('auth_device_flow_failed', {
        deviceFlowId: 'df-1',
        errorKind: 'future_rate_limit',
      }),
    );
    expect(events[0]).toMatchObject({
      type: 'auth.device_flow.failed',
      errorKind: 'future_rate_limit',
    });
  });

  // 【補足】必須フィールドが欠けたような壊れたペイロードは debug に落とす。
  it('falls back to debug for malformed payloads (e.g., missing required field)', () => {
    const events = normalizeDaemonEvent(
      envelopeOf('memory_changed', {
        scope: 'unknown-scope',
        filePath: '/x',
        mode: 'append',
        bytesWritten: 5,
      }),
    );
    expect(events[0]).toMatchObject({ type: 'debug' });
  });

  // 【補足】ツール名が `mcp__<サーバー名>__<ツール名>` の形なら、MCP 由来（provenance）だと推定することを確認する。
  it('infers mcp tool provenance from `mcp__<server>__<tool>` naming', () => {
    const events = normalizeDaemonEvent({
      id: 999,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          name: 'mcp__github__create_issue',
          title: 'Create Issue',
          status: 'running',
        },
      },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'tool.update',
      toolName: 'mcp__github__create_issue',
      provenance: 'mcp',
      serverId: 'github',
    });
  });

  // 【補足】daemon が session_died に errorKind を付けた場合、それをそのまま通すことを確認する。
  it('passes through errorKind on session_died when daemon stamps it', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_died',
      data: {
        sessionId: 's',
        reason: 'ACP child crashed',
        errorKind: 'init_timeout',
      },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'error',
      errorKind: 'init_timeout',
    });
  });

  // 【補足】セッションメタデータ・ワークスペース・認証のイベントでは、reducer がトランスクリプトブロックを作らない（no-op）ことを確認する。
  it('reducer is no-op on session-meta / workspace / auth events (no transcript blocks emitted)', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent(
          envelopeOf('memory_changed', {
            scope: 'workspace',
            filePath: '/x',
            mode: 'replace',
            bytesWritten: 1,
          }),
        ),
        ...normalizeDaemonEvent(
          envelopeOf('approval_mode_changed', {
            sessionId: 's',
            previous: 'default',
            next: 'plan',
            persisted: false,
          }),
        ),
        ...normalizeDaemonEvent(
          envelopeOf('auth_device_flow_started', {
            deviceFlowId: 'df',
            providerId: 'qwen',
            expiresAt: 1_900_000_000_000,
          }),
        ),
      ],
      { now: 2 },
    );
    // No transcript blocks pushed — sidechannel state subscribers handle these.
    // トランスクリプトブロックは追加されない。これらはサイドチャネルの状態購読者が処理する。
    expect(state.blocks).toEqual([]);
    // lastEventId still advanced (monotonic invariant preserved).
    // lastEventId は進む（単調増加の不変条件は守られる）。
    expect(state.lastEventId).toBe(100);
  });
});

// 【補足】PR-B: 時刻スキーマの検証。daemon 側の時刻（serverTimestamp）と、クライアントが受信した時刻（clientReceivedAt）の
// 取り出し・優先順位・ブロックへの反映を確認するテスト群。
describe('daemon UI time schema (PR-B)', () => {
  // 【補足】エンベロープの _meta から serverTimestamp を取り出し、ブロックまで伝えることを確認する。
  it('extracts serverTimestamp from envelope _meta and propagates to blocks', () => {
    const eventWithMeta = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      _meta: { serverTimestamp: 1_900_000_000_000 },
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hi' },
        },
      },
    } as never);
    expect(eventWithMeta[0]).toMatchObject({
      type: 'assistant.text.delta',
      serverTimestamp: 1_900_000_000_000,
    });

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      eventWithMeta,
      { now: 2 },
    );
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      serverTimestamp: 1_900_000_000_000,
      clientReceivedAt: 2,
      createdAt: 2,
    });
  });

  // 【補足】エンベロープに無ければ data._meta（sessionUpdate がネストしている位置）を代替として使う。
  it('extracts serverTimestamp from data._meta as fallback (sessionUpdate nested location)', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        _meta: { serverTimestamp: 1_888_888_888_888 },
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'user.text.delta',
      serverTimestamp: 1_888_888_888_888,
    });
  });

  // 【補足】ACP の update._meta.timestamp からも serverTimestamp を取り出す。
  it('extracts serverTimestamp from ACP update _meta timestamp', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          _meta: { timestamp: 1_780_905_333_596 },
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    });
    expect(events[0]).toMatchObject({
      type: 'user.text.delta',
      serverTimestamp: 1_780_905_333_596,
    });
  });

  // 【補足】ネストした ACP update の時刻を、エンベロープ側の代替値より優先する。
  it('prefers the nested ACP update timestamp over envelope fallbacks', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        timestamp: 2_000,
        _meta: { timestamp: 3_000 },
        update: {
          timestamp: 4_000,
          _meta: { timestamp: 1_000 },
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    } as never);

    expect(events[0]).toMatchObject({ serverTimestamp: 1_000 });
  });

  // 【補足】数値・数値文字列・ISO 8601 文字列のどの形式の時刻でも受け付けることを確認する。
  it.each([1_780_905_333_596, '1780905333596', '2026-06-08T07:55:33.596Z'])(
    'extracts transcript-page timestamp %s',
    (timestamp) => {
      const events = normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          timestamp,
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      } as never);

      expect(events[0]).toMatchObject({
        type: 'user.text.delta',
        serverTimestamp: 1_780_905_333_596,
      });
    },
  );

  // 【補足】既存のテキストブロックに、後から届いた serverTimestamp を補完（backfill）する。
  it('backfills serverTimestamp onto an existing text block', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'hel' },
          },
        },
      }),
    );

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            _meta: { timestamp: 1_780_910_319_876 },
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'lo' },
          },
        },
      }),
    );

    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'hello',
      eventId: 2,
      serverTimestamp: 1_780_910_319_876,
    });
  });

  // 【補足】assistant.done が、既に付いている assistant ブロックの時刻を上書きしないことを確認する。
  it('does not let assistant.done overwrite an existing assistant timestamp', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            _meta: { timestamp: 1_000 },
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          },
        },
      }),
    );

    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'assistant.done',
        reason: 'end_turn',
        eventId: 2,
        serverTimestamp: 5_000,
      },
    ]);

    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'done',
      streaming: false,
      eventId: 2,
      serverTimestamp: 1_000,
    });
  });

  // 【補足】アクティブな assistant ブロックが時刻を持たないときは、assistant.done の時刻を使う。
  it('uses assistant.done timestamp when the active assistant block has none', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          },
        },
      }),
    );

    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'assistant.done',
        reason: 'end_turn',
        eventId: 2,
        serverTimestamp: 5_000,
      },
    ]);

    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'done',
      streaming: false,
      eventId: 2,
      serverTimestamp: 5_000,
    });
  });

  // 【補足】エンベロープのトップレベルにある時刻フィールドも取り出す。
  it('extracts serverTimestamp from top-level envelope field when present', () => {
    const events = normalizeDaemonEvent({
      id: 3,
      v: 1,
      type: 'model_switched',
      serverTimestamp: 1_777_777_777_777,
      data: { sessionId: 's', modelId: 'qwen-coder-flash' },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'model.changed',
      serverTimestamp: 1_777_777_777_777,
    });
  });

  // 【補足】時刻が無いエンベロープでは serverTimestamp を undefined にする（古い daemon との前方互換）。
  it('defaults serverTimestamp undefined when envelope has none (forward-compat with older daemons)', () => {
    const events = normalizeDaemonEvent({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'no ts' },
        },
      },
    });
    expect(events[0]).not.toHaveProperty('serverTimestamp');
  });

  // 【補足】selectTranscriptBlocksOrderedByEventId() が、到着順ではなくイベント ID 順に並べることを確認する（リプレイで順序が乱れた場合）。
  it('selectTranscriptBlocksOrderedByEventId sorts by eventId, ignoring out-of-order arrival', async () => {
    const { selectTranscriptBlocksOrderedByEventId } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    // Push 3 blocks; insert ids in mixed arrival order (replay scenario)
    // 3 つのブロックを追加する。ID は到着順がばらばらになるよう混ぜて入れる（リプレイの状況を模す）。
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 10,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'ten' },
            },
          },
        } as never),
      ],
      { now: 2 },
    );
    // simulate a later (higher id) event arriving first, then earlier replayed
    // 後の（ID の大きい）イベントが先に届き、その後で前のイベントがリプレイされた状況を模す。
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 20,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 't',
              title: 'twenty',
              status: 'completed',
            },
          },
        } as never),
      ],
      { now: 3 },
    );
    // Append a third with id between the two (would normally arrive earlier
    // but replay delivered it out-of-order).
    // 日本語
    // 2 つの ID の間の ID を持つ 3 つ目を追加する（本来なら先に届くはずが、リプレイで順序が入れ替わった）。
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 15,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'fifteen' },
            },
          },
        } as never),
      ],
      { now: 4 },
    );

    const ordered = selectTranscriptBlocksOrderedByEventId(state);
    const eventIds = ordered.map((b) => b.eventId);
    expect(eventIds).toEqual([10, 15, 20]);
  });

  // 【補足】formatBlockTimestamp() は clientReceivedAt より serverTimestamp を優先して表示することを確認する。
  it('formatBlockTimestamp prefers serverTimestamp over clientReceivedAt', async () => {
    const { formatBlockTimestamp } = await import(
      '../../src/daemon/ui/index.js'
    );
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      _meta: { serverTimestamp: 1_900_000_000_000 },
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'x' },
        },
      },
    } as never);
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 2 },
    );
    const formatted = formatBlockTimestamp(state.blocks[0]!, {
      locale: 'en-US',
      timeZone: 'UTC',
      dateStyle: 'long',
      timeStyle: 'medium',
    });
    // 1_900_000_000_000 ms = March 17, 2030 UTC
    // 1_900_000_000_000 ミリ秒 = 2030 年 3 月 17 日（UTC）
    expect(formatted).toContain('2030');
    expect(formatted).toContain('March');
  });
});

// 【補足】PR-E: reducer の状態機械（state machine）の検証。実行中ツールの追跡（currentToolCallId）、
// キャンセルの伝播、再同期（resync）待ち状態、履歴の切り捨て通知、承認モードの反映などを確認する。
describe('daemon UI reducer state machine (PR-E)', () => {
  // 【補足】ツールが実行中（in-flight）になる・終わるのに合わせて currentToolCallId（現在実行中のツール）が更新されることを確認する。
  it('tracks currentToolCallId as tools enter and leave in-flight', async () => {
    const { selectCurrentTool } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'long task',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    expect(state.currentToolCallId).toBe('call-1');
    expect(selectCurrentTool(state)).toMatchObject({
      kind: 'tool',
      toolCallId: 'call-1',
      status: 'running',
    });

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'completed',
          },
        },
      } as never),
      { now: 3 },
    );
    expect(state.currentToolCallId).toBeUndefined();
    expect(selectCurrentTool(state)).toBeUndefined();
  });

  // 【補足】現在のツールが完了したら、まだ実行中の別のツールに currentToolCallId を切り替えることを確認する。
  it('falls back to another in-flight tool when the current one completes', async () => {
    const { selectCurrentTool } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-a',
              title: 'first task',
              status: 'running',
            },
          },
        } as never),
        ...normalizeDaemonEvent({
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call-b',
              title: 'second task',
              status: 'running',
            },
          },
        } as never),
      ],
      { now: 2 },
    );
    expect(state.currentToolCallId).toBe('call-b');

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-b',
            status: 'completed',
          },
        },
      } as never),
      { now: 3 },
    );

    expect(state.currentToolCallId).toBe('call-a');
    expect(selectCurrentTool(state)).toMatchObject({ toolCallId: 'call-a' });
  });

  // 【補足】アプリケーション層のキャンセル（reason: cancelled）では、実行中のツールを cancelled にすることを確認する。
  it('marks in-flight tools cancelled on application-layer cancellation (reason: cancelled)', () => {
    // wenshao R3 (qwen3.7-max) PR #4353: cancellation propagation now
    // scopes to application-layer reasons only — `cancelled` (explicit
    // abort) and `error`. Transport-layer reasons `stream_ended` and
    // `reconnected` no longer flip in-flight tools to cancelled,
    // because the daemon-side tool is still running and SSE replay
    // will deliver the real terminal status.
    // 日本語
    // wenshao R3（qwen3.7-max）PR #4353: キャンセルの伝播は、アプリケーション層の理由 —— `cancelled`（明示的な中止）と `error` —— だけに限定された。
    // トランスポート層の理由 `stream_ended` と `reconnected` では、実行中のツールを cancelled に変えなくなった。
    // daemon 側ではツールがまだ動いており、SSE のリプレイが本当の終了状態を届けてくれるため。
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'long task',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'cancelled' }],
      { now: 3 },
    );

    expect(state.currentToolCallId).toBeUndefined();
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      status: 'cancelled',
    });
  });

  // 【補足】イベントの取りこぼしを検知したら「再同期が必要（resync-required）」状態に入り、以降の非終了系の差分（delta）を無視することを確認する。
  // 欠けた状態の上に差分を積むと、表示が壊れるため。
  it('enters resync-required state and skips later non-terminal deltas', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'long task',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 5,
          v: 1,
          type: 'state_resync_required',
          data: {
            reason: 'ring_evicted',
            lastDeliveredId: 1,
            earliestAvailableId: 4,
          },
        } as never),
        ...normalizeDaemonEvent({
          id: 6,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'stale delta' },
            },
          },
        } as never),
      ],
      { now: 3 },
    );

    expect(state.awaitingResync).toBe(true);
    expect(state.resyncRequiredCount).toBe(1);
    expect(state.lastResyncRequired).toEqual({
      reason: 'ring_evicted',
      lastDeliveredId: 1,
      earliestAvailableId: 4,
    });
    expect(state.lastEventId).toBe(6);
    expect(state.blocks).toMatchObject([
      { kind: 'tool', status: 'cancelled' },
      {
        kind: 'error',
        text: expect.stringContaining('State resync required') as string,
      },
    ]);
    expect(JSON.stringify(state.blocks)).not.toContain('stale delta');
  });

  // 【補足】履歴の切り捨て（history truncation）は status として表示し、再同期状態には入らないことを確認する。
  it('projects history truncation as status without entering resync', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'history_truncated',
      data: {
        reason: 'replay_window_exceeded',
        truncatedEvents: 4,
        retainedEvents: 2,
        maxBytes: 512,
        truncatedTurns: 2,
        fullTranscriptAvailable: true,
      },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: 'status',
        source: 'history_truncated',
        text: expect.stringContaining(
          'History truncated in replay history',
        ) as string,
        data: expect.objectContaining({ truncatedTurns: 2 }),
      }),
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
      { now: 2 },
    );

    expect(state.awaitingResync).toBe(false);
    expect(state.resyncRequiredCount).toBe(0);
    expect(state.blocks).toMatchObject([
      {
        kind: 'status',
        text: expect.stringContaining('History truncated') as string,
      },
    ]);
    expect(daemonUiEventToTerminalText(events[0])).toContain(
      'History truncated',
    );
  });

  // 【補足】ライブ中の切り捨てを正確な文言で説明し、構造化データも保持することを確認する。
  it('describes live truncation precisely and preserves structured data', () => {
    const data = {
      reason: 'replay_window_exceeded',
      scope: 'live_journal',
      truncatedEvents: 16_371,
      retainedEvents: 10_000,
      maxBytes: 8_388_608,
      maxEvents: 10_000,
      fullTranscriptAvailable: true,
    };
    const [event] = normalizeDaemonEvent({
      v: 1,
      type: 'history_truncated',
      data,
    } as never);

    expect(event).toMatchObject({
      type: 'status',
      source: 'history_truncated',
      data,
      text: expect.stringContaining(
        'kept the latest 10000 source events and dropped 16371 older source events',
      ) as string,
    });
    expect((event as { text: string }).text).toContain(
      'limits: 10000 replay entries / 8388608 bytes',
    );
    expect((event as { text: string }).text).toContain(
      'Complete content remains available after the turn finishes.',
    );
  });

  // 【補足】完全なトランスクリプトが取得できない場合は、「回復できる」と約束する文言を出さない。
  it('does not promise recovery when a full transcript is unavailable', () => {
    const [event] = normalizeDaemonEvent({
      v: 1,
      type: 'history_truncated',
      data: {
        reason: 'replay_window_exceeded',
        scope: 'live_journal',
        truncatedEvents: 1,
        retainedEvents: 2,
        maxBytes: 512,
        maxEvents: 2,
        fullTranscriptAvailable: false,
      },
    } as never);

    expect((event as { text: string }).text).toContain(
      'not available for automatic recovery',
    );
    expect((event as { text: string }).text).not.toContain(
      'remains available after the turn finishes',
    );
  });

  // 【補足】将来追加される未知の切り捨てスコープに対しては、リプレイの所有を推定しない。
  it('does not infer replay ownership for a future truncation scope', () => {
    const [event] = normalizeDaemonEvent({
      v: 1,
      type: 'history_truncated',
      data: {
        reason: 'replay_window_exceeded',
        scope: 'future_scope',
        truncatedEvents: 1,
        retainedEvents: 2,
        maxBytes: 512,
        fullTranscriptAvailable: true,
      },
    } as never);

    expect((event as { text: string }).text).toContain('History truncated:');
    expect((event as { text: string }).text).not.toContain('live turn');
    expect((event as { text: string }).text).not.toContain('replay history');
  });

  // 【補足】壊れた履歴切り捨てのペイロードは debug に回す。
  it('routes malformed history truncation payloads to debug', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'history_truncated',
      data: {
        reason: 'replay_window_exceeded',
        truncatedEvents: '4',
        retainedEvents: 2,
        maxBytes: 512,
        fullTranscriptAvailable: true,
      },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        text: 'history_truncated: malformed history_truncated payload',
      }),
    ]);
  });

  // 【補足】任意（optional）フィールドが壊れている場合も debug に回す。
  it('routes malformed optional history truncation fields to debug', () => {
    for (const extra of [{ scope: 5 }, { maxEvents: -1 }, { maxEvents: 1.5 }]) {
      const events = normalizeDaemonEvent({
        v: 1,
        type: 'history_truncated',
        data: {
          reason: 'replay_window_exceeded',
          truncatedEvents: 4,
          retainedEvents: 2,
          maxBytes: 512,
          fullTranscriptAvailable: true,
          ...extra,
        },
      } as never);
      expect(events).toEqual([
        expect.objectContaining({
          type: 'debug',
          text: 'history_truncated: malformed history_truncated payload',
        }),
      ]);
    }
  });

  // 【補足】session.approval_mode.changed イベントから、状態の approvalMode を更新（ミラー）することを確認する。
  it('mirrors approval mode from session.approval_mode.changed event', async () => {
    const { selectApprovalMode } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    expect(selectApprovalMode(state)).toBeUndefined();

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'approval_mode_changed',
        data: {
          sessionId: 's',
          previous: 'default',
          next: 'plan',
          persisted: false,
        },
      } as never),
      { now: 2 },
    );
    expect(state.approvalMode).toBe('plan');
    expect(selectApprovalMode(state)).toBe('plan');

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'approval_mode_changed',
        data: {
          sessionId: 's',
          previous: 'plan',
          next: 'yolo',
          persisted: true,
        },
      } as never),
      { now: 3 },
    );
    expect(selectApprovalMode(state)).toBe('yolo');
  });

  // 【補足】reason=cancelled の assistant.done で、実行中のツールブロックにキャンセルが伝播することを確認する。
  it('propagates cancellation to in-flight tool blocks on assistant.done with reason=cancelled', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    // Two tools in flight + one already completed
    // 実行中のツール 2 つと、既に完了したツール 1 つ。
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'a',
              title: 'A',
              status: 'running',
            },
          },
        } as never),
        ...normalizeDaemonEvent({
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'b',
              title: 'B',
              status: 'pending',
            },
          },
        } as never),
        ...normalizeDaemonEvent({
          id: 3,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'c',
              title: 'C',
              status: 'completed',
            },
          },
        } as never),
      ],
      { now: 2 },
    );

    // Cancel — propagation should mark a/b as cancelled, leave c untouched.
    // キャンセルする。伝播で a と b は cancelled になり、c はそのまま。
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'cancelled' }],
      { now: 3 },
    );

    const toolBlocks = state.blocks.filter(
      (b): b is Extract<DaemonTranscriptBlock, { kind: 'tool' }> =>
        b.kind === 'tool',
    );
    const a = toolBlocks.find((b) => b.toolCallId === 'a')!;
    const b = toolBlocks.find((b2) => b2.toolCallId === 'b')!;
    const c = toolBlocks.find((b3) => b3.toolCallId === 'c')!;
    expect(a.status).toBe('cancelled');
    expect(b.status).toBe('cancelled');
    expect(c.status).toBe('completed');
    expect(state.currentToolCallId).toBeUndefined();
  });

  // 【補足】未知のツールステータスでは currentToolCallId をクリアしない（前方互換: 新しい daemon の新ステータスに備える）。
  it('forward-compat: unknown tool status does NOT clear currentToolCallId', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'a',
            title: 'A',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    expect(state.currentToolCallId).toBe('a');

    // Daemon emits a future 'paused' status the SDK doesn't know.
    // daemon が、SDK の知らない将来のステータス 'paused' を送る。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'a',
            status: 'paused',
          },
        },
      } as never),
      { now: 3 },
    );
    // currentToolCallId should remain — unknown status is forward-compat.
    // currentToolCallId は残るべき。未知のステータスは前方互換として扱う。
    expect(state.currentToolCallId).toBe('a');
  });

  // 【補足】reason を持たない assistant.done ではキャンセルを伝播しない（通常の完了）。
  it('explicit assistant.done without reason does NOT propagate cancellation', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'a',
              title: 'A',
              status: 'running',
            },
          },
        } as never),
      ],
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'end_turn' }],
      { now: 3 },
    );
    const toolBlock = state.blocks.find(
      (b): b is Extract<DaemonTranscriptBlock, { kind: 'tool' }> =>
        b.kind === 'tool',
    )!;
    expect(toolBlock.status).toBe('running');
    expect(state.currentToolCallId).toBe('a');
  });
});

// 【補足】PR-C: ツールプレビューの分類（taxonomy）の検証。createDaemonToolPreview() が、ツール名と入力の形から
// file_diff / file_read / web_fetch / mcp_invocation / todo / command などの種類（kind）を推定することを確認する。
describe('daemon UI tool preview taxonomy (PR-C)', () => {
  // 【補足】Anthropic 形式の oldText/newText を持つ入力を file_diff（ファイル差分）と判定する。
  it('detects file_diff from Anthropic-style oldText/newText', () => {
    const preview = createDaemonToolPreview({
      path: '/work/foo.ts',
      oldText: 'const x = 1',
      newText: 'const x = 2',
    });
    expect(preview).toMatchObject({
      kind: 'file_diff',
      path: '/work/foo.ts',
      oldText: 'const x = 1',
      newText: 'const x = 2',
    });
  });

  // 【補足】qwen の edit ツールの old_string/new_string 引数も file_diff と判定する。
  it('detects file_diff from qwen edit old_string/new_string args', () => {
    expect(
      createDaemonToolPreview(
        {
          file_path: '/work/foo.ts',
          old_string: 'const x = 1',
          new_string: 'const x = 2',
        },
        { toolName: 'edit' },
      ),
    ).toMatchObject({
      kind: 'file_diff',
      path: '/work/foo.ts',
      oldText: 'const x = 1',
      newText: 'const x = 2',
    });
  });

  // 【補足】パッチ文字列（unified diff）からも file_diff と判定する。
  it('detects file_diff from patch text', () => {
    const preview = createDaemonToolPreview({
      filePath: '/work/bar.ts',
      patch: '--- a/bar.ts\n+++ b/bar.ts\n@@ -1 +1 @@\n-old\n+new\n',
    });
    expect(preview).toMatchObject({
      kind: 'file_diff',
      path: '/work/bar.ts',
      patch: expect.stringContaining('---') as string,
    });
  });

  // 【補足】ツール名と範囲（lineRange）から file_read（ファイル読み込み）と判定する。
  it('detects file_read from tool name + range (lineRange)', () => {
    const preview = createDaemonToolPreview(
      { path: '/work/x.md', lineRange: [10, 20] },
      { toolName: 'Read' },
    );
    expect(preview).toMatchObject({
      kind: 'file_read',
      path: '/work/x.md',
      range: [10, 20],
    });
  });

  // 【補足】offset/limit の組から file_read と判定し、表示用に 1 始まりの範囲へ変換することを確認する。
  it('detects file_read from offset/limit pair with 1-based range conversion', () => {
    // wenshao R4 (qwen3.7-max): `range` is 1-based inclusive per the
    // `DaemonToolPreview.file_read` type doc. The detector converts
    // daemon-emitted 0-based offset+limit to that contract. For
    // offset=100, limit=50 the displayed range is "lines 101-150".
    // 日本語
    // wenshao R4（qwen3.7-max）: `DaemonToolPreview.file_read` 型のドキュメントどおり、`range` は 1 始まりで両端を含む。
    // 検出器は daemon が送る 0 始まりの offset+limit をその契約に変換する。offset=100, limit=50 なら表示範囲は「101〜150 行」になる。
    const preview = createDaemonToolPreview(
      { path: '/work/y.md', offset: 100, limit: 50 },
      { toolName: 'View' },
    );
    expect(preview).toMatchObject({
      kind: 'file_read',
      path: '/work/y.md',
      range: [101, 150],
    });
  });

  // 【補足】スキーム（https:// 等）付きの URL から web_fetch と判定する。
  it('detects web_fetch from URL with scheme', () => {
    const preview = createDaemonToolPreview({
      url: 'https://api.example.com/data',
      method: 'POST',
    });
    expect(preview).toMatchObject({
      kind: 'web_fetch',
      url: 'https://api.example.com/data',
      method: 'POST',
    });
  });

  // 【補足】スキームの無い相対 URL では web_fetch と判定しない（誤検出防止）。
  it('does NOT detect web_fetch from relative URL (no scheme)', () => {
    const preview = createDaemonToolPreview({
      url: '/relative/path',
    });
    expect(preview.kind).not.toBe('web_fetch');
  });

  // 【補足】`mcp__<server>__<tool>` 形式のツール名から mcp_invocation（MCP ツール呼び出し）と判定する。
  it('detects mcp_invocation from mcp__<server>__<tool> naming', () => {
    const preview = createDaemonToolPreview(
      { arguments: { issueTitle: 'Bug report' } },
      { toolName: 'mcp__github__create_issue' },
    );
    expect(preview).toMatchObject({
      kind: 'mcp_invocation',
      serverId: 'github',
      toolName: 'create_issue',
    });
    expect((preview as { argsSummary?: string }).argsSummary).toContain(
      'issueTitle',
    );
  });

  // 【補足】MCP 引数の構造化サマリーが、伏せ字済みかつ 1 行に収まっていることを確認する。
  it('keeps structured MCP argument summaries redacted and single-line', () => {
    const preview = createDaemonToolPreview(
      {
        arguments: {
          issue: {
            title: 'Bug report',
            apiKey: 'CHAT_TRANSCRIPT_TEST_SECRET_DO_NOT_EXPORT',
          },
        },
      },
      { toolName: 'mcp__github__create_issue' },
    );

    expect(preview).toMatchObject({
      kind: 'mcp_invocation',
      argsSummary: 'issue={"title":"Bug report","apiKey":"[redacted]"}',
    });
    expect((preview as { argsSummary?: string }).argsSummary).not.toContain(
      '\n',
    );
  });

  // 【補足】型付きプレビューから、秘密情報の MCP 引数を伏せ字にすることを確認する。
  it('redacts sensitive MCP arguments from the typed preview', () => {
    const preview = createDaemonToolPreview(
      { arguments: { apiKey: 'CHAT_TRANSCRIPT_TEST_SECRET_DO_NOT_EXPORT' } },
      { toolName: 'mcp__github__create_issue' },
    );

    expect(preview).toMatchObject({
      kind: 'mcp_invocation',
      argsSummary: 'apiKey=[redacted]',
    });
    expect(JSON.stringify(preview)).not.toContain(
      'CHAT_TRANSCRIPT_TEST_SECRET_DO_NOT_EXPORT',
    );
  });

  // 【補足】型付きのツール結果テキストは、レンダラー側の content と二重に持つ前に長さを制限する。
  it('bounds typed tool result text before duplicating renderer content', () => {
    const content = (text: string) => [
      { type: 'content', content: { type: 'text', text } },
    ];

    expect(
      createDaemonToolResultPreview(undefined, content('visible')),
    ).toEqual({ kind: 'text', text: 'visible' });
    expect(
      createDaemonToolResultPreview(undefined, content('x'.repeat(100_001))),
    ).toBeUndefined();
  });

  // 【補足】シェル結果（shell_result）の構造化メタデータ（終了コード等）を保ちつつ、巨大なプレビュー文字列は上限で切り詰める。
  // large=false（空出力）と true（巨大出力）の両方で確認する。
  it.each([false, true])(
    'retains structured shell metadata while bounding large preview text: %s',
    (large) => {
      const text = large ? 'output '.repeat(100_000) : '';
      const result = {
        type: 'shell_result',
        version: 1,
        text,
        output: text,
        directory: '/workspace',
        exitCode: null,
        signal: 15,
        pid: 42,
        error: large ? 'error '.repeat(30_000) : null,
        outcome: 'cancelled',
        notices: ['Cancelled by user', text],
        truncated: false,
        outputFiles: ['/tmp/output.log'],
      };
      const preview = createDaemonToolResultPreview({
        ...result,
        internalPayload: 'x'.repeat(200_000),
      });
      expect(preview).not.toHaveProperty('result.internalPayload');
      expect(preview?.kind).toBe('shell_result');
      if (preview?.kind !== 'shell_result')
        throw new Error('Missing shell preview');
      expect(preview.result).toMatchObject({
        type: 'shell_result',
        version: 1,
        directory: '/workspace',
        exitCode: null,
        signal: 15,
        pid: 42,
        outcome: 'cancelled',
        notices: ['Cancelled by user', expect.any(String)],
        truncated: large,
        outputFiles: ['/tmp/output.log'],
      });
      const retainedText = [
        preview.result.text,
        preview.result.output,
        preview.result.error ?? '',
        ...preview.result.notices,
        preview.result.directory,
        ...preview.result.outputFiles,
      ].join('');
      expect(retainedText.length).toBeLessThanOrEqual(100_000);
      if (large) {
        expect(preview.result.output.length).toBeGreaterThan(0);
        expect(preview.result.output.length).toBeLessThan(text.length);
        expect(text.startsWith(preview.result.output)).toBe(true);
      } else {
        expect(preview.result).toEqual(result);
      }
      expect(result.truncated).toBe(false);
      expect(result.output).toBe(text);
    },
  );

  // 【補足】構造化シェルプレビューの切り詰め位置が奇数境界に来ても、絵文字（サロゲートペア）を途中で割らないことを確認する。
  // JavaScript の文字列は UTF-16 なので、絵文字 1 文字が 2 単位を占め、単純に切ると文字化けする。
  it('does not split emoji at an odd structured shell preview boundary', () => {
    const text = '😀'.repeat(100_000);
    const preview = createDaemonToolResultPreview({
      type: 'shell_result',
      version: 1,
      text,
      output: text,
      directory: 'xx',
      exitCode: 0,
      signal: null,
      pid: 42,
      error: null,
      outcome: 'completed',
      notices: [],
      truncated: false,
      outputFiles: [],
    });
    expect(preview?.kind).toBe('shell_result');
    if (preview?.kind !== 'shell_result')
      throw new Error('Missing shell preview');
    expect(preview.result.truncated).toBe(true);
    for (const value of [preview.result.text, preview.result.output]) {
      expect(value.length).toBeGreaterThan(0);
      expect(value.length).toBeLessThanOrEqual(49_999);
      expect(Buffer.from(value, 'utf8').toString('utf8')).toBe(value);
      expect(value).not.toContain('\uFFFD');
      expect(value.length % 2).toBe(0);
    }
  });

  // 【補足】質問と回答の組を上限付きで保持し、未知の生フィールドは持ち込まないことを確認する。
  it('preserves bounded question answer pairs without unknown raw fields', () => {
    const output = {
      type: 'ask_user_question_answers',
      text: 'Question A: first\n**B**: embedded',
      answers: [
        {
          question: 'Question A?',
          answer: 'first\n**B**: embedded',
          secret: 'do not retain',
        },
      ],
      secret: 'do not retain',
    };
    expect(createDaemonToolResultPreview(output)).toEqual({
      kind: 'question_answers',
      text: output.text,
      answers: [{ question: 'Question A?', answer: 'first\n**B**: embedded' }],
    });
    for (const answers of [
      [{ question: 'Question A?', answer: 42 }],
      [{ question: 'Question A?', answer: 'x'.repeat(100_000) }],
      Array.from({ length: 1_001 }, () => ({ question: '', answer: '' })),
    ]) {
      expect(createDaemonToolResultPreview({ ...output, answers })).toEqual({
        kind: 'text',
        text: output.text,
      });
    }
    expect(
      createDaemonToolResultPreview({ ...output, text: 'x'.repeat(100_001) }),
    ).toBeUndefined();
  });

  // 【補足】後の結果が安全にプレビューできない場合、前の結果の古いプレビューを残さないことを確認する（古い内容が最新に見える誤表示を防ぐ）。
  it('does not retain a stale result preview when a later result is unsafe to preview', () => {
    let state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'tool.update',
          toolCallId: 'preview-replaced',
          status: 'running',
          resultPreview: { kind: 'text', text: 'partial result' },
        },
      ],
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'preview-replaced',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'x'.repeat(100_001) },
            },
          ],
        },
      ],
      { now: 3 },
    );

    expect(state.blocks[0]).not.toHaveProperty('resultPreview');
  });

  // 【補足】信頼できるリプレイの結果プレビューを、サイズ上限内で正規化することを確認する。
  it('normalizes trusted replay result previews within the size limit', () => {
    const normalize = (text: string) =>
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'preview-1',
            status: 'completed',
            _meta: { qwenTranscript: { resultPreviewText: text } },
          },
        },
      });

    expect(normalize('Visible')).toMatchObject([
      {
        type: 'tool.update',
        resultPreview: { kind: 'text', text: 'Visible' },
      },
    ]);
    expect(normalize('x'.repeat(100_001))[0]).not.toHaveProperty(
      'resultPreview',
    );
  });

  // 【補足】ここから数テストは todo（タスクリスト）プレビューの検証。負の revision（改訂番号）は型付きプレビューから捨てる。
  it('drops negative todo revisions from the typed preview', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [{ id: 'todo-1', content: 'Implement', status: 'pending' }],
        plan: { id: 'plan-1', revision: -1 },
      },
      { toolName: 'todo_write' },
    );

    expect(preview).toMatchObject({
      kind: 'todo_list',
      planId: 'plan-1',
    });
    expect(preview).not.toHaveProperty('revision');
  });

  // 【補足】型付き todo プレビューでも、従来の実行時サマリー（summary）を残す（後方互換）。
  it('keeps the legacy runtime summary for typed todo previews', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [{ content: 'Implement', status: 'pending' }],
        plan: { id: 'plan-1', revision: 1 },
      },
      { toolName: 'todo_write' },
    );
    const block = {
      id: 'tool-1',
      kind: 'tool',
      toolCallId: 'todo-1',
      title: 'Update plan',
      status: 'completed',
      preview,
      clientReceivedAt: 0,
      createdAt: 0,
      updatedAt: 0,
    } satisfies DaemonTranscriptBlock;

    expect(daemonBlockToMarkdown(block)).toContain(String.raw`_todo\_write_`);
    expect(daemonBlockToPlainText(block)).toContain('todo_write');
  });

  // 【補足】不正な todo のステータスがあれば、情報が欠けた（lossy）プレビューだと印を付ける。
  it('marks an invalid todo status as a lossy preview', () => {
    for (const status of [true, 1, ' ']) {
      const preview = createDaemonToolPreview(
        { entries: [{ content: 'Implement', status }] },
        { toolName: 'todo_write' },
      );

      expect(preview).toMatchObject({
        kind: 'todo_list',
        entries: [{ content: 'Implement', status: 'pending' }],
        truncated: true,
      });
    }
  });

  // 【補足】数値や空白だけの不正な todo id は、切り詰め（truncated）扱いの印を付ける。
  it.each([123, ' '])('marks an invalid todo id %j as truncated', (id) => {
    const preview = createDaemonToolPreview(
      {
        entries: [
          { id, content: 'Implement', status: 'pending' },
          {
            id: 'todo-2',
            content: 'Verify',
            status: 'pending',
            blockedBy: ['123'],
          },
        ],
      },
      { toolName: 'todo_write' },
    );

    expect(preview).toMatchObject({
      kind: 'todo_list',
      truncated: true,
      entries: [{ id: 'plan-0' }, { id: 'todo-2', blockedBy: ['123'] }],
    });
  });

  // 【補足】id が無い todo に合成した id が、作者が付けた id と衝突しないことを確認する。
  it('keeps synthesized todo ids unique from authored ids', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [
          { id: 'plan-1', content: 'Authored', status: 'pending' },
          { content: 'Synthesized', status: 'pending' },
        ],
      },
      { toolName: 'todo_write' },
    );
    const ids =
      preview.kind === 'todo_list' ? preview.entries.map((e) => e.id) : [];

    expect(ids).toEqual(['plan-1', 'plan-1-s']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // 【補足】切り詰め時の代替 id も、作者が付けた id と衝突しないことを確認する。
  it('keeps truncated todo id fallbacks unique from authored ids', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [
          {
            id: 'x'.repeat(513),
            content: 'Truncated',
            status: 'pending',
          },
          { id: 'plan-0', content: 'Authored', status: 'pending' },
        ],
      },
      { toolName: 'todo_write' },
    );
    const ids =
      preview.kind === 'todo_list' ? preview.entries.map((e) => e.id) : [];

    expect(ids).toEqual(['plan-0-s', 'plan-0']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // 【補足】優先される位置にある plan id が不正（オブジェクトや空白）なら、truncated の印を付ける。
  it.each([{ revision: 1 }, ' '])(
    'marks an invalid todo plan id %j as truncated',
    (planId) => {
      const preview = createDaemonToolPreview(
        {
          entries: [{ id: 'todo-1', content: 'Implement', status: 'pending' }],
          planId,
        },
        { toolName: 'todo_write' },
      );

      expect(preview).toMatchObject({ kind: 'todo_list', truncated: true });
      expect(preview).not.toHaveProperty('planId');
    },
  );

  // 【補足】より優先度の高い位置の todo plan id が不正な場合も truncated にする。
  it('marks an invalid higher-priority todo plan id as truncated', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [{ id: 'todo-1', content: 'Implement', status: 'pending' }],
        _meta: { qwenTodoPlan: { id: { invalid: true } } },
        plan: { id: 'fallback-plan' },
      },
      { toolName: 'todo_write' },
    );

    expect(preview).toMatchObject({
      kind: 'todo_list',
      planId: 'fallback-plan',
      truncated: true,
    });
  });

  // 【補足】todo プレビューの文字列の合計量に上限をかける。
  it('bounds cumulative todo preview text', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [
          { content: 'a'.repeat(60_000), status: 'pending' },
          { content: 'b'.repeat(60_000), status: 'pending' },
          { content: 'not retained', status: 'pending' },
        ],
      },
      { toolName: 'todo_write' },
    );

    expect(preview).toMatchObject({
      kind: 'todo_list',
      truncated: true,
    });
    expect(
      preview.kind === 'todo_list'
        ? preview.entries.reduce(
            (total, entry) => total + entry.content.length,
            0,
          )
        : 0,
    ).toBe(100_000);
  });

  // 【補足】todo の依存関係（dependencies）入力の合計量にも上限をかける。
  it('bounds cumulative todo dependency inputs', () => {
    const preview = createDaemonToolPreview(
      {
        entries: [
          {
            content: 'Implement',
            status: 'pending',
            _meta: {
              qwenTodo: {
                id: 'todo-1',
                blockedBy: Array.from(
                  { length: 1_001 },
                  (_, index) => `todo-${index + 2}`,
                ),
              },
            },
          },
        ],
      },
      { toolName: 'todo_write' },
    );

    expect(preview).toMatchObject({
      kind: 'todo_list',
      truncated: true,
    });
    expect(
      preview.kind === 'todo_list' ? preview.entries[0]?.blockedBy?.length : 0,
    ).toBe(1_000);
  });

  // 【補足】結果のトップレベルにある todo の依存関係と revision を保持する。
  it('preserves top-level todo result dependencies and revision', () => {
    const preview = createDaemonToolResultPreview(
      {
        todos: [
          {
            id: 'todo-2',
            content: 'Implement',
            status: 'in_progress',
            blockedBy: ['todo-1'],
          },
        ],
        planId: 'plan-1',
        revision: 3,
      },
      undefined,
      { toolName: 'todo_write' },
    );

    expect(preview).toEqual({
      kind: 'todo_list',
      entries: [
        {
          id: 'todo-2',
          content: 'Implement',
          status: 'in_progress',
          blockedBy: ['todo-1'],
        },
      ],
      planId: 'plan-1',
      revision: 3,
    });
  });

  // 【補足】file_diff の形にも合致する場合、より具体的な mcp_invocation を優先する。
  it('mcp_invocation takes priority over file_diff (more specific)', () => {
    // Even if the input shape happens to match file_diff (e.g., an MCP
    // tool that edits files), MCP provenance wins.
    // 日本語
    // 入力の形がたまたま file_diff に一致しても（例: ファイルを編集する MCP ツール）、MCP 由来であることが優先される。
    const preview = createDaemonToolPreview(
      {
        path: '/x',
        oldText: 'a',
        newText: 'b',
      },
      { toolName: 'mcp__editor__patch_file' },
    );
    expect(preview.kind).toBe('mcp_invocation');
  });

  // 【補足】どの特定の形にも当たらない場合は、コマンドプレビュー（command）にフォールバックする。
  it('falls back to command preview when no specific shape matches', () => {
    const preview = createDaemonToolPreview({
      command: 'npm test',
      cwd: '/work',
    });
    expect(preview).toMatchObject({
      kind: 'command',
      command: 'npm test',
      cwd: '/work',
    });
  });
});

// 【補足】PR-C: extractContentPart() の検証。ACP のコンテンツ（文字列 / text / image / audio / resource）を判別して取り出す。
// 未知の型や source の無い画像は undefined を返す。
describe('daemon UI content extraction (PR-C)', () => {
  // 【補足】文字列はそのまま text として返す。
  it('extractContentPart returns text for string', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    expect(extractContentPart('hello')).toEqual({
      kind: 'text',
      text: 'hello',
    });
  });

  // 【補足】{ type: "text" } オブジェクトから text を返す。
  it('extractContentPart returns text for { type: "text" } object', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    expect(extractContentPart({ type: 'text', text: 'hi' })).toEqual({
      kind: 'text',
      text: 'hi',
    });
  });

  // 【補足】source.url を持つ画像（image）を返す。
  it('extractContentPart returns image with source.url', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    const part = extractContentPart({
      type: 'image',
      mediaType: 'image/png',
      source: { url: 'https://example.com/img.png' },
    });
    expect(part).toMatchObject({
      kind: 'image',
      mediaType: 'image/png',
      source: { url: 'https://example.com/img.png' },
    });
  });

  // 【補足】source.data（base64 データ）を持つ音声（audio）を返す。
  it('extractContentPart returns audio with source.data', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    const part = extractContentPart({
      type: 'audio',
      mediaType: 'audio/mpeg',
      source: { data: 'base64-blob' },
    });
    expect(part).toMatchObject({
      kind: 'audio',
      mediaType: 'audio/mpeg',
      source: { data: 'base64-blob' },
    });
  });

  // 【補足】uri を持つリソース（resource）を返す。
  it('extractContentPart returns resource with uri', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    const part = extractContentPart({
      type: 'resource',
      uri: 'file:///work/README.md',
      description: 'Project readme',
    });
    expect(part).toMatchObject({
      kind: 'resource',
      uri: 'file:///work/README.md',
      description: 'Project readme',
    });
  });

  // 【補足】未知のコンテンツ型には undefined を返す。
  it('extractContentPart returns undefined for unknown content type', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    expect(
      extractContentPart({ type: 'video', source: { url: 'x' } }),
    ).toBeUndefined();
  });

  // 【補足】source の無い画像には undefined を返す（表示できないため）。
  it('extractContentPart returns undefined for image without source', async () => {
    const { extractContentPart } = await import('../../src/daemon/ui/index.js');
    expect(extractContentPart({ type: 'image' })).toBeUndefined();
  });
});

// 【補足】PR-D: 描画の契約（render contract）の検証。daemonBlockToMarkdown / daemonBlockToHtml / daemonBlockToPlainText が
// ブロックを正しく変換し、HTML エスケープ・端末制御文字の除去・URL の秘密情報除去・長さ制限を行うことを確認する。
describe('daemon UI render contract (PR-D)', () => {
  // 【補足】主要なブロック種別（user / assistant / tool / shell / permission / error）がすべて Markdown に変換できることを確認する。
  it('daemonBlockToMarkdown renders user/assistant/tool/shell/permission/error', async () => {
    const { daemonBlockToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'hello', { now: 2 });
    state = reduceDaemonTranscriptEvents(
      state,
      [
        ...normalizeDaemonEvent({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'hi there' },
            },
          },
        } as never),
      ],
      { now: 3 },
    );
    const userMd = daemonBlockToMarkdown(state.blocks[0]!);
    const assistantMd = daemonBlockToMarkdown(state.blocks[1]!);
    expect(userMd).toContain('**You**');
    expect(userMd).toContain('hello');
    expect(assistantMd).toContain('hi there');
  });

  // 【補足】file_diff プレビューを unified diff 形式で描画することを確認する。
  it('daemonBlockToMarkdown renders file_diff preview as unified diff', async () => {
    const { daemonBlockToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'edit-1',
            title: 'Edit foo.ts',
            status: 'completed',
            rawInput: {
              path: '/work/foo.ts',
              oldText: 'const x = 1',
              newText: 'const x = 2',
            },
          },
        },
      } as never),
      { now: 2 },
    );
    const md = daemonBlockToMarkdown(state.blocks[0]!);
    expect(md).toContain('Edit `/work/foo.ts`');
    expect(md).toContain('```diff');
    expect(md).toContain('- const x = 1');
    expect(md).toContain('+ const x = 2');
  });

  // 【補足】内容にバッククォートが含まれる場合、それより長いコードフェンス（```` など）を使って崩れないようにする。
  it('daemonBlockToMarkdown uses longer fences for embedded backticks', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'command',
      command: 'printf "```\\n"',
    });

    expect(md).toMatch(/^````bash\n/);
    expect(md).toContain('printf "```\\n"');
    expect(md).toMatch(/\n````$/);
  });

  // 【補足】mcp_invocation プレビューを `server::tool` の形で描画する。
  it('daemonBlockToMarkdown renders mcp_invocation preview with server::tool', async () => {
    const { daemonBlockToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'mcp-1',
            title: 'Create Issue',
            status: 'completed',
            name: 'mcp__github__create_issue',
          },
        },
      } as never),
      { now: 2 },
    );
    const md = daemonBlockToMarkdown(state.blocks[0]!);
    expect(md).toContain('github::create_issue');
  });

  // 【補足】HTML 出力で、user / assistant の内容の特殊文字（< > & など）をエスケープする（XSS 対策）。
  it('daemonBlockToHtml escapes special characters in user/assistant content', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(
      state,
      '<script>alert("xss")</script>',
      { now: 2 },
    );
    const html = daemonBlockToHtml(state.blocks[0]!);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&quot;');
  });

  // 【補足】HTML 出力でも、内容中の端末エスケープシーケンスを除去する。
  it('daemonBlockToHtml sanitizes terminal escape sequences in content', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    // Inject ANSI red color escape — should be stripped by sanitizeTerminalText
    // ANSI の赤色エスケープを注入する。sanitizeTerminalText で除去されるはず。
    state = appendLocalUserTranscriptMessage(
      state,
      '\x1b[31mhostile\x1b[0m text',
      {
        now: 2,
      },
    );
    const html = daemonBlockToHtml(state.blocks[0]!);
    expect(html).not.toContain('\x1b[');
    expect(html).toContain('hostile');
  });

  // 【補足】エラーブロックを role=alert 付きで出力する（スクリーンリーダー向けのアクセシビリティ）。
  it('daemonBlockToHtml emits error blocks with role=alert', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'error', text: 'auth required', recoverable: true }],
      { now: 2 },
    );
    const html = daemonBlockToHtml(state.blocks[0]!);
    expect(html).toContain('role="alert"');
    expect(html).toContain('daemon-error');
  });

  // 【補足】平文出力は Markdown や HTML の記号を含まず、コピー＆ペーストに適していることを確認する。
  it('daemonBlockToPlainText drops markdown / html, suitable for copy-paste', async () => {
    const { daemonBlockToPlainText } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'error', text: 'session died' }],
      { now: 2 },
    );
    const plain = daemonBlockToPlainText(state.blocks[0]!);
    expect(plain).toBe('[error] session died');
    expect(plain).not.toContain('[!');
  });

  // 【補足】maxFieldLength オプションで、長い値が省略記号付きで切り詰められることを確認する。
  it('maxFieldLength truncates with ellipsis', async () => {
    const { daemonBlockToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, 'X'.repeat(200), {
      now: 2,
    });
    const md = daemonBlockToMarkdown(state.blocks[0]!, {
      maxFieldLength: 50,
    });
    expect(md).toContain('… [truncated]');
    expect(md.length).toBeLessThan(200);
  });

  // 【補足】sanitizeUrls オプションで、web_fetch プレビューの URL からトークン系のクエリパラメータを取り除く。
  it('sanitizeUrls strips token query params in web_fetch preview', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown(
      {
        kind: 'web_fetch',
        url: 'https://api.example.com/data?token=secret123&q=hi',
      },
      { sanitizeUrls: true },
    );
    expect(md).not.toContain('secret123');
    expect(md).toContain('q=hi');
  });

  // 【補足】sanitizeUrls は危険なプロトコル（javascript: 等）や解析できない URL も拒否する。
  it('sanitizeUrls rejects unsafe protocols and parse failures', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    expect(
      daemonToolPreviewToMarkdown(
        { kind: 'web_fetch', url: 'javascript:alert(1)' },
        { sanitizeUrls: true },
      ),
    ).toBe('GET `#`');
    expect(
      daemonToolPreviewToMarkdown(
        { kind: 'web_fetch', url: 'http://[bad-url' },
        { sanitizeUrls: true },
      ),
    ).toBe('GET `#`');
  });

  // 【補足】sanitizeUrls は一般的な認証系クエリパラメータ（key / signature 等）も取り除く。
  it('sanitizeUrls strips common auth query params', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown(
      {
        kind: 'web_fetch',
        url: 'https://api.example.com/data?access_token=a&api_key=b&session_id=c&q=ok',
      },
      { sanitizeUrls: true },
    );
    expect(md).not.toContain('access_token');
    expect(md).not.toContain('api_key');
    expect(md).not.toContain('session_id');
    expect(md).toContain('q=ok');
  });

  // 【補足】Markdown 出力から ANSI と bidi の制御文字を除去する。
  it('daemonBlockToMarkdown strips ANSI and bidi controls', async () => {
    const { daemonBlockToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(
      state,
      '\x1b[31mred\x1b[0m \u202Eevil',
      { now: 2 },
    );
    const md = daemonBlockToMarkdown(state.blocks[0]!);
    expect(md).toContain('red evil');
    expect(md).not.toContain('\x1b[');
    expect(md).not.toContain('\u202E');
  });

  // 【補足】daemonToolPreviewToMarkdown が、インラインのメタデータ区切り文字（` や | など）をエスケープすることを確認する。
  it('daemonToolPreviewToMarkdown escapes inline metadata delimiters', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'file_read',
      path: '` <img src=x onerror=alert(1)> `',
    });
    expect(md).toBe('Read `` ` <img src=x onerror=alert(1)> ` ``');
  });

  // 【補足】独自のサニタイザー（sanitizer）を渡すと、既定のエスケープ処理の代わりにそれが使われることを確認する。
  it('custom sanitizer replaces default escaping', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    let state = createDaemonTranscriptState({ now: 1 });
    state = appendLocalUserTranscriptMessage(state, '<b>bold</b>', {
      now: 2,
    });
    const html = daemonBlockToHtml(state.blocks[0]!, {
      sanitizer: (raw) => raw.replace(/<[^>]+>/g, ''),
    });
    // Custom sanitizer strips ALL tags including content tags — verify bold
    // text remains but '<b>' itself is gone.
    // 日本語
    // 独自サニタイザーは内容を持つタグも含めすべてのタグを取り除く。太字のテキストは残るが '<b>' 自体は消えていることを確認する。
    expect(html).toContain('bold');
    expect(html).not.toContain('<b>');
  });
});

// 【補足】PR-F: ツールプレビュー分類の「ロングテール」の種類（subagent_delegation / search / image_generation /
// code_block / tabular）の検出と Markdown 描画を検証する。
describe('daemon UI tool preview taxonomy — long-tail kinds (PR-F)', () => {
  // 【補足】Anthropic 形式の Task ツールを subagent_delegation（サブエージェントへの委任）と判定する。
  it('detects subagent_delegation from Anthropic-style Task tool', () => {
    const preview = createDaemonToolPreview(
      {
        subagent_type: 'code-reviewer',
        prompt: 'Review the auth module',
        description: 'Security review',
      },
      { toolName: 'Task' },
    );
    expect(preview).toMatchObject({
      kind: 'subagent_delegation',
      agentName: 'code-reviewer',
      task: 'Review the auth module',
    });
  });

  // 【補足】grep 系のツール名 + results 配列から search（検索）と判定する。
  it('detects search from grep-style toolName + results array', () => {
    const preview = createDaemonToolPreview(
      {
        query: 'TODO',
        results: ['src/foo.ts:12', 'src/bar.ts:45', 'src/baz.ts:78'],
      },
      { toolName: 'grep' },
    );
    expect(preview).toMatchObject({
      kind: 'search',
      query: 'TODO',
      resultCount: 3,
    });
    expect((preview as { top?: string[] }).top).toEqual([
      'src/foo.ts:12',
      'src/bar.ts:45',
      'src/baz.ts:78',
    ]);
  });

  // 【補足】results がオブジェクト形式でも search と判定する。
  it('detects search with object-shaped results', () => {
    const preview = createDaemonToolPreview(
      {
        query: 'auth',
        resultCount: 12,
        matches: [
          { path: 'src/auth.ts', text: 'export function auth() {' },
          { path: 'tests/auth.test.ts', text: 'describe(...)' },
        ],
      },
      { toolName: 'ripgrep' },
    );
    expect(preview).toMatchObject({
      kind: 'search',
      query: 'auth',
      resultCount: 12,
    });
    expect((preview as { top?: string[] }).top).toContain('src/auth.ts');
  });

  // 【補足】dalle 系のツール名 + prompt から image_generation（画像生成）と判定する。
  it('detects image_generation from dalle-style toolName + prompt', () => {
    const preview = createDaemonToolPreview(
      {
        prompt: 'A purple sunset over mountains',
        model: 'dall-e-3',
        url: 'https://cdn.example.com/img.png',
      },
      { toolName: 'dalle3_generate' },
    );
    expect(preview).toMatchObject({
      kind: 'image_generation',
      prompt: 'A purple sunset over mountains',
      model: 'dall-e-3',
      thumbnailUrl: 'https://cdn.example.com/img.png',
    });
  });

  // 【補足】明示的な language + code から code_block と判定する。
  it('detects code_block from explicit language + code', () => {
    const preview = createDaemonToolPreview(
      {
        language: 'typescript',
        code: 'const x: number = 1;',
        origin: 'src/example.ts:42',
      },
      { toolName: 'snippet' },
    );
    expect(preview).toMatchObject({
      kind: 'code_block',
      language: 'typescript',
      origin: 'src/example.ts:42',
    });
  });

  // 【補足】REPL 系のツール名なら、language が無くても code_block と判定する。
  it('detects code_block from REPL toolName even without explicit language', () => {
    const preview = createDaemonToolPreview(
      { code: 'print("hi")' },
      { toolName: 'python_repl' },
    );
    expect(preview).toMatchObject({
      kind: 'code_block',
      code: 'print("hi")',
    });
  });

  // 【補足】columns + rows の形から tabular（表）と判定する。
  it('detects tabular from explicit columns + rows shape', () => {
    const preview = createDaemonToolPreview({
      columns: ['name', 'age', 'role'],
      rows: [
        ['Alice', '30', 'engineer'],
        ['Bob', '25', 'designer'],
      ],
    });
    expect(preview).toMatchObject({
      kind: 'tabular',
      columns: ['name', 'age', 'role'],
      rows: [
        ['Alice', '30', 'engineer'],
        ['Bob', '25', 'designer'],
      ],
    });
  });

  // 【補足】古い形式の data: Array<Record<>>（オブジェクトの配列）からも tabular と判定する。
  it('detects tabular from legacy data: Array<Record<>> shape', () => {
    const preview = createDaemonToolPreview({
      data: [
        { name: 'Alice', age: 30 },
        { name: 'Bob', age: 25 },
      ],
    });
    expect(preview).toMatchObject({
      kind: 'tabular',
      columns: ['name', 'age'],
    });
    expect((preview as { rows: unknown[] }).rows.length).toBe(2);
  });

  // 【補足】表の行は 50 行で打ち切り、元の総行数を totalRows に記録する。
  it('caps tabular rows at 50 and stamps totalRows', () => {
    const data = Array.from({ length: 200 }, (_, i) => ({
      id: i,
      name: `row-${i}`,
    }));
    const preview = createDaemonToolPreview({ data });
    expect(preview).toMatchObject({
      kind: 'tabular',
      totalRows: 200,
    });
    expect((preview as { rows: unknown[] }).rows.length).toBe(50);
  });

  // 【補足】Task ツールが編集を委任していて入力が file_diff に見えても、subagent_delegation を優先する。
  it('subagent_delegation wins over file_diff for Task tool delegating an edit', async () => {
    // Task tool with payload that LOOKS like a file edit (path + oldText/
    // newText) — but the toolName is Task, so subagent wins.
    // 日本語
    // Task ツールのペイロードがファイル編集のように見える（path + oldText/newText）が、ツール名が Task なのでサブエージェントの判定が勝つ。
    const preview = createDaemonToolPreview(
      {
        subagent_type: 'edit-helper',
        prompt: 'Edit foo.ts',
        path: '/work/foo.ts',
        oldText: 'a',
        newText: 'b',
      },
      { toolName: 'Task' },
    );
    expect(preview.kind).toBe('subagent_delegation');
  });

  // 【補足】search プレビューを GFM（GitHub Flavored Markdown）の箇条書きで描画する。
  it('search preview renders to GFM markdown with bullet list', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'search',
      query: 'TODO',
      resultCount: 3,
      top: ['src/a.ts', 'src/b.ts'],
    });
    expect(md).toContain('**Search**');
    expect(md).toContain('TODO');
    expect(md).toContain('3 results');
    expect(md).toContain('- src/a.ts');
  });

  // 【補足】tabular プレビューを GFM の表で描画する。
  it('tabular preview renders to GFM markdown table', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'tabular',
      columns: ['name', 'age'],
      rows: [
        ['Alice', '30'],
        ['Bob', '25'],
      ],
    });
    expect(md).toContain('| name | age |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('| Alice | 30 |');
  });

  // 【補足】表の見出しやセルに含まれる | をエスケープする（表の列が崩れないように）。
  it('tabular preview escapes pipes in headers and cells', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'tabular',
      columns: ['Name | ID', 'value'],
      rows: [['Alice | 1', '30']],
    });
    expect(md).toContain('| Name \\| ID | value |');
    expect(md).toContain('| Alice \\| 1 | 30 |');
  });

  // 【補足】image_generation を Markdown の画像埋め込み（![...](...)）で描画する。
  it('image_generation renders with embedded markdown image', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'image_generation',
      prompt: 'A sunset',
      thumbnailUrl: 'https://cdn.example.com/x.png',
    });
    expect(md).toContain('![image](https://cdn.example.com/x.png)');
    expect(md).toContain('A sunset');
  });

  // 【補足】subagent_delegation を、委任先の見出し + タスク内容の引用で描画する。
  it('subagent_delegation renders with delegate header + task quote', async () => {
    const { daemonToolPreviewToMarkdown } = await import(
      '../../src/daemon/ui/index.js'
    );
    const md = daemonToolPreviewToMarkdown({
      kind: 'subagent_delegation',
      agentName: 'reviewer',
      task: 'Review the PR',
    });
    expect(md).toContain('**Delegate -> `reviewer`**');
    expect(md).toContain('> Review the PR');
  });
});

// 【補足】PR-G: アダプター適合性の枠組み（conformance framework）の検証。runAdapterConformanceSuite() に
// 「イベントを畳み込む reduce」と「状態を文字列にする renderToText」の 2 関数を持つアダプターを渡すと、
// 組み込みの fixture（テストデータ）ごとに「含むべき語句」「漏れてはいけない語句」を判定してくれる。
// 外部の UI 実装（Web Shell 等）が SDK と同じ表示契約を守っているかを確かめるための仕組み。
describe('daemon UI adapter conformance framework (PR-G)', () => {
  // 【補足】SDK 自身の reducer + Markdown 描画で作った参照アダプターが、全 fixture に合格することを確認する。
  it('runs the built-in fixture corpus against SDK reference adapter (markdown projection)', async () => {
    const {
      runAdapterConformanceSuite,
      reduceDaemonTranscriptEvents: reduce,
      createDaemonTranscriptState: create,
      daemonBlockToMarkdown,
    } = await import('../../src/daemon/ui/index.js');

    // Reference adapter: use SDK's reducer + markdown render helper.
    // 参照アダプター: SDK の reducer と Markdown 描画ヘルパーを使う。
    const result = runAdapterConformanceSuite({
      reduce(events) {
        return reduce(create({ now: 1 }), events, { now: 2 });
      },
      renderToText(state) {
        const s = state as {
          blocks: readonly Parameters<typeof daemonBlockToMarkdown>[0][];
        };
        return s.blocks.map((b) => daemonBlockToMarkdown(b)).join('\n\n');
      },
    });

    expect(result.total).toBeGreaterThan(0);
    expect(result.failed).toEqual([]);
    expect(result.passed).toBe(result.total);
  });

  // 【補足】失敗した fixture について、足りない語句と漏れた語句が報告され、デバッグしやすいことを確認する。
  it('failed fixtures surface missing + leaked phrases for debugging', async () => {
    const { runAdapterConformanceSuite, DAEMON_UI_CONFORMANCE_FIXTURES } =
      await import('../../src/daemon/ui/index.js');
    // Buggy adapter that produces empty string — should fail every fixture
    // that has any `expectedContains`.
    // 日本語
    // 空文字列を返すバグ入りアダプター。`expectedContains`（含むべき語句）を持つ fixture はすべて失敗するはず。
    const result = runAdapterConformanceSuite({
      reduce() {
        return null;
      },
      renderToText() {
        return '';
      },
    });
    expect(result.failed.length).toBeGreaterThan(0);
    // Each failure surfaces the missing phrases from its fixture.
    // 各失敗には、その fixture で足りなかった語句が出てくる。
    const fixturesWithExpect = DAEMON_UI_CONFORMANCE_FIXTURES.filter(
      (fx) => fx.expectedContains.length > 0,
    );
    expect(result.failed.length).toBe(fixturesWithExpect.length);
    for (const failure of result.failed) {
      expect(failure.missingPhrases.length).toBeGreaterThan(0);
    }
  });

  // 【補足】伏せ字違反（壊れたペイロードの fixture で秘密情報が漏れた）を検出できることを確認する。
  it('detects redaction violations (leaked phrases in malformed-payload fixture)', async () => {
    const { runAdapterConformanceSuite } = await import(
      '../../src/daemon/ui/index.js'
    );
    // Buggy adapter that dumps raw event data including secrets.
    // 秘密情報を含む生のイベントデータをそのまま出力するバグ入りアダプター。
    const result = runAdapterConformanceSuite(
      {
        reduce(events) {
          return events;
        },
        renderToText(state) {
          // Stringify raw events — leaks `data` payload including secrets.
          // 生のイベントを文字列化する。秘密情報を含む `data` ペイロードが漏れる。
          return JSON.stringify(state);
        },
      },
      { only: ['malformed-payload-redaction'] },
    );
    expect(result.failed.length).toBe(1);
    expect(result.failed[0]!.leakedPhrases).toContain(
      'must-not-leak-malformed-payload',
    );
  });

  // 【補足】only オプションで、指定した fixture だけを実行できることを確認する。
  it('respects only / skip filter options', async () => {
    const { runAdapterConformanceSuite } = await import(
      '../../src/daemon/ui/index.js'
    );
    const result = runAdapterConformanceSuite(
      {
        reduce() {
          return null;
        },
        renderToText() {
          return '';
        },
      },
      { only: ['simple-chat'] },
    );
    expect(result.total).toBe(1);
    expect(result.failed.length).toBe(1);
    expect(result.failed[0]!.fixture).toBe('simple-chat');
  });

  // 【補足】skip オプションで、指定した fixture を除外できることを確認する。
  it('skip excludes named fixtures', async () => {
    const { runAdapterConformanceSuite, DAEMON_UI_CONFORMANCE_FIXTURES } =
      await import('../../src/daemon/ui/index.js');
    const result = runAdapterConformanceSuite(
      {
        reduce() {
          return null;
        },
        renderToText() {
          return '';
        },
      },
      { skip: ['simple-chat'] },
    );
    expect(result.total).toBe(DAEMON_UI_CONFORMANCE_FIXTURES.length - 1);
    expect(
      result.failed.find((f) => f.fixture === 'simple-chat'),
    ).toBeUndefined();
  });

  // 【補足】平文出力の参照アダプターも、全 fixture に合格することを確認する。
  it('plain-text reference adapter also conforms to corpus', async () => {
    const {
      runAdapterConformanceSuite,
      reduceDaemonTranscriptEvents: reduce,
      createDaemonTranscriptState: create,
      daemonBlockToPlainText,
    } = await import('../../src/daemon/ui/index.js');

    const result = runAdapterConformanceSuite({
      reduce(events) {
        return reduce(create({ now: 1 }), events, { now: 2 });
      },
      renderToText(state) {
        const s = state as {
          blocks: readonly Parameters<typeof daemonBlockToPlainText>[0][];
        };
        return s.blocks.map((b) => daemonBlockToPlainText(b)).join('\n');
      },
    });
    expect(result.failed).toEqual([]);
  });
});

// 【補足】PR-K: サブエージェントの入れ子（nesting）の検証。サブエージェント内で実行されたツールは、
// _meta の parentToolCallId で親（Task ツール呼び出し）と結び付けられ、reducer が parentBlockId（親ブロックの ID）を解決する。
describe('daemon UI subagent nesting (PR-K, post-rebase)', () => {
  // 【補足】tool_call._meta から parentToolCallId と subagentType を取り出すことを確認する。
  it('extracts parentToolCallId + subagentType from tool_call._meta', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'child-1',
          title: 'grep src',
          status: 'running',
          rawInput: { query: 'TODO' },
          _meta: {
            parentToolCallId: 'parent-task-7',
            subagentType: 'code-reviewer',
          },
        },
      },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'tool.update',
        toolCallId: 'child-1',
        parentToolCallId: 'parent-task-7',
        subagentType: 'code-reviewer',
      }),
    ]);
  });

  // 【補足】トップレベル（サブエージェントでない）のツール呼び出しでは、親関係のフィールドが undefined になる。
  it('top-level (non-subagent) tool calls have undefined parent fields', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'top-1',
          title: 'Bash ls',
          status: 'running',
          rawInput: { command: 'ls' },
        },
      },
    } as never);
    expect(events[0]).not.toHaveProperty('parentToolCallId');
    expect(events[0]).not.toHaveProperty('subagentType');
  });

  // 【補足】親が既に状態にある場合、子ブロックの作成時点で parentBlockId を結び付けることを確認する。
  it('reducer correlates parentBlockId at create time when parent already in state', async () => {
    const { selectSubagentChildBlocks } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    // Parent Task tool call first.
    // 最初に親の Task ツール呼び出し。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'parent-task',
            title: 'Delegate to reviewer',
            status: 'running',
            name: 'Task',
            rawInput: { subagent_type: 'code-reviewer', prompt: 'review' },
          },
        },
      } as never),
      { now: 2 },
    );
    // Child tool call inside subagent.
    // サブエージェント内の子ツール呼び出し。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'child-grep',
            title: 'grep auth',
            status: 'completed',
            rawInput: { query: 'auth' },
            _meta: {
              parentToolCallId: 'parent-task',
              subagentType: 'code-reviewer',
            },
          },
        },
      } as never),
      { now: 3 },
    );

    const parentBlock = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'parent-task',
    )!;
    const childBlock = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'child-grep',
    )!;
    expect(childBlock.parentToolCallId).toBe('parent-task');
    expect(childBlock.subagentType).toBe('code-reviewer');
    expect(childBlock.parentBlockId).toBe(parentBlock.id);

    // Selector returns the child.
    // セレクターは子を返す。
    const children = selectSubagentChildBlocks(state, 'parent-task');
    expect(children).toHaveLength(1);
    expect(children[0]!.toolCallId).toBe('child-grep');
  });

  // 【補足】作成時点で親と結び付いていなかった子が、後の更新で親の情報を得たら採用することを確認する。
  it('reducer adopts parent context on later update if not yet correlated', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    // Parent first.
    // まず親。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'p1',
            title: 'P',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    // Child arrives FIRST without parent stamp (early in flow).
    // 子が先に届き、親の刻印はまだ無い（処理フローの初期段階）。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'c1',
            title: 'C',
            status: 'running',
          },
        },
      } as never),
      { now: 3 },
    );
    // Subsequent update stamps parent (SubAgentTracker activates).
    // 続く更新で親の刻印が付く（SubAgentTracker が有効になる）。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c1',
            status: 'completed',
            _meta: { parentToolCallId: 'p1', subagentType: 'helper' },
          },
        },
      } as never),
      { now: 4 },
    );
    const child = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'c1',
    )!;
    expect(child.parentToolCallId).toBe('p1');
    expect(child.subagentType).toBe('helper');
    expect(child.parentBlockId).toBe(
      state.blocks.find(
        (b): b is Extract<typeof b, { kind: 'tool' }> =>
          b.kind === 'tool' && b.toolCallId === 'p1',
      )!.id,
    );
  });

  // 【補足】isSubagentChildBlock() が、parentToolCallId の有無でツールブロックを判別することを確認する。
  it('isSubagentChildBlock discriminates tool blocks by parentToolCallId', async () => {
    const { isSubagentChildBlock } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'standalone',
            title: 'Top',
            status: 'completed',
          },
        },
      } as never),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'nested',
            title: 'Nested',
            status: 'completed',
            _meta: { parentToolCallId: 'standalone' },
          },
        },
      } as never),
      { now: 3 },
    );
    expect(isSubagentChildBlock(state.blocks[0]!)).toBe(false);
    expect(isSubagentChildBlock(state.blocks[1]!)).toBe(true);
  });
});

// 【補足】サブエージェント入れ子のレビュー対応（R1〜R4）による強化。自己参照、順序の入れ替わり、親の削除後の扱いを検証する。
describe('daemon UI subagent nesting — review hardening (R1-R4)', () => {
  // 【補足】normalizer は自己参照（parentToolCallId === toolCallId）を捨てる。自分自身を親にすると表示が無限ループしうるため。
  it('drops self-reference (parentToolCallId === toolCallId) in normalizer', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'self',
          title: 'self-loop attempt',
          status: 'running',
          _meta: { parentToolCallId: 'self', subagentType: 'rogue' },
        },
      },
    } as never);
    expect(events).toEqual([
      expect.not.objectContaining({ parentToolCallId: 'self' }),
    ]);
    // subagentType is dropped together because dropping parent context means
    // the child should not be treated as nested. Actually — we DO keep
    // subagentType independent. Verify:
    // 日本語
    // （初案では）親の文脈を捨てる以上、子は入れ子として扱うべきでないので subagentType も一緒に捨てる……と書きかけたが、
    // 実際は subagentType は独立して残す。それを確認する:
    expect(events[0]).toMatchObject({
      type: 'tool.update',
      toolCallId: 'self',
      subagentType: 'rogue',
    });
    expect(events[0]).not.toHaveProperty('parentToolCallId');
  });

  // 【補足】子が親より先に届いた（順序の入れ替わり）場合、親が届いた時点で子の parentBlockId を後から埋めることを確認する。
  it('back-fills parentBlockId when parent appears AFTER child (out-of-order)', async () => {
    const { selectSubagentChildBlocks } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    // Child first, with parent stamp pointing to a parent not yet in state.
    // 子が先に届く。親の刻印は、まだ状態に無い親を指している。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'c-orphan',
            title: 'orphan child',
            status: 'running',
            _meta: {
              parentToolCallId: 'p-later',
              subagentType: 'helper',
            },
          },
        },
      } as never),
      { now: 2 },
    );
    // At this point parentBlockId is undefined but parentToolCallId is set.
    // この時点では parentBlockId は undefined だが、parentToolCallId は設定済み。
    const childPre = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'c-orphan',
    )!;
    expect(childPre.parentToolCallId).toBe('p-later');
    expect(childPre.parentBlockId).toBeUndefined();

    // Parent arrives.
    // 親が届く。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'p-later',
            title: 'parent task',
            status: 'running',
          },
        },
      } as never),
      { now: 3 },
    );
    const parent = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'p-later',
    )!;
    const childPost = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'c-orphan',
    )!;
    // parentBlockId now back-filled on the existing child block.
    // 既存の子ブロックに parentBlockId が後から埋められた。
    expect(childPost.parentBlockId).toBe(parent.id);
    expect(selectSubagentChildBlocks(state, 'p-later')).toHaveLength(1);
  });

  // 【補足】親が既にいる状態で子の後続更新に親の刻印が来たら、parentBlockId を埋めることを確認する。
  it('back-fills parentBlockId on later child update if parent now exists', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    // Child first WITHOUT parent stamp.
    // 親の刻印が無い状態で子が先に来る。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'c2',
            title: 'C2',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    // Parent arrives.
    // 親が届く。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'p2',
            title: 'P2',
            status: 'running',
          },
        },
      } as never),
      { now: 3 },
    );
    // Child gets parent stamp on later update — parentBlockId must resolve.
    // 後の更新で子に親の刻印が付く。parentBlockId が解決されなければならない。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'c2',
            status: 'completed',
            _meta: { parentToolCallId: 'p2', subagentType: 'helper' },
          },
        },
      } as never),
      { now: 4 },
    );
    const child = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'c2',
    )!;
    const parent = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'p2',
    )!;
    expect(child.parentToolCallId).toBe('p2');
    expect(child.parentBlockId).toBe(parent.id);
  });

  // 【補足】maxBlocks によって親が削除された後、子が持つ parentBlockId が存在しないブロックを指したままにならない（null にする）ことを確認する。
  it('nulls dangling parentBlockId after parent is trimmed by maxBlocks', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 3 });
    // Parent + child pair, then push 3 more blocks to evict the parent.
    // 親と子の組を作り、さらに 3 ブロック追加して親を追い出す。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'pT',
            title: 'parent',
            status: 'completed',
          },
        },
      } as never),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'cT',
            title: 'child',
            status: 'completed',
            _meta: { parentToolCallId: 'pT', subagentType: 'helper' },
          },
        },
      } as never),
      { now: 3 },
    );
    // Push 3 unrelated tool blocks to trim the parent.
    // 無関係なツールブロックを 3 つ追加して親を削る。
    for (let i = 0; i < 3; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          id: 10 + i,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `f${i}`,
              title: `filler ${i}`,
              status: 'completed',
            },
          },
        } as never),
        { now: 4 + i },
      );
    }
    // Parent is gone now; cT may or may not still be in blocks. If it is,
    // its parentBlockId must NOT reference the trimmed parent.
    // 日本語
    // 親は消えた。cT はブロックに残っているかもしれないし、いないかもしれない。残っているなら、その parentBlockId は削除された親を指してはならない。
    const child = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'cT',
    );
    if (child) {
      // parentToolCallId stays (selector-friendly), parentBlockId is nulled.
      // parentToolCallId は残る（セレクターで使いやすいように）。parentBlockId は null になる。
      expect(child.parentToolCallId).toBe('pT');
      expect(child.parentBlockId).toBeUndefined();
    }
  });

  // 【補足】サブエージェント入れ子用の適合性 fixture に、SDK の参照アダプターが合格することを確認する。
  it('subagent-nesting fixture passes for the SDK reference adapter', async () => {
    const {
      runAdapterConformanceSuite,
      DAEMON_UI_CONFORMANCE_FIXTURES,
      daemonBlockToMarkdown,
    } = await import('../../src/daemon/ui/index.js');
    const fixture = DAEMON_UI_CONFORMANCE_FIXTURES.find(
      (f) => f.name === 'subagent-nesting',
    );
    expect(fixture).toBeDefined();
    const result = runAdapterConformanceSuite(
      {
        reduce: (events) =>
          reduceDaemonTranscriptEvents(createDaemonTranscriptState(), events),
        renderToText: (state: DaemonTranscriptState) =>
          state.blocks
            .map((b: DaemonTranscriptBlock) => daemonBlockToMarkdown(b))
            .join('\n\n'),
      },
      { only: ['subagent-nesting'] },
    );
    expect(result.failed).toEqual([]);
    expect(result.passed).toBe(1);
  });
});

// 【補足】権限ブロックの削除に関する契約の検証（wenshao のレビュー対応）。削除済みの権限要求に解決が届いても孤児ブロックを作らないこと、
// 削除済みの印（センチネル）の集合が無制限に増えないことを確認する。
describe('daemon UI permission trim contract — wenshao review hardening', () => {
  // 【補足】resolvePermissionBlock は、削除済みの権限要求に対する解決を捨てる（Critical 指摘）。
  it('Critical: resolvePermissionBlock drops resolution for trimmed permission requests', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 3 });
    // Permission request issued.
    // 権限要求を出す。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'request_permission',
            permissionRequestId: 'req-evict',
            options: [{ optionId: 'allow', label: 'Allow', raw: null }],
            toolCall: { name: 'Bash', command: 'rm -rf /tmp/x' },
          },
        },
      } as never),
      { now: 2 },
    );
    // Push 3 unrelated tool blocks to trim the permission request.
    // 無関係なツールブロックを 3 つ追加して権限要求を削る。
    for (let i = 0; i < 3; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          id: 10 + i,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `filler-${i}`,
              title: `filler ${i}`,
              status: 'completed',
            },
          },
        } as never),
        { now: 3 + i },
      );
    }
    // The permission request block is now trimmed; index carries the sentinel.
    // 権限要求ブロックは削除済みになり、索引にはセンチネルが入っている。
    const blocksBefore = state.blocks.length;
    // Resolution arrives AFTER the request was trimmed.
    // 要求が削除された「後」に解決が届く。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 20,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'permission_outcome',
            permissionRequestId: 'req-evict',
            outcome: 'allowed',
          },
        },
      } as never),
      { now: 10 },
    );
    // Critical contract: no orphan resolution block created.
    // 重要な契約: 孤児の解決ブロックは作られない。
    const blocksAfter = state.blocks.length;
    expect(blocksAfter).toBe(blocksBefore);
    // No permission block of any kind in current state.
    // 現在の状態には、どの種類の権限ブロックも存在しない。
    expect(state.blocks.find((b) => b.kind === 'permission')).toBeUndefined();
  });

  // 【補足】pruneTrimmedPermissionIndexes が、削除済みセンチネルの集合の大きさに上限をかけることを確認する（Suggestion 指摘）。
  it('Suggestion: pruneTrimmedPermissionIndexes caps the trimmed sentinel set', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 2 });
    // Issue many permission requests then trim them all by adding tool blocks.
    // 権限要求をたくさん出し、その後ツールブロックを追加してすべて削る。
    for (let i = 0; i < 10; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          id: 100 + i,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'request_permission',
              permissionRequestId: `req-${i}`,
              options: [{ optionId: 'allow', label: 'Allow', raw: null }],
              toolCall: { name: 'Bash', command: `echo ${i}` },
            },
          },
        } as never),
        { now: 2 + i },
      );
    }
    // Push 2 tool blocks to trim everything.
    // ツールブロックを 2 つ追加してすべてを削る。
    for (let i = 0; i < 2; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          id: 200 + i,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `final-${i}`,
              title: `final ${i}`,
              status: 'completed',
            },
          },
        } as never),
        { now: 50 + i },
      );
    }
    // Index size capped at maxBlocks (= 2), not unbounded (would be 10).
    // 索引の大きさは maxBlocks（= 2）が上限で、無制限（10）にはならない。
    const indexSize = Object.keys(state.permissionBlockByRequestId).length;
    expect(indexSize).toBeLessThanOrEqual(2);
  });
});

// 【補足】transcriptBlockToTerminalText()（ブロック → 端末表示文字列）の各ブロック種別ごとの分岐をすべてテストで覆う。
describe('transcriptBlockToTerminalText (wenshao review — coverage)', () => {
  // wenshao 5-23 Critical: transcriptBlockToTerminalText is a public
  // export with ~9 switch branches and zero test coverage. Note that the
  // `default:` case calls assertNever which returns a terminal line (not
  // throws) so unknown kinds degrade gracefully, but covering each
  // branch protects against silent regressions when adding new block
  // kinds.
  // 日本語
  // wenshao 5-23 Critical: transcriptBlockToTerminalText は公開 export で、switch の分岐が約 9 個あるのにテストが 0 だった。
  // なお `default:` は assertNever を呼ぶが、これは例外を投げずに端末の 1 行を返すので、未知の種別は穏やかに劣化する。
  // それでも各分岐を覆っておけば、新しいブロック種別を追加したときの気付かない後退（regression）を防げる。
  const baseFields = {
    id: 'b1',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  // 【補足】ユーザーブロックは qwen のラベル付きで描画する。
  it('renders user block with qwen label', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'user',
      text: 'hello daemon',
    });
    expect(out).toContain('qwen');
    expect(out).toContain('hello daemon');
  });

  // 【補足】assistant ブロックはラベルなしで、制御文字を除去したテキストとして描画する。
  it('renders assistant block as sanitized text (no label prefix)', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'assistant',
      text: 'response\nwith newline',
    });
    expect(out).toContain('response');
    expect(out).toContain('with newline');
  });

  // 【補足】思考ブロックは薄い色（dim）で描画する。
  it('renders thought block dimly', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'thought',
      text: 'reasoning step',
    });
    expect(out).toContain('thought');
    expect(out).toContain('reasoning step');
  });

  // 【補足】ツールブロックはステータスとタイトル付きで描画する。
  it('renders tool block with status and title', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'tool',
      toolCallId: 't1',
      title: 'Bash ls',
      status: 'running',
      preview: { kind: 'generic', summary: '' },
    });
    expect(out).toContain('tool running');
    expect(out).toContain('Bash ls');
  });

  // 【補足】シェルブロック（標準出力 stdout）を描画する。
  it('renders shell block (stdout)', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'shell',
      text: 'shell output line',
      stream: 'stdout',
    });
    expect(out).toContain('shell');
    expect(out).toContain('shell output line');
  });

  // 【補足】シェルブロック（標準エラー stderr）を描画する。
  it('renders shell block (stderr)', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'shell',
      text: 'error from shell',
      stream: 'stderr',
    });
    expect(out).toContain('error from shell');
  });

  // 【補足】未解決の権限ブロックは選択肢（options）付きで描画する。
  it('renders unresolved permission block with options', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'permission',
      requestId: 'req-1',
      title: 'Allow Bash?',
      options: [
        { optionId: 'allow', label: 'Allow', raw: null },
        { optionId: 'deny', label: 'Deny', raw: null },
      ],
      preview: { kind: 'generic', summary: '' },
    });
    expect(out).toContain('permission');
    expect(out).toContain('Allow Bash?');
    expect(out).toContain('Allow / Deny');
    expect(out).not.toContain('resolved=');
  });

  // 【補足】解決済みの権限ブロックは「解決済み」の接尾辞付きで描画する。
  it('renders resolved permission block with resolved suffix', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'permission',
      requestId: 'req-2',
      title: 'Allow rm?',
      options: [{ optionId: 'allow', label: 'Allow', raw: null }],
      resolved: 'selected:allow',
      preview: { kind: 'generic', summary: '' },
    });
    expect(out).toContain('resolved=selected:allow');
  });

  // 【補足】status ブロックを描画する。
  it('renders status block', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'status',
      text: 'restarting daemon',
    });
    expect(out).toContain('status');
    expect(out).toContain('restarting daemon');
  });

  // 【補足】debug ブロックを描画する。
  it('renders debug block', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'debug',
      text: 'debug payload',
    });
    expect(out).toContain('debug');
    expect(out).toContain('debug payload');
  });

  // 【補足】error ブロックを描画する。
  it('renders error block', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const out = transcriptBlockToTerminalText({
      ...baseFields,
      kind: 'error',
      text: 'fatal',
    });
    expect(out).toContain('error');
    expect(out).toContain('fatal');
  });

  // 【補足】未知のブロック種別でも例外を投げず、エラー行を返して穏やかに劣化することを確認する。
  it('degrades gracefully on unknown block kind (returns error line, does NOT throw)', async () => {
    const { transcriptBlockToTerminalText } = await import(
      '../../src/daemon/ui/index.js'
    );
    const fauxBlock = {
      ...baseFields,
      kind: 'experimental_kind_from_future_daemon' as never,
      payload: { something: 'unknown' },
    };
    expect(() =>
      transcriptBlockToTerminalText(fauxBlock as never),
    ).not.toThrow();
    const out = transcriptBlockToTerminalText(fauxBlock as never);
    expect(out).toContain('error');
    expect(out).toContain('Unhandled');
  });
});

// 【補足】セレクター（select* 関数）の WeakMap メモ化が実際に効いているかの検証。
// WeakMap はオブジェクトをキーにするキャッシュで、キー（state.blocks 配列）が不要になれば GC で消える。
// reducer が変更の無い配列を共有（Copy-on-Write）していれば同じ参照がキーになり、キャッシュがヒットする。
// React の useMemo / React.memo は参照の同一性で再描画を判断するので、これが効かないと毎回再描画になる。
describe('daemon UI WeakMap memo hits (wenshao glm-5.1 review)', () => {
  // 【補足】テキストの追記（更新）では blockIndexById を前の状態と共有し、ブロック追加時はコピーすることを確認する。
  it('shares the block index for text updates and copies it for appends', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'first' } as never],
      { now: 2 },
    );
    const firstState = state;

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: ' second' } as never],
      { now: 3 },
    );

    expect(state.blocks).not.toBe(firstState.blocks);
    expect(state.blockIndexById).toBe(firstState.blockIndexById);
    expect(Object.isFrozen(state.blockIndexById)).toBe(true);
    expect(
      () =>
        ((state.blockIndexById as Record<string, number>)['assistant-1'] = 99),
    ).toThrow(TypeError);
    expect(state.blocks[0]).toMatchObject({ text: 'first second' });
    expect(firstState.blocks[0]).toMatchObject({ text: 'first' });

    const updatedState = state;
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'done' } as never],
      { now: 4 },
    );

    expect(state.blockIndexById).not.toBe(updatedState.blockIndexById);
    expect(updatedState.blockIndexById).not.toHaveProperty('status-2');
    expect(state.blockIndexById).toHaveProperty('status-2', 1);
  });

  // wenshao 5-23 13:03: lazy COW means non-block-mutating dispatches
  // preserve `state.blocks` reference, so the WeakMap caches actually hit
  // across renders. Verify by checking reference identity.
  // 日本語
  // wenshao 5-23 13:03: 遅延 Copy-on-Write（lazy COW）により、ブロックを変更しない dispatch では `state.blocks` の参照が保たれるので、
  // WeakMap のキャッシュが描画をまたいで実際にヒットする。参照の同一性を調べて確認する。
  // 【補足】サイドチャネルだけのイベントの後は、イベント ID 順セレクターが同じ配列参照を返すことを確認する。
  it('selectTranscriptBlocksOrderedByEventId returns the same array reference for sidechannel-only events', async () => {
    const { selectTranscriptBlocksOrderedByEventId } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    // Dispatch a tool_call event to populate blocks.
    // tool_call イベントを dispatch してブロックを用意する。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 't1',
            title: 'Tool 1',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    const firstSort = selectTranscriptBlocksOrderedByEventId(state);
    // Dispatch a sidechannel event that doesn't touch blocks (status).
    // ブロックに触れないサイドチャネルのイベント（status）を dispatch する。
    state = reduceDaemonTranscriptEvents(
      state,
      // Use a true sidechannel event (approval_mode.changed) that updates
      // `state.approvalMode` without touching `state.blocks`. `'status'`
      // produces a block and would invalidate the array reference.
      // 日本語
      // 本物のサイドチャネルイベント（approval_mode.changed）を使う。これは `state.blocks` に触れずに `state.approvalMode` を更新する。
      // `'status'` はブロックを生成するので、配列の参照が無効になってしまう。
      [
        {
          type: 'session.approval_mode.changed',
          previous: 'default',
          next: 'plan',
        } as never,
      ],
      { now: 3 },
    );
    // Second selector call should return SAME array reference (cache hit).
    // 2 回目のセレクター呼び出しは「同じ」配列参照を返すはず（キャッシュヒット）。
    const secondSort = selectTranscriptBlocksOrderedByEventId(state);
    // The blocks array reference is preserved (lazy COW: no mutation
    // happened, so no copy). Therefore the WeakMap cache hits.
    // 日本語
    // blocks 配列の参照は保たれている（遅延 COW: 変更が無かったのでコピーもない）。したがって WeakMap キャッシュがヒットする。
    expect(secondSort).toBe(firstSort);
  });

  // 【補足】selectSubagentChildBlocks() も、サイドチャネルの dispatch をまたいで同じメモ化済み配列を返すことを確認する。
  it('selectSubagentChildBlocks returns same memoized array across sidechannel dispatches', async () => {
    const { selectSubagentChildBlocks } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'parent',
            title: 'P',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'child',
            title: 'C',
            status: 'running',
            _meta: { parentToolCallId: 'parent' },
          },
        },
      } as never),
      { now: 3 },
    );
    // After block dispatches, sidechannel dispatch should NOT invalidate
    // the children index — the underlying WeakMap entry keyed on
    // state.blocks should still be reusable.
    // 日本語
    // ブロックの dispatch の後、サイドチャネルの dispatch で子ブロックの索引を無効にしてはならない。
    // state.blocks をキーとする WeakMap のエントリは、引き続き再利用できるはず。
    const blocksBefore = state.blocks;
    state = reduceDaemonTranscriptEvents(
      state,
      // Use a true sidechannel event (approval_mode.changed) that updates
      // `state.approvalMode` without touching `state.blocks`. `'status'`
      // produces a block and would invalidate the array reference.
      // 日本語
      // 本物のサイドチャネルイベント（approval_mode.changed）を使う。これは `state.blocks` に触れずに `state.approvalMode` を更新する。
      // `'status'` はブロックを生成するので、配列の参照が無効になってしまう。
      [
        {
          type: 'session.approval_mode.changed',
          previous: 'default',
          next: 'plan',
        } as never,
      ],
      { now: 4 },
    );
    expect(state.blocks).toBe(blocksBefore);
    // Two independent invocations should be deeply equal (each returns
    // a shallow copy per glm-5.1 suggestion).
    // 日本語
    // 独立した 2 回の呼び出し結果は深く等しい（deep equal）はず（glm-5.1 の提案で、それぞれ浅いコピーを返す）。
    const a = selectSubagentChildBlocks(state, 'parent');
    const b = selectSubagentChildBlocks(state, 'parent');
    expect(a).toEqual(b);
    expect(a).toHaveLength(1);
  });

  // 【補足】selectSubagentChildBlocks() は凍結（Object.freeze）された配列を返し、呼び出し側が書き換えようとすると例外になる
  // （キャッシュを壊されない）ことを確認する。
  it('selectSubagentChildBlocks returns a frozen list (caller mutation throws, cache safe)', async () => {
    const { selectSubagentChildBlocks } = await import(
      '../../src/daemon/ui/index.js'
    );
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'p',
            title: 'P',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'c',
            title: 'C',
            status: 'running',
            _meta: { parentToolCallId: 'p' },
          },
        },
      } as never),
      { now: 3 },
    );
    const result = selectSubagentChildBlocks(state, 'p');
    // wenshao R3 (qwen3.7-max): the prior round used `[...cached]`
    // shallow-copy. That defeated React.memo / useMemo identity stability
    // — every call produced a fresh array reference even when state was
    // unchanged. Now the cached arrays are frozen at build time, so:
    // (a) callers can hold the reference across renders (stable identity)
    // (b) accidental in-place mutation (sort/length=0/etc.) throws in
    //     strict mode instead of silently corrupting the cache.
    // 日本語
    // wenshao R3（qwen3.7-max）: 前のラウンドでは `[...cached]` で浅いコピーを返していた。それでは React.memo / useMemo の
    // 参照の安定性が損なわれ、状態が変わっていなくても毎回新しい配列参照ができてしまう。現在はキャッシュした配列を作成時に凍結するので:
    // (a) 呼び出し側は描画をまたいで参照を保持できる（同一性が安定）
    // (b) うっかりその場で変更（sort / length=0 など）すると、キャッシュを黙って壊す代わりに strict モードで例外になる。
    expect(Object.isFrozen(result)).toBe(true);
    expect(() => {
      (result as Array<unknown>).length = 0;
    }).toThrow();
    const second = selectSubagentChildBlocks(state, 'p');
    // Same reference across calls — identity stable.
    // 呼び出しをまたいで同じ参照。同一性が安定している。
    expect(second).toBe(result);
    expect(second).toHaveLength(1);
  });
});

// 【補足】デバイスフロー認証のエラー種別の一覧定数 KNOWN_DEVICE_FLOW_ERROR_KINDS が、公開型と食い違わない（古びない）ことを確認する。
describe('KNOWN_DEVICE_FLOW_ERROR_KINDS stays in sync with public type', async () => {
  // wenshao 5-23 13:03 (glm-5.1) suggestion: ensure the known-set
  // documentation export doesn't go stale.
  // 日本語
  // wenshao 5-23 13:03（glm-5.1）の提案: ドキュメント用に export している既知の集合が古びないようにする。
  it('only contains canonical device-flow error kinds (compile-time assertion)', async () => {
    const { KNOWN_DEVICE_FLOW_ERROR_KINDS } = await import(
      '../../src/daemon/ui/normalizer.js'
    );
    // The `as const satisfies readonly DaemonAuthDeviceFlowSdkErrorKind[]`
    // at the declaration site already enforces type-level membership.
    // This runtime test guards against the array being silently emptied
    // and adds a stable count assertion so adding/removing kinds requires
    // an explicit test update.
    // 日本語
    // 宣言箇所の `as const satisfies readonly DaemonAuthDeviceFlowSdkErrorKind[]` が、型レベルでの要素の正しさを既に保証している。
    // この実行時テストは、配列が黙って空にされることを防ぎ、件数の検証も加えることで、種類の追加・削除には明示的なテスト更新を必要にする。
    // 【補足】`as const` は配列を読み取り専用のリテラル型にし、`satisfies` は型を広げずに「この型に適合するか」だけを検査する TypeScript の構文。
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('expired_token');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('access_denied');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('invalid_grant');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('upstream_error');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('persist_failed');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toContain('not_found_or_evicted');
    expect(KNOWN_DEVICE_FLOW_ERROR_KINDS).toHaveLength(6);
  });
});

// 【補足】daemonBlockToPlainText() が描画オプション（opts）を内部の変換処理へ確実に渡していることを確認する（wenshao レビュー 4350741340）。
describe('daemonBlockToPlainText forwards opts (wenshao review 4350741340)', () => {
  // 【補足】opts.sanitizeUrls を指定すると、平文出力でもツールプレビューの URL が浄化されることを確認する。
  it('sanitizes URL on tool preview when opts.sanitizeUrls is set', async () => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'fetch',
      status: 'completed',
      preview: createDaemonToolPreview(
        { url: 'https://api.example.com/x?token=SECRET&q=keep', method: 'GET' },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const sanitized = daemonBlockToPlainText(block, { sanitizeUrls: true });
    expect(sanitized).not.toContain('SECRET');
    expect(sanitized).toContain('keep');
  });
});

// 【補足】daemonBlockToHtml() の追加カバレッジ（wenshao R3 qwen3.7-max）。URL の浄化、サムネイル URL のプロトコル検証、各ブロック種別の HTML 化を確認する。
describe('daemonBlockToHtml — additional coverage (wenshao R3 qwen3.7-max)', () => {
  const baseFields = {
    id: 'b',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  } as const;

  // 【補足】sanitizeUrls:true のとき、web_fetch の URL からトークンのクエリと Basic 認証情報（user:pass@）を取り除く。
  it('strips token query param + Basic Auth from web_fetch URL when sanitizeUrls:true', async () => {
    const { daemonBlockToHtml, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      ...baseFields,
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'fetch',
      status: 'completed',
      preview: createDaemonToolPreview(
        {
          url: 'https://admin:basicpw-do-not-leak@api.example.com/v1?token=qparam-do-not-leak&q=keep',
          method: 'GET',
        },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
    };
    const html = daemonBlockToHtml(block, { sanitizeUrls: true });
    expect(html).not.toContain('qparam-do-not-leak');
    expect(html).not.toContain('basicpw-do-not-leak');
    expect(html).toContain('keep');
  });

  // 【補足】sanitizeUrls:false でも、サムネイル URL のプロトコル検証（javascript: 等の拒否）は常に行う。
  it('protocol-validates thumbnailUrl even when sanitizeUrls:false', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      ...baseFields,
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'gen',
      status: 'completed',
      preview: createDaemonToolPreview(
        { prompt: 'hi', thumbnailUrl: 'javascript:alert(1)' },
        { toolName: 'image_generator', toolKind: 'tool' },
      ),
    };
    const md = daemonBlockToMarkdown(block);
    expect(md).not.toContain('javascript:alert(1)');
    expect(md).toContain('![image](#)');
  });

  // 【補足】シェルブロックを HTML に変換する。
  it('renders shell block', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    const out = daemonBlockToHtml({
      ...baseFields,
      kind: 'shell',
      text: 'shell out',
      stream: 'stdout',
    });
    expect(out).toContain('class="daemon-block daemon-shell"');
    expect(out).toContain('data-stream="stdout"');
    expect(out).toContain('shell out');
  });

  // 【補足】権限ブロックを長さ上限を適用した上で HTML に変換する。
  it('renders permission block with cap applied', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    const out = daemonBlockToHtml({
      ...baseFields,
      kind: 'permission',
      requestId: 'r',
      title: 'Allow?',
      options: [{ optionId: 'a', label: 'Allow', raw: null }],
      preview: { kind: 'generic', summary: '' },
    });
    expect(out).toContain('class="daemon-block daemon-permission"');
    expect(out).toContain('Allow?');
  });

  // 【補足】思考 / debug / status ブロックを HTML に変換する。
  it('renders thought / debug / status blocks', async () => {
    const { daemonBlockToHtml } = await import('../../src/daemon/ui/index.js');
    expect(
      daemonBlockToHtml({ ...baseFields, kind: 'thought', text: 't' }),
    ).toContain('class="daemon-block daemon-thought"');
    expect(
      daemonBlockToHtml({ ...baseFields, kind: 'debug', text: 'd' }),
    ).toContain('class="daemon-block daemon-debug"');
    expect(
      daemonBlockToHtml({ ...baseFields, kind: 'status', text: 's' }),
    ).toContain('class="daemon-block daemon-status"');
  });
});

// 【補足】削除済みツールがある状態でのキャンセル伝播の検証（wenshao R3 qwen3.7-max）。
describe('Trimmed tool cancellation propagation (wenshao R3 qwen3.7-max)', () => {
  // 【補足】キャンセル伝播の処理が、索引に残る削除済みセンチネルを飛ばし、例外を投げないことを確認する。
  it('skips trimmed sentinel entries without throwing', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 1 });
    // Start a running tool.
    // 実行中のツールを開始する。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'long',
            title: 'long task',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    // Push another tool to trim the first.
    // 別のツールを追加して、最初のツールを削る。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'other',
            title: 'other',
            status: 'running',
          },
        },
      } as never),
      { now: 3 },
    );
    // Now dispatch a cancelled assistant.done — must not throw despite
    // the trimmed sentinel entry for 'long' in toolBlockByCallId.
    // 日本語
    // ここでキャンセルの assistant.done を dispatch する。toolBlockByCallId に 'long' の削除済みセンチネルがあっても例外を投げてはならない。
    expect(() => {
      state = reduceDaemonTranscriptEvents(
        state,
        [{ type: 'assistant.done', reason: 'cancelled' } as never],
        { now: 4 },
      );
    }).not.toThrow();
  });

  // 【補足】stream_ended / reconnected という理由では、実行中のツールをキャンセルしないことを確認する。
  it('does NOT cancel in-flight tools on stream_ended / reconnected reasons', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'flight',
            title: 'still running',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    // stream_ended is a TRANSPORT-layer signal — tool is still running
    // on the daemon side. Cancelling would cause a visible flash when
    // SSE replay later corrects status.
    // 日本語
    // stream_ended はトランスポート層の合図で、daemon 側ではツールはまだ動いている。ここでキャンセル扱いにすると、
    // 後で SSE のリプレイがステータスを正したときに、表示が一瞬ちらつく（flash）原因になる。
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stream_ended' } as never],
      { now: 3 },
    );
    const block = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'flight',
    )!;
    expect(block.status).toBe('running');
  });
});

// 【補足】権限要求のセンチネルが整理（prune）された後に、遅れて permission.resolved が届いた場合の検証（wenshao R3 qwen3.7-max）。
describe('Late permission.resolved after sentinel pruned (wenshao R3 qwen3.7-max)', () => {
  // 【補足】permissionBlockByRequestId から整理済みの要求に解決が届いても、黙って捨てることを確認する。
  it('drops resolution silently when permissionBlockByRequestId entry was pruned', () => {
    let state = createDaemonTranscriptState({ maxBlocks: 1, now: 1 });
    // Issue + trim 5 permission requests so prune kicks in.
    // 権限要求を 5 つ出して削り、整理（prune）が働くようにする。
    for (let i = 0; i < 5; i += 1) {
      state = reduceDaemonTranscriptEvents(
        state,
        normalizeDaemonEvent({
          id: 100 + i,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'request_permission',
              permissionRequestId: `req-${i}`,
              options: [{ optionId: 'allow', label: 'Allow' }],
              toolCall: { name: 'Bash', command: `echo ${i}` },
            },
          },
        } as never),
        { now: 2 + i },
      );
    }
    // Push a tool block to trigger trim → sentinels written → some pruned.
    // ツールブロックを追加して削除を起こす → センチネルが書かれ、一部は整理される。
    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'status', text: 'flush' } as never],
      { now: 100 },
    );
    const blocksBefore = state.blocks.length;
    // Resolution arrives for req-0 (likely pruned entirely now).
    // req-0 への解決が届く（おそらく既に完全に整理済み）。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 999,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'permission_outcome',
            permissionRequestId: 'req-0',
            outcome: 'allowed',
          },
        },
      } as never),
      { now: 200 },
    );
    // No orphan resolution block created.
    // 孤児の解決ブロックは作られない。
    expect(state.blocks.length).toBe(blocksBefore);
  });
});

// Note: the previewMarkdown/rawOutput enrichment path retired with the
// webui package; Web Shell's transcriptAdapter has no such enrichment,
// so no co-located preservation test exists for it in this repo.
// 日本語
// 注: previewMarkdown / rawOutput を補強する処理は webui パッケージとともに廃止された。Web Shell の transcriptAdapter には
// そのような補強が無いため、それを保持するテストもこのリポジトリには置いていない。

// 【補足】ensureSafeImageUrl() が、data: URL のうち data:image/* だけを許すよう厳しくなったことの検証（監査のフォローアップ）。
// data:text/html は HTML として実行されうるので危険。
describe('ensureSafeImageUrl tightened to data:image/* (audit follow-up)', () => {
  // 【補足】http / https / data:image/* は通し、data:text/html は拒否する（'#' に置き換える）。
  it('allows http/https/data:image/* but rejects data:text/html', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const mkBlock = (thumbnailUrl: string) => ({
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'gen',
      status: 'completed',
      preview: createDaemonToolPreview(
        { prompt: 'p', thumbnailUrl },
        { toolName: 'image_generator', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });

    // https → passthrough
    // https → そのまま通す
    expect(
      daemonBlockToMarkdown(mkBlock('https://cdn.example.com/x.png')),
    ).toContain('cdn.example.com');
    // data:image/png → passthrough
    // data:image/png → そのまま通す
    expect(
      daemonBlockToMarkdown(mkBlock('data:image/png;base64,iVBORw0KGgo=')),
    ).toContain('data:image/png');
    // data:text/html → rejected to '#'
    // data:text/html → 拒否して '#' にする
    expect(
      daemonBlockToMarkdown(
        mkBlock('data:text/html,<script>alert(1)</script>'),
      ),
    ).toContain('![image](#)');
    // javascript: → rejected to '#'
    // javascript: → 拒否して '#' にする
    expect(daemonBlockToMarkdown(mkBlock('javascript:alert(1)'))).toContain(
      '![image](#)',
    );
  });
});

// 【補足】R5 レビューで追加されたカバレッジ。デバイスフローのキャンセル、URL の秘密情報除去、ファイル差分判定の誤検出、
// 適合性スイートの例外処理、mid-turn（ターン途中）メッセージの注入などを検証する。
describe('R5 review batch — coverage additions', () => {
  // 【補足】auth_device_flow_cancelled の正常系の正規化。
  it('normalizeAuthDeviceFlowCancelled happy path', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'auth_device_flow_cancelled',
      data: { deviceFlowId: 'flow-123' },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'auth.device_flow.cancelled',
        deviceFlowId: 'flow-123',
      }),
    ]);
  });

  // 【補足】deviceFlowId が欠けた auth_device_flow_cancelled は debug にフォールバックする。
  it('normalizeAuthDeviceFlowCancelled malformed → fallback debug', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'auth_device_flow_cancelled',
      data: {
        /* no deviceFlowId */
        // deviceFlowId を意図的に省略している
      },
    } as never);
    expect(events[0]?.type).toBe('debug');
  });

  // 【補足】sanitizeUrl が、OAuth の implicit grant で URL の #フラグメントに入る access_token を消すことを確認する。
  it('sanitizeUrl clears OAuth implicit-grant access_token in #fragment', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'fetch',
      status: 'completed',
      preview: createDaemonToolPreview(
        {
          url: 'https://app.example.com/callback#access_token=gho_FRAGMENT_LEAK&token_type=bearer',
          method: 'GET',
        },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const out = daemonBlockToMarkdown(block, { sanitizeUrls: true });
    expect(out).not.toContain('FRAGMENT_LEAK');
    expect(out).not.toContain('access_token=');
  });

  // 【補足】sanitizeUrl が、AWS / GCP / Azure の署名付き URL の認証パラメータを取り除くことを確認する。
  it('sanitizeUrl strips AWS / GCP / Azure SAS credential params', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const mkBlock = (url: string) => ({
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'fetch',
      status: 'completed',
      preview: createDaemonToolPreview(
        { url, method: 'GET' },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    // AWS S3 presigned
    // AWS S3 の署名付き URL（presigned）
    const aws = daemonBlockToMarkdown(
      mkBlock(
        'https://bucket.s3.amazonaws.com/x?AWSAccessKeyId=AKIA_LEAK&Expires=1234&Signature=SIG_LEAK',
      ),
      { sanitizeUrls: true },
    );
    expect(aws).not.toContain('AKIA_LEAK');
    expect(aws).not.toContain('SIG_LEAK');
    // GCP signed URL
    // GCP の署名付き URL
    const gcp = daemonBlockToMarkdown(
      mkBlock(
        'https://storage.googleapis.com/b/o?GoogleAccessId=svc_LEAK@proj.iam.gserviceaccount.com&Expires=999&Signature=GCP_LEAK',
      ),
      { sanitizeUrls: true },
    );
    expect(gcp).not.toContain('svc_LEAK');
    expect(gcp).not.toContain('GCP_LEAK');
    // Azure SAS
    // Azure の SAS（Shared Access Signature）
    const az = daemonBlockToMarkdown(
      mkBlock(
        'https://acct.blob.core.windows.net/c/x?sv=2020-08-04&se=2026-12-31&sig=AZ_LEAK&sp=r',
      ),
      { sanitizeUrls: true },
    );
    expect(az).not.toContain('AZ_LEAK');
  });

  // 【補足】formatMissedRange が、取りこぼし無し / 1 件 / 複数件の各場合で正しい文言を作ることを確認する。
  it('formatMissedRange handles no-gap / single-event / multi-event', async () => {
    const { formatMissedRange } = await import(
      '../../src/daemon/ui/transcript.js'
    );
    expect(formatMissedRange(5, 6)).toContain('no events lost');
    expect(formatMissedRange(5, 7)).toContain('1 daemon event');
    expect(formatMissedRange(5, 10)).toContain('6-9');
  });

  // 【補足】content という別名は、書き込み系でないツールでは file_diff と判定しない。
  it('detectFileDiff content alias rejected for non-write tools', async () => {
    const { createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    // `{ path, content }` with READ-like tool name → NOT file_diff
    // `{ path, content }` で、ツール名が READ 系 → file_diff ではない
    const read = createDaemonToolPreview(
      { path: '/x', content: 'expected text' },
      { toolName: 'read_file' },
    );
    expect(read.kind).not.toBe('file_diff');
    // Same shape with WRITE-like tool name → IS file_diff
    // 同じ形で、ツール名が WRITE 系 → file_diff である
    const write = createDaemonToolPreview(
      { path: '/x', content: 'new content' },
      { toolName: 'write_file' },
    );
    expect(write.kind).toBe('file_diff');
  });

  // 【補足】書き込み意図を判定する正規表現が単語境界を考慮し、prewrite_check を write と誤判定しないことを確認する。
  it('writeIntent regex word-boundary: prewrite_check does NOT match write', async () => {
    const { createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const preview = createDaemonToolPreview(
      { path: '/x', content: 'data' },
      { toolName: 'prewrite_check' },
    );
    expect(preview.kind).not.toBe('file_diff');
  });

  // 【補足】アダプターが例外を投げても適合性スイート全体は中断せず、その fixture の失敗として記録されることを確認する。
  it('conformance suite captures adapter throw as fixture failure (does not abort)', async () => {
    const { runAdapterConformanceSuite } = await import(
      '../../src/daemon/ui/index.js'
    );
    const result = runAdapterConformanceSuite(
      {
        reduce: () => {
          throw new Error('adapter bug — intentional');
        },
        renderToText: () => '',
      } as never,
      { only: ['simple-chat'] },
    );
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.renderedExcerpt).toContain('adapter threw');
    expect(result.failed[0]!.renderedExcerpt).toContain('adapter bug');
    // Suite did not throw — caller's assertion contract holds.
    // スイートは例外を投げなかった。呼び出し側の検証の契約は守られている。
  });

  // 【補足】未認識の daemon イベントは debug ブロック 1 つだけを出す（status + debug の 2 つではない）。
  it('unrecognized daemon event emits single debug block (not status+debug)', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'future_event_in_2027' as never,
      data: {},
    } as never);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('debug');
  });

  // 【補足】mid_turn_message_injected（ターン途中にユーザーが追加メッセージを差し込んだ通知）を構造化された status に正規化する。
  it('normalizes mid_turn_message_injected to structured status', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'mid_turn_message_injected',
      data: { sessionId: 's1', messages: ['你好'] },
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'status',
        text: '你好',
        source: 'mid_turn_message_injected',
        data: { sessionId: 's1', messages: ['你好'] },
      }),
    ]);
  });

  // 【補足】まとめて注入された複数のメッセージは、1 つずつ別のものとして扱うことを確認する。
  it('keeps each message in an injected mid-turn batch separate', () => {
    const events = normalizeDaemonEvent({
      id: 3,
      v: 1,
      type: 'mid_turn_message_injected',
      data: {
        sessionId: 's1',
        messages: ['with image', 'text only'],
        messageIds: ['mid-1', 'mid-2'],
        items: [
          {
            content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
          },
          {},
        ],
      },
    });

    expect(events).toMatchObject([
      {
        type: 'status',
        text: 'with image',
        data: {
          messages: ['with image'],
          messageIds: ['mid-1'],
          items: [
            {
              content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
            },
          ],
        },
      },
      {
        type: 'status',
        text: 'text only',
        data: {
          messages: ['text only'],
          messageIds: ['mid-2'],
          items: [{}],
        },
      },
    ]);
  });

  // 【補足】画像だけのユーザーブロックでも、リプレイ元のメタデータを保持することを確認する。
  it('preserves replay source metadata on an image-only user block', () => {
    const events = normalizeDaemonEvent({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'image', data: 'AQID', mimeType: 'image/png' },
          _meta: {
            source: 'mid_turn_message_injected',
            qwenDiscreteMessage: true,
            qwenTranscript: { sourceRecordIds: ['record-1'] },
          },
        },
      },
    });
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      events,
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'user',
        images: [{ data: 'AQID', mimeType: 'image/png' }],
        meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      },
    ]);
  });

  // 【補足】参照だけの画像ブロック（実データ無し）を、「メディアを表示できません」のプレースホルダーに正規化する。
  it('normalizes a reference-only image block into the media-unavailable placeholder', () => {
    // Replay producers persist uploaded attachments as media references
    // (`attachmentId`, no inline bytes). Paths that normalize without hydrating
    // (offline record projections) must degrade to a visible placeholder
    // instead of silently dropping the user's message.
    // 日本語
    // リプレイを生成する側は、アップロードされた添付をメディア参照（`attachmentId` のみで、データ本体は持たない）として永続化する。
    // データを取り込まずに正規化する経路（オフラインでのレコード投影）は、ユーザーのメッセージを黙って捨てるのではなく、
    // 目に見えるプレースホルダーに劣化させなければならない。
    expect(
      normalizeDaemonEvent({
        id: 7,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 3,
            },
            _meta: {
              source: 'mid_turn_message_injected',
              qwenDiscreteMessage: true,
              qwenTranscript: { sourceRecordIds: ['record-1'] },
            },
          },
        },
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'user.text.delta',
        text: '[Attachment is no longer available]',
        sourceRecordIds: ['record-1'],
        meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      }),
    ]);
  });

  // 【補足】ライブで個別に届いたユーザーメッセージは、それぞれ別ブロックに保つ。
  it('keeps live discrete user messages in separate blocks', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'user.text.delta',
          text: 'first',
          meta: { qwenDiscreteMessage: true },
        },
        {
          type: 'user.text.delta',
          text: 'second',
          meta: { qwenDiscreteMessage: true },
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      { kind: 'user', text: 'first' },
      { kind: 'user', text: 'second' },
    ]);
  });

  // 【補足】記録されたユーザーの各レーン（lane、入力経路）は分けるが、1 つのセグメントを途中で分割はしない。
  it('separates recorded user lanes without splitting one segment', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        {
          type: 'user.text.delta',
          text: 'first\n',
          segmentId: 'record-1:0',
          sourceRecordIds: ['record-1'],
          meta: { qwenDiscreteMessage: true },
        },
        {
          type: 'user.text.delta',
          text: '[Attachment is no longer available]',
          segmentId: 'record-1:1',
          sourceRecordIds: ['record-1'],
          meta: { qwenDiscreteMessage: true },
        },
        {
          type: 'user.text.delta',
          text: 'second',
          segmentId: 'record-1:2',
          sourceRecordIds: ['record-1'],
          meta: { qwenDiscreteMessage: true },
        },
        {
          type: 'user.text.delta',
          text: 'third',
          segmentId: 'record-1:2',
          sourceRecordIds: ['record-1'],
          meta: { qwenDiscreteMessage: true },
        },
      ],
      { now: 2 },
    );

    expect(state.blocks).toMatchObject([
      {
        kind: 'user',
        text: 'first\n[Attachment is no longer available]\nsecondthird',
        segmentId: 'record-1:2',
      },
    ]);
  });

  // 【補足】ファイル添付の参照は、遅延読み込みでプレビューする利用側のためにそのまま残す。
  it('leaves file attachment references for lazy preview consumers', () => {
    const textEvents = normalizeDaemonEvent({
      id: 7,
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'check this' },
      },
    });
    const events = normalizeDaemonEvent({
      id: 8,
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'user_message_chunk',
        content: {
          type: 'resource',
          attachmentId: 'notes.txt',
          mimeType: 'text/plain',
          size: 0,
        },
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        type: 'user.file.delta',
        name: 'notes.txt',
        mimeType: 'text/plain',
        attachmentId: 'notes.txt',
      }),
    ]);

    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [...textEvents, ...events],
    );
    expect(state.blocks).toMatchObject([
      {
        kind: 'user',
        text: 'check this',
        files: [
          {
            name: 'notes.txt',
            mimeType: 'text/plain',
            attachmentId: 'notes.txt',
          },
        ],
      },
    ]);
  });

  // 【補足】画像だけの mid-turn メッセージでも、その枠（slot）を落とさずに正規化する。
  it('normalizes an image-only mid-turn message without dropping its slot', () => {
    const data = {
      sessionId: 's1',
      messages: [''],
      items: [
        {
          content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }],
        },
      ],
    };
    expect(
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'mid_turn_message_injected',
        data,
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'status',
        text: '',
        source: 'mid_turn_message_injected',
        data,
      }),
    ]);
  });

  // 【補足】リソースだけの mid-turn メッセージでも、その枠を落とさずに正規化する。
  it('normalizes a resource-only mid-turn message without dropping its slot', () => {
    const data = {
      sessionId: 's1',
      messages: [''],
      items: [
        {
          content: [
            {
              type: 'resource',
              attachmentId: 'notes.txt',
              mimeType: 'text/plain',
              size: 0,
            },
          ],
        },
      ],
    };
    expect(
      normalizeDaemonEvent({
        id: 3,
        v: 1,
        type: 'mid_turn_message_injected',
        data,
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'status',
        text: '',
        source: 'mid_turn_message_injected',
        data,
      }),
    ]);
  });

  // 【補足】メディアが劣化した mid-turn のエコーも捨てずに正規化する。
  it('normalizes a degraded-media mid-turn echo instead of dropping it', () => {
    // The drain's media-failure path publishes `messages: ['']` whose item
    // content is the media-unavailable text block (no image blocks); the
    // guard must keep the user's injected echo renderable.
    // 日本語
    // キュー消化処理（drain）のメディア失敗経路は `messages: ['']` を発行し、その要素の content は（画像ブロックを含まない）
    // メディア利用不可のテキストブロックになる。ガード処理は、ユーザーが注入したエコーを表示可能なまま保たなければならない。
    const data = {
      sessionId: 's1',
      messages: [''],
      messageIds: ['mid-gone'],
      items: [
        {
          content: [
            { type: 'text', text: '[Attachment is no longer available]' },
          ],
        },
      ],
    };
    expect(
      normalizeDaemonEvent({
        id: 5,
        v: 1,
        type: 'mid_turn_message_injected',
        data,
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'status',
        text: '',
        source: 'mid_turn_message_injected',
        data,
      }),
    ]);
  });

  // 【補足】ストアの clearAwaitingResync() で、再同期待ちのラッチ（latch、一度立つと解除されるまで残るフラグ）が解除されることを確認する。
  it('store.clearAwaitingResync clears latch', async () => {
    const { createDaemonTranscriptStore } = await import(
      '../../src/daemon/ui/index.js'
    );
    const store = createDaemonTranscriptStore();
    store.dispatch({
      type: 'session.state_resync_required',
      reason: 'sse_eviction',
      lastDeliveredId: 5,
      earliestAvailableId: 12,
    } as never);
    expect(store.getSnapshot().awaitingResync).toBe(true);
    store.clearAwaitingResync();
    expect(store.getSnapshot().awaitingResync).toBe(false);
  });
});

// 【補足】R6 レビュー: 再同期からの回復の流れと、実行中ツールを指すポインター（currentToolCallId）の検証。
describe('R6 review batch — recovery flow + pending pointer', () => {
  // 【補足】ステータス未指定で新規作成されたツールブロックは既定の pending になり、currentToolCallId がそれを指すことを確認する。
  it('newly-created tool block with undefined status sets currentToolCallId to its default `pending`', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'unspecified',
            title: 'starting',
            // no status — daemon emit without explicit status field
            // ステータス無し — daemon が status フィールドを付けずに送った場合
          },
        },
      } as never),
      { now: 2 },
    );
    // Block has effective status 'pending' AND currentToolCallId points to it.
    // ブロックの実効ステータスは 'pending' で、currentToolCallId もそれを指している。
    const block = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'unspecified',
    )!;
    expect(block.status).toBe('pending');
    expect(state.currentToolCallId).toBe('unspecified');
  });

  // 【補足】先に clearAwaitingResync() してから新しいイベントを dispatch すれば、イベントは反映されることを確認する（正しい順序）。
  it('clearAwaitingResync FIRST then dispatch new events: events flow', async () => {
    const { createDaemonTranscriptStore } = await import(
      '../../src/daemon/ui/index.js'
    );
    const store = createDaemonTranscriptStore();
    // Set the latch.
    // ラッチを立てる。
    store.dispatch({
      type: 'session.state_resync_required',
      reason: 'sse_eviction',
      lastDeliveredId: 5,
      earliestAvailableId: 12,
    } as never);
    expect(store.getSnapshot().awaitingResync).toBe(true);
    // Clear BEFORE the new event stream.
    // 新しいイベント列の「前」に解除する。
    store.clearAwaitingResync();
    expect(store.getSnapshot().awaitingResync).toBe(false);
    // Now dispatch a normal event — should land in transcript.
    // 通常のイベントを dispatch する。トランスクリプトに反映されるはず。
    store.dispatch(
      normalizeDaemonEvent({
        id: 100,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'replay-event-1' },
          },
        },
      } as never),
    );
    const text = store
      .getSnapshot()
      .blocks.map((b) =>
        b.kind === 'assistant' ? (b as { text: string }).text : '',
      )
      .join('');
    expect(text).toContain('replay-event-1');
  });

  // 【補足】先にイベントを dispatch してから clearAwaitingResync() すると、そのイベントは捨てられることを確認する（誤った順序の文書化）。
  it('clearAwaitingResync AFTER dispatching events: events ARE dropped (documents the flow)', async () => {
    // This test pins the correct flow as documented: latch drops everything
    // until cleared. If a consumer dispatches events FIRST then clears, the
    // events are lost.
    // 日本語
    // このテストは文書化された正しい流れを固定する: ラッチは解除されるまですべてを捨てる。利用側がイベントを「先に」
    // dispatch してから解除すると、そのイベントは失われる。
    const { createDaemonTranscriptStore } = await import(
      '../../src/daemon/ui/index.js'
    );
    const store = createDaemonTranscriptStore();
    store.dispatch({
      type: 'session.state_resync_required',
      reason: 'sse_eviction',
      lastDeliveredId: 5,
      earliestAvailableId: 12,
    } as never);
    // WRONG order — dispatch BEFORE clear (replay window).
    // 「誤った」順序 — 解除の前に dispatch する（リプレイの時間窓）。
    store.dispatch(
      normalizeDaemonEvent({
        id: 101,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'replay-event-2' },
          },
        },
      } as never),
    );
    store.clearAwaitingResync();
    // Event was dropped by the latch.
    // イベントはラッチで捨てられた。
    const text = store
      .getSnapshot()
      .blocks.map((b) =>
        b.kind === 'assistant' ? (b as { text: string }).text : '',
      )
      .join('');
    expect(text).not.toContain('replay-event-2');
  });
});

// 【補足】R7 レビュー: Markdown のエスケープと、ツール詳細（details）の浄化の検証。
describe('R7 review batch — markdown escape + details sanitization', () => {
  // 【補足】escapeMarkdownText が、HTML を通す描画パイプライン向けに、メタデータ欄（タイトル / 種別）の < をエスケープすることを確認する。
  it('escapeMarkdownText escapes < in metadata fields (titles/kinds) for HTML-backed pipelines', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    // `escapeMarkdownText` is applied to METADATA fields (title /
    // toolKind / status) — those are reviewer-untrusted and should
    // escape `<` to prevent raw HTML pass-through when consumers run
    // the markdown through markdown-it with html:true. Assistant /
    // user / thought BODIES are intentionally NOT escape-formatted
    // (they're markdown content; escaping `<` there would mangle
    // legitimate markdown).
    // 日本語
    // `escapeMarkdownText` は「メタデータ」欄（title / toolKind / status）に適用される。これらはレビューされていない信頼できない値で、
    // 利用側が markdown-it を html:true で使ったときに生の HTML が通らないよう `<` をエスケープすべきである。
    // 一方 assistant / user / thought の「本文」は意図的にエスケープしない（Markdown の内容そのものなので、`<` をエスケープすると正当な Markdown を壊す）。
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      // Reviewer-untrusted title from a malicious daemon emit / tool
      // response. Markdown escape must defang `<`.
      // 日本語
      // 悪意ある daemon の送信やツールの応答から来た、信頼できないタイトル。Markdown のエスケープで `<` を無害化しなければならない。
      title: '<img src=x onerror=alert(1)>',
      status: 'running',
      preview: createDaemonToolPreview(
        { command: 'echo hi' },
        { toolName: 'Bash', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const md = daemonBlockToMarkdown(block);
    // The `<` is escaped to `\<` — markdown-it will render that as a
    // literal `<` character which then gets HTML-escaped in the
    // markdown→HTML pipeline. Verify the escape is present, AND that
    // no unescaped `<img` survives.
    // 日本語
    // `<` は `\<` にエスケープされる。markdown-it はこれを文字としての `<` として描画し、Markdown→HTML の過程で HTML エスケープされる。
    // エスケープがあること、そしてエスケープされていない `<img` が残っていないことを確認する。
    expect(md).toContain('\\<img');
    expect(md).not.toMatch(/(?<!\\)<img/);
  });

  // 【補足】sanitizeUrls:true のとき、Markdown のツールブロック詳細から URL の認証情報を取り除く。
  it('markdown tool block details strips URL credentials when sanitizeUrls:true', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'Fetch',
      status: 'running',
      preview: createDaemonToolPreview(
        { url: 'https://api.example.com/v1', method: 'GET' },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
      // details simulates the serialized rawInput JSON containing a URL
      // with Basic Auth userinfo, query token, and OAuth fragment token.
      // 日本語
      // details は、Basic 認証の userinfo、クエリのトークン、OAuth のフラグメントのトークンを含む URL が入った、シリアライズ済み rawInput の JSON を模している。
      details:
        '{\n  "url": "https://admin:BASIC_LEAK@api.example.com/v1?token=QUERY_LEAK&x-amz-credential=AWS_LEAK#access_token=FRAG_LEAK"\n}',
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const md = daemonBlockToMarkdown(block, { sanitizeUrls: true });
    expect(md).not.toContain('BASIC_LEAK');
    expect(md).not.toContain('QUERY_LEAK');
    expect(md).not.toContain('AWS_LEAK');
    expect(md).not.toContain('FRAG_LEAK');
  });

  // 【補足】sanitizeUrls:false のときは、details の URL をそのまま残す（後方互換）。
  it('markdown tool block details preserves URLs verbatim when sanitizeUrls:false (back-compat)', async () => {
    const { daemonBlockToMarkdown, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'Fetch',
      status: 'running',
      preview: createDaemonToolPreview(
        { url: 'https://api.example.com/v1', method: 'GET' },
        { toolName: 'WebFetch', toolKind: 'tool' },
      ),
      details: '{\n  "url": "https://api.example.com/v1?token=visible"\n}',
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const md = daemonBlockToMarkdown(block);
    // Default (no sanitizeUrls) — details survive verbatim per existing
    // contract; consumers must opt in.
    // 日本語
    // 既定（sanitizeUrls 無し）では、既存の契約どおり details はそのまま残る。利用側が明示的に有効化（opt in）する必要がある。
    expect(md).toContain('token=visible');
  });
});

// 【補足】複数クライアント間のイベント認識の検証。別クライアントによるプロンプトのキャンセル（prompt_cancelled）や
// リプレイ完了（replay_complete）を、debug ではなく型付きイベントとして扱えるかを確認する。
describe('cross-client event recognition (prompt_cancelled / replay_complete)', () => {
  // 【補足】権威ある（authoritative）キャンセル時刻情報を、前のスナップショットを変更せずに結合することを確認する（イミュータブル更新）。
  it('merges authoritative cancellation timing without changing the previous snapshot', () => {
    const [provisional] = normalizeDaemonEvent({
      v: 1,
      type: 'prompt_cancelled',
      promptId: 'p1',
      data: {},
    });
    expect(provisional).toMatchObject({
      type: 'prompt.cancelled',
      promptId: 'p1',
    });
    const before = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      provisional,
    ]);
    const timing = normalizeDaemonEvent({
      v: 1,
      type: 'turn_complete',
      promptId: 'p1',
      data: {
        stopReason: 'cancelled',
        promptCancelled: { elapsedMs: 10999, cancelledAt: 12000 },
      },
    });
    let after = reduceDaemonTranscriptEvents(before, timing);
    after = reduceDaemonTranscriptEvents(after, [provisional, ...timing]);
    expect(before.blocks).toHaveLength(1);
    expect(before.blocks[0]).not.toHaveProperty('elapsedMs');
    expect(after.blocks).toEqual([
      expect.objectContaining({
        id: before.blocks[0].id,
        kind: 'prompt_cancelled',
        promptId: 'p1',
        elapsedMs: 10999,
        serverTimestamp: 12000,
      }),
    ]);
    const enriched = reduceDaemonTranscriptEvents(after, [
      { type: 'prompt.cancelled', promptId: 'p1', elapsedMs: 11000 },
    ]);
    expect(enriched.blocks[0]).toMatchObject({
      serverTimestamp: 12000,
      elapsedMs: 11000,
    });
    expect(after.blocks[0]).toMatchObject({ elapsedMs: 10999 });
    after = reduceDaemonTranscriptEvents(after, [
      { ...timing[0], promptId: 'p2' },
    ]);
    expect(after.blocks).toHaveLength(2);
  });

  // 【補足】経過時間やキャンセル時刻が不正（負数・NaN・無限大・文字列・未定義）な場合は時刻情報を無視することを確認する。
  it.each([
    { elapsedMs: -1, cancelledAt: 12000 },
    { elapsedMs: NaN, cancelledAt: 12000 },
    { elapsedMs: 1000, cancelledAt: Infinity },
    { elapsedMs: '1000', cancelledAt: 12000 },
    undefined,
  ])(
    'ignores malformed or legacy cancellation timing %j',
    (promptCancelled) => {
      expect(
        normalizeDaemonEvent({
          v: 1,
          type: 'turn_complete',
          promptId: 'p1',
          data: { stopReason: 'cancelled', promptCancelled },
        }),
      ).toEqual([]);
    },
  );

  // 【補足】prompt_cancelled を debug ではなく prompt.cancelled に正規化する。
  it('normalizes prompt_cancelled to prompt.cancelled (not debug)', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'prompt_cancelled',
      originatorClientId: 'client-X',
      data: { sessionId: 's1' },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'prompt.cancelled',
        originatorClientId: 'client-X',
      }),
    ]);
    // No reason for a plain user cancel.
    // ユーザーによる普通のキャンセルには理由（reason）を付けない。
    expect(events[0]).not.toHaveProperty('reason');
  });

  // 【補足】別のプロンプト中にリプレイされた場合でも、永続化されたキャンセルの識別子（どのプロンプトのキャンセルか）を使う。
  it('uses the persisted cancellation identity when replayed during another prompt', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      promptId: 'current-prompt',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            promptCancelled: {
              promptId: 'cancelled-prompt',
              cancelledAt: 1000,
              elapsedMs: 0,
            },
          },
        },
      },
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'prompt.cancelled',
        promptId: 'cancelled-prompt',
        elapsedMs: 0,
      }),
    ]);
  });

  // 【補足】prompt_cancelled の理由（C3 の forward_failed など）をそのまま渡す。
  it('forwards the prompt_cancelled reason (C3 forward_failed)', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'prompt_cancelled',
      data: { sessionId: 's1', reason: 'forward_failed' },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'prompt.cancelled',
      reason: 'forward_failed',
    });
  });

  // 【補足】replay_complete を、リプレイ件数付きの session.replay_complete に正規化する。
  it('normalizes replay_complete to session.replay_complete with count', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'replay_complete',
      data: { replayedCount: 3, lastEventId: 7 },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'session.replay_complete',
      replayedCount: 3,
      lastReplayedEventId: 7,
    });
  });

  // 【補足】正式名の lastReplayedEventId を、非推奨の別名 lastEventId より優先する（D4）。
  it('prefers canonical lastReplayedEventId over the deprecated lastEventId alias (D4)', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'replay_complete',
      // Both present, different values — canonical must win.
      // 両方あって値が違う場合 — 正式名が勝たなければならない。
      data: { replayedCount: 2, lastReplayedEventId: 9, lastEventId: 7 },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'session.replay_complete',
      lastReplayedEventId: 9,
    });
  });

  // 【補足】リプレイが 0 件（リングバッファが空）の replay_complete も問題なく正規化する。
  it('replay_complete with zero replay (empty ring) normalizes cleanly', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'replay_complete',
      data: { replayedCount: 0 },
    } as never);
    expect(events[0]).toMatchObject({
      type: 'session.replay_complete',
      replayedCount: 0,
    });
    expect(events[0]).not.toHaveProperty('lastReplayedEventId');
  });

  // 【補足】prompt.cancelled を受けたら、reducer が実行中ツールのスピナー表示を止める（キャンセル扱いにする）ことを確認する。
  it('prompt.cancelled clears in-flight tool spinners in the reducer', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'running-tool',
            title: 'long task',
            status: 'running',
          },
        },
      } as never),
      { now: 2 },
    );
    // Peer cancel arrives.
    // 他クライアント（peer）からのキャンセルが届く。
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'prompt_cancelled',
        originatorClientId: 'peer',
        data: { sessionId: 's1' },
      } as never),
      { now: 3 },
    );
    const block = state.blocks.find(
      (b): b is Extract<typeof b, { kind: 'tool' }> =>
        b.kind === 'tool' && b.toolCallId === 'running-tool',
    )!;
    expect(block.status).toBe('cancelled');
    expect(state.currentToolCallId).toBeUndefined();
  });

  // 【補足】session.replay_complete はブロックに影響しない（no-op）。
  it('session.replay_complete is a no-op against blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    const before = state.blocks.length;
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'replay_complete',
        data: { replayedCount: 5, lastEventId: 5 },
      } as never),
      { now: 2 },
    );
    expect(state.blocks.length).toBe(before);
  });
});

// 【補足】権限解決の voterClientId（どのクライアントが承認/拒否の投票をしたか、A4）の検証。
describe('permission_resolved voterClientId (A4)', () => {
  // 【補足】data の voterClientId を公開する。
  it('exposes voterClientId from data', () => {
    const [evt] = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'permission_resolved',
      originatorClientId: 'client_B',
      data: {
        requestId: 'perm-1',
        outcome: { outcome: 'selected', optionId: 'allow' },
        voterClientId: 'client_B',
      },
    } as never);
    expect(evt).toMatchObject({
      type: 'permission.resolved',
      requestId: 'perm-1',
      voterClientId: 'client_B',
    });
  });

  // 【補足】data.voterClientId が無い古い daemon では、エンベロープの originatorClientId を代わりに使う。
  it('falls back to the envelope originatorClientId when data.voterClientId is absent (old daemon)', () => {
    const [evt] = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'permission_resolved',
      originatorClientId: 'client_B',
      data: {
        requestId: 'perm-1',
        outcome: { outcome: 'selected', optionId: 'allow' },
      },
    } as never);
    expect(evt).toMatchObject({
      type: 'permission.resolved',
      voterClientId: 'client_B',
    });
  });

  // 【補足】どちらのフィールドも無い（投票者のいない）解決では voterClientId を省略する。
  it('omits voterClientId for a no-voter resolution (neither field present)', () => {
    const [evt] = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'permission_resolved',
      data: {
        requestId: 'perm-1',
        outcome: { outcome: 'cancelled' },
      },
    } as never);
    expect(evt).toMatchObject({ type: 'permission.resolved' });
    expect(evt).not.toHaveProperty('voterClientId');
  });

  // 【補足】プロンプトを送ったクライアント（要求側）と投票したクライアント（解決側）が異なる場合に、両者を区別できることを確認する。
  it('distinguishes the prompt originator (request) from the voter (resolved) when they differ', () => {
    // The whole point of A4: client A submits the prompt that triggers the
    // permission request; a DIFFERENT client B casts the resolving vote.
    // The request carries A as originator; the resolution carries B as voter.
    // 日本語
    // A4 の要点: クライアント A が権限要求を引き起こすプロンプトを送り、「別の」クライアント B が解決の投票をする。
    // 要求は A を発信元（originator）として運び、解決は B を投票者（voter）として運ぶ。
    const [request] = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'permission_request',
      originatorClientId: 'client_A',
      data: {
        requestId: 'perm-1',
        toolCall: { name: 'Bash', command: 'rm -rf build' },
        options: [{ optionId: 'allow', label: 'Allow', raw: null }],
      },
    } as never);
    const [resolved] = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'permission_resolved',
      originatorClientId: 'client_B',
      data: {
        requestId: 'perm-1',
        outcome: { outcome: 'selected', optionId: 'allow' },
        voterClientId: 'client_B',
      },
    } as never);
    expect(request).toMatchObject({
      type: 'permission.request',
      originatorClientId: 'client_A',
    });
    expect(resolved).toMatchObject({
      type: 'permission.resolved',
      voterClientId: 'client_B',
    });
    // The voter is NOT the prompt originator — the disambiguation A4 enables.
    // 投票者はプロンプトの発信元では「ない」 — A4 が可能にした区別。
    expect((resolved as { voterClientId?: string }).voterClientId).not.toBe(
      (request as { originatorClientId?: string }).originatorClientId,
    );
  });
});

// 【補足】daemon からの補助的なプッシュ通知 followup_suggestion（次の入力の提案）の検証。
// チャット欄のブロックにはせず、サイドチャネル（lastFollowupSuggestion）にだけ保存する。
describe('daemon assist push: followup_suggestion', () => {
  // 【補足】followup_suggestion を、ペイロード付きの followup.suggestion に正規化する。
  it('normalizes followup_suggestion to followup.suggestion with payload', () => {
    const events = normalizeDaemonEvent({
      id: 7,
      v: 1,
      type: 'followup_suggestion',
      originatorClientId: 'client-A',
      data: {
        sessionId: 's-1',
        suggestion: 'Run the build?',
        promptId: 's-1########3',
      },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'followup.suggestion',
        sessionId: 's-1',
        suggestion: 'Run the build?',
        promptId: 's-1########3',
        originatorClientId: 'client-A',
        eventId: 7,
      }),
    ]);
  });

  // 【補足】壊れた followup_suggestion は debug フォールバックに回す。
  it('routes malformed followup_suggestion to debug fallback', () => {
    // Missing `promptId` — the normalizer rejects via fallbackDebug
    // rather than synthesizing a typed event with partial data.
    // 日本語
    // `promptId` が欠けている — normalizer は、一部だけのデータで型付きイベントを合成するのではなく、fallbackDebug で拒否する。
    const events = normalizeDaemonEvent({
      id: 8,
      v: 1,
      type: 'followup_suggestion',
      data: { sessionId: 's-1', suggestion: 'Hi' },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        text: expect.stringContaining('malformed followup_suggestion'),
      }),
    ]);
  });

  // 【補足】reducer は lastFollowupSuggestion を保存するが、ブロックは追加しない。
  it('transcript reducer stores lastFollowupSuggestion without appending a block', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    const before = state.blocks.length;
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'What did you find?',
          promptId: 's-1########2',
        },
      } as never),
      { now: 2 },
    );
    // Sidechannel only — no chat-stream block.
    // サイドチャネルのみ — チャットの流れにはブロックを追加しない。
    expect(state.blocks.length).toBe(before);
    expect(state.lastFollowupSuggestion).toEqual({
      suggestion: 'What did you find?',
      promptId: 's-1########2',
    });
    expect(state.lastEventId).toBe(1);
  });

  // 【補足】最新の followup_suggestion が、そのセッションの前の提案を置き換える。
  it('latest followup_suggestion replaces the prior one for the session', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'First suggestion',
          promptId: 's-1########1',
        },
      } as never),
      { now: 2 },
    );
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'Second suggestion',
          promptId: 's-1########2',
        },
      } as never),
      { now: 3 },
    );
    expect(state.lastFollowupSuggestion).toEqual({
      suggestion: 'Second suggestion',
      promptId: 's-1########2',
    });
  });

  // 【補足】ユーザーが新しいプロンプトを始めたら、lastFollowupSuggestion を消す（古い提案を出し続けない）。
  it('clears lastFollowupSuggestion when a new user prompt starts', () => {
    let state = createDaemonTranscriptState({ now: 1 });
    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'Try this',
          promptId: 's-1########1',
        },
      } as never),
      { now: 2 },
    );
    expect(state.lastFollowupSuggestion).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      normalizeDaemonEvent({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'next question' },
          },
        },
      } as never),
      { now: 3 },
    );
    expect(state.lastFollowupSuggestion).toBeUndefined();
  });

  // 【補足】ストアの clearFollowupSuggestion() で、サイドチャネルの提案を消せることを確認する。
  it('store.clearFollowupSuggestion drops the sidechannel suggestion', () => {
    const store = createDaemonTranscriptStore();
    store.dispatch(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'followup_suggestion',
        data: {
          sessionId: 's-1',
          suggestion: 'Care to elaborate?',
          promptId: 's-1########4',
        },
      } as never),
    );
    // queueMicrotask flush
    // queueMicrotask による通知の反映を待つ
    return Promise.resolve().then(() => {
      expect(store.getSnapshot().lastFollowupSuggestion).toEqual({
        suggestion: 'Care to elaborate?',
        promptId: 's-1########4',
      });
      store.clearFollowupSuggestion();
      return Promise.resolve().then(() => {
        expect(store.getSnapshot().lastFollowupSuggestion).toBeUndefined();
        // Idempotent: calling again is a no-op (no throw).
        // 冪等（idempotent）: もう一度呼んでも何も起きない（例外も投げない）。
        store.clearFollowupSuggestion();
      });
    });
  });

  // 【補足】端末レンダラーは followup の提案を debug 風の 1 行として表示する。
  it('terminal renderer surfaces followup suggestion as a debug-style line', () => {
    const text = daemonUiEventToTerminalText({
      type: 'followup.suggestion',
      sessionId: 's-1',
      suggestion: 'Try running the tests',
      promptId: 's-1########5',
    } as DaemonUiEvent);
    expect(text).toContain('suggestion');
    expect(text).toContain('Try running the tests');
  });
});

// 【補足】Agent ツール（サブエージェント起動）の permission_request の正規化の検証。
describe('permission_request normalization for Agent tools', () => {
  // 【補足】Agent の toolCall メタデータを permission.request に残し、tool.update は合成しないことを確認する。
  it('keeps Agent toolCall metadata on permission.request without synthesizing tool.update', () => {
    const events = normalizeDaemonEvent({
      id: 100,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-1',
        sessionId: 'sess-1',
        toolCall: {
          toolCallId: 'call_agent_1',
          title: 'Query website',
          status: 'pending',
          rawInput: {
            description: 'Query website',
            prompt: 'fetch data from site',
            subagent_type: 'Explore',
          },
          content: [],
          kind: 'other',
          locations: [],
        },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
        ],
      },
    } as never);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('permission.request');
    const permissionEvent = events[0] as Extract<
      DaemonUiEvent,
      { type: 'permission.request' }
    >;
    expect(permissionEvent.toolCall).toMatchObject({
      toolCallId: 'call_agent_1',
      title: 'Query website',
      rawInput: { subagent_type: 'Explore' },
    });
  });

  // 【補足】toolCall に subagent_type が無い場合は、permission.request だけを出す。
  it('emits only permission.request when toolCall has no subagent_type', () => {
    const events = normalizeDaemonEvent({
      id: 101,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-2',
        toolCall: {
          toolCallId: 'call_bash_1',
          title: 'Bash: rm -rf build',
          status: 'pending',
          rawInput: { command: 'rm -rf build' },
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    } as never);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('permission.request');
  });

  // 【補足】Agent の permission_request から SDK のツールブロックを作らない（ツールブロックは実際の tool_call で作られる）。
  it('does not create SDK tool blocks from Agent permission_request', () => {
    let state = createDaemonTranscriptState({ now: 1000 });

    const permEvents = normalizeDaemonEvent({
      id: 200,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'req-agent',
        sessionId: 'sess-1',
        toolCall: {
          toolCallId: 'call_agent_x',
          title: 'Research task',
          status: 'pending',
          rawInput: { subagent_type: 'Explore', prompt: 'research' },
          content: [],
          kind: 'other',
        },
        options: [
          { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        ],
      },
    } as never);

    state = reduceDaemonTranscriptEvents(state, permEvents, { now: 1001 });

    const toolBlocks = state.blocks.filter((b) => b.kind === 'tool');
    expect(toolBlocks).toHaveLength(0);

    const subToolEvents = normalizeDaemonEvent({
      id: 201,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_subtool_1',
          toolName: 'web_fetch',
          title: 'Fetch page',
          status: 'pending',
          parentToolCallId: 'call_agent_x',
          subagentType: 'Explore',
          rawInput: { url: 'https://example.com' },
        },
      },
    } as never);

    state = reduceDaemonTranscriptEvents(state, subToolEvents, { now: 1002 });

    const subToolBlocks = state.blocks.filter(
      (b) => b.kind === 'tool' && b.toolCallId === 'call_subtool_1',
    );
    expect(subToolBlocks).toHaveLength(1);
    expect(subToolBlocks[0]).toMatchObject({
      parentToolCallId: 'call_agent_x',
    });
    expect((subToolBlocks[0] as { parentBlockId?: string }).parentBlockId).toBe(
      undefined,
    );
  });
});

// 【補足】並列に動く複数サブエージェントのテキストが混ざる問題の修正 —— normalizer 側の検証。
// テキスト/思考チャンクの _meta.parentToolCallId を取り出し、どのサブエージェントの出力かを判別できるようにする。
describe('parallel subAgent text interleaving — normalizer', () => {
  // 【補足】agent_message_chunk の _meta から parentToolCallId を取り出す。
  it('extracts parentToolCallId from _meta on agent_message_chunk', () => {
    const events = normalizeDaemonEvent({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello' },
          _meta: { parentToolCallId: 'task-A', subagentType: 'reviewer' },
        },
      },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'assistant.text.delta',
        text: 'hello',
        parentToolCallId: 'task-A',
      }),
    ]);
  });

  // 【補足】agent_thought_chunk の _meta から parentToolCallId を取り出す。
  it('extracts parentToolCallId from _meta on agent_thought_chunk', () => {
    const events = normalizeDaemonEvent({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'thinking' },
          _meta: { parentToolCallId: 'task-B' },
        },
      },
    } as never);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'thought.text.delta',
        text: 'thinking',
        parentToolCallId: 'task-B',
      }),
    ]);
  });

  // 【補足】_meta が無ければ parentToolCallId を省略する。
  it('omits parentToolCallId when _meta is absent', () => {
    const events = normalizeDaemonEvent({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'no meta' },
        },
      },
    } as never);
    expect(events[0]).not.toHaveProperty('parentToolCallId');
  });

  // 【補足】文字列でない parentToolCallId は捨てる。
  it('drops non-string parentToolCallId from _meta', () => {
    const events = normalizeDaemonEvent({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'bad meta' },
          _meta: { parentToolCallId: 12345 },
        },
      },
    } as never);
    expect(events[0]).not.toHaveProperty('parentToolCallId');
  });
});

// 【補足】成果物（artifact）イベントの正規化の検証。
describe('daemon UI normalizer — artifact events', () => {
  // 【補足】artifact_changed を構造化されたセッションイベントとして正規化する。
  it('normalizes artifact_changed as a structured session event', () => {
    const events = normalizeDaemonEvent({
      type: 'artifact_changed',
      data: {
        sessionId: 'session-1',
        change: {
          action: 'updated',
          artifactId: 'artifact-1',
          artifact: {
            id: 'artifact-1',
            title: 'Report',
            kind: 'html',
            storage: 'workspace',
            source: 'tool',
            status: 'available',
          },
        },
      },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: 'session.artifact.changed',
        sessionId: 'session-1',
        change: expect.objectContaining({
          action: 'updated',
          artifactId: 'artifact-1',
        }),
      }),
    ]);
  });

  // 【補足】壊れた artifact_changed は debug にフォールバックする。
  it('falls back to debug for malformed artifact_changed payloads', () => {
    const events = normalizeDaemonEvent({
      type: 'artifact_changed',
      data: { sessionId: 'session-1' },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        text: 'artifact_changed: malformed artifact_changed payload',
      }),
    ]);
  });

  // 【補足】artifact_changed の change に必須フィールドが欠けていても debug にフォールバックする。
  it('falls back to debug when artifact_changed change misses required fields', () => {
    const events = normalizeDaemonEvent({
      type: 'artifact_changed',
      data: {
        sessionId: 'session-1',
        change: {},
      },
    } as never);

    expect(events).toEqual([
      expect.objectContaining({
        type: 'debug',
        text: 'artifact_changed: missing action or artifactId',
      }),
    ]);
  });
});

// 【補足】並列サブエージェントのテキスト混在の修正 —— reducer 側の検証。
// 親を持つテキストは parentToolCallId ごとの keyed map（activeAssistantBlockByParent など）で別ブロックに、
// 親を持たないテキストは従来のスカラー（単一の activeAssistantBlockId）経路で扱われる。T1〜T15 はその詳細な回帰テスト。
// 前半には、サブエージェントの詳細ブロックを捨てる圧縮（compact）モードの検証も含む。
describe('parallel subAgent text interleaving fix', () => {
  // 【補足】サブエージェントの詳細ブロックを捨てても、親の使用量（usage）は残すことを確認する。
  it('drops subagent detail blocks while retaining parent usage', () => {
    let state = createDaemonTranscriptState({
      now: 1,
      retainSubagentBlocks: false,
    });

    state = reduceDaemonTranscriptEvents(state, [
      { type: 'assistant.text.delta', text: 'Main response' },
      {
        type: 'tool.update',
        toolCallId: 'agent-task-A',
        toolName: 'agent',
        status: 'running',
      },
      {
        type: 'assistant.text.delta',
        text: 'Subagent answer',
        parentToolCallId: 'agent-task-A',
      },
      {
        type: 'thought.text.delta',
        text: 'Subagent thinking',
        parentToolCallId: 'agent-task-A',
      },
      {
        type: 'tool.update',
        toolCallId: 'child-tool',
        status: 'completed',
        parentToolCallId: 'agent-task-A',
        rawOutput: 'large tool output',
      },
      {
        type: 'assistant.usage',
        usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
        parentToolCallId: 'agent-task-A',
      },
    ] as DaemonUiEvent[]);

    expect(state.blocks).toHaveLength(2);
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'Main response',
    });
    expect(state.blocks[1]).toMatchObject({
      kind: 'tool',
      toolCallId: 'agent-task-A',
      rawOutput: {
        type: 'task_execution',
        status: 'running',
        executionSummary: {
          inputTokens: 100,
          outputTokens: 20,
          cachedTokens: 40,
          totalTokens: 120,
        },
      },
    });

    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'agent-task-A',
        toolName: 'agent',
        status: 'completed',
        content: [{ type: 'content', text: 'large result' }],
        rawOutput: {
          type: 'task_execution',
          status: 'completed',
          result: 'large result',
          taskPrompt: 'large prompt',
          toolCalls: [{ callId: 'child-tool' }],
          skills: ['repo-ops'],
          executionSummary: {
            inputTokens: 100,
            outputTokens: 20,
            cachedTokens: 40,
            totalTokens: 120,
          },
        },
      },
    ] as DaemonUiEvent[]);

    expect(
      (state.blocks[1] as { rawOutput?: Record<string, unknown> }).rawOutput,
    ).not.toMatchObject({
      result: expect.anything(),
      taskPrompt: expect.anything(),
      toolCalls: expect.anything(),
    });
    // The keep-set is what survives compaction. This pins `skills`
    // specifically — not the whole set — because dropping it from that list
    // 日本語
    // keep-set（圧縮後も残すフィールドの集合）が、圧縮を生き残るもの。ここでは集合全体ではなく `skills` を特に固定する。
    // そうしないと、それをリストから落としてもテストが通ってしまい、永続化されたトランスクリプトから復元したセッションが
    // ライブ実行で記録したスキル一覧を黙って失う。
    // otherwise ships green and a session restored from a persisted
    // transcript silently loses the skill list the live run recorded.
    expect(
      (state.blocks[1] as { rawOutput?: Record<string, unknown> }).rawOutput,
    ).toMatchObject({ skills: ['repo-ops'] });
    expect(state.blocks[1]).not.toHaveProperty('content');
  });

  // 【補足】永続化された集計値が今の累積より小さい、または一部だけの場合でも、累積済みの使用量を減らさないことを確認する。
  it.each([
    { inputTokens: 1000, outputTokens: 200, cachedTokens: 100 },
    { outputTokens: 200 },
  ])(
    'preserves accumulated usage after a lower or partial persisted aggregate: %j',
    (summary) => {
      let state = createDaemonTranscriptState({
        now: 1,
        retainSubagentBlocks: false,
      });

      state = reduceDaemonTranscriptEvents(state, [
        {
          type: 'tool.update',
          toolCallId: 'agent-task-B',
          toolName: 'agent',
          status: 'running',
          rawOutput: { type: 'task_execution', status: 'running' },
        },
        {
          type: 'assistant.usage',
          usage: { inputTokens: 5000, outputTokens: 800, cachedTokens: 200 },
          parentToolCallId: 'agent-task-B',
        },
      ] as DaemonUiEvent[]);

      expect(state.blocks[0]).toMatchObject({
        kind: 'tool',
        rawOutput: {
          executionSummary: {
            inputTokens: 5000,
            outputTokens: 800,
            cachedTokens: 200,
            totalTokens: 5800,
          },
        },
      });

      state = reduceDaemonTranscriptEvents(state, [
        {
          type: 'tool.update',
          toolCallId: 'agent-task-B',
          toolName: 'agent',
          status: 'completed',
          sourceRecordIds: ['result-B'],
          rawOutput: {
            type: 'task_execution',
            status: 'completed',
            executionSummary: summary,
          },
        },
        {
          type: 'assistant.usage',
          parentToolCallId: 'agent-task-B',
          sourceRecordIds: ['result-B'],
          usage: {
            inputTokens: summary.inputTokens ?? 0,
            outputTokens: summary.outputTokens,
            cachedTokens: summary.cachedTokens ?? 0,
          },
        },
      ] as DaemonUiEvent[]);

      expect(state.blocks[0]).toMatchObject({
        kind: 'tool',
        status: 'completed',
        rawOutput: {
          type: 'task_execution',
          status: 'completed',
          executionSummary: {
            inputTokens: 5000,
            outputTokens: 800,
            cachedTokens: 200,
            totalTokens: 5800,
          },
        },
      });
    },
  );

  // 【補足】マージしたサブエージェントの合計値の一貫性を保ち、入力イベントオブジェクトは書き換えない（ミューテーションしない）ことを確認する。
  it('keeps merged subagent totals consistent without mutating the event', () => {
    let state = createDaemonTranscriptState({
      now: 1,
      retainSubagentBlocks: false,
    });
    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'agent-task-C',
        toolName: 'agent',
        status: 'running',
        rawOutput: {
          type: 'task_execution',
          executionSummary: {
            inputTokens: 5000,
            outputTokens: 800,
            totalTokens: 5800,
          },
        },
      },
    ] as DaemonUiEvent[]);
    const completed = {
      type: 'tool.update' as const,
      toolCallId: 'agent-task-C',
      toolName: 'agent',
      status: 'completed',
      rawOutput: {
        type: 'task_execution',
        executionSummary: {
          inputTokens: 4500,
          outputTokens: 1000,
          totalTokens: 5500,
        },
      },
    };

    state = reduceDaemonTranscriptEvents(state, [completed]);

    expect(state.blocks[0]).toMatchObject({
      rawOutput: {
        executionSummary: {
          inputTokens: 5000,
          outputTokens: 1000,
          totalTokens: 6000,
        },
      },
    });
    expect(completed.rawOutput.executionSummary).toEqual({
      inputTokens: 4500,
      outputTokens: 1000,
      totalTokens: 5500,
    });
  });

  // 【補足】圧縮した task_execution 出力でも executionMode（実行モード）を保持する。
  it('retains executionMode in compacted task_execution output', () => {
    let state = createDaemonTranscriptState({
      now: 1,
      retainSubagentBlocks: false,
    });

    state = reduceDaemonTranscriptEvents(state, [
      {
        type: 'tool.update',
        toolCallId: 'agent-task-mode',
        toolName: 'agent',
        status: 'running',
        rawOutput: {
          type: 'task_execution',
          status: 'running',
          executionMode: 'background',
          subagentName: 'probe',
        },
      },
    ] as DaemonUiEvent[]);

    // Web Shell classification treats executionMode as authoritative from
    // the first running update; summary-mode compaction must not drop it.
    // 日本語
    // Web Shell の分類は、最初の running 更新から executionMode を正とみなす。要約モードの圧縮でそれを落としてはならない。
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      toolCallId: 'agent-task-mode',
      rawOutput: {
        type: 'task_execution',
        status: 'running',
        executionMode: 'background',
        subagentName: 'probe',
      },
    });
  });

  // 【補足】ストアの reset() 後も、サブエージェントブロックの除外設定が有効なままであることを確認する。
  it('keeps subagent block filtering enabled after store reset', () => {
    const store = createDaemonTranscriptStore({ retainSubagentBlocks: false });
    store.reset();
    store.dispatch({
      type: 'assistant.text.delta',
      text: 'Subagent answer',
      parentToolCallId: 'agent-task-A',
    });

    expect(store.getSnapshot().retainSubagentBlocks).toBe(false);
    expect(store.getSnapshot().blocks).toHaveLength(0);
  });

  // 【補足】T1: parentToolCallId ごとにテキストチャンクを別々のブロックへ分ける。
  it('T1: separates text chunks by parentToolCallId into independent blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'tool.update',
          toolCallId: 'agent-task-A',
          title: 'Agent (code-reviewer)',
          status: 'running',
          subagentType: 'code-reviewer',
        } as DaemonUiEvent,
        {
          type: 'tool.update',
          toolCallId: 'agent-task-B',
          title: 'Agent (pr-test-analyzer)',
          status: 'running',
          subagentType: 'pr-test-analyzer',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'Agent A says: hello ',
          parentToolCallId: 'agent-task-A',
        },
        {
          type: 'assistant.text.delta',
          text: 'Agent B says: world ',
          parentToolCallId: 'agent-task-B',
        },
        {
          type: 'assistant.text.delta',
          text: 'from agent A',
          parentToolCallId: 'agent-task-A',
        },
        {
          type: 'assistant.text.delta',
          text: 'from agent B',
          parentToolCallId: 'agent-task-B',
        },
      ],
      { now: 3 },
    );

    const assistantBlocks = state.blocks.filter(
      (b) => b.kind === 'assistant',
    ) as Array<{ text: string; parentToolCallId?: string }>;

    expect(assistantBlocks).toHaveLength(2);
    expect(assistantBlocks[0]!.text).toBe('Agent A says: hello from agent A');
    expect(assistantBlocks[0]!.parentToolCallId).toBe('agent-task-A');
    expect(assistantBlocks[1]!.text).toBe('Agent B says: world from agent B');
    expect(assistantBlocks[1]!.parentToolCallId).toBe('agent-task-B');
  });

  // 【補足】T2: スコープ付きの clearActiveText — サブエージェント A のツールが、サブエージェント B のテキストを中断しない。
  it('T2: scoped clearActiveText — subAgent A tool does not interrupt subAgent B text', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'A text ',
          parentToolCallId: 'task-A',
        },
        {
          type: 'assistant.text.delta',
          text: 'B text ',
          parentToolCallId: 'task-B',
        },
        {
          type: 'tool.update',
          toolCallId: 'child-tool-1',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-A',
        } as DaemonUiEvent,
        {
          type: 'assistant.text.delta',
          text: 'B continues',
          parentToolCallId: 'task-B',
        },
      ],
      { now: 2 },
    );

    const bBlocks = state.blocks.filter(
      (b) =>
        b.kind === 'assistant' &&
        (b as { parentToolCallId?: string }).parentToolCallId === 'task-B',
    ) as Array<{ text: string }>;
    expect(bBlocks).toHaveLength(1);
    expect(bBlocks[0]!.text).toBe('B text B continues');
  });

  // 【補足】T3: finishAssistant が keyed map のすべてのブロックを streaming=false にする。
  it('T3: finishAssistant sets streaming=false on all keyed-map blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'A streaming',
          parentToolCallId: 'task-A',
        },
        {
          type: 'assistant.text.delta',
          text: 'B streaming',
          parentToolCallId: 'task-B',
        },
      ],
      { now: 2 },
    );

    const before = state.blocks.filter((b) => b.kind === 'assistant') as Array<{
      streaming?: boolean;
    }>;
    expect(before[0]!.streaming).toBe(true);
    expect(before[1]!.streaming).toBe(true);

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stop' }],
      { now: 3 },
    );

    const after = state.blocks.filter((b) => b.kind === 'assistant') as Array<{
      streaming?: boolean;
    }>;
    expect(after[0]!.streaming).toBe(false);
    expect(after[1]!.streaming).toBe(false);
  });

  // 【補足】T3b: finishAssistant が keyed の思考ブロックも streaming=false にする。
  it('T3b: finishAssistant sets streaming=false on keyed thought blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'A thinking',
          parentToolCallId: 'task-A',
        },
        {
          type: 'thought.text.delta',
          text: 'B thinking',
          parentToolCallId: 'task-B',
        },
      ],
      { now: 2 },
    );

    const before = state.blocks.filter((b) => b.kind === 'thought') as Array<{
      streaming?: boolean;
    }>;
    expect(before[0]!.streaming).toBe(true);
    expect(before[1]!.streaming).toBe(true);

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stop' }],
      { now: 3 },
    );

    const after = state.blocks.filter((b) => b.kind === 'thought') as Array<{
      streaming?: boolean;
      updatedAt?: number;
    }>;
    expect(after[0]!.streaming).toBe(false);
    expect(after[1]!.streaming).toBe(false);
    expect(after[0]!.updatedAt).toBe(3);
    expect(after[1]!.updatedAt).toBe(3);
    expect(state.activeThoughtBlockByParent).toEqual({});
  });

  // 【補足】T4: 回帰確認 — parentToolCallId の無いテキストはスカラー経路を使う。
  it('T4: regression — text without parentToolCallId uses scalar path', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        { type: 'assistant.text.delta', text: 'first ' },
        { type: 'assistant.text.delta', text: 'second' },
      ],
      { now: 2 },
    );

    const blocks = state.blocks.filter((b) => b.kind === 'assistant');
    expect(blocks).toHaveLength(1);
    expect((blocks[0] as { text: string }).text).toBe('first second');
  });

  // 【補足】T5: keyed 経路とスカラー経路が干渉せずに共存する。
  it('T5: keyed and scalar paths coexist without interference', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'subagent text',
          parentToolCallId: 'task-X',
        },
        { type: 'assistant.text.delta', text: 'top-level text' },
        {
          type: 'assistant.text.delta',
          text: ' more subagent',
          parentToolCallId: 'task-X',
        },
      ],
      { now: 2 },
    );

    const assistantBlocks = state.blocks.filter(
      (b) => b.kind === 'assistant',
    ) as Array<{ text: string; parentToolCallId?: string }>;

    expect(assistantBlocks).toHaveLength(2);

    const subagentBlock = assistantBlocks.find(
      (b) => b.parentToolCallId === 'task-X',
    );
    const topLevelBlock = assistantBlocks.find(
      (b) => b.parentToolCallId === undefined,
    );
    expect(subagentBlock!.text).toBe('subagent text more subagent');
    expect(topLevelBlock!.text).toBe('top-level text');
  });

  // 【補足】T6: trimTranscriptState が activeAssistantBlockByParent から古いエントリを取り除く。
  it('T6: trimTranscriptState prunes stale entries from activeAssistantBlockByParent', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 3 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'will be trimmed',
          parentToolCallId: 'old-task',
        },
        {
          type: 'tool.update',
          toolCallId: 'tool-1',
          title: 'Bash',
          status: 'running',
        } as DaemonUiEvent,
        { type: 'user.text.delta', text: 'user msg' },
        {
          type: 'tool.update',
          toolCallId: 'tool-2',
          title: 'Read',
          status: 'running',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    expect(state.blocks.length).toBeLessThanOrEqual(3);
    expect(state.activeAssistantBlockByParent['old-task']).toBeUndefined();
  });

  // 【補足】T7: appendLocalUserTranscriptMessage がアクティブなサブエージェントテキストの map をクリアする。
  it('T7: appendLocalUserTranscriptMessage clears active subAgent text maps', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'streaming...',
          parentToolCallId: 'task-Y',
        },
      ],
      { now: 2 },
    );

    expect(state.activeAssistantBlockByParent['task-Y']).toBeDefined();

    state = appendLocalUserTranscriptMessage(state, 'user msg', { now: 3 });

    expect(state.activeAssistantBlockByParent).toEqual({});
    expect(state.activeThoughtBlockByParent).toEqual({});
    expect(
      state.blocks.find(
        (block) =>
          block.kind === 'assistant' && block.parentToolCallId === 'task-Y',
      ),
    ).toMatchObject({ streaming: false, updatedAt: 3 });
  });

  // 【補足】T8: 同じ親の思考が来たら assistant ブロックを外し、ストリーミングを確定させる。
  it('T8: thought evicts assistant block and finalizes streaming for same parent', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'assistant streaming',
          parentToolCallId: 'task-Z',
        },
      ],
      { now: 2 },
    );

    const beforeBlocks = state.blocks.filter(
      (b) => b.kind === 'assistant',
    ) as Array<{ streaming?: boolean }>;
    expect(beforeBlocks[0]!.streaming).toBe(true);

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'now thinking',
          parentToolCallId: 'task-Z',
        },
      ],
      { now: 3 },
    );

    expect(state.activeAssistantBlockByParent['task-Z']).toBeUndefined();
    const afterBlocks = state.blocks.filter(
      (b) => b.kind === 'assistant',
    ) as Array<{ streaming?: boolean }>;
    expect(afterBlocks[0]!.streaming).toBe(false);

    const thoughtBlocks = state.blocks.filter((b) => b.kind === 'thought');
    expect(thoughtBlocks).toHaveLength(1);
  });

  // 【補足】T9: tool.update によるスコープ付き clearActiveText で、思考テキストもクリアされる。
  it('T9: thought text cleared by scoped clearActiveText from tool.update', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'thinking...',
          parentToolCallId: 'task-W',
        },
        {
          type: 'tool.update',
          toolCallId: 'child-tool',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-W',
        } as DaemonUiEvent,
        {
          type: 'thought.text.delta',
          text: 'new thought',
          parentToolCallId: 'task-W',
        },
      ],
      { now: 2 },
    );

    const thoughtBlocks = state.blocks.filter(
      (b) =>
        b.kind === 'thought' &&
        (b as { parentToolCallId?: string }).parentToolCallId === 'task-W',
    ) as Array<{ text: string }>;
    expect(thoughtBlocks).toHaveLength(2);
    expect(thoughtBlocks[0]!.text).toBe('thinking...');
    expect(thoughtBlocks[1]!.text).toBe('new thought');
  });

  // 【補足】T10: trimTranscriptState が activeThoughtBlockByParent も整理する。
  it('T10: trimTranscriptState prunes activeThoughtBlockByParent', () => {
    let state = createDaemonTranscriptState({ now: 1, maxBlocks: 3 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'will be trimmed',
          parentToolCallId: 'old-thought',
        },
        {
          type: 'tool.update',
          toolCallId: 'tool-1',
          title: 'Bash',
          status: 'running',
        } as DaemonUiEvent,
        { type: 'user.text.delta', text: 'user msg' },
        {
          type: 'tool.update',
          toolCallId: 'tool-2',
          title: 'Read',
          status: 'running',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    expect(state.blocks.length).toBeLessThanOrEqual(3);
    expect(state.activeThoughtBlockByParent['old-thought']).toBeUndefined();
  });

  // 【補足】T11: finishAssistant がエントリを持つ activeThoughtBlockByParent をクリアする。
  it('T11: finishAssistant clears activeThoughtBlockByParent with entries', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'thinking...',
          parentToolCallId: 'task-T',
        },
        {
          type: 'assistant.text.delta',
          text: 'responding...',
          parentToolCallId: 'task-T2',
        },
      ],
      { now: 2 },
    );

    expect(state.activeThoughtBlockByParent['task-T']).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stop' }],
      { now: 3 },
    );

    expect(state.activeThoughtBlockByParent).toEqual({});
    expect(state.activeAssistantBlockByParent).toEqual({});
  });

  // 【補足】T12: 同じ親の assistant が来たら思考ブロックを外す。
  it('T12: assistant evicts thought block for same parent', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'thought.text.delta',
          text: 'thinking first',
          parentToolCallId: 'task-E',
        },
      ],
      { now: 2 },
    );

    expect(state.activeThoughtBlockByParent['task-E']).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'now responding',
          parentToolCallId: 'task-E',
        },
      ],
      { now: 3 },
    );

    expect(state.activeThoughtBlockByParent['task-E']).toBeUndefined();
    expect(state.activeAssistantBlockByParent['task-E']).toBeDefined();
    expect(
      state.blocks.find((block) => block.kind === 'thought'),
    ).toMatchObject({ streaming: false, updatedAt: 3 });
  });

  // 【補足】T12b: スカラーの assistant が、前のスカラー思考ブロックを確定させる。
  it('T12b: scalar assistant finalizes previous scalar thought block', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'thought.text.delta', text: 'thinking first' }],
      { now: 2 },
    );

    expect(state.activeThoughtBlockId).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'now responding' }],
      { now: 3 },
    );

    expect(state.activeThoughtBlockId).toBeUndefined();
    expect(state.activeAssistantBlockId).toBeDefined();
    expect(
      state.blocks.find((block) => block.kind === 'thought'),
    ).toMatchObject({ streaming: false, updatedAt: 3 });
  });

  // 【補足】T12c: スカラーの思考が、前のスカラー assistant ブロックを確定させる。
  it('T12c: scalar thought finalizes previous scalar assistant block', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer first' }],
      { now: 2 },
    );

    expect(state.activeAssistantBlockId).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'thought.text.delta', text: 'thinking next' }],
      { now: 3 },
    );

    expect(state.activeAssistantBlockId).toBeUndefined();
    expect(state.activeThoughtBlockId).toBeDefined();
    expect(
      state.blocks.find((block) => block.kind === 'assistant'),
    ).toMatchObject({ streaming: false, updatedAt: 3 });
  });

  // 【補足】T12d: スカラーのユーザーテキストが、前のスカラー assistant ブロックを確定させる。
  it('T12d: scalar user text finalizes previous scalar assistant block', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.text.delta', text: 'answer first' }],
      { now: 2 },
    );

    expect(state.activeAssistantBlockId).toBeDefined();

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'user.text.delta', text: 'new question' }],
      { now: 3 },
    );

    expect(state.activeAssistantBlockId).toBeUndefined();
    expect(state.activeUserBlockId).toBeDefined();
    expect(
      state.blocks.find((block) => block.kind === 'assistant'),
    ).toMatchObject({ streaming: false, updatedAt: 3 });
  });

  // 【補足】T13: スコープ付き clearActiveText が、クリアしたブロックを streaming=false にする。
  it('T13: scoped clearActiveText sets streaming=false on cleared block', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'A streaming',
          parentToolCallId: 'task-A',
        },
        {
          type: 'assistant.text.delta',
          text: 'B streaming',
          parentToolCallId: 'task-B',
        },
        {
          type: 'tool.update',
          toolCallId: 'child-tool',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-A',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    const aBlocks = state.blocks.filter(
      (b) =>
        b.kind === 'assistant' &&
        (b as { parentToolCallId?: string }).parentToolCallId === 'task-A',
    ) as Array<{ streaming?: boolean }>;
    expect(aBlocks[0]!.streaming).toBe(false);

    const bBlocks = state.blocks.filter(
      (b) =>
        b.kind === 'assistant' &&
        (b as { parentToolCallId?: string }).parentToolCallId === 'task-B',
    ) as Array<{ streaming?: boolean }>;
    expect(bBlocks[0]!.streaming).toBe(true);
  });

  // 【補足】T13b: スコープ付き clearActiveText が、同じ親の assistant と思考の両方を確定させる。
  it('T13b: scoped clearActiveText finalizes assistant and thought for the same parent', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        {
          type: 'assistant.text.delta',
          text: 'assistant streaming',
          parentToolCallId: 'task-A',
        },
        {
          type: 'thought.text.delta',
          text: 'thought streaming',
          parentToolCallId: 'task-B',
        },
        {
          type: 'tool.update',
          toolCallId: 'child-tool-A',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-A',
        } as DaemonUiEvent,
        {
          type: 'tool.update',
          toolCallId: 'child-tool-B',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-B',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    expect(
      state.blocks.find(
        (block) =>
          block.kind === 'assistant' && block.parentToolCallId === 'task-A',
      ),
    ).toMatchObject({ streaming: false });
    expect(
      state.blocks.find(
        (block) =>
          block.kind === 'thought' && block.parentToolCallId === 'task-B',
      ),
    ).toMatchObject({ streaming: false });
    expect(state.activeAssistantBlockByParent['task-A']).toBeUndefined();
    expect(state.activeThoughtBlockByParent['task-B']).toBeUndefined();
  });

  // 【補足】T14: スコープ付き clearActiveText は、スカラーの activeAssistantBlockId を残す（親付きのクリアが親なしのテキストに影響しない）。
  it('T14: scoped clearActiveText preserves scalar activeAssistantBlockId', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        { type: 'assistant.text.delta', text: 'scalar text' },
        {
          type: 'assistant.text.delta',
          text: 'keyed text',
          parentToolCallId: 'task-K',
        },
        {
          type: 'tool.update',
          toolCallId: 'child-tool',
          title: 'Bash',
          status: 'running',
          parentToolCallId: 'task-K',
        } as DaemonUiEvent,
      ],
      { now: 2 },
    );

    const scalarBlock = state.blocks.find(
      (b) =>
        b.kind === 'assistant' &&
        (b as { parentToolCallId?: string }).parentToolCallId === undefined,
    ) as { streaming?: boolean } | undefined;
    expect(scalarBlock?.streaming).toBe(true);
    expect(state.activeAssistantBlockId).toBeDefined();

    const keyedBlock = state.blocks.find(
      (b) =>
        b.kind === 'assistant' &&
        (b as { parentToolCallId?: string }).parentToolCallId === 'task-K',
    ) as { streaming?: boolean } | undefined;
    expect(keyedBlock?.streaming).toBe(false);
    expect(state.activeAssistantBlockByParent['task-K']).toBeUndefined();
  });

  // 【補足】T15: finishAssistant がスカラーと keyed の両方のブロックを確定させる。
  it('T15: finishAssistant finalizes both scalar and keyed blocks', () => {
    let state = createDaemonTranscriptState({ now: 1 });

    state = reduceDaemonTranscriptEvents(
      state,
      [
        { type: 'assistant.text.delta', text: 'scalar streaming' },
        {
          type: 'assistant.text.delta',
          text: 'keyed streaming',
          parentToolCallId: 'task-M',
        },
      ],
      { now: 2 },
    );

    state = reduceDaemonTranscriptEvents(
      state,
      [{ type: 'assistant.done', reason: 'stop' }],
      { now: 3 },
    );

    const allAssistant = state.blocks.filter(
      (b) => b.kind === 'assistant',
    ) as Array<{ streaming?: boolean }>;
    expect(allAssistant).toHaveLength(2);
    expect(allAssistant[0]!.streaming).toBe(false);
    expect(allAssistant[1]!.streaming).toBe(false);
    expect(state.activeAssistantBlockId).toBeUndefined();
    expect(state.activeAssistantBlockByParent).toEqual({});
  });

  // 【補足】録画（recording、セッション記録）の劣化を、ライブ通知でもスナップショットでも回復可能なエラーとして正規化する。
  it('normalizes live and snapshot recording degradation as recoverable errors', () => {
    const live = normalizeDaemonEvent({
      id: 80,
      v: 1,
      type: 'session_recording_degraded',
      data: { sessionId: 's-1', reason: 'write_failed' },
    });
    const snapshot = normalizeDaemonEvent({
      id: 81,
      v: 1,
      type: 'session_snapshot',
      data: { sessionId: 's-1', recordingDegraded: true },
    });

    expect(live).toMatchObject([
      {
        type: 'error',
        code: 'session_recording_degraded',
        recoverable: true,
      },
    ]);
    expect(snapshot).toMatchObject([
      {
        type: 'error',
        code: 'session_recording_degraded',
        recoverable: true,
      },
    ]);
  });

  // 【補足】健全な録画スナップショットを警告にしない。
  it('does not turn a healthy recording snapshot into a warning', () => {
    const events = normalizeDaemonEvent({
      id: 82,
      v: 1,
      type: 'session_snapshot',
      data: { sessionId: 's-1', recordingDegraded: false },
    });

    expect(events).toEqual([]);
  });

  // 【補足】壊れた録画スナップショットは debug イベントとして正規化する。
  it('normalizes malformed recording snapshots as debug events', () => {
    for (const data of [
      { recordingDegraded: false },
      { sessionId: 's-1', recordingDegraded: 'yes' },
    ]) {
      expect(
        normalizeDaemonEvent({
          id: 83,
          v: 1,
          type: 'session_snapshot',
          data,
        }),
      ).toMatchObject([
        {
          type: 'debug',
          text: expect.stringContaining('malformed recording snapshot'),
        },
      ]);
    }
  });
});

// 【補足】サブエージェントのセッション準備完了（subagentSessionReady）の検証。
describe('subagent session readiness', () => {
  // 【補足】メタデータだけの準備完了通知で、起動済みのエージェントブロックが更新されることを、圧縮あり/なしの両方で確認する。
  it.each([true, false])(
    'updates a started agent from meta-only readiness with compact=%s',
    (compact) => {
      let state = createDaemonTranscriptState({
        retainSubagentBlocks: !compact,
      });
      const apply = (sessionUpdate: string, subagentSessionReady: boolean) => {
        state = reduceDaemonTranscriptEvents(
          state,
          normalizeDaemonEvent({
            id: subagentSessionReady ? 2 : 1,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate,
                toolCallId: 'agent-1',
                ...(sessionUpdate === 'tool_call'
                  ? { title: 'Review changes', status: 'in_progress' }
                  : {}),
                _meta: { toolName: 'agent', subagentSessionReady },
              },
            },
          }),
        );
      };
      apply('tool_call', false);
      expect(state.blocks).toMatchObject([{ subagentSessionReady: false }]);
      const id = state.blocks[0].id;
      apply('tool_call_update', true);
      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        id,
        toolCallId: 'agent-1',
        title: 'Review changes',
        status: 'in_progress',
        subagentSessionReady: true,
      });
    },
  );

  // 【補足】圧縮あり/なしと部分的な更新を経ても、準備完了状態が保持されることを確認する。
  it.each([true, false])(
    'retains readiness through compact=%s and partial updates',
    (compact) => {
      let state = createDaemonTranscriptState({
        now: 1,
        retainSubagentBlocks: !compact,
      });
      const apply = (update: Record<string, unknown>) => {
        const events = normalizeDaemonEvent({
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'agent-1',
              ...update,
            },
          },
        });
        state = reduceDaemonTranscriptEvents(state, events);
      };
      apply({
        toolName: 'agent',
        _meta: { subagentSessionReady: false, phase: 'preparing' },
      });
      expect(state.blocks[0]).toMatchObject({ subagentSessionReady: false });
      apply({ rawOutput: { type: 'task_execution', status: 'running' } });
      expect(state.blocks[0]).toMatchObject({ subagentSessionReady: false });
      apply({
        rawOutput: { type: 'task_execution', subagentSessionReady: true },
      });
      expect(state.blocks[0]).toMatchObject({ subagentSessionReady: true });
      apply({ _meta: { subagentSessionReady: false } });
      apply({ status: 'failed' });
      expect(state.blocks[0]).toMatchObject({
        subagentSessionReady: true,
        status: 'failed',
      });
    },
  );

  // 【補足】古い形式や不正な準備完了の値（undefined / 'false' / 0）を「作成中」と解釈しないことを確認する。
  it.each([undefined, 'false', 0])(
    'does not interpret legacy or invalid readiness %s as creating',
    (value) => {
      const events = normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'legacy',
            toolName: 'agent',
            _meta: { subagentSessionReady: value },
          },
        },
      });
      expect(events[0]).not.toHaveProperty('subagentSessionReady');
      const state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        events,
      );
      expect(state.blocks[0]).not.toHaveProperty('subagentSessionReady');
    },
  );
});

// 【補足】バックグラウンドタスク完了時のステータス表示の検証。ファイル末尾の describe 外のテストも同じテーマ
// （バックグラウンド実行の由来・識別子の保持）を扱っている。
describe('background completion status', () => {
  // 【補足】キューで待っている完了済みタスクの通知では、モデルのストリーム（assistant の生成中ブロック）を開始しない。
  it('does not start a model stream for a completed task waiting in the queue', () => {
    const events = normalizeDaemonEvent({
      v: 1,
      id: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Explore completed' },
          _meta: {
            source: 'background_task_completed',
            backgroundTask: {
              taskId: 'task-1',
              kind: 'agent',
              status: 'completed',
            },
          },
        },
      },
    });
    expect(events).toMatchObject([
      {
        type: 'status',
        source: 'background_task_completed',
        data: { taskId: 'task-1' },
      },
    ]);
    expect(events.some((event) => event.type === 'assistant.text.delta')).toBe(
      false,
    );
  });
});

// 【補足】以下は describe の外に置かれたトップレベルのテスト（バックグラウンド実行関連）。
// ツールが先に届くリプレイでも、自動実行の由来（backgroundTurn）を保持することを確認する。
it('retains automatic execution provenance on a tool-first replay', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read',
        status: 'pending',
        _meta: { backgroundTurn },
      },
    },
  });
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState(),
    events,
  );
  expect(state.blocks[0]).toMatchObject({
    kind: 'tool',
    promptId: 'auto-1',
    backgroundTurn,
  });
});

// 【補足】壊れたバックグラウンド由来情報は無視し、信頼できない kind の値を無理に型変換（coerce）しない。
it('ignores malformed background provenance without coercing untrusted kind values', () => {
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read',
        status: 'pending',
        _meta: {
          backgroundTurn: {
            turnId: 'auto-1',
            taskId: 'task-1',
            kind: Object.create(null),
            startedAt: 100,
          },
        },
      },
    },
  });
  expect(events).not.toHaveLength(0);
  for (const event of events)
    expect(event).not.toHaveProperty('backgroundTurn');
});

// 【補足】権限要求が先に届く更新でも、バックグラウンド実行の識別子を保持する。
it('retains background execution identity on permission-first updates', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'permission_request',
    promptId: 'auto-1',
    data: {
      requestId: 'permission-1',
      backgroundTurn,
      request: {
        toolCall: { toolCallId: 'tool-1', title: 'Read file' },
        options: [],
      },
    },
  });
  expect(events[0]).toMatchObject({ backgroundTurn });
});

// 【補足】開始時刻が負数のバックグラウンド実行の記述子は無視する。
it('ignores background execution descriptors with a negative start time', () => {
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read',
        status: 'pending',
        _meta: {
          backgroundTurn: {
            turnId: 'auto-1',
            taskId: 'task-1',
            kind: 'agent',
            startedAt: -1,
          },
        },
      },
    },
  });
  expect(events[0]).not.toHaveProperty('backgroundTurn');
});

// 【補足】自動開始を assistant テキストではなく、ライフサイクルの status として表示する。
it('projects an automatic start as lifecycle status without assistant text', () => {
  const backgroundTurn = {
    turnId: 'auto',
    taskId: 'task',
    kind: 'agent',
    startedAt: 100,
  };
  const events = normalizeDaemonEvent({
    v: 1,
    id: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Worker label' },
        _meta: {
          source: 'background_notification_turn_started',
          backgroundTurn,
          qwenDiscreteMessage: true,
        },
      },
    },
  });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    type: 'status',
    source: 'background_notification_turn_started',
    backgroundTurn,
  });
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState(),
    events,
  );
  expect(state.blocks[0]).toMatchObject({ kind: 'status', backgroundTurn });
  expect(state.activeAssistantBlockId).toBeUndefined();
});

// 【補足】バックグラウンドタスク完了などの通知の後に続くテキストは、別のブロックに分ける。
it.each(['background_task_completed', 'background_notification_turn_started'])(
  'keeps text after %s in a separate block',
  (source) => {
    const chunk = (text: string, id: number, meta?: Record<string, unknown>) =>
      normalizeDaemonEvent({
        v: 1,
        id,
        type: 'session_update',
        promptId: 'prompt-1',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
            ...(meta ? { _meta: meta } : {}),
          },
        },
      });
    const state = reduceDaemonTranscriptEvents(createDaemonTranscriptState(), [
      ...chunk('A', 1),
      ...chunk('marker', 2, { source }),
      ...chunk('B', 3),
    ]);
    expect(
      state.blocks.map((block) => [
        block.kind,
        'text' in block ? block.text : undefined,
      ]),
    ).toEqual([
      ['assistant', 'A'],
      ['status', 'marker'],
      ['assistant', 'B'],
    ]);
  },
);

// 【補足】ライブとリプレイのイベントで、同じバックグラウンドテキストの実行 ID を保持する。
it('retains the same background text execution ID for live and replay events', () => {
  const backgroundTurn = {
    turnId: 'automatic',
    taskId: 'task',
    kind: 'agent',
    startedAt: 100,
  };
  const event = {
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Result' },
        _meta: { backgroundTurn },
      },
    },
  } as const;
  for (const promptId of [backgroundTurn.turnId, undefined]) {
    const events = normalizeDaemonEvent({
      ...event,
      ...(promptId ? { promptId } : {}),
    });
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      events,
    );
    expect(events[0]).toMatchObject({
      promptId: backgroundTurn.turnId,
      backgroundTurn,
    });
    expect(state.blocks[0]).toMatchObject({
      kind: 'assistant',
      text: 'Result',
      promptId: backgroundTurn.turnId,
    });
  }
  expect(
    normalizeDaemonEvent({ ...event, promptId: 'explicit' })[0],
  ).toMatchObject({ promptId: 'explicit' });
});

// 【補足】トランスクリプトの時刻計測フレーム（_meta.timing）の検証。LLM リクエストやツール実行の所要時間・
// 最初のトークンまでの時間（TTFT: time to first token）などを extractTranscriptTiming() で取り出す。
// 不正な値は捨てつつ、使える値は残すことを確認する。
describe('transcript timing frames', () => {
  // 【補足】テキストが空の agent_message_chunk に timing だけを載せた、典型的なリクエスト計測フレーム。
  const TIMING_FRAME = {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: {
      timing: {
        kind: 'request',
        status: 'ok',
        durationMs: 6544,
        ttftMs: 2344,
        startedAt: 1_760_000_000_000,
        responseId: 'chatcmpl-abc',
        promptId: 'session-1########0',
        model: 'qwen3.8-max',
      },
    },
  };

  // 【補足】計測フレームは UI イベントを 1 つも生成しない（既存クライアントの表示に影響しない）。
  it('normalizes a timing frame to no UI events', () => {
    // Existing clients must stay unaffected by the new frame: it carries no
    // text and no usage, so the normalizer has nothing to surface.
    // 日本語
    // 既存のクライアントはこの新しいフレームの影響を受けてはならない。テキストも使用量も持たないので、normalizer が表示するものは無い。
    expect(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: { update: TIMING_FRAME },
      } as never),
    ).toEqual([]);
  });

  // 【補足】リクエストの実行識別子（executionId）を検証する。空文字・空白・null・数値は捨てる。
  it.each(['execution-1', '', '   ', null, 42])(
    'validates request execution identity %s',
    (executionId) => {
      const update = {
        ...TIMING_FRAME,
        _meta: {
          ...TIMING_FRAME._meta,
          timing: { ...TIMING_FRAME._meta.timing, executionId },
        },
      };
      const timing = extractTranscriptTiming(update);
      if (executionId === 'execution-1')
        expect(timing?.executionId).toBe(executionId);
      else expect(timing).not.toHaveProperty('executionId');
      expect(
        normalizeDaemonEvent({
          v: 1,
          type: 'session_update',
          data: { update },
        }),
      ).toEqual([]);
    },
  );

  // 【補足】リクエストの計測フレームを読み取る。
  it('reads a request timing frame', () => {
    expect(extractTranscriptTiming(TIMING_FRAME)).toEqual({
      kind: 'request',
      status: 'ok',
      durationMs: 6544,
      ttftMs: 2344,
      startedAt: 1_760_000_000_000,
      responseId: 'chatcmpl-abc',
      promptId: 'session-1########0',
      model: 'qwen3.8-max',
    });
  });

  // 【補足】最初に見える出力までのオフセット（firstVisibleOffsetMs）を検証する。負数や範囲外、文字列は捨てる。
  it.each([2544, -1, 7000, '2544'])(
    'validates the request first visible offset %s',
    (firstVisibleOffsetMs) => {
      const timing = extractTranscriptTiming({
        _meta: {
          timing: { ...TIMING_FRAME._meta.timing, firstVisibleOffsetMs },
        },
      });
      expect(timing?.ttftMs).toBe(2344);
      expect(timing?.firstVisibleOffsetMs).toBe(
        firstVisibleOffsetMs === 2544 ? 2544 : undefined,
      );
    },
  );

  // 【補足】ツールの計測フレームを読み取る。
  it('reads a tool timing frame', () => {
    expect(
      extractTranscriptTiming({
        ...TIMING_FRAME,
        _meta: {
          timing: {
            kind: 'tool',
            durationMs: 16,
            callId: 'call-1',
            toolName: 'read_file',
            toolStatus: 'success',
            responseId: 'chatcmpl-abc',
          },
        },
      }),
    ).toEqual({
      kind: 'tool',
      durationMs: 16,
      callId: 'call-1',
      toolName: 'read_file',
      toolStatus: 'success',
      responseId: 'chatcmpl-abc',
    });
  });

  // 【補足】計測フレームでないもの（普通のチャンク、使用量フレーム、不正な形、未知の kind、所要時間の欠落）からは何も取り出さない。
  it.each([
    ['a plain assistant chunk', { sessionUpdate: 'agent_message_chunk' }],
    ['a usage frame', { _meta: { usage: { inputTokens: 1 } } }],
    ['a non-object update', 'nope'],
    ['a non-object timing', { _meta: { timing: 'nope' } }],
    ['an unknown kind', { _meta: { timing: { kind: 'x', durationMs: 1 } } }],
    ['a missing duration', { _meta: { timing: { kind: 'tool' } } }],
    [
      'a non-numeric duration',
      { _meta: { timing: { kind: 'tool', durationMs: '16' } } },
    ],
  ])('returns nothing for %s', (_label, update) => {
    expect(extractTranscriptTiming(update)).toBeUndefined();
  });

  // 【補足】ツールフレームが持つ開始時刻を保持する。
  it('keeps the start time a tool frame carries', () => {
    // The producer only sends one the session recorded, never a derived one.
    // 生成側は、セッションが記録した開始時刻だけを送り、推定値は決して送らない。
    expect(
      extractTranscriptTiming({
        _meta: {
          timing: {
            kind: 'tool',
            durationMs: 16,
            callId: 'call-1',
            startedAt: 1_760_000_000_000,
          },
        },
      }),
    ).toEqual({
      kind: 'tool',
      durationMs: 16,
      callId: 'call-1',
      startedAt: 1_760_000_000_000,
    });
  });

  // 【補足】有限の数値でないツール開始時刻は捨てる。
  it('drops a tool start time that is not a finite number', () => {
    expect(
      extractTranscriptTiming({
        _meta: {
          timing: {
            kind: 'tool',
            durationMs: 16,
            callId: 'call-1',
            startedAt: '1760000000000',
          },
        },
      }),
    ).toEqual({ kind: 'tool', durationMs: 16, callId: 'call-1' });
  });

  // 【補足】不正なツール開始時刻は捨てるが、記録された所要時間は失わない。
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '1760000000000'])(
    'drops invalid tool start %s without losing recorded duration',
    (startedAt) => {
      expect(
        extractTranscriptTiming({
          _meta: { timing: { kind: 'tool', durationMs: 16, startedAt } },
        }),
      ).toEqual({ kind: 'tool', durationMs: 16 });
    },
  );

  // 【補足】負の所要時間を持つフレームは拒否する。
  it('rejects a negative duration', () => {
    expect(
      extractTranscriptTiming({
        _meta: { timing: { kind: 'request', durationMs: -1 } },
      }),
    ).toBeUndefined();
  });

  // 【補足】負の TTFT は捨てるが、フレーム自体は残す。
  it('drops a negative TTFT but keeps the frame', () => {
    const timing = extractTranscriptTiming({
      _meta: { timing: { kind: 'request', durationMs: 10, ttftMs: -5 } },
    });

    expect(timing).toEqual({ kind: 'request', durationMs: 10 });
  });

  // 【補足】フレームの種類に属さないフィールド（ツールフレームにある TTFT など）は捨てる。
  it('drops fields that do not belong to the frame kind', () => {
    expect(
      extractTranscriptTiming({
        _meta: {
          timing: {
            kind: 'tool',
            durationMs: 16,
            callId: 'call-1',
            // Request-only fields on a tool frame, and a bad tool status.
            // ツールフレームにあるリクエスト専用のフィールドと、不正なツールステータス。
            ttftMs: 100,
            status: 'ok',
            toolStatus: 'timed_out',
          },
        },
      }),
    ).toEqual({ kind: 'tool', durationMs: 16, callId: 'call-1' });
  });
});

// 【補足】daemonBlockToPlainText() がツールプレビュー内容の端末エスケープを除去することの検証。
// 平文はコピー＆ペーストで端末に貼られうるので、エスケープが残ると貼った先の端末を操作されかねない。
describe('daemonBlockToPlainText sanitizes tool preview content', () => {
  // 【補足】コマンドプレビューから端末エスケープと制御文字を除去する。
  it('strips terminal escapes and control chars from a command preview', async () => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'Bash: echo',
      status: 'in_progress',
      // Command text is model- and repository-controlled content; every other
      // render path strips terminal escapes, so the copy-paste path must too.
      // 日本語
      // コマンド文字列はモデルやリポジトリが制御する内容である。他の描画経路はすべて端末エスケープを除去しているので、コピー＆ペーストの経路も除去しなければならない。
      preview: createDaemonToolPreview(
        { command: 'echo hi\x1b[31mRED\x1b[0m\r\x1b[2J' },
        { toolName: 'Bash', toolKind: 'execute' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const plain = daemonBlockToPlainText(block);
    expect(plain).not.toContain('\x1b[');
    expect(plain).not.toContain('\r');
    expect(plain).toContain('echo hiRED');
  });

  // 【補足】web_fetch の method からも端末エスケープを除去する。
  it('strips terminal escapes from a web_fetch method', async () => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'WebFetch',
      status: 'completed',
      // detectWebFetch() copies `method` verbatim out of raw tool-call input
      // and the field is typed free-form, so it is exactly as model-controlled
      // as the command text above.
      // 日本語
      // detectWebFetch() は生のツール呼び出し入力から `method` をそのままコピーし、そのフィールドの型は自由形式なので、
      // 上のコマンド文字列と同じくらいモデルに制御されうる。
      preview: createDaemonToolPreview({
        url: 'https://api.example.com/data',
        method: 'POST\x1b[31mPWN\x1b[0m\r',
      }),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const plain = daemonBlockToPlainText(block);
    expect(plain).not.toContain('\x1b');
    expect(plain).not.toContain('\r');
    // Assert the visible method survives too: a "fix" that dropped the field
    // entirely would satisfy the two assertions above.
    // 日本語
    // 見える method も残っていることを確認する。フィールドを丸ごと落とす「修正」でも、上の 2 つの検証は通ってしまうため。
    expect(plain).toContain('POSTPWN https://api.example.com/data');
  });

  // 【補足】ツールのステータス行からも端末エスケープを除去する。
  it('strips terminal escapes from the tool status line', async () => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'Bash: echo',
      // `status` is an open string on the wire, so a non-conforming peer can
      // put escapes here too.
      // 日本語
      // `status` はワイヤ上では自由な文字列なので、仕様に従わない相手がここにエスケープを入れることもできる。
      status: 'completed\x1b]0;TITLE\x1b[31m\r',
      preview: createDaemonToolPreview({ command: 'echo hi' }),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const plain = daemonBlockToPlainText(block);
    expect(plain).not.toContain('\x1b');
    expect(plain).not.toContain('\r');
    expect(plain).toContain('status: completed');
  });

  const plainForThumbnail = async (thumbnailUrl: string) => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    return daemonBlockToPlainText({
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'gen',
      status: 'completed',
      preview: createDaemonToolPreview(
        { prompt: 'p', thumbnailUrl },
        { toolName: 'image_generator', toolKind: 'tool' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
  };

  // 【補足】image_generation のサムネイル URL からも端末エスケープを除去する。
  it('strips terminal escapes from an image_generation thumbnail URL', async () => {
    const plain = await plainForThumbnail(
      'https://cdn.example.com/a.png\r\x1b[31mFAKE',
    );
    expect(plain).not.toContain('\x1b');
    expect(plain).not.toContain('\r');
    expect(plain).toContain('https://cdn.example.com/a.png');
  });

  // 【補足】長い data:image のサムネイル URL は、浄化しつつも途中で切らずにそのまま保つ。
  it('keeps a long data:image thumbnail URL intact while sanitizing it', async () => {
    const payload = 'A'.repeat(20_000);
    const plain = await plainForThumbnail(`data:image/png;base64,${payload}`);
    // The wrap must not be the length cap: ensureSafeImageUrl() deliberately
    // admits arbitrary-length data:image/* payloads, and capping one turns a
    // valid image into a broken URL.
    // 日本語
    // ここでの折り返し処理を長さ上限にしてはならない。ensureSafeImageUrl() は任意の長さの data:image/* ペイロードを意図的に許しており、
    // 切り詰めると正当な画像が壊れた URL になる。
    expect(plain).not.toContain('[truncated]');
    expect(plain).toContain(payload);
  });

  // 【補足】プレビューの長さ上限は、エスケープのバイト数ではなく、目に見える文字数で測ることを確認する。
  it('measures the preview cap against visible characters, not escape bytes', async () => {
    const { daemonBlockToPlainText, createDaemonToolPreview } = await import(
      '../../src/daemon/ui/index.js'
    );
    const block = {
      id: 'b',
      kind: 'tool' as const,
      toolCallId: 't',
      title: 'Bash: echo',
      status: 'completed',
      preview: createDaemonToolPreview(
        { command: `${'A'.repeat(40)}\x1b[31m${'B'.repeat(40)}` },
        { toolName: 'Bash', toolKind: 'execute' },
      ),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    // Sanitising before capping is the tradeoff the description names; if the
    // two calls are swapped the escapes spend the budget and plaintext starts
    // cutting visible text that markdown still renders.
    // 日本語
    // 上限をかける前に浄化するのが、説明に書かれたトレードオフである。2 つの呼び出しを入れ替えると、エスケープが上限の枠を使い切り、
    // 平文では Markdown なら表示されるはずの見える文字が切られてしまう。
    const plain = daemonBlockToPlainText(block, { maxFieldLength: 80 });
    expect(plain).not.toContain('[truncated]');
    expect(plain).toContain('B'.repeat(40));
  });
});

// 【補足】parseQwenAgentMessageMeta()（session-agents.ts）の検証。
describe('parseQwenAgentMessageMeta', () => {
  // 【補足】/send で送ったメッセージの宛先情報を保持し、不正な宛先は捨てることを確認する。
  it('keeps where a /send message went and drops a malformed target', () => {
    expect(
      parseQwenAgentMessageMeta({
        kind: 'agent_mention',
        sentTo: {
          sessionId: 'kid',
          workspaceCwd: '/work/b',
          title: 'Kid',
          extra: 1,
        },
      }),
    ).toEqual({
      kind: 'agent_mention',
      sentTo: { sessionId: 'kid', workspaceCwd: '/work/b', title: 'Kid' },
    });
    expect(
      parseQwenAgentMessageMeta({
        kind: 'agent_mention',
        sentTo: { sessionId: 'kid' },
      }),
    ).toEqual({ kind: 'agent_mention' });
  });
});
