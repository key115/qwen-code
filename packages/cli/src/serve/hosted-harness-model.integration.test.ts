/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedContextCompression } from './hosted-context-compression.js';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';

// 【補足】このファイルの役割: hosted-harness-model.ts の runHostedHarnessTextTurn（Hosted Harness で
// ツール無しのテキストターンを 1 回実行するエントリポイント）の結合テスト（integration test）。
// モデルをモックせず、ローカルに OpenAI 互換の偽 HTTP サーバーを立てて、本物の設定読み込み・
// コンテンツ生成器（LLM クライアント）・ストリーミング解析・履歴変換を通す。テスト側は偽サーバーが受け取った
// リクエスト本文（requests）を見て、「実際にプロバイダーへ何が送られたか（on the wire）」を検証する。
// 主な検証内容:
//   - 素のテキストターンが完了し、tools を送らないこと
//   - 本物のチャット圧縮（HostedContextCompression）の結果が、セッションを開き直した後の次のリクエストに使われること
//   - トークン使用量とコンテキストウィンドウサイズの記録、モデル切り替え、推論（reasoning）Part の引き継ぎ
//   - 未回答のターンを履歴から省き、回答済みのターンは残すこと
//   - システム指示内の並び順（コア → エージェント → プロジェクト）
// 【補足】describe で囲まずトップレベルに it を並べている。beforeEach/afterEach もファイル全体に掛かる。

// 【補足】各テストで共有する可変状態。
//   - root: 一時ディレクトリ（設定・ランタイム・トランスクリプトの置き場）
//   - server: 偽の OpenAI 互換サーバー
//   - reply / promptTokens: 偽サーバーが返す応答テキストと prompt_tokens（テストごとに差し替え可能）
//   - requests: 偽サーバーが受け取ったリクエスト本文の記録（送信内容の検証に使う）

let root: string;
let server: Server;
let reply: string;
let promptTokens: number;
let requests: Array<{
  model?: string;
  messages: Array<{
    role: string;
    content: unknown;
    reasoning_content?: string;
  }>;
  tools?: unknown[];
}>;

// 【補足】各テストの前に、偽サーバーを起動して環境変数と settings.json を用意する。
// 偽サーバーの動作:
//   - stream が true でないリクエスト（例: チャット圧縮の要約生成）→ 通常の chat.completion JSON を 1 回で返す
//   - stream: true のリクエスト（通常のターン）→ Server-Sent Events（SSE, `data: ...` 行の連続）で
//     (1) 推論テキスト reasoning_content、(2) 本文 reply、(3) finish_reason: 'stop'、(4) usage だけのチャンク、
//     最後に `data: [DONE]` を送る（OpenAI のストリーミング応答の形を再現）
// listen(0) はポート番号を OS に自動で割り当てさせる指定で、テストの並列実行時にもポートが衝突しない。
// 環境変数で設定ディレクトリ（QWEN_HOME）・ランタイムディレクトリを一時領域に向け、ユーザーの実環境を汚さない。
// settings.json には 2 つのモデル定義を置く:
//   - 'pr12713-fixture'（既定モデル、contextWindowSize 65536）
//   - 'definition-model'（切り替え先、contextWindowSize 32768）
// 両者の容量を変えておくことで、どちらのモデルの設定が使われたかを使用量記録から判別できる。
// （'pr12713' という名前は、元になった PR 番号の再現テスト由来と思われる【推測】）
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'pr12713-model-repro-'));
  requests = [];
  reply = 'HOSTED_TEXT_OK';
  promptTokens = 37;
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    if (body.stream !== true) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'fixture',
          object: 'chat.completion',
          model: 'pr12713-fixture',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: reply },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 11,
            total_tokens: promptTokens + 11,
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finishReason] of [
      [{ role: 'assistant', reasoning_content: 'HOSTED_REASONING_OK' }, null],
      [{ content: reply }, null],
      [{}, 'stop'],
    ]) {
      res.write(
        `data: ${JSON.stringify({
          id: 'fixture',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'pr12713-fixture',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`,
      );
    }
    res.write(
      `data: ${JSON.stringify({
        id: 'fixture',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'pr12713-fixture',
        choices: [],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 11,
          total_tokens: promptTokens + 11,
        },
      })}\n\n`,
    );
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  vi.stubEnv('QWEN_HOME', path.join(root, 'config'));
  vi.stubEnv('QWEN_RUNTIME_DIR', path.join(root, 'runtime'));
  vi.stubEnv('OPENAI_API_KEY', 'pr12713-fixture-key');
  vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${address.port}/v1`);
  vi.stubEnv('OPENAI_MODEL', 'pr12713-fixture');
  vi.stubEnv('QWEN_MODEL', 'pr12713-fixture');
  await mkdir(path.join(root, 'config'));
  await writeFile(
    path.join(root, 'config', 'settings.json'),
    JSON.stringify({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'pr12713-fixture' },
      telemetry: { enabled: false },
      modelProviders: {
        openai: [
          {
            id: 'definition-model',
            envKey: 'OPENAI_API_KEY',
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            generationConfig: { contextWindowSize: 32_768 },
          },
          {
            id: 'pr12713-fixture',
            envKey: 'OPENAI_API_KEY',
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            generationConfig: { contextWindowSize: 65_536 },
          },
        ],
      },
    }),
  );
});

// 【補足】各テストの後に、モックと環境変数を戻し、偽サーバーを閉じて一時ディレクトリを消す。
// closeAllConnections() で keep-alive 接続を強制的に切らないと server.close() が終わらないことがある。
// rm の maxRetries/retryDelay は、ファイルがまだ使用中で削除に失敗した場合（Windows 等）の再試行。
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  });
});

// 【補足】セッション履歴の 1 件（ChatRecord、トランスクリプト JSONL の 1 行に相当）を作るヘルパー。
// 記録上の type は 'assistant' だが、message.role は Gemini 形式の 'model' になる点に注意。
function record(type: 'user' | 'assistant', text: string): ChatRecord {
  return {
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: randomUUID(),
    timestamp: new Date().toISOString(),
    type,
    cwd: process.cwd(),
    version: 'hosted-harness/1',
    message: {
      role: type === 'user' ? 'user' : 'model',
      parts: [{ text }],
    },
  };
}

// 【補足】既定設定でテキストターンを 1 回実行するヘルパー。プロンプトは常に 'CURRENT_PROMPT'。
// AbortSignal.timeout(15_000) は 15 秒で自動的に中断される中断シグナル（AbortSignal）で、
// 偽サーバーが応答しない等でテストが無限に待つのを防ぐ。
function turn(history: ChatRecord[] = []) {
  return runHostedHarnessTextTurn({
    sessionId: randomUUID(),
    cwd: root,
    history,
    prompt: 'CURRENT_PROMPT',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
  });
}

// 【補足】最も基本的なケース: 履歴なしのターンが偽サーバーの応答テキストで完了し、
// リクエストは 1 回だけで、ツール定義（tools）を送らないこと（ツール無しターンであること）を検証する。
it('completes a real hosted no-tool text turn', async () => {
  await expect(turn()).resolves.toMatchObject({ text: 'HOSTED_TEXT_OK' });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.tools ?? []).toEqual([]);
});

// 【補足】本物の圧縮エンジンで履歴を圧縮し、セッションを開き直した後の次のリクエストに、
// ジャーナル（永続化された記録）から復元した圧縮スナップショットが使われることを検証する。手順:
//   1. LocalManagedSessionResourceStore でローカルのリソースストアを作り、定義（definition）を公開して
//      openManagedSession でマネージドセッションを新規作成する
//   2. 長い user/assistant 記録（'RAW_BEFORE_COMPRESSION' の繰り返し）と、ターン完了を表す system 記録
//      （subtype 'turn_result'）をセッションのシンク（sink）に書き込む
//   3. HostedContextCompression で圧縮を受け付け（admit）、完了を待つ。偽サーバーは要約として
//      '<state_snapshot>…MANUAL_MEMORY_BLUE…</state_snapshot>' を返すよう reply を差し替えておく。
//      圧縮用リクエストには元の生テキストが含まれていること、結果が 'compressed' であることを確認
//   4. セッションを閉じ、別のワーカー ID（'replacement'、別プロセスが引き継いだ想定）で開き直す
//   5. projectModelRecords() で復元した履歴を使って次のターンを実行し、そのリクエストに要約
//      （MANUAL_MEMORY_BLUE）が含まれ、圧縮前の生テキストは含まれないことを確認
//   6. 圧縮しても元の user/assistant 記録自体はジャーナル上に残っている（2 件）ことを確認
// 第 3 引数の 30_000 はこのテストのタイムアウト（ミリ秒）。圧縮と再オープンを含むので既定より長くしている。
it('uses the real compression engine and restores its journal snapshot in the next provider request after reopening', async () => {
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const definitionRef = await resources.publish(
    'definition',
    Buffer.from('{}'),
  );
  const options = {
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'manual-transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
  };
  let managed = await openManagedSession({
    ...options,
    create: {
      definitionRef,
      rootSnapshotRef: definitionRef,
      createdBy: 'test',
    },
  });
  try {
    const promptId = randomUUID();
    for (const type of ['user', 'assistant'] as const)
      await managed.sink.write({
        ...record(type, 'RAW_BEFORE_COMPRESSION '.repeat(1_000)),
        sessionId: sessionKey.sessionId,
        daemonPromptId: promptId,
      });
    await managed.sink.write({
      ...record('user', ''),
      sessionId: sessionKey.sessionId,
      type: 'system',
      subtype: 'turn_result',
      message: undefined,
      systemPayload: {
        promptId,
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: Date.now(),
      },
    });
    const compression = new HostedContextCompression({
      session: managed,
      cwd: root,
      instructions: async () => 'Remember the requested color.',
      busy: () => false,
      hasPendingHooks: () => false,
    });
    const operationId = randomUUID();
    reply =
      '<state_snapshot><overall_goal>MANUAL_MEMORY_BLUE</overall_goal></state_snapshot>';
    promptTokens = 12_000;
    await compression.admit({ operationId, expectedCompactionRevision: 0 });
    await compression.wait();
    expect(compression.status(operationId)).toMatchObject({
      outcome: 'compressed',
    });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0])).toContain('RAW_BEFORE_COMPRESSION');
    await managed.close();
    managed = await openManagedSession({ ...options, workerId: 'replacement' });
    reply = 'HOSTED_TEXT_OK';
    promptTokens = 37;
    const result = await runHostedHarnessTextTurn({
      sessionId: sessionKey.sessionId,
      cwd: root,
      history: await managed.sink.projectModelRecords(),
      prompt: 'Use the remembered color.',
      promptId: randomUUID(),
      signal: AbortSignal.timeout(15_000),
    });
    expect(result.text).toBe('HOSTED_TEXT_OK');
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1])).toContain('MANUAL_MEMORY_BLUE');
    expect(JSON.stringify(requests[1])).not.toContain('RAW_BEFORE_COMPRESSION');
    expect(
      (await managed.sink.project()).filter(
        (entry) => entry.type === 'user' || entry.type === 'assistant',
      ),
    ).toHaveLength(2);
  } finally {
    await managed.close();
  }
}, 30_000);

// 【補足】プロバイダーが返したトークン使用量（usage）が、Gemini 形式の名前（promptTokenCount 等）に正規化され、
// 設定から解決したコンテキストウィンドウサイズ（既定モデルの 65536）と一緒に記録されることを検証する。
// modelScope はモデル試行（attempt）を記録するフックで、ここではモック。beginMainAttempt が返す関数 complete が
// 試行終了時に (成功フラグ, 使用量の配列) で呼ばれるので、その引数を確認する。
// この記録はコンテキスト使用率の表示や圧縮判断の材料になるため、値と容量の取り違えは誤った判断につながる。
it('persists normalized provider prompt usage with the resolved configured capacity', async () => {
  const complete = vi.fn().mockResolvedValue(undefined);
  await runHostedHarnessTextTurn({
    sessionId: randomUUID(),
    cwd: root,
    history: [],
    prompt: 'CURRENT_PROMPT',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
    modelScope: {
      bindBudget: vi.fn(),
      evaluate: vi.fn(),
      diagnosticsEnabled: false,
      beginMainAttempt: vi.fn().mockResolvedValue(complete),
    },
  });
  expect(complete).toHaveBeenCalledWith(true, [
    expect.objectContaining({
      promptTokenCount: 37,
      candidatesTokenCount: 11,
      totalTokenCount: 48,
      contextWindowSize: 65_536,
    }),
  ]);
});

// 【補足】同じセッションで 1 回目は既定モデル、2 回目は modelSelection で 'definition-model' を選んだとき、
// 2 回目のリクエストのモデル名と容量（32768）が切り替わり、かつ 1 回目の会話履歴は引き継がれることを検証する。
// OpenAI 形式では user の content はパーツ配列、assistant の content は文字列で送られる点もあわせて確認している。
it('changes the next request model and capacity while retaining Session history', async () => {
  const sessionId = randomUUID();
  const first = await runHostedHarnessTextTurn({
    sessionId,
    cwd: root,
    history: [],
    prompt: 'FIRST_MODEL_MESSAGE',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
  });
  const complete = vi.fn().mockResolvedValue(undefined);
  const result = await runHostedHarnessTextTurn({
    sessionId,
    cwd: root,
    history: [
      record('user', 'FIRST_MODEL_MESSAGE'),
      record('assistant', first.text),
    ],
    prompt: 'SECOND_MODEL_MESSAGE',
    promptId: randomUUID(),
    signal: AbortSignal.timeout(15_000),
    modelSelection: { modelId: 'definition-model', revision: 1 },
    modelScope: {
      bindBudget: vi.fn(),
      evaluate: vi.fn(),
      diagnosticsEnabled: false,
      beginMainAttempt: vi.fn().mockResolvedValue(complete),
    },
  });
  expect(result.model).toBe('definition-model');
  expect(requests.map((request) => request.model)).toEqual([
    'pr12713-fixture',
    'definition-model',
  ]);
  expect(requests[1]?.messages).toContainEqual({
    role: 'user',
    content: [{ type: 'text', text: 'FIRST_MODEL_MESSAGE' }],
  });
  expect(requests[1]?.messages).toContainEqual({
    role: 'assistant',
    content: 'HOSTED_TEXT_OK',
  });
  expect(complete).toHaveBeenCalledWith(true, [
    expect.objectContaining({
      promptTokenCount: 37,
      contextWindowSize: 32_768,
    }),
  ]);
});

// 【補足】プロバイダーが返した推論テキスト（reasoning_content）が thought: true の Part として結果に残り、
// それを履歴に入れて次のターンを実行すると、assistant メッセージの reasoning_content として送り返されることを検証する。
// 推論内容の往復を要求する（落とすとエラーや品質低下になる）プロバイダーがあるため【推測】。
// `assistant.message!.parts` の `!` は非 null アサーション（「ここでは null/undefined でない」とコンパイラに伝える）。
it('retains real provider reasoning Parts for the next no-tool request', async () => {
  const result = await turn();
  expect(result.parts).toEqual([
    { text: 'HOSTED_REASONING_OK', thought: true },
    { text: 'HOSTED_TEXT_OK' },
  ]);
  const assistant = record('assistant', '');
  assistant.message!.parts = result.parts;
  await turn([record('user', 'OLD_PROMPT'), assistant]);
  expect(requests).toHaveLength(2);
  expect(requests[1]?.messages).toContainEqual({
    role: 'assistant',
    content: 'HOSTED_TEXT_OK',
    reasoning_content: 'HOSTED_REASONING_OK',
  });
});

// 【補足】さまざまな形の履歴で、現在のプロンプトが最後の user メッセージとして送られ、
// 「未回答の（目に見える回答が無い）ターン」は省かれ、回答済みのターンは残ることを検証する。
// 各要素は [ラベル, 履歴, 送られてはいけないテキスト（omitted）, 送られるべきテキスト（retained）]。
// 背景: テキストのみのターンでは、回答の無い user メッセージを残すと user が連続した不正な会話になったり、
// 中断されたプロンプトをモデルが再度実行しようとしたりする（hosted-harness-model.ts の answered フィルター参照）。
// 'mid_turn_user_message' はターン実行中に追加で届いたユーザーのガイダンスで、そのターンが回答済みなら
// 元のプロンプトと一緒に残る（空の回答で終わったターンは回答扱いされず省かれる）。
it.each([
  [
    'unanswered turn',
    [record('user', 'OLD_UNANSWERED_PROMPT')],
    ['OLD_UNANSWERED_PROMPT'],
    [],
  ],
  [
    'two unanswered turns',
    [record('user', 'FIRST_UNANSWERED'), record('user', 'SECOND_UNANSWERED')],
    ['FIRST_UNANSWERED', 'SECOND_UNANSWERED'],
    [],
  ],
  [
    'completed turn with an empty answer',
    [record('user', 'EMPTY_ANSWER_PROMPT'), record('assistant', '')],
    ['EMPTY_ANSWER_PROMPT'],
    [],
  ],
  [
    'completed turn before an empty answer',
    [
      record('user', 'OLD_PROMPT'),
      record('assistant', 'OLD_RESPONSE'),
      record('user', 'EMPTY_ANSWER_PROMPT'),
      record('assistant', ''),
    ],
    ['EMPTY_ANSWER_PROMPT'],
    ['OLD_PROMPT', 'OLD_RESPONSE'],
  ],
  [
    'completed turn',
    [record('user', 'OLD_PROMPT'), record('assistant', 'OLD_RESPONSE')],
    [],
    ['OLD_PROMPT', 'OLD_RESPONSE'],
  ],
  [
    'completed turn following an unanswered turn',
    [
      record('user', 'OLD_UNANSWERED_PROMPT'),
      record('user', 'OLD_PROMPT'),
      record('assistant', 'OLD_RESPONSE'),
    ],
    ['OLD_UNANSWERED_PROMPT'],
    ['OLD_PROMPT', 'OLD_RESPONSE'],
  ],
  [
    'completed turn with queued guidance following an unanswered turn',
    [
      record('user', 'OLD_UNANSWERED_PROMPT'),
      record('user', 'OLD_PROMPT'),
      {
        ...record('user', 'FIRST_GUIDANCE'),
        subtype: 'mid_turn_user_message' as const,
      },
      {
        ...record('user', 'SECOND_GUIDANCE'),
        subtype: 'mid_turn_user_message' as const,
      },
      record('assistant', 'OLD_RESPONSE'),
    ],
    ['OLD_UNANSWERED_PROMPT'],
    ['OLD_PROMPT', 'FIRST_GUIDANCE', 'SECOND_GUIDANCE', 'OLD_RESPONSE'],
  ],
  [
    'completed turn with guidance after an initial answer',
    [
      record('user', 'OLD_PROMPT'),
      record('assistant', 'INITIAL_RESPONSE'),
      {
        ...record('user', 'LATE_GUIDANCE'),
        subtype: 'mid_turn_user_message' as const,
      },
      record('assistant', 'FINAL_RESPONSE'),
    ],
    [],
    ['OLD_PROMPT', 'INITIAL_RESPONSE', 'LATE_GUIDANCE', 'FINAL_RESPONSE'],
  ],
])(
  'sends the current prompt after a %s',
  async (_label, history, omitted, retained) => {
    await expect(turn(history)).resolves.toMatchObject({
      text: 'HOSTED_TEXT_OK',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools ?? []).toEqual([]);
    const lastUser = requests[0]?.messages
      .filter((m) => m.role === 'user')
      .at(-1);
    expect(JSON.stringify(lastUser?.content)).toContain('CURRENT_PROMPT');
    for (const text of omitted) {
      expect(JSON.stringify(requests[0]?.messages)).not.toContain(text);
    }
    for (const text of retained) {
      expect(JSON.stringify(requests[0]?.messages)).toContain(text);
    }
  },
);

// 【補足】エージェント定義（agentDefinition）でモデルが pin されているとそのモデルでリクエストされること、
// システムメッセージ内の並びが「コアのシステムプロンプト → エージェント指示 → プロジェクトのコンテキスト」になることを検証する。
// エージェント指示の位置が 100 文字より後ろ＝先頭にはコアのプロンプトがあることを意味する。
// 後に置いた指示ほどモデルが優先しがちなため、順序は挙動に影響する【推測】。
it('sends the selected model and preserves core, agent and project instruction order on the wire', async () => {
  await runHostedHarnessTextTurn({
    sessionId: randomUUID(),
    cwd: root,
    history: [],
    prompt: 'hello',
    promptId: randomUUID(),
    signal: new AbortController().signal,
    agentDefinition: {
      agentId: `agent_${'a'.repeat(32)}`,
      revision: '1',
      digest: 'b'.repeat(64),
      model: { id: 'definition-model' },
    },
    agentInstructions: 'D8_AGENT_INSTRUCTION',
    workspaceContext: { read: () => 'D8_PROJECT_CONTEXT' },
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.model).toBe('definition-model');
  const system = JSON.stringify(
    requests[0]?.messages.find((m) => m.role === 'system')?.content,
  );
  const agent = system.indexOf('D8_AGENT_INSTRUCTION');
  expect(agent).toBeGreaterThan(100);
  expect(system.indexOf('D8_PROJECT_CONTEXT')).toBeGreaterThan(agent);
});
