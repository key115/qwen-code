/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Auto Recall フック（auto-recall.ts）の単体テスト。
// Auto Recall は Qwen Code の UserPromptSubmit フック（ユーザーがプロンプトを送信した直後に起動される
// 外部コマンド）として動き、stdin で受け取ったフック入力 JSON から検索クエリを作り、外部記憶サービスを
// 検索して、結果を additionalContext（モデルへ追加で渡す文脈）として stdout に JSON で返す。
// 主に次を検証する:
//   - createAutoRecallQuery: プロンプトからコードブロックや秘密情報らしき文字列を除いてクエリを作る
//   - runAutoRecall: 対象外の入力・リポジトリ外では何もしない、タイムアウトで中断する
//   - runAutoRecallCli: どんな失敗でも `{}`（何も追加しない）を返す「フェイルオープン」、入力サイズ・
//     全体の実行時間に上限がある
// 設定読み込みと HTTP 検索はモックにしている（実 HTTP は auto-recall.integration.test.ts で検証）。

import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.mock のファクトリから参照するため、モック関数は vi.hoisted で先に作る。
// createRequestEngine は常に同じ search モックを返す（検索の呼ばれ方を直接検証できるように）。
const loadAutoRecallRuntimeConfiguration = vi.hoisted(() => vi.fn());
const isWithinRepository = vi.hoisted(() => vi.fn());
const search = vi.hoisted(() => vi.fn());
const createRequestEngine = vi.hoisted(() => vi.fn(() => search));

vi.mock('./config.js', () => ({
  loadAutoRecallRuntimeConfiguration,
  isWithinRepository,
}));
vi.mock('./request-engine.js', () => ({ createRequestEngine }));

// 【補足】既定では「設定読み込み成功・作業ディレクトリはリポジトリ内」として、各テストが必要な部分だけ上書きする。
beforeEach(() => {
  loadAutoRecallRuntimeConfiguration.mockReset().mockResolvedValue(runtime());
  isWithinRepository.mockReset().mockResolvedValue(true);
  search.mockReset();
  createRequestEngine.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createAutoRecallQuery', () => {
  // 【補足】コードブロック（``` で囲まれた部分）、`API_KEY=...` のような代入、`Bearer ...`、JWT 風のトークン、
  // そして設定中の資格情報そのもの（第 2 引数）をクエリから取り除き、普通の文章だけが残ることを確認する。
  // ユーザーがプロンプトに貼った秘密を外部の記憶サービスへ送らないための対策。
  it('removes code and common credential shapes', async () => {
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

  // 【補足】'token' という単語を含むだけの普通の文章は消さないこと、クエリが 512 コードポイントで
  // 切られること（絵文字 1 個 = 1）、コードしか無ければ undefined（検索しない）になることを確認する。
  it('keeps benign prose and limits output to 512 Unicode code points', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');

    expect(
      createAutoRecallQuery(
        'readme: token refresh flow, where is it documented?',
        '',
      ),
    ).toBe('readme: token refresh flow, where is it documented?');
    expect(createAutoRecallQuery('🙂'.repeat(513), '')).toBe('🙂'.repeat(512));
    expect(
      createAutoRecallQuery('```text\nonly code\n```', ''),
    ).toBeUndefined();
  });

  // 【補足】さまざまな書式の秘密の代入（キー名の一部に api_key/token/password/secret を含む、
  // 引用符付き、コロン区切りなど）の値が取り除かれることを確認する。
  it.each([
    'my_api_key_suffix=remove-me',
    '"service.token": "remove me"',
    "'db.password' = 'remove me'",
    'client-secret: remove-me',
    'config: token=remove-me',
  ])('removes secret assignments in %s', async (assignment) => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');

    const query = createAutoRecallQuery(`deployment ${assignment}`, '');

    expect(query).not.toContain('remove');
    expect(query).toContain('deployment');
  });

  // 【補足】非常に長い入力でも正規表現の処理が 2 秒以内に終わることを確認する
  // （ReDoS: 正規表現のバックトラック爆発でフックが固まるのを防ぐ。先に長さを制限してから適用する）。
  it('bounds sanitizer work before applying credential patterns', async () => {
    const { createAutoRecallQuery } = await import('./auto-recall.js');
    const startedAt = Date.now();
    const query = createAutoRecallQuery('a-'.repeat(25_000), 'secret');

    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(query ?? '').not.toContain('a-a');
  });
});

describe('runAutoRecall', () => {
  // 【補足】正常系。確認点:
  //   - 検索に使うのは submitted_prompt（ユーザーが実際に入力した文）で、prompt（@ファイル参照などを
  //     展開した後の文）は使わない
  //   - 設定読み込み・リポジトリ判定・エンジン生成・検索がそれぞれ 1 回ずつ
  //   - 返す additionalContext に生の `<` が含まれない（\u003c にエスケープ）が、JSON として読めば元の値になる
  it('retrieves once from submitted prompt provenance', async () => {
    search.mockResolvedValue([
      { id: '<one>', content: '<policy>repository</policy>' },
    ]);
    const { runAutoRecall } = await import('./auto-recall.js');

    const output = await runAutoRecall({
      hook_event_name: 'UserPromptSubmit',
      prompt: 'expanded prompt that must be ignored',
      submitted_prompt: '  deployment\npolicy  ',
      cwd: '/repository/child',
    });

    expect(loadAutoRecallRuntimeConfiguration).toHaveBeenCalledOnce();
    expect(isWithinRepository).toHaveBeenCalledWith(
      '/repository',
      '/repository/child',
    );
    expect(createRequestEngine).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledWith({
      query: 'deployment policy',
      signal: expect.any(AbortSignal),
    });
    expect(output).toMatchObject({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit' },
    });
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

  // 【補足】prompt プロパティを読んだ瞬間に例外を投げる getter を仕込み、実装が展開後のプロンプトを
  // 一切参照しないことを確かめる（展開後の文には読み込まれたファイル内容など秘密が含まれうるため）。
  it('does not inspect the expanded prompt field', async () => {
    search.mockResolvedValue([]);
    const { runAutoRecall } = await import('./auto-recall.js');
    const input = {
      hook_event_name: 'UserPromptSubmit',
      submitted_prompt: 'question',
      cwd: '/repository',
    };
    Object.defineProperty(input, 'prompt', {
      get() {
        throw new Error('expanded prompt was read');
      },
    });

    await expect(runAutoRecall(input)).resolves.toEqual({});
    expect(search).toHaveBeenCalledWith({
      query: 'question',
      signal: expect.any(AbortSignal),
    });
  });

  // 【補足】対象外の入力（空、別イベント、submitted_prompt が無い、空白のみ）では設定を読み込む前に
  // `{}` を返して終わることを確認する（無駄な処理と外部通信をしない）。
  it.each([
    {},
    { hook_event_name: 'ToolResult', submitted_prompt: 'question', cwd: '/' },
    { hook_event_name: 'UserPromptSubmit', prompt: 'expanded', cwd: '/' },
    {
      hook_event_name: 'UserPromptSubmit',
      submitted_prompt: '   ',
      cwd: '/',
    },
  ])('skips unsupported input before loading configuration', async (input) => {
    const { runAutoRecall } = await import('./auto-recall.js');

    await expect(runAutoRecall(input)).resolves.toEqual({});
    expect(loadAutoRecallRuntimeConfiguration).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  // 【補足】作業ディレクトリが設定したリポジトリ外なら検索しない（別プロジェクトに記憶を混ぜない）。
  it('skips a working directory outside the configured repository', async () => {
    isWithinRepository.mockResolvedValue(false);
    const { runAutoRecall } = await import('./auto-recall.js');

    await expect(runAutoRecall(validInput())).resolves.toEqual({});
    expect(createRequestEngine).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  // 【補足】検索結果が 0 件なら additionalContext を付けず `{}` を返す。
  it('returns no context for an empty provider result', async () => {
    search.mockResolvedValue([]);
    const { runAutoRecall } = await import('./auto-recall.js');

    await expect(runAutoRecall(validInput())).resolves.toEqual({});
    expect(search).toHaveBeenCalledOnce();
  });

  // 【補足】設定の timeoutMs（100ms）で実行中の検索を中断し、フック出力は `{}` になることを確認する。
  it('aborts an in-flight request at the configured provider timeout', async () => {
    loadAutoRecallRuntimeConfiguration.mockResolvedValue({
      ...runtime(),
      instance: { ...runtime().instance, timeoutMs: 100 },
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

    await expect(
      captureCli(runAutoRecallCli, JSON.stringify(validInput())),
    ).resolves.toBe('{}');
    expect(providerSignal?.aborted).toBe(true);
    expect(search).toHaveBeenCalledOnce();
  });
});

describe('runAutoRecallCli', () => {
  // 【補足】フェイルオープン: 壊れた JSON 入力や設定読み込みエラーでも、エラーにせず `{}` を返す。
  // フックの失敗でユーザーのプロンプト送信自体を妨げないための方針。
  it('fails open for malformed input and configuration failures', async () => {
    const { runAutoRecallCli } = await import('./auto-recall.js');
    const malformed = await captureCli(runAutoRecallCli, '{');
    expect(malformed).toBe('{}');
    expect(loadAutoRecallRuntimeConfiguration).not.toHaveBeenCalled();

    loadAutoRecallRuntimeConfiguration.mockRejectedValue(
      new Error('/secret/path token=secret'),
    );
    const failed = await captureCli(
      runAutoRecallCli,
      JSON.stringify(validInput()),
    );
    expect(failed).toBe('{}');
  });

  // 【補足】stdin 入力の上限の境界値: ちょうど 1 MiB は処理し、1 バイト超えたら設定を読む前に打ち切る。
  // padding の長さはバイト数で計算し、ぴったり 1 MiB になるよう調整している。
  it('accepts exactly 1 MiB and rejects one additional byte before configuration', async () => {
    const { runAutoRecallCli } = await import('./auto-recall.js');
    search.mockResolvedValue([]);
    const baseInput = JSON.stringify({ ...validInput(), padding: '' });
    const exactInput = JSON.stringify({
      ...validInput(),
      padding: 'x'.repeat(1024 * 1024 - Buffer.byteLength(baseInput)),
    });

    expect(Buffer.byteLength(exactInput)).toBe(1024 * 1024);
    await expect(captureCli(runAutoRecallCli, exactInput)).resolves.toBe('{}');
    expect(loadAutoRecallRuntimeConfiguration).toHaveBeenCalledOnce();
    loadAutoRecallRuntimeConfiguration.mockClear();

    const oversized = `${exactInput} `;
    expect(Buffer.byteLength(oversized)).toBe(1024 * 1024 + 1);
    await expect(captureCli(runAutoRecallCli, oversized)).resolves.toBe('{}');

    expect(loadAutoRecallRuntimeConfiguration).not.toHaveBeenCalled();
  });

  // 【補足】フック全体の実行時間上限（auto-recall.ts の HOOK_WALL_CLOCK_TIMEOUT_MS = 6500ms）を超えたら
  // 検索を中断して `{}` を返すことを確認する。vi.useFakeTimers() で時計を偽物にし、
  // advanceTimersByTimeAsync(6500) で 6.5 秒を一瞬で経過させる（実際には待たない）。
  // manifest の設定例ではフックのタイムアウトが 8 秒なので、それより先に自分で終える設計。
  it('returns within the internal wall-clock budget', async () => {
    vi.useFakeTimers();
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
    const output = { value: '' };
    const work = runAutoRecallCli(
      Readable.from([JSON.stringify(validInput())]),
      { write: (value) => (output.value += value) },
      {},
    );
    await vi.waitFor(() => expect(search).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(6500);
    await work;

    expect(output.value).toBe('{}');
    expect(providerSignal?.aborted).toBe(true);
  });

  // 【補足】stdin が閉じられず入力が止まったままでも、時間上限で入力ストリームを破棄して `{}` を返す。
  it('closes stalled input at the internal wall-clock budget', async () => {
    vi.useFakeTimers();
    const input = new PassThrough();
    const output = { value: '' };
    const { runAutoRecallCli } = await import('./auto-recall.js');
    const work = runAutoRecallCli(input, {
      write: (value) => (output.value += value),
    });

    await vi.advanceTimersByTimeAsync(6500);
    await work;

    expect(input.destroyed).toBe(true);
    expect(output.value).toBe('{}');
    expect(loadAutoRecallRuntimeConfiguration).not.toHaveBeenCalled();
  });
});

// 【補足】モックの設定読み込みが返す実行時設定（v3 インスタンス + 空ダイアレクト + 資格情報）。
function runtime() {
  return {
    instance: {
      schemaVersion: 3,
      autoRecall: { repositoryRoot: '/repository' },
      dialectPath: '/dialect.json',
      endpoint: {
        origin: 'https://memory.example.com',
        basePath: '',
        allowInsecureHttp: false,
      },
      credentialEnv: 'MEMORY_TOKEN',
      scope: { userId: 'repository-memory' },
      timeoutMs: 1500,
    },
    dialect: {},
    credential: 'provider-secret-value',
  };
}

// 【補足】Auto Recall が処理対象とする最小限のフック入力。
function validInput() {
  return {
    hook_event_name: 'UserPromptSubmit',
    submitted_prompt: 'question',
    cwd: '/repository',
  };
}

// 【補足】runAutoRecallCli に文字列を stdin として渡し、stdout に書かれた内容を文字列で返すヘルパー。
async function captureCli(
  run: (
    input: Readable,
    output: { write(value: string): unknown },
    env: NodeJS.ProcessEnv,
  ) => Promise<void>,
  input: string,
): Promise<string> {
  let output = '';
  await run(
    Readable.from([input]),
    { write: (value) => (output += value) },
    {},
  );
  return output;
}
