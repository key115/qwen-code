/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  createAssistantAPIErrorMessage,
  createAssistantMessage,
  createUserMessage,
  createToolResultMessage,
  createSystemMessage,
  transcriptToMessage,
  transcriptInputToModelBlock,
  toolResultPartToTranscriptBlock,
} from '../conversions.js';
import type { ModelMessage } from '../../../provider/event/modelCompleteEvent.js';
import type { ToolResultBlock } from '../../../core/tool-result.js';
import type { ToolResultContentPart } from '../../../tools/tool-result-message.js';
import type { NonNullableUsage } from '../../schemas/common.js';
import type { TranscriptMessage } from '../entry.js';

// 【補足】このファイルの役割: ../conversions.ts のメッセージ生成・変換ヘルパーのテスト。
// 対象は 3 種類の「境界」での変換:
//   1. モデルの推論結果（ModelMessage, camelCase）→ 会話履歴の AssistantMessage（Anthropic 形式, snake_case）
//   2. ツール結果（ToolResultBlock）→ 履歴用の user メッセージ（tool_result ブロック + 補助情報）
//   3. ディスクに保存されたトランスクリプト（TranscriptMessage）→ 実行時の Message（セッション再開時）
// 重要な観点は「API に送る本文（message）と、ホスト（CLI/UI）だけが使うメタデータを混ぜないこと」と
// 「元のオブジェクトを書き換えないこと」。メタデータが本文に混入するとモデルへのリクエストが壊れる。

// ---------------------------------------------------------------------------
// Shared test fixtures
// （テスト共通のフィクスチャ（固定データ））
// ---------------------------------------------------------------------------

// 【補足】Anthropic 形式のトークン使用量（全フィールド必須版）。履歴メッセージに保存される形。
const TEST_USAGE: NonNullableUsage = {
  input_tokens: 10,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 20,
  server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  service_tier: 'standard',
  cache_creation: {
    ephemeral_1h_input_tokens: 0,
    ephemeral_5m_input_tokens: 0,
  },
  inference_geo: '',
  iterations: [],
  speed: 'standard',
};

// 【補足】プロバイダー非依存のモデル応答（ModelMessage）。usage は TEST_USAGE を camelCase に変換した値で、
// ((value) => ({...}))(...) は「その場で定義して即実行する関数」（即時実行関数式）で変換している。
const TEST_ASSEMBLED: ModelMessage = {
  messageId: 'msg-123',

  model: 'test-model',
  stopReason: 'end_turn' as const,

  usage: ((value) => ({
    inputTokens: value.input_tokens,
    outputTokens: value.output_tokens,
    cacheReadInputTokens: value.cache_read_input_tokens,
    cacheCreationInputTokens: value.cache_creation_input_tokens,
  }))({ ...TEST_USAGE }),
  blocks: [{ type: 'text' as const, text: 'Hello' }],
};

// ---------------------------------------------------------------------------
// createAssistantMessage
// （createAssistantMessage（モデル応答 → 履歴用 assistant メッセージ））
// ---------------------------------------------------------------------------

describe('createAssistantMessage', () => {
  it('generates a uuid and timestamp', () => {
    const result = createAssistantMessage(TEST_ASSEMBLED);

    expect(result.uuid).toBeDefined();
    expect(result.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(result.timestamp).toBeDefined();
    // ISO 8601 check
    // ISO 8601 形式の確認（Date に通して文字列化し直しても同じ値になるか）
    expect(new Date(result.timestamp).toISOString()).toBe(result.timestamp);
  });

  // 【補足】テスト名の訳:「標準のモデルメッセージを完全に保持し、計量メタデータ（usage）はホスト側に置く」。
  // ModelMessage の blocks は Anthropic 形式の content に変換され（text ブロックに citations: null が付く）、
  // 第 4 引数で渡した Anthropic 形式の usage が message.usage に入る。元オブジェクトとは別のオブジェクトであること
  // （not.toBe）や、変換前のフィールド名 blocks が残らないことも確認している。
  it('完整保留标准模型消息，并将计量元数据放在宿主', () => {
    const result = createAssistantMessage(
      TEST_ASSEMBLED,
      undefined,
      undefined,
      TEST_USAGE,
    );

    expect(result.type).toBe('assistant');
    expect(result.message.id).toBe('msg-123');
    expect(result.message).not.toBe(TEST_ASSEMBLED);
    expect(result.message.role).toBe('assistant');
    expect(result.message.type).toBe('message');
    expect(result.message).not.toHaveProperty('blocks');
    expect(result).not.toHaveProperty('usage');
    expect(result.message.model).toBe('test-model');
    expect(result.message.stop_reason).toBe('end_turn');
    expect(result.message.stop_sequence).toBeNull();
    expect(result.message.usage).toEqual(TEST_USAGE);
    expect(result.message.content).toEqual([
      { type: 'text', text: 'Hello', citations: null },
    ]);
    expect(result.message.container).toBeNull();
    expect(result.message.context_management).toBeNull();
  });

  it('sets requestId when provided', () => {
    const result = createAssistantMessage(TEST_ASSEMBLED, 'req-abc');

    expect(result.requestId).toBe('req-abc');
  });

  it('leaves requestId undefined when not provided', () => {
    const result = createAssistantMessage(TEST_ASSEMBLED);

    expect(result.requestId).toBeUndefined();
  });

  // 【補足】responseGroupId は「1 回の応答としてまとめて扱う単位」を表すホスト側の ID。
  // 同じグループでも各メッセージの uuid は別々で、API 由来の message.id とも別物であり、
  // message（API に送る本文）の中には入らないことを確認する。指定しなければフィールド自体が無い。
  it('keeps host response identity separate from upstream payload and message uuid', () => {
    const first = createAssistantMessage(
      TEST_ASSEMBLED,
      'request-1',
      undefined,
      undefined,
      'response-group-1',
    );
    const second = createAssistantMessage(
      TEST_ASSEMBLED,
      'request-1',
      undefined,
      undefined,
      'response-group-1',
    );
    expect(first.responseGroupId).toBe('response-group-1');
    expect(second.responseGroupId).toBe(first.responseGroupId);
    expect(second.uuid).not.toBe(first.uuid);
    expect(first.message.id).toBe(TEST_ASSEMBLED.messageId);
    expect(first.message).not.toHaveProperty('responseGroupId');
    expect(createAssistantMessage(TEST_ASSEMBLED)).not.toHaveProperty(
      'responseGroupId',
    );
  });

  it('preserves content blocks exactly', () => {
    const assembled: ModelMessage = {
      ...TEST_ASSEMBLED,
      blocks: [
        { type: 'text' as const, text: 'block 1' },
        { type: 'text' as const, text: 'block 2' },
      ],
    };

    const result = createAssistantMessage(assembled);

    expect(result.message.content).toHaveLength(2);
    expect(result.message.content[0]).toEqual({
      type: 'text',
      text: 'block 1',
      citations: null,
    });
    expect(result.message.content[1]).toEqual({
      type: 'text',
      text: 'block 2',
      citations: null,
    });
  });
});

// 【補足】API エラー時に表示用の合成 assistant メッセージ（model: '<synthetic>'）を作る関数のテスト。
// エラーコードや代替メッセージを保存しておくことで、セッション再開時に利用者の言語（locale）に合わせて
// エラー表示を描画し直せる。
describe('createAssistantAPIErrorMessage', () => {
  it('persists display metadata for locale-aware resume rendering', () => {
    const result = createAssistantAPIErrorMessage({
      content: 'Dynamic content-filtered message',
      error: 'unknown',
      displayErrorCode: 406,
      errorFallbackMessage: 'Session blocked',
      isContentFilteredMessage: true,
    });

    expect(result).toEqual(
      expect.objectContaining({
        isApiErrorMessage: true,
        isContentFilteredMessage: true,
        displayErrorCode: 406,
        errorFallbackMessage: 'Session blocked',
        message: expect.objectContaining({
          model: '<synthetic>',
          content: [{ type: 'text', text: 'Dynamic content-filtered message' }],
        }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// createUserMessage
// （createUserMessage（user メッセージの生成））
// ---------------------------------------------------------------------------

describe('createUserMessage', () => {
  it('creates a UserMessage with content as string', () => {
    const result = createUserMessage('Hello world');

    expect(result.type).toBe('user');
    expect(result.message.role).toBe('user');
    expect(result.message.content).toBe('Hello world');
  });

  it('generates uuid and timestamp by default', () => {
    const result = createUserMessage('test');

    expect(result.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(new Date(result.timestamp).toISOString()).toBe(result.timestamp);
  });

  it('allows uuid and timestamp to be overridden via options', () => {
    const result = createUserMessage('test', {
      uuid: 'custom-uuid',
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    expect(result.uuid).toBe('custom-uuid');
    expect(result.timestamp).toBe('2026-01-01T00:00:00.000Z');
  });

  // 【補足】isMeta（メタ情報）/ isVisibleInTranscriptOnly（表示専用）/ isCompactSummary（圧縮の要約）などの
  // フラグ、権限モード、発生元（origin）がオプションからそのままメッセージに写されることの確認。
  it('passes through transcript flags, permissionMode, and origin', () => {
    const result = createUserMessage('test', {
      isMeta: true,
      isVisibleInTranscriptOnly: true,
      isCompactSummary: true,
      permissionMode: 'auto',
      origin: { kind: 'human' },
    });

    expect(result.isMeta).toBe(true);
    expect(result.isVisibleInTranscriptOnly).toBe(true);
    expect(result.isCompactSummary).toBe(true);
    expect(result.permissionMode).toBe('auto');
    expect(result.origin).toEqual({ kind: 'human' });
  });

  // 【補足】スラッシュコマンド等でプロンプトが展開されても、利用者が実際に打った元の入力（空白・改行も含む）を
  // humanInput として保持できることの確認（履歴表示や再編集で原文を出すため）。
  it('preserves the exact original human input when provided', () => {
    const result = createUserMessage('expanded prompt', {
      humanInput: {
        text: '/skill   keep\n  formatting',
        mode: 'prompt',
      },
    });

    expect(result.humanInput).toEqual({
      text: '/skill   keep\n  formatting',
      mode: 'prompt',
    });
  });

  it('omits the human input snapshot by default', () => {
    expect(createUserMessage('plain prompt').humanInput).toBeUndefined();
  });

  // 【補足】利用者が選んだ業務上のモデル区分（businessModelKey）は JSON 保存されるが、API に送る message には入らない。
  // JSON.parse(JSON.stringify(...)) はディスク保存→読み込みを模した往復変換。
  it('persists the selected business model without adding it to model messages', () => {
    const user = createUserMessage('prompt', {
      requestSetId: 'task-1',
      businessModelKey: 'ultimate',
    });
    expect(JSON.parse(JSON.stringify(user)).businessModelKey).toBe('ultimate');
    expect(user.message).not.toHaveProperty('businessModelKey');
    expect(createUserMessage('old prompt')).not.toHaveProperty(
      'businessModelKey',
    );
  });

  it('preserves the Task correlation id when provided', () => {
    expect(
      createUserMessage('prompt', { requestSetId: 'task-1' }).requestSetId,
    ).toBe('task-1');
  });
});

// ---------------------------------------------------------------------------
// createToolResultMessage
// （createToolResultMessage（ツール結果をまとめた user メッセージの生成））
// ---------------------------------------------------------------------------

describe('createToolResultMessage', () => {
  // 【補足】成功 1 件・エラー 1 件のツール結果。並列ツール呼び出しで複数の結果が 1 メッセージにまとまるケースを表す。
  const toolResults: ToolResultBlock[] = [
    {
      type: 'tool_result',
      tool_use_id: 'tu_123',
      content: 'some result text',
      is_error: false,
    },
    {
      type: 'tool_result',
      tool_use_id: 'tu_456',
      content: 'error output',
      is_error: true,
    },
  ];

  it('creates a UserMessage with content as ToolResultBlockParam[]', () => {
    const result = createToolResultMessage(toolResults, 'assistant-uuid');

    expect(result.type).toBe('user');
    expect(result.message.role).toBe('user');
    expect(Array.isArray(result.message.content)).toBe(true);

    const content = result.message.content as Array<{
      type: string;
      tool_use_id: string;
      content: string;
      is_error: boolean;
    }>;
    expect(content).toHaveLength(2);
  });

  // 【補足】sourceToolAssistantUUID は「どの assistant メッセージのツール呼び出しへの結果か」を結ぶリンク。
  it('sets sourceToolAssistantUUID to assistantUuid', () => {
    const result = createToolResultMessage(toolResults, 'assistant-uuid');

    expect(result.sourceToolAssistantUUID).toBe('assistant-uuid');
  });

  // 【補足】toolUseResult はツールの構造化された生の結果（例: シェルの stdout/stderr）。モデルに送る文字列とは別に、
  // UI 表示などのためにメッセージ側に保存する。結果が 1 件なら配列にせずそのまま入る。
  it('preserves structured toolUseResult metadata on the user message', () => {
    const result = createToolResultMessage(
      [
        {
          ...toolResults[0],
          toolUseResult: { stdout: 'ok', stderr: '', interrupted: false },
        },
      ],
      'assistant-uuid',
    );

    expect(result.toolUseResult).toEqual({
      stdout: 'ok',
      stderr: '',
      interrupted: false,
    });
  });

  // 【補足】readOutputReplacement は、ツール出力をファイルに退避した場合などの置き換え先パス【推測】。
  // 複数結果のとき、値の無い位置は null で埋めて結果の順番と位置を揃える（[null, '/actual.txt']）。
  // API に送る tool_result ブロックには入らず、指定が無ければフィールド自体が無いことも確認する。
  it('keeps replacement paths aligned without changing semantic or model output', () => {
    const result = createToolResultMessage(
      [
        toolResults[0],
        {
          ...toolResults[1],
          toolUseResult: ['arbitrary', 'payload'],
          readOutputReplacement: '/actual.txt',
        },
      ],
      'assistant-uuid',
    );
    const persisted = JSON.parse(JSON.stringify(result));
    expect(persisted.readOutputReplacement).toEqual([null, '/actual.txt']);
    expect(persisted.toolUseResult[1]).toEqual(['arbitrary', 'payload']);
    expect(persisted.message.content[1]).not.toHaveProperty(
      'readOutputReplacement',
    );
    expect(
      createToolResultMessage(toolResults, 'assistant-uuid'),
    ).not.toHaveProperty('readOutputReplacement');
  });

  // 【補足】MCP ツールが返す _meta（例: UI リソースの URI）や structuredContent はホスト向けのメタデータとして
  // mcpMeta に保存し、意味上の結果（toolUseResult）とは分けて持つ。
  it('persists MCP host metadata beside a single semantic result', () => {
    const result = createToolResultMessage(
      [
        {
          ...toolResults[0],
          toolUseResult: [{ type: 'text', text: 'semantic' }],
          mcpMeta: {
            _meta: { ui: { resourceUri: 'ui://example/app' } },
            structuredContent: { value: 1 },
          },
        },
      ],
      'assistant-uuid',
    );

    expect(result.toolUseResult).toEqual([{ type: 'text', text: 'semantic' }]);
    expect(result.mcpMeta).toEqual({
      _meta: { ui: { resourceUri: 'ui://example/app' } },
      structuredContent: { value: 1 },
    });
  });

  // 【補足】以下 3 つは並列ツール呼び出し（複数結果）のとき、一部の結果にだけ値がある「疎な」配列でも
  // 位置がずれないこと（何番目の結果の値かが分かること）の確認。
  it('preserves sparse mcpMeta positions for parallel tool calls', () => {
    const result = createToolResultMessage(
      [
        toolResults[0],
        {
          ...toolResults[1],
          mcpMeta: { structuredContent: { value: 2 } },
        },
      ],
      'assistant-uuid',
    );

    expect(result.mcpMeta).toEqual([null, { structuredContent: { value: 2 } }]);
  });

  it('preserves sparse toolUseResult positions for parallel tool calls', () => {
    const result = createToolResultMessage(
      [
        {
          ...toolResults[0],
          toolUseResult: undefined,
        },
        {
          ...toolResults[1],
          toolUseResult: { stdout: 'late', stderr: '', interrupted: false },
        },
      ],
      'assistant-uuid',
    );

    expect(result.toolUseResult).toEqual([
      undefined,
      { stdout: 'late', stderr: '', interrupted: false },
    ]);
  });

  // 【補足】ツールが拒否された種類（toolDenialKind）と利用者のコメント（userFeedback）はメッセージ側に保存し、
  // API に送る content ブロックは元のまま（余計なフィールドが混ざらない）であることの確認。
  it('preserves denial kind metadata without adding it to API content blocks', () => {
    const result = createToolResultMessage(
      [
        {
          ...toolResults[1],
          toolDenialKind: 'user-rejected',
          userFeedback: 'Use a different approach',
        },
      ],
      'assistant-uuid',
    );

    expect(result.toolDenialKind).toBe('user-rejected');
    expect(result.userFeedback).toBe('Use a different approach');
    expect(result.message.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'tu_456',
        content: 'error output',
        is_error: true,
      },
    ]);
  });

  it('preserves sparse denial kinds for parallel tool calls', () => {
    const result = createToolResultMessage(
      [
        toolResults[0],
        {
          ...toolResults[1],
          toolDenialKind: 'permission-rule',
          userFeedback: 'Try another tool',
        },
      ],
      'assistant-uuid',
    );

    expect(result.toolDenialKind).toEqual([undefined, 'permission-rule']);
    expect(result.userFeedback).toEqual([undefined, 'Try another tool']);
  });

  // 【補足】テスト名の訳:「ツール領域の本文は会話（履歴）境界で変換され、さらに会話からモデルリクエストへ
  // 変換されても元の内容を変更しない」。手順:
  //   1. ツール側の形式（camelCase: cacheControl, mediaType）の部品を Object.freeze で凍結して用意
  //      （凍結しておけば、関数が元オブジェクトを書き換えようとした場合に検出できる）
  //   2. toolResultPartToTranscriptBlock で履歴形式（snake_case: cache_control, media_type）に変換されることを確認
  //   3. createToolResultMessage 経由でも同じ変換結果になることを確認
  //   4. transcriptInputToModelBlock で逆変換すると元の部品と等しくなる（往復で情報が失われない）ことを確認
  //   5. 変換結果は元と別オブジェクトで、元の値は変わっていないことを確認
  // throw の中国語は「ツール結果ブロックが生成されるべき」「ツール結果の内容配列が保持されるべき」の意（型の絞り込み用）。
  it('工具域正文在会话边界转换，再从会话进入模型请求且不修改源内容', () => {
    const parts = Object.freeze([
      Object.freeze({
        type: 'text' as const,
        text: 'before',
        cacheControl: Object.freeze({ type: 'ephemeral' as const, ttl: '5m' }),
      }),
      Object.freeze({
        type: 'image' as const,
        source: Object.freeze({
          type: 'base64' as const,
          mediaType: 'image/png',
          data: 'abc',
        }),
        cacheControl: Object.freeze({ type: 'ephemeral' as const, ttl: '1h' }),
      }),
      Object.freeze({
        type: 'image' as const,
        source: Object.freeze({
          type: 'url' as const,
          url: 'https://assets.example.test/tool.png',
        }),
      }),
    ] as const) satisfies readonly ToolResultContentPart[];
    const expected = [
      {
        type: 'text',
        text: 'before',
        cache_control: { type: 'ephemeral', ttl: '5m' },
      },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'abc' },
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
      {
        type: 'image',
        source: { type: 'url', url: 'https://assets.example.test/tool.png' },
      },
    ];
    expect(parts.map(toolResultPartToTranscriptBlock)).toEqual(expected);
    const message = createToolResultMessage(
      [
        {
          type: 'tool_result',
          tool_use_id: 'image-call',
          content: parts,
          is_error: true,
        },
      ],
      'assistant-image',
    );
    if (typeof message.message.content === 'string')
      throw new Error('应生成工具结果块');
    const block = message.message.content[0];
    if (block.type !== 'tool_result' || typeof block.content === 'string') {
      throw new Error('应保留工具结果内容数组');
    }
    expect(block).toEqual({
      type: 'tool_result',
      tool_use_id: 'image-call',
      content: expected,
      is_error: true,
    });
    expect(block.content.map(transcriptInputToModelBlock)).toEqual(parts);
    expect(block.content[0]).not.toBe(parts[0]);
    expect(block.content[1]).not.toBe(parts[1]);
    expect(parts[1].source).toEqual({
      type: 'base64',
      mediaType: 'image/png',
      data: 'abc',
    });
    expect(parts[0]).toHaveProperty('cacheControl.ttl', '5m');
  });

  // 【補足】is_error はエラーのときだけ付け、成功時は is_error: false を書かずにフィールド自体を省略する。
  it('maps each result to a tool_result block and only marks errors', () => {
    const result = createToolResultMessage(toolResults, 'assistant-uuid');

    const content = result.message.content as Array<{
      type: string;
      tool_use_id: string;
      content: string;
      is_error?: boolean;
    }>;

    expect(content[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'tu_123',
      content: 'some result text',
    });
    expect(content[1]).toEqual({
      type: 'tool_result',
      tool_use_id: 'tu_456',
      content: 'error output',
      is_error: true,
    });
  });

  it('generates uuid and timestamp', () => {
    const result = createToolResultMessage(toolResults, 'assistant-uuid');

    expect(result.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(new Date(result.timestamp).toISOString()).toBe(result.timestamp);
  });
});

// ---------------------------------------------------------------------------
// createSystemMessage
// （createSystemMessage（system メッセージの生成））
// ---------------------------------------------------------------------------

describe('createSystemMessage', () => {
  it('sets type, subtype, content, and level', () => {
    const result = createSystemMessage('init', 'Session started', 'info');

    expect(result.type).toBe('system');
    expect(result.subtype).toBe('init');
    expect(result.content).toBe('Session started');
    expect(result.level).toBe('info');
  });

  it('defaults level to info when not provided', () => {
    const result = createSystemMessage('status', 'All good');

    expect(result.level).toBe('info');
  });

  it('allows level to be set to error', () => {
    const result = createSystemMessage('error', 'Something failed', 'error');

    expect(result.level).toBe('error');
  });

  it('generates uuid and timestamp', () => {
    const result = createSystemMessage('informational', 'test');

    expect(result.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(new Date(result.timestamp).toISOString()).toBe(result.timestamp);
  });
});

// ---------------------------------------------------------------------------
// transcriptToMessage
// （transcriptToMessage（保存済みトランスクリプト → 実行時メッセージ、セッション再開時））
// ---------------------------------------------------------------------------

describe('transcriptToMessage', () => {
  // 【補足】ディスク保存形式のエントリー。parentUuid / logicalParentUuid（会話ツリー上の親）や
  // isSidechain（サブエージェント等の脇道の会話か）は保存時の構造情報で、実行時メッセージには不要。
  const baseEntry: TranscriptMessage = {
    type: 'user',
    uuid: 'entry-uuid',
    timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'user', content: 'Hello' },
    cwd: '/home/user',
    sessionId: 'session-1',
    userType: 'external',
    version: '1.0.0',
    parentUuid: 'parent-uuid',
    logicalParentUuid: 'logical-parent-uuid',
    isSidechain: true,
  };

  it('strips parentUuid, logicalParentUuid, and isSidechain', () => {
    const result = transcriptToMessage(baseEntry);

    expect(result).not.toHaveProperty('parentUuid');
    expect(result).not.toHaveProperty('logicalParentUuid');
    expect(result).not.toHaveProperty('isSidechain');
  });

  it('preserves all other fields', () => {
    const result = transcriptToMessage(baseEntry);

    expect(result.type).toBe('user');
    expect(result.uuid).toBe('entry-uuid');
    expect(result.timestamp).toBe('2026-01-01T00:00:00.000Z');
    expect(result.cwd).toBe('/home/user');
    expect(result.sessionId).toBe('session-1');
    expect(result.version).toBe('1.0.0');

    // Check that message content is preserved
    // message の内容が保持されていることを確認
    expect(
      (result as { message: { role: string; content: string } }).message,
    ).toEqual({
      role: 'user',
      content: 'Hello',
    });
  });

  // 【補足】セッション再開時に、保存されていた responseGroupId が失われないことの確認。
  it('preserves persisted assistant response groups when resuming history', () => {
    const assistant = createAssistantMessage(
      TEST_ASSEMBLED,
      undefined,
      undefined,
      undefined,
      'persisted-response-group',
    );
    const resumed = transcriptToMessage({
      ...baseEntry,
      ...assistant,
    } as TranscriptMessage);
    expect(resumed).toMatchObject({
      type: 'assistant',
      uuid: assistant.uuid,
      responseGroupId: 'persisted-response-group',
      message: { id: TEST_ASSEMBLED.messageId },
    });
  });

  // 【補足】テスト名の訳:「古い user メッセージを復元するとき、フォルダー目印だけを取り除き、その他の内容と
  // 元の履歴は保持する」。旧形式では content に additional_folder（追加作業フォルダーの目印）ブロックが
  // 入っていたが、現在は不要なので読み込み時に除去する。未知のブロック（future_metadata）は残し、
  // structuredClone で取ったコピーと比較して入力オブジェクトが変更されていないことも確認する。
  it('恢复旧用户消息时只移除文件夹标记，保留其他内容和原始历史', () => {
    const retained = [
      { type: 'text', text: '检查附件引用的文件夹' },
      { type: 'image', source: { type: 'url', url: 'https://example.com/image.png' } },
      { type: 'tool_result', tool_use_id: 'tool-1', content: 'done' },
      { type: 'future_metadata', value: 'preserved' },
    ];
    const entry = {
      ...baseEntry,
      message: {
        role: 'user',
        content: [
          retained[0],
          { type: 'additional_folder', paths: ['/workspace/extra'] },
          ...retained.slice(1),
        ],
      },
    } as unknown as TranscriptMessage;
    const original = structuredClone(entry);

    expect(transcriptToMessage(entry)).toMatchObject({
      uuid: entry.uuid,
      sessionId: entry.sessionId,
      message: { role: 'user', content: retained },
    });
    expect(entry).toEqual(original);
  });

  // 【補足】テスト名の訳:「旧フォルダー目印だけを含むメッセージは空の内容として復元し、メッセージの識別子（uuid）は保持する」。
  // メッセージ自体を消すと会話ツリーの親子関係が壊れるため、空にして残す【推測】。
  it('仅含旧文件夹标记的消息恢复为空内容，保留消息身份', () => {
    const entry = {
      ...baseEntry,
      message: {
        role: 'user',
        content: [{ type: 'additional_folder', paths: ['/workspace/extra'] }],
      },
    } as unknown as TranscriptMessage;

    expect(transcriptToMessage(entry)).toMatchObject({
      uuid: entry.uuid,
      message: { role: 'user', content: [] },
    });
  });

  it('preserves optional fields like gitBranch and agentId', () => {
    const entryWithOptionals: TranscriptMessage = {
      ...baseEntry,
      gitBranch: 'main',
      agentId: 'agent-1',
    };

    const result = transcriptToMessage(entryWithOptionals);

    expect(result.gitBranch).toBe('main');
    expect(result.agentId).toBe('agent-1');
  });
});
