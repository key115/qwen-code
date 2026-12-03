// 【補足】このファイルの役割: ./transcriptToMessages.ts の transcriptBlocksToDaemonMessages() の単体テスト。
// daemon から届くトランスクリプトブロック（DaemonTranscriptBlock：会話履歴の生データ）が、
// Web Shell 画面に描画するメッセージ配列（DaemonMessage[]）へ正しく変換されるかを、膨大な具体例で固定している。
// 検証の主な観点:
//   1. ブロック種別（user / assistant / thought / tool / shell / status / debug / permission / error …）ごとの変換結果
//   2. ストリーミングで細切れに届く本文・思考・ツール呼び出しの結合（いつ結合し、いつ新しいメッセージを始めるか）
//   3. サブエージェント（Agent ツール）配下の出力の入れ子化と、並列/バックグラウンド実行時の振り分け
//   4. 開発者向けノイズ（未知イベントの JSON ダンプ等）の非表示と、本物の内容を誤って隠さないこと
//   5. コンテキスト圧縮・/insight・権限要求・バックグラウンド通知などの特殊な行の扱い
// 多くのテストは下の textBlock() / toolBlock() 等のヘルパーでブロックを直接組み立てる。一部は SDK の
// normalizeDaemonEvent()（生イベント→正規化）と reduceDaemonTranscriptEvents()（イベント列→ブロック列）を通し、
// 実際の daemon イベントから描画までの経路をまとめて検証する。
// 【補足】vitest の describe/it/expect は JUnit のテストクラス/@Test/assert に相当する。
// it.each([...]) は JUnit の @ParameterizedTest に相当し、配列の各要素で同じテストを繰り返す（%s に値が入る）。
import { describe, expect, it } from 'vitest';
import {
  createDaemonToolPreview,
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonShellTranscriptBlock,
  DaemonStatusTranscriptBlock,
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
  DaemonUserShellTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { extractTodosFromToolCall } from '../utils/todos.js';
import { groupParallelAgents } from './parallelAgentGrouping.js';
import {
  assistantBlockRendersAsSystemNotice,
  transcriptBlocksToDaemonMessages,
} from './transcriptToMessages.js';
import { getToolDescription } from '../components/messages/toolFormatting';
import { modReplyRows } from '../components/messages/mod-rows';

// 【補足】ターンエラー（turn_error）に付いたサブスクリプションのクォータ（利用枠）情報が、
// 変換後のシステムエラー行の data にそのまま残ることを確認する。UI はこの data を見て「枠を使い切った」等の
// 専用表示を出すため、変換で落ちると利用者に原因が伝わらない。
it('preserves marked quota data when projecting a terminal error', () => {
  const subscriptionQuota = { type: 'subscription_quota', memberType: 'pro' };
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState(),
    normalizeDaemonEvent({
      v: 1,
      type: 'turn_error',
      data: {
        sessionId: 'session',
        message: 'quota fallback',
        subscriptionQuota,
      },
    }),
  );
  expect(transcriptBlocksToDaemonMessages(state.blocks)).toContainEqual(
    expect.objectContaining({
      role: 'system',
      variant: 'error',
      data: { subscriptionQuota },
    }),
  );
});

// 【補足】テスト用ヘルパー: user / assistant / thought（思考）のテキストブロックを作る。
// createdAt を clientReceivedAt・updatedAt にも流用し、overrides（Partial<T>：全プロパティ省略可の型）で
// meta や branchRecordId など任意の項目を上書きできる。...overrides はスプレッド構文で、後ろに書いた値が優先される。
function textBlock(
  id: string,
  kind: 'user' | 'assistant' | 'thought',
  text: string,
  createdAt: number,
  streaming = false,
  overrides: Partial<DaemonTextTranscriptBlock> = {},
): DaemonTextTranscriptBlock {
  return {
    id,
    kind,
    text,
    streaming,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

// 【補足】キュー溢れ（queue full）でバックグラウンド通知が捨てられたときの要約文が、backgroundTurn
// （どのバックグラウンド実行由来か）の有無にかかわらずシステム行として残ることを確認する。
// 実際の daemon イベント（agent_message_chunk）から reducer を通して変換する経路で検証している。
it.each([true, false])(
  'retains queue overflow summaries with background provenance: %s',
  (withBackground) => {
    const text =
      'Dropped 1 background notification (queue full): 1 shell result (shell-0).';
    const backgroundTurn = {
      turnId: 'automatic-1',
      taskId: 'shell-1',
      kind: 'shell',
      startedAt: 100,
    };
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
            _meta: {
              source: 'background_notification',
              qwenDiscreteMessage: true,
              backgroundTask: { kind: 'queue', status: 'dropped' },
              ...(withBackground ? { backgroundTurn } : {}),
            },
          },
        },
      }),
    );
    expect(transcriptBlocksToDaemonMessages(state.blocks)).toContainEqual(
      expect.objectContaining({
        role: 'system',
        source: 'background_notification',
        content: text,
        data: { kind: 'queue', status: 'dropped' },
      }),
    );
  },
);

// 【補足】スラッシュコマンド（/export 等）の出力本文が、たまたま /insight の JSON に似た文字列
// （{"insight_ready":...}）を含むディレクトリ名でも insight カードに化けず、文字列のまま表示されることを確認する。
// あわせて sessionArtifacts（セッションが生成したファイルの記述子）が reportedArtifacts として残ること、
// 通常のモデル返信には source が付かないことも確かめている。
it('preserves literal slash-command output and artifact references when a directory resembles insight JSON', () => {
  const workspacePath = '{"insight_ready":{"path":"fixture"}}/export.md';
  const descriptor = {
    kind: 'file',
    storage: 'workspace',
    title: 'export.md',
    workspacePath,
  };
  const text = `Session exported to Markdown: ${workspacePath}`;
  const block = {
    ...textBlock('export-result', 'assistant', text, 1),
    meta: { source: 'slash_command', sessionArtifacts: [descriptor] },
  };
  const messages = transcriptBlocksToDaemonMessages([block]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    role: 'assistant',
    content: text,
    // Not the model's reply, so no Mod row.
    // モデルの返信ではないので Mod 行（Mod による返信行の書き換え対象）にはしない。
    source: 'slash_command',
    reportedArtifacts: [descriptor],
  });
  expect(
    transcriptBlocksToDaemonMessages([
      textBlock('answer', 'assistant', 'The answer', 1),
    ])[0],
  ).not.toHaveProperty('source');
});

// 【補足】エクスポート記述子が無いスラッシュコマンド出力が insight JSON そのものなら、
// 従来どおり insight_ready カード（レポート生成完了の行）として描画されることを確認する（上のテストの対になる正常系）。
it('retains slash-command insight cards when no export descriptor is reported', () => {
  const messages = transcriptBlocksToDaemonMessages([
    {
      ...textBlock(
        'insight-result',
        'assistant',
        '{"insight_ready":{"path":"/tmp/report.md"}}',
        1,
      ),
      meta: { source: 'slash_command' },
    },
  ]);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    role: 'insight_ready',
    path: '/tmp/report.md',
  });
});

// 【補足】branchRecordId（会話を分岐/巻き戻しするためのチェックポイント ID）が、
// 描画されるアシスタントメッセージの正しい位置に付くかを検証するグループ。
// 付く位置を間違えると、ユーザーが選んだ返信とは別の地点から分岐してしまう。
describe('Assistant branch anchors', () => {
  it('preserves the checkpoint on the rendered Assistant message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('assistant-1', 'assistant', 'answer', 1, false, {
        branchRecordId: 'checkpoint-1',
      }),
    ]);

    expect(messages[0]).toMatchObject({
      role: 'assistant',
      branchRecordId: 'checkpoint-1',
    });
  });

  // 【補足】insight JSON だけのブロックは前の返信へ結合されないため、そのチェックポイントを前の返信へ付けてはいけない。
  it('does not anchor an insight-only block onto the previous reply', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('assistant-1', 'assistant', 'first answer', 1),
      textBlock(
        'insight-1',
        'assistant',
        '{"insight_ready":{"path":"/tmp/report.md"}}',
        2,
        false,
        { branchRecordId: 'checkpoint-2' },
      ),
    ]);

    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'first answer',
    });
    expect(messages[0]).not.toHaveProperty('branchRecordId');
    expect(messages.some((message) => message.role === 'insight_ready')).toBe(
      true,
    );
    expect(messages.some((message) => 'branchRecordId' in message)).toBe(false);
  });

  // 【補足】insight と本文が混在するブロックは分割され、チェックポイントはそのブロック自身の本文部分（'done'）に付く。
  it("anchors a checkpoint onto the insight block's own text segment", () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('assistant-1', 'assistant', 'first answer', 1),
      textBlock(
        'insight-1',
        'assistant',
        '{"insight_ready":{"path":"/tmp/report.md"}} done',
        2,
        false,
        { branchRecordId: 'checkpoint-2' },
      ),
    ]);

    expect(messages[0]).not.toHaveProperty('branchRecordId');
    const anchored = messages.find(
      (message) => message.role === 'assistant' && message.content === 'done',
    );
    expect(anchored).toMatchObject({
      role: 'assistant',
      content: 'done',
      branchRecordId: 'checkpoint-2',
    });
  });
});

// 【補足】以下はテスト用ブロックを作るヘルパー群。statusBlock: ステータス行、promptCancelledBlock: プロンプト中断、
// shellBlock: ツール実行に伴うシェル出力、userShellBlock: ユーザーが直接実行したシェル（! コマンド）、
// toolBlock: ツール呼び出し。toolBlock は既定でツール名 'Read'・preview は generic とし、
// 必要な項目だけ overrides で指定する（未指定は undefined のまま渡り、変換側の欠損時の挙動も検証できる）。
function statusBlock(
  id: string,
  text: string,
  createdAt: number,
  overrides: Partial<DaemonStatusTranscriptBlock> = {},
): DaemonStatusTranscriptBlock {
  return {
    id,
    kind: 'status',
    text,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function promptCancelledBlock(
  id: string,
  createdAt: number,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'prompt_cancelled',
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
  };
}

function shellBlock(
  id: string,
  text: string,
  createdAt: number,
  overrides: Partial<DaemonShellTranscriptBlock> = {},
): DaemonShellTranscriptBlock {
  return {
    id,
    kind: 'shell',
    text,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function userShellBlock(
  id: string,
  text: string,
  command: string,
  createdAt: number,
  overrides: Partial<DaemonUserShellTranscriptBlock> = {},
): DaemonUserShellTranscriptBlock {
  return {
    id,
    kind: 'user_shell',
    text,
    command,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function toolBlock(
  id: string,
  toolCallId: string,
  status: string,
  createdAt: number,
  overrides: Partial<DaemonToolTranscriptBlock> = {},
): DaemonToolTranscriptBlock {
  return {
    id,
    kind: 'tool',
    toolCallId,
    title: overrides.title ?? 'Tool',
    status,
    toolName: overrides.toolName ?? 'Read',
    toolKind: overrides.toolKind,
    preview: overrides.preview ?? { kind: 'generic' },
    resultPreview: overrides.resultPreview,
    background: overrides.background,
    rawInput: overrides.rawInput,
    rawOutput: overrides.rawOutput,
    content: overrides.content,
    locations: overrides.locations,
    details: overrides.details,
    parentToolCallId: overrides.parentToolCallId,
    subagentType: overrides.subagentType,
    subagentSessionReady: overrides.subagentSessionReady,
    agent: overrides.agent,
    serverTimestamp: overrides.serverTimestamp,
    clientReceivedAt: createdAt,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
  };
}

// 【補足】メインのテスト群。transcriptBlocksToDaemonMessages() の入力ブロック列と出力メッセージ配列の対応を
// ケースごとに固定する。toEqual は完全一致、toMatchObject は指定したプロパティだけの部分一致（余分な項目は無視）。
describe('transcriptBlocksToDaemonMessages', () => {
  // 【補足】ライブ表示と履歴（history）表示のどちらでも、ツールの生成元 ID（generatedUiToolCallId）が
  // toolCallId から作られ、出力内容がまったく同じ 2 つのツール結果も別物として区別されることを確認する。
  it('keeps producer identity across live/history projections and separates identical tool results', () => {
    const output = {
      resultDisplay: { type: 'mcp_app', documentId: 'same-content' },
    };
    const live = transcriptBlocksToDaemonMessages([
      toolBlock('live-block', 'producer-a', 'completed', 1, {
        rawOutput: output,
      }),
    ]);
    const history = transcriptBlocksToDaemonMessages([
      toolBlock('history-block', 'producer-a', 'completed', 1, {
        rawOutput: output,
      }),
      toolBlock('history-block-2', 'producer-b', 'completed', 2, {
        rawOutput: output,
      }),
    ]);
    const ids = (
      messages: ReturnType<typeof transcriptBlocksToDaemonMessages>,
    ) =>
      messages.flatMap((message) =>
        message.role === 'tool_group'
          ? message.tools.map((tool) => tool.generatedUiToolCallId)
          : [],
      );
    expect(ids(live)).toEqual(['producer-a']);
    expect(ids(history)).toEqual(['producer-a', 'producer-b']);
  });

  // 【補足】シェルツールの details（入力の伏せ字ダンプ）を「出力」と誤認して表示しないことの検証。
  // 実際の出力（rawOutput）があればそれを出し、開始時刻は daemon の serverTimestamp を優先する。
  it('keeps shell input previews out of output while preserving actual content', () => {
    const block = toolBlock('shell-live', 'shell-1', 'in_progress', 1000, {
      toolName: 'run_shell_command',
      serverTimestamp: 500,
      rawInput: { command: 'sleep 10' },
      details: '{"command":"sleep 10"}',
    });
    const getTool = (value: typeof block) =>
      transcriptBlocksToDaemonMessages([value]).find(
        (m) => m.role === 'tool_group',
      )?.tools[0];
    expect(getTool(block)?.rawOutput).toBeUndefined();
    expect(getTool(block)?.startTime).toBe(500);
    expect(getTool({ ...block, rawOutput: 'actual output' })?.rawOutput).toBe(
      'actual output',
    );
    // `details` is a redacted dump of the input, so it must never surface as
    // the result of a completed or failed call either.
    // 日本語訳: `details` は入力を伏せ字（redact）にしたダンプなので、完了・失敗した呼び出しの結果としても
    // 決して表示してはならない。
    expect(getTool({ ...block, status: 'completed' })?.rawOutput).toBe(
      undefined,
    );
    expect(
      getTool({ ...block, status: 'failed', details: 'Timed out' })?.rawOutput,
    ).toBeUndefined();
  });

  // 【補足】履歴に残った「バックグラウンドで起動した」Agent ツールの completed は「起動処理の完了」であり
  // エージェント本体の完了ではない。完了扱いにせず pending（実行中）として表示し、終了時刻も付けないことを確認する。
  it('does not treat a historical background launch as agent completion', () => {
    const block = toolBlock('agent-history', 'agent-1', 'completed', 1000, {
      toolName: 'agent',
      rawInput: { prompt: 'inspect history' },
      rawOutput: {
        type: 'task_execution',
        status: 'background',
        result: 'kept detail',
      },
      updatedAt: 1005,
    });
    const messages = transcriptBlocksToDaemonMessages([block]);
    const tool = messages.find((message) => message.role === 'tool_group')
      ?.tools[0];

    expect(tool).toMatchObject({
      status: 'pending',
      startTime: 1000,
      endTime: undefined,
      args: { prompt: 'inspect history' },
      rawOutput: { result: 'kept detail' },
    });
    expect(tool?.endTime).toBeUndefined();
  });

  // 【補足】上の続き。起動後に届いたバックグラウンド完了通知（toolUseId が一致）があれば、
  // その通知の状態（completed/failed）と時刻をツールに反映する。
  it.each(['completed', 'failed'] as const)(
    'uses an in-range background notification for historical %s status',
    (status) => {
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('agent-history', 'agent-1', 'completed', 1000, {
          toolName: 'agent',
          rawInput: { prompt: 'inspect history' },
          rawOutput: {
            type: 'task_execution',
            status: 'background',
            result: 'kept detail',
          },
          updatedAt: 1005,
        }),
        textBlock(
          'agent-result',
          'assistant',
          `agent ${status}`,
          60000,
          false,
          {
            meta: {
              source: 'background_notification',
              qwenDiscreteMessage: true,
              backgroundTask: {
                kind: 'agent',
                taskId: 'task-1',
                toolUseId: 'agent-1',
                status,
              },
            },
          },
        ),
      ]);
      const tool = messages.find((message) => message.role === 'tool_group')
        ?.tools[0];

      expect(tool).toMatchObject({
        status,
        startTime: 1000,
        endTime: 60000,
        args: { prompt: 'inspect history' },
        rawOutput: { result: 'kept detail' },
      });
    },
  );

  // 【補足】cron（定期実行）などから送られたユーザー入力の発生元 source が保持されること。
  it('preserves user source metadata', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', 'scheduled prompt', 1, false, {
        meta: { source: 'cron' },
      }),
    ]);

    expect(messages[0]).toMatchObject({
      id: 'user-1',
      role: 'user',
      content: 'scheduled prompt',
      source: 'cron',
    });
  });

  // 【補足】ツール出力の正規化結果のキャッシュ（WeakMap）の検証。同じブロック参照なら同じ配列を返し、
  // しかも凍結（Object.isFrozen）されている。描画側の再シリアライズを避ける性能最適化を守るためのテスト。
  it('normalizes an unchanged tool block content to a stable reference', () => {
    const block = toolBlock('t1', 'call-1', 'running', 0, {
      content: [{ type: 'content', content: { type: 'text', text: 'body' } }],
    });
    const first = transcriptBlocksToDaemonMessages([block]);
    const second = transcriptBlocksToDaemonMessages([block]);

    const firstContent = (first[0] as { tools: { content: unknown }[] })
      .tools[0].content;
    const secondContent = (second[0] as { tools: { content: unknown }[] })
      .tools[0].content;
    // The normalizer caches by the original block reference, so a block that
    // did not change yields the same content array across frames,
    // allowing MessageItem's JSON cache to avoid re-serializing the output.
    // 日本語訳: 正規化処理は元のブロック参照をキーにキャッシュするので、変化していないブロックはフレームを
    // またいでも同じ content 配列を返す。これにより MessageItem の JSON キャッシュが出力を再シリアライズせずに済む。
    expect(secondContent).toBe(firstContent);
    expect(Object.isFrozen(firstContent)).toBe(true);
  });

  // 【補足】上の対。呼び出し側がブロックを別オブジェクトに差し替えたら（{ ...block }）キャッシュを使わず再正規化する。
  // 参照が同じまま中身だけ書き換えた場合は検出しない設計であることも、first が 'before' のままで分かる。
  it('renormalizes content when a caller replaces the tool block', () => {
    const block = toolBlock('t1', 'call-1', 'running', 0, {
      content: [{ type: 'content', content: { type: 'text', text: 'before' } }],
    });
    const first = transcriptBlocksToDaemonMessages([block]);
    const content = block.content as Array<{
      type: 'content';
      content: { type: 'text'; text: string };
    }>;
    content[0].content.text = 'after';
    const second = transcriptBlocksToDaemonMessages([{ ...block }]);

    expect(
      (first[0] as { tools: { content: unknown }[] }).tools[0].content,
    ).toMatchObject([{ content: { text: 'before' } }]);
    expect(
      (second[0] as { tools: { content: unknown }[] }).tools[0].content,
    ).toMatchObject([{ content: { text: 'after' } }]);
  });

  // 【補足】ユーザーが添付したファイル（Blob データや抽出テキスト）のメタデータが変換後も保持されること。
  it('preserves user file attachment metadata', () => {
    const data = new Blob(['line one']);
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', 'check this', 1, false, {
        files: [
          {
            name: 'app.log',
            mimeType: 'text/plain',
            data,
            text: 'line one',
            attachmentId: 'app.log',
          },
        ],
      }),
    ]);

    expect(messages[0]).toMatchObject({
      id: 'user-1',
      role: 'user',
      content: 'check this',
      files: [
        {
          name: 'app.log',
          mimeType: 'text/plain',
          data,
          text: 'line one',
          attachmentId: 'app.log',
        },
      ],
    });
  });

  // 【補足】本文中の '@attachment:///...' はユーザーが打った文字列にすぎず、添付ファイルとして解釈しないこと。
  it('preserves literal attachment-looking user text', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', 'check this\n\n@attachment:///data.json', 1),
    ]);

    expect(messages[0]).toMatchObject({
      id: 'user-1',
      role: 'user',
      content: 'check this\n\n@attachment:///data.json',
    });
    expect(messages[0]).not.toHaveProperty('files');
  });

  // 【補足】入力中の参照（@dataset:users などの注釈 inputAnnotations）がメッセージに引き継がれること。
  it('preserves user input annotations metadata', () => {
    const inputAnnotations = [
      {
        type: 'reference' as const,
        start: 0,
        end: 14,
        text: '@dataset:users',
        reference: {
          id: 'dataset:users',
          kind: 'dataset',
          label: 'Dataset',
          value: 'users',
          serialized: '@dataset:users',
        },
      },
    ];
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', '@dataset:users', 1, false, {
        meta: { inputAnnotations },
      }),
    ]);

    expect(messages[0]).toMatchObject({
      id: 'user-1',
      role: 'user',
      content: '@dataset:users',
      inputAnnotations,
    });
  });

  // 【補足】他セッションから送られたメッセージの送信元（sourceAnnotation）が sentFrom として表示用に付くこと。
  // 参照注釈が無いメッセージに inputAnnotations が勝手に付かないことも確認している。
  it('shows the normalized sending session beside reference annotations', () => {
    const reference = {
      type: 'reference' as const,
      start: 0,
      end: 5,
      text: '@file',
      reference: { id: 'file', serialized: '@file' },
    };
    const source = {
      type: 'source' as const,
      sessionId: 'caller',
      workspaceCwd: '/work/a',
      title: 'Caller',
    };
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', '@file look', 1, false, {
        meta: { sourceAnnotation: source, inputAnnotations: [reference] },
      }),
      textBlock('user-2', 'user', 'plain', 2, false, {
        meta: { sourceAnnotation: source },
      }),
    ]);

    expect(messages[0]).toMatchObject({
      sentFrom: source,
      inputAnnotations: [reference],
    });
    expect(messages[1]).toMatchObject({ sentFrom: source });
    expect(messages[1]).not.toHaveProperty('inputAnnotations');
  });

  // 【補足】ライブで届いたバックグラウンドタスクの完了通知（source: background_notification）は、
  // アシスタント返信ではなく info のシステム行として描画し、直後の通常返信とは別メッセージにする。
  it('renders live background task notifications as system messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'bg-1',
        'assistant',
        'Background agent "general-purpose: 查询百度云活动信息" completed.',
        1,
        false,
        {
          meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: { taskId: 'task-1', status: 'completed' },
          },
        },
      ),
      textBlock('assistant-1', 'assistant', '正常回复', 2),
    ]);

    expect(messages).toEqual([
      {
        id: 'bg-1',
        role: 'system',
        content:
          'Background agent "general-purpose: 查询百度云活动信息" completed.',
        variant: 'info',
        source: 'background_notification',
        data: { taskId: 'task-1', status: 'completed' },
        timestamp: 1,
      },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '正常回复',
        isStreaming: false,
        timestamp: 2,
      },
    ]);
  });

  // 【補足】画像を別モデルへ渡す vision bridge の通知はシステム行として分離し、前後のアシスタント返信と結合しない。
  it('keeps vision bridge notices separate from assistant output', () => {
    const notice = {
      status: 'skipped',
      convertedCount: 0,
      omittedCount: 0,
      modelName: 'qwen3.6-plus',
      modelEndpoint: 'idealab.alibaba-inc.com',
      egressOccurred: true,
    };
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('assistant-0', 'assistant', 'Earlier reply', 0),
      textBlock(
        'vision-notice',
        'assistant',
        'Vision bridge cancelled.',
        1,
        false,
        {
          meta: {
            source: 'vision_bridge_notice',
            qwenDiscreteMessage: true,
            visionBridgeNotice: notice,
          },
        },
      ),
      textBlock('assistant-1', 'assistant', 'Normal reply', 2),
    ]);

    expect(messages).toEqual([
      {
        id: 'assistant-0',
        role: 'assistant',
        content: 'Earlier reply',
        isStreaming: false,
        timestamp: 0,
      },
      {
        id: 'vision-notice',
        role: 'system',
        content: 'Vision bridge cancelled.',
        variant: 'info',
        source: 'vision_bridge_notice',
        data: notice,
        timestamp: 1,
      },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: 'Normal reply',
        isStreaming: false,
        timestamp: 2,
      },
    ]);
  });

  // 【補足】Stop フック（ターン終了時に走るフック）の通知ステータスはシステム行として返信と分ける。
  it('keeps Stop hook notices separate from assistant output', () => {
    const answer = '{"ok":true}';
    const stopReason = 'Model switched: verification still required';
    expect(
      transcriptBlocksToDaemonMessages([
        textBlock('reply', 'assistant', answer, 1),
        statusBlock('stop-notice', stopReason, 2, {
          source: 'stop_hook_notice',
        }),
      ]),
    ).toEqual([
      {
        id: 'reply',
        role: 'assistant',
        content: answer,
        isStreaming: false,
        timestamp: 1,
      },
      {
        id: 'stop-notice',
        role: 'system',
        content: stopReason,
        variant: 'info',
        source: 'stop_hook_notice',
        timestamp: 2,
      },
    ]);
  });

  // 【補足】ここから数件はコンテキスト圧縮（/compress。会話履歴を要約してトークン数を減らす機能）の行の検証。
  // 構造化ペイロード（meta.contextCompression）があれば専用のシステム行（source: context_compression）にする。
  it('projects a compression result as a structured system row', () => {
    const result = {
      originalTokenCount: 263195,
      newTokenCount: 99799,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
    };
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('compression', 'assistant', 'Context compressed.', 1, false, {
        meta: {
          source: 'slash_command',
          contextCompression: { phase: 'done', ...result },
        },
      }),
    ]);

    // The daemon's own English sentence is ignored in favour of the payload,
    // which SystemMessage renders in this UI's language.
    // 日本語訳: daemon が出した英語の文はペイロードを優先して無視される。SystemMessage がペイロードから
    // この UI の言語で文言を組み立てて描画するため。
    expect(messages).toEqual([
      {
        id: 'compression',
        role: 'system',
        content: 'Context compressed.',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'done', ...result },
        timestamp: 1,
      },
    ]);
  });

  // 【補足】圧縮の進行中（phase: progress、streaming 中）も行を表示し、その ID は完了時の結果が再利用する。
  it('shows the compression row while it streams, on the id the result reuses', () => {
    // The daemon streams one block: the progress frame creates it and the
    // result merges into the same id, so the row is replaced in place.
    // 日本語訳: daemon は 1 つのブロックをストリーミングする。進捗フレームがブロックを作り、結果が同じ ID に
    // マージされるので、行はその場で置き換わる（新しい行が増えるのではない）。
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('compression', 'assistant', 'Compressing context...', 1, true, {
        meta: {
          source: 'slash_command',
          contextCompression: { phase: 'progress' },
        },
      }),
    ]);

    expect(messages).toEqual([
      {
        id: 'compression',
        role: 'system',
        content: 'Compressing context...',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'progress' },
        timestamp: 1,
      },
    ]);
  });

  // 【補足】ターンが結果を返さないまま終わった（streaming=false なのに progress のまま）圧縮行は、
  // 「圧縮中…」が永遠に残らないよう非表示にする。
  it('hides a compression row whose turn ended without a result', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'compression',
        'assistant',
        'Compressing context...',
        1,
        false,
        {
          meta: {
            source: 'slash_command',
            contextCompression: { phase: 'progress' },
          },
        },
      ),
      textBlock('assistant-1', 'assistant', 'Normal reply', 2),
    ]);

    expect(messages).toEqual([
      {
        id: 'assistant-1',
        role: 'assistant',
        content: 'Normal reply',
        isStreaming: false,
        timestamp: 2,
      },
    ]);
  });

  it('keeps a terminal no-op row after the turn ends', () => {
    // /compress-fast with nothing to strip merges a terminal no-op payload into
    // the progress block. Unlike a stray progress row it must survive, or the
    // user never learns that nothing needed compressing.
    // 日本語訳: 削るものが無い /compress-fast は、終端の no-op（何もしなかった）ペイロードを進捗ブロックへ
    // マージする。取り残された進捗行とは違い、この行は残さねばならない。さもないと利用者は
    // 「圧縮が不要だった」ことを知る手段がない。
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'compression',
        'assistant',
        'Compressing context (fast)...No compression needed.',
        1,
        false,
        {
          meta: {
            source: 'slash_command',
            contextCompression: { phase: 'noop' },
          },
        },
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'compression',
        role: 'system',
        content: 'Compressing context (fast)...No compression needed.',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'noop' },
        timestamp: 1,
      },
    ]);
  });

  it('splits a folded compression block into a notice row and a result row', () => {
    // The reducer folds this turn's frames into one block and spreads `_meta`
    // key by key, so the notice keeps its own key while the result overwrites
    // the shared one. Both rows come out of that single block.
    // 日本語訳: reducer はこのターンのフレームを 1 ブロックに畳み込み、`_meta` をキー単位でスプレッド（上書きマージ）する。
    // そのため通知（notice）は自分専用のキーで残り、結果は共有キーを上書きする。1 つのブロックから 2 行が生まれる。
    // 【補足】通知行の ID は元 ID に '-notice' を付けたもの（'compression-notice'）になる。
    const result = {
      originalTokenCount: 263195,
      newTokenCount: 99799,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
    };
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'compression',
        'assistant',
        'Compression instructions were truncated to 2000 characters.\nCompressing context...\nContext compressed (263195 -> ~99799).',
        1,
        true,
        {
          meta: {
            source: 'slash_command',
            contextCompressionNotice: {
              phase: 'notice',
              instructionsLimit: 2000,
            },
            contextCompression: { phase: 'done', ...result },
          },
        },
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'compression-notice',
        role: 'system',
        content:
          'Compression instructions were truncated to 2000 characters.\nCompressing context...\nContext compressed (263195 -> ~99799).',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'notice', instructionsLimit: 2000 },
        timestamp: 1,
      },
      {
        id: 'compression',
        role: 'system',
        content:
          'Compression instructions were truncated to 2000 characters.\nCompressing context...\nContext compressed (263195 -> ~99799).',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'done', ...result },
        timestamp: 1,
      },
    ]);
  });

  // 【補足】圧縮の指示文が長すぎて切り詰められた通知だけがあり、結果が来なかった場合は通知行だけを出す。
  it('shows a notice-only block when the compression never reported', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'compression',
        'assistant',
        'Compression instructions were truncated to 2000 characters.\n',
        1,
        false,
        {
          meta: {
            source: 'slash_command',
            contextCompressionNotice: {
              phase: 'notice',
              instructionsLimit: 2000,
            },
          },
        },
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'compression-notice',
        role: 'system',
        content:
          'Compression instructions were truncated to 2000 characters.\n',
        variant: 'info',
        source: 'context_compression',
        data: { phase: 'notice', instructionsLimit: 2000 },
        timestamp: 1,
      },
    ]);
  });

  // 【補足】通知と結果のどちらか片方しか解析できない（型が不正・未知の phase）場合は、
  // 構造化表示を諦めてブロックの元テキストをそのままアシスタント行として表示する。
  it.each<[string, unknown, unknown]>([
    [
      'the notice parses and the result does not',
      { phase: 'notice', instructionsLimit: 2000 },
      { phase: 'done', originalTokenCount: 'many' },
    ],
    [
      'the notice does not parse and the result does',
      { phase: 'later' },
      { phase: 'done', originalTokenCount: 263195, newTokenCount: 99799 },
    ],
  ])(
    'falls back to the block text when %s',
    (_label, contextCompressionNotice, contextCompression) => {
      // Rendering only the half that parses would drop the other half's
      // sentence; the block's own text carries both.
      // 日本語訳: 解析できた半分だけを描画すると、もう半分の文が失われる。ブロック自身のテキストには両方が含まれている。
      const messages = transcriptBlocksToDaemonMessages([
        textBlock(
          'compression',
          'assistant',
          'Compression instructions were truncated to 2000 characters.\nContext compressed (263195 -> 99799).',
          1,
          false,
          {
            meta: {
              source: 'slash_command',
              contextCompressionNotice,
              contextCompression,
            },
          },
        ),
      ]);

      expect(messages).toEqual([
        {
          id: 'compression',
          role: 'assistant',
          content:
            'Compression instructions were truncated to 2000 characters.\nContext compressed (263195 -> 99799).',
          source: 'slash_command',
          isStreaming: false,
          timestamp: 1,
        },
      ]);
    },
  );

  // 【補足】ペイロードが壊れている/未知の phase の場合も、古い daemon（ペイロードを送らない）と同様に
  // スラッシュコマンドの素のテキストとして扱う（後方互換）。
  it.each([
    ['an unreadable count', { phase: 'done', originalTokenCount: 'many' }],
    ['an unknown phase', { phase: 'later' }],
  ])(
    'keeps %s as plain slash-command text (older daemons ship no payload)',
    (_label, contextCompression) => {
      const messages = transcriptBlocksToDaemonMessages([
        textBlock('compression', 'assistant', 'Context compressed.', 1, false, {
          meta: { source: 'slash_command', contextCompression },
        }),
      ]);

      expect(messages).toEqual([
        {
          id: 'compression',
          role: 'assistant',
          content: 'Context compressed.',
          source: 'slash_command',
          isStreaming: false,
          timestamp: 1,
        },
      ]);
    },
  );

  // 【補足】圧縮ペイロードを持たない普通のブロックは一切加工しない（圧縮処理の誤爆防止）。
  it('keeps a slash-command block without any compression payload untouched', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('command', 'assistant', 'Plain command output.', 1),
    ]);

    expect(messages).toEqual([
      {
        id: 'command',
        role: 'assistant',
        content: 'Plain command output.',
        isStreaming: false,
        timestamp: 1,
      },
    ]);
  });

  // 【補足】バックグラウンド起動した Agent ツールに対し、完了通知（completed/failed/cancelled）が届いたら
  // ツールカードの状態と終了時刻を更新し、通知自体もシステム行として残す。cancelled は表示上 completed にし、
  // rawOutput に status: 'cancelled' を入れて中断されたことを示す。
  it.each([
    ['completed', 'completed'],
    ['failed', 'failed'],
    ['cancelled', 'completed'],
  ] as const)(
    'projects a background agent %s notification onto its tool',
    (notificationStatus, expectedStatus) => {
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('agent-block', 'agent-call', 'completed', 1, {
          toolName: 'agent',
          rawInput: { run_in_background: true },
          rawOutput: { type: 'task_execution', status: 'background' },
        }),
        textBlock(
          'agent-terminal',
          'assistant',
          'background agent finished',
          2,
          false,
          {
            meta: {
              source: 'background_notification',
              qwenDiscreteMessage: true,
              backgroundTask: {
                kind: 'agent',
                status: notificationStatus,
                taskId: 'agent-task',
                toolUseId: 'agent-call',
              },
            },
          },
        ),
      ]);

      expect(messages).toHaveLength(2);
      expect(messages[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ callId: 'agent-call', status: expectedStatus, endTime: 2 }],
      });
      expect(messages[1]).toMatchObject({
        role: 'system',
        source: 'background_notification',
        data: {
          kind: 'agent',
          status: notificationStatus,
          taskId: 'agent-task',
          toolUseId: 'agent-call',
        },
      });
      if (notificationStatus === 'cancelled') {
        expect(
          messages[0]?.role === 'tool_group'
            ? messages[0].tools[0]?.rawOutput
            : undefined,
        ).toMatchObject({ status: 'cancelled' });
      }
    },
  );

  // 【補足】履歴のリプレイでは同じ通知が user ブロックとして記録されることがある。その場合もツールへ反映する。
  it('projects a replayed user background agent notification onto its tool', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-block', 'agent-call', 'completed', 1, {
        toolName: 'agent',
        rawInput: { run_in_background: true },
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
      textBlock(
        'agent-terminal',
        'user',
        'background agent finished',
        2,
        false,
        {
          meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: {
              kind: 'agent',
              status: 'completed',
              taskId: 'agent-task',
              toolUseId: 'agent-call',
            },
          },
        },
      ),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'agent-call', status: 'completed', endTime: 2 }],
    });
    expect(messages[1]).toMatchObject({
      role: 'system',
      source: 'background_notification',
      data: {
        kind: 'agent',
        status: 'completed',
        taskId: 'agent-task',
        toolUseId: 'agent-call',
      },
    });
  });

  // 【補足】kind が shell の通知は、toolUseId が一致しても Agent ツールには適用しない（種類違いの誤反映防止）。
  it('does not apply a non-agent background notification to an agent tool', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-block', 'agent-call', 'completed', 1, {
        toolName: 'agent',
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
      textBlock('shell-terminal', 'assistant', 'shell completed', 2, false, {
        meta: {
          source: 'background_notification',
          qwenDiscreteMessage: true,
          backgroundTask: {
            kind: 'shell',
            status: 'completed',
            toolUseId: 'agent-call',
          },
        },
      }),
    ]);

    expect(messages).toMatchObject([
      { role: 'tool_group', tools: [{ status: 'pending' }] },
      {
        role: 'system',
        source: 'background_notification',
        data: {
          kind: 'shell',
          status: 'completed',
          toolUseId: 'agent-call',
        },
      },
    ]);
  });

  // 【補足】タスク情報（backgroundTask）を持たない古い通知も、データ無しのシステム行として表示できること。
  it('renders replayed background notifications without task metadata', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('bg-replay', 'user', 'Monitor completed.', 1, false, {
        meta: {
          source: 'background_notification',
          qwenDiscreteMessage: true,
        },
      }),
    ]);

    expect(messages).toEqual([
      {
        id: 'bg-replay',
        role: 'system',
        content: 'Monitor completed.',
        variant: 'info',
        source: 'background_notification',
        timestamp: 1,
      },
    ]);
  });

  // 【補足】「plan: {JSON}」形式のステータスブロック（エージェントの作業計画）を plan メッセージ（TODO 一覧）に変換する。
  // _meta.qwenTodo の id や依存関係（blockedBy）も TODO 項目へ引き継ぐ。
  it('renders daemon plan status blocks as plan messages', () => {
    const plan = {
      sessionUpdate: 'plan',
      entries: [
        {
          content: '检查项目结构',
          priority: 'medium',
          status: 'pending',
          _meta: { qwenTodo: { id: 'inspect' } },
        },
        {
          content: '运行类型检查',
          priority: 'high',
          status: 'in_progress',
          _meta: {
            qwenTodo: { id: 'typecheck', blockedBy: ['inspect'] },
          },
        },
      ],
    };

    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('plan-1', `plan: ${JSON.stringify(plan)}`, 1),
    ]);

    expect(messages).toEqual([
      {
        id: 'plan-1',
        role: 'plan',
        timestamp: 1,
        todos: [
          {
            id: 'inspect',
            content: '检查项目结构',
            priority: 'medium',
            status: 'pending',
          },
          {
            id: 'typecheck',
            content: '运行类型检查',
            priority: 'high',
            status: 'in_progress',
            blockedBy: ['inspect'],
          },
        ],
      },
    ]);
  });

  // 【補足】セッション分岐（branch）完了のステータスは、渡された翻訳関数 labels.branchSuccess で利用者の言語に置き換える。
  it('localizes structured session branch status blocks', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        statusBlock('branch-1', 'Branched conversation "old"', 1, {
          source: 'session_branched',
          data: {
            sourceSessionId: 'source',
            newSessionId: 'new',
            displayName: 'support-branch-new3 (Branch 2)',
          },
        }),
      ],
      {
        labels: {
          branchSuccess: (name) =>
            `已复制会话，新会话名称为： "${name}"，当前已切换到新的会话。`,
        },
      },
    );

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content:
          '已复制会话，新会话名称为： "support-branch-new3 (Branch 2)"，当前已切换到新的会话。',
        source: 'session_branched',
        data: {
          sourceSessionId: 'source',
          newSessionId: 'new',
          displayName: 'support-branch-new3 (Branch 2)',
        },
      }),
    ]);
  });

  // 【補足】ここから数件は「ターンの途中で差し込まれたユーザー入力（mid-turn injected）」の表示の検証。
  // 実行中のエージェントへ追加の指示を送ると、daemon がそのエコーをステータスとして返す。接頭辞なしで本文を表示する。
  it('shows structured mid-turn inserted text without a status prefix', () => {
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', '你好', 1, {
        source: 'mid_turn_message_injected',
        data: { sessionId: 's1', messages: ['你好'] },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: '你好',
        source: 'mid_turn_message_injected',
        data: { sessionId: 's1', messages: ['你好'] },
      }),
    ]);
  });

  // 【補足】差し込み入力の items に含まれる画像を images として取り出す。
  it('extracts images from mid-turn injected message items', () => {
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', 'look at this', 1, {
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 's1',
          messages: ['look at this'],
          items: [
            {
              content: [
                { type: 'image', data: 'base64data', mimeType: 'image/png' },
              ],
            },
          ],
        },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: 'look at this',
        source: 'mid_turn_message_injected',
        images: [{ data: 'base64data', mimeType: 'image/png' }],
      }),
    ]);
  });

  // 【補足】差し込み入力の items に含まれるファイル添付（resource）を files として取り出す。
  it('extracts file attachments from mid-turn injected message items', () => {
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', 'explain this', 1, {
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 's1',
          messages: ['explain this'],
          items: [
            {
              content: [
                {
                  type: 'resource',
                  attachmentId: 'notes.txt',
                  mimeType: 'text/plain',
                  size: 5,
                },
              ],
            },
          ],
        },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: 'explain this',
        source: 'mid_turn_message_injected',
        files: [
          {
            name: 'notes.txt',
            attachmentId: 'notes.txt',
            mimeType: 'text/plain',
          },
        ],
      }),
    ]);
  });

  it('shows the degraded-media notice when the echo text is empty', () => {
    // When the stored media is gone at drain, the daemon echoes an empty
    // messages array whose items carry only the placeholder text block; the
    // notice must be surfaced instead of rendering an empty bubble.
    // 日本語訳: 取り出し（drain）時点で保存済みのメディアが消えていると、daemon は空の messages 配列をエコーし、
    // その items にはプレースホルダーのテキストブロックだけが入る。空の吹き出しを描画する代わりにその通知を表示すること。
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', '', 1, {
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 's1',
          messages: [''],
          messageIds: ['mid-gone'],
          items: [
            {
              content: [
                {
                  type: 'text',
                  text: '[Attachment is no longer available]',
                },
              ],
            },
          ],
        },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: '[Attachment is no longer available]',
        source: 'mid_turn_message_injected',
      }),
    ]);
  });

  it('keeps mid-turn injected echoes that look like status noise', () => {
    // User content that merely starts like a filtered status line must not be
    // dropped by the noise filter.
    // 日本語訳: フィルタ対象のステータス行と書き出しが似ているだけのユーザー入力を、ノイズフィルタで捨ててはならない。
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', 'Model switched: check this too', 1, {
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 's1',
          messages: ['Model switched: check this too'],
        },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: 'Model switched: check this too',
        source: 'mid_turn_message_injected',
      }),
    ]);
  });

  it('keeps mid-turn injected echoes that start like plan JSON', () => {
    // User content starting with the plan projection shape must not be
    // misrendered as a plan card (which also drops the attached images).
    // 日本語訳: plan 投影の形で始まるユーザー入力を plan カードとして誤描画してはならない（誤描画すると添付画像も失われる）。
    const planLikeText =
      'plan: {"sessionUpdate":"plan","entries":[{"content":"step"}]}';
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('mid-1', planLikeText, 1, {
        source: 'mid_turn_message_injected',
        data: {
          sessionId: 's1',
          messages: [planLikeText],
          items: [
            {
              content: [
                { type: 'image', data: 'base64data', mimeType: 'image/png' },
              ],
            },
          ],
        },
      }),
    ]);

    expect(messages).toEqual([
      expect.objectContaining({
        role: 'system',
        content: planLikeText,
        source: 'mid_turn_message_injected',
        images: [{ data: 'base64data', mimeType: 'image/png' }],
      }),
    ]);
  });

  // 【補足】履歴リプレイでは差し込み入力が user ブロック（qwenDiscreteMessage 付き）で届く。これも差し込み行として表示する。
  it('keeps replayed mid-turn user blocks as inserted messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('mid-1', 'user', 'with image', 1, false, {
        meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
        images: [{ data: 'AQID', mimeType: 'image/png' }],
      }),
      textBlock('mid-2', 'user', 'text only', 2, false, {
        meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'system',
        content: 'with image',
        source: 'mid_turn_message_injected',
        images: [{ data: 'AQID', mimeType: 'image/png' }],
      },
      {
        role: 'system',
        content: 'text only',
        source: 'mid_turn_message_injected',
      },
    ]);
  });

  // 【補足】本文が空の plan 項目は捨てる。id が無い項目はブロック ID（plan-1）が代わりに使われる。
  it('ignores daemon plan entries without content', () => {
    const plan = {
      sessionUpdate: 'plan',
      entries: [
        { content: '', priority: 'high', status: 'in_progress' },
        { content: '运行类型检查', priority: 'high', status: 'in_progress' },
      ],
    };

    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('plan-1', `plan: ${JSON.stringify(plan)}`, 1),
    ]);

    expect(messages).toEqual([
      {
        id: 'plan-1',
        role: 'plan',
        timestamp: 1,
        todos: [
          {
            id: 'plan-1',
            content: '运行类型检查',
            priority: 'high',
            status: 'in_progress',
          },
        ],
      },
    ]);
  });

  // 【補足】ここから「隣接するツール呼び出しを 1 つの tool_group（ツールのまとめ枠）に結合する」規則の検証。
  // tool_group の ID は先頭ブロックの ID に 'tg-' を付けたもの。
  it('merges adjacent TodoWrite calls into one tool group like any tool', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('todo-1', 'todo-call-1', 'completed', 1, {
        title: 'Update Todos',
        toolName: 'TodoWrite',
        rawInput: {
          todos: [
            {
              content: '检查项目结构',
              priority: 'medium',
              status: 'completed',
            },
          ],
        },
      }),
      toolBlock('todo-2', 'todo-call-2', 'completed', 2, {
        title: 'Update Todos',
        toolName: 'TodoWrite',
        rawInput: {
          todos: [
            {
              content: '运行类型检查',
              priority: 'high',
              status: 'in_progress',
            },
          ],
        },
      }),
    ]);

    // TodoWrite is an ordinary tool: adjacent calls share one group box.
    // 日本語訳: TodoWrite は普通のツールなので、隣接する呼び出しは 1 つのグループ枠を共有する。
    expect(messages).toEqual([
      {
        id: 'tg-todo-1',
        role: 'tool_group',
        timestamp: 1,
        tools: [
          expect.objectContaining({
            callId: 'todo-call-1',
            toolName: 'TodoWrite',
          }),
          expect.objectContaining({
            callId: 'todo-call-2',
            toolName: 'TodoWrite',
          }),
        ],
      },
    ]);
  });

  it('merges adjacent top-level tool blocks into one tool_group', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'Read' }),
      toolBlock('t2', 'tc2', 'completed', 2, { toolName: 'Grep' }),
    ]);

    expect(messages).toEqual([
      {
        id: 'tg-t1',
        role: 'tool_group',
        timestamp: 1,
        tools: [
          expect.objectContaining({ callId: 'tc1', toolName: 'Read' }),
          expect.objectContaining({ callId: 'tc2', toolName: 'Grep' }),
        ],
      },
    ]);
  });

  // 【補足】ツールの間にアシスタント本文が挟まったら、次のツールは新しい tool_group を始める（時系列順を保つ）。
  it('starts a new tool_group after intervening assistant text', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'Read' }),
      textBlock('a1', 'assistant', 'found it, editing now', 2),
      toolBlock('t2', 'tc2', 'completed', 3, { toolName: 'Edit' }),
    ]);

    expect(messages).toMatchObject([
      { role: 'tool_group', tools: [{ callId: 'tc1' }] },
      { role: 'assistant', content: 'found it, editing now' },
      { role: 'tool_group', tools: [{ callId: 'tc2' }] },
    ]);
  });

  // 【補足】ここから数件はトークン使用量（usage）の引き継ぎ。返信ごとの消費トークン表示に使われる。
  it('carries token usage from an assistant block onto the message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'final answer', 1, false, {
        usage: { inputTokens: 200, outputTokens: 80 },
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'final answer',
        usage: { inputTokens: 200, outputTokens: 80 },
      },
    ]);
  });

  // 【補足】ストリーミングで分割された連続アシスタントブロックは 1 メッセージに結合され、usage も合算される。
  it('sums usage when consecutive assistant blocks merge into one message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'hi ', 1, false, {
        usage: { inputTokens: 100, outputTokens: 40 },
      }),
      textBlock('a2', 'assistant', 'there', 2, false, {
        usage: { inputTokens: 20, outputTokens: 8 },
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'hi there',
        usage: { inputTokens: 120, outputTokens: 48 },
      },
    ]);
  });

  it('leaves usage undefined when no assistant block reports it', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'no usage here', 1),
    ]);

    expect((messages[0] as { usage?: unknown }).usage).toBeUndefined();
  });

  it('carries cached-read tokens through onto the message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'answer', 1, false, {
        usage: { inputTokens: 200, outputTokens: 80, cachedTokens: 150 },
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        usage: { inputTokens: 200, outputTokens: 80, cachedTokens: 150 },
      },
    ]);
  });

  // 【補足】ツールの間に思考（thought）ブロックが挟まった場合も、本文と同様に tool_group を分ける。
  it('starts a new tool_group after an intervening thought block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'Read' }),
      textBlock('th1', 'thought', 'next I should grep', 2),
      toolBlock('t2', 'tc2', 'completed', 3, { toolName: 'Grep' }),
    ]);

    expect(messages).toMatchObject([
      { role: 'tool_group', tools: [{ callId: 'tc1' }] },
      { role: 'thinking', content: 'next I should grep' },
      { role: 'tool_group', tools: [{ callId: 'tc2' }] },
    ]);
  });

  // 【補足】同じ toolCallId の更新ブロック（t1-done）が後から届いても、新しい行を作らず既存グループ内の該当ツールを更新する。
  it('keeps merged groups intact when a member tool completes later', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'in_progress', 1, { toolName: 'Read' }),
      toolBlock('t2', 'tc2', 'in_progress', 2, { toolName: 'Grep' }),
      toolBlock('t1-done', 'tc1', 'completed', 3, {
        toolName: 'Read',
        updatedAt: 4,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    expect(tools).toHaveLength(2);
    expect(tools?.[0]).toMatchObject({ callId: 'tc1', status: 'completed' });
    expect(tools?.[1]).toMatchObject({ callId: 'tc2', status: 'in_progress' });
  });

  // 【補足】サブエージェント（agent ツール）呼び出しは独立したカードとして描画するため、通常ツールのグループとは結合しない
  // （前後どちらとも結合せず、3 つの tool_group に分かれる）。
  it('never merges subagent calls into or after a regular tool_group', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'Read' }),
      toolBlock('agent-1', 'agent-call-1', 'in_progress', 2, {
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('t2', 'tc2', 'completed', 3, { toolName: 'Grep' }),
    ]);

    expect(messages).toMatchObject([
      { role: 'tool_group', tools: [{ callId: 'tc1' }] },
      { role: 'tool_group', tools: [{ callId: 'agent-call-1' }] },
      { role: 'tool_group', tools: [{ callId: 'tc2' }] },
    ]);
  });

  // 【補足】todo_write（toolKind: think）も特別扱いせず、前後の通常ツールと同じグループに入る。
  it('merges todo_write updates with adjacent tool calls like any tool', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'Read' }),
      toolBlock('todo-1', 'todo-call-1', 'completed', 2, {
        toolName: 'todo_write',
        toolKind: 'think',
        rawInput: { todos: [{ id: '1', content: 'A', status: 'in_progress' }] },
      }),
      toolBlock('t2', 'tc2', 'completed', 3, { toolName: 'Edit' }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        tools: [
          { callId: 'tc1' },
          { callId: 'todo-call-1' },
          { callId: 'tc2' },
        ],
      },
    ]);
  });

  // 【補足】ユーザー発言直後の素のシェル出力は合成の shell グループ（ID はブロック ID そのもの）になる。
  // 本物のツール呼び出しはそこへ混ぜず、別の tool_group（'tg-' 接頭辞）を作る。
  it('does not merge real tool calls into synthetic raw-shell groups', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('u1', 'user', 'run it', 1),
      shellBlock('sh1', 'raw shell output\n', 2),
      toolBlock('t1', 'tc1', 'completed', 3, { toolName: 'Read' }),
    ]);

    expect(messages).toMatchObject([
      { role: 'user', content: 'run it' },
      { id: 'sh1', role: 'tool_group', tools: [{ toolName: 'shell' }] },
      { id: 'tg-t1', role: 'tool_group', tools: [{ callId: 'tc1' }] },
    ]);
  });

  // 【補足】ツールブロックのタイトル（例: 'Ask user 2 questions'）が表示用ツール呼び出しに引き継がれる。
  it('preserves tool block titles on message tool calls', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('ask-1', 'ask-call-1', 'completed', 1, {
        toolName: 'AskUserQuestion',
        title: 'Ask user 2 questions',
        rawOutput:
          'User has provided the following answers:\n\n**班级**: 一班\n**学号**: 001',
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        tools: [
          {
            callId: 'ask-call-1',
            toolName: 'AskUserQuestion',
            title: 'Ask user 2 questions',
          },
        ],
      },
    ]);
  });

  // 【補足】ここから /insight（セッション分析レポート生成）の出力の検証。本文に埋め込まれた
  // {"insight_progress"|"insight_ready"|"insight_error": ...} の JSON を専用の行に切り出す。
  // 生成される ID の接尾辞: -ip（進捗）、-ir-N（完成）、-ie-N（エラー）、-t-N（前後の本文の N 番目のセグメント）。
  it('renders insight progress messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'insight-1',
        'assistant',
        '{"insight_progress":{"stage":"scan","progress":0.5,"detail":"reading"}}',
        1,
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'insight-1-ip',
        role: 'insight_progress',
        timestamp: 1,
        stage: 'scan',
        progress: 0.5,
        detail: 'reading',
      },
    ]);
  });

  // 【補足】分割後の本文部分にも元ブロックの source（slash_command）と streaming 状態が引き継がれる。
  it('preserves source and streaming when splitting /insight output', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'insight-1',
        'assistant',
        'Generating insights... {"insight_progress":{"stage":"scan","progress":0.5,"detail":"reading"}}',
        1,
        true,
        { meta: { source: 'slash_command' } },
      ),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'Generating insights...',
        source: 'slash_command',
        isStreaming: true,
      },
      { role: 'insight_progress', stage: 'scan' },
    ]);
  });

  // 【補足】本文と insight 行が交互に並ぶ場合、出現順どおりに本文/完成/本文/エラー/本文の 5 行へ分割される。
  it('renders terminal insight messages with surrounding text', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'insight-1',
        'assistant',
        'before {"insight_ready":{"path":"/tmp/report.md"}} middle {"insight_error":{"error":"boom"}} after',
        1,
      ),
    ]);

    expect(messages).toEqual([
      {
        id: 'insight-1-t-0',
        role: 'assistant',
        content: 'before',
        isStreaming: false,
        timestamp: 1,
      },
      {
        id: 'insight-1-ir-0',
        role: 'insight_ready',
        path: '/tmp/report.md',
        timestamp: 1,
      },
      {
        id: 'insight-1-t-2',
        role: 'assistant',
        content: 'middle',
        isStreaming: false,
        timestamp: 1,
      },
      {
        id: 'insight-1-ie-0',
        role: 'insight_error',
        error: 'boom',
        timestamp: 1,
      },
      {
        id: 'insight-1-t-4',
        role: 'assistant',
        content: 'after',
        isStreaming: false,
        timestamp: 1,
      },
    ]);
  });

  // 【補足】includeSourceIdentity: true のときは、本文セグメントの ID を「本文だけで数えた連番」（t-0, t-1, t-2）にする。
  // 上のテストの通常モードでは全セグメント通しの番号（t-0, t-2, t-4）。元ブロック内の位置を安定して指せるようにするため。
  it('uses source-local insight text IDs for identity probes', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        textBlock(
          'insight-1',
          'assistant',
          'before {"insight_ready":{"path":"/tmp/report.md"}} middle {"insight_error":{"error":"boom"}} after',
          1,
        ),
      ],
      { includeSourceIdentity: true },
    );

    expect(
      messages
        .filter((message) => message.role === 'assistant')
        .map((message) => message.id),
    ).toEqual(['insight-1-t-0', 'insight-1-t-1', 'insight-1-t-2']);
  });

  // 【補足】JSON として壊れている insight 断片は切り出さず、本文全体を普通のアシスタント本文として残す。
  it('keeps malformed insight JSON as assistant text', () => {
    const content = 'before {"insight_ready": bad} after';
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('insight-1', 'assistant', content, 1),
    ]);

    expect(messages).toMatchObject([
      { id: 'insight-1', role: 'assistant', content },
    ]);
  });

  // 【補足】ここから modReplyRows()（Mod による書き換え対象となる「モデル返信行」の列挙、mod-rows.ts）との整合の検証。
  // 履歴の欠落警告（source: history_gap）はアシスタント行として表示しても、モデル返信行には含めない。
  it('keeps an incomplete-history warning out of the model reply rows', () => {
    const warning = 'Some earlier messages are unavailable.';
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('gap', 'assistant', warning, 1, false, {
        segmentId: 'record:0',
        meta: { source: 'history_gap' },
      }),
      textBlock('answer', 'assistant', 'Model reply', 2, false, {
        segmentId: 'record:1',
      }),
    ]);

    expect(messages).toMatchObject([
      { id: 'gap', role: 'assistant', content: warning, source: 'history_gap' },
      { id: 'answer', role: 'assistant', content: 'Model reply' },
    ]);
    expect([...modReplyRows(messages)]).toEqual([['answer', true]]);
  });

  // 【補足】親ツール（parentToolCallId の指す呼び出し）が見つからないサブエージェント本文は、モデル自身の返信と結合しない。
  // 前後のモデル返信だけが Mod 対象行として列挙されることを確認する。
  it('keeps assistant text from a missing parent separate from the model reply', () => {
    const parentToolCallId = 'missing-call';
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('first', 'assistant', 'Model before', 1),
      textBlock('nested', 'assistant', 'Subagent', 2, false, {
        parentToolCallId,
      }),
      textBlock('nested-continuation', 'assistant', ' output', 3, false, {
        parentToolCallId,
      }),
      textBlock('answer', 'assistant', 'Model after', 4),
    ]);

    expect(messages).toMatchObject([
      { id: 'first', role: 'assistant', content: 'Model before' },
      {
        id: 'nested',
        role: 'assistant',
        content: 'Subagent output',
        parentToolCallId,
      },
      { id: 'answer', role: 'assistant', content: 'Model after' },
    ]);
    expect([...modReplyRows(messages)]).toEqual([
      ['first', true],
      ['answer', true],
    ]);
  });

  // 【補足】思考ブロックでも同様に、親不明のサブエージェント思考をモデル自身の思考と結合しない。
  it("keeps a thought from a missing parent apart from the model's thought", () => {
    const parentToolCallId = 'missing-call';
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('own', 'thought', 'Model thought', 1),
      textBlock('nested', 'thought', 'Subagent', 2, false, {
        parentToolCallId,
      }),
      textBlock('nested-continuation', 'thought', ' thought', 3, false, {
        parentToolCallId,
      }),
      textBlock('answer', 'assistant', 'Model reply', 4),
    ]);

    expect(messages).toMatchObject([
      { id: 'own', role: 'thinking', content: 'Model thought' },
      {
        id: 'nested',
        role: 'thinking',
        content: 'Subagent thought',
        parentToolCallId,
      },
      { id: 'answer', role: 'assistant', content: 'Model reply' },
    ]);
    expect(messages[0]).not.toHaveProperty('parentToolCallId');
  });

  // 【補足】親を持つ本文が insight で分割されても、分割後の各本文に parentToolCallId が残り、Mod 対象行に紛れ込まない。
  it('keeps the parent on assistant text split around an insight', () => {
    const parentToolCallId = 'missing-call';
    const messages = transcriptBlocksToDaemonMessages([
      textBlock(
        'nested',
        'assistant',
        'Before {"insight_ready":{"path":"/tmp/report.md"}} after',
        1,
        false,
        { parentToolCallId },
      ),
      textBlock('answer', 'assistant', 'Model reply', 2),
    ]);

    expect(messages).toMatchObject([
      { role: 'assistant', content: 'Before', parentToolCallId },
      { role: 'insight_ready', path: '/tmp/report.md' },
      { role: 'assistant', content: 'after', parentToolCallId },
      { id: 'answer', role: 'assistant', content: 'Model reply' },
    ]);
    expect([...modReplyRows(messages)]).toEqual([['answer', true]]);
  });

  // 【補足】ここからサブエージェントの入れ子表示の検証。parentToolCallId が Agent ツールの callId を指す本文・ツールは、
  // メイン会話ではなくその Agent カードの subContent（本文）/ subTools（子ツール）へ入る。
  // Agent 完了後の親なし本文はメイン会話に戻る（結果としてメッセージは 2 件）。
  it('keeps parented assistant chunks inside a subagent', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: 分析项目',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      textBlock('assistant-sub', 'assistant', 'subagent output', 20, true, {
        parentToolCallId: 'agent-1',
      }),
      toolBlock('read-sub', 'read-1', 'completed', 30, {
        title: 'Read file',
        toolName: 'Read',
        parentToolCallId: 'agent-1',
      }),
      toolBlock('agent-end', 'agent-1', 'completed', 40, {
        title: 'Agent: 分析项目',
        toolName: 'agent',
        rawOutput: { type: 'task_execution' },
      }),
      textBlock('assistant-main', 'assistant', 'main output', 50, false),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'completed',
          subContent: 'subagent output',
          subTools: [{ callId: 'read-1', status: 'completed' }],
        },
      ],
    });
    expect(messages[1]).toMatchObject({
      id: 'assistant-main',
      role: 'assistant',
      content: 'main output',
    });
  });

  // 【補足】圧縮後のリプレイでは Agent の完了ブロックが子ブロックより先に来ることがある。順序が逆でも、
  // 親付きの思考・本文・ツールは Agent カードの中に入り、メイン会話には出てこない。
  it('keeps parented compacted replay subagent content nested', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-completed', 'agent-1', 'completed', 10, {
        title: 'Agent: 查询官网活动',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          result: 'subagent final answer',
        },
        updatedAt: 100,
      }),
      textBlock('sub-thought', 'thought', 'subagent thinking', 20, false, {
        parentToolCallId: 'agent-1',
      }),
      textBlock('sub-assistant', 'assistant', 'subagent answer', 30, false, {
        parentToolCallId: 'agent-1',
      }),
      toolBlock('sub-fetch', 'fetch-1', 'completed', 40, {
        title: 'WebFetch',
        toolName: 'WebFetch',
        parentToolCallId: 'agent-1',
      }),
      textBlock('main-assistant', 'assistant', 'main answer', 110),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'completed',
          subContent: 'subagent thinkingsubagent answer',
          subTools: [{ callId: 'fetch-1', status: 'completed' }],
        },
      ],
    });
    expect(messages[1]).toMatchObject({
      id: 'main-assistant',
      role: 'assistant',
      content: 'main answer',
    });
    expect(
      messages.some(
        (message) =>
          message.role === 'assistant' &&
          message.content.includes('subagent answer'),
      ),
    ).toBe(false);
  });

  // 【補足】並列に起動されたトップレベルのサブエージェントは、それぞれ独立した tool_group（兄弟）になり、
  // 互いの subTools に入れ子にならない。
  it('keeps parallel top-level subagents as sibling tool messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1', 'agent-call-1', 'in_progress', 10, {
        title: 'Agent: Correctness review agent',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-2', 'agent-call-2', 'in_progress', 20, {
        title: 'Agent: Security review agent',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-3', 'agent-call-3', 'in_progress', 30, {
        title: 'Agent: Performance review agent',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        tools: [{ callId: 'agent-call-1' }],
      },
      {
        role: 'tool_group',
        tools: [{ callId: 'agent-call-2' }],
      },
      {
        role: 'tool_group',
        tools: [{ callId: 'agent-call-3' }],
      },
    ]);
    expect(
      messages[0]?.role === 'tool_group' && messages[0].tools[0],
    ).not.toHaveProperty('subTools');
    expect(
      messages[1]?.role === 'tool_group' && messages[1].tools[0],
    ).not.toHaveProperty('subTools');
    expect(
      messages[2]?.role === 'tool_group' && messages[2].tools[0],
    ).not.toHaveProperty('subTools');
  });

  // 【補足】並列サブエージェントの完了は「起動順のスタックの最後」ではなく callId で対応付ける。
  // 例: agent-1 → agent-2 の順に起動し、agent-1 が先に終わっても、agent-2 のカードを閉じてしまわない。
  // 完了ブロックのタイトル・rawOutput が該当カードに反映される。
  it('merges parallel subagent completion by callId instead of stack order', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: first',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-2-start', 'agent-2', 'in_progress', 20, {
        title: 'Agent: second',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-1-end', 'agent-1', 'completed', 30, {
        title: 'Agent: first done',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          result: 'first result',
        },
        updatedAt: 35,
      }),
      toolBlock('agent-2-end', 'agent-2', 'completed', 40, {
        title: 'Agent: second done',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          result: 'second result',
        },
        updatedAt: 45,
      }),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages).toMatchObject([
      {
        id: 'tg-agent-1-start',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-1',
            status: 'completed',
            title: 'Agent: first done',
            rawOutput: { result: 'first result' },
          },
        ],
      },
      {
        id: 'tg-agent-2-start',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-2',
            status: 'completed',
            title: 'Agent: second done',
            rawOutput: { result: 'second result' },
          },
        ],
      },
    ]);
  });

  // 【補足】キャンセルの場合も callId で対応付け、兄弟のカードは閉じない。キャンセルされたカードは
  // 表示上 completed とし、rawOutput に status: 'cancelled' と理由（details 由来）を入れる。
  it('merges cancelled parallel subagent by callId without closing sibling', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: first',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-2-start', 'agent-2', 'in_progress', 20, {
        title: 'Agent: second',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-1-cancel', 'agent-1', 'cancelled', 30, {
        title: 'Agent: first',
        toolName: 'agent',
        details: 'Agent was cancelled by user',
        updatedAt: 35,
      }),
      toolBlock('agent-2-end', 'agent-2', 'completed', 40, {
        title: 'Agent: second done',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          result: 'second result',
        },
        updatedAt: 45,
      }),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages).toMatchObject([
      {
        id: 'tg-agent-1-start',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-1',
            status: 'completed',
            endTime: 35,
            rawOutput: {
              status: 'cancelled',
              reason: 'Agent was cancelled by user',
              text: 'Agent was cancelled by user',
            },
          },
        ],
      },
      {
        id: 'tg-agent-2-start',
        role: 'tool_group',
        tools: [
          {
            callId: 'agent-2',
            status: 'completed',
            title: 'Agent: second done',
            endTime: 45,
            rawOutput: { result: 'second result' },
          },
        ],
      },
    ]);
  });

  // 【補足】バックグラウンドに回された（rawOutput.status: 'background'）サブエージェントは pending のまま終了時刻を付けず、
  // その後の思考・本文はカードに吸い込まれずメイン会話として表示される（メインエージェントは並行して続行するため）。
  it('keeps background subagent launches pending and resumes main thread', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: Correctness review',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-background', 'agent-1', 'completed', 20, {
        title: 'Agent: Correctness review',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          taskDescription: 'Agent 1: Correctness review',
          status: 'background',
        },
        updatedAt: 25,
      }),
      textBlock('thought-main', 'thought', 'wait for background agent', 30),
      textBlock('assistant-main', 'assistant', 'main continues', 40),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      id: 'tg-agent-start',
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'pending',
          rawOutput: {
            status: 'background',
            taskDescription: 'Agent 1: Correctness review',
          },
        },
      ],
    });
    expect(
      messages[0].role === 'tool_group'
        ? messages[0].tools[0].endTime
        : undefined,
    ).toBeUndefined();
    expect(messages[1]).toMatchObject({
      id: 'thought-main',
      role: 'thinking',
      content: 'wait for background agent',
    });
    expect(messages[2]).toMatchObject({
      id: 'assistant-main',
      role: 'assistant',
      content: 'main continues',
    });
  });

  // 【補足】safeToolProjection（生の rawInput/rawOutput を使わず、preview/resultPreview だけで描画する安全側の投影）でも、
  // background フラグ付きツールの状態と終了時刻が正しく出ることを確認する。
  it('preserves safe background identity without raw output', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('agent-background-safe', 'agent-safe', 'completed', 20, {
          toolName: 'agent',
          background: true,
          rawInput: undefined,
          rawOutput: undefined,
          preview: {
            kind: 'subagent_delegation',
            agentName: 'reviewer',
            task: 'Review safely',
          },
          resultPreview: {
            kind: 'text',
            text: 'Background agent started',
          },
        }),
      ],
      { safeToolProjection: true },
    );
    const tool = messages.find((message) => message.role === 'tool_group')
      ?.tools[0];

    expect(tool).toMatchObject({
      callId: 'agent-safe',
      status: 'completed',
    });
    expect(tool?.endTime).toBe(20);
  });

  // 【補足】安全投影では、バックグラウンド Agent の終端状態（failed/cancelled/canceled の綴り揺れ）をすべて failed として示す。
  it.each(['failed', 'cancelled', 'canceled'] as const)(
    'keeps terminal background agent status %s in safe projection',
    (status) => {
      const messages = transcriptBlocksToDaemonMessages(
        [
          toolBlock('agent-background-terminal', 'agent-terminal', status, 20, {
            toolName: 'agent',
            background: true,
            preview: {
              kind: 'subagent_delegation',
              agentName: 'reviewer',
              task: 'Review safely',
            },
            resultPreview: { kind: 'text', text: 'Terminal result' },
          }),
        ],
        { safeToolProjection: true },
      );
      const tool = messages.find((message) => message.role === 'tool_group')
        ?.tools[0];

      expect(tool).toMatchObject({ status: 'failed', endTime: 20 });
    },
  );

  // 【補足】安全投影でも、キャンセル通知が届いたら wasCancelled を立て、結果のプレビュー本文とキャンセル状態を rawOutput に残す。
  it('preserves a cancelled background agent result in safe projection', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('agent-background-result', 'agent-result', 'completed', 20, {
          toolName: 'agent',
          background: true,
          preview: {
            kind: 'subagent_delegation',
            agentName: 'reviewer',
            task: 'Review safely',
          },
          resultPreview: { kind: 'text', text: 'Terminal result' },
        }),
        textBlock(
          'agent-cancelled',
          'assistant',
          'background agent cancelled',
          21,
          false,
          {
            meta: {
              source: 'background_notification',
              qwenDiscreteMessage: true,
              backgroundTask: {
                kind: 'agent',
                status: 'cancelled',
                taskId: 'agent-task',
                toolUseId: 'agent-result',
              },
            },
          },
        ),
      ],
      { safeToolProjection: true },
    );
    const tool = messages.find((message) => message.role === 'tool_group')
      ?.tools[0];

    expect(tool).toMatchObject({
      status: 'failed',
      wasCancelled: true,
      rawOutput: { text: 'Terminal result', status: 'cancelled' },
    });
  });

  // 【補足】background フラグ付きでもシェルなど Agent 以外のツールはサブエージェント扱いしない（普通に completed で表示）。
  it('does not classify non-agent background tools as subagents', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('shell-background-safe', 'shell-safe', 'completed', 20, {
          toolName: 'shell',
          background: true,
          rawInput: undefined,
          rawOutput: undefined,
          preview: { kind: 'command', command: 'npm test &' },
          resultPreview: { kind: 'text', text: 'Started in background' },
        }),
      ],
      { safeToolProjection: true },
    );
    const tool = messages.find((message) => message.role === 'tool_group')
      ?.tools[0];

    expect(tool).toMatchObject({ callId: 'shell-safe', status: 'completed' });
    expect(tool?.endTime).toBe(20);
  });

  // 【補足】バックグラウンド起動が 1 ブロックに統合された（起動と background 状態が同じブロック）場合も、
  // 後続のメイン会話の思考・本文をそのカードに取り込まない。
  it('keeps merged background subagent blocks from capturing main-thread text', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-background', 'agent-1', 'completed', 20, {
        title: 'Agent: Correctness review',
        toolName: 'agent',
        rawInput: {
          description: 'Agent 1: Correctness review',
          subagent_type: 'general-purpose',
          run_in_background: true,
        },
        rawOutput: {
          type: 'task_execution',
          taskDescription: 'Agent 1: Correctness review',
          status: 'background',
        },
        updatedAt: 25,
      }),
      textBlock('thought-main', 'thought', 'server diff looks clean', 30),
      textBlock('assistant-main', 'assistant', 'waiting for agents', 40),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      id: 'tg-agent-background',
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'pending',
          rawOutput: {
            status: 'background',
            taskDescription: 'Agent 1: Correctness review',
          },
        },
      ],
    });
    expect(messages[1]).toMatchObject({
      id: 'thought-main',
      role: 'thinking',
      content: 'server diff looks clean',
    });
    expect(messages[2]).toMatchObject({
      id: 'assistant-main',
      role: 'assistant',
      content: 'waiting for agents',
    });
  });

  // 【補足】安全投影で前景（foreground）のサブエージェント 2 つの間に思考が挟まると、groupParallelAgents()
  // （parallelAgentGrouping.ts。連続するサブエージェントを「並列エージェント」枠にまとめる処理）が
  // 誤って 1 つの並列枠にまとめないことを確認する。間の思考が消えたり順序が崩れたりするのを防ぐ。
  it('keeps foreground subagent launches separate from intervening thinking in safe projection', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('agent-fg-1', 'agent-fg-call-1', 'completed', 1, {
          toolName: 'agent',
          rawInput: undefined,
          rawOutput: undefined,
          preview: {
            kind: 'subagent_delegation',
            agentName: 'reviewer',
            task: 'Review A',
          },
        }),
        textBlock('thought-between', 'thought', 'thinking between agents', 2),
        toolBlock('agent-fg-2', 'agent-fg-call-2', 'completed', 3, {
          toolName: 'agent',
          rawInput: undefined,
          rawOutput: undefined,
          preview: {
            kind: 'subagent_delegation',
            agentName: 'reviewer',
            task: 'Review B',
          },
        }),
      ],
      { safeToolProjection: true },
    );

    const items = groupParallelAgents(messages);

    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      type: 'message',
      message: { role: 'tool_group' },
    });
    expect(items[1]).toMatchObject({
      type: 'message',
      message: { role: 'thinking', content: 'thinking between agents' },
    });
    expect(items[2]).toMatchObject({
      type: 'message',
      message: { role: 'tool_group' },
    });
    expect(items.some((item) => item.type === 'parallel_agents')).toBe(false);
  });

  // 【補足】サブエージェント実行中でも、parentToolCallId を持たない本文はメイン会話に置き、カードの subContent に入れない。
  it('keeps unparented assistant text in the main transcript', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1', 'agent-call-1', 'in_progress', 10, {
        title: 'Agent: first',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-2', 'agent-call-2', 'in_progress', 20, {
        title: 'Agent: second',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      textBlock('a1', 'assistant', 'unparented stream', 30),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'agent-call-1' }],
    });
    expect(messages[1]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'agent-call-2' }],
    });
    const assistant = messages.find((message) => message.role === 'assistant');
    expect(assistant).toMatchObject({ content: 'unparented stream' });
    expect(
      messages[1]?.role === 'tool_group' && messages[1].tools[0],
    ).not.toHaveProperty('subContent');
  });

  // 【補足】ここから本文結合の基本規則。連続するアシスタントの断片（ストリーミングチャンク）は 1 メッセージにまとめる。
  it('merges streaming assistant chunks into one message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'hello ', 1, true),
      textBlock('a2', 'assistant', 'world', 2, false),
    ]);

    expect(messages).toEqual([
      {
        id: 'a1',
        role: 'assistant',
        content: 'hello world',
        isStreaming: false,
        timestamp: 1,
      },
    ]);
  });

  // 【補足】スラッシュコマンドの出力（source: slash_command）は前後のモデル返信と結合しない。
  // 結合すると、コマンドの通知文がモデルの返信の一部に見えてしまう。
  it('keeps adjacent slash-command output and model replies separate', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'Earlier model text.', 1),
      textBlock('command', 'assistant', 'Skill notice.', 2, false, {
        meta: { source: 'slash_command' },
      }),
      textBlock('a2', 'assistant', 'Model reply.', 3, true),
    ]);

    expect(messages).toMatchObject([
      { role: 'assistant', content: 'Earlier model text.' },
      { role: 'assistant', content: 'Skill notice.', source: 'slash_command' },
      { role: 'assistant', content: 'Model reply.', isStreaming: true },
    ]);
    expect(messages[0]).not.toHaveProperty('source');
    expect(messages[2]).not.toHaveProperty('source');
  });

  // 【補足】segmentId（履歴レコード上の位置を示す識別子）が異なる本文は、連続していても別メッセージとして残す。
  it('keeps identity-tagged assistant segments as separate messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'first', 1, false, {
        segmentId: 'record-1:0',
      }),
      textBlock('a2', 'assistant', 'second', 2, false, {
        segmentId: 'record-2:0',
      }),
    ]);

    expect(messages).toMatchObject([
      { id: 'a1', role: 'assistant', content: 'first' },
      { id: 'a2', role: 'assistant', content: 'second' },
    ]);
  });

  // 【補足】ユーザーが直接実行したシェル（! ls）の出力は user_shell メッセージ（コマンドと出力のペア）になる。
  it('creates standalone user_shell message for user shell output', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('u1', 'user', '! ls', 1),
      userShellBlock('sh1', 'file1.ts\nfile2.ts\n', 'ls', 2),
      statusBlock('st1', 'Shell command exited with code 0', 3),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ role: 'user', content: '! ls' });
    expect(messages[1]).toMatchObject({
      id: 'sh1',
      role: 'user_shell',
      command: 'ls',
      output: 'file1.ts\nfile2.ts\n',
    });
    expect(messages[2]).toMatchObject({
      role: 'system',
      content: 'Shell command exited with code 0',
    });
  });

  // 【補足】ここから開発者向けノイズの非表示（debug ブロックのフィルタ）の検証。
  // SDK の正規化処理は、知らないイベントを debugReason: 'unrecognized_*' 付きの debug ブロックにする。
  // それを画面に出すと JSON ダンプが会話に溢れるため隠す。一方、壊れた既知イベント（malformed_*）は不具合の兆候なので残す。
  it('filters language_changed daemon debug noise', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'debug-1',
        kind: 'debug',
        debugReason: 'unrecognized_event',
        text:
          'language_changed (unrecognized daemon event): ' +
          '{"sessionId":"dd699cc0-6ef7-4882-92d9-1076ac5b87e9",' +
          '"language":"en","outputLanguage":"English","refreshed":true}',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as DaemonTranscriptBlock,
    ]);

    expect(messages).toEqual([]);
  });

  it('filters legacy unrecognized-event blocks that carry no debugReason', () => {
    // `WebShellTranscript` takes already-projected blocks from its caller, so
    // blocks projected or persisted by an SDK older than `debugReason` still
    // arrive with no reason. They must keep being filtered — and not only the
    // two event types that used to be suppressed by name.
    // 日本語訳: `WebShellTranscript` は呼び出し元から投影済みのブロックを受け取るので、`debugReason` より古い SDK が
    // 投影/保存したブロックは理由なしのまま届く。それらも引き続きフィルタせねばならない。しかも、以前に名前で
    // 抑制していた 2 種類のイベントだけでなく、すべての未知イベントを対象にする。
    // 【補足】そのため debugReason が無いときは「<イベント名> (unrecognized daemon event): <payload>」という
    // 旧形式の文字列に一致するかで判定する（transcriptToMessages.ts の LEGACY_UNRECOGNIZED_EVENT_PATTERN）。
    const legacy = (id: string, text: string) =>
      ({
        id,
        kind: 'debug',
        text,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }) as DaemonTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([
      legacy(
        'legacy-1',
        'language_changed (unrecognized daemon event): {"language":"en"}',
      ),
      legacy(
        'legacy-2',
        'session_cwd_changed (unrecognized daemon event): {"cwd":"/work"}',
      ),
      legacy(
        'legacy-3',
        'some_future_event (unrecognized daemon event): {"a":1}',
      ),
    ]);

    expect(messages).toEqual([]);
  });

  it('filters unrecognized session_update kinds the daemon adds later', () => {
    // The event kind here is deliberately one no normalizer case handles: the
    // filter must key off `debugReason`, not a list of known-noisy prefixes.
    // 日本語訳: ここで使うイベント種別は、どの正規化ケースも扱わないものをわざと選んでいる。フィルタは
    // 「既知のうるさい接頭辞の一覧」ではなく `debugReason` を見て判断しなければならない。
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'debug-2',
        kind: 'debug',
        debugReason: 'unrecognized_session_update',
        text: 'some_future_kind: {"payload":{"nested":"json"}}',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as DaemonTranscriptBlock,
    ]);

    expect(messages).toEqual([]);
  });

  it('keys the filter off the unrecognized_ category prefix, not the enum', () => {
    // A newer SDK may stamp reasons this build's `DaemonUiDebugReason` does
    // not list; the category prefix is the contract. `unrecognized_*` noise
    // hides, `malformed_*` defect signals keep rendering.
    // 日本語訳: 新しい SDK は、このビルドの `DaemonUiDebugReason`（列挙型）に無い理由を付けてくるかもしれない。
    // 契約はカテゴリの接頭辞である。`unrecognized_*` のノイズは隠し、`malformed_*` の不具合シグナルは描画し続ける。
    const block = (id: string, debugReason: string, text: string) =>
      ({
        id,
        kind: 'debug',
        debugReason,
        text,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }) as DaemonTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([
      block(
        'future-unrecognized',
        'unrecognized_tool_frame',
        'tool_frame: {"frameId":"f1"}',
      ),
      block(
        'future-malformed',
        'malformed_tool_frame',
        'tool_frame: broken frame payload',
      ),
    ]);

    expect(messages.map((m) => m.id)).toEqual(['future-malformed']);
  });

  it('keeps malformed-payload debug blocks visible', () => {
    // A frame the client *does* know about arrived broken — that is a real
    // defect signal, not forward-compatibility noise.
    // 日本語訳: クライアントが *知っている* フレームが壊れて届いた。それは前方互換のノイズではなく、本物の不具合のシグナルである。
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'debug-3',
        kind: 'debug',
        debugReason: 'malformed_payload',
        text: 'memory_changed: malformed memory_changed payload',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as DaemonTranscriptBlock,
    ]);

    expect(messages).toEqual([
      {
        id: 'debug-3',
        role: 'system',
        content: 'memory_changed: malformed memory_changed payload',
        variant: 'info',
        timestamp: 1,
      },
    ]);
  });

  it('filters legacy usage_update and a2ui blocks that carry no debugReason', () => {
    // The original spam report. #8790 stopped the SDK inserting new
    // `usage_update` blocks, but a transcript persisted or projected before
    // that still holds them, and `WebShellTranscript` renders whatever its
    // caller passes — so without this the reported spam returns on upgrade.
    // 日本語訳: 元々のスパム報告がこれ。#8790 で SDK は新たな `usage_update` ブロックを挿入しなくなったが、
    // それ以前に保存/投影されたトランスクリプトにはまだ残っている。`WebShellTranscript` は呼び出し元が渡したものを
    // そのまま描画するので、この処理がないとアップグレード時に報告されたスパムが再発する。
    const legacy = (id: string, text: string) =>
      ({
        id,
        kind: 'debug',
        text,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }) as DaemonTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([
      legacy('legacy-usage', 'usage_update: {"used":46351,"size":1000000}'),
      legacy('legacy-a2ui', 'a2ui: {"surfaceId":"s1","commands":[]}'),
    ]);

    expect(messages).toEqual([]);
  });

  it('filters legacy projections whose payload is not an object', () => {
    // `DaemonEvent.data` is `unknown`, and `stringifyJson` returns strings
    // verbatim, primitives as `42` / `true` / `null`, and `''` for undefined.
    // Keying the match on a leading `{` let all of those through.
    // 日本語訳: `DaemonEvent.data` の型は `unknown` で、`stringifyJson` は文字列をそのまま返し、プリミティブは
    // `42` / `true` / `null` に、undefined は `''` にする。先頭の `{` で判定していた旧実装ではそれらがすべて素通りしていた。
    const legacy = (id: string, payload: string) =>
      ({
        id,
        kind: 'debug',
        text: `some_future_event (unrecognized daemon event): ${payload}`,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }) as DaemonTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([
      legacy('obj', '{"a":1}'),
      legacy('arr', '[1,2]'),
      legacy('str', 'plain text payload'),
      legacy('num', '42'),
      legacy('bool', 'true'),
      legacy('null', 'null'),
      legacy('empty', ''),
    ]);

    expect(messages).toEqual([]);
  });

  it('only matches the legacy shape, never a quoted marker or a status block', () => {
    // The text match is a compatibility shim, so it must be scoped to `debug`
    // blocks and anchored to the whole projection. Matching the marker as a
    // substring would hide any block that merely relays it.
    // 日本語訳: テキスト一致は互換性のための応急処置（shim）なので、`debug` ブロックに限定し、投影文字列全体に
    // アンカー（先頭から末尾まで一致）させねばならない。目印を部分文字列として照合すると、単にそれを中継しただけの
    // ブロックまで隠してしまう。
    const block = (
      id: string,
      kind: string,
      text: string,
      extra: Record<string, unknown> = {},
    ) =>
      ({
        id,
        kind,
        text,
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
        ...extra,
      }) as DaemonTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([
      // A status line is real content even when it quotes the marker.
      // 日本語訳: ステータス行は、目印を引用していても本物の内容である。
      block(
        'status-1',
        'status',
        'peer reported (unrecognized daemon event): malformed frame',
      ),
      // A legacy malformed payload relaying an upstream message.
      // 日本語訳: 上流のメッセージを中継している旧形式の malformed ペイロード。
      block(
        'legacy-malformed',
        'debug',
        'permission_request: {"message":"peer said (unrecognized daemon event): x"}',
      ),
      // A client-dispatched summary that happens to quote it.
      // 日本語訳: たまたま目印を引用している、クライアントが発行した要約。
      block(
        'client-1',
        'debug',
        'Model switch failed: upstream said (unrecognized daemon event): x',
        { source: 'model_switch_summary' },
      ),
      // A status block whose text starts with a suppressed session-update kind.
      // 日本語訳: 抑制対象の session-update 種別で始まる本文を持つステータスブロック（debug ではないので隠さない）。
      block('status-2', 'status', 'usage_update: {"used":1}'),
    ]);

    expect(messages.map((m) => m.id)).toEqual([
      'status-1',
      'legacy-malformed',
      'client-1',
      'status-2',
    ]);
  });

  it('does not let the legacy prefixes swallow prose or classified blocks', () => {
    // The prefix list is a compatibility shim for a specific projection
    // shape, not a content filter: it must not hide a block the normalizer
    // explicitly classified, nor text that merely starts with the word.
    // 日本語訳: 接頭辞リストは特定の投影形式のための互換 shim であり、内容フィルタではない。正規化処理が明示的に
    // 分類したブロックも、単にその単語で始まるだけの文章も隠してはならない。
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'malformed-1',
        kind: 'debug',
        debugReason: 'malformed_payload',
        text: 'usage_update: {"used":1}',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as DaemonTranscriptBlock,
      {
        id: 'prose-1',
        kind: 'debug',
        text: 'usage_update: rejected by the proxy',
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      } as DaemonTranscriptBlock,
    ]);

    expect(messages.map((m) => m.id)).toEqual(['malformed-1', 'prose-1']);
  });

  it('keeps client-dispatched debug blocks that carry no debugReason', () => {
    // Web Shell dispatches its own `debug` event for the model-switch summary.
    // Only the normalizer stamps `debugReason`, so client-side debug blocks
    // must not be swept up by the unrecognized-event filter.
    // 日本語訳: Web Shell はモデル切り替えの要約のために独自の `debug` イベントを発行する。`debugReason` を付けるのは
    // 正規化処理だけなので、クライアント側の debug ブロックが未知イベントのフィルタに巻き込まれてはならない。
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'debug-4',
        kind: 'debug',
        text: 'Model switched to qwen3-coder-plus',
        source: 'model_switch_summary',
        data: { modelId: 'qwen3-coder-plus' },
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as DaemonTranscriptBlock,
    ]);

    expect(messages).toEqual([
      {
        id: 'debug-4',
        role: 'system',
        content: 'Model switched to qwen3-coder-plus',
        variant: 'info',
        timestamp: 1,
        source: 'model_switch_summary',
        data: { modelId: 'qwen3-coder-plus' },
      },
    ]);
  });

  // 【補足】SDK が出す「Model switched: …」のステータスは、上のクライアント側要約と重複するので隠す。
  it('filters SDK model switch status noise', () => {
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('st1', 'Model switched: qwen3-coder-plus(openai)', 1),
    ]);

    expect(messages).toEqual([]);
  });

  // 【補足】本文が空でも source/data を持つ構造化ステータス（例: goal 設定）はそのまま残す。描画側が data から表示を組み立てる。
  it('preserves structured status source and data', () => {
    const data = {
      kind: 'set',
      condition: 'ship goal sync',
      setAt: 1234,
    };
    const messages = transcriptBlocksToDaemonMessages([
      statusBlock('goal-1', '', 1, {
        source: 'goal',
        data,
      }),
    ]);

    expect(messages).toEqual([
      {
        id: 'goal-1',
        role: 'system',
        content: '',
        variant: 'info',
        source: 'goal',
        data,
        timestamp: 1,
      },
    ]);
  });

  // 【補足】ここからツールに伴うシェル出力（shell ブロック）の付け先の検証。直前の tool_group 内のツールへ出力として付ける。
  it('appends shell output to preceding tool_group', () => {
    // 【補足】includeSourceIdentity: true なので、グループとツールの sourceBlockIds に元ブロック（t1 と sh1）が記録される。
    // この ID は、表示中の行がどの元ブロックから作られたかを辿る（削除や識別の）ために使われる。
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('t1', 'tc1', 'completed', 1, {
          toolName: 'bash',
          toolKind: 'execute',
        }),
        shellBlock('sh1', 'output text', 2),
      ],
      { includeSourceIdentity: true },
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      sourceBlockIds: ['t1', 'sh1'],
      tools: [
        {
          callId: 'tc1',
          rawOutput: 'output text',
          sourceBlockIds: ['t1', 'sh1'],
        },
      ],
    });
  });

  // 【補足】シェル出力の後に同じツールの完了ブロックが来ても、付けた出力は消えずに残り、タイトル・状態・終了時刻だけ更新される。
  it('keeps shell output attached when the tool later completes', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'in_progress', 1, {
        toolName: 'bash',
        toolKind: 'execute',
      }),
      shellBlock('sh1', 'output text', 2),
      toolBlock('t2', 'tc1', 'completed', 3, {
        toolName: 'bash',
        toolKind: 'execute',
        title: 'Shell complete',
        updatedAt: 4,
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toMatchObject({
      callId: 'tc1',
      title: 'Shell complete',
      status: 'completed',
      rawOutput: 'output text',
      endTime: 4,
    });
  });

  // 【補足】ツールの rawOutput がオブジェクト（構造化出力）のとき、それを文字列化してシェル出力の前に連結しない。シェル出力で置き換える。
  it('does not stringify structured raw output before shell text', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, {
        toolName: 'bash',
        toolKind: 'execute',
        rawOutput: { type: 'structured' },
      }),
      shellBlock('sh1', 'output text', 2),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.rawOutput).toBe('output text');
  });

  // 【補足】ユーザー発言の直後に続く複数のシェル出力は、1 つの合成シェルツールの出力として連結する。
  it('concatenates multiple shell blocks after user message', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('u1', 'user', '! find .', 1),
      shellBlock('sh1', 'chunk1\n', 2),
      shellBlock('sh2', 'chunk2\n', 3),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: 'tool_group',
      tools: [{ rawOutput: 'chunk1\nchunk2\n' }],
    });
  });

  // 【補足】グループ内に複数ツールがあるとき、シェル出力は「実行中（running）の execute 種別ツール」に付ける（Read には付けない）。
  it('attaches shell output to the running execute tool in a merged group', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc-bash', 'running', 1, {
        toolName: 'bash',
        toolKind: 'execute',
      }),
      toolBlock('t2', 'tc-read', 'completed', 2, { toolName: 'Read' }),
      shellBlock('sh1', 'bash output', 3),
    ]);

    expect(messages).toHaveLength(1);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    expect(tools?.[0]).toMatchObject({
      callId: 'tc-bash',
      rawOutput: 'bash output',
    });
    expect(tools?.[1]?.rawOutput).toBeUndefined();
  });

  // 【補足】execute ツールが複数あるときは、最も新しい実行中のものに付け、完了済みの出力は上書きしない。
  it('attaches shell output to the most recent running execute tool', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc-bash-1', 'completed', 1, {
        toolName: 'bash',
        toolKind: 'execute',
        rawOutput: 'first output',
      }),
      toolBlock('t2', 'tc-bash-2', 'running', 2, {
        toolName: 'bash',
        toolKind: 'execute',
      }),
      shellBlock('sh1', 'second output', 3),
    ]);

    expect(messages).toHaveLength(1);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    expect(tools?.[0]).toMatchObject({
      callId: 'tc-bash-1',
      rawOutput: 'first output',
    });
    expect(tools?.[1]).toMatchObject({
      callId: 'tc-bash-2',
      rawOutput: 'second output',
    });
  });

  // 【補足】すべて完了済み（履歴のリプレイ等）なら、最後の execute ツールへフォールバックして付ける。
  it('falls back to the last execute tool when every status is terminal', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc-bash', 'completed', 1, {
        toolName: 'bash',
        toolKind: 'execute',
      }),
      toolBlock('t2', 'tc-read', 'completed', 2, { toolName: 'Read' }),
      shellBlock('sh1', 'replayed output', 3),
    ]);

    expect(messages).toHaveLength(1);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    expect(tools?.[0]).toMatchObject({
      callId: 'tc-bash',
      rawOutput: 'replayed output',
    });
    expect(tools?.[1]?.rawOutput).toBeUndefined();
  });

  // 【補足】思考はツールを挟んでも別々の thinking 行になり、本文もツールの後は新しいメッセージになる（時系列順の維持）。
  // 【推測】テスト名の「merges thought across」は旧仕様の名残で、現在の期待値は思考も分割されている。
  it('merges thought across interleaved tool blocks but splits content after tools', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'thinking part 1', 1),
      toolBlock('tool1', 'tc1', 'completed', 2, { toolName: 'Read' }),
      textBlock('t2', 'thought', ' thinking part 2', 3),
      textBlock('a1', 'assistant', 'response part 1', 4),
      toolBlock('tool2', 'tc2', 'completed', 5, { toolName: 'Edit' }),
      textBlock('a2', 'assistant', ' response part 2', 6),
    ]);

    expect(messages).toMatchObject([
      { role: 'thinking', content: 'thinking part 1' },
      { role: 'tool_group', tools: [{ callId: 'tc1' }] },
      { role: 'thinking', content: ' thinking part 2' },
      { role: 'assistant', content: 'response part 1' },
      { role: 'tool_group', tools: [{ callId: 'tc2' }] },
      { role: 'assistant', content: ' response part 2' },
    ]);
  });

  // 【補足】思考とツールが交互に並ぶ場合、出現順どおりに thinking / tool_group が交互に並ぶ。
  it('keeps thought blocks after tool groups in transcript order', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'first thought', 1),
      toolBlock('tool1', 'tc1', 'completed', 2, { toolName: 'Read' }),
      textBlock('t2', 'thought', 'second thought', 3),
      toolBlock('tool2', 'tc2', 'completed', 4, { toolName: 'ListFiles' }),
      textBlock('t3', 'thought', 'third thought', 5),
      toolBlock('tool3', 'tc3', 'completed', 6, { toolName: 'Glob' }),
      textBlock('t4', 'thought', 'final thought', 7),
    ]);

    expect(messages).toMatchObject([
      { role: 'thinking', content: 'first thought' },
      { role: 'tool_group', tools: [{ callId: 'tc1' }] },
      { role: 'thinking', content: 'second thought' },
      { role: 'tool_group', tools: [{ callId: 'tc2' }] },
      { role: 'thinking', content: 'third thought' },
      { role: 'tool_group', tools: [{ callId: 'tc3' }] },
      { role: 'thinking', content: 'final thought' },
    ]);
  });

  // 【補足】バックグラウンドで並列起動された Agent が完了扱いのブロックで届いても、タイトル・引数（rawInput→args）・
  // rawOutput がそれぞれのカードに失われず残ることを確認する。
  it('preserves title, args, and rawOutput on completed parallel agents', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1', 'call-1', 'completed', 10, {
        title: 'Agent: 分析项目核心原理',
        toolName: 'agent',
        rawInput: {
          description: '分析项目核心原理',
          prompt: '请分析...',
          subagent_type: 'general-purpose',
          run_in_background: true,
        },
        rawOutput: {
          type: 'task_execution',
          subagentName: 'general-purpose',
          taskDescription: '分析项目核心原理',
          status: 'background',
        },
        updatedAt: 11,
      }),
      toolBlock('agent-2', 'call-2', 'completed', 10, {
        title: 'Agent: 分析项目使用场景和性能',
        toolName: 'agent',
        rawInput: {
          description: '分析项目使用场景和性能',
          prompt: '请分析...',
          subagent_type: 'general-purpose',
          run_in_background: true,
        },
        rawOutput: {
          type: 'task_execution',
          subagentName: 'general-purpose',
          taskDescription: '分析项目使用场景和性能',
          status: 'background',
        },
        updatedAt: 11,
      }),
    ]);

    expect(messages).toHaveLength(2);
    const tool1 =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    const tool2 =
      messages[1].role === 'tool_group' ? messages[1].tools[0] : undefined;
    expect(tool1).toMatchObject({
      callId: 'call-1',
      title: 'Agent: 分析项目核心原理',
      args: { description: '分析项目核心原理' },
      rawOutput: { taskDescription: '分析项目核心原理' },
    });
    expect(tool2).toMatchObject({
      callId: 'call-2',
      title: 'Agent: 分析项目使用场景和性能',
      args: { description: '分析项目使用场景和性能' },
      rawOutput: { taskDescription: '分析项目使用场景和性能' },
    });
  });

  // 【補足】キャンセルされたサブエージェントは completed＋wasCancelled: true として表示し、
  // details の理由文を rawOutput.reason / text に入れて利用者に見せる。
  it('keeps cancelled subagent tools complete with cancellation reason', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: Analyze TanStack Virtual architecture',
        toolName: 'agent',
        rawInput: {
          description: 'Analyze TanStack Virtual architecture',
          subagent_type: 'general-purpose',
        },
      }),
      toolBlock('agent-end', 'agent-1', 'cancelled', 20, {
        title: 'Agent: Analyze TanStack Virtual architecture',
        toolName: 'agent',
        details: 'Agent was cancelled by user',
        updatedAt: 30,
      }),
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'completed',
          wasCancelled: true,
          endTime: 30,
          rawOutput: {
            status: 'cancelled',
            reason: 'Agent was cancelled by user',
            text: 'Agent was cancelled by user',
          },
        },
      ],
    });
  });

  // 【補足】ユーザー発言をまたいでアシスタント本文を結合しない（別ターンの返信は別メッセージ）。
  it('does not merge assistant text across user message boundaries', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'first reply', 1),
      toolBlock('tool1', 'tc1', 'completed', 2, { toolName: 'Read' }),
      textBlock('u1', 'user', 'follow up', 3),
      textBlock('a2', 'assistant', 'second reply', 4),
    ]);

    const assistantMsgs = messages.filter((m) => m.role === 'assistant');
    expect(assistantMsgs).toHaveLength(2);
    expect(assistantMsgs[0]).toMatchObject({ content: 'first reply' });
    expect(assistantMsgs[1]).toMatchObject({ content: 'second reply' });
  });

  // 【補足】Agent 以外のツールの権限要求ブロックは表示しない（確認ダイアログは別の UI で出すため）。
  // その結果、権限要求の前後のアシスタント本文は 1 つに結合される。
  it('skips non-agent permission blocks', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'let me run that', 1),
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Allow Bash?',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: { toolCallId: 'tc-1', rawInput: { command: 'ls' } },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      textBlock('a2', 'assistant', ' done', 3),
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'let me run that done',
    });
  });

  // 【補足】ここから「型付きプレビュー（preview / resultPreview：daemon が生データを要約した表示用データ）」の扱い。
  // 生の rawInput/rawOutput が取り除かれた（安全投影）状態でも、TODO リストの結果が描画できることを確認する。
  it('renders typed todo results after raw fields are removed', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('todo-typed', 'todo-call', 'completed', 1, {
          toolName: 'todo_write',
          preview: {
            kind: 'todo_list',
            entries: [
              {
                id: 'implement',
                content: 'Implement contract',
                status: 'completed',
                blockedBy: ['audit'],
              },
            ],
            planId: 'plan-1',
            revision: 2,
          },
          resultPreview: {
            kind: 'todo_list',
            entries: [
              {
                id: 'implement',
                content: 'Implement contract',
                status: 'completed',
                blockedBy: ['audit'],
              },
            ],
            planId: 'plan-1',
            revision: 2,
          },
          rawInput: undefined,
          rawOutput: undefined,
          content: undefined,
        }),
      ],
      { includeSourceIdentity: true, safeToolProjection: true },
    );

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        sourceBlockIds: ['todo-typed'],
        tools: [
          {
            callId: 'todo-call',
            sourceBlockIds: ['todo-typed'],
            rawOutput: {
              entries: [
                {
                  content: 'Implement contract',
                  status: 'completed',
                },
              ],
              plan: { id: 'plan-1', revision: 2 },
            },
          },
        ],
      },
    ]);
  });

  // 【補足】安全投影で TODO の preview が args に入り、extractTodosFromToolCall()（utils/todos.ts。TODO パネル用の抽出）で
  // 取り出せることを確認する。結果が失敗のテキストでも TODO 一覧は失われない。
  it('keeps safe todo preview entries extractable with a text result', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('todo-safe', 'todo-call', 'failed', 1, {
          toolName: 'todo_write',
          preview: {
            kind: 'todo_list',
            entries: [
              {
                id: 'implement',
                content: 'Implement contract',
                status: 'pending',
              },
            ],
            planId: 'plan-1',
            revision: 2,
          },
          resultPreview: {
            kind: 'text',
            text: 'Todo completion blocked',
          },
        }),
      ],
      { safeToolProjection: true },
    );
    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;

    expect(tool?.args).toMatchObject({
      entries: [{ content: 'Implement contract', status: 'pending' }],
    });
    expect(tool && extractTodosFromToolCall(tool)).toEqual([
      {
        id: 'implement',
        content: 'Implement contract',
        status: 'pending',
      },
    ]);
  });

  // 【補足】ファイル差分（file_diff）の preview が args（path / oldText / newText）に、テキスト結果が rawOutput に入る。
  it('preserves typed file diff previews after raw fields are removed', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('diff-typed', 'diff-call', 'completed', 1, {
          toolName: 'edit',
          preview: {
            kind: 'file_diff',
            path: 'document.ts',
            oldText: 'old content',
            newText: 'DOCUMENT_DIFF_DETAIL',
          },
          resultPreview: { kind: 'text', text: 'Diff completed' },
          rawInput: undefined,
          rawOutput: undefined,
          content: undefined,
        }),
      ],
      { safeToolProjection: true },
    );

    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toMatchObject({
      args: {
        path: 'document.ts',
        oldText: 'old content',
        newText: 'DOCUMENT_DIFF_DETAIL',
      },
      rawOutput: 'Diff completed',
    });
  });

  // 【補足】MCP ツール（mcp__<サーバー>__<ツール> 形式の名前）の入力が無い/判別できない場合、preview から
  // 空の引数 {} を推測して作らないこと。作ってしまうと getToolDescription()（toolFormatting.ts）が
  // タイトルの代わりに空の引数を説明文として出してしまう。$name には各ケースの name が入る。
  it.each([
    { name: 'missing input', input: undefined },
    { name: 'null input', input: null },
    { name: 'name argument', input: { name: 'health' } },
    { name: 'toolName argument', input: { toolName: 'health' } },
  ])('does not infer empty MCP args from a preview: $name', ({ input }) => {
    const toolName = 'mcp__sample__ping';
    const title = 'ping (sample MCP Server): {}';
    const preview = createDaemonToolPreview(input, { toolName, title });
    expect(preview).toEqual({
      kind: 'mcp_invocation',
      serverId: 'sample',
      toolName: 'ping',
    });
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('mcp-safe', 'mcp-call', 'completed', 1, {
          toolName,
          title,
          preview,
          rawInput: undefined,
        }),
      ],
      { safeToolProjection: true },
    );
    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;

    expect(tool).toBeDefined();
    expect(tool?.args).toBeUndefined();
    expect(getToolDescription(tool!)).toBe(title);
  });

  // 【補足】安全投影でキャンセルされた編集は failed として表示し、「適用済み」に見せない。
  it.each(['cancelled', 'canceled'])(
    'keeps %s edits unapplied in safe projection',
    (status) => {
      const messages = transcriptBlocksToDaemonMessages(
        [
          toolBlock('diff-cancelled', 'diff-call', status, 1, {
            toolName: 'edit',
            preview: {
              kind: 'file_diff',
              path: 'document.ts',
              oldText: 'old content',
              newText: 'attempted content',
            },
            resultPreview: { kind: 'text', text: 'Edit cancelled' },
          }),
        ],
        { safeToolProjection: true },
      );

      const tool =
        messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
      expect(tool).toMatchObject({ status: 'failed' });
    },
  );

  // 【補足】ここから既定の投影（safeToolProjection を指定しない通常モード）と安全投影の違いを固定する。
  // 通常モードでは生の rawInput / rawOutput が正（authoritative）で、preview があっても置き換えない。
  it('keeps raw tool data authoritative in the default projection', () => {
    const rawInput = {
      file_path: 'src/generated.ts',
      content: 'RAW_INPUT_CONTENT\nSECOND_LINE\n',
    };
    const rawOutput = {
      returnDisplay: 'RAW_RESULT',
      audit: 'KEEP_ME',
    };
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('write-raw', 'write-call', 'completed', 1, {
        toolName: 'write_file',
        rawInput,
        rawOutput,
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'PREVIEW_NEW_TEXT\n',
        },
        resultPreview: { kind: 'text', text: 'SAFE_RESULT' },
      }),
    ]);

    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.args).toEqual(rawInput);
    expect(tool?.rawOutput).toEqual(rawOutput);
  });

  // 【補足】通常モードでは preview/resultPreview の中身を一切読まないので、壊れた型付き投影が付いていても影響しない。
  // as unknown as T は TypeScript の二段キャスト（型を強制的に変換する。Java のキャストより緩く実行時チェックはない）。
  it('does not inspect typed projections in the default projection', () => {
    const malformedTypedBlock = {
      ...toolBlock('write-malformed', 'write-call', 'completed', 1, {
        toolName: 'write_file',
        rawInput: { content: 'RAW_INPUT' },
        rawOutput: 'RAW_OUTPUT',
      }),
      preview: { kind: 'todo_list' },
      resultPreview: { kind: 'todo_list' },
    } as unknown as DaemonToolTranscriptBlock;

    const messages = transcriptBlocksToDaemonMessages([malformedTypedBlock]);
    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.args).toEqual({ content: 'RAW_INPUT' });
    expect(tool?.rawOutput).toBe('RAW_OUTPUT');
  });

  // 【補足】通常モードで生データが無く preview しかない場合も、preview を引数/出力に流用しない（どちらも undefined）。
  it('does not consume typed tool projections in the default projection', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('write-preview-only', 'write-call', 'completed', 1, {
        toolName: 'write_file',
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'SAFE_CONTENT\n',
        },
        resultPreview: { kind: 'text', text: 'SAFE_RESULT' },
      }),
    ]);

    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(messages).toHaveLength(1);
    expect(tool).toBeDefined();
    expect(tool?.args).toBeUndefined();
    expect(tool?.rawOutput).toBeUndefined();
  });

  // 【補足】開始ブロックの生データの後に preview だけの完了ブロックが来ても、生データを preview で上書きしない。
  it('does not replace raw tool data with completion previews', () => {
    const rawInput = {
      file_path: 'src/generated.ts',
      content: 'RAW_START_CONTENT\n',
    };
    const rawOutput = { audit: 'RAW_START_RESULT' };
    const blocks = [
      toolBlock('write-start', 'write-call', 'in_progress', 1, {
        toolName: 'write_file',
        rawInput,
        rawOutput,
      }),
      toolBlock('write-complete', 'write-call', 'completed', 2, {
        toolName: 'write_file',
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'SAFE_COMPLETION_CONTENT\n',
        },
        resultPreview: { kind: 'text', text: 'SAFE_COMPLETION_RESULT' },
      }),
    ];

    const messages = transcriptBlocksToDaemonMessages(blocks);
    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.args).toEqual(rawInput);
    expect(tool?.rawOutput).toEqual(rawOutput);
  });

  // 【補足】安全投影を明示したときは、複数ブロックにまたがる場合も完了ブロックの preview を採用する。
  it('uses completion previews when multi-block safe projection is explicit', () => {
    const blocks = [
      toolBlock('write-start', 'write-call', 'in_progress', 1, {
        toolName: 'write_file',
        rawInput: {
          file_path: 'src/generated.ts',
          content: 'RAW_START_CONTENT\n',
        },
        rawOutput: { audit: 'RAW_START_RESULT' },
      }),
      toolBlock('write-complete', 'write-call', 'completed', 2, {
        toolName: 'write_file',
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'SAFE_COMPLETION_CONTENT\n',
        },
        resultPreview: { kind: 'text', text: 'SAFE_COMPLETION_RESULT' },
      }),
    ];

    const messages = transcriptBlocksToDaemonMessages(blocks, {
      safeToolProjection: true,
    });
    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.args).toEqual({
      path: 'src/generated.ts',
      newText: 'SAFE_COMPLETION_CONTENT\n',
    });
    expect(tool?.rawOutput).toBe('SAFE_COMPLETION_RESULT');
  });

  // 【補足】安全投影では、生データがあっても型付き preview を使う（rawOutput の 'DO_NOT_EXPORT' のような内部情報を出さない）。
  it('uses typed tool projections when safe projection is explicit', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('write-safe', 'write-call', 'completed', 1, {
          toolName: 'write_file',
          rawInput: {
            file_path: 'src/generated.ts',
            content: 'RAW_INPUT_CONTENT\n',
          },
          rawOutput: { audit: 'DO_NOT_EXPORT' },
          preview: {
            kind: 'file_diff',
            path: 'src/generated.ts',
            newText: 'SAFE_CONTENT\n',
          },
          resultPreview: { kind: 'text', text: 'SAFE_RESULT' },
        }),
      ],
      { safeToolProjection: true },
    );

    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.args).toEqual({
      path: 'src/generated.ts',
      newText: 'SAFE_CONTENT\n',
    });
    expect(tool?.rawOutput).toBe('SAFE_RESULT');
  });

  // 【補足】安全投影では preview が generic で使えなくても、生データ（secret 等）にはフォールバックしない。
  // 共有・エクスポート用の表示に秘密情報が漏れるのを防ぐための重要な不変条件。
  it('never falls back to raw tool data in safe projection', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('raw-only', 'raw-only-call', 'completed', 1, {
          toolName: 'custom_tool',
          rawInput: { secret: 'RAW_INPUT' },
          rawOutput: { secret: 'RAW_OUTPUT' },
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'RAW_CONTENT' },
            },
          ],
          preview: { kind: 'generic' },
          resultPreview: undefined,
        }),
      ],
      { safeToolProjection: true },
    );

    const tool =
      messages[0]?.role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(messages).toHaveLength(1);
    expect(tool).toMatchObject({ callId: 'raw-only-call' });
    expect(tool?.args).toBeUndefined();
    expect(tool?.rawOutput).toBeUndefined();
    expect(tool?.content).toBeUndefined();
  });

  // 【補足】解決済み（resolved）の権限要求の履歴を、安全投影ではツールカードとして描画する。
  //   1. rejected（拒否）→ failed の状態で、preview の path を引数として表示
  //   2. resolved（中立。承認/拒否が不明）→ completed として表示
  //   3. 通常モードでは中立の解決済み権限要求は何も表示しない（本物のツールブロックが別に届くため）
  it('renders resolved permission history from safe identity fields', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'permission-safe',
          kind: 'permission',
          requestId: 'request-safe',
          title: 'Allow file read?',
          options: [{ optionId: 'reject', label: 'Reject', raw: null }],
          preview: { kind: 'file_read', path: 'src/index.ts' },
          toolCallId: 'read-safe',
          toolName: 'read',
          toolKind: 'read',
          resolved: 'rejected',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      { includeSourceIdentity: true, safeToolProjection: true },
    );

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        sourceBlockIds: ['permission-safe'],
        tools: [
          {
            callId: 'read-safe',
            toolName: 'read',
            status: 'failed',
            args: { path: 'src/index.ts' },
          },
        ],
      },
    ]);

    const neutral = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'permission-neutral',
          kind: 'permission',
          requestId: 'request-neutral',
          title: 'Permission resolved',
          options: [],
          preview: { kind: 'file_read', path: 'src/index.ts' },
          toolCallId: 'read-neutral',
          toolName: 'read',
          resolved: 'resolved',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      { safeToolProjection: true },
    );
    expect(neutral).toMatchObject([
      {
        role: 'tool_group',
        tools: [{ callId: 'read-neutral', status: 'completed' }],
      },
    ]);

    const runtimeNeutral = transcriptBlocksToDaemonMessages([
      {
        id: 'permission-neutral-runtime',
        kind: 'permission',
        requestId: 'request-neutral-runtime',
        title: 'Permission resolved',
        options: [],
        preview: { kind: 'file_read', path: 'src/index.ts' },
        toolCallId: 'read-neutral-runtime',
        toolName: 'read',
        resolved: 'resolved',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);
    expect(runtimeNeutral).toEqual([]);
  });

  // 【補足】includeSourceIdentity: true のとき、結合されたアシスタント本文は元ブロックの ID をすべて sourceBlockIds に保持する。
  it('retains every source block when assistant blocks merge', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        textBlock('assistant-a', 'assistant', 'A', 1),
        textBlock('assistant-b', 'assistant', 'B', 2),
      ],
      { includeSourceIdentity: true },
    );

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'AB',
        sourceBlockIds: ['assistant-a', 'assistant-b'],
      },
    ]);
  });

  // 【補足】サブエージェント配下の本文・子ツールの元ブロック ID も、トップレベルのカード（とグループ）に集約される。
  // 子ツール自身の sourceBlockIds は自分のブロックだけ。
  it('retains nested subagent sources on the top-level rendered item', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        toolBlock('agent-block', 'agent-call', 'completed', 1, {
          toolName: 'agent',
        }),
        textBlock('agent-text', 'assistant', 'Subagent result', 2, false, {
          parentToolCallId: 'agent-call',
        }),
        toolBlock('agent-child-tool', 'child-call', 'completed', 3, {
          toolName: 'read',
          parentToolCallId: 'agent-call',
        }),
      ],
      { includeSourceIdentity: true },
    );

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        sourceBlockIds: ['agent-block', 'agent-text', 'agent-child-tool'],
        tools: [
          {
            callId: 'agent-call',
            sourceBlockIds: ['agent-block', 'agent-text', 'agent-child-tool'],
            subTools: [
              {
                callId: 'child-call',
                sourceBlockIds: ['agent-child-tool'],
              },
            ],
          },
        ],
      },
    ]);
  });

  // 【補足】ここから権限要求（permission）ブロックの扱い。AskUserQuestion（ユーザーへ質問するツール）の権限要求からは
  // 汎用のツールカードを合成しない（質問 UI は専用ダイアログで出すため）。前のアシスタント本文だけが残る。
  it('does not synthesize a generic tool card for AskUserQuestion permissions', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'I will ask for student info.', 1),
      {
        id: 'perm-ask-1',
        kind: 'permission',
        requestId: 'req-ask-1',
        sessionId: 'sess-1',
        title: 'Ask user 4 questions',
        options: [{ optionId: 'proceed_once', label: 'Submit', raw: {} }],
        toolCall: {
          toolCallId: 'ask-call-1',
          kind: 'think',
          status: 'pending',
          title: 'Ask user 4 questions',
          rawInput: {
            questions: [
              {
                header: '姓名',
                question: '请输入学生的姓名：',
                options: [{ label: '张三', description: '示例姓名' }],
              },
            ],
          },
        },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'I will ask for student info.',
    });
  });

  // 【補足】AskUserQuestion では、権限要求ブロックが持つ詳細（タイトル・質問内容）を、ブロックの到着順にかかわらず
  // 実ツールのカードへ反映する（実ツール側の rawInput は空 {} のため）。toolFirst=true は順序を逆にしたケース。
  it.each([false, true])(
    'uses AskUserQuestion permission details regardless of block order (tool first=%s)',
    (toolFirst) => {
      const blocks: DaemonTranscriptBlock[] = [
        {
          id: 'perm-ask-1',
          kind: 'permission',
          requestId: 'req-ask-1',
          sessionId: 'sess-1',
          title: 'Ask user 4 questions',
          options: [{ optionId: 'proceed_once', label: 'Submit', raw: {} }],
          toolCall: {
            toolCallId: 'ask-call-1',
            kind: 'think',
            status: 'pending',
            title: 'Ask user 4 questions',
            rawInput: {
              questions: [
                {
                  header: '姓名',
                  question: '请输入学生的姓名：',
                  options: [{ label: '张三', description: '示例姓名' }],
                },
              ],
            },
          },
          preview: { kind: 'generic' as const },
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 2,
          resolved: 'selected:proceed_once',
        },
        toolBlock('ask-tool-1', 'ask-call-1', 'completed', 3, {
          toolName: 'ask_user_question',
          title: 'ask_user_question',
          rawInput: {},
          rawOutput:
            'User has provided the following answers:\n\n**姓名**: 张三',
        }),
      ];
      const messages = transcriptBlocksToDaemonMessages(
        toolFirst ? blocks.reverse() : blocks,
      );

      expect(messages).toMatchObject([
        {
          role: 'tool_group',
          tools: [
            {
              callId: 'ask-call-1',
              title: 'Ask user 4 questions',
              args: {
                questions: [
                  {
                    header: '姓名',
                    question: '请输入学生的姓名：',
                    options: [{ label: '张三', description: '示例姓名' }],
                  },
                ],
              },
              rawOutput:
                'User has provided the following answers:\n\n**姓名**: 张三',
            },
          ],
        },
      ]);
    },
  );

  // 【補足】rawOutput が無いツールでは、content のテキスト（例: 検証エラー文）を出力として表示する。
  it('uses text content as raw output when a tool has no raw output', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('ask-failed', 'ask-call-failed', 'failed', 1, {
        toolName: 'ask_user_question',
        title: 'ask_user_question',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Question 1: "options" must contain between 2 and 4 options.',
            },
          },
        ] as DaemonToolTranscriptBlock['content'],
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        tools: [
          {
            callId: 'ask-call-failed',
            status: 'failed',
            rawOutput:
              'Question 1: "options" must contain between 2 and 4 options.',
          },
        ],
      },
    ]);
  });

  // 【補足】失敗した AskUserQuestion では、入力のエコー（rawOutput/details に入った質問 JSON）より
  // content の失敗理由テキストを優先して表示する。利用者が「なぜ失敗したか」を読めるようにするため。
  it('prefers AskUserQuestion failure text over echoed input', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('ask-failed', 'ask-call-failed', 'failed', 1, {
        toolName: 'ask_user_question',
        title: 'ask_user_question',
        rawInput: {
          questions: [
            {
              header: '学生姓名',
              question: '请输入学生姓名',
              options: [
                {
                  label: '输入姓名',
                  description: '请输入学生的完整姓名',
                },
              ],
            },
          ],
        },
        rawOutput: JSON.stringify({
          questions: [
            {
              header: '学生姓名',
              question: '请输入学生姓名',
            },
          ],
        }),
        details: JSON.stringify({
          questions: [
            {
              header: '学生姓名',
              question: '请输入学生姓名',
            },
          ],
        }),
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Question 1: "options" must contain between 2 and 4 options.',
            },
          },
        ] as DaemonToolTranscriptBlock['content'],
      }),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'tool_group',
        tools: [
          {
            callId: 'ask-call-failed',
            status: 'failed',
            rawOutput:
              'Question 1: "options" must contain between 2 and 4 options.',
          },
        ],
      },
    ]);
  });

  // 【補足】未解決（pending）の Agent 権限要求はツールカードとして描画しない（承認ダイアログ側で表示される）。
  it('does not render pending permission blocks as tool messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-agent-1',
        kind: 'permission',
        requestId: 'req-agent-1',
        sessionId: 'sess-1',
        title: '查询阿里云官网活动',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-call-1',
          kind: 'other',
          status: 'pending',
          title: '查询阿里云官网活动',
          rawInput: {
            description: '查询阿里云官网活动',
            prompt: '请查询阿里云官网当前的活动信息。',
            subagent_type: 'general-purpose',
          },
        },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: 'perm-agent-2',
        kind: 'permission',
        requestId: 'req-agent-2',
        sessionId: 'sess-1',
        title: '查询百度云官网活动',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-call-2',
          kind: 'other',
          status: 'pending',
          title: '查询百度云官网活动',
          rawInput: {
            description: '查询百度云官网活动',
            prompt: '请查询百度云官网当前的活动信息。',
            subagent_type: 'general-purpose',
          },
        },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ]);

    expect(messages).toEqual([]);
  });

  // 【補足】権限要求の後に本物の Agent ツールの更新が届いたら、それを同じ callId のカードに統合し、子ツールも入れ子にする。
  it('merges the real subagent tool update after a permission block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-agent-1',
        kind: 'permission',
        requestId: 'req-agent-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'Explore', prompt: 'a' },
        },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      toolBlock('t1', 'agent-1', 'in_progress', 2, {
        toolName: 'Agent',
        title: 'Agent A running',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      toolBlock('t2', 'sub-a1', 'completed', 3, {
        toolName: 'web_fetch',
        parentToolCallId: 'agent-1',
        rawOutput: 'data-a',
      }),
    ]);

    expect(messages).toHaveLength(1);
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent).toMatchObject({
      callId: 'agent-1',
      toolName: 'Agent',
      title: 'Agent A running',
      status: 'in_progress',
    });
    expect(agent?.subTools).toHaveLength(1);
    expect(agent?.subTools?.[0]).toMatchObject({ callId: 'sub-a1' });
  });

  // 【補足】合成済みの Agent ツール（confirming 状態）が既にあるところへ権限要求が来ても、カードを重複させない。
  it('does not duplicate a permission block when the synthetic agent tool already exists', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'confirming', 1, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      {
        id: 'perm-agent-1',
        kind: 'permission',
        requestId: 'req-agent-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'Explore', prompt: 'a' },
        },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      toolBlock('t2', 'sub-a1', 'completed', 3, {
        toolName: 'web_fetch',
        parentToolCallId: 'agent-1',
        rawOutput: 'data-a',
      }),
    ]);

    expect(messages).toHaveLength(1);
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent).toMatchObject({
      callId: 'agent-1',
      toolName: 'Agent',
      title: 'Agent A',
      status: 'pending',
    });
    expect(agent?.subTools).toHaveLength(1);
    expect(agent?.subTools?.[0]).toMatchObject({ callId: 'sub-a1' });
  });

  // 【補足】既に実行中の Agent に対して「承認済み」の権限要求が後から届いても、状態を pending 等へ巻き戻さない。
  it('keeps existing subagent status after approved permission resolves', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'in_progress', 1, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      {
        id: 'perm-agent-1',
        kind: 'permission',
        requestId: 'req-agent-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'Explore', prompt: 'a' },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:allow',
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ]);

    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent).toMatchObject({
      callId: 'agent-1',
      status: 'in_progress',
    });
  });

  // 【補足】承認済み（selected:allow）の権限要求は、本物のツール更新が届くまで Agent カードの仮置き（placeholder）になる。
  // その間に届いた子の思考・子ツールもそのカードに入り、最終更新で completed になる。
  it('uses resolved approved permission as agent placeholder until final update', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'Explore', prompt: 'a' },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:allow',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
      textBlock('thought-1', 'thought', 'inside agent', 3, false, {
        parentToolCallId: 'agent-1',
      }),
      toolBlock('child-1', 'child-tool-1', 'completed', 4, {
        toolName: 'web_fetch',
        parentToolCallId: 'agent-1',
        rawOutput: 'child output',
      }),
      toolBlock('t1', 'agent-1', 'completed', 5, {
        toolName: 'agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
        rawOutput: { type: 'task_execution', result: 'done' },
        updatedAt: 6,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent?.callId).toBe('agent-1');
    expect(agent?.status).toBe('completed');
    expect(agent?.subContent).toBe('inside agent');
    expect(agent?.subTools?.[0]).toMatchObject({
      callId: 'child-tool-1',
      toolName: 'web_fetch',
    });
  });

  // 【補足】バックグラウンド実行（run_in_background: true）の Agent の仮置きは「実行中サブエージェントのスタック」に積まない。
  // 積むと、後続のメイン会話の思考・本文がカードの中に吸い込まれてしまう。
  it('does not put approved background permission placeholders on the active subagent stack', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: {
            subagent_type: 'Explore',
            prompt: 'a',
            run_in_background: true,
          },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:allow',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
      textBlock('thought-1', 'thought', 'background agent is running', 3),
      textBlock('assistant-1', 'assistant', 'main turn continues', 4),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          status: 'pending',
        },
      ],
    });
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent?.subContent).toBeUndefined();
    expect(messages[1]).toMatchObject({
      role: 'thinking',
      content: 'background agent is running',
    });
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: 'main turn continues',
    });
  });

  // 【補足】通常ツール（Agent 以外）の承認済み権限要求は、ツール本体の更新が届くまで仮のカードとして表示し続ける
  // （承認直後に何も表示されない空白期間を作らないため）。
  it('keeps approved regular tool permission visible until tool update arrives', () => {
    const pendingMessages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title:
          'Fetching content from https://www.aliyun.com/activity (format: markdown)',
        options: [{ optionId: 'proceed_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'webfetch-1',
          kind: 'fetch',
          rawInput: {
            url: 'https://www.aliyun.com/activity',
            prompt: 'list activities',
            format: 'markdown',
          },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:proceed_once',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);

    expect(pendingMessages).toHaveLength(1);
    const pendingTool =
      pendingMessages[0].role === 'tool_group'
        ? pendingMessages[0].tools[0]
        : undefined;
    expect(pendingTool).toMatchObject({
      callId: 'webfetch-1',
      toolName: 'web_fetch',
      status: 'in_progress',
      kind: 'fetch',
    });
    expect(pendingTool?.generatedUiToolCallId).toBeUndefined();

    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title:
          'Fetching content from https://www.aliyun.com/activity (format: markdown)',
        options: [{ optionId: 'proceed_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'webfetch-1',
          kind: 'fetch',
          rawInput: {
            url: 'https://www.aliyun.com/activity',
            prompt: 'list activities',
            format: 'markdown',
          },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:proceed_once',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
      toolBlock('t1', 'webfetch-1', 'completed', 3, {
        toolName: 'web_fetch',
        toolKind: 'fetch',
        title: 'WebFetch result',
        rawOutput: 'Content processed successfully.',
        updatedAt: 4,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toMatchObject({
      callId: 'webfetch-1',
      toolName: 'web_fetch',
      status: 'completed',
      rawOutput: 'Content processed successfully.',
      generatedUiToolCallId: 'webfetch-1',
    });
  });

  // 【補足】'selected:allow_once' のような複合語の選択肢も「承認」と判定する（allow という語を含むため）。
  it('treats compound allow permission resolutions as approved', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Fetch page',
        options: [{ optionId: 'allow_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'webfetch-1',
          kind: 'fetch',
          rawInput: {
            url: 'https://example.com',
            prompt: 'read',
          },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:allow_once',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toMatchObject({
      callId: 'webfetch-1',
      status: 'in_progress',
    });
  });

  // 【補足】「デフォルトモードに切り替えて 1 回許可」（proceed_once_and_switch_to_default）も承認として扱う。
  it('treats switch-to-default permission resolutions as approved', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Present HTML',
        options: [
          {
            optionId: 'proceed_once_and_switch_to_default',
            label: 'Switch to Default Mode and allow once (recommended)',
            raw: { kind: 'allow_once' },
          },
        ],
        toolCall: {
          toolCallId: 'mcp-1',
          kind: 'other',
          _meta: { toolName: 'mcp__agentic-pai__present_html' },
          rawInput: { path: 'interactive.html' },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:proceed_once_and_switch_to_default',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toMatchObject({
      callId: 'mcp-1',
      status: 'in_progress',
    });
  });

  // 【補足】ツールが既に完了した後に（遅れて）承認済みの権限要求ブロックが届いても、完了状態・出力・終了時刻を上書きしない。
  it.each([
    'selected:proceed_once',
    'selected:proceed_once_and_switch_to_default',
  ])(
    'does not overwrite a completed tool with a later %s permission block',
    (resolved) => {
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('tool-1', 'mcp-1', 'completed', 1, {
          toolName: 'mcp__agentic-pai__present_html',
          rawOutput: '{"approved":true}',
          updatedAt: 3,
        }),
        {
          id: 'perm-1',
          kind: 'permission',
          requestId: 'req-1',
          sessionId: 'sess-1',
          title: 'Present HTML',
          options: [
            {
              optionId: resolved.slice('selected:'.length),
              label: 'Allow',
              raw: { kind: 'allow_once' },
            },
          ],
          toolCall: {
            toolCallId: 'mcp-1',
            kind: 'other',
            _meta: { toolName: 'mcp__agentic-pai__present_html' },
            rawInput: { path: 'interactive.html' },
          },
          preview: { kind: 'generic' as const },
          resolved,
          clientReceivedAt: 2,
          createdAt: 2,
          updatedAt: 4,
        },
      ]);

      const tool =
        messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
      expect(tool).toMatchObject({
        callId: 'mcp-1',
        status: 'completed',
        rawOutput: '{"approved":true}',
        endTime: 3,
      });
    },
  );

  // 【補足】拒否（selected:cancel）された Agent の権限要求は、終了済み（failed）のカードとして描画する。
  // pending のまま残すと、後続の思考・本文がそのサブエージェントの出力として吸い込まれてしまう。
  it('renders rejected permission as completed agent card', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'first thinking', 1),
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: '查询阿里云官网活动',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'general-purpose', prompt: 'query' },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:cancel',
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 3,
      },
      textBlock('t2', 'thought', 'second thinking', 4),
      textBlock('a1', 'assistant', 'response text', 5),
    ]);

    expect(messages).toHaveLength(4);
    // First: thinking message
    // 日本語訳: 1 件目: 思考メッセージ
    expect(messages[0]).toMatchObject({
      role: 'thinking',
      content: 'first thinking',
    });
    // Second: completed agent card (not pending)
    // 日本語訳: 2 件目: 完了済みの Agent カード（pending ではない）
    const agentGroup = messages[1];
    expect(agentGroup.role).toBe('tool_group');
    if (agentGroup.role === 'tool_group') {
      expect(agentGroup.tools[0]).toMatchObject({
        callId: 'agent-1',
        status: 'failed',
        endTime: 3,
      });
    }
    // Third: second thinking, fourth: response (not absorbed into agent subContent)
    // 日本語訳: 3 件目は 2 つ目の思考、4 件目は返信（Agent の subContent に吸収されない）
    expect(messages[2]).toMatchObject({
      role: 'thinking',
      content: 'second thinking',
    });
    expect(messages[3]).toMatchObject({
      role: 'assistant',
      content: 'response text',
    });
  });

  // 【補足】'not_approved' のような否定語は、approve を含んでいても承認と見なさない（単語単位で判定している）。
  it('does not treat negative approval words as approved permissions', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Agent A',
        options: [{ optionId: 'opt-1', label: 'Deny', raw: {} }],
        toolCall: {
          toolCallId: 'agent-1',
          rawInput: { subagent_type: 'Explore', prompt: 'a' },
        },
        preview: { kind: 'generic' as const },
        resolved: 'selected:not_approved',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);

    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent).toMatchObject({
      callId: 'agent-1',
      status: 'failed',
      endTime: 2,
    });
  });

  // 【補足】権限要求の前に既に本文がある場合、権限要求の後の思考・本文は新しいメッセージとして分ける。
  it('splits thought across permission boundary when content already exists', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'first thinking', 1),
      textBlock('a1', 'assistant', 'let me try this', 2),
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'sess-1',
        title: 'Allow Skill?',
        options: [{ optionId: 'opt-1', label: 'Allow', raw: {} }],
        toolCall: { toolCallId: 'tc-1', rawInput: { skill: 'codegraph' } },
        preview: { kind: 'generic' as const },
        clientReceivedAt: 3,
        createdAt: 3,
        updatedAt: 3,
      },
      textBlock('t2', 'thought', 'second thinking', 4),
      textBlock('a2', 'assistant', 'different approach', 5),
    ]);

    expect(messages).toMatchObject([
      { role: 'thinking', content: 'first thinking' },
      { role: 'assistant', content: 'let me try this' },
      { role: 'thinking', content: 'second thinking' },
      { role: 'assistant', content: 'different approach' },
    ]);
  });

  // 【補足】ここからエラーブロックの変換。通常の error ブロックは再試行不可（retryable: false）のシステムエラー行になる。
  it('converts error blocks to system error messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'err-1',
        kind: 'error' as const,
        text: 'Connection lost',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);

    expect(messages).toEqual([
      {
        id: 'err-1',
        role: 'system',
        content: 'Connection lost',
        variant: 'error',
        retryable: false,
        timestamp: 1,
      },
    ]);
  });

  // 【補足】ターンエラー（source: turn_error）は再試行可能（retryable: true）として、UI に「再試行」ボタンを出せるようにする。
  it('marks turn_error blocks as retryable system errors', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'err-1',
        kind: 'error' as const,
        source: 'turn_error' as const,
        text: 'Request failed',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);

    expect(messages).toEqual([
      {
        id: 'err-1',
        role: 'system',
        content: 'Request failed',
        variant: 'error',
        retryable: true,
        source: 'turn_error',
        timestamp: 1,
      },
    ]);
  });

  // 【補足】ループ検出（同じ操作の繰り返しを daemon が検出して停止）のエラーは、daemon の文言ではなく
  // 翻訳済みラベル labels.loopDetected で表示し、再試行しても同じ結果になるので retryable: false にする。
  it('renders loop detection errors from a structured localized label', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'err-loop',
          kind: 'error' as const,
          source: 'turn_error' as const,
          errorKind: 'loop_detected' as const,
          text: 'internal fallback',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      { labels: { loopDetected: 'Localized loop guidance.' } },
    );

    expect(messages[0]).toMatchObject({
      content: 'Localized loop guidance.',
      retryable: false,
      source: 'turn_error',
    });
  });

  // 【補足】ループ停止の原因（loopReason）が分かれば labels.loopDetectedFor() の原因別文言を、
  // 分からない（undefined を返す）・loop 情報が無い場合は汎用の loopDetected 文言を使う。
  it('prefers the cause label for a loop stop and falls back without one', () => {
    const loopError = (loop?: { loopType: string; loopReason?: string }) => ({
      id: 'err-loop',
      kind: 'error' as const,
      source: 'turn_error' as const,
      errorKind: 'loop_detected' as const,
      text: 'internal fallback',
      ...(loop ? { loop } : {}),
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const labels = {
      loopDetected: 'Generic loop guidance.',
      loopDetectedFor: (loop: { loopType?: string; loopReason?: string }) =>
        loop.loopReason ? `Cause: ${loop.loopReason}` : undefined,
    };

    const [withCause] = transcriptBlocksToDaemonMessages(
      [
        loopError({
          loopType: 'turn_tool_call_cap',
          loopReason: 'explicit_cap',
        }),
      ],
      { labels },
    );
    const [unknownCause] = transcriptBlocksToDaemonMessages(
      [loopError({ loopType: 'turn_tool_call_cap' })],
      { labels },
    );
    const [noLoop] = transcriptBlocksToDaemonMessages([loopError()], {
      labels,
    });

    expect(withCause.content).toBe('Cause: explicit_cap');
    expect(unknownCause.content).toBe('Generic loop guidance.');
    expect(noLoop.content).toBe('Generic loop guidance.');
  });

  // 【補足】モデルのストリームが途中で切れたエラー（errorKind: model_stream_interrupted）は翻訳済み文言にし、
  // data に errorKind を追記する（既存の diagnosticId 等は残す）。
  it('renders model stream interruption errors from structured errorKind labels', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'err-1',
          kind: 'error' as const,
          source: 'turn_error' as const,
          errorKind: 'model_stream_interrupted' as const,
          text: 'terminated',
          data: { diagnosticId: 'abc' },
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      {
        labels: {
          modelStreamInterrupted: 'Localized stream interruption.',
        },
      },
    );

    expect(messages).toEqual([
      {
        id: 'err-1',
        role: 'system',
        content: 'Localized stream interruption.',
        variant: 'error',
        retryable: true,
        source: 'turn_error',
        data: {
          diagnosticId: 'abc',
          errorKind: 'model_stream_interrupted',
        },
        timestamp: 1,
      },
    ]);
  });

  // 【補足】errorKind を持たない古い daemon の 'terminated' というエラー文も、ストリーム中断として翻訳済み文言に格上げする。
  it('upgrades older daemon terminated turn errors to localized text', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'err-1',
          kind: 'error' as const,
          source: 'turn_error' as const,
          text: 'terminated',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      {
        labels: {
          modelStreamInterrupted: 'Localized stream interruption.',
        },
      },
    );

    expect(messages[0]).toMatchObject({
      content: 'Localized stream interruption.',
      retryable: true,
      source: 'turn_error',
    });
  });

  // 【補足】元の data が無いときは、errorKind のためだけに data を新設しない。
  it('does not add data solely for structured errorKind labels', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'err-1',
          kind: 'error' as const,
          source: 'turn_error' as const,
          errorKind: 'model_stream_interrupted' as const,
          text: 'terminated',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      {
        labels: {
          modelStreamInterrupted: 'Localized stream interruption.',
        },
      },
    );

    expect(messages[0]).toMatchObject({
      content: 'Localized stream interruption.',
      retryable: true,
      source: 'turn_error',
    });
    expect(messages[0]).not.toHaveProperty('data');
  });

  // 【補足】元の data がオブジェクトでない（文字列等）ときは { value: 元の値, errorKind } に包んで両方を残す。
  it('preserves non-object error data when adding structured errorKind', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [
        {
          id: 'err-1',
          kind: 'error' as const,
          source: 'turn_error' as const,
          errorKind: 'model_stream_interrupted' as const,
          text: 'terminated',
          data: 'diagnostic text',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      {
        labels: {
          modelStreamInterrupted: 'Localized stream interruption.',
        },
      },
    );

    expect(messages[0]).toMatchObject({
      data: {
        value: 'diagnostic text',
        errorKind: 'model_stream_interrupted',
      },
    });
  });

  // 【補足】debugReason を持たない通常の debug ブロックは info のシステム行として表示する（ノイズ扱いしない）。
  it('converts debug blocks to system messages with info variant', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        id: 'dbg-1',
        kind: 'debug' as const,
        text: 'Session initialized',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);

    expect(messages).toEqual([
      {
        id: 'dbg-1',
        role: 'system',
        content: 'Session initialized',
        variant: 'info',
        timestamp: 1,
      },
    ]);
  });

  // 【補足】思考ブロックだけのときは thinking メッセージになる。
  it('creates thinking message for thought-only blocks', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'let me think about this', 1),
    ]);

    expect(messages).toEqual([
      {
        id: 't1',
        role: 'thinking',
        content: 'let me think about this',
        isStreaming: false,
        timestamp: 1,
      },
    ]);
  });

  // 【補足】入れ子のサブエージェント（Agent の中で起動された Agent）も parentToolCallId を辿って多段に入れ子にする。
  // 外側カード → subTools に内側 Agent → さらにその subTools に Read、という 3 階層になる。
  it('handles nested subagent via parentToolCallId', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('parent-start', 'parent-1', 'in_progress', 10, {
        title: 'Agent: outer',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      {
        id: 'child-start',
        kind: 'tool' as const,
        toolCallId: 'child-1',
        title: 'Agent: inner',
        status: 'in_progress',
        toolName: 'agent',
        preview: { kind: 'generic' as const },
        rawInput: { subagent_type: 'Explore' },
        parentToolCallId: 'parent-1',
        clientReceivedAt: 20,
        createdAt: 20,
        updatedAt: 20,
      },
      toolBlock('read-inner', 'read-1', 'completed', 30, {
        toolName: 'Read',
        title: 'Read file.ts',
        parentToolCallId: 'child-1',
      }),
      {
        id: 'child-end',
        kind: 'tool' as const,
        toolCallId: 'child-1',
        title: 'Agent: inner',
        status: 'completed',
        toolName: 'agent',
        preview: { kind: 'generic' as const },
        rawOutput: { type: 'task_execution' },
        parentToolCallId: 'parent-1',
        clientReceivedAt: 40,
        createdAt: 40,
        updatedAt: 40,
      },
      toolBlock('parent-end', 'parent-1', 'completed', 50, {
        title: 'Agent: outer',
        toolName: 'agent',
        rawOutput: { type: 'task_execution' },
      }),
    ]);

    expect(messages).toHaveLength(1);
    const parentTool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(parentTool?.callId).toBe('parent-1');
    expect(parentTool?.subTools).toHaveLength(1);
    const childTool = parentTool?.subTools?.[0];
    expect(childTool?.callId).toBe('child-1');
    expect(childTool?.subTools).toHaveLength(1);
    expect(childTool?.subTools?.[0]?.callId).toBe('read-1');
  });

  // 【補足】ユーザー発言を挟むと、アシスタント本文の結合状態（currentAssistantIdx 等）がリセットされる。
  it('user message resets assistant merge state', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'first', 1),
      textBlock('u1', 'user', 'question', 2),
      textBlock('a2', 'assistant', 'second', 3),
    ]);

    expect(messages).toEqual([
      {
        id: 'a1',
        role: 'assistant',
        content: 'first',
        isStreaming: false,
        timestamp: 1,
      },
      { id: 'u1', role: 'user', content: 'question', timestamp: 2 },
      {
        id: 'a2',
        role: 'assistant',
        content: 'second',
        isStreaming: false,
        timestamp: 3,
      },
    ]);
  });

  // 【補足】ツールが無くても、思考と本文は種類が違うので別メッセージになる。
  it('keeps thought and assistant as separate messages without tools', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('t1', 'thought', 'analyzing...', 1),
      textBlock('a1', 'assistant', 'here is my answer', 2),
    ]);

    expect(messages).toEqual([
      {
        id: 't1',
        role: 'thinking',
        content: 'analyzing...',
        isStreaming: false,
        timestamp: 1,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'here is my answer',
        isStreaming: false,
        timestamp: 2,
      },
    ]);
  });

  it('returns empty array for empty blocks', () => {
    const messages = transcriptBlocksToDaemonMessages([]);
    expect(messages).toEqual([]);
  });

  // 【補足】ツールと思考の間に空白だけのアシスタント断片（空白・改行・CRLF・タブ）が単独で来ても、
  // 空の吹き出しを作らず捨てる。%j は値を JSON 形式でテスト名に埋め込む書式。
  it.each([' ', '\n', '\r\n', '\t'])(
    'omits a standalone whitespace assistant between tools and thinking: %j',
    (whitespace) => {
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('tool-1', 'call-1', 'completed', 1),
        textBlock('blank', 'assistant', whitespace, 2, true),
        textBlock('thought', 'thought', 'Check the next file.', 3, true),
        toolBlock('tool-2', 'call-2', 'completed', 4),
      ]);

      expect(messages.map((message) => message.role)).toEqual([
        'tool_group',
        'thinking',
        'tool_group',
      ]);
    },
  );

  // 【補足】一方、既存の本文の途中に来る空白だけの断片（段落区切りの改行など）は捨てずに連結し、usage も保持する。
  it('preserves whitespace chunks within existing assistant prose and usage', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('first', 'assistant', 'First paragraph.', 1, true),
      textBlock('spacing', 'assistant', '\n\n', 2, true, {
        usage: { inputTokens: 10, outputTokens: 2 },
      }),
      textBlock('last', 'assistant', 'Second paragraph.\n', 3),
    ]);

    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: 'First paragraph.\n\nSecond paragraph.\n',
        usage: { inputTokens: 10, outputTokens: 2 },
      },
    ]);
  });

  // 【補足】サブエージェント実行中に届いたステータス行は、カードの中ではなくメイン会話にシステム行として出す。
  it('keeps status blocks in the main transcript while subagent is active', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: analyze',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      statusBlock('st1', 'Working on it...', 20),
      toolBlock('agent-end', 'agent-1', 'completed', 30, {
        title: 'Agent: analyze',
        toolName: 'agent',
        rawOutput: { type: 'task_execution' },
      }),
    ]);

    expect(messages).toHaveLength(2);
    const agentTool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agentTool?.subContent).toBeUndefined();
    expect(messages[1]).toMatchObject({
      id: 'st1',
      role: 'system',
      content: 'Working on it...',
      variant: 'info',
    });
  });

  // 【補足】ここからプロンプト中断（prompt_cancelled）。ラベル未指定時は英語の既定文言 'Request cancelled.' になる。
  it('renders prompt cancellation blocks as system messages', () => {
    const messages = transcriptBlocksToDaemonMessages([
      promptCancelledBlock('cancel-1', 20),
    ]);

    expect(messages).toEqual([
      {
        id: 'cancel-1',
        role: 'system',
        content: 'Request cancelled.',
        variant: 'info',
        source: 'prompt_cancelled',
        timestamp: 20,
      },
    ]);
  });

  // 【補足】中断までの経過時間（elapsedMs）を data に残し、描画側で「◯秒後に中断」と表示できるようにする。
  it('preserves cancellation duration for rendering', () => {
    const messages = transcriptBlocksToDaemonMessages([
      {
        ...promptCancelledBlock('cancel-1', 20),
        elapsedMs: 10999,
        promptId: 'p1',
      },
    ]);
    expect(messages[0]).toMatchObject({
      source: 'prompt_cancelled',
      data: { elapsedMs: 10999 },
    });
  });

  // 【補足】labels.promptCancelled を渡すと、その翻訳済み文言で表示する。
  it('renders localized prompt cancellation messages', () => {
    const messages = transcriptBlocksToDaemonMessages(
      [promptCancelledBlock('cancel-1', 20)],
      { labels: { promptCancelled: '请求已取消。' } },
    );

    expect(messages).toEqual([
      {
        id: 'cancel-1',
        role: 'system',
        content: '请求已取消。',
        variant: 'info',
        source: 'prompt_cancelled',
        timestamp: 20,
      },
    ]);
  });

  // 【補足】完了済みの Agent の後の本文は、カードに入らずメイン会話に置く。
  it('keeps assistant text after a completed agent in the main transcript', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1', 'call-1', 'completed', 10, {
        title: 'Agent: quick',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
        rawOutput: { type: 'task_execution' },
        updatedAt: 20,
      }),
      textBlock('a1', 'assistant', 'after agent', 25),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'call-1', status: 'completed' }],
    });
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'after agent',
    });
  });

  // 【補足】トップレベルのサブエージェントはそれぞれ兄弟の tool_group になる（入れ子にしない）。
  it('creates sibling tool groups for top-level subagents', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: first',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-2-start', 'agent-2', 'in_progress', 20, {
        title: 'Agent: second',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
    ]);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'agent-1' }],
    });
    expect(messages[1]).toMatchObject({
      role: 'tool_group',
      tools: [{ callId: 'agent-2' }],
    });
  });

  // 【補足】details も rawOutput も無いキャンセルでは、rawOutput を合成せず undefined のままにする。
  it('cancelled agent without details returns rawOutput as-is', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: working',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-end', 'agent-1', 'cancelled', 20, {
        title: 'Agent: working',
        toolName: 'agent',
        updatedAt: 25,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.status).toBe('completed');
    expect(tool?.endTime).toBe(25);
    expect(tool?.rawOutput).toBeUndefined();
  });

  // 【補足】キャンセル時に既存の rawOutput オブジェクトがあれば、スプレッドで中身を保ったまま status/reason を追加する。
  it('cancelled agent with existing rawOutput object spreads and adds status/reason', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: analyze',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-end', 'agent-1', 'cancelled', 20, {
        title: 'Agent: analyze',
        toolName: 'agent',
        rawOutput: { type: 'task_execution', subagentName: 'general-purpose' },
        details: 'User cancelled',
        updatedAt: 30,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.rawOutput).toEqual({
      type: 'task_execution',
      subagentName: 'general-purpose',
      status: 'cancelled',
      reason: 'User cancelled',
    });
  });

  // 【補足】ここから inferToolKind()（ツールの種類 kind をアイコン等のために推定する関数）の検証。
  // daemon が明示した toolKind がツール名からの推定より優先される。
  it('inferToolKind uses toolKind over toolName when both present', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, {
        toolName: 'bash',
        toolKind: 'search',
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.kind).toBe('search');
  });

  // 【補足】ツール名からの推定は完全一致のみ（'grep' / 'glob' は search、'mygrep' は部分一致なので推定しない）。
  it('inferToolKind uses exact match for grep and glob', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, { toolName: 'grep' }),
      toolBlock('t2', 'tc2', 'completed', 2, { toolName: 'glob' }),
      toolBlock('t3', 'tc3', 'completed', 3, { toolName: 'mygrep' }),
    ]);

    expect(messages).toHaveLength(1);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    expect(tools?.[0]?.kind).toBe('search');
    expect(tools?.[1]?.kind).toBe('search');
    expect(tools?.[2]?.kind).toBeUndefined();
  });

  // 【補足】キャンセル以外では、details（入力の要約）を結果の代わりに表示しない。
  it('does not fall back to input details as a non-cancelled tool result', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, {
        toolName: 'Read',
        rawOutput: undefined,
        details: 'some detail info',
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.rawOutput).toBeUndefined();
  });

  // 【補足】汎用ツールでは content のテキストを rawOutput に流用しない（content は別の描画経路で表示されるため、二重表示を防ぐ）。
  it('does not use content text as generic raw output', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, {
        toolName: 'custom_tool',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'rendered elsewhere' },
          },
        ] as DaemonToolTranscriptBlock['content'],
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.rawOutput).toBeUndefined();
    expect(tool?.content).toEqual([
      {
        type: 'content',
        content: { type: 'text', text: 'rendered elsewhere' },
      },
    ]);
  });

  // 【補足】subagentSessionReady（サブエージェントのセッションが閲覧可能になったか）は一度 true になったら、
  // 後のブロックが false / undefined を持ってきても true のまま維持する（表示のちらつき防止）。
  it.each([false, undefined])(
    'keeps merged readiness true when a later block supplies %s',
    (subagentSessionReady) => {
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('ready', 'agent-1', 'in_progress', 10, {
          toolName: 'agent',
          subagentSessionReady: true,
        }),
        toolBlock('later', 'agent-1', 'in_progress', 20, {
          toolName: 'agent',
          subagentSessionReady,
        }),
      ]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ callId: 'agent-1', subagentSessionReady: true }],
      });
      if (messages[0].role === 'tool_group')
        expect(messages[0].tools).toHaveLength(1);
    },
  );

  // 【補足】mergeToolCall()（同じ callId の更新ブロックを既存のツール呼び出しへ合成する関数）が、
  // 完了ブロックのタイトル・状態・終了時刻・executionMode（foreground/background）・rawOutput を反映することを確認する。
  it('mergeToolCall updates fields from completion block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: work',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      toolBlock('agent-end', 'agent-1', 'completed', 20, {
        title: 'Agent: work done',
        toolName: 'agent',
        rawOutput: {
          type: 'task_execution',
          executionMode: 'background',
          totalTokens: 500,
        },
        updatedAt: 25,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.title).toBe('Agent: work done');
    expect(tool?.status).toBe('completed');
    expect(tool?.endTime).toBe(25);
    expect(tool?.executionMode).toBe('background');
    expect(tool?.rawOutput).toEqual({
      type: 'task_execution',
      executionMode: 'background',
      totalTokens: 500,
    });
  });

  it('rejects an unknown executionMode literal from task_execution rawOutput', () => {
    // Only the two known literals may flow through as authoritative; any
    // other value (corrupted recording, future runtime mode) must fall back
    // to the compatibility heuristic instead of forcing a classification.
    // 日本語訳: 既知の 2 つのリテラル（'foreground' / 'background'）だけが正式な値として通ってよい。それ以外の値
    // （記録の破損や将来の実行モード）は分類を強制せず、互換性のためのヒューリスティック（推定ロジック）にフォールバックする。
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: work',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
        rawOutput: { type: 'task_execution', executionMode: 'detached' },
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.executionMode).toBeUndefined();
    expect(tool?.rawOutput).toEqual({
      type: 'task_execution',
      executionMode: 'detached',
    });
  });

  it('accepts the foreground executionMode literal over the frozen heuristic', () => {
    // Shaped as a downgraded nested agent's block in the child session's
    // transcript: top-level-shaped (no parentToolCallId) with an empty arg
    // object. Without the authoritative literal, the frozen compatibility
    // heuristic's defaultsToBackground branch would classify exactly this
    // block background and hide the inline result — the literal must win so
    // the downgrade direction stays pinned end-to-end.
    // 日本語訳: 子セッションのトランスクリプトに現れる「格下げされた入れ子エージェント」のブロックの形にしてある。
    // トップレベル風（parentToolCallId なし）で引数オブジェクトが空。正式なリテラルが無ければ、凍結された互換ヒューリスティックの
    // defaultsToBackground 分岐がまさにこのブロックを background と判定し、インラインの結果を隠してしまう。
    // 格下げの方向が端から端まで固定されるよう、リテラルが優先されねばならない。
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: work',
        toolName: 'agent',
        rawInput: {},
        rawOutput: { type: 'task_execution', executionMode: 'foreground' },
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool?.executionMode).toBe('foreground');
    expect(tool?.status).toBe('in_progress');
  });

  // 【補足】ここから「何を挟むと本文の結合が切れるか」の検証。エラー行を挟んだアシスタント本文は結合しない。
  it('does not merge assistant across error block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'analyzing...', 1),
      {
        id: 'err-1',
        kind: 'error' as const,
        text: 'Connection lost',
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
      textBlock('a2', 'assistant', 'recovered', 3),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'analyzing...',
    });
    expect(messages[1]).toMatchObject({
      role: 'system',
      content: 'Connection lost',
      variant: 'error',
    });
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: 'recovered',
    });
  });

  // 【補足】plan（作業計画）ステータスを挟んだ場合も結合しない。
  it('does not merge assistant across plan status block', () => {
    const plan = {
      sessionUpdate: 'plan',
      entries: [{ content: 'Step 1', status: 'in_progress' }],
    };
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'let me plan', 1),
      statusBlock('plan-1', `plan: ${JSON.stringify(plan)}`, 2),
      textBlock('a2', 'assistant', 'executing', 3),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'let me plan',
    });
    expect(messages[1]).toMatchObject({ role: 'plan' });
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: 'executing',
    });
  });

  // 【補足】システムのステータス行を挟んだ場合も結合しない。
  it('does not merge assistant across system status block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'working...', 1),
      statusBlock('st1', 'Model switched to opus', 2),
      textBlock('a2', 'assistant', 'continuing', 3),
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'working...',
    });
    expect(messages[1]).toMatchObject({
      role: 'system',
      content: 'Model switched to opus',
    });
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: 'continuing',
    });
  });

  // 【補足】ユーザーのシェル実行（! ls とその出力）を挟んだ場合も結合しない。
  it('does not merge assistant across standalone shell block', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('a1', 'assistant', 'before shell', 1),
      textBlock('u1', 'user', '! ls', 2),
      shellBlock('sh1', 'file.ts\n', 3),
      textBlock('a2', 'assistant', 'after shell', 4),
    ]);

    const assistantMsgs = messages.filter((m) => m.role === 'assistant');
    expect(assistantMsgs).toHaveLength(2);
    expect(assistantMsgs[0]).toMatchObject({ content: 'before shell' });
    expect(assistantMsgs[1]).toMatchObject({ content: 'after shell' });
  });

  // 【補足】失敗したサブエージェントも、それまでの子の本文を subContent に保持し、その後の親なし本文はメイン会話に戻る。
  it('failed subAgent keeps parented content and allows assistant to return to main thread', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-start', 'agent-1', 'in_progress', 10, {
        title: 'Agent: investigate',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
      }),
      textBlock('sub-a1', 'assistant', 'Looking into it', 15, false, {
        parentToolCallId: 'agent-1',
      }),
      toolBlock('agent-end', 'agent-1', 'failed', 20, {
        title: 'Agent: investigate',
        toolName: 'agent',
        rawOutput: { error: 'Context limit exceeded' },
        updatedAt: 25,
      }),
      textBlock('a1', 'assistant', 'The agent failed, let me try directly', 30),
    ]);

    expect(messages).toHaveLength(2);
    const agentTool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agentTool?.status).toBe('failed');
    expect(agentTool?.endTime).toBe(25);
    expect(agentTool?.subContent).toBe('Looking into it');
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'The agent failed, let me try directly',
    });
  });

  // 【補足】ツール状態の正規化: running → in_progress、pending はそのまま、failed はそのまま、
  // 綴り違いの 'canceled'（米綴り）も 'cancelled' と同様にキャンセル扱い（Agent なら completed 表示）になる。
  it('status mapping covers running, pending, failed, and canceled (alternate spelling)', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'running', 1, { toolName: 'Bash' }),
      toolBlock('t2', 'tc2', 'pending', 2, { toolName: 'Read' }),
      toolBlock('t3', 'tc3', 'failed', 3, { toolName: 'Edit' }),
      toolBlock('t4', 'tc4', 'canceled', 4, {
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
        updatedAt: 5,
      }),
    ]);

    // tc1-tc3 are adjacent regular tools and share one group; the trailing
    // subagent call stays in its own single-tool group.
    // 日本語訳: tc1〜tc3 は隣接する通常ツールなので 1 つのグループを共有する。末尾のサブエージェント呼び出しは単独のグループに残る。
    expect(messages).toHaveLength(2);
    const tools =
      messages[0].role === 'tool_group' ? messages[0].tools : undefined;
    const tool4 =
      messages[1].role === 'tool_group' ? messages[1].tools[0] : undefined;
    expect(tools?.[0]?.status).toBe('in_progress');
    expect(tools?.[1]?.status).toBe('pending');
    expect(tools?.[2]?.status).toBe('failed');
    expect(tool4?.status).toBe('completed');
    expect(tool4?.endTime).toBe(5);
  });

  // 【補足】リプレイで完了ブロックの後に届いた親付きブロックも、カードの中に入れ子のまま残す（メイン会話に漏らさない）。
  it('parented blocks after completed subAgent remain nested', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-1', 'call-1', 'completed', 10, {
        title: 'Agent: fast',
        toolName: 'agent',
        rawInput: { subagent_type: 'general-purpose' },
        rawOutput: { type: 'task_execution' },
        updatedAt: 30,
      }),
      textBlock('a1', 'assistant', 'inside agent', 25, false, {
        parentToolCallId: 'call-1',
      }),
      textBlock('a2', 'assistant', 'after agent', 35),
    ]);

    expect(messages).toHaveLength(2);
    const agentTool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agentTool?.subContent).toBe('inside agent');
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'after agent',
    });
  });

  // 【補足】サブエージェントの判定条件の検証。ツール名が 'task' のもの、または rawOutput.type が 'task_execution' のもの
  // （ツール名が独自の 'my_runner' でも）をサブエージェントとして扱い、子の本文・ツールを入れ子にする。
  it('identifies subAgent by toolName task and rawOutput.type task_execution', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('task-start', 'task-1', 'in_progress', 10, {
        title: 'Task: build',
        toolName: 'task',
      }),
      textBlock('sub-text', 'assistant', 'Building...', 15, false, {
        parentToolCallId: 'task-1',
      }),
      toolBlock('sub-tool', 'sub-tc', 'completed', 20, {
        toolName: 'Bash',
        parentToolCallId: 'task-1',
      }),
      toolBlock('task-end', 'task-1', 'completed', 30, {
        title: 'Task: build',
        toolName: 'task',
        rawOutput: { type: 'task_execution', result: 'Build passed' },
        updatedAt: 35,
      }),
    ]);

    expect(messages).toHaveLength(1);
    const taskTool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(taskTool?.toolName).toBe('task');
    expect(taskTool?.status).toBe('completed');
    expect(taskTool?.subContent).toBe('Building...');
    expect(taskTool?.subTools).toHaveLength(1);
    expect(taskTool?.subTools?.[0].callId).toBe('sub-tc');

    const taskExecByRawOutput = transcriptBlocksToDaemonMessages([
      toolBlock('exec-start', 'exec-1', 'in_progress', 10, {
        title: 'Custom Tool',
        toolName: 'my_runner',
        rawOutput: { type: 'task_execution' },
      }),
      textBlock('sub-text2', 'assistant', 'Running...', 15, false, {
        parentToolCallId: 'exec-1',
      }),
      toolBlock('exec-end', 'exec-1', 'completed', 20, {
        toolName: 'my_runner',
        rawOutput: { type: 'task_execution', result: 'done' },
        updatedAt: 25,
      }),
    ]);

    expect(taskExecByRawOutput).toHaveLength(1);
    const execTool =
      taskExecByRawOutput[0].role === 'tool_group'
        ? taskExecByRawOutput[0].tools[0]
        : undefined;
    expect(execTool?.subContent).toBe('Running...');
  });

  // 【補足】表示用ツール呼び出し（DaemonMessageToolCall）には content は渡すが、locations や preview は渡さない
  // （in 演算子でプロパティ自体が存在しないことまで確認している）。
  it('passes content but not locations or preview to DaemonMessageToolCall', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'tc1', 'completed', 1, {
        toolName: 'Edit',
        content: [
          {
            type: 'diff',
            path: '/path/file.ts',
            oldText: 'old',
            newText: 'new',
          },
        ] as DaemonToolTranscriptBlock['content'],
        locations: [{ file: '/path/file.ts', line: 10 }],
        preview: { kind: 'generic', summary: 'Edit file.ts' },
      }),
    ]);

    const tool =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(tool).toBeDefined();
    expect(tool?.callId).toBe('tc1');
    expect(tool?.content).toEqual([
      {
        type: 'diff',
        path: '/path/file.ts',
        oldText: 'old',
        newText: 'new',
      },
    ]);
    expect('locations' in tool!).toBe(false);
    expect('preview' in tool!).toBe(false);
  });

  // 【補足】権限要求由来の confirming 状態の Agent も（表示上は pending）、parentToolCallId で子ツールを入れ子にできる。
  it('Agent tool with confirming status (from permission_request) nests sub-tools via parentToolCallId', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-call-1', 'confirming', 100, {
        toolName: 'Agent',
        title: 'Query website',
        rawInput: {
          description: 'Query website',
          prompt: 'fetch data',
          subagent_type: 'Explore',
        },
      }),
      toolBlock('t2', 'sub-tool-1', 'completed', 200, {
        toolName: 'web_fetch',
        title: 'Fetch page',
        parentToolCallId: 'agent-call-1',
        rawOutput: 'page content',
      }),
      toolBlock('t3', 'sub-tool-2', 'in_progress', 300, {
        toolName: 'web_fetch',
        title: 'Fetch another page',
        parentToolCallId: 'agent-call-1',
      }),
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('tool_group');
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent).toBeDefined();
    expect(agent!.callId).toBe('agent-call-1');
    expect(agent!.toolName).toBe('Agent');
    expect(agent!.status).toBe('pending');
    expect(agent!.subTools).toHaveLength(2);
    expect(agent!.subTools![0].callId).toBe('sub-tool-1');
    expect(agent!.subTools![1].callId).toBe('sub-tool-2');
  });

  // 【補足】権限要求由来の並列 Agent 2 つが、それぞれ自分の子ツールだけを入れ子にする（取り違えない）。
  it('two parallel Agents from permission_request each nest their own sub-tools', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'confirming', 100, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      toolBlock('t2', 'agent-2', 'confirming', 100, {
        toolName: 'Agent',
        title: 'Agent B',
        rawInput: { subagent_type: 'Explore', prompt: 'b' },
      }),
      toolBlock('t3', 'sub-a1', 'completed', 200, {
        toolName: 'web_fetch',
        parentToolCallId: 'agent-1',
        rawOutput: 'data-a',
      }),
      toolBlock('t4', 'sub-b1', 'completed', 200, {
        toolName: 'web_fetch',
        parentToolCallId: 'agent-2',
        rawOutput: 'data-b',
      }),
    ]);

    expect(messages).toHaveLength(2);
    const agentA =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    const agentB =
      messages[1].role === 'tool_group' ? messages[1].tools[0] : undefined;
    expect(agentA!.callId).toBe('agent-1');
    expect(agentA!.subTools).toHaveLength(1);
    expect(agentA!.subTools![0].callId).toBe('sub-a1');
    expect(agentB!.callId).toBe('agent-2');
    expect(agentB!.subTools).toHaveLength(1);
    expect(agentB!.subTools![0].callId).toBe('sub-b1');
  });

  // 【補足】並列実行中のサブエージェントに対し、思考・本文も parentToolCallId に一致するカードへ振り分ける。
  it('nests parented text inside the matching parallel subagent', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'running', 100, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      toolBlock('t2', 'agent-2', 'running', 100, {
        toolName: 'Agent',
        title: 'Agent B',
        rawInput: { subagent_type: 'Security', prompt: 'b' },
      }),
      textBlock('th1', 'thought', 'A thinking. ', 150, false, {
        parentToolCallId: 'agent-1',
      }),
      textBlock('msg1', 'assistant', 'B answer. ', 160, false, {
        parentToolCallId: 'agent-2',
      }),
    ]);

    expect(messages).toHaveLength(2);
    const agentA =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    const agentB =
      messages[1].role === 'tool_group' ? messages[1].tools[0] : undefined;
    expect(agentA?.subContent).toBe('A thinking. ');
    expect(agentB?.subContent).toBe('B answer. ');
    expect(messages.find((message) => message.role === 'assistant')).toBe(
      undefined,
    );
  });

  // 【補足】失敗したサブエージェントでも、親付きのシェルツールは子ツールとして入れ子にする。
  it('nests parented shell tools inside the matching failed subagent', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('agent-failed', 'agent-1', 'failed', 100, {
        toolName: 'agent',
        title: 'Agent: review PR',
        rawOutput: { type: 'task_execution', result: 'failed' },
      }),
      toolBlock('shell-child', 'shell-1', 'completed', 110, {
        toolName: 'run_shell_command',
        title: 'Shell: git diff',
        rawInput: {
          command: 'git diff FETCH_HEAD...HEAD',
          description: '获取 PR diff',
        },
        rawOutput: 'No such file or directory',
        parentToolCallId: 'agent-1',
      }),
    ]);

    expect(messages).toHaveLength(1);
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent?.callId).toBe('agent-1');
    expect(agent?.subTools).toHaveLength(1);
    expect(agent?.subTools?.[0]).toMatchObject({
      callId: 'shell-1',
      toolName: 'run_shell_command',
      rawOutput: 'No such file or directory',
    });
  });

  // 【補足】完了更新の後に（リプレイで）遅れて届いた親付きの思考も、カードの subContent に入る。
  it('nests parented replay text after a completed subagent update', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'completed', 100, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
        rawOutput: { type: 'task_execution', result: 'done' },
        updatedAt: 120,
      }),
      textBlock('th1', 'thought', 'late parented thought', 150, false, {
        parentToolCallId: 'agent-1',
      }),
    ]);

    expect(messages).toHaveLength(1);
    const agent =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    expect(agent?.subContent).toBe('late parented thought');
  });

  // 【補足】並列サブエージェント実行中でも、親なしの思考はメイン会話に置き、どのカードにも入れない。
  it('keeps unparented thought text in the main transcript', () => {
    const messages = transcriptBlocksToDaemonMessages([
      toolBlock('t1', 'agent-1', 'running', 100, {
        toolName: 'Agent',
        title: 'Agent A',
        rawInput: { subagent_type: 'Explore', prompt: 'a' },
      }),
      toolBlock('t2', 'agent-2', 'running', 100, {
        toolName: 'Agent',
        title: 'Agent B',
        rawInput: { subagent_type: 'Security', prompt: 'b' },
      }),
      textBlock('th1', 'thought', 'I need to review the PR diff.', 150),
    ]);

    expect(messages).toHaveLength(3);
    const thinking = messages.find((message) => message.role === 'thinking');
    expect(thinking).toMatchObject({
      content: 'I need to review the PR diff.',
    });
    const agentA =
      messages[0].role === 'tool_group' ? messages[0].tools[0] : undefined;
    const agentB =
      messages[1].role === 'tool_group' ? messages[1].tools[0] : undefined;
    expect(agentA!.subContent).toBeUndefined();
    expect(agentB!.subContent).toBeUndefined();
  });
});

// 【補足】リプレイ（履歴再生）時の「どのエージェントが実行したか」（agent: 実行者のエージェントパス）の引き継ぎを検証する。
// firstTool() は変換結果から最初のツール呼び出しを取り出す小さなヘルパー。
describe('replayed agent identity', () => {
  function firstTool(blocks: DaemonTranscriptBlock[]) {
    return transcriptBlocksToDaemonMessages(blocks).find(
      (message) => message.role === 'tool_group',
    )?.tools[0];
  }

  // 【補足】ブロックに agent（実行者の情報）があれば、その agentName をツールの agentPath として採用する。
  it('adopts the block agent path for a replayed Agent result', () => {
    const tool = firstTool([
      toolBlock('agent', 'agent-1', 'completed', 1_000, {
        toolName: 'Agent',
        agent: {
          agentName: '/root/general-purpose',
          depth: 1,
          kind: 'subagent',
        },
      }),
    ]);
    expect(tool?.agentPath).toBe('/root/general-purpose');
  });

  // 【補足】リプレイに実行者情報が無ければ agentPath は付けない（推測で埋めない）。
  it('stays unattributed when the replay carried no identity', () => {
    const tool = firstTool([
      toolBlock('agent', 'agent-1', 'completed', 1_000, {
        toolName: 'Agent',
      }),
    ]);
    expect(tool?.agentPath).toBeUndefined();
  });
});

// 【補足】実行中のサブエージェントを、セッションを開き直して（リプレイで）表示したときの開始時刻の検証。
// クライアントの受信時刻は開き直した時刻になってしまうため、実行中の Agent では daemon の開始時刻（serverTimestamp）を使う。
// そうしないと経過時間の表示が「開き直した時点から」にリセットされてしまう。
describe('running subagent replay start time', () => {
  function firstTool(blocks: DaemonTranscriptBlock[]) {
    return transcriptBlocksToDaemonMessages(blocks).find(
      (message) => message.role === 'tool_group',
    )?.tools[0];
  }

  // 【補足】受信時刻（10000/20000）がいつであっても、開始時刻は daemon の 1000 になる。
  it.each([10_000, 20_000])(
    'keeps the server start when reopened at %s',
    (receivedAt) => {
      const tool = firstTool([
        toolBlock('agent', 'agent-1', 'in_progress', receivedAt, {
          toolName: 'Agent',
          serverTimestamp: 1_000,
        }),
      ]);
      expect(tool?.startTime).toBe(1_000);
    },
  );

  // 【補足】一方、完了/失敗済みの Agent・Agent 以外のツール・serverTimestamp が無い場合は、従来どおり createdAt（10000）を使う。
  it.each([
    ['Agent', 'completed', 1_000],
    ['Agent', 'failed', 1_000],
    ['Read', 'in_progress', 1_000],
    ['Agent', 'in_progress', undefined],
  ])(
    'preserves existing timing for %s/%s/%s',
    (toolName, status, serverTimestamp) => {
      const tool = firstTool([
        toolBlock('tool', 'tool-1', status, 10_000, {
          toolName,
          serverTimestamp,
        }),
      ]);
      expect(tool?.startTime).toBe(10_000);
    },
  );
});

// 【補足】権限要求ブロックと本物の Agent ツールブロックを統合するとき、実行中の経過時間（running clock）と矛盾しないことを検証する。
// 3 通りの並び（権限要求のみ / 権限要求→本物 / 本物→権限要求）それぞれで:
//   - 終了済み（拒否などで endTime がある）なら、終了時刻は権限要求の解決時刻（updatedAt=11000）、開始時刻は先頭ブロックの createdAt
//   - 実行中なら、開始時刻は本物のブロックの serverTimestamp（2000）、本物が無ければ権限要求の serverTimestamp（1000）
it.each(['selected:allow', 'selected:cancel'])(
  'keeps permission merging compatible with the running clock (%s)',
  (resolved) => {
    const permission: DaemonTranscriptBlock = {
      id: 'permission',
      kind: 'permission',
      requestId: 'req',
      sessionId: 'session',
      title: 'Agent',
      options: [],
      preview: { kind: 'generic' },
      resolved,
      toolCall: {
        toolCallId: 'agent-1',
        rawInput: { subagent_type: 'general-purpose' },
      },
      serverTimestamp: 1_000,
      clientReceivedAt: 10_000,
      createdAt: 10_000,
      updatedAt: 11_000,
    };
    const real = toolBlock('real', 'agent-1', 'in_progress', 12_000, {
      toolName: 'Agent',
      serverTimestamp: 2_000,
    });
    for (const blocks of [
      [permission],
      [permission, real],
      [real, permission],
    ]) {
      const tool = transcriptBlocksToDaemonMessages(blocks).find(
        (message) => message.role === 'tool_group',
      )?.tools[0];
      if (tool?.endTime !== undefined) {
        expect(tool.endTime).toBe(11_000);
        expect(tool.startTime).toBe(blocks[0].createdAt);
      } else {
        expect(tool?.startTime).toBe(blocks.includes(real) ? 2_000 : 1_000);
      }
    }
  },
);

// 【補足】subagentSessionReady（false / true / undefined）が、安全投影の有無にかかわらずそのまま表示用データへ渡ること。
it.each([true, false])(
  'preserves subagent readiness with safeToolProjection=%s',
  (safeToolProjection) => {
    for (const subagentSessionReady of [false, true, undefined]) {
      const messages = transcriptBlocksToDaemonMessages(
        [
          toolBlock('agent', 'agent-1', 'running', 1, {
            toolName: 'agent',
            subagentSessionReady,
          }),
        ],
        { safeToolProjection },
      );
      expect(messages).toMatchObject([
        { role: 'tool_group', tools: [{ subagentSessionReady }] },
      ]);
    }
  },
);

// 【補足】バックグラウンド実行（バックグラウンドタスク完了後に、メインエージェントが自動で始めるターン）の識別の検証グループ。
// backgroundTurn は「どのバックグラウンドタスクの結果を処理する自動ターンか」を示す情報で、
// turnId（自動ターンの ID）・taskId・toolUseId（起動元ツール呼び出し）・sourceTurnId（起動したユーザーターン）などを持つ。
// 自動ターンの開始位置には「結果の目印（result marker）」となるシステム行（ID は 'background-turn:<turnId>'）が置かれる。
describe('background execution identity', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    toolUseId: 'tool-1',
    sourceTurnId: 'user-1',
    label: 'Explore',
    startedAt: 10,
  };
  // 【補足】自動ターンの開始ブロック（background_notification_turn_started）が明示されていてもいなくても、
  // 目印のシステム行が 1 つ作られ、その後の自動返信・途中の差し込み入力・追加返信が順に並ぶことを確認する。
  // 直前のユーザーの別の質問とその返信（promptId: user-2）とは混ざらない。
  it.each([true, false])(
    'retains a result marker and main replies (explicit start: %s)',
    (withStart) => {
      const meta = {
        backgroundTurn,
        source: 'background_notification_response',
      };
      const messages = transcriptBlocksToDaemonMessages([
        textBlock('user', 'user', 'Another question', 1, false, {
          promptId: 'user-2',
        }),
        textBlock('answer', 'assistant', 'User answer', 2, false, {
          promptId: 'user-2',
        }),
        ...(withStart
          ? [
              textBlock('start', 'assistant', 'Continue', 10, false, {
                meta: {
                  ...meta,
                  source: 'background_notification_turn_started',
                  qwenDiscreteMessage: true,
                },
              }),
            ]
          : []),
        textBlock('auto-answer', 'assistant', 'Background answer', 11, false, {
          meta,
        }),
        textBlock('steering', 'user', 'Please verify', 12, false, {
          meta: { ...meta, source: 'mid_turn_message_injected' },
        }),
        textBlock('auto-followup', 'assistant', 'Verified', 13, false, {
          meta,
        }),
      ]);
      expect(messages.map((message) => message.role)).toEqual([
        'user',
        'assistant',
        'system',
        'assistant',
        'system',
        'assistant',
      ]);
      expect(messages[2]).toMatchObject({
        id: 'background-turn:auto-1',
        source: 'background_notification_turn_started',
        backgroundTurn,
        timestamp: 10,
      });
      expect(messages[3]).toMatchObject({
        content: 'Background answer',
      });
      expect(messages[4]).toMatchObject({
        source: 'mid_turn_message_injected',
      });
      expect(messages[5]).toMatchObject({
        content: 'Verified',
      });
    },
  );
  // 【補足】タスク完了（completed/failed/cancelled）時の表示の 2 段階を検証する。
  //   1. 完了通知だけの時点: ツールカードに終了時刻が付き、backgroundResultPending=true（結果はまだメインエージェント未処理）
  //   2. 自動ターンが始まり通知が消費された後: backgroundResultPending=false、目印のシステム行が 1 つ（data に状態）、
  //      生の通知（Raw notification）は表示せず、メインエージェントの要約返信が続く
  it.each(['completed', 'failed', 'cancelled'])(
    'shows one result marker with %s status and preserves the main reply',
    (status) => {
      const task = {
        taskId: 'task-1',
        toolUseId: 'tool-1',
        kind: 'agent',
        status,
      };
      const source = toolBlock('source', 'tool-1', 'completed', 1, {
        toolName: 'agent',
        background: true,
        preview: {
          kind: 'subagent_delegation',
          agentName: 'Explore',
          task: 'Search',
        },
      });
      const completed = textBlock(
        'completed',
        'assistant',
        'Task done',
        5,
        false,
        {
          meta: {
            source: 'background_task_completed',
            qwenDiscreteMessage: true,
            backgroundTask: task,
          },
        },
      );
      const pending = transcriptBlocksToDaemonMessages([source, completed]);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ endTime: 5 }],
      });
      expect(
        pending[0].role === 'tool_group' &&
          pending[0].tools[0].backgroundResultPending,
      ).toBe(true);
      const messages = transcriptBlocksToDaemonMessages([
        source,
        completed,
        textBlock('start', 'assistant', 'Continue', 10, false, {
          meta: {
            source: 'background_notification_turn_started',
            backgroundTurn,
          },
        }),
        textBlock('consumed', 'assistant', 'Raw notification', 11, false, {
          meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTurn,
            backgroundTask: task,
          },
        }),
        textBlock('answer', 'assistant', 'Main agent summary', 12, false, {
          backgroundTurn,
        }),
      ]);
      expect(messages.map((message) => message.role)).toEqual([
        'tool_group',
        'system',
        'assistant',
      ]);
      expect(
        messages[0].role === 'tool_group' &&
          messages[0].tools[0].backgroundResultPending,
      ).toBe(false);
      expect(messages[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ endTime: 5 }],
      });
      expect(messages[1]).toMatchObject({
        source: 'background_notification_turn_started',
        data: { backgroundTask: { status } },
      });
      expect(messages[2]).toMatchObject({
        content: 'Main agent summary',
      });
    },
  );
  // 【補足】返信元のセッション情報（fromSession）を、完了ブロック・通知ブロックのどちらからでも読み取り目印に載せること。
  // どちらにも無い（none）場合は付けない。
  it.each(['completion', 'notification', 'none'])(
    'reads the replying session from %s metadata',
    (source) => {
      const fromSession = { sessionId: 'kid', workspaceCwd: '/w/b' };
      const task = {
        taskId: 'task-1',
        kind: source === 'none' ? 'shell' : 'agent',
        status: 'completed',
        ...(source === 'none' ? {} : { fromSession }),
      };
      const turn = { ...backgroundTurn, toolUseId: undefined };
      const messages = transcriptBlocksToDaemonMessages([
        ...(source !== 'notification'
          ? [
              textBlock(
                'completed',
                'assistant',
                'Task mentioned [a session](qwen-session://other%id).',
                5,
                false,
                {
                  meta: {
                    source: 'background_task_completed',
                    qwenDiscreteMessage: true,
                    backgroundTask: task,
                  },
                },
              ),
            ]
          : []),
        textBlock('start', 'assistant', 'Continue', 10, false, {
          meta: {
            source: 'background_notification_turn_started',
            backgroundTurn: turn,
          },
        }),
        ...(source === 'notification'
          ? [
              textBlock('notice', 'assistant', 'Task notified', 11, false, {
                meta: {
                  source: 'background_notification',
                  qwenDiscreteMessage: true,
                  backgroundTurn: turn,
                  backgroundTask: task,
                },
              }),
            ]
          : []),
        textBlock('answer', 'assistant', 'It said MARIGOLD.', 12, false, {
          backgroundTurn: turn,
        }),
      ]);
      const marker = messages.find(
        (message) => message.source === 'background_notification_turn_started',
      );
      expect(
        (marker?.data as { backgroundTask?: { fromSession?: unknown } })
          ?.backgroundTask?.fromSession,
      ).toEqual(source === 'none' ? undefined : fromSession);
    },
  );
  // 【補足】永続化された（履歴に保存された）daemon の通知が、完了ステータスや自動返信より先に並んでいる場合も整合を取る。
  // 自動ターンのツール呼び出しが返信より先に来る（toolFirst=true）ケースも含める。
  // expect.soft は失敗してもテストを止めずに残りの検証を続ける（複数の失敗をまとめて報告する）vitest の機能。
  it.each([false, true])(
    'reconciles a persisted daemon notification before completion and automatic reply (tool first: %s)',
    (toolFirst) => {
      const task = {
        taskId: 'task-1',
        toolUseId: 'tool-1',
        kind: 'agent',
        status: 'completed',
      };
      const messages = transcriptBlocksToDaemonMessages([
        toolBlock('source', 'tool-1', 'completed', 1, {
          toolName: 'agent',
          background: true,
        }),
        textBlock('persisted-notification', 'user', 'Task done', 4, false, {
          meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: task,
          },
        }),
        statusBlock('completed', 'Task done', 5, {
          source: 'background_task_completed',
          data: task,
        }),
        ...(toolFirst
          ? [
              {
                ...toolBlock('automatic-tool', 'read-1', 'completed', 11, {
                  toolName: 'read_file',
                }),
                backgroundTurn,
              },
            ]
          : []),
        textBlock('answer', 'assistant', 'Main agent summary', 12, false, {
          backgroundTurn,
        }),
      ]);
      expect
        .soft(messages.map((message) => message.role))
        .toEqual([
          'tool_group',
          'system',
          ...(toolFirst ? ['tool_group'] : []),
          'assistant',
        ]);
      expect.soft(messages[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ backgroundResultPending: false }],
      });
      const marker = messages.find(
        (message) =>
          message.role === 'system' &&
          message.source === 'background_notification_turn_started',
      );
      expect.soft(marker).toMatchObject({
        data: { backgroundTask: { status: 'completed' } },
      });
      expect(messages.at(-1)).toMatchObject({
        role: 'assistant',
        content: 'Main agent summary',
      });
    },
  );
  // 【補足】promptId（実行/ターンの識別子）が異なる隣り合う返信は結合しない。
  it('does not merge neighboring replies from different executions', () => {
    expect(
      transcriptBlocksToDaemonMessages([
        textBlock('first', 'assistant', 'First', 1, false, { promptId: 'one' }),
        textBlock('second', 'assistant', 'Second', 2, false, {
          promptId: 'two',
        }),
      ]).map((message) => ('content' in message ? message.content : '')),
    ).toEqual(['First', 'Second']);
  });
  // 【補足】完了通知が未消費の間は「処理待ち（awaitingProcessing: true）」のシステム行として表示し、自動ターンの目印は作らない。
  // 通知が消費された（background_notification が届いた）時点で、完了行も通知行も表示から消える（結果は空配列）。
  it('shows completion before consumption without starting an automatic group', () => {
    const completed = textBlock(
      'completed',
      'assistant',
      'Explore done',
      5,
      false,
      {
        meta: {
          source: 'background_task_completed',
          qwenDiscreteMessage: true,
          backgroundTask: {
            taskId: 'task-1',
            kind: 'agent',
            status: 'completed',
            toolUseId: 'tool-1',
          },
        },
      },
    );
    expect(transcriptBlocksToDaemonMessages([completed])).toMatchObject([
      {
        role: 'system',
        source: 'background_task_completed',
        data: { awaitingProcessing: true },
      },
    ]);
    const consumed = textBlock(
      'consumed',
      'assistant',
      'Result received',
      8,
      false,
      {
        meta: {
          source: 'background_notification',
          backgroundTask: { taskId: 'task-1' },
        },
      },
    );
    expect(transcriptBlocksToDaemonMessages([completed, consumed])).toEqual([]);
  });
});

// 【補足】ここから describe の外に置かれたバックグラウンド実行関連の追加ケース。
// 自動ターン（backgroundTurn 付き）の最初のブロックがツール呼び出しでも、その前に結果の目印（システム行）を復元して挿入する。
it('restores a background result marker before its first tool', () => {
  const backgroundTurn = {
    turnId: 'auto-1',
    taskId: 'task-1',
    kind: 'agent' as const,
    startedAt: 100,
  };
  const messages = transcriptBlocksToDaemonMessages([
    textBlock('user', 'user', 'New question', 1),
    { ...toolBlock('tool', 'read-1', 'completed', 101), backgroundTurn },
  ]);
  expect(messages.map((message) => message.role)).toEqual([
    'user',
    'system',
    'tool_group',
  ]);
  expect(messages[1]).toMatchObject({
    source: 'background_notification_turn_started',
    backgroundTurn,
  });
  expect(messages[2]).toMatchObject({ role: 'tool_group' });
});

// 【補足】同じ taskId のタスクが再実行された場合、前回の実行に対する「消費済み」通知で今回の完了を消費済み扱いにしない。
// 並び順（消費→完了）なら今回の完了は処理待ち（awaitingProcessing: true）のまま、（完了→消費）なら消費済みで非表示になる。
it('does not mark a restarted task completion consumed by its previous run', () => {
  const backgroundTask = {
    taskId: 'reused-task',
    kind: 'agent',
    status: 'completed',
  };
  const completed = textBlock(
    'completed',
    'assistant',
    'Finished again',
    3,
    false,
    { meta: { source: 'background_task_completed', backgroundTask } },
  );
  const consumed = textBlock(
    'consumed',
    'assistant',
    'Previous result received',
    2,
    false,
    { meta: { source: 'background_notification', backgroundTask } },
  );
  expect(
    transcriptBlocksToDaemonMessages([consumed, completed])[1],
  ).toMatchObject({ data: { awaitingProcessing: true } });
  expect(transcriptBlocksToDaemonMessages([completed, consumed])).toEqual([]);
});

// 【補足】同じ taskId で古い実行（old-execution）がまだ出力している最中に新しい結果が届いた場合:
//   1. 古い実行の出力が新しい結果を消費済みにしたり、目印のラベル（状態）を書き換えたりしない
//   2. 新しい結果は処理待ちのまま表示され、専用の消費通知が届いて初めて消える
//   3. 最初の目印は最初のタスク（completed）の情報を保ち続ける
it('does not let old execution output consume or relabel a newer result for the same task', () => {
  const backgroundTurn = {
    turnId: 'old-execution',
    taskId: 'same-task',
    kind: 'agent' as const,
    startedAt: 2,
  };
  const firstTask = { taskId: 'same-task', kind: 'agent', status: 'completed' };
  const secondTask = { ...firstTask, status: 'failed' };
  const first = textBlock('first', 'assistant', 'First done', 1, false, {
    meta: { source: 'background_task_completed', backgroundTask: firstTask },
  });
  const start = textBlock('start', 'assistant', 'Start', 2, false, {
    backgroundTurn,
    meta: { source: 'background_notification_turn_started', backgroundTurn },
  });
  const second = textBlock('second', 'assistant', 'Second done', 3, false, {
    meta: { source: 'background_task_completed', backgroundTask: secondTask },
  });
  const oldOutput = textBlock(
    'old-output',
    'assistant',
    'Still processing first',
    4,
    true,
    { backgroundTurn },
  );
  const messages = transcriptBlocksToDaemonMessages([
    first,
    start,
    second,
    oldOutput,
  ]);
  expect(messages[0]).toMatchObject({ data: { backgroundTask: firstTask } });
  expect(messages[1]).toMatchObject({
    source: 'background_task_completed',
    data: { ...secondTask, awaitingProcessing: true },
  });
  const consumed = textBlock(
    'consumed-second',
    'assistant',
    'Received second',
    5,
    false,
    {
      meta: { source: 'background_notification', backgroundTask: secondTask },
    },
  );
  const after = transcriptBlocksToDaemonMessages([
    first,
    start,
    second,
    oldOutput,
    consumed,
  ]);
  expect(
    after.some(
      (message) =>
        message.role === 'system' &&
        message.source === 'background_task_completed',
    ),
  ).toBe(false);
  expect(after[0]).toMatchObject({ data: { backgroundTask: firstTask } });
});

// 【補足】daemon が付けた promptId（どのユーザープロンプトのターンか）が、変換後のメッセージに引き継がれることを検証する。
// 巻き戻しや再送など、ターン単位の操作でメッセージを特定するために使われる。
describe('transcript message prompt ids', () => {
  it('carries the daemon-stamped prompt id onto the messages it built', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('user-1', 'user', 'hello', 1000, false, {
        promptId: 'prompt-1',
      }),
      textBlock('assistant-2', 'assistant', 'hi', 1100),
      textBlock('user-3', 'user', 'again', 2000, false, {
        promptId: 'prompt-2',
      }),
      textBlock('assistant-4', 'assistant', 'sure', 2100, false, {
        promptId: 'prompt-2',
      }),
    ]);
    const promptIdOf = (id: string) =>
      messages.find((message) => message.id === id)?.promptId;

    // A replayed turn stamps the prompt's own block; a live turn may stamp the
    // answer instead. Both carry the same value.
    // 日本語訳: リプレイされたターンではプロンプト自身のブロックに刻印され、ライブのターンでは回答側に刻印されることがある。
    // どちらも同じ値を持つ。
    expect(promptIdOf('user-1')).toBe('prompt-1');
    expect(promptIdOf('assistant-4')).toBe('prompt-2');
    // A block without a stamp must not have one invented for it.
    // 日本語訳: 刻印の無いブロックに対して promptId を勝手に作り出してはならない。
    expect(promptIdOf('assistant-2')).toBeUndefined();
  });
});

describe('assistantBlockRendersAsSystemNotice', () => {
  // The predicate the settlement guard and the turn-notification scanner
  // consult instead of each keeping a `meta.source` list, so a notice source
  // added to the renderer reaches both without editing either. The compression
  // rows are the case a list cannot express: their `meta.source` stays
  // `slash_command` and the renderer decides from the payload keys (#12141).
  // 日本語訳: 確定（settlement）ガードとターン通知スキャナーは、それぞれ `meta.source` の一覧を持つ代わりにこの判定関数を参照する。
  // そのため描画側に追加された通知の source は、どちらも編集せずに両方へ反映される。圧縮の行は一覧では表現できないケースで、
  // `meta.source` は `slash_command` のままで、描画側がペイロードのキーから判断する（#12141）。
  // 【補足】assistantBlockRendersAsSystemNotice() は「このアシスタントブロックはモデルの返信ではなくシステム通知として描画されるか」を返す。
  // cases は [ラベル, ブロックの上書き内容, 期待値] のタプル配列で、下の for 文で 1 件ずつ it を生成する（it.each の代わり）。
  const cases: Array<[string, Partial<DaemonTextTranscriptBlock>, boolean]> = [
    [
      'a background notification',
      { meta: { source: 'background_notification' } },
      true,
    ],
    [
      'a vision bridge notice',
      { meta: { source: 'vision_bridge_notice' } },
      true,
    ],
    [
      'a compression result',
      {
        meta: {
          source: 'slash_command',
          contextCompression: {
            phase: 'done',
            originalTokenCount: 2123,
            newTokenCount: 58,
          },
        },
      },
      true,
    ],
    [
      'a compression invocation note',
      {
        meta: {
          source: 'slash_command',
          contextCompressionNotice: {
            phase: 'notice',
            instructionsLimit: 2000,
          },
        },
      },
      true,
    ],
    // An unreadable payload means this client and the daemon disagree on the
    // schema, and the renderer lets the block's own text through as an answer.
    // 日本語訳: 読めないペイロードは、このクライアントと daemon のスキーマが食い違っていることを意味し、
    // 描画側はブロック自身のテキストを返信として表示する。だから通知扱いにはしない（false）。
    [
      'a compression payload this client cannot read',
      {
        meta: {
          source: 'slash_command',
          contextCompression: { phase: 'done' },
        },
      },
      false,
    ],
    ['a plain answer', {}, false],
    [
      'another slash command answer',
      { meta: { source: 'slash_command' } },
      false,
    ],
  ];

  for (const [label, overrides, expected] of cases) {
    it(`reports ${label}`, () => {
      expect(
        assistantBlockRendersAsSystemNotice(
          textBlock('b-1', 'assistant', 'text', 1, false, overrides),
        ),
      ).toBe(expected);
    });
  }

  // 【補足】アシスタント以外の種類（user）のブロックは常に通知ではない。
  it('reports a block of another kind as no notice', () => {
    expect(
      assistantBlockRendersAsSystemNotice(textBlock('u-1', 'user', 'hi', 1)),
    ).toBe(false);
  });
});

// 【補足】汎用ラッパー（ツール名 'tool_call' で、実際のツール名と引数を rawInput.name / arguments に包んだ形）を、
// 実イベントから reducer を通して変換したとき、本当のツール名（MCP ツール名）と引数で表示されることを確認する。
it('projects generic tool wrappers into real names and arguments in chat messages', () => {
  const state = reduceDaemonTranscriptEvents(
    createDaemonTranscriptState(),
    normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'tool_call',
        toolCallId: 'wrapped',
        status: 'completed',
        rawInput: {
          name: 'mcp__server__lookup',
          arguments: { query: 'value' },
        },
        _meta: { toolName: 'tool_call' },
      },
    }),
  );
  const message = transcriptBlocksToDaemonMessages(state.blocks).find(
    (message) => message.role === 'tool_group',
  );
  expect(message?.role === 'tool_group' && message.tools[0]).toMatchObject({
    toolName: 'mcp__server__lookup',
    title: 'mcp__server__lookup',
    args: { query: 'value' },
  });
});

// 【補足】セッションエージェント（セッションに参加する別のエージェント。例: reviewer）のメッセージ表示の検証グループ。
// update() は session_update イベントを SDK で正規化するヘルパー、author は発言者エージェントの情報。
describe('session agent messages', () => {
  const update = (update: Record<string, unknown>) =>
    normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: { update },
    });
  const author = {
    agentId: 'agent-1',
    name: 'reviewer',
    color: '#ff8800',
    program: 'claude',
  };

  // 【補足】エージェントの返信（source: agent_message）は、前後のメインアシスタント本文と結合せず独立したメッセージにし、
  // author（名前・色）と agentMessage（実行 ID・状態・手順・トークン数）を付ける。メインの本文には付けない。
  it('renders an agent reply as its own authored message, apart from the main assistant text around it', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Main answer.' },
        }),
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Looks good to me.' },
          _meta: {
            source: 'agent_message',
            qwenDiscreteMessage: true,
            qwenTranscript: { segmentId: 'agent:run-1' },
            qwenAgentMessage: {
              kind: 'agent_message',
              author,
              runId: 'run-1',
              status: 'completed',
              steps: [{ id: 's1', title: 'Read: a.ts', status: 'completed' }],
              totalTokens: 1234,
            },
          },
        }),
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Main follow-up.' },
        }),
      ].flat(),
    );
    const assistants = transcriptBlocksToDaemonMessages(state.blocks).filter(
      (message) => message.role === 'assistant',
    );
    expect(assistants.map((message) => message.content)).toEqual([
      'Main answer.',
      'Looks good to me.',
      'Main follow-up.',
    ]);
    expect(assistants[1]).toMatchObject({
      author: { name: 'reviewer', color: '#ff8800' },
      agentMessage: {
        kind: 'agent_message',
        runId: 'run-1',
        status: 'completed',
        totalTokens: 1234,
        steps: [{ id: 's1', title: 'Read: a.ts', status: 'completed' }],
      },
    });
    expect(assistants[0]).not.toHaveProperty('author');
    expect(assistants[2]).not.toHaveProperty('author');
    expect(assistants[2]).not.toHaveProperty('agentMessage');
  });

  // 【補足】本文が空でも、失敗（offline 等）したエージェント返信は捨てずに残し、状態とエラーを表示できるようにする。
  it('keeps a failed agent reply with no text, so its status still shows', () => {
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('agent-block', 'assistant', '', 1, false, {
        segmentId: 'agent:run-2',
        meta: {
          source: 'agent_message',
          qwenDiscreteMessage: true,
          qwenAgentMessage: {
            kind: 'agent_message',
            author,
            runId: 'run-2',
            status: 'offline',
            error: 'runtime went away',
          },
        },
      }),
    ]);
    expect(messages).toEqual([
      expect.objectContaining({
        id: 'agent-block',
        role: 'assistant',
        content: '',
        author: { name: 'reviewer', color: '#ff8800' },
        agentMessage: expect.objectContaining({
          status: 'offline',
          error: 'runtime went away',
        }),
      }),
    ]);
  });

  // 【補足】ユーザーによる @メンション（agent_mention）は通常のユーザーメッセージとして表示し、author は付けない。
  it('renders an @-mention as an ordinary user message', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        update({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '@reviewer please check' },
          _meta: {
            source: 'agent_mention',
            qwenDiscreteMessage: true,
            qwenAgentMessage: {
              kind: 'agent_mention',
              mentionedAgentIds: ['agent-1'],
            },
          },
        }),
      ].flat(),
    );
    const [message] = transcriptBlocksToDaemonMessages(state.blocks);
    expect(message).toMatchObject({
      role: 'user',
      content: '@reviewer please check',
      source: 'agent_mention',
      agentMessage: { kind: 'agent_mention', mentionedAgentIds: ['agent-1'] },
    });
    expect(message).not.toHaveProperty('author');
  });

  // 【補足】エージェント自身がセッションへ投稿したメンションには author を付け、誰の投稿かを表示する。
  it('names the agent on a post an agent made into the session', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      [
        update({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: '@writer your turn' },
          _meta: {
            source: 'agent_mention',
            qwenDiscreteMessage: true,
            qwenAgentMessage: {
              kind: 'agent_mention',
              author,
              mentionedAgentIds: ['agent-2'],
            },
          },
        }),
      ].flat(),
    );
    const [message] = transcriptBlocksToDaemonMessages(state.blocks);
    expect(message).toMatchObject({
      role: 'user',
      author: { name: 'reviewer', color: '#ff8800' },
    });
  });

  it("names the agent from an exported block's author, which carries no meta", () => {
    // The export document strips `meta` and keeps the agent as `author`.
    // 日本語訳: エクスポート文書は `meta` を取り除き、エージェントを `author` として保持する。
    // 【補足】そのため meta が無くても author からエージェントを判定し、user なら agent_mention、assistant なら agent_message として扱う。
    const exported = (
      id: string,
      kind: 'user' | 'assistant',
      text: string,
      author?: { name: string },
    ) =>
      ({
        id,
        kind,
        text,
        clientReceivedAt: 0,
        createdAt: 0,
        updatedAt: 0,
        streaming: false,
        ...(author ? { author } : {}),
      }) as unknown as DaemonTranscriptBlock;
    const messages = transcriptBlocksToDaemonMessages([
      exported('u1', 'user', '@claude-B check', { name: 'lead' }),
      exported('a1', 'assistant', 'Main answer.'),
      exported('a2', 'assistant', 'Agent reply.', { name: 'claude-B' }),
      exported('a3', 'assistant', 'Main follow-up.'),
    ]);
    expect(messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'assistant',
      'assistant',
    ]);
    expect(messages[0]).toMatchObject({
      author: { name: 'lead' },
      agentMessage: { kind: 'agent_mention' },
    });
    expect(messages[2]).toMatchObject({
      content: 'Agent reply.',
      author: { name: 'claude-B' },
      agentMessage: { kind: 'agent_message', author: { name: 'claude-B' } },
    });
    expect(messages[1]).not.toHaveProperty('author');
    expect(messages[3]).not.toHaveProperty('agentMessage');
  });
});
