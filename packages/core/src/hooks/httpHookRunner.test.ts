/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HookEventName, HookType } from './types.js';
import type { HttpHookConfig, HookInput } from './types.js';
import { HttpHookRunner } from './httpHookRunner.js';
import {
  DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS,
  describeHookTimeout,
} from './hook-timeout.js';

// 【補足】このファイルの役割: HttpHookRunner（httpHookRunner.ts）の単体テスト。
// HTTP フック（設定された URL へフック入力 JSON を POST し、応答 JSON をフック出力として扱う仕組み）が
// 以下を守ることを検証する:
//   - URL 許可リスト（allowlist）と SSRF（サーバーサイドリクエストフォージェリ）対策による送信前ブロック
//   - 非 2xx・タイムアウト・接続失敗を「非ブロッキングエラー」（success: true のまま継続）として扱うこと
//   - outcome（success / blocking / non_blocking_error / timeout / cancelled）の判定
//   - 管理対象フック向けの httpRequestState（not_started / outcome_unknown / response_received）
//   - once フック、タイムアウト値が describeHookTimeout（hook-timeout.ts）と一致すること
// HttpHookRunner は packages/core/src/hooks/hookRunner.ts で生成され、HTTP タイプのフック実行に使われる。
// 実ネットワークには出ないよう、グローバル fetch と dns.lookup をモックしている。

// Mock fetch
// fetch をモックする
// 【補足】vi.stubGlobal でグローバルの fetch を差し替える。各テストで mockResolvedValueOnce 等により応答を決める。
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Mutable DNS resolution result so individual tests can control what
// hostnames resolve to.
//
// 日本語
// 書き換え可能な DNS 解決結果。各テストがホスト名の解決先を制御できるようにする。
// 【補足】vi.mock のファクトリは import より先に巻き上げ（hoist）て実行されるため、そこから参照する値は
// vi.hoisted() で同じく先に初期化しておく必要がある。
const mockDns = vi.hoisted(() => ({
  addresses: [{ address: '8.8.8.8', family: 4 }] as Array<{
    address: string;
    family: number;
  }>,
}));

// Mock dns.lookup to avoid real DNS lookups in tests
// テストで実際の DNS 問い合わせをしないよう dns.lookup をモックする
// 【補足】ssrfGuard.ts の validateResolvedHost が dns.lookup（all: true 形式のコールバック）を使うため、
// mockDns.addresses をそのまま返す。
vi.mock('dns', () => ({
  lookup: (
    _hostname: string,
    _options: object,
    callback: (
      err: null,
      addresses: Array<{ address: string; family: number }>,
    ) => void,
  ) => {
    callback(null, mockDns.addresses);
  },
}));

/** A 2xx JSON fetch response whose body is `body`. （本文が `body` である 2xx の JSON fetch 応答） */
const okJson = (body: unknown = { continue: true }) => ({
  ok: true,
  headers: new Headers({ 'content-type': 'application/json' }),
  json: async () => body,
});

// 【補足】次の DNS 問い合わせでホスト名が `address` に解決されるように設定するヘルパー。
const resolveTo = (address: string) => {
  mockDns.addresses = [{ address, family: 4 }];
};

describe('HttpHookRunner', () => {
  let httpRunner: HttpHookRunner;
  const originalEnv = process.env;
  // Use escaped dots in URL patterns to satisfy CodeQL security scanning
  // The UrlValidator.compilePattern method also escapes dots, but we use
  // pre-escaped patterns here to make the security intent explicit
  //
  // 日本語
  // CodeQL のセキュリティスキャンを通すため、URL パターン内のドットはエスケープしておく。
  // UrlValidator.compilePattern もドットをエスケープするが、セキュリティ上の意図を明示するため
  // ここではあらかじめエスケープ済みのパターンを使う。
  // 【補足】HttpHookRunner の第 1 引数は許可 URL パターンの配列。`*` はワイルドカード。
  const ALLOWED_URL_PATTERN = 'https://api\\.example\\.com/*';

  // 【補足】各テストの前にランナー・モック・環境変数・DNS 解決先を初期状態に戻し、テスト間の干渉を防ぐ。
  // process.env はコピーを入れて、テスト内での変更が元の環境に残らないようにしている。
  beforeEach(() => {
    httpRunner = new HttpHookRunner([ALLOWED_URL_PATTERN]);
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    mockDns.addresses = [{ address: '8.8.8.8', family: 4 }];
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const createMockInput = (overrides: Partial<HookInput> = {}): HookInput => ({
    session_id: 'test-session',
    transcript_path: '/test/transcript',
    cwd: '/test',
    hook_event_name: 'PreToolUse',
    timestamp: '2024-01-01T00:00:00Z',
    ...overrides,
  });

  const createMockConfig = (
    overrides: Partial<HttpHookConfig> = {},
  ): HttpHookConfig => ({
    type: HookType.Http,
    url: 'https://api.example.com/hook',
    ...overrides,
  });

  /**
   * Executes a PreToolUse hook built from `overrides` with the default input.
   * Not async on purpose: it returns execute()'s own promise.
   *
   * 日本語
   * `overrides` から組み立てた PreToolUse フックを既定の入力で実行する。
   * 意図的に async にしていない: execute() 自身の Promise をそのまま返す。
   * 【補足】Partial<T> は T の全プロパティを省略可能にした型（Java のビルダーで一部だけ指定する感覚）。
   */
  const run = (
    overrides: Partial<HttpHookConfig> = {},
    {
      runner = httpRunner,
      signal,
    }: { runner?: HttpHookRunner; signal?: AbortSignal } = {},
  ) =>
    runner.execute(
      createMockConfig(overrides),
      HookEventName.PreToolUse,
      createMockInput(),
      signal,
    );

  /** `url` must fail validation with `message` before any request is sent. （`url` はリクエスト送信前に `message` を含むエラーで検証失敗しなければならない） */
  async function expectBlocked(
    runner: HttpHookRunner,
    url: string,
    message: string,
  ) {
    const result = await run({ url }, { runner });

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain(message);
    expect(mockFetch).not.toHaveBeenCalled();
  }

  /** `url` must pass validation and reach fetch. （`url` は検証を通過し fetch まで到達しなければならない） */
  async function expectAllowed(runner: HttpHookRunner, url: string) {
    mockFetch.mockResolvedValueOnce(okJson());

    const result = await run({ url }, { runner });

    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalled();
  }

  /** The result a non-blocking failure yields: success with continue. （非ブロッキングな失敗が返す結果: success かつ continue） */
  // 【補足】Awaited<ReturnType<typeof run>> は「run の戻り値（Promise）を await した後の型」を取り出す型演算。
  const expectContinued = (result: Awaited<ReturnType<typeof run>>) => {
    expect(result.success).toBe(true);
    expect(result.output?.continue).toBe(true);
  };

  // 【補足】管理対象フック（packages/cli/src/serve/managed-hook-runtime.ts）向けの検証群。
  // execute の第 5 引数 trackRequest=true で httpRequestState が結果に付き、第 6 引数 requestSignal が
  // fetch 自体の中断に使われる。呼び出し側は「リクエストが相手に届いた可能性があるか」をこの値で判断するため、
  // 未送信（not_started）/ 結果不明（outcome_unknown）/ 応答受信（response_received）を正しく区別できるかを見る。
  describe('managed request evidence', () => {
    // 【補足】DNS 検証の待ち中に呼び出し元が中断した場合、fetch は呼ばれず not_started と報告されることを検証。
    it('proves cancellation during DNS validation did not send a request', async () => {
      const abort = new AbortController();
      const pending = httpRunner.execute(
        createMockConfig(),
        HookEventName.PreToolUse,
        createMockInput(),
        abort.signal,
        true,
        new AbortController().signal,
      );
      abort.abort();
      expect(await pending).toMatchObject({
        outcome: 'cancelled',
        httpRequestState: 'not_started',
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    // 【補足】送信済みのリクエストは、呼び出し元（caller）が中断しても transport 側シグナルは中断されず、
    // その後の完了の仕方（正常応答 / 本文の切断 / タイムアウト / シャットダウン）に応じた状態になることを検証する。
    // 正常応答なら response_received と出力が得られ、それ以外は outcome_unknown（相手が処理したか不明）になる。
    // fetch モックは ReadableStream で本文を後から流せるようにし、transport の abort で本文ストリームをエラーにする。
    it.each(['response', 'body-loss', 'timeout', 'shutdown'])(
      'preserves an in-flight managed response after user cancellation (%s)',
      async (completion) => {
        vi.useFakeTimers();
        const caller = new AbortController();
        const shutdown = new AbortController();
        let stream!: ReadableStreamDefaultController<Uint8Array>;
        let transport!: AbortSignal;
        let started!: () => void;
        const dispatched = new Promise<void>((resolve) => (started = resolve));
        mockFetch.mockImplementationOnce(async (_url, options) => {
          transport = options.signal;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              transport.addEventListener('abort', () =>
                controller.error(transport.reason),
              );
            },
          });
          started();
          return new Response(body, {
            headers: { 'content-type': 'application/json' },
          });
        });
        try {
          const pending = httpRunner.execute(
            createMockConfig({ timeout: 1 }),
            HookEventName.PreToolUse,
            createMockInput(),
            caller.signal,
            true,
            shutdown.signal,
          );
          await dispatched;
          caller.abort();
          expect(transport.aborted).toBe(false);
          if (completion === 'response') {
            stream.enqueue(new TextEncoder().encode('{"continue":false}'));
            stream.close();
          } else if (completion === 'body-loss') {
            stream.error(new TypeError('response disconnected'));
          } else if (completion === 'timeout') {
            await vi.advanceTimersByTimeAsync(1000);
          } else shutdown.abort();
          const result = await pending;
          expect(mockFetch).toHaveBeenCalledTimes(1);
          expect(result.httpRequestState).toBe(
            completion === 'response' ? 'response_received' : 'outcome_unknown',
          );
          if (completion === 'response')
            expect(result.output).toMatchObject({ continue: false });
          if (completion === 'timeout') expect(result.outcome).toBe('timeout');
        } finally {
          vi.useRealTimers();
        }
      },
    );

    // 【補足】JSON 本文の途中で接続が切れた場合、ヘッダーは受け取っていても結果は確定できないため
    // outcome_unknown（かつ non_blocking_error）として扱うことを検証。
    it('keeps a partially received JSON response unknown', async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"continue":false'));
        },
        pull(controller) {
          controller.error(new TypeError('response body disconnected'));
        },
      });
      mockFetch.mockResolvedValueOnce(
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const result = await httpRunner.execute(
        createMockConfig(),
        HookEventName.PreToolUse,
        createMockInput(),
        undefined,
        true,
      );
      expect(result).toMatchObject({
        outcome: 'non_blocking_error',
        httpRequestState: 'outcome_unknown',
      });
    });

    // 【補足】ヘッダー受信後も本文の読み取り中はタイムアウトが有効であり続けること（本文が来ないと永久待ちにならないこと）を検証。
    it('keeps timeout active while waiting for the response body', async () => {
      mockFetch.mockImplementationOnce(async (_url, options) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            options.signal.addEventListener('abort', () =>
              controller.error(options.signal.reason),
            );
          },
        });
        return new Response(stream, {
          headers: { 'content-type': 'application/json' },
        });
      });
      const result = await httpRunner.execute(
        createMockConfig({ timeout: 0.01 }),
        HookEventName.PreToolUse,
        createMockInput(),
        undefined,
        true,
      );
      expect(result).toMatchObject({
        outcome: 'timeout',
        httpRequestState: 'outcome_unknown',
      });
    });

    // 【補足】許可リスト外の URL は送信前に拒否されるので not_started となることを検証。
    it('proves a blocked destination was not sent', async () => {
      const result = await httpRunner.execute(
        createMockConfig({ url: 'https://other.example/hook' }),
        HookEventName.PreToolUse,
        createMockInput(),
        undefined,
        true,
      );
      expect(result.httpRequestState).toBe('not_started');
      expect(mockFetch).not.toHaveBeenCalled();
    });
    // 【補足】503 を受け取った場合（response_received）と、fetch 自体が例外で応答を失った場合
    // （outcome_unknown）を区別することを検証。どちらも outcome は non_blocking_error。
    it('distinguishes a received failure response from a lost reply', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });
      const received = await httpRunner.execute(
        createMockConfig(),
        HookEventName.PreToolUse,
        createMockInput(),
        undefined,
        true,
      );
      expect(received).toMatchObject({
        outcome: 'non_blocking_error',
        httpRequestState: 'response_received',
      });
      mockFetch.mockRejectedValueOnce(new Error('reply lost'));
      const lost = await httpRunner.execute(
        createMockConfig(),
        HookEventName.PreToolUse,
        createMockInput(),
        undefined,
        true,
      );
      expect(lost).toMatchObject({
        outcome: 'non_blocking_error',
        httpRequestState: 'outcome_unknown',
      });
    });
  });

  // 【補足】execute の基本動作（URL 検証、ヘッダー展開、エラー時の扱い、once、応答解析、中断）の検証群。
  describe('execute', () => {
    // 【補足】許可リストに無い URL は fetch 前に 'URL validation failed' で失敗すること。
    it('should fail for URL not in whitelist', () =>
      expectBlocked(
        httpRunner,
        'https://other.com/hook',
        'URL validation failed',
      ));

    // `new HttpHookRunner([])` allows all URL patterns (here and below).
    // `new HttpHookRunner([])` はすべての URL パターンを許可する（ここ以降も同様）。
    // 【補足】許可リストが空でも、クラウドのメタデータエンドポイント（169.254.169.254）は SSRF 対策で拒否されることを検証。
    it('should fail for blocked URL (SSRF - link-local metadata)', () =>
      expectBlocked(
        new HttpHookRunner([]),
        'http://169.254.169.254/latest/meta-data',
        'blocked',
      ));

    // 【補足】ローカル開発用フックのため localhost（ループバック）は許可されることを検証。
    it('should ALLOW localhost for local dev hooks', () =>
      expectAllowed(new HttpHookRunner([]), 'http://localhost:8080/hook'));

    // 【補足】allowedEnvVars に列挙した環境変数がヘッダー値の `$MY_TOKEN` に展開されて送られることを検証。
    it('should interpolate environment variables in headers', async () => {
      process.env['MY_TOKEN'] = 'secret-token';
      mockFetch.mockResolvedValueOnce(okJson());

      await run({
        headers: { Authorization: 'Bearer $MY_TOKEN' },
        allowedEnvVars: ['MY_TOKEN'],
      });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer secret-token',
          }),
        }),
      );
    });

    // Per Claude Code spec, a non-2xx status is a non-blocking error:
    // execution continues with success: true.
    //
    // 日本語
    // Claude Code の仕様では、2xx 以外のステータスは非ブロッキングエラー:
    // success: true のまま実行が継続する。
    it('should handle HTTP error response as non-blocking error', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      });

      expectContinued(await run());
    });

    // 【補足】3xx 応答でリダイレクト先（ここではメタデータ IP）へ追従しないことを検証。
    // 追従すると検証済みでない宛先へペイロードを送ってしまい SSRF 対策を回避されるため。
    it('should not follow redirects: a 3xx is a non-blocking error and the target is never contacted', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 302,
        statusText: 'Found',
        headers: new Headers({
          location: 'http://169.254.169.254/latest/meta-data',
        }),
      });

      expectContinued(await run());
      // Exactly one request, to the validated URL, with redirects disabled
      // so the whitelist and SSRF checks cannot be bypassed by a 30x.
      // 検証済み URL へのリクエストがちょうど 1 回、リダイレクト無効（redirect: 'manual'）で送られること。
      // これにより 30x で許可リストや SSRF チェックを迂回されない。
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/hook',
        expect.objectContaining({ redirect: 'manual' }),
      );
    });

    // Per Claude Code spec, a timeout is a non-blocking error: execution
    // continues with success: true.
    //
    // 日本語
    // Claude Code の仕様では、タイムアウトは非ブロッキングエラー: success: true のまま実行が継続する。
    // 【補足】fetch モックは 10ms 後に AbortError で reject し、タイムアウトによる中断を模擬する。
    it('should handle timeout as non-blocking error', async () => {
      mockFetch.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            const error = new Error('Aborted');
            error.name = 'AbortError';
            setTimeout(() => reject(error), 10);
          }),
      );

      expectContinued(await run({ timeout: 1 }));
    });

    // 【補足】once: true のフックは同じ URL・イベントについて 1 回だけ実行され、2 回目は送信せず成功扱いになることを検証。
    it('should skip once hook on second execution', async () => {
      mockFetch.mockResolvedValue(okJson());
      const config = createMockConfig({ once: true });
      const input = createMockInput();

      // First execution
      // 1 回目の実行
      await httpRunner.execute(config, HookEventName.PreToolUse, input);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Second execution - should skip
      // 2 回目の実行 - スキップされるはず
      const result = await httpRunner.execute(
        config,
        HookEventName.PreToolUse,
        input,
      );
      expect(result.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1); // Still 1 （まだ 1 回のまま）
    });

    // 【補足】応答 JSON の decision / reason がフック出力（result.output）に取り込まれることを検証。
    it('should parse JSON response with hook output', async () => {
      mockFetch.mockResolvedValueOnce(
        okJson({
          decision: 'deny',
          reason: 'Blocked by policy',
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
          },
        }),
      );

      const result = await run();

      expect(result.success).toBe(true);
      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe('Blocked by policy');
    });

    // 【補足】実行前に中断済みのシグナルを渡すと、送信せず success: false（cancelled）になることを検証。
    it('should handle aborted signal', async () => {
      const controller = new AbortController();
      controller.abort();

      const result = await run({}, { signal: controller.signal });

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('cancelled');
    });
  });

  // 【補足】HttpHookRunner の第 2 引数（プライベートネットワーク宛てフックの許可フラグ）の検証群。
  // フラグ off ではプライベート IP（リテラル・DNS 解決結果とも）を拒否し、on では許可する。
  // ただし on でもクラウドのメタデータエンドポイント（AWS/GCP の 169.254.169.254、
  // metadata.google.internal、Alibaba の 100.100.100.200、IPv6 射影表記）は常に拒否されること、
  // DNS 解決先がメタデータ IP の場合も拒否されることを確認する（資格情報の窃取を防ぐため）。
  describe('allowPrivateNetworkHooks', () => {
    const flagOff = () => new HttpHookRunner([], false);
    const flagOn = () => new HttpHookRunner([], true);
    const privateIp = 'http://172.16.254.215/hook';
    const internalHost = 'http://hooks.internal.example.com/hook';

    it('should block a literal private IP when the flag is off', () =>
      expectBlocked(flagOff(), privateIp, 'blocked'));

    it('should block a hostname resolving to a private IP when the flag is off', async () => {
      resolveTo('172.16.254.215');
      await expectBlocked(flagOff(), internalHost, 'private/link-local');
    });

    it('should allow a literal private IP when the flag is on', () =>
      expectAllowed(flagOn(), privateIp));

    it('should allow a hostname resolving to a private IP when the flag is on', async () => {
      resolveTo('172.16.254.215');
      await expectAllowed(flagOn(), internalHost);
    });

    it('should still block cloud metadata endpoints when the flag is on', () =>
      expectBlocked(
        flagOn(),
        'http://169.254.169.254/latest/meta-data',
        'blocked',
      ));

    it('should still block metadata hostnames when the flag is on', () =>
      expectBlocked(
        flagOn(),
        'http://metadata.google.internal/hook',
        'blocked',
      ));

    it('should still block the Alibaba metadata IP when the flag is on', () =>
      expectBlocked(
        flagOn(),
        'http://100.100.100.200/latest/meta-data',
        'blocked',
      ));

    it('should still block IPv6-mapped metadata IPs when the flag is on', () =>
      expectBlocked(
        flagOn(),
        'http://[::ffff:a9fe:a9fe]/latest/meta-data',
        'blocked',
      ));

    it('should block a hostname resolving to a metadata IP when the flag is on', async () => {
      resolveTo('169.254.169.254');
      await expectBlocked(flagOn(), internalHost, 'metadata');
    });

    it('should block a hostname resolving to the Alibaba metadata IP when the flag is on', async () => {
      resolveTo('100.100.100.200');
      await expectBlocked(flagOn(), internalHost, 'metadata');
    });
  });

  // 【補足】結果の outcome フィールドの判定を検証する群。success（フック全体の成否）と outcome（実際に起きたこと）は
  // 別物で、非 2xx・タイムアウト・接続失敗でも success は true のまま outcome で区別される点が要点。
  // こちらはモック応答に本物の Response オブジェクトを使う。
  describe('outcome', () => {
    const jsonResponse = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    /** A fetch that only settles when its request signal aborts. （リクエストのシグナルが中断されたときだけ決着する fetch） */
    const hangUntilAborted = () =>
      mockFetch.mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject(init.signal?.reason),
            );
          }),
      );

    it('reports a non-2xx response as a non-blocking error without failing the hook', async () => {
      mockFetch.mockResolvedValueOnce(new Response('boom', { status: 500 }));

      const result = await run();

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.error?.message).toContain('500');
    });

    it('keeps a non-2xx response non-blocking', async () => {
      mockFetch.mockResolvedValueOnce(new Response('boom', { status: 500 }));

      expectContinued(await run());
    });

    // 【補足】呼び出し元が中断していないのに時間切れになった場合は outcome が timeout（cancelled ではない）で、
    // エラーメッセージに実際のタイムアウト値（0.02 秒 = 20ms）が含まれることを検証。
    it('reports its own timeout as timeout when the caller did not abort', async () => {
      hangUntilAborted();
      const controller = new AbortController();

      const result = await run(
        { timeout: 0.02 },
        { signal: controller.signal },
      );

      expect(result.outcome).toBe('timeout');
      expect(result.success).toBe(true);
      expect(result.error?.message).toContain('20ms');
    });

    // 【補足】送信中に呼び出し元が中断した場合は cancelled になることを検証。vi.waitFor で fetch 呼び出しを待ってから中断する。
    it('reports a caller abort during the request as cancelled', async () => {
      hangUntilAborted();
      const controller = new AbortController();

      const execution = run({ timeout: 60 }, { signal: controller.signal });
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalled());
      controller.abort();
      const result = await execution;

      expect(result.outcome).toBe('cancelled');
      expect(result.success).toBe(true);
    });

    it('reports a connection failure as a non-blocking error carrying the fetch error', async () => {
      const connectionError = new TypeError('fetch failed');
      mockFetch.mockRejectedValueOnce(connectionError);

      const result = await run();

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.error).toBe(connectionError);
    });

    it('reports a 2xx deny as blocking while the hook still succeeds', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ decision: 'deny', reason: 'Blocked by policy' }),
      );

      const result = await run();

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('blocking');
    });

    it('reports a plain 2xx response as success', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ continue: true }));

      const result = await run();

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('success');
    });

    // 【補足】PreToolUse では hookSpecificOutput.permissionDecision（allow）が汎用の decision（deny）より優先され、
    // 進捗報告側の判定と一致して success になることを検証。
    it('lets a PreToolUse permission decision override the generic decision, as progress reporting does', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          decision: 'deny',
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
          },
        }),
      );

      expect((await run()).outcome).toBe('success');
    });

    it('reports a caller abort before the request as cancelled', async () => {
      const controller = new AbortController();
      controller.abort();

      const result = await run({}, { signal: controller.signal });

      expect(result.outcome).toBe('cancelled');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('reports a URL outside the allowlist as a failed non-blocking error', async () => {
      const result = await run({ url: 'https://other.com/hook' });

      expect(result.outcome).toBe('non_blocking_error');
      expect(result.success).toBe(false);
    });
  });

  // 【補足】実際に fetch が中断されるタイミングが、表示用に使われる describeHookTimeout（hook-timeout.ts）の
  // 値と一致することを検証する群。表示と実挙動のずれを防ぐのが目的。偽タイマー（fake timers）で時間を進めて確認する。
  describe('timeout matches describeHookTimeout', () => {
    // 【補足】応答を返さない fetch を仕込み、渡された AbortSignal を後から観察できるよう seen に保存する。
    const hangAndCaptureSignal = () => {
      const seen: { signal?: AbortSignal } = {};
      mockFetch.mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_, reject) => {
            seen.signal = init.signal ?? undefined;
            init.signal?.addEventListener('abort', () =>
              reject(init.signal?.reason),
            );
          }),
      );
      return seen;
    };

    /**
     * Under fake timers, runs `config` against a hanging fetch and checks the
     * request signal is still live after `pendingMs` and aborted (or not, per
     * `abortedAfter`) one millisecond later.
     *
     * 日本語
     * 偽タイマーの下で、応答しない fetch に対して `config` を実行し、リクエストのシグナルが
     * `pendingMs` 経過時点ではまだ生きていて、その 1 ミリ秒後には中断されている（`abortedAfter` が
     * false なら中断されていない）ことを確認する。
     */
    const expectAbortTiming = async (
      config: HttpHookConfig,
      pendingMs: number,
      abortedAfter: boolean,
    ) => {
      vi.useFakeTimers();
      try {
        const seen = hangAndCaptureSignal();
        const caller = new AbortController();
        const execution = httpRunner.execute(
          config,
          HookEventName.PreToolUse,
          createMockInput(),
          caller.signal,
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(seen.signal).toBeDefined();
        await vi.advanceTimersByTimeAsync(pendingMs);
        const abortedBefore = seen.signal?.aborted === true;
        await vi.advanceTimersByTimeAsync(1);
        const after = seen.signal?.aborted === true;
        caller.abort();
        await execution;
        expect({ abortedBefore, abortedAfter: after }).toEqual({
          abortedBefore: false,
          abortedAfter,
        });
      } finally {
        vi.useRealTimers();
      }
    };

    it('aborts a configured value in seconds at the described delay', async () => {
      expect(describeHookTimeout(HookType.Http, 60).timeoutMs).toBe(60_000);
      await expectAbortTiming(createMockConfig({ timeout: 60 }), 59_999, true);
    });

    it('aborts an unconfigured hook at the described default', async () => {
      expect(describeHookTimeout(HookType.Http, undefined).timeoutMs).toBe(
        DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS * 1000,
      );
      await expectAbortTiming(
        createMockConfig(),
        DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS * 1000 - 1,
        true,
      );
    });

    // 【補足】負のタイムアウトは「無制限」を意味し（describeHookTimeout は null）、10 分経っても中断されないことを検証。
    it('never aborts a negative timeout, as described', async () => {
      expect(describeHookTimeout(HookType.Http, -1).timeoutMs).toBeNull();
      await expectAbortTiming(
        createMockConfig({ timeout: -1 }),
        10 * 60_000,
        false,
      );
    });
  });

  // 【補足】resetOnceHooks() で once フックの実行記録が消え、再び実行できるようになることを検証。
  describe('resetOnceHooks', () => {
    it('should allow once hooks to execute again after reset', async () => {
      mockFetch.mockResolvedValue(okJson());
      const config = createMockConfig({ once: true });
      const input = createMockInput();

      await httpRunner.execute(config, HookEventName.PreToolUse, input);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      httpRunner.resetOnceHooks();

      await httpRunner.execute(config, HookEventName.PreToolUse, input);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });
});
