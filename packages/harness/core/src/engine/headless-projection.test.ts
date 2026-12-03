/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: headless-projection.ts（内部表現 ⇔ 外部公開 SDK プロトコルの境界変換、
// いわゆる「出口での投影（projection）」）のテスト。ヘッドレス実行（SDK / JSON 出力）で利用者に渡す
// メッセージやストリームイベントが、どの形で出て、何が隠され、何が保持されるかを固定している。
// 主な検証観点:
//   1. 名前の変換: 内部の camelCase（stopReason, cacheControl 等）→ SDK の snake_case（stop_reason, cache_control 等）
//   2. トークン数の公開ポリシー: 既定では 0 に塗りつぶし、ENV_EXPOSE_TOKEN_USAGE が真なら実数を出す。
//      ENV_EXPOSE_REQUEST_ID が真ならトップレベルに request_id を付ける
//   3. 内部専用フィールド（inputJson、transport、mcpToolIdentities 等）を外へ出さない
//   4. 入力（履歴）を一切書き換えず、出力は入力と参照を共有しない新しいオブジェクトにする（structuredClone で比較）
//   5. 1 メッセージ内の複数ブロックを、1 ブロックずつの SDK メッセージに分割する（splitAssistantForSdk / splitUserForSdk）
// 中国語のテスト名には、直前の【補足】で日本語訳を付けている。
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AssistantMessage,
  UserMessage,
} from '../protocol/transcript/message.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import type {
  ModelContentBlock,
  ModelMessage,
} from '../provider/event/modelCompleteEvent.js';
import type {
  ModelReasoningMetadata,
  ModelStreamEvent,
} from '../provider/event/modelStreamEvent.js';
import type { ModelInputContentBlock } from '../provider/modelStreamRequest.js';
import {
  ENV_EXPOSE_REQUEST_ID,
  ENV_EXPOSE_TOKEN_USAGE,
} from '../config/brand.js';
import {
  createAssistantAPIErrorMessage,
  createAssistantMessage,
  createUserMessage,
  modelInputToTranscriptBlock,
} from '../protocol/transcript/conversions.js';
import {
  cloneUsageForSdkOutput,
  projectCompactUsageForSdk,
  cloneUsageForSdkResult,
  projectMessageOriginForSdk,
  projectModelMessageForSdk,
  projectModelStreamEventForSdk,
  splitAssistantForSdk,
  splitUserForSdk,
} from './headless-projection.js';

// 【補足】各テストで設定した公開スイッチ用の環境変数を毎回消し、テスト間で影響しないようにする。
afterEach(() => {
  delete process.env[ENV_EXPOSE_REQUEST_ID];
  delete process.env[ENV_EXPOSE_TOKEN_USAGE];
});

// 【補足】コンパクト（会話の圧縮）時の使用量は、トークン数の公開設定に関係なく
// コンテキスト使用率（context_usage_ratio）とクレジット（credits）だけを出す。値が無ければ空オブジェクト。
describe('projectCompactUsageForSdk', () => {
  it.each(['true', 'false'])('only exposes ratio and credits with token visibility %s', (visible) => {
    process.env[ENV_EXPOSE_TOKEN_USAGE] = visible;
    expect(projectCompactUsageForSdk({
      ...cloneUsage(), input_tokens: 100, context_usage_ratio: 0.2, credits: 0,
    })).toEqual({ context_usage_ratio: 0.2, credits: 0 });
    expect(projectCompactUsageForSdk(cloneUsage())).toEqual({});
  });
});

// 【補足】メッセージの由来（origin）情報の投影。
describe('projectMessageOriginForSdk', () => {
  // 【補足】ピア（別エージェント）からのメッセージは、公開してよい由来情報（from / senderTaskId / name / body）だけを残し、
  // 通信手段の内部情報（transport: 'uds' = Unix ドメインソケット、msgId、hopChain 等）は落とす。
  it('keeps public peer provenance while omitting internal transport fields', () => {
    expect(
      projectMessageOriginForSdk({
        kind: 'peer',
        from: 'reviewer',
        senderTaskId: 'task-7',
        name: 'Reviewer',
        body: 'ready',
        transport: 'uds',
        msgId: 'message-7',
        fromMode: 'bypass',
        hopChain: ['root', 'reviewer'],
        attachmentCount: 2,
        selfSent: false,
      }),
    ).toEqual({
      kind: 'peer',
      from: 'reviewer',
      senderTaskId: 'task-7',
      name: 'Reviewer',
      body: 'ready',
    });
  });

  // 【補足】コーディネーター由来の情報は外部に一切出さない（undefined）。
  it('does not expose coordinator provenance', () => {
    expect(projectMessageOriginForSdk({ kind: 'coordinator' })).toBeUndefined();
  });
});

// 【補足】テキストブロック 2 つを持つアシスタントメッセージを作るヘルパー。requestId は実行時のリクエスト ID、
// nestedRequestId は usage の中に入れる request_id（既定は同じ値）。2 つを別々に指定できるのは
// 「実行時 ID が無いとき usage 側にフォールバックする」挙動を検証するため。
function makeAssistant(
  requestId?: string,
  nestedRequestId: unknown = requestId,
): AssistantMessage {
  return createAssistantMessage(
    {
      messageId: 'assistant-request-id',

      model: 'test-model',
      stopReason: 'end_turn',

      usage: { inputTokens: 0, outputTokens: 0 },
      blocks: [
        { type: 'text', text: 'Hello' },
        { type: 'text', text: ' world' },
      ],
    },
    requestId,
    undefined,
    Object.assign(cloneUsage(), { request_id: nestedRequestId }),
  );
}

// 【補足】モデルのストリーミングイベント（message_start / content_block_* / message_delta 等）を
// SDK 形式に変換する projectModelStreamEventForSdk のテスト。
describe('projectModelStreamEventForSdk', () => {
  // 【補足】テスト名の訳: 「出口でメッセージの外枠を生成し、スイッチに従って使用量を公開する: %s」。
  // 内部の message_start には content や stop_reason が無いが、SDK 出力では content: [] と stop_reason: null を補う。
  // トークン数は公開スイッチ次第で実数か 0、request_id は常に usage に入る。元のイベントは変更されない。
  it.each([false, true])(
    '在出口生成消息外壳并按开关暴露用量：%s',
    (exposed) => {
      process.env[ENV_EXPOSE_TOKEN_USAGE] = String(exposed);
      const event: ModelStreamEvent = {
        type: 'message_start',
        message: {
          id: 'message-1',
          role: 'assistant',
          model: 'test-model',
          usage: {
            inputTokens: 100,
            outputTokens: 0,
            cacheReadInputTokens: 20,
            cacheCreationInputTokens: 30,
          },
        },
      };
      const before = structuredClone(event);
      expect(projectModelStreamEventForSdk(event, 'request-1')).toMatchObject({
        type: 'message_start',
        message: {
          id: 'message-1',
          role: 'assistant',
          model: 'test-model',
          content: [],
          stop_reason: null,
          usage: {
            input_tokens: exposed ? 100 : 0,
            output_tokens: 0,
            cache_read_input_tokens: exposed ? 20 : 0,
            cache_creation_input_tokens: exposed ? 30 : 0,
            request_id: 'request-1',
          },
        },
      });
      expect(event).toEqual(before);
      expect(event.message).not.toHaveProperty('content');
    },
  );

  // 【補足】テスト名の訳: 「未報告の使用量は出口でだけ補い、明示的な 0 と停止理由は保持する」。
  // usage が無いイベントには 0 を補い、message_delta の stopReason は stop_reason に変換して
  // stop_sequence / container を null で補う。
  it('仅在出口补齐未上报用量，保留明确零值和停止原因', () => {
    process.env[ENV_EXPOSE_TOKEN_USAGE] = 'true';
    expect(
      projectModelStreamEventForSdk({
        type: 'message_start',
        message: { id: 'message-1', role: 'assistant', model: 'test-model' },
      }),
    ).toMatchObject({
      message: { usage: { input_tokens: 0, output_tokens: 0 } },
    });
    const event: ModelStreamEvent = {
      type: 'message_delta',
      delta: { stopReason: 'tool_use' },
      usage: { inputTokens: 100, outputTokens: 0 },
    };
    expect(projectModelStreamEventForSdk(event, 'request-1')).toMatchObject({
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null, container: null },
      usage: { input_tokens: 100, output_tokens: 0, request_id: 'request-1' },
    });
    expect(
      projectModelStreamEventForSdk({
        type: 'message_delta',
        delta: { stopReason: 'end_turn' },
      }),
    ).toMatchObject({ usage: { input_tokens: 0, output_tokens: 0 } });
  });

  // 【補足】テスト名の訳: 「ブロック出口で思考（thinking）メタデータを変換し、暗号文・元の添字・ツールの身元を保持する」。
  //   - 内部の reasoning は SDK では reasoning_item という名前で出る
  //   - thinking には空の signature を補い、text には citations: null を補う
  //   - redacted_thinking（暗号化された思考）の data はそのまま
  //   - index（2, 4, 6, 8 のように飛び番でも）は元の値のまま
  it('在块出口转换思考元数据并保留密文、原始下标和工具身份', () => {
    const reasoning: ModelReasoningMetadata = {
      id: 'reasoning-1',
      status: 'completed',
      summary: [{ type: 'summary_text', text: '思考摘要' }],
    };
    const events: ModelStreamEvent[] = [
      {
        type: 'content_block_start',
        index: 2,
        contentBlock: { type: 'text', text: '' },
      },
      {
        type: 'content_block_start',
        index: 4,
        contentBlock: { type: 'thinking', thinking: '', reasoning },
      },
      {
        type: 'content_block_start',
        index: 6,
        contentBlock: {
          type: 'redacted_thinking',
          data: 'ciphertext',
          reasoning,
        },
      },
      {
        type: 'content_block_start',
        index: 8,
        contentBlock: {
          type: 'tool_use',
          id: 'tool-1',
          name: 'Read',
          input: {},
        },
      },
      { type: 'content_block_stop', index: 4, reasoning },
    ];
    const before = structuredClone(events);
    const projected = events.map((event) =>
      projectModelStreamEventForSdk(event),
    );
    expect(projected).toEqual([
      {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'text', text: '', citations: null },
      },
      {
        type: 'content_block_start',
        index: 4,
        content_block: {
          type: 'thinking',
          thinking: '',
          signature: '',
          reasoning_item: reasoning,
        },
      },
      {
        type: 'content_block_start',
        index: 6,
        content_block: {
          type: 'redacted_thinking',
          data: 'ciphertext',
          reasoning_item: reasoning,
        },
      },
      {
        type: 'content_block_start',
        index: 8,
        content_block: {
          type: 'tool_use',
          id: 'tool-1',
          name: 'Read',
          input: {},
        },
      },
      { type: 'content_block_stop', index: 4, reasoning_item: reasoning },
    ]);
    expect(projected[1]).not.toBe(events[1]);
    expect(events).toEqual(before);
    expect(events[1]).not.toHaveProperty('content_block.reasoning_item');
  });

  // 【補足】テスト名の訳: 「4 種類の差分（delta）イベントとメッセージ終了イベントはそのまま渡すが、可変な参照は共有しない」。
  // 内容は等しい（toEqual）が同一オブジェクトではない（not.toBe）ことを確認する。
  it('原样交付四种增量与关消息事件，不共享可变引用', () => {
    const events: ModelStreamEvent[] = [
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'text_delta', text: '正文' },
      },
      {
        type: 'content_block_delta',
        index: 4,
        delta: { type: 'thinking_delta', thinking: '思考' },
      },
      {
        type: 'content_block_delta',
        index: 4,
        delta: { type: 'signature_delta', signature: 'signature' },
      },
      {
        type: 'content_block_delta',
        index: 8,
        delta: { type: 'input_json_delta', partial_json: '{"path":' },
      },
      { type: 'content_block_stop', index: 8 },
      { type: 'message_stop' },
    ];
    for (const event of events) {
      const projected = projectModelStreamEventForSdk(event);
      expect(projected).toEqual(event);
      expect(projected).not.toBe(event);
    }
  });
});

// 【補足】完了済みのモデルメッセージ全体を SDK の message 形式に変換する projectModelMessageForSdk のテスト。
describe('projectModelMessageForSdk', () => {
  // 【補足】テスト名の訳: 「出口でのみ 4 種類の完了ブロックとホスト側 MCP の身元を投影し、順序を保ち、入力を変更しない」。
  // blocks は添字 2,4,6,8 だけに値がある疎な配列（sparse array）で、出力では穴を詰めて順序どおりに並ぶ。
  // tool_use には identities から MCP の身元（mcpInfo: サーバー名・ツール名）が付き、内部用の inputJson は除かれる。
  // 出力のオブジェクトは入力（reasoning、toolInput、identities）と参照を共有しない。
  it('只在出口投影四种完成块及宿主 MCP 身份，保留顺序且不修改输入', () => {
    const reasoning: ModelReasoningMetadata = {
      id: 'reasoning-1',
      status: 'completed',
      summary: [{ type: 'summary_text', text: '思考摘要' }],
    };
    const toolInput = { arguments: { id: 'demo-001' } };
    const blocks: ModelContentBlock[] = [];
    blocks[2] = { type: 'text', text: '正文' };
    blocks[4] = { type: 'thinking', thinking: '思考', reasoning };
    blocks[6] = { type: 'redacted_thinking', data: 'ciphertext', reasoning };
    blocks[8] = {
      type: 'tool_use',
      id: 'tool-1',
      name: 'mcp_call',
      input: toolInput,
      inputJson: '{"arguments":{"id":"demo-001"}}',
    };
    const message: ModelMessage = {
      messageId: 'message-1',
      model: 'test-model',
      blocks,
      stopReason: 'tool_use',
    };
    const identities = {
      'tool-1': { serverName: '转换服务', toolName: '文档格式转换_查询' },
    };
    const before = structuredClone(message);
    const projected = projectModelMessageForSdk(message, undefined, identities);
    expect(projected.message).toMatchObject({
      id: 'message-1',
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      stop_reason: 'tool_use',
      stop_sequence: null,
      container: null,
      context_management: null,
    });
    expect(projected.message.content).toEqual([
      { type: 'text', text: '正文', citations: null },
      {
        type: 'thinking',
        thinking: '思考',
        signature: '',
        reasoning_item: reasoning,
      },
      {
        type: 'redacted_thinking',
        data: 'ciphertext',
        reasoning_item: reasoning,
      },
      {
        type: 'tool_use',
        id: 'tool-1',
        name: 'mcp_call',
        input: { arguments: { id: 'demo-001' } },
        mcpInfo: identities['tool-1'],
      },
    ]);
    for (const block of projected.message.content) {
      if ('reasoning_item' in block) {
        expect(block.reasoning_item).not.toBe(reasoning);
      }
      if (block.type === 'tool_use') {
        expect(block.input).not.toBe(toolInput);
        if ('mcpInfo' in block) {
          expect(block.mcpInfo).not.toBe(identities['tool-1']);
        }
        expect(block).not.toHaveProperty('inputJson');
      }
    }
    expect(message).toEqual(before);
    expect(blocks[4]).not.toHaveProperty('signature');
    expect(blocks[8]).not.toHaveProperty('mcpInfo');
  });

  // 【補足】テスト名の訳: 「スイッチに従ってモデルのトークン数とホストのリクエスト ID を出力する: %s」。
  // ENV_EXPOSE_REQUEST_ID が真のときだけトップレベルの request_id が付く（usage 内の request_id は常にある）。
  it.each([false, true])(
    '按开关输出模型 token 和宿主请求身份：%s',
    (exposed) => {
      process.env[ENV_EXPOSE_TOKEN_USAGE] = String(exposed);
      process.env[ENV_EXPOSE_REQUEST_ID] = String(exposed);
      const message: ModelMessage = {
        messageId: 'message-1',
        model: 'test-model',
        blocks: [],
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadInputTokens: 30,
          cacheCreationInputTokens: 40,
        },
      };
      const projected = projectModelMessageForSdk(message, 'request-1');
      expect(projected.message.usage).toMatchObject({
        input_tokens: exposed ? 100 : 0,
        output_tokens: exposed ? 20 : 0,
        cache_read_input_tokens: exposed ? 30 : 0,
        cache_creation_input_tokens: exposed ? 40 : 0,
        request_id: 'request-1',
      });
      expect(projected.request_id).toBe(exposed ? 'request-1' : undefined);
      expect(projected.message.stop_reason).toBeNull();
      expect(message).not.toHaveProperty('request_id');
      expect(message.usage).not.toHaveProperty('request_id');
    },
  );

  // 【補足】テスト名の訳: 「既存の署名は保持し、未報告の使用量は出口でだけ 0 を補い、モデルのブロックからホストの身元は読まない」。
  it('保留已有签名，未上报用量只在出口补零，不从模型块读取宿主身份', () => {
    const message: ModelMessage = {
      messageId: 'message-1',
      model: 'test-model',
      blocks: [
        { type: 'thinking', thinking: '思考', signature: 'signature-1' },
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: {} },
      ],
    };
    const projected = projectModelMessageForSdk(message);
    expect(projected.message.content[0]).toMatchObject({
      signature: 'signature-1',
    });
    expect(projected.message.content[1]).not.toHaveProperty('mcpInfo');
    expect(projected.message.usage).toMatchObject({
      input_tokens: 0,
      output_tokens: 0,
    });
    expect(message).not.toHaveProperty('usage');
  });
});

// 【補足】使用量（usage）の公開用コピー関数のテスト。
describe('usage projection', () => {
  // 【補足】リクエスト単位の出力では、トークン数は 0 に塗りつぶしても、課金情報（billable / credits / original_credits）
  // と request_id は残す。
  it('keeps request credits while masking tokens', () => {
    delete process.env[ENV_EXPOSE_TOKEN_USAGE];
    const usage = Object.assign(cloneUsage(), {
      input_tokens: 100,
      output_tokens: 20,
      request_id: 'request-1',
      billable: true,
      credits: 1.25,
      original_credits: 2.5,
    });

    expect(cloneUsageForSdkOutput(usage)).toMatchObject({
      input_tokens: 0,
      output_tokens: 0,
      request_id: 'request-1',
      billable: true,
      credits: 1.25,
      original_credits: 2.5,
    });
  });

  // 【補足】セッション全体の結果（result メッセージ）の使用量からは、リクエスト単位の課金メタデータを取り除く。
  it('removes request credits metadata from session-level result usage', () => {
    const usage = Object.assign(cloneUsage(), {
      billable: true,
      credits: 1.25,
      original_credits: 2.5,
    });

    const result = cloneUsageForSdkResult(usage);
    expect(result).not.toHaveProperty('billable');
    expect(result).not.toHaveProperty('credits');
    expect(result).not.toHaveProperty('original_credits');
  });
});

// 【補足】アシスタントメッセージを 1 ブロックずつの SDK メッセージに分割する splitAssistantForSdk のテスト。
describe('splitAssistantForSdk', () => {
  // 【補足】MCP ツール呼び出し（直接名 'mcp__サーバー__ツール' と、汎用の 'mcp_call' 経由の両方）で:
  //   - 記録時点の MCP の身元（identities）が mcpInfo として出る。記録後に identities を書き換えても影響しない
  //   - inputJson（内部の生 JSON 文字列）や mcpToolIdentities は出力に含めない
  //   - 永続化済みメッセージ（persisted）は変更されず、出力と参照を共有しない
  //   - JSON にシリアライズして戻しても同じ内容になる（関数や undefined を含まない）
  it.each(['mcp__demo__u_611aec98eddc', 'mcp_call'])(
    'preserves original MCP identity in serialized %s calls',
    (name) => {
      const assistant = makeAssistant();
      const block = {
        type: 'tool_use' as const,
        id: 'mcp-call',
        name,
        inputJson: '{"id":"demo-001"}',
        input:
          name === 'mcp_call'
            ? {
                toolName: 'mcp__demo__u_611aec98eddc',
                arguments: { id: 'demo-001' },
              }
            : { id: 'demo-001' },
      };
      const identities = {
        'mcp-call': { serverName: '转换服务', toolName: '文档格式转换_查询' },
      };
      const persisted = createAssistantMessage(
        {
          messageId: assistant.message.id,
          model: assistant.message.model,
          stopReason: 'tool_use',
          blocks: [block],
          usage: ((value) => ({
            inputTokens: value.input_tokens,
            outputTokens: value.output_tokens,
            cacheReadInputTokens: value.cache_read_input_tokens,
            cacheCreationInputTokens: value.cache_creation_input_tokens,
          }))(cloneUsage()),
        },
        'request-mcp',
        identities,
      );
      identities['mcp-call'].toolName = '后续变更';
      const before = structuredClone(persisted);
      const [projected] = splitAssistantForSdk(persisted, 'session');
      expect(projected.message.content).toEqual([
        {
          type: block.type,
          id: block.id,
          name: block.name,
          input: block.input,
          mcpInfo: { serverName: '转换服务', toolName: '文档格式转换_查询' },
        },
      ]);
      expect(projected.message.content[0]).not.toHaveProperty('inputJson');
      expect(projected).not.toHaveProperty('mcpToolIdentities');
      expect(projected.message.content[0]).not.toBe(block);
      expect(persisted).toEqual(before);
      expect(persisted.message.content[0]).toHaveProperty(
        'inputJson',
        block.inputJson,
      );
      expect(persisted).not.toHaveProperty('mcpToolIdentities');
      expect(persisted.message.content[0]).not.toBe(
        projected.message.content[0],
      );
      expect(block).not.toHaveProperty('mcpInfo');
      expect(JSON.parse(JSON.stringify(projected)).message.content).toEqual(
        projected.message.content,
      );
    },
  );

  // 【補足】テスト名の訳: 「分割後も呼び出し ID で身元を関連付ける。親呼び出しは %s」。
  // parent_tool_use_id がある（サブエージェント内の発言）場合は出力が 2 件、無い場合は 3 件になる。
  // 【推測】サブエージェント内ではテキストブロックを外に出さないため。
  // mcpInfo は ID 'first' の呼び出しにだけ付き、'second' には付かない。
  it.each([undefined, 'parent-call'])(
    '拆分后仍按调用 ID 关联身份，父调用为 %s',
    (parentId) => {
      const assistant = makeAssistant();
      assistant.parent_tool_use_id = parentId;
      assistant.message = {
        ...assistant.message,
        content: [
          { type: 'text', text: '正文' },
          {
            type: 'tool_use',
            id: 'first',
            name: 'mcp_call',
            input: {},
            inputJson: '{}',
            mcpInfo: { serverName: '转换服务', toolName: '查询' },
          },
          { type: 'tool_use', id: 'second', name: 'Read', input: {} },
        ],
      };
      const projected = splitAssistantForSdk(assistant, 'session');
      expect(projected).toHaveLength(parentId ? 2 : 3);
      const calls = projected
        .flatMap((event) => event.message.content)
        .filter((block) => block.type === 'tool_use');
      expect(calls[0]).toMatchObject({
        id: 'first',
        mcpInfo: { serverName: '转换服务', toolName: '查询' },
      });
      expect(calls[1]).not.toHaveProperty('mcpInfo');
      expect(calls[0]).not.toHaveProperty('inputJson');
    },
  );

  // 【補足】isVisibleInTranscriptOnly（会話圧縮後に再生される、transcript 上でのみ見せるメッセージの印）が
  // 分割後の全メッセージに引き継がれ、印のない通常メッセージには付かないことを確認。
  it('preserves the compaction replay marker on every split block without changing history', () => {
    const assistant = makeAssistant();
    const before = structuredClone(assistant);
    const normal = splitAssistantForSdk(assistant, 'session');
    const replay = splitAssistantForSdk(
      { ...assistant, isVisibleInTranscriptOnly: true },
      'session',
    );

    expect(replay).toEqual(
      normal.map((message) => ({ ...message, isVisibleInTranscriptOnly: true })),
    );
    for (const message of normal) {
      expect(message).not.toHaveProperty('isVisibleInTranscriptOnly');
    }
    expect(assistant).toEqual(before);
  });

  // 【補足】既定（ENV_EXPOSE_REQUEST_ID 未設定）では、トップレベルに request_id を付けない従来の形のまま。
  // usage 内の request_id は残る。
  it('preserves the previous shape by default', () => {
    const projected = splitAssistantForSdk(
      makeAssistant('model-request-123'),
      'fallback-session',
    );

    expect(projected).toHaveLength(2);
    for (const message of projected) {
      expect(message).not.toHaveProperty('request_id');
      expect(message.message.usage).toHaveProperty(
        'request_id',
        'model-request-123',
      );
    }
  });

  // 【補足】スイッチを有効にすると（前後の空白・大文字小文字は無視して 'true' と解釈）、
  // 分割された全メッセージのトップレベルに request_id が付く。
  it('adds the top-level id and keeps nested usage when enabled', () => {
    process.env[ENV_EXPOSE_REQUEST_ID] = '  TrUe  ';
    const projected = splitAssistantForSdk(
      makeAssistant('model-request-123'),
      'fallback-session',
    );

    expect(projected.map((message) => message.request_id)).toEqual([
      'model-request-123',
      'model-request-123',
    ]);
    for (const message of projected) {
      expect(message.message.usage).toHaveProperty(
        'request_id',
        'model-request-123',
      );
    }
  });

  // 【補足】'false' や '1' は有効値とみなさない（'true' だけが有効）。
  it.each(['false', '1'])('does not add a top-level id for %s', (value) => {
    process.env[ENV_EXPOSE_REQUEST_ID] = value;
    const [message] = splitAssistantForSdk(
      makeAssistant('model-request-123'),
      'fallback-session',
    );
    expect(message).not.toHaveProperty('request_id');
    expect(message?.message.usage).toHaveProperty(
      'request_id',
      'model-request-123',
    );
  });

  // 【補足】実行時のリクエスト ID が無ければ、usage 内の request_id にフォールバックする。
  it('falls back to nested usage when the runtime id is absent', () => {
    process.env[ENV_EXPOSE_REQUEST_ID] = 'true';
    const [message] = splitAssistantForSdk(
      makeAssistant(undefined, 'nested-request'),
      'fallback-session',
    );
    expect(message?.request_id).toBe('nested-request');
    expect(message?.message.usage).toHaveProperty(
      'request_id',
      'nested-request',
    );
  });

  // 【補足】API エラーを表す合成メッセージ（実際のリクエストが無い）には、ID を捏造して付けない。
  it('does not invent an id for a synthetic API error', () => {
    process.env[ENV_EXPOSE_REQUEST_ID] = 'true';
    const [message] = splitAssistantForSdk(
      createAssistantAPIErrorMessage({
        content: 'Request failed',
        error: 'server_error',
      }),
      'fallback-session',
    );
    expect(message).not.toHaveProperty('request_id');
  });
});

// 【補足】ユーザーメッセージ（テキスト・画像・ツール結果）を 1 ブロックずつの SDK メッセージに分割する splitUserForSdk のテスト。
describe('splitUserForSdk', () => {
  // 【補足】origin が task-notification（バックグラウンドタスクの完了通知など、システムが差し込んだメッセージ）なら、
  // ブロック数や isMeta の値に関係なく、分割後の全メッセージに isSynthetic: true と origin が付く。
  // `as const` でタプル要素をリテラル型に固定している。
  it.each([
    [1, undefined],
    [1, false],
    [1, true],
    [2, undefined],
    [2, false],
    [2, true],
  ] as const)(
    'preserves task-notification identity when splitting %i content blocks with isMeta=%s',
    (blockCount, isMeta) => {
      const event: UserMessage = {
        type: 'user',
        uuid: '11111111-1111-4111-8111-111111111111',
        timestamp: '2026-09-07T00:00:00.000Z',
        isMeta,
        origin: { kind: 'task-notification' },
        message: {
          role: 'user',
          content: Array.from({ length: blockCount }, () => ({
            type: 'text' as const,
            text: '<task-notification><event>ready</event></task-notification>',
          })),
        },
      };

      const messages = splitUserForSdk(event, 'session-monitor');

      expect(messages).toHaveLength(blockCount);
      for (const message of messages) {
        expect(message).toMatchObject({
          type: 'user',
          isSynthetic: true,
          origin: { kind: 'task-notification' },
        });
      }
    },
  );

  // 【補足】本文が task-notification の XML に見えても、origin が無い／内部用 origin の場合は由来を推測して付けない。
  it.each([
    ['without an origin', undefined],
    ['with an internal origin', { kind: 'coordinator' }],
  ])('does not infer task-notification origin %s', (_caseName, origin) => {
    const event: UserMessage = {
      type: 'user',
      uuid: '22222222-2222-4222-8222-222222222222',
      timestamp: '2026-09-07T00:00:00.000Z',
      ...(origin === undefined ? {} : { origin }),
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '<task-notification><event>ready</event></task-notification>',
          },
        ],
      },
    };

    const [message] = splitUserForSdk(event, 'session-monitor');

    expect(message).not.toHaveProperty('origin');
  });

  // 【補足】Edit ツールの完全な結果（originalFile に巨大な元ファイル内容を含む）は、SDK ではコンパクトな形
  // （success / file_path / additions / deletions）に投影される。6MB×3 の元ファイル内容を落とすので、
  // 出力 JSON は 16MB 未満に収まる（巨大なメッセージで受け手が壊れるのを防ぐ）。
  it('projects full Edit results to the compact SDK shape', () => {
    const event: UserMessage = {
      type: 'user',
      uuid: '11111111-1111-4111-8111-111111111111',
      timestamp: '2026-09-04T00:00:00.000Z',
      sessionId: 'session-edit',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu-edit',
            content: 'Updated /workspace/example.ts',
          },
        ],
      },
      toolUseResult: {
        filePath: '/workspace/example.ts',
        oldString: 'old',
        newString: 'new',
        originalFile: 'old'.repeat(6 * 1024 * 1024),
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ['-old', '+new'],
          },
        ],
        userModified: false,
        replaceAll: false,
      },
    };

    const [projected] = splitUserForSdk(event, 'fallback-session');
    expect(projected).toMatchObject({
      tool_use_result: {
        success: true,
        file_path: '/workspace/example.ts',
        additions: 1,
        deletions: 1,
      },
    });
    expect(
      (projected as Record<string, unknown>)['tool_use_result'],
    ).not.toHaveProperty('originalFile');
    expect(Buffer.byteLength(JSON.stringify(projected), 'utf8')).toBeLessThan(
      16 * 1024 * 1024,
    );
  });

  // 【補足】MCP ツールの結果が偶然 Edit の結果と同じ形をしていても、ファイルツールの結果として解釈し直さない。
  // mcpMeta があれば MCP の結果として content と structuredContent をそのまま出す。
  it('does not reinterpret MCP results that resemble file tool results', () => {
    const fileShapedResult = {
      filePath: '/workspace/example.ts',
      oldString: 'old',
      newString: 'new',
      originalFile: 'old',
      structuredPatch: [],
      userModified: false,
      replaceAll: false,
    };
    const event: UserMessage = {
      type: 'user',
      uuid: '11111111-1111-4111-8111-111111111111',
      timestamp: '2026-09-04T00:00:00.000Z',
      sessionId: 'session-mcp-file-shape',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu-mcp',
            content: 'MCP result',
          },
        ],
      },
      toolUseResult: fileShapedResult,
      mcpMeta: { structuredContent: { source: 'mcp' } },
    };

    expect(splitUserForSdk(event, 'fallback-session')[0]).toMatchObject({
      tool_use_result: {
        content: fileShapedResult,
        structuredContent: { source: 'mcp' },
      },
    });
  });

  // 【補足】テスト名の訳: 「SDK 出口でセッションのメディア項目（画像の source）を保持し、履歴を変更しない」。
  // base64 画像と URL 画像の両方がそのまま出力され、元のイベントも変わらない。
  it('在 SDK 出口保留会话媒体字段且不修改历史', () => {
    const event: UserMessage = {
      type: 'user',
      uuid: '11111111-1111-4111-8111-111111111111',
      timestamp: '2026-08-28T00:00:00.000Z',
      sessionId: 'session-image-sources',
      message: {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: 'aW1hZ2U=',
            },
          },
          {
            type: 'image',
            source: {
              type: 'url',
              url: 'https://example.test/uploaded-image.png',
            },
          },
        ],
      },
    };

    const projected = splitUserForSdk(event, 'fallback-session');

    expect(
      projected.map((message) =>
        message.type === 'user' ? message.message.content[0] : undefined,
      ),
    ).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
      },
      {
        type: 'image',
        source: { type: 'url', url: 'https://example.test/uploaded-image.png' },
      },
    ]);
    expect(event.message.content).toMatchObject([
      { source: { media_type: 'image/png' } },
      { source: { type: 'url' } },
    ]);
  });

  // 【補足】テスト名の訳: 「テキスト・画像・ツール結果の出口でキャッシュメタデータを保持し、読み取り専用の入力を変更しない: %s」。
  // 内部の cacheControl（プロンプトキャッシュの指定。ttl は '5m' / '1h' / 省略）が SDK の cache_control に変換される。
  // 入力は Object.freeze で凍結してあり、変換処理が入力を書き換えようとすると例外になる＝書き換えないことの保証。
  // ツール結果の中のブロックも同様に変換され、出力は入力と参照を共有しない。
  // 【補足】ループ内の throw 文字列の訳: '应输出结构化 SDK 用户消息' =「構造化された SDK ユーザーメッセージを出力すべき」、
  // '应保留图片顺序' =「画像の順序を保持すべき」（型の絞り込みのためのガード）。
  it.each([undefined, '5m', '1h'])(
    '在文本、图片和工具结果出口保留缓存元数据且不修改只读输入：%s',
    (ttl) => {
      const cacheControl = Object.freeze({ type: 'ephemeral' as const, ttl });
      const blocks: readonly ModelInputContentBlock[] = Object.freeze([
        Object.freeze({ type: 'text', text: '正文', cacheControl }),
        Object.freeze({
          type: 'image',
          source: Object.freeze({
            type: 'base64',
            mediaType: 'image/png',
            data: 'aW1hZ2U=',
          }),
          cacheControl,
        }),
        Object.freeze({
          type: 'image',
          source: Object.freeze({
            type: 'url',
            url: 'https://example.test/image.png',
          }),
          cacheControl,
        }),
      ]);
      const cache_control = { type: 'ephemeral', ...(ttl ? { ttl } : {}) };
      const expectedBlocks = [
        { type: 'text', text: '正文', cache_control },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
          cache_control,
        },
        {
          type: 'image',
          source: { type: 'url', url: 'https://example.test/image.png' },
          cache_control,
        },
      ];
      const event = createUserMessage(blocks.map(modelInputToTranscriptBlock));
      const before = structuredClone(event);
      const projected = splitUserForSdk(event, 'session-cache');
      expect(
        projected.map((message) =>
          message.type === 'user' ? message.message.content : undefined,
        ),
      ).toEqual(expectedBlocks.map((block) => [block]));

      const toolResult: UserMessage = {
        ...event,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-cache',
              content: blocks.map(modelInputToTranscriptBlock),
            },
          ],
        },
      };
      expect(splitUserForSdk(toolResult, 'session-cache')[0]).toMatchObject({
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-cache',
              content: expectedBlocks,
            },
          ],
        },
      });
      expect(event).toEqual(before);
      for (let index = 0; index < blocks.length; index++) {
        const message = projected[index];
        if (
          message.type !== 'user' ||
          typeof message.message.content === 'string'
        ) {
          throw new Error('应输出结构化 SDK 用户消息');
        }
        const wireBlock = message.message.content[0];
        expect(wireBlock).not.toBe(blocks[index]);
        expect(wireBlock).not.toHaveProperty('cacheControl');
        if (wireBlock.type === 'image') {
          const inputBlock = blocks[index];
          if (inputBlock.type !== 'image') throw new Error('应保留图片顺序');
          expect(wireBlock.source).not.toBe(inputBlock.source);
        }
      }
    },
  );

  // 【補足】テスト名の訳: 「SDK が対応していないキャッシュ TTL（例: 30m）を、黙って別の TTL に変えない」。
  // 対応外の値は例外にして、誤ったキャッシュ設定で送られるのを防ぐ。
  it('不将 SDK 不支持的缓存 TTL 静默改为另一种 TTL', () => {
    const event = createUserMessage([
      {
        type: 'text',
        text: '正文',
        cache_control: { type: 'ephemeral', ttl: '30m' },
      },
    ]);
    expect(() => splitUserForSdk(event, 'session-cache')).toThrow(
      'Unsupported SDK cache TTL: 30m',
    );
  });

  // 【補足】テスト名の訳: 「画像がテキストに格下げされてもキャッシュメタデータは保持する」。
  // 未対応形式（SVG）の画像は説明テキストに置き換わるが、cache_control は引き継がれる。
  it('图片降级为文本时仍保留缓存元数据', () => {
    const event = createUserMessage([
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/svg+xml',
          data: 'PHN2Zz4=',
        },
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
    ]);
    expect(splitUserForSdk(event, 'session-cache')[0]).toMatchObject({
      message: {
        content: [
          {
            type: 'text',
            text: '[Unsupported image omitted: image/svg+xml. Supported formats are PNG, JPEG, GIF, and WebP.]',
            cache_control: { type: 'ephemeral', ttl: '1h' },
          },
        ],
      },
    });
  });

  // 【補足】ツール結果（tool_result）の中の画像が、SDK のユーザーメッセージにそのまま入ることを、出力全体の形で確認する。
  // session_id はイベントの sessionId が優先され（引数の 'fallback-session' は使われない）、
  // toolUseResult は tool_use_result（snake_case）として出る。
  it('preserves an image inside the tool_result user event', () => {
    const event: UserMessage = {
      type: 'user',
      uuid: '11111111-1111-4111-8111-111111111111',
      timestamp: '2026-07-16T12:00:00.000Z',
      sessionId: 'session-image',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu-image',
            content: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: 'aW1hZ2U=',
                },
              },
            ],
          },
        ],
      },
      toolUseResult: {
        type: 'image',
        file: {
          base64: 'aW1hZ2U=',
          type: 'image/png',
          originalSize: 5,
        },
      },
    };

    expect(splitUserForSdk(event, 'fallback-session')).toEqual([
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu-image',
              content: [
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: 'image/png',
                    data: 'aW1hZ2U=',
                  },
                },
              ],
            },
          ],
        },
        parent_tool_use_id: null,
        session_id: 'session-image',
        uuid: '11111111-1111-4111-8111-111111111111',
        timestamp: '2026-07-16T12:00:00.000Z',
        isSynthetic: false,
        tool_use_result: {
          type: 'image',
          file: {
            base64: 'aW1hZ2U=',
            type: 'image/png',
            originalSize: 5,
          },
        },
      },
    ]);
  });

  // 【補足】MCP の結果がテキスト＋画像の配列（semantic array）1 つのときは分割せずそのまま content に入れ、
  // MCP のホスト側メタデータ（_meta の UI リソース URI、structuredContent）を併合する。
  it('keeps a single MCP semantic array intact and merges its host metadata', () => {
    const semanticResult = [
      { type: 'text' as const, text: 'app payload' },
      {
        type: 'image' as const,
        source: {
          type: 'base64' as const,
          media_type: 'image/png',
          data: 'aW1hZ2U=',
        },
      },
    ];
    const event: UserMessage = {
      type: 'user',
      uuid: '33333333-3333-4333-8333-333333333333',
      timestamp: '2026-08-19T12:00:00.000Z',
      sessionId: 'session-mcp',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu-mcp',
            content: 'app payload',
          },
        ],
      },
      toolUseResult: semanticResult,
      mcpMeta: {
        _meta: { ui: { resourceUri: 'ui://example/app' } },
        structuredContent: { id: 7 },
      },
    };

    expect(splitUserForSdk(event, 'fallback-session')[0]).toMatchObject({
      tool_use_result: {
        content: semanticResult,
        _meta: { ui: { resourceUri: 'ui://example/app' } },
        structuredContent: { id: 7 },
      },
    });
  });

  // 【補足】1 つのユーザーメッセージに 3 つのツール結果（実行失敗・権限ルールで拒否・ユーザーが拒否）がある場合:
  //   - 実際に実行して失敗したもの（tool-ran）には tool_result_meta を付けない（「実行されなかった」ものではないため）
  //   - 実行されなかったもの（non-execution）には、ツール ID ごとに non_execution_kind（拒否理由の種類）を付ける
  //   - ユーザー拒否時のフィードバック（userFeedback）は user_feedback として付く
  // 配列 toolUseResult / toolDenialKind / userFeedback はツール結果の並びと同じ添字で対応している。
  it('projects non-execution metadata by tool id without marking execution failures', () => {
    const event: UserMessage = {
      type: 'user',
      uuid: '22222222-2222-4222-8222-222222222222',
      timestamp: '2026-08-13T12:00:00.000Z',
      sessionId: 'session-tools',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-ran',
            content: 'Execution failed',
            is_error: true,
          },
          {
            type: 'tool_result',
            tool_use_id: 'tool-policy',
            content: 'Permission denied',
            is_error: true,
          },
          {
            type: 'tool_result',
            tool_use_id: 'tool-user',
            content: 'User rejected',
            is_error: true,
          },
        ],
      },
      toolUseResult: [undefined, { status: 'denied' }, undefined],
      toolDenialKind: [undefined, 'permission-rule', 'user-rejected'],
      userFeedback: [undefined, undefined, 'Use a different approach'],
    };

    const messages = splitUserForSdk(event, 'fallback-session');

    expect(messages).toHaveLength(3);
    expect(messages[0]).not.toHaveProperty('tool_result_meta');
    expect(messages[0]).not.toHaveProperty('tool_use_result');
    expect(messages[1]).toMatchObject({
      tool_use_result: { status: 'denied' },
      tool_result_meta: [
        {
          id: 'tool-policy',
          non_execution_kind: 'permission-rule',
        },
      ],
    });
    expect(messages[2]).toMatchObject({
      tool_result_meta: [
        {
          id: 'tool-user',
          non_execution_kind: 'user-rejected',
          user_feedback: 'Use a different approach',
        },
      ],
    });
  });
});
