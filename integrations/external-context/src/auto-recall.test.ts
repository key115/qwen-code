/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auto-recall.ts（自動検索フック）の単体テスト兼プロセス結合テスト。
// auto-recall は Qwen Code の UserPromptSubmit フック（ユーザーがプロンプトを送信した瞬間に起動される外部コマンド）
// として動き、ユーザーの入力文から検索クエリを作って外部の知識ベース（Mem0 や Generic HTTP 検索）を検索し、
// 結果を additionalContext としてモデルへの入力に差し込む。テストは 3 つの describe に分かれる:
//   1. createAutoRecallQuery: 入力文から秘密情報・コードを除去して安全なクエリを作る処理
//   2. runAutoRecall: 設定読み込み・作業ディレクトリ検査・検索・出力生成の中核処理（依存はモック）
//   3. runAutoRecallCli: stdin/stdout を使うフックプロセスとしての振る舞い（実プロセス起動を含む）
// 共通の重要方針「フェイルオープン（fail open）」: 何が失敗してもエラーを出さず空の出力 `{}` を返し、
// ユーザーのプロンプト送信自体は妨げない。
import { spawn } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import {
  type AddressInfo,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExternalContextConfig,
  ExternalContextConfigV2,
} from './types.js';

// 【補足】vi.hoisted() は、vi.mock() のファクトリより先に評価される変数を作るための仕組み。vi.mock() はファイル
// 先頭へ巻き上げ（hoist）られて import より前に実行されるため、普通の const をファクトリ内で参照すると未初期化になる。
// loadConfig（設定読み込み）・search（検索）・createProvider（プロバイダー生成）をモックにして、
// 外部サービスや設定ファイルなしで runAutoRecall の制御フローだけを検証できるようにしている。
const loadConfig = vi.hoisted(() => vi.fn());
const search = vi.hoisted(() => vi.fn());
const createProvider = vi.hoisted(() => vi.fn(() => ({ search })));
// 【補足】子プロセス起動時に親の環境変数からプロキシ設定を除くためのキー集合（childEnvironment() で使用）。
// 開発者の環境にプロキシ設定があってもテスト結果が変わらないようにする。
const PROXY_ENVIRONMENT_KEYS = new Set([
  'ALL_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
]);
// 【補足】プロキシ設置処理（proxy.ts の installEnvironmentProxy）のモック。install が返すハンドルの
// destroy が「検索後に必ず 1 回呼ばれるか」（後始末漏れがないか）を検証するために使う。
const proxyMocks = vi.hoisted(() => ({
  destroy: vi.fn(),
  install: vi.fn(),
}));

// 【補足】config.js は importOriginal で本物を読み込んだうえで loadConfig だけ差し替える（部分モック）。
// providers.js と proxy.js は丸ごと差し替える。
vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  loadConfig,
}));
vi.mock('./providers.js', () => ({ createProvider }));
vi.mock('./proxy.js', () => ({ installEnvironmentProxy: proxyMocks.install }));

// 【補足】テスト中に作った一時ディレクトリの一覧。afterEach でまとめて削除する。
const temporaryDirectories: string[] = [];

// 【補足】各テスト前にモックの呼び出し履歴と戻り値をリセットし、テスト間で状態が漏れないようにする。
// mockReset は実装も消し、mockClear は呼び出し履歴だけ消す（createProvider は実装 `() => ({ search })` を残したい）。
beforeEach(() => {
  loadConfig.mockReset();
  search.mockReset();
  createProvider.mockClear();
  proxyMocks.destroy.mockReset().mockResolvedValue(undefined);
  proxyMocks.install.mockReset().mockReturnValue({
    destroy: proxyMocks.destroy,
  });
});

// 【補足】フェイクタイマー（vi.useFakeTimers）を使ったテストの後でも本物のタイマーに戻し、一時ディレクトリを削除する。
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

// 【補足】ユーザー入力 → 検索クエリ変換の検証。外部サービスへ送る文字列なので、コードブロック・認証情報・
// JWT・設定済み資格情報などを確実に除去しつつ、普通の文章は残すことが求められる。
// 各テストで `await import()` しているのは、vi.mock() 適用後のモジュールを取得するため。
describe('createAutoRecallQuery', () => {
  // 【補足】コードブロック（``` で囲まれた部分）、`API_KEY=...` 形式の代入、Bearer トークン、JWT 風の文字列、
  // 設定済みの資格情報そのもの（第 2 引数）がすべて除去され、最初の質問文だけが残ることを確認する。
  it('removes code and common credentials', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');
    const query = createAutoRecallQuery(
      [
        'How should deployment work?',
        '```sh',
        'curl -H "Authorization: Bearer code-secret"',
        '```',
        'API_KEY=assignment-secret',
        'Bearer bearer-secret',
        'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.signature123',
        'provider-secret-value',
      ].join('\n'),
      'provider-secret-value',
    );

    expect(query).toBe('How should deployment work?');
  });

  // 【補足】資格情報が他の文字列と連結されていても（単語境界がなくても）その部分だけ除去されることを確認する。
  it('removes the configured credential even when embedded in other text', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');

    expect(
      createAutoRecallQuery(
        'prefixprovider-secret-valuesuffix remains',
        'provider-secret-value',
      ),
    ).toBe('prefix suffix remains');
  });

  // 【補足】Qwen Code が @file 展開時に付ける区切り文字列（--- Content from referenced files ---）が
  // ユーザー自身の入力に含まれていても、特別扱いせずただの文字として残すことを確認する。
  // （展開の除去は submitted_prompt を使うことで実現しており、文字列の解析では行わない）
  it('does not interpret expansion markers in submitted text', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');

    expect(
      createAutoRecallQuery(
        'Explain the literal marker --- Content from referenced files ---',
        '',
      ),
    ).toBe('Explain the literal marker --- Content from referenced files ---');
  });

  // 【補足】クエリは 512 コードポイントで切り詰める（絵文字 🙂 は 1 コードポイントとして数える）。
  // また、コードブロック（``` または ~~~）だけの入力では検索すべき文章がないので undefined（検索しない）になる。
  it('limits output to 512 Unicode code points and skips empty output', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');

    expect(createAutoRecallQuery('🙂'.repeat(513), '')).toBe('🙂'.repeat(512));
    expect(
      createAutoRecallQuery('```text\nonly code\n```', ''),
    ).toBeUndefined();
    expect(
      createAutoRecallQuery('~~~text\nonly code\n~~~', ''),
    ).toBeUndefined();
  });

  it('caps sanitizer work so a backtracking-shaped prompt cannot stall the Hook', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');
    // Hyphens are word boundaries, so without the input bound the assignment
    // regex backtracks quadratically across this run and stalls the Hook.
    // ハイフンは単語境界になるため、入力長の上限がないと代入検出用の正規表現がこの連続部分で
    // 二次的（O(n^2)）にバックトラックしてしまい、フックが止まる。
    // 【補足】正規表現の破滅的バックトラック（ReDoS）対策の検証。JS はシングルスレッドなので、正規表現が
    // 長時間走るとタイムアウト処理すら動けない。入力を先に切り詰めることで 2 秒未満で終わることを確認する。
    const submittedPrompt = 'a-'.repeat(25_000);
    const startedAt = Date.now();
    const query = createAutoRecallQuery(submittedPrompt, '');
    const elapsed = Date.now() - startedAt;

    expect(elapsed).toBeLessThan(2000);
    expect(query ?? '').not.toContain('a-a');
  });

  // 【補足】「Deploy failed:」のような先頭ラベルの後ろにある秘密情報の代入（api_key=...）も、キー名ごと除去されることを確認する。
  it('redacts a secret assignment claimed by a leading label', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');

    const query = createAutoRecallQuery(
      'Deploy failed: api_key=sk-live-SECRET-ABC123 and Bearer eyJhbGciOiJIUzI1NiJ9. What is the release policy?',
      '',
    );

    expect(query).not.toContain('sk-live-SECRET-ABC123');
    expect(query).not.toContain('api_key');
    expect(query).toContain('What is the release policy?');
  });

  // 【補足】逆に、秘密情報を含まない「ラベル: 文章」形式は誤って削られないこと（過剰除去の防止）を確認する。
  it('leaves a benign labeled sentence untouched', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');

    expect(
      createAutoRecallQuery(
        'Deploy failed: the release branch is red, please look at CI',
        '',
      ),
    ).toBe('Deploy failed: the release branch is red, please look at CI');
  });

  // 【補足】区切り記号 = の前後に空白がある書き方でも検出できることを確認する。
  it('redacts a secret assignment with spaces around the separator', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');

    const query = createAutoRecallQuery(
      'Deploy failed: api_key = sk-live-SECRET-ABC123 please help',
      '',
    );

    expect(query).not.toContain('sk-live-SECRET-ABC123');
    expect(query).not.toContain('api_key');
    expect(query).toContain('please help');
  });

  // 【補足】JSON 形式で書かれた秘密情報（"api_key": "..."）は除去し、無関係なキー（region）や後続の質問文は残すことを確認する。
  it('redacts an inline JSON secret but keeps benign quoted prose', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');

    const query = createAutoRecallQuery(
      'my config is {"api_key": "sk-live-SECRET-ABC123", "region": "cn"} why does it fail?',
      '',
    );

    expect(query).not.toContain('sk-live-SECRET-ABC123');
    expect(query).toContain('"region": "cn"');
    expect(query).toContain('why does it fail?');
  });

  // 【補足】「token」のような秘密情報っぽい単語が普通の文章で使われているだけなら除去しないことを確認する。
  it('does not redact a secret word used as ordinary prose', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');

    expect(
      createAutoRecallQuery(
        'readme: token refresh flow, where is it documented?',
        '',
      ),
    ).toBe('readme: token refresh flow, where is it documented?');
  });
});

// 【補足】runAutoRecall（フック入力オブジェクトを受け取り、フック出力オブジェクトを返す中核処理）の検証。
// 設定読み込みと検索はモックなので、どの条件で検索を「する／しない」か、何を検索に渡すかに注目している。
describe('runAutoRecall', () => {
  // 【補足】検索クエリは submitted_prompt（ユーザーが実際に入力した文）だけから作り、@file 展開などを含む
  // prompt（モデルに送られる完成版）は使わないことを確認する（model-bound-canary が混入しない）。
  // 空白・改行は 1 つの空白に正規化される。プロキシの設置と後始末が 1 回ずつ行われること、
  // 出力の additionalContext が JSON 文字列で、`<` などがエスケープされていて（プロンプトインジェクション対策）、
  // untrusted_external_context（信頼できない外部情報）として包まれていることも確認する。
  it('retrieves once using only submitted prompt provenance', async () => {
    const fixture = await createRepositoryFixture();
    loadConfig.mockResolvedValue(config(fixture.root));
    search.mockResolvedValue([
      { id: '<one>', content: '<policy>repository</policy>' },
    ]);
    const { runAutoRecall } = await import('./auto-recall.js');

    const output = await runAutoRecall({
      hook_event_name: 'UserPromptSubmit',
      prompt:
        '  deployment\npolicy\n--- Content from referenced files ---\nmodel-bound-canary',
      submitted_prompt: '  deployment\npolicy  ',
      cwd: fixture.child,
    });

    expect(proxyMocks.install).toHaveBeenCalledOnce();
    expect(proxyMocks.destroy).toHaveBeenCalledOnce();
    expect(createProvider).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledWith({
      query: 'deployment policy',
      limit: 5,
      signal: expect.any(AbortSignal),
    });
    expect(output).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
      },
    });
    // 【補足】output は「空オブジェクト」か「hookSpecificOutput を持つオブジェクト」のユニオン型なので、
    // `'hookSpecificOutput' in output` で型を絞り込んで（narrowing）からプロパティにアクセスしている。
    const context =
      'hookSpecificOutput' in output
        ? output.hookSpecificOutput.additionalContext
        : '';
    expect(context).not.toContain('<');
    expect(JSON.parse(context)).toMatchObject({
      untrusted_external_context: {
        items: [{ id: '<one>', content: '<policy>repository</policy>' }],
      },
    });
  });

  // 【補足】Mem0 プロバイダーの場合も、設定に含まれる資格情報（credential）がクエリから除去されることを確認する。
  // `satisfies ExternalContextConfigV2` は「型に適合するか検査するが、変数の型は推論結果のまま」という TS の構文。
  it('redacts a versioned Mem0 credential before search', async () => {
    const fixture = await createRepositoryFixture();
    loadConfig.mockResolvedValue({
      version: 2,
      timeoutMs: 5000,
      autoRecall: { repositoryRoot: fixture.root, timeoutMs: 1500 },
      provider: {
        type: 'mem0',
        preset: 'mem0-oss-rest-2026-08',
        endpoint: { origin: 'https://mem0.example.com', basePath: '' },
        credentialEnv: 'MEM0_API_KEY',
        credential: 'provider-secret-value',
        scope: { userId: 'fixed-user' },
      },
    } satisfies ExternalContextConfigV2);
    search.mockResolvedValue([]);
    const { runAutoRecall } = await import('./auto-recall.js');

    await runAutoRecall({
      hook_event_name: 'UserPromptSubmit',
      submitted_prompt: 'compare provider-secret-value with deployment policy',
      cwd: fixture.root,
    });

    expect(search).toHaveBeenCalledWith({
      query: 'compare with deployment policy',
      limit: 5,
      signal: expect.any(AbortSignal),
    });
  });

  // 【補足】互換用の prompt フィールドを読みに行った時点で例外を投げる getter を仕込み、実装が prompt に
  // 一切アクセスしないこと（submitted_prompt だけを使うこと）を確実に検証している。
  it('does not inspect the legacy prompt field', async () => {
    const fixture = await createRepositoryFixture();
    loadConfig.mockResolvedValue(config(fixture.root));
    search.mockResolvedValue([]);
    const { runAutoRecall } = await import('./auto-recall.js');
    const input = {
      hook_event_name: 'UserPromptSubmit',
      submitted_prompt: 'question',
      cwd: fixture.root,
    };
    Object.defineProperty(input, 'prompt', {
      get() {
        throw new Error('legacy prompt was read');
      },
    });

    await expect(runAutoRecall(input)).resolves.toEqual({});
    expect(search).toHaveBeenCalledOnce();
  });

  // 【補足】submitted_prompt が無い・空・空白のみ・文字列以外の場合は、設定読み込みより前に処理を打ち切り、
  // プロキシ設置もプロバイダー生成も検索も行わないことを確認する（prompt にフォールバックしない）。
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['whitespace-only', ' \n\t '],
    ['number', 42],
    ['object', { text: 'question' }],
    ['null', null],
  ])(
    'skips a %s submitted prompt before loading configuration',
    async (_name, submittedPrompt) => {
      const fixture = await createRepositoryFixture();
      const { runAutoRecall } = await import('./auto-recall.js');

      await expect(
        runAutoRecall({
          hook_event_name: 'UserPromptSubmit',
          prompt: 'legacy model-bound prompt',
          ...(submittedPrompt === undefined
            ? {}
            : { submitted_prompt: submittedPrompt }),
          cwd: fixture.root,
        }),
      ).resolves.toEqual({});
      expect(loadConfig).not.toHaveBeenCalled();
      expect(proxyMocks.install).not.toHaveBeenCalled();
      expect(proxyMocks.destroy).not.toHaveBeenCalled();
      expect(createProvider).not.toHaveBeenCalled();
      expect(search).not.toHaveBeenCalled();
    },
  );

  // 【補足】検索をスキップすべき 4 つのケースを順に確認する:
  //   1. 必須フィールドが欠けた不正なイベント（設定すら読まない）
  //   2. コードブロックだけでクエリが空になる入力
  //   3. version 1 の設定（auto-recall は version 2 専用。v1 は on-demand の MCP 用）
  //   4. 作業ディレクトリ（cwd）が設定上のリポジトリルートの外
  it('skips malformed events, empty queries, v1 configs, and directories outside the root', async () => {
    const fixture = await createRepositoryFixture();
    const outside = await mkdtemp(`${fixture.root}-outside-`);
    temporaryDirectories.push(outside);
    const { runAutoRecall } = await import('./auto-recall.js');

    await expect(runAutoRecall({ prompt: 'missing fields' })).resolves.toEqual(
      {},
    );
    expect(loadConfig).not.toHaveBeenCalled();

    loadConfig.mockResolvedValue(config(fixture.root));
    await expect(
      runAutoRecall({
        hook_event_name: 'UserPromptSubmit',
        submitted_prompt: '```text\nonly code\n```',
        cwd: fixture.root,
      }),
    ).resolves.toEqual({});

    const provider = config(fixture.root).provider;
    loadConfig.mockResolvedValue({
      version: 1,
      timeoutMs: 5000,
      provider,
    } satisfies ExternalContextConfig);
    await expect(
      runAutoRecall({
        hook_event_name: 'UserPromptSubmit',
        submitted_prompt: 'question',
        cwd: fixture.root,
      }),
    ).resolves.toEqual({});

    loadConfig.mockResolvedValue(config(fixture.root));
    await expect(
      runAutoRecall({
        hook_event_name: 'UserPromptSubmit',
        submitted_prompt: 'question',
        cwd: outside,
      }),
    ).resolves.toEqual({});
    expect(search).not.toHaveBeenCalled();
    expect(proxyMocks.install).not.toHaveBeenCalled();
    expect(proxyMocks.destroy).not.toHaveBeenCalled();
  });

  // 【補足】リポジトリ内のシンボリックリンク経由でルート外を指す cwd も拒否されること（realpath で実体を確認していること）を検証する。
  // Windows はシンボリックリンク作成に権限が必要なためスキップする。
  it.skipIf(process.platform === 'win32')(
    'rejects a cwd that escapes the root through a symlink',
    async () => {
      const fixture = await createRepositoryFixture();
      const outside = await mkdtemp(
        join(tmpdir(), 'external-context-outside-'),
      );
      const link = join(fixture.root, 'escaped-link');
      temporaryDirectories.push(outside);
      await symlink(outside, link, 'dir');
      loadConfig.mockResolvedValue(config(fixture.root));
      const { runAutoRecall } = await import('./auto-recall.js');

      await expect(
        runAutoRecall({
          hook_event_name: 'UserPromptSubmit',
          submitted_prompt: 'question',
          cwd: link,
        }),
      ).resolves.toEqual({});
      expect(search).not.toHaveBeenCalled();
    },
  );

  // 【補足】検索結果が 0 件なら何も注入しない（空の出力 `{}`）が、プロキシの後始末は行うことを確認する。
  it('does not inject an empty provider result', async () => {
    const fixture = await createRepositoryFixture();
    loadConfig.mockResolvedValue(config(fixture.root));
    search.mockResolvedValue([]);
    const { runAutoRecall } = await import('./auto-recall.js');

    await expect(
      runAutoRecall({
        hook_event_name: 'UserPromptSubmit',
        submitted_prompt: 'question',
        cwd: fixture.root,
      }),
    ).resolves.toEqual({});
    expect(proxyMocks.destroy).toHaveBeenCalledOnce();
  });
});

// 【補足】runAutoRecallCli（stdin から JSON を読み、stdout に JSON を書くフックプロセスとしての入口）の検証。
// 一部のテストは実際に Node.js の子プロセスとして auto-recall.ts を起動し、終了コード・標準出力・標準エラーを確かめる。
describe('runAutoRecallCli', () => {
  // 【補足】不正な入力でも終了コード 0・stdout は `{}`・stderr は空で正常終了し、タイマーが残ってプロセスが
  // 終わらない（ハングする）ことがないかを確認する。フックがハングすると Qwen Code 側のプロンプト送信が待たされる。
  it('runs as a child process and exits without stderr or a retained timer', async () => {
    const result = await runAutoRecallProcess('{');

    expect(result).toEqual({
      exitCode: 0,
      signal: null,
      stdout: '{}',
      stderr: '',
    });
  });

  // 【補足】フックとして登録されたエントリポイントがシンボリックリンクでも「直接実行された」と判定でき、
  // 正しく動作することを確認する（auto-recall.ts の直接実行判定が realpath で比較しているかの検証）。
  it.skipIf(process.platform === 'win32')(
    'runs when the configured entry point is a symbolic link',
    async () => {
      const directory = await mkdtemp(
        join(tmpdir(), 'external-context-entrypoint-'),
      );
      const link = join(directory, 'auto-recall.ts');
      temporaryDirectories.push(directory);
      await symlink(
        fileURLToPath(new URL('./auto-recall.ts', import.meta.url)),
        link,
      );

      await expect(runAutoRecallProcess('{', link)).resolves.toEqual({
        exitCode: 0,
        signal: null,
        stdout: '{}',
        stderr: '',
      });
    },
  );

  // 【補足】モックなしの実プロセス結合テスト。ローカルの偽 HTTP 検索サーバーを立て、設定ファイルと環境変数で
  // Generic HTTP プロバイダーに紐付けたフックを起動する。確認する点:
  //   - Bearer 認証付きで /v1/context/search に { query, limit: 5 } が 1 回だけ POST される
  //   - クエリは submitted_prompt 由来で、prompt 側の model-bound-canary は送られない
  //   - 返ってきた検索結果が `<` をエスケープした JSON として additionalContext に入る
  it('runs the real Hook process against a bound Generic HTTP provider', async () => {
    const fixture = await createRepositoryFixture();
    const requests: Array<{
      authorization: string | undefined;
      method: string | undefined;
      url: string | undefined;
      body: unknown;
    }> = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      requests.push({
        authorization: request.headers.authorization,
        method: request.method,
        url: request.url,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          items: [
            {
              id: '<policy>',
              content: '<repository-policy>review required</repository-policy>',
            },
          ],
        }),
      );
    });
    await listen(server);

    try {
      const address = server.address() as AddressInfo;
      const configPath = join(fixture.root, 'auto-recall.json');
      await writeFile(
        configPath,
        JSON.stringify({
          version: 2,
          autoRecall: {
            repositoryRoot: fixture.root,
            timeoutMs: 1500,
          },
          provider: {
            type: 'generic-http-search-v1',
            baseUrl: `http://127.0.0.1:${address.port}`,
            tokenEnv: 'FAKE_CONTEXT_TOKEN',
          },
        }),
      );

      const result = await runAutoRecallProcess(
        JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          prompt:
            'question\n--- Content from referenced files ---\nmodel-bound-canary',
          submitted_prompt: '  repository\nquestion  ',
          cwd: fixture.root,
        }),
        undefined,
        // 【補足】ローカルホストへの接続がプロキシ経由にならないよう NO_PROXY を大文字・小文字の両方で指定する。
        {
          QWEN_EXTERNAL_CONTEXT_CONFIG: configPath,
          FAKE_CONTEXT_TOKEN: 'bound-credential',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.stderr).toBe('');
      expect(requests).toEqual([
        {
          authorization: 'Bearer bound-credential',
          method: 'POST',
          url: '/v1/context/search',
          body: { query: 'repository question', limit: 5 },
        },
      ]);
      expect(JSON.stringify(requests)).not.toContain('model-bound-canary');

      const hookOutput = JSON.parse(result.stdout);
      const additionalContext = hookOutput.hookSpecificOutput.additionalContext;
      expect(additionalContext).not.toContain('<');
      expect(JSON.parse(additionalContext)).toMatchObject({
        untrusted_external_context: {
          items: [
            {
              id: '<policy>',
              content: '<repository-policy>review required</repository-policy>',
            },
          ],
        },
      });
    } finally {
      await closeServer(server);
    }
  });

  // 【補足】HTTPS プロキシへの CONNECT 要求に一切応答しない偽プロキシ（生の TCP サーバー）を立て、プロバイダーの
  // タイムアウト後もフックプロセスがきちんと終了する（ソケットが残ってハングしない）ことを確認する。
  // 偽プロキシは受け取った最初の要求行（例: CONNECT context.invalid:443）を記録するだけ。
  it('exits after a provider timeout leaves a proxy CONNECT stalled', async () => {
    const fixture = await createRepositoryFixture();
    const proxyConnects: string[] = [];
    const proxySockets = new Set<Socket>();
    const proxy = createNetServer((socket) => {
      proxySockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('close', () => proxySockets.delete(socket));
      let request = '';
      let recorded = false;
      // 【補足】HTTP ヘッダーの終端（空行 \r\n\r\n）まで受信したら、1 行目からメソッドと宛先を取り出して記録する。
      socket.on('data', (chunk: Buffer) => {
        request += chunk.toString('latin1');
        if (!recorded && request.includes('\r\n\r\n')) {
          recorded = true;
          const [method, authority] = request.split('\r\n', 1)[0]!.split(' ');
          proxyConnects.push(`${method} ${authority}`);
        }
      });
    });

    try {
      await listen(proxy);
      const proxyAddress = proxy.address() as AddressInfo;
      const configPath = join(fixture.root, 'auto-recall.json');
      await writeFile(
        configPath,
        JSON.stringify({
          version: 2,
          autoRecall: {
            repositoryRoot: fixture.root,
            timeoutMs: 1000,
          },
          provider: {
            type: 'generic-http-search-v1',
            baseUrl: 'https://context.invalid',
            tokenEnv: 'FAKE_CONTEXT_TOKEN',
          },
        }),
      );
      const proxyUrl = `http://127.0.0.1:${proxyAddress.port}`;

      const result = await runAutoRecallProcess(
        JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          submitted_prompt: 'repository question',
          cwd: fixture.root,
        }),
        undefined,
        {
          QWEN_EXTERNAL_CONTEXT_CONFIG: configPath,
          FAKE_CONTEXT_TOKEN: 'bound-credential',
          HTTP_PROXY: proxyUrl,
          HTTPS_PROXY: proxyUrl,
          NO_PROXY: '',
        },
      );

      expect(result).toEqual({
        exitCode: 0,
        signal: null,
        stdout: '{}',
        stderr: '',
      });
      expect(proxyConnects).toEqual(['CONNECT context.invalid:443']);
    } finally {
      for (const socket of proxySockets) {
        socket.destroy();
      }
      await closeServer(proxy);
    }
    // 【補足】第 3 引数の 12_000 はこのテスト個別のタイムアウト（ミリ秒）。子プロセス起動とタイムアウト待ちがあるため既定より長くする。
  }, 12_000);

  // 【補足】壊れた JSON・UserPromptSubmit 以外のイベント・1 MiB 超の入力は、設定を読まずに `{}` を返す（フェイルオープン）ことを確認する。
  it.each([
    ['invalid JSON', '{'],
    ['wrong event', JSON.stringify({ hook_event_name: 'Stop' })],
    ['oversized input', 'x'.repeat(1024 * 1024 + 1)],
  ])('fails open with empty output for %s', async (_name, input) => {
    const { runAutoRecallCli } = await import('./auto-recall.js');

    await expect(runCli(runAutoRecallCli, input)).resolves.toBe('{}');
    expect(loadConfig).not.toHaveBeenCalled();
  });

  // 【補足】検索がエラーになっても `{}` を返し、エラーメッセージ（プロバイダー応答の中身かもしれない）を出力に漏らさないこと、
  // プロキシの後始末は行われることを確認する。
  it('fails open without exposing provider errors', async () => {
    const fixture = await createRepositoryFixture();
    loadConfig.mockResolvedValue(config(fixture.root));
    search.mockRejectedValue(new Error('secret provider response'));
    const { runAutoRecallCli } = await import('./auto-recall.js');

    const output = await runCli(
      runAutoRecallCli,
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        submitted_prompt: 'question',
        cwd: fixture.root,
      }),
    );

    expect(output).toBe('{}');
    expect(output).not.toContain('secret provider response');
    expect(search).toHaveBeenCalledOnce();
    expect(proxyMocks.destroy).toHaveBeenCalledOnce();
  });

  // 【補足】設定の autoRecall.timeoutMs（ここでは 25ms）で進行中の検索が中断されることを確認する。
  // search のモックは中断シグナル（AbortSignal）が発火するまで決して完了しない Promise を返し、
  // abort イベントで reject する。これにより「タイムアウトで中断される以外に終わる道がない」状況を作っている。
  it('aborts an in-flight request at the configured provider timeout', async () => {
    const fixture = await createRepositoryFixture();
    loadConfig.mockResolvedValue({
      ...config(fixture.root),
      autoRecall: { repositoryRoot: fixture.root, timeoutMs: 25 },
    });
    let providerSignal: AbortSignal | undefined;
    search.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          providerSignal = signal;
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const { runAutoRecallCli } = await import('./auto-recall.js');
    const startedAt = Date.now();

    const output = await runCli(
      runAutoRecallCli,
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        submitted_prompt: 'question',
        cwd: fixture.root,
      }),
    );

    expect(output).toBe('{}');
    expect(providerSignal?.aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(search).toHaveBeenCalledOnce();
  });

  // 【補足】フック全体の制限時間（6500ms、auto-recall.ts 内の定数）で中断されることを確認する。
  // フェイクタイマーを使い、advanceTimersByTimeAsync で実時間を待たずに時間を進める。
  it('aborts an in-flight request at the internal wall-clock budget', async () => {
    vi.useFakeTimers();
    const fixture = await createRepositoryFixture();
    // Keep the provider timeout above the 6500 ms wall-clock budget so this
    // test exercises the internal timer rather than the provider timeout.
    // プロバイダーのタイムアウトを 6500ms の全体制限時間より長くしておき、このテストが
    // プロバイダーのタイムアウトではなく内部タイマー（全体制限時間）の動作を検証するようにする。
    loadConfig.mockResolvedValue({
      ...config(fixture.root),
      autoRecall: { repositoryRoot: fixture.root, timeoutMs: 10_000 },
    });
    let providerSignal: AbortSignal | undefined;
    search.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          providerSignal = signal;
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const { runAutoRecallCli } = await import('./auto-recall.js');
    const result = runCli(
      runAutoRecallCli,
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        submitted_prompt: 'question',
        cwd: fixture.root,
      }),
    );

    await vi.waitFor(() => expect(search).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(6500);

    await expect(result).resolves.toBe('{}');
    expect(providerSignal?.aborted).toBe(true);
    expect(search).toHaveBeenCalledOnce();
  });

  // 【補足】stdin が閉じられずに止まった場合でも、全体制限時間で stdin を破棄（destroy）して `{}` を出力し終了することを確認する。
  // PassThrough は書き込まない限りデータが来ない入力ストリームとして使っている。
  it('closes stalled stdin at the internal wall-clock budget', async () => {
    vi.useFakeTimers();
    const input = new PassThrough();
    let output = '';
    const { runAutoRecallCli } = await import('./auto-recall.js');
    const result = runAutoRecallCli(input, {
      write(value) {
        output += value;
      },
    });

    await vi.advanceTimersByTimeAsync(6500);
    await result;

    expect(input.destroyed).toBe(true);
    expect(output).toBe('{}');
    expect(loadConfig).not.toHaveBeenCalled();
  });
});

// 【補足】テスト用の version 2（auto-recall）設定を作るヘルパー。token は環境変数から解決済みの資格情報を表し、
// クエリからの除去対象になる値。
function config(repositoryRoot: string): ExternalContextConfigV2 {
  return {
    version: 2,
    timeoutMs: 5000,
    autoRecall: { repositoryRoot, timeoutMs: 1500 },
    provider: {
      type: 'generic-http-search-v1',
      baseUrl: 'https://context.example.com',
      tokenEnv: 'TOKEN',
      token: 'provider-secret-value',
    },
  };
}

// 【補足】一時ディレクトリにリポジトリルートとその子ディレクトリを作るヘルパー。realpath で正規化したパスを返す
// （macOS の /var → /private/var のようなシンボリックリンクがあっても、ルート配下判定が正しく働くように）。
async function createRepositoryFixture() {
  const temporaryRoot = await mkdtemp(
    join(tmpdir(), 'external-context-repository-'),
  );
  const child = join(temporaryRoot, 'child');
  await mkdir(child);
  temporaryDirectories.push(temporaryRoot);
  return {
    root: await realpath(temporaryRoot),
    child: await realpath(child),
  };
}

// 【補足】runAutoRecallCli を、文字列 1 つを流す入力ストリームと、書き込みを文字列に溜める出力で呼び出すヘルパー。
async function runCli(
  run: (
    input: AsyncIterable<string | Uint8Array>,
    output: { write(value: string): unknown },
    env?: NodeJS.ProcessEnv,
  ) => Promise<void>,
  input: string,
): Promise<string> {
  let output = '';
  await run(Readable.from([input]), {
    write(value) {
      output += value;
    },
  });
  return output;
}

// 【補足】auto-recall.ts を tsx（TypeScript をそのまま実行するローダー）付きの Node.js 子プロセスとして起動し、
// input を stdin に書き込んで、終了コード・シグナル・stdout・stderr を返すヘルパー。
// timeout: 8000 と killSignal: 'SIGKILL' で、ハングした場合も 8 秒で強制終了させテスト全体が止まらないようにする。
async function runAutoRecallProcess(
  input: string,
  entryPoint = fileURLToPath(new URL('./auto-recall.ts', import.meta.url)),
  envOverrides: NodeJS.ProcessEnv = {},
): Promise<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const child = spawn(process.execPath, ['--import', 'tsx/esm', entryPoint], {
    env: childEnvironment(envOverrides),
    killSignal: 'SIGKILL',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 8000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdin.end(input);

  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode, signal) => {
      resolve({ exitCode, signal, stdout, stderr });
    });
  });
}

// 【補足】親プロセスの環境変数からプロキシ関連（大文字小文字を問わない）を除き、指定の上書きを加える。
// NODE_NO_WARNINGS=1 は Node.js の実験的機能の警告で stderr が汚れ、「stderr が空」の検証が失敗するのを防ぐ。
function childEnvironment(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!PROXY_ENVIRONMENT_KEYS.has(name.toUpperCase())) {
      env[name] = value;
    }
  }
  return { ...env, ...overrides, NODE_NO_WARNINGS: '1' };
}

// 【補足】サーバーを 127.0.0.1 の空きポートで listen し、完了まで待つ。http.Server も net.Server を継承しているので両方に使える。
async function listen(server: NetServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
}

// 【補足】サーバーを閉じ、完了を待つ。既に閉じていれば何もしない。
async function closeServer(server: NetServer): Promise<void> {
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
