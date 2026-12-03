/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { query, isSDKResultMessage, type SDKUserMessage } from '@qwen-code/sdk';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { fakeServerHostOptions } from '../test-helper.js';
import {
  SDKTestHelper,
  createResultWaiter,
  createSharedTestOptions,
} from './test-helper.js';

// 【補足】このファイルの役割: 「ワークフロー意図（workflow intent）」機能を公開 SDK 経由で E2E 検証する（DW03）。
// ユーザーの発話に "workflow" / "ultracode" キーワードが含まれると、CLI はモデルへのリクエストに
// 「ユーザーのメッセージに "…" キーワードが含まれる。Workflow ツールを使うことを検討せよ」という案内文
// （steering notice、<system-reminder> で包まれる）を付け加える。実装は
// packages/core/src/core/workflow-intent.ts の resolveWorkflowIntent() / buildWorkflowSteeringNotice()。
// 重要な条件: 案内文が付くのは「人間が打った発話」（SDKUserMessage の origin: { kind: 'human' }）だけ。
// origin の無いメッセージ（プログラムが生成したかもしれない入力）や、@ファイル参照で展開されたファイル内容に
// キーワードがあっても付けない。誤ってワークフローを起動させないための安全策で、各テストはこれを確かめる。
// モデルは fake-openai-server.ts の偽サーバーで、送られてきたリクエスト本文（requests）を後から検査する。

// 【補足】偽サーバーが受け取る OpenAI 形式のメッセージ（必要なフィールドだけ）。content は文字列か、
// テキストパートの配列のどちらか。tool_call_id はツール結果メッセージ（role: 'tool'）に付く。
type WireMessage = {
  role: string;
  content?: string | Array<{ text?: string }>;
  tool_call_id?: string;
};

// 【補足】リクエスト本文から「現在のターンのユーザーテキスト」を取り出す。
// 1. 'DW03_' マーカーを含む最後の user メッセージの位置を探す（無ければ最後の user メッセージ）。
// 2. そこから末尾までの user メッセージのテキストを改行で連結する。
// こうすることで、過去ターンの案内文を数えずに済み、そのターンに付いた案内文（system-reminder）だけを
// noticeCount() で数えられる。findLastIndex は ES2023 の配列メソッド（後ろから探す）。
function currentUserText(body: Record<string, unknown>): string {
  const messages = body['messages'] as WireMessage[];
  const text = (message: WireMessage) =>
    typeof message.content === 'string'
      ? message.content
      : (message.content?.map((part) => part.text ?? '').join('\n') ?? '');
  const marker = messages.findLastIndex(
    (message) => message.role === 'user' && text(message).includes('DW03_'),
  );
  const start =
    marker >= 0
      ? marker
      : messages.findLastIndex((message) => message.role === 'user');
  return messages
    .slice(start)
    .filter((message) => message.role === 'user')
    .map(text)
    .join('\n');
}

// 【補足】テキスト中に含まれる案内文（steering notice）の冒頭文の出現回数を数える。0 なら案内文なし。
function noticeCount(text: string): number {
  return (
    text.match(
      /The user's message includes the "(?:workflow|ultracode)" keyword/g,
    ) ?? []
  ).length;
}

describe('DW03: public SDK workflow intent', () => {
  let helper: SDKTestHelper;
  let server: FakeOpenAIServer | undefined;
  let cwd: string;
  let home: string;

  // 【補足】各テストの前に、作業ディレクトリと「隔離された HOME」を用意する。
  // 開発者マシンの ~/.qwen の設定に影響されないよう、HOME/QWEN_HOME を isolated-home に向け、
  // そこにワークフロー有効化・メモリー無効化などのユーザー設定を書く。system.json は
  // システム設定・システム既定値のパスを空の設定に向けるためのダミー。
  beforeEach(async () => {
    helper = new SDKTestHelper();
    cwd = await helper.setup('dw03-sdk');
    home = await helper.mkdir('isolated-home');
    await helper.createFile(
      'isolated-home/settings.json',
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        tools: { workflowsEnabled: true },
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        general: { enableAutoUpdate: false },
        telemetry: { enabled: false },
        model: { skipNextSpeakerCheck: true },
      }),
    );
    await helper.createFile('system.json', '{}');
    await helper.createFile('sample.txt', 'fixture content');
    await helper.createFile('sample-2.txt', 'fixture content second');
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await helper.cleanup();
  });

  // 【補足】query() のオプションを作る関数。server は各テスト内で起動するので、起動後に呼ぶ必要がある
  // （そのため定数ではなく関数にしている。`server!` は「この時点で undefined ではない」という非 null 表明）。
  // env で CLI 子プロセスの環境変数を上書きする: HOME の隔離、ワークフロー有効化（DISABLE_WORKFLOWS=0）、
  // cron 無効化、偽サーバーへの接続先、プロキシ無効化（ローカル接続がプロキシに吸われないように）。
  const options = () => ({
    ...createSharedTestOptions(),
    cwd,
    permissionMode: 'yolo' as const,
    authType: 'openai' as const,
    model: 'fake-model',
    env: {
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: home,
      QWEN_RUNTIME_DIR: join(home, 'runtime'),
      QWEN_CODE_SYSTEM_SETTINGS_PATH: join(cwd, 'system.json'),
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(cwd, 'system.json'),
      QWEN_CODE_DISABLE_WORKFLOWS: '0',
      QWEN_CODE_DISABLE_CRON: '1',
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: server!.baseUrl,
      OPENAI_MODEL: 'fake-model',
      QWEN_MODEL: 'fake-model',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      http_proxy: '',
      https_proxy: '',
    },
  });

  // 【補足】1 つの CLI プロセスで「origin なし → human → origin なし」の 3 ターンを送り、案内文が
  // human のターンだけに付き、しかもそのターン内のツール継続リクエストにも付き続けることを検証する。
  // 偽サーバーの動き: DW03_HUMAN のターンでは read_file を 2 回（ID dw03-read-1, dw03-read-2）順に要求し、
  // まだ結果が返っていない ID があればその tool call を返す。それ以外は 'DW03_DONE' で終える。
  // 期待されるストリーミングリクエストは 5 回:
  //   [0] UNKNOWN_A（案内文 0） [1] HUMAN 初回（1） [2] read-1 の結果付き（1） [3] read-2 の結果付き（1） [4] UNKNOWN_B（0）
  // さらに [1] は "ultracode" が "workflow" より優先されること、[3] に 2 つのツール結果が含まれることも確認する。
  it('only activates the human message in one unknown → human → unknown process, through tool continuations', async () => {
    server = await startFakeOpenAIServer(({ body }) => {
      const messages = body['messages'] as WireMessage[];
      if (currentUserText(body).includes('DW03_HUMAN')) {
        for (const id of ['dw03-read-1', 'dw03-read-2']) {
          if (!messages.some((message) => message.tool_call_id === id)) {
            return {
              toolCalls: [
                fakeToolCall(
                  'read_file',
                  {
                    file_path: join(
                      cwd,
                      id.endsWith('2') ? 'sample-2.txt' : 'sample.txt',
                    ),
                  },
                  id,
                ),
              ],
            };
          }
        }
      }
      return { content: 'DW03_DONE' };
    }, fakeServerHostOptions());

    // 【補足】入力ジェネレーター: 1 通 yield するごとに、そのターンの result が届くまで待ってから次を送る。
    // index === 1（DW03_HUMAN）のときだけ origin: { kind: 'human' } を付ける。
    const waiter = createResultWaiter(3);
    async function* input(): AsyncIterable<SDKUserMessage> {
      const session_id = crypto.randomUUID();
      for (const [index, marker] of [
        'DW03_UNKNOWN_A',
        'DW03_HUMAN',
        'DW03_UNKNOWN_B',
      ].entries()) {
        yield {
          type: 'user',
          session_id,
          parent_tool_use_id: null,
          ...(index === 1 ? { origin: { kind: 'human' as const } } : {}),
          message: {
            role: 'user',
            content: `${marker} workflow ultracode: inspect sample.txt`,
          },
        };
        await waiter.waitForResult(index);
      }
    }
    const session = query({ prompt: input(), options: options() });
    let results = 0;
    try {
      for await (const message of session) {
        if (isSDKResultMessage(message)) {
          expect(message.subtype).toBe('success');
          results++;
          waiter.notifyResult();
        }
      }
    } finally {
      await session.close();
    }
    expect(results).toBe(3);
    const requests = server.requests.filter(
      ({ body }) => body['stream'] === true,
    );
    expect(requests).toHaveLength(5);
    expect(
      requests.map(({ body }) => noticeCount(currentUserText(body))),
    ).toEqual([0, 1, 1, 1, 0]);
    expect(currentUserText(requests[1].body)).toContain('"ultracode" keyword');
    const toolResults = (requests[3].body['messages'] as WireMessage[]).filter(
      (message) => message.role === 'tool',
    );
    expect(toolResults).toHaveLength(2);
    for (const toolResult of toolResults) {
      expect(JSON.stringify(toolResult.content)).toContain('fixture content');
    }
  }, 90_000);

  // 【補足】prompt に単なる文字列を渡す簡易形式では、SDK は origin: human を付けない。
  // そのためキーワードを含んでいても、どのリクエストにも案内文が付かない（すべて 0）ことを確認する。
  it('does not stamp the string convenience prompt as human', async () => {
    server = await startFakeOpenAIServer(
      () => ({ content: 'DW03_DONE' }),
      fakeServerHostOptions(),
    );
    const session = query({
      prompt: 'workflow ultracode: inspect',
      options: options(),
    });
    try {
      for await (const message of session) {
        if (isSDKResultMessage(message))
          expect(message.subtype).toBe('success');
      }
    } finally {
      await session.close();
    }
    expect(server.requests.length).toBeGreaterThan(0);
    expect(
      server.requests.map(({ body }) => noticeCount(currentUserText(body))),
    ).toEqual(server.requests.map(() => 0));
  }, 45_000);

  // 【補足】it.each によるパラメーター化テスト（Java の JUnit @ParameterizedTest に相当）。
  // 各行は [ラベル, 追加するユーザー設定, 期待する案内文の数]。%s にラベルが入ってテスト名になる。
  // - keyword opt-out: ui.disableWorkflowKeywordTrigger でキーワード起動を無効化 → 0
  // - workflows disabled: ワークフロー機能自体を無効化 → 0
  // - named workflows only: 名前付きワークフローのみ許可 → 1。ただし案内文は「{ name, args } で実行せよ」型で、
  //   スクリプト作成や workflow-authoring スキル読み込みの指示を含まないことも確認する。
  // `as const` は配列を読み取り専用タプルとして推論させ、各引数の型（数値リテラル等）を保つため。
  it.each([
    ['keyword opt-out', { ui: { disableWorkflowKeywordTrigger: true } }, 0],
    ['workflows disabled', { tools: { workflowsEnabled: false } }, 0],
    [
      'named workflows only',
      { tools: { workflowsEnabled: true, workflowNameOnly: true } },
      1,
    ],
  ] as const)(
    'uses the actual user setting for %s',
    async (_label, setting, expected) => {
      const settings = JSON.parse(
        await helper.readFile('isolated-home/settings.json'),
      ) as Record<string, unknown>;
      await helper.createFile(
        'isolated-home/settings.json',
        JSON.stringify({ ...settings, ...setting }),
      );
      server = await startFakeOpenAIServer(
        () => ({ content: 'DW03_DONE' }),
        fakeServerHostOptions(),
      );
      const waiter = createResultWaiter(1);
      async function* input(): AsyncIterable<SDKUserMessage> {
        yield {
          type: 'user',
          session_id: crypto.randomUUID(),
          parent_tool_use_id: null,
          origin: { kind: 'human' },
          message: { role: 'user', content: 'ultracode: inspect' },
        };
        await waiter.waitForResult(0);
      }
      const session = query({ prompt: input(), options: options() });
      try {
        for await (const message of session) {
          if (isSDKResultMessage(message)) {
            expect(message.subtype).toBe('success');
            waiter.notifyResult();
          }
        }
      } finally {
        await session.close();
      }
      const requests = server.requests.filter(
        ({ body }) => body['stream'] === true,
      );
      expect(requests).toHaveLength(1);
      const text = currentUserText(requests[0].body);
      expect(noticeCount(text)).toBe(expected);
      if (expected === 1) {
        expect(text).toContain('{ name, args }');
        expect(text).not.toContain('author a script');
        expect(text).not.toContain('load the `workflow-authoring`');
      }
    },
    45_000,
  );

  // 【補足】UserPromptSubmit フック（ユーザー発話の送信前に走るユーザー定義コマンド）が decision: 'block'
  // を返した場合、キーワード付きの human 発話でもモデルが一切呼ばれない（requests が 0 件）ことを検証する。
  // block.mjs は stdin で受け取ったフック入力をファイルに保存してから block を返すので、フックに渡された
  // prompt が案内文で加工されていない元の文字列であることも確認できる。
  it('does not call any model when UserPromptSubmit blocks a human keyword', async () => {
    server = await startFakeOpenAIServer(
      () => ({ content: 'SHOULD_NOT_RUN' }),
      fakeServerHostOptions(),
    );
    await helper.createFile(
      'isolated-home/settings.json',
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        tools: { workflowsEnabled: true },
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        general: { enableAutoUpdate: false },
        telemetry: { enabled: false },
        model: { skipNextSpeakerCheck: true },
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: 'node block.mjs' }] },
          ],
        },
      }),
    );
    await helper.createFile(
      'block.mjs',
      `import { writeFileSync } from 'node:fs';
let input = '';
for await (const chunk of process.stdin) input += chunk;
writeFileSync('dw03-block-input.json', input);
process.stdout.write(JSON.stringify({decision:'block',reason:'DW03_BLOCKED'}));`,
    );
    const waiter = createResultWaiter(1);
    async function* input(): AsyncIterable<SDKUserMessage> {
      yield {
        type: 'user',
        session_id: crypto.randomUUID(),
        parent_tool_use_id: null,
        origin: { kind: 'human' },
        message: { role: 'user', content: 'ultracode: inspect sample.txt' },
      };
      await waiter.waitForResult(0);
    }
    const session = query({ prompt: input(), options: options() });
    let completed = false;
    try {
      for await (const message of session) {
        if (isSDKResultMessage(message)) {
          completed = true;
          waiter.notifyResult();
        }
      }
    } finally {
      await session.close();
    }
    expect(completed).toBe(true);
    expect(
      JSON.parse(await helper.readFile('dw03-block-input.json')),
    ).toMatchObject({
      hook_event_name: 'UserPromptSubmit',
      prompt: 'ultracode: inspect sample.txt',
    });
    expect(server.requests).toHaveLength(0);
  }, 45_000);

  // 【補足】`@context.txt` のファイル参照で展開された内容にキーワードがあっても、それは人間が打った語ではないので
  // 案内文を付けないことを検証する（ファイル内容自体はリクエストに含まれることも確認）。
  // 外部ファイルの文言でワークフローが起動される（一種のプロンプトインジェクション）のを防ぐための仕様。
  it('does not treat expanded file content as the human keyword source', async () => {
    await helper.createFile(
      'context.txt',
      'DW03_EXPANDED_ONLY workflow ultracode',
    );
    server = await startFakeOpenAIServer(
      () => ({ content: 'DW03_DONE' }),
      fakeServerHostOptions(),
    );
    const waiter = createResultWaiter(1);
    async function* input(): AsyncIterable<SDKUserMessage> {
      yield {
        type: 'user',
        session_id: crypto.randomUUID(),
        parent_tool_use_id: null,
        origin: { kind: 'human' },
        message: { role: 'user', content: '@context.txt inspect this context' },
      };
      await waiter.waitForResult(0);
    }
    const session = query({ prompt: input(), options: options() });
    try {
      for await (const message of session) {
        if (isSDKResultMessage(message)) {
          expect(message.subtype).toBe('success');
          waiter.notifyResult();
        }
      }
    } finally {
      await session.close();
    }
    const requests = server.requests.filter(
      ({ body }) => body['stream'] === true,
    );
    expect(requests).toHaveLength(1);
    const text = currentUserText(requests[0].body);
    expect(text).toContain('DW03_EXPANDED_ONLY workflow ultracode');
    expect(noticeCount(text)).toBe(0);
  }, 45_000);

  // 【補足】同じ CLI プロセスを動かしたまま settings.json を書き換え、キーワード起動の無効化設定が
  // 再起動なしで反映される（設定ファイルの監視による再読み込み）ことを検証する。
  // ターン 0: 既定（有効）→ 1、ターン 1: 無効化 → 0、ターン 2: 再び有効 → 1、となるはず。
  it('reloads the keyword opt-out in one live SDK process', async () => {
    server = await startFakeOpenAIServer(
      () => ({ content: 'DW03_DONE' }),
      fakeServerHostOptions(),
    );
    const waiter = createResultWaiter(3);
    const settings = JSON.parse(
      await helper.readFile('isolated-home/settings.json'),
    ) as Record<string, unknown>;
    async function* input(): AsyncIterable<SDKUserMessage> {
      const session_id = crypto.randomUUID();
      for (let index = 0; index < 3; index++) {
        if (index > 0) {
          await helper.createFile(
            'isolated-home/settings.json',
            JSON.stringify({
              ...settings,
              ui: { disableWorkflowKeywordTrigger: index === 1 },
            }),
          );
          // The production watcher debounces file events for 300 ms.
          // 本番の設定ファイル監視（watcher）はファイルイベントを 300ms デバウンスする。
          // 【補足】そのため余裕をもって 1.5 秒待ち、新しい設定が確実に読み込まれてから次の発話を送る。
          await new Promise((resolve) => setTimeout(resolve, 1_500));
        }
        yield {
          type: 'user',
          session_id,
          parent_tool_use_id: null,
          origin: { kind: 'human' },
          message: {
            role: 'user',
            content: `DW03_LIVE_${index} ultracode: inspect`,
          },
        };
        await waiter.waitForResult(index);
      }
    }
    const session = query({ prompt: input(), options: options() });
    let completed = 0;
    try {
      for await (const message of session) {
        if (isSDKResultMessage(message)) {
          expect(message.subtype).toBe('success');
          completed++;
          waiter.notifyResult();
        }
      }
    } finally {
      await session.close();
    }
    expect(completed).toBe(3);
    const requests = server.requests.filter(
      ({ body }) => body['stream'] === true,
    );
    expect(
      requests.map(({ body }) => noticeCount(currentUserText(body))),
    ).toEqual([1, 0, 1]);
  }, 60_000);
});
