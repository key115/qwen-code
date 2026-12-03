/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: harness.ts（受け入れテスト用ハーネス）の単体テスト。
// デーモン・ブラウザー・フェイク OpenAI サーバーをすべてモックし、実際には起動せずに次を検証する:
//   - デーモン起動時の環境変数（MCP ブロッキング、操作者の環境を引き継がないこと）と権限設定
//   - 起動途中の失敗で、起動済みのリソースが正しく片付けられること
//   - live 用の記録プロキシの認証・上流キャンセル・上流リセット時の挙動（ここだけ実 HTTP サーバーを使う）
//   - waitForCardOn() のカード検出
// package.json の test:integration:no-ak（API キー不要の統合テスト）で実行される。
import * as fs from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import type {
  Browser,
  BrowserContext,
  BrowserType,
  Frame,
  Page,
} from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { startFakeOpenAIServer } from '../fake-openai-server.js';
import type { spawnDaemon, SpawnedDaemon } from '../cli/_daemon-harness.js';
import {
  SHOW_TOOL,
  startAcceptanceEnv,
  waitForCardOn,
  type AcceptanceEnv,
} from './harness.js';

// 【補足】vi.mock() のファクトリーはモジュール読み込み時（import より前）に巻き上げられて実行されるため、
// そこから参照するモック関数は vi.hoisted() で同じく巻き上げて先に作っておく必要がある。
// `vi.fn<typeof X>()` で、元の関数と同じシグネチャの型付きモックにしている。
const mocks = vi.hoisted(() => ({
  startFakeOpenAIServer: vi.fn<typeof startFakeOpenAIServer>(),
  spawnDaemon: vi.fn<typeof spawnDaemon>(),
  launch: vi.fn<BrowserType['launch']>(),
  newContext: vi.fn<Browser['newContext']>(),
  grantPermissions: vi.fn<BrowserContext['grantPermissions']>(),
  newPage: vi.fn<BrowserContext['newPage']>(),
  goto: vi.fn<Page['goto']>(),
  browserClose: vi.fn<Browser['close']>(),
  daemonDispose: vi.fn<SpawnedDaemon['dispose']>(),
  backendClose: vi.fn<() => Promise<void>>(),
}));

// 【補足】Playwright・フェイクサーバー・デーモン起動をモジュールごと差し替える。
vi.mock('playwright', () => ({ chromium: { launch: mocks.launch } }));
vi.mock('../fake-openai-server.js', () => ({
  startFakeOpenAIServer: mocks.startFakeOpenAIServer,
}));
vi.mock('../cli/_daemon-harness.js', () => ({
  DEFAULT_CLI_BIN: '/test/cli.js',
  spawnDaemon: mocks.spawnDaemon,
}));

// 【補足】各テストの前に、起動処理が成功する最小限のスタブ（各リソースの close/dispose を含む）を用意する。
// 失敗系のテストは個別に mockRejectedValueOnce で特定ステップを失敗させる。
beforeEach(() => {
  vi.resetAllMocks();
  mocks.backendClose.mockResolvedValue(undefined);
  mocks.daemonDispose.mockResolvedValue(undefined);
  mocks.browserClose.mockResolvedValue(undefined);
  mocks.startFakeOpenAIServer.mockResolvedValue({
    baseUrl: 'http://127.0.0.1:12345',
    requests: [],
    close: mocks.backendClose,
  });
  mocks.spawnDaemon.mockResolvedValue({
    base: 'http://127.0.0.1:23456',
    token: 'test-token',
    dispose: mocks.daemonDispose,
  } as unknown as SpawnedDaemon);
  mocks.launch.mockResolvedValue({
    newContext: mocks.newContext,
    close: mocks.browserClose,
  } as unknown as Browser);
  mocks.newContext.mockResolvedValue({
    grantPermissions: mocks.grantPermissions,
    newPage: mocks.newPage,
  } as unknown as BrowserContext);
  mocks.grantPermissions.mockResolvedValue(undefined);
  mocks.newPage.mockResolvedValue({
    on: vi.fn(),
    goto: mocks.goto,
  } as unknown as Page);
  mocks.goto.mockResolvedValue(null);
});

// 【補足】startAcceptanceEnv() が作った一時ディレクトリ（QWEN_HOME の親 = root）を削除する。
afterEach(async () => {
  const home = mocks.spawnDaemon.mock.calls[0]?.[0]?.env?.['QWEN_HOME'];
  if (home) await fs.rm(path.dirname(home), { recursive: true, force: true });
});

const options = {
  mode: { kind: 'replay', script: () => ({ content: '' }) },
} as const;

// 【補足】指定ポートの上流サーバーへ転送する live モードの設定を作る。`as const` でリテラル型を保つ。
function liveMode(port: number) {
  return {
    kind: 'live',
    model: {
      label: 'test',
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'test-key',
      model: 'test',
    },
  } as const;
}

// 【補足】起動時の設定を検証する。
//   - replay / live どちらでも、操作者が QWEN_CODE_LEGACY_MCP_BLOCKING=0 にしていても
//     デーモンには '1' が渡ること（MCP 検出完了前に最初のプロンプトが走る競合を防ぐ）
//   - settings.json で許可されるのが Generated UI ツールとそのスキルだけで、シェル・編集・
//     書き込み・サブエージェント等が deny されていること（モデルの勝手な副作用を防ぐ）
describe('acceptance environment startup', () => {
  it.each(['replay', 'live'] as const)(
    'waits for MCP discovery before the first %s prompt',
    async (kind) => {
      vi.stubEnv('QWEN_CODE_LEGACY_MCP_BLOCKING', '0');
      let env: AcceptanceEnv | undefined;
      try {
        env = await startAcceptanceEnv({
          mode: kind === 'replay' ? options.mode : liveMode(1),
        });
        expect(mocks.spawnDaemon).toHaveBeenCalledWith(
          expect.objectContaining({
            env: expect.objectContaining({
              QWEN_CODE_LEGACY_MCP_BLOCKING: '1',
            }),
          }),
        );
      } finally {
        await env?.close();
        vi.unstubAllEnvs();
      }
    },
  );

  it('authorizes only the Generated UI call and its bundled skill', async () => {
    const env = await startAcceptanceEnv(options);
    try {
      const settings = JSON.parse(
        await fs.readFile(path.join(env.root, 'home', 'settings.json'), 'utf8'),
      );
      expect(settings.tools.approvalMode).toBe('default');
      expect(settings.permissions.allow).toEqual([
        SHOW_TOOL,
        'Skill(generated-ui)',
      ]);
      expect(settings.permissions.deny).toEqual(
        expect.arrayContaining([
          'run_shell_command',
          'edit',
          'write_file',
          'agent',
          'workflow',
        ]),
      );
      expect(settings.mcp.allowed).toEqual(['generated-ui']);
    } finally {
      await env.close();
    }
  });
});

// 【補足】操作者のシェル環境（エージェントループのフラグや API キー）がデーモンに漏れないことを検証する。
// PATH だけは INHERITED_ENV として引き継がれ、OPENAI_BASE_URL はバックエンドの URL で上書きされる。
describe('acceptance daemon environment', () => {
  it('starts the daemon without the operator environment', async () => {
    vi.stubEnv('QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP', '1');
    vi.stubEnv('QWEN_GENERATED_UI_LIVE_API_KEY', 'operator-secret');
    vi.stubEnv('OPENAI_BASE_URL', 'https://operator.invalid/v1');
    vi.stubEnv('PATH', '/operator/bin');
    let env: AcceptanceEnv | undefined;
    try {
      env = await startAcceptanceEnv(options);
      const daemonEnv = mocks.spawnDaemon.mock.calls[0]?.[0]?.env ?? {};
      // Blank values override what the daemon would inherit from the parent.
      // 空文字の値が、デーモンが親プロセスから引き継ぐはずの値を上書きする。
      expect(daemonEnv['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP']).toBe('');
      expect(daemonEnv['QWEN_GENERATED_UI_LIVE_API_KEY']).toBe('');
      expect(daemonEnv['OPENAI_BASE_URL']).toBe('http://127.0.0.1:12345');
      expect(daemonEnv['PATH']).toBe('/operator/bin');
      expect(
        Object.values(daemonEnv).filter((value) => value.includes('operator')),
      ).toEqual(['/operator/bin']);
    } finally {
      await env?.close();
      vi.unstubAllEnvs();
    }
  });
});

// 【補足】起動の各段階で失敗させ、それまでに起動したものだけが片付けられることを検証する。
// it.each の各行は [段階名, 失敗させるモック, デーモン dispose が呼ばれるか, ブラウザー close が呼ばれるか]。
// （ブラウザー起動自体の失敗では browser 変数が未代入なので close は呼ばれない）
// 2 つ目のテストは、後片付けの各 close が失敗しても元のセットアップエラーを保ったまま
// 残りの後片付けを続けることを確認する。
describe('acceptance environment setup cleanup', () => {
  it.each([
    ['daemon creation', mocks.spawnDaemon, false, false],
    ['browser launch', mocks.launch, true, false],
    ['context creation', mocks.newContext, true, true],
    ['permission setup', mocks.grantPermissions, true, true],
    ['page creation', mocks.newPage, true, true],
    ['page navigation', mocks.goto, true, true],
  ] as const)('cleans up after failed %s', async (_, fail, daemon, browser) => {
    const error = new Error('setup failed');
    fail.mockRejectedValueOnce(error);

    await expect(startAcceptanceEnv(options)).rejects.toBe(error);

    expect(mocks.backendClose).toHaveBeenCalledTimes(1);
    expect(mocks.daemonDispose).toHaveBeenCalledTimes(daemon ? 1 : 0);
    expect(mocks.browserClose).toHaveBeenCalledTimes(browser ? 1 : 0);
  });

  it('preserves the setup error and continues cleanup when closing fails', async () => {
    const error = new Error('navigation failed');
    mocks.goto.mockRejectedValueOnce(error);
    mocks.browserClose.mockRejectedValueOnce(new Error('browser close failed'));
    mocks.daemonDispose.mockRejectedValueOnce(new Error('daemon close failed'));
    mocks.backendClose.mockRejectedValueOnce(new Error('backend close failed'));

    await expect(startAcceptanceEnv(options)).rejects.toBe(error);

    expect(mocks.browserClose).toHaveBeenCalledTimes(1);
    expect(mocks.daemonDispose).toHaveBeenCalledTimes(1);
    expect(mocks.backendClose).toHaveBeenCalledTimes(1);
  });
});

// 【補足】live モードの記録用プロキシを、実際のローカル HTTP サーバーを上流として検証する。
describe('live recording proxy', () => {
  // 【補足】デーモンに渡された接続先・キー（= プロキシの URL と proxyKey）でプロキシにリクエストする。
  function proxyFetch(init?: RequestInit) {
    const env = mocks.spawnDaemon.mock.calls[0][0]?.env;
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${env?.['OPENAI_API_KEY']}`);
    return fetch(`${env?.['OPENAI_BASE_URL']}/chat/completions`, {
      ...init,
      headers,
    });
  }

  // 【補足】正しい proxyKey が無いリクエストは 401 になり、記録も転送もされないこと、
  // 正しいリクエストは上流に本物の API キー（test-key）付きで転送されることを確認する。
  it('authenticates clients before recording or forwarding', async () => {
    const authorizations: Array<string | undefined> = [];
    const upstream = createServer((request, response) => {
      authorizations.push(request.headers.authorization);
      response.end('ok');
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    let env: AcceptanceEnv | undefined;
    try {
      env = await startAcceptanceEnv({
        mode: liveMode((upstream.address() as AddressInfo).port),
      });
      const daemonEnv = mocks.spawnDaemon.mock.calls[0][0]?.env;
      const url = `${daemonEnv?.['OPENAI_BASE_URL']}/chat/completions`;
      const body = JSON.stringify({
        messages: [{ role: 'user', content: 'test message' }],
      });
      expect(daemonEnv?.['OPENAI_API_KEY']).toMatch(/^[a-f0-9]{64}$/);

      const missing = await fetch(url, { method: 'POST', body });
      expect(missing.status).toBe(401);
      const invalid = await fetch(url, {
        method: 'POST',
        headers: { authorization: 'Bearer wrong-key' },
        body,
      });
      expect(invalid.status).toBe(401);
      expect(authorizations).toEqual([]);
      expect(env.requests).toEqual([]);

      const valid = await proxyFetch({ method: 'POST', body });
      expect(await valid.text()).toBe('ok');
      expect(authorizations).toEqual(['Bearer test-key']);
      expect(env.requests).toMatchObject([{ lastUserText: 'test message' }]);
    } finally {
      await env?.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  // 【補足】ストリーミング中にクライアントが切断した場合、またはプロキシ自体を閉じた場合に、
  // 上流への接続も閉じられる（生成が無駄に続かない）ことを確認する。
  // クライアント切断のケースでは、その後もプロキシが次のリクエストを処理できることも確認する。
  it.each(['client disconnect', 'proxy close'])(
    'cancels upstream generation after %s',
    async (cause) => {
      let upstreamClosed = false;
      let requests = 0;
      const upstream = createServer((_request, response) => {
        if (requests++ > 0) {
          response.end('ok');
          return;
        }
        response.on('close', () => {
          upstreamClosed = true;
        });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write('data: partial\n\n');
      });
      await new Promise<void>((resolve) =>
        upstream.listen(0, '127.0.0.1', resolve),
      );
      let env: AcceptanceEnv | undefined;
      const controller = new AbortController();
      try {
        const { port } = upstream.address() as AddressInfo;
        env = await startAcceptanceEnv({ mode: liveMode(port) });
        const response = await proxyFetch({
          signal: controller.signal,
        });
        const first = await response.body!.getReader().read();
        expect(new TextDecoder().decode(first.value)).toBe('data: partial\n\n');
        if (cause === 'client disconnect') controller.abort();
        else await env.close();

        await expect.poll(() => upstreamClosed, { timeout: 2_000 }).toBe(true);
        if (cause === 'client disconnect') {
          const next = await proxyFetch();
          expect(await next.text()).toBe('ok');
        }
      } finally {
        controller.abort();
        await env?.close();
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      }
    },
  );

  // 【補足】上流が接続をリセットした場合の挙動:
  //   - ヘッダー送信前なら 502 と JSON のエラーボディを返す
  //   - ヘッダー送信後ならクライアントへの接続を破棄する（読み取りが失敗する）
  // どちらの場合もプロキシは生き残り、次のリクエストに 200 で応答できること。
  it.each([false, true])(
    'handles an upstream reset with headersSent=%s',
    async (afterHeaders) => {
      let failedResponse: ServerResponse | undefined;
      let requests = 0;
      const upstream = createServer((_request, response) => {
        if (requests++ > 0) {
          response.end('ok');
        } else if (afterHeaders) {
          failedResponse = response;
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write('data: partial\n\n');
        } else {
          response.destroy();
        }
      });
      await new Promise<void>((resolve) =>
        upstream.listen(0, '127.0.0.1', resolve),
      );
      let env: AcceptanceEnv | undefined;
      try {
        const { port } = upstream.address() as AddressInfo;
        env = await startAcceptanceEnv({ mode: liveMode(port) });
        const signal = AbortSignal.timeout(5_000);
        const response = await proxyFetch({
          method: 'POST',
          body: '{}',
          signal,
        });
        if (afterHeaders) {
          expect(response.status).toBe(200);
          const reader = response.body!.getReader();
          const first = await reader.read();
          expect(new TextDecoder().decode(first.value)).toBe(
            'data: partial\n\n',
          );
          failedResponse!.destroy();
          await expect(reader.read()).rejects.toThrow();
          expect(signal.aborted).toBe(false);
        } else {
          expect(response.status).toBe(502);
          expect(await response.json()).toEqual({
            error: { message: expect.any(String) },
          });
        }
        const next = await proxyFetch();
        expect(next.status).toBe(200);
        expect(await next.text()).toBe('ok');
      } finally {
        await env?.close();
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      }
    },
  );
});

// 【補足】view フレームの最初の要素が非表示でも、`body *:visible` で可視の内容を見つけて
// カードを準備完了と判定できることを、Page / Frame の最小限のスタブで確認する。
describe('card readiness', () => {
  it('finds visible content when the first element is hidden', async () => {
    const app = { name: () => 'app' } as Frame;
    const view = {
      name: () => 'view',
      parentFrame: () => app,
      isDetached: () => false,
      locator: (selector: string) => ({
        first: () => ({ isVisible: async () => selector === 'body *:visible' }),
      }),
    } as unknown as Frame;
    const page = {
      frames: () => [app, view],
      waitForTimeout: async () => {},
    } as unknown as Page;

    await expect(waitForCardOn(page, 0, 20)).resolves.toEqual({ view, app });
  });
});
