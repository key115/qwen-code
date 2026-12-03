import { describe, expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  type DaemonUiEvent,
} from '@qwen-code/sdk/daemon';
import { projectMainTranscriptEventsForTesting } from './DaemonSessionProvider.js';

// 【補足】このファイルの役割: Web Shell の DaemonSessionProvider.tsx にある
// projectMainTranscriptEvents()（テスト用に projectMainTranscriptEventsForTesting として export）
// の単体テスト。
// サブエージェント表示が「summary（要約）」モードのとき、Provider はデーモンから届いた
// イベントをこの関数でメイン transcript（会話ログ）向けに「射影（projection）」してから保持する。
// 射影の内容は次の 2 つ:
//   1. parentToolCallId を持つイベント（＝サブエージェント内部で発生したテキスト・ツール呼び出し・
//      トークン使用量）を捨てる。サブエージェントの詳細は必要になった時だけ別途取得する（on-demand）。
//   2. サブエージェント起動ツール（agent/task）の tool.update から、UI 表示に必要なフィールドだけを
//      残し、長い文字列は切り詰める。巨大な result や toolCalls をメモリに抱え込まないため。
// ここで残すべきフィールドを落とすと、UI がバッジ表示・前景/背景（foreground/background）判定・
// トークン集計を誤るので、「何を残し何を捨てるか」をテストで固定している。
// モックは使わず、SDK（@qwen-code/sdk/daemon）の実物の reducer / normalizer と組み合わせて検証する。

describe('on-demand subagent transcript projection', () => {
  // 【補足】射影の基本動作をまとめて確認する:
  //   - 子イベント（parentToolCallId: 'agent-1' の 3 件）は捨てられ、ルートの tool.update と
  //     メインの assistant.usage の 2 件だけが残る。
  //   - rawOutput の result（大きな結果本文）と toolCalls は捨てられ、表示用の項目は残る。
  //   - 完了済み（completed）なので tokenCount とトークン内訳（executionSummary）は残る。
  //   - prompt は 240 文字で切り詰められ、末尾に「…」が付く。todo_id は長くても切り詰めない。
  it('drops child events and bounds the root agent payload', () => {
    const todoId = `todo-${'x'.repeat(160)}`;
    const events: DaemonUiEvent[] = [
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        status: 'completed',
        rawInput: {
          subagent_type: 'explore',
          prompt: 'p'.repeat(400),
          todo_id: todoId,
        },
        rawOutput: {
          type: 'task_execution',
          subagentColor: 'red',
          status: 'completed',
          terminateReason: 'max_turns',
          skills: ['repo-ops'],
          result: 'large result',
          tokenCount: 120,
          toolCalls: [{ callId: 'read-1' }],
          executionSummary: {
            totalToolCalls: 1,
            inputTokens: 100,
            outputTokens: 20,
            cachedTokens: 40,
            totalTokens: 120,
          },
        },
      },
      {
        type: 'assistant.text.delta',
        text: 'child output',
        parentToolCallId: 'agent-1',
      },
      {
        type: 'tool.update',
        toolCallId: 'read-1',
        toolName: 'read_file',
        parentToolCallId: 'agent-1',
        rawOutput: 'file contents',
      },
      {
        type: 'assistant.usage',
        usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 8 },
        parentToolCallId: 'agent-1',
      },
      {
        type: 'assistant.usage',
        usage: { inputTokens: 200, outputTokens: 30 },
      },
    ];

    const result = projectMainTranscriptEventsForTesting(events);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      type: 'tool.update',
      toolCallId: 'agent-1',
      rawInput: { subagent_type: 'explore', todo_id: todoId },
      rawOutput: {
        type: 'task_execution',
        subagentColor: 'red',
        status: 'completed',
        terminateReason: 'max_turns',
        skills: ['repo-ops'],
        executionSummary: {
          totalToolCalls: 1,
        },
      },
    });
    expect(result[1]).toMatchObject({
      type: 'assistant.usage',
      usage: { inputTokens: 200, outputTokens: 30 },
    });
    expect(result[0]).toHaveProperty('rawOutput.tokenCount', 120);
    expect(result[0]).toHaveProperty('rawOutput.executionSummary', {
      totalToolCalls: 1,
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 40,
      totalTokens: 120,
    });
    expect(result[0]).not.toHaveProperty('rawOutput.result');
    expect(result[0]).not.toHaveProperty('rawOutput.toolCalls');
    expect(
      (result[0] as Extract<DaemonUiEvent, { type: 'tool.update' }>).rawInput,
    ).toMatchObject({ prompt: `${'p'.repeat(240)}…` });
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。
  // `as const` で配列要素をリテラル型（'running' など）として扱わせている。
  // 検証内容:
  //   1. 射影後は子の assistant.usage が捨てられ 1 件になる。
  //   2. 同じイベント列を reducer に 2 回流しても（再接続時のリプレイを想定）ブロックは 1 つのまま。
  //   3. 終了済み（completed/failed/cancelled）ならトークン数が保持され、totalTokens は reducer が
  //      合計（100+20）を補う。実行中（running）は途中のトークン値を出さないため射影で除かれ、
  //      reducer 側で 0 埋めの executionSummary になる。
  // rawOutput.status が event.status（'completed'）より優先されて終了判定に使われる点も確認している。
  it.each(['running', 'completed', 'failed', 'cancelled'] as const)(
    'preserves settled usage through projection and repeated replay: %s',
    (status) => {
      const events = projectMainTranscriptEventsForTesting([
        {
          type: 'tool.update',
          toolCallId: 'agent-usage',
          toolName: 'agent',
          status: 'completed',
          rawOutput: {
            type: 'task_execution',
            status,
            tokenCount: 20,
            executionSummary: {
              inputTokens: 100,
              outputTokens: 20,
              cachedTokens: 40,
            },
          },
        },
        {
          type: 'assistant.usage',
          parentToolCallId: 'agent-usage',
          usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
        },
      ]);
      expect(events).toHaveLength(1);
      let state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState({ retainSubagentBlocks: false }),
        events,
      );
      state = reduceDaemonTranscriptEvents(state, events);
      expect(state.blocks).toHaveLength(1);
      if (status === 'running') {
        expect(state.blocks[0]).not.toHaveProperty('rawOutput.tokenCount');
        expect(state.blocks[0]).toHaveProperty('rawOutput.executionSummary', {
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
        });
      } else {
        expect(state.blocks[0]).toHaveProperty('rawOutput.tokenCount', 20);
        expect(state.blocks[0]).toHaveProperty('rawOutput.executionSummary', {
          inputTokens: 100,
          outputTokens: 20,
          cachedTokens: 40,
          totalTokens: 120,
        });
      }
    },
  );

  // 【補足】残すべきフィールドが 1 つも無い rawOutput は、空オブジェクトではなく undefined にする。
  // 空の {} を残すと、UI 側が「出力あり」と誤認する可能性があるため【推測】。
  it('omits root output when none of its fields are projected', () => {
    const [result] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        rawOutput: { result: 'unbounded result' },
      },
    ]);

    expect(result).toMatchObject({
      type: 'tool.update',
      toolCallId: 'agent-1',
      rawOutput: undefined,
    });
  });

  // 【補足】run_in_background / working_dir / name は、UI がそのエージェントを前景（foreground）
  // 実行として扱うか判定・表示するのに使う入力引数。射影で落とさないことを確認する。
  it('preserves fields used to classify foreground agents', () => {
    const [result] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        status: 'in_progress',
        rawInput: {
          description: 'Review the change',
          prompt: 'Review the change.',
          subagent_type: 'general-purpose',
          run_in_background: false,
          working_dir: '.qwen/tmp/review-pr-1',
          name: 'reviewer',
        },
      },
    ]);

    expect(result).toMatchObject({
      rawInput: {
        run_in_background: false,
        working_dir: '.qwen/tmp/review-pr-1',
        name: 'reviewer',
      },
    });
  });

  // 【補足】rawOutput.executionMode（'background'）が射影後も残ることを確認する。
  it('retains executionMode in the projected task_execution output', () => {
    const [result] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        status: 'running',
        rawOutput: {
          type: 'task_execution',
          status: 'running',
          executionMode: 'background',
          subagentName: 'probe',
        },
      },
    ]);

    // Summary-mode clients classify from executionMode starting with the
    // first running update; the projection must not strip the field.
    // summary モードのクライアントは、最初の running 更新の時点から executionMode を見て
    // 前景/背景を分類する。そのため射影でこのフィールドを除いてはいけない。
    expect(result).toMatchObject({
      type: 'tool.update',
      toolCallId: 'agent-1',
      rawOutput: {
        type: 'task_execution',
        status: 'running',
        executionMode: 'background',
      },
    });
  });

  // 【補足】もう一方の既知の値 'foreground' も残ることを確認する（既知の値は 2 つだけ）。
  it('retains the foreground executionMode literal in the projected output', () => {
    const [result] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        status: 'running',
        rawOutput: {
          type: 'task_execution',
          status: 'running',
          executionMode: 'foreground',
        },
      },
    ]);

    expect(result).toMatchObject({
      type: 'tool.update',
      toolCallId: 'agent-1',
      rawOutput: {
        type: 'task_execution',
        status: 'running',
        executionMode: 'foreground',
      },
    });
  });

  it('drops an unknown executionMode literal from the projected output', () => {
    // The whitelist fails closed: only the two known literals may reach
    // summary-mode clients; anything else falls back to the legacy
    // argument/status heuristic downstream instead of forcing a mode.
    // 許可リスト（whitelist）は安全側に倒す（fail closed）。既知の 2 つの値だけを summary モードの
    // クライアントへ渡し、それ以外（ここでは 'detached'）は捨てる。捨てた場合、後段は
    // 従来の「引数やステータスから推定する」ヒューリスティックに戻るので、誤ったモードを強制しない。
    const [result] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        status: 'running',
        rawOutput: {
          type: 'task_execution',
          status: 'running',
          executionMode: 'detached',
        },
      },
    ]);

    expect(result).toMatchObject({
      type: 'tool.update',
      toolCallId: 'agent-1',
      rawOutput: {
        type: 'task_execution',
        status: 'running',
      },
    });
    expect(result).not.toHaveProperty('rawOutput.executionMode');
  });
});

// 【補足】subagentSessionReady は「サブエージェントのセッション詳細を開ける準備ができたか」を表すフラグ
// 【推測】。UI は true になったら詳細表示（on-demand 取得）を有効にする。
// 値が false でも true でも、イベント直下と rawOutput の両方で射影後に残ることを確認する
// （false を「未設定」と同じに扱って落とすと、準備未完了を表現できなくなる）。
it.each([false, true])(
  'retains subagent readiness=%s in compact live updates',
  (subagentSessionReady) => {
    const [event] = projectMainTranscriptEventsForTesting([
      {
        type: 'tool.update',
        toolCallId: 'agent-1',
        toolName: 'agent',
        subagentSessionReady,
        rawOutput: { type: 'task_execution', subagentSessionReady },
      },
    ]);
    expect(event).toMatchObject({
      subagentSessionReady,
      rawOutput: { subagentSessionReady },
    });
  },
);

// 【補足】rawOutput を含まず _meta に readiness だけを載せた tool_call_update（ACP 形式の生イベント）が
// 来たときの動作を、normalizeDaemonEvent → 射影 → reducer の実際の流れで検証する。
//   1. 先に rawOutput（totalToolCalls: 2）付きの tool.update で初期状態のブロックを作る。
//   2. readiness だけの更新を正規化・射影すると、subagentSessionReady は残り、rawOutput は
//      値を持たない（undefined）。
//   3. reducer に適用しても新しいブロックは増えず（同じ id）、既存の status と rawOutput が
//      上書きで消えないまま readiness だけが反映される。
// rawOutput: undefined で既存出力が消えてしまう回帰を防ぐためのテスト。
it.each([false, true])(
  'preserves meta-only readiness=%s without replacing existing output',
  (subagentSessionReady) => {
    const rawOutput = {
      type: 'task_execution',
      executionSummary: { totalToolCalls: 2 },
    };
    const initial = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        {
          type: 'tool.update',
          toolCallId: 'agent-1',
          toolName: 'agent',
          status: 'in_progress',
          rawOutput,
        },
      ],
    );
    const events = projectMainTranscriptEventsForTesting(
      normalizeDaemonEvent({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'agent-1',
            _meta: { toolName: 'agent', subagentSessionReady },
          },
        },
      }),
    );
    expect(events).toMatchObject([{ subagentSessionReady }]);
    expect(events[0]).not.toHaveProperty('rawOutput', expect.anything());
    const state = reduceDaemonTranscriptEvents(initial, events);
    expect(state.blocks).toMatchObject([
      {
        id: initial.blocks[0].id,
        toolCallId: 'agent-1',
        status: 'in_progress',
        subagentSessionReady,
        rawOutput,
      },
    ]);
    expect(state.blocks).toHaveLength(1);
  },
);
