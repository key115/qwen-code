/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】このファイルの役割: packages/cli/src/serve/routes/a2ui-action.ts のテスト。
// - 前半（describe 'POST /session/:id/a2ui-action'）: registerA2uiActionRoutes() が登録するルートを express +
//   supertest で叩き、入力検証・UI 用 MCP サーバーの探索順序・信頼/世代（generation）チェック・エラー秘匿を検証する。
//   実際の MCP 呼び出し（callAction）は makeApp() で偽関数に差し替える。
// - 後半（describe 'helpers'）: 公開ヘルパー（extractA2uiActionResult / usableServerConfig / buildTransport /
//   callA2uiAction / findFromSettingsFile）を単体で検証する。MCP SDK は下の vi.mock で偽クラスに置き換える。
// 本番での登録元は packages/cli/src/serve/server.ts の registerA2uiActionRoutes() 呼び出し。

// 【補足】MCP SDK（@modelcontextprotocol/sdk）のクライアント・トランスポートを置き換える偽クラス群と、
// それらが生成されたインスタンスや挙動を記録・制御する共有状態（state）を作る。
// vi.hoisted() は vi.mock() のファクトリーより先に評価されるよう巻き上げられるため、ファクトリー内から参照できる
// （通常の const だと vi.mock の巻き上げより後に初期化され参照エラーになる）。
// - connectError を設定すると Client.connect() が失敗する
// - toolResult は Client.callTool() が返す MCP ツール結果
const sdkMocks = vi.hoisted(() => {
  const state = {
    stdioTransports: [] as unknown[],
    httpTransports: [] as unknown[],
    clients: [] as unknown[],
    connectError: undefined as Error | undefined,
    toolResult: { content: [{ type: 'text', text: 'ok' }] } as unknown,
  };

  class MockStdioClientTransport {
    close = vi.fn(async () => {});

    constructor(public options: unknown) {
      state.stdioTransports.push(this);
    }
  }

  class MockStreamableHTTPClientTransport {
    close = vi.fn(async () => {});

    constructor(public url: URL) {
      state.httpTransports.push(this);
    }
  }

  class MockClient {
    connect = vi.fn(async () => {
      if (state.connectError) throw state.connectError;
    });
    callTool = vi.fn(async () => state.toolResult);
    close = vi.fn(async () => {});

    constructor(public clientInfo: unknown) {
      state.clients.push(this);
    }
  }

  return {
    state,
    MockClient,
    MockStdioClientTransport,
    MockStreamableHTTPClientTransport,
  };
});

// 【補足】テスト対象モジュールが import する MCP SDK の 3 モジュールを偽物に差し替える。
// stdio 側の DEFAULT_INHERITED_ENV_VARS も、子プロセスへ引き継ぐ環境変数の既定リストとして最小限（HOME, PATH）を与える。
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: sdkMocks.MockClient,
}));
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  DEFAULT_INHERITED_ENV_VARS: ['HOME', 'PATH'],
  StdioClientTransport: sdkMocks.MockStdioClientTransport,
}));
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: sdkMocks.MockStreamableHTTPClientTransport,
}));

import {
  registerA2uiActionRoutes,
  buildTransport,
  callA2uiAction,
  extractA2uiActionResult,
  findFromSettingsFile,
  usableServerConfig,
  type A2uiActionArgs,
  type A2uiActionResult,
  type McpServerCell,
  type McpServerConfigLike,
} from './a2ui-action.js';

// 【補足】A2UI アクションルートだけを登録した express アプリを作るヘルパー。
// - servers / serversError: デーモンが知っている MCP サーバー一覧（getMcpServers）とその取得失敗の模擬
// - isWorkspaceTrusted / captureGenerationAssertion: 信頼判定と「ランタイム世代が閉じていないか」の確認関数（任意）
// - callAction: 実際の MCP 呼び出しの代わり。省略時は渡された設定（configs）と引数（calls）を記録して固定値を返す
// mutate（認証などのミドルウェア）は素通し、safeBody は JSON ボディをそのまま返す簡易版にしている。
// `...(cond ? { key } : {})` はオブジェクトのスプレッド構文で、条件が真のときだけプロパティを付け足す書き方。
function makeApp(opts: {
  servers?: McpServerCell[];
  serversError?: boolean;
  callAction?: (
    cfg: McpServerConfigLike,
    args: A2uiActionArgs,
  ) => Promise<A2uiActionResult>;
  workspace?: string;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
}) {
  const app = express();
  app.use(express.json());
  const calls: A2uiActionArgs[] = [];
  const configs: McpServerConfigLike[] = [];
  registerA2uiActionRoutes(app, {
    boundWorkspace: opts.workspace ?? '/nonexistent-workspace',
    mutate: () => (_req, _res, next) => next(),
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    getMcpServers: async () => {
      if (opts.serversError) throw new Error('status unavailable');
      return opts.servers ?? [];
    },
    ...(opts.isWorkspaceTrusted
      ? { isWorkspaceTrusted: opts.isWorkspaceTrusted }
      : {}),
    ...(opts.captureGenerationAssertion
      ? { captureGenerationAssertion: opts.captureGenerationAssertion }
      : {}),
    callAction:
      opts.callAction ??
      (async (cfg, args) => {
        configs.push(cfg);
        calls.push(args);
        return { commands: [{ version: 'v0.9' }], fallback: 'ok' };
      }),
  });
  return { app, calls, configs };
}

// 【補足】名前に "a2ui" を含み接続済み（connected）の stdio 型サーバー。探索で最優先に選ばれる典型例。
const STDIO_SERVER: McpServerCell = {
  name: 'a2ui-ui',
  mcpStatus: 'connected',
  config: { command: 'node', args: ['server.mjs'] },
};

describe('POST /session/:id/a2ui-action', () => {
  // 【補足】アクション名（name）が無い・空白のみの場合は 400 で弾く（トリム後に空かどうかを判定）。
  it('rejects a missing or empty name with 400', async () => {
    const { app } = makeApp({ servers: [STDIO_SERVER] });
    await request(app).post('/session/s1/a2ui-action').send({}).expect(400);
    await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: '  ' })
      .expect(400);
  });

  // 【補足】名前に "a2ui" を含むサーバーが一つも無ければ、中継先が無いので 503 を返す。
  it('returns 503 when no a2ui server is discoverable anywhere', async () => {
    const { app } = makeApp({
      servers: [{ name: 'github', config: { command: 'x' } }],
    });
    const res = await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: 'go' })
      .expect(503);
    expect(res.body.error).toMatch(/no a2ui MCP server/);
  });

  // 【補足】未信頼ワークスペースではサーバー探索も呼び出しもせず 403 untrusted_workspace を返す。
  // ワークスペース設定由来の MCP サーバー（任意コマンドの実行を伴う）を勝手に起動しないためのセキュリティ検査。
  it('does not discover or invoke workspace MCP servers when untrusted', async () => {
    const callAction = vi.fn(async () => ({ commands: [], fallback: '' }));
    const { app } = makeApp({
      servers: [STDIO_SERVER],
      callAction,
      isWorkspaceTrusted: () => false,
    });

    const res = await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: 'go' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(callAction).not.toHaveBeenCalled();
  });

  // 【補足】未信頼かつランタイム世代も閉じている場合、信頼チェックが先に評価され 403 が優先されることを検証する
  // （エラーの優先順位を固定するためのテスト）。
  it('returns 403 (not 503) when untrusted even if the generation is also closed', async () => {
    const callAction = vi.fn(async () => ({ commands: [], fallback: '' }));
    const { app } = makeApp({
      servers: [STDIO_SERVER],
      callAction,
      isWorkspaceTrusted: () => false,
      captureGenerationAssertion: () => () => {
        throw Object.assign(new Error('closed'), {
          code: 'workspace_generation_closed',
        });
      },
    });

    const res = await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: 'go' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(callAction).not.toHaveBeenCalled();
  });

  // 【補足】captureGenerationAssertion() が返すアサーション関数は、1 回目（探索前）は通り、2 回目（探索後）に
  // workspace_generation_closed を投げるよう細工している。探索中にワークスペースのランタイムが入れ替わった/閉じた場合、
  // 古い設定で MCP を呼ばずに 503 workspace_runtime_unavailable を返すことを確認する。
  it('returns 503 when the runtime generation closes during discovery', async () => {
    let open = true;
    const callAction = vi.fn(async () => ({ commands: [], fallback: '' }));
    const { app } = makeApp({
      servers: [STDIO_SERVER],
      callAction,
      captureGenerationAssertion: () => () => {
        if (!open) {
          throw Object.assign(new Error('closed'), {
            code: 'workspace_generation_closed',
          });
        }
        open = false;
      },
    });

    const res = await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: 'go' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(callAction).not.toHaveBeenCalled();
  });

  // 【補足】正常系: name はトリムされ（' submit ' → 'submit'）、surfaceId / context と共に action ツールへ渡され、
  // ツールの戻り値（継続コマンド commands と代替テキスト fallback）がそのまま HTTP 200 で返る。
  it('proxies to the action tool and returns its continuation', async () => {
    const { app, calls } = makeApp({ servers: [STDIO_SERVER] });
    const res = await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: ' submit ', surfaceId: 'ui_1', context: { a: 1 } })
      .expect(200);
    expect(res.body).toEqual({
      commands: [{ version: 'v0.9' }],
      fallback: 'ok',
    });
    expect(calls).toEqual([
      { name: 'submit', surfaceId: 'ui_1', context: { a: 1 } },
    ]);
  });

  // 【補足】context はプレーンオブジェクトのみ許可。配列などは転送せず落とす（undefined になる）ことを検証する。
  it('strips a non-object/array context instead of forwarding it', async () => {
    const { app, calls } = makeApp({ servers: [STDIO_SERVER] });
    await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: 'go', context: [1, 2, 3] })
      .expect(200);
    expect(calls[0].context).toBeUndefined();
  });

  // 【補足】一覧上は先に並んでいても切断中（disconnected）のサーバーより、接続済みサーバーを優先して選ぶ。
  it('prefers a connected server over a merely-listed one', async () => {
    const disconnected: McpServerCell = {
      name: 'a2ui-old',
      mcpStatus: 'disconnected',
      config: { command: 'old' },
    };
    const { app, configs } = makeApp({ servers: [disconnected, STDIO_SERVER] });
    await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: 'go' })
      .expect(200);
    expect(configs[0]).toEqual(STDIO_SERVER.config);
  });

  // 【補足】接続済みでも設定が使えない（httpUrl が URL として不正）サーバーは飛ばし、後ろの有効なサーバーを使う。
  it('skips unusable runtime configs and uses a later valid server', async () => {
    const badConnected: McpServerCell = {
      name: 'a2ui-bad',
      mcpStatus: 'connected',
      config: { httpUrl: 'not a url' },
    };
    const goodListed: McpServerCell = {
      name: 'a2ui-good',
      config: { command: 'node', args: ['good.mjs'] },
    };
    const { app, configs } = makeApp({
      servers: [badConnected, goodListed],
    });

    await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: 'go' })
      .expect(200);

    expect(configs[0]).toEqual(goodListed.config);
  });

  // 【補足】command と不正な httpUrl が混在する設定は、stdio として使えそうでも「使えない」と判定して飛ばす
  // （httpUrl が指定されていればそちらが優先されるため、壊れた httpUrl を黙って無視しない）。
  it('skips mixed runtime configs with invalid httpUrl before stdio fallback', async () => {
    const badMixed: McpServerCell = {
      name: 'a2ui-bad-mixed',
      mcpStatus: 'connected',
      config: { command: 'node', httpUrl: 'not a url' },
    };
    const goodListed: McpServerCell = {
      name: 'a2ui-good',
      config: { command: 'node', args: ['good.mjs'] },
    };
    const { app, configs } = makeApp({
      servers: [badMixed, goodListed],
    });

    await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: 'go' })
      .expect(200);

    expect(configs[0]).toEqual(goodListed.config);
  });

  // 【補足】デーモンの MCP 状態取得が失敗したとき、ワークスペースの .qwen/settings.json の mcpServers から
  // "a2ui" を含むサーバーを探すフォールバックを検証する。一時ディレクトリに実ファイルを書いて試し、finally で削除する。
  it('falls back to workspace settings when daemon status is unavailable', async () => {
    const ws = await fsp.mkdtemp(path.join(os.tmpdir(), 'a2ui-action-test-'));
    await fsp.mkdir(path.join(ws, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(ws, '.qwen', 'settings.json'),
      JSON.stringify({
        mcpServers: { 'my-a2ui': { command: 'node', args: ['x.mjs'] } },
      }),
    );
    try {
      const { app, configs } = makeApp({ serversError: true, workspace: ws });
      await request(app)
        .post('/session/s1/a2ui-action')
        .send({ name: 'go' })
        .expect(200);
      expect(configs[0]).toEqual({ command: 'node', args: ['x.mjs'] });
    } finally {
      await fsp.rm(ws, { recursive: true, force: true });
    }
  });

  // 【補足】フォールバック時も、使えない設定（command が空）は飛ばして有効な設定（httpUrl）を選ぶ。
  it('skips unusable workspace settings configs during fallback', async () => {
    const ws = await fsp.mkdtemp(path.join(os.tmpdir(), 'a2ui-action-test-'));
    await fsp.mkdir(path.join(ws, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(ws, '.qwen', 'settings.json'),
      JSON.stringify({
        mcpServers: {
          'bad-a2ui': { command: '' },
          'good-a2ui': { httpUrl: 'https://example.com/mcp' },
        },
      }),
    );
    try {
      const { app, configs } = makeApp({ serversError: true, workspace: ws });
      await request(app)
        .post('/session/s1/a2ui-action')
        .send({ name: 'go' })
        .expect(200);
      expect(configs[0]).toEqual({ httpUrl: 'https://example.com/mcp' });
    } finally {
      await fsp.rm(ws, { recursive: true, force: true });
    }
  });

  // 【補足】MCP 呼び出しが失敗した場合は汎用の 502 メッセージだけを返し、内部のパスなど（/secret/path）を
  // レスポンスに漏らさないことを検証する。stderr への詳細ログはテスト出力を汚さないよう spyOn で握りつぶしている。
  it('maps proxy failures to a generic 502 without leaking details', async () => {
    const errSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const { app } = makeApp({
      servers: [STDIO_SERVER],
      callAction: async () => {
        throw new Error('spawn /secret/path failed');
      },
    });
    const res = await request(app)
      .post('/session/s1/a2ui-action')
      .send({ name: 'go' })
      .expect(502);
    expect(res.body).toEqual({ error: 'a2ui action call failed' });
    expect(JSON.stringify(res.body)).not.toContain('/secret/path');
    errSpy.mockRestore();
  });
});

// 【補足】a2ui-action.ts のヘルパー関数の単体テスト。beforeEach で MCP SDK 偽クラスの共有状態をリセットし、
// テスト間で生成インスタンスの記録や接続エラー設定が持ち越されないようにしている。
describe('helpers', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sdkMocks.state.stdioTransports.length = 0;
    sdkMocks.state.httpTransports.length = 0;
    sdkMocks.state.clients.length = 0;
    sdkMocks.state.connectError = undefined;
    sdkMocks.state.toolResult = { content: [{ type: 'text', text: 'ok' }] };
  });
  afterEach(() => vi.restoreAllMocks());

  // 【補足】MCP ツール結果の content から、mimeType=application/a2ui+json の最初のリソースだけをコマンド配列として採用し
  // （2 つ目は無視）、text 型パーツは連結して fallback（A2UI を描画できないクライアント向けの代替テキスト）にする。
  it('extracts the first A2UI resource and accumulates text fallback', () => {
    const result = extractA2uiActionResult({
      content: [
        { type: 'text', text: 'before ' },
        {
          type: 'resource',
          resource: {
            mimeType: 'application/a2ui+json',
            text: JSON.stringify([
              {
                command: 'update',
                payload: { items: [['nested']], label: 'say "hi"' },
              },
            ]),
          },
        },
        {
          type: 'resource',
          resource: {
            mimeType: 'application/a2ui+json',
            text: JSON.stringify([{ command: 'ignored' }]),
          },
        },
        { type: 'text', text: 'after' },
      ],
    });

    expect(result).toEqual({
      commands: [
        {
          command: 'update',
          payload: { items: [['nested']], label: 'say "hi"' },
        },
      ],
      fallback: 'before after',
    });
  });

  // 【補足】JSON として壊れている・配列でないリソースは無視され commands は null になる。
  // 一方、空配列 [] は「コマンド無し」という有効な応答として [] のまま保持される（null と区別する）。
  it('keeps empty arrays and ignores invalid or non-array resources', () => {
    expect(
      extractA2uiActionResult({
        content: [
          {
            type: 'resource',
            resource: {
              mimeType: 'application/a2ui+json',
              text: '[',
            },
          },
          {
            type: 'resource',
            resource: {
              mimeType: 'application/a2ui+json',
              text: '{"command":"not-array"}',
            },
          },
        ],
      }),
    ).toEqual({ commands: null, fallback: '' });

    expect(
      extractA2uiActionResult({
        content: [
          {
            type: 'resource',
            resource: {
              mimeType: 'application/a2ui+json',
              text: '[]',
            },
          },
        ],
      }),
    ).toEqual({ commands: [], fallback: '' });
  });

  // 【補足】ツール結果が isError: true の場合は例外を投げる。text があればその内容を、無ければ 'unknown error' を含める。
  it('throws MCP tool errors with text details when present', () => {
    expect(() =>
      extractA2uiActionResult({
        isError: true,
        content: [
          { type: 'text', text: 'bad ' },
          { type: 'text', text: 'input' },
        ],
      }),
    ).toThrow('a2ui action tool returned error: bad input');

    expect(() => extractA2uiActionResult({ isError: true })).toThrow(
      'a2ui action tool returned error: unknown error',
    );
  });

  // 【補足】使える設定の判定表: 空白でない command（stdio）、または http/https の正しい httpUrl（Streamable HTTP）。
  // 不正 URL・ftp スキーム・command と壊れた httpUrl の混在・空オブジェクト・undefined はすべて false。
  it('usableServerConfig accepts stdio or streamable-http shapes only', () => {
    expect(usableServerConfig({ command: 'node' })).toBe(true);
    expect(usableServerConfig({ command: '' })).toBe(false);
    expect(usableServerConfig({ command: '   ' })).toBe(false);
    expect(usableServerConfig({ httpUrl: 'http://x/mcp' })).toBe(true);
    expect(usableServerConfig({ httpUrl: 'https://x/mcp' })).toBe(true);
    expect(usableServerConfig({ httpUrl: 'not a url' })).toBe(false);
    expect(usableServerConfig({ httpUrl: 'ftp://x/mcp' })).toBe(false);
    expect(usableServerConfig({ command: 'node', httpUrl: 'not a url' })).toBe(
      false,
    );
    expect(usableServerConfig({})).toBe(false);
    expect(usableServerConfig(undefined)).toBe(false);
  });

  // 【補足】httpUrl 設定からは Streamable HTTP トランスポートが作られ、stdio トランスポートは作られない。
  it('buildTransport creates streamable HTTP transports', () => {
    buildTransport({ httpUrl: 'https://example.com/mcp' });

    const transport = sdkMocks.state.httpTransports[0] as { url: URL };
    expect(transport.url.href).toBe('https://example.com/mcp');
    expect(sdkMocks.state.stdioTransports).toHaveLength(0);
  });

  // 【補足】stdio の MCP サーバー（子プロセス）に渡す環境変数の組み立てを検証する:
  // - ランタイム環境（runtimeEnv）を土台にし、サーバー設定の env で上書きする（A2UI_TOKEN は 'secret' が勝つ）
  // - BASH_FUNC_* や値が "() {" で始まるシェル関数定義は除去する（Shellshock 系の注入対策）
  // - デーモン自身の認証トークン QWEN_SERVER_TOKEN は、設定で明示されても子プロセスに渡さない（秘密の漏洩防止）
  // env 未指定の 2 回目の呼び出しでも、ランタイム環境は引き継がれつつ QWEN_SERVER_TOKEN は除かれることを確認する。
  it('buildTransport uses the scrubbed runtime env for stdio transports', () => {
    const runtimeEnv = {
      HOME: '/runtime/home',
      PATH: '/runtime/bin',
      RUNTIME_ONLY: 'yes',
      A2UI_TOKEN: 'base',
      OPENAI_API_KEY: 'runtime-key',
      QWEN_SERVER_TOKEN: 'daemon-secret',
      BASH_FUNC_bad: '() { ignored; }',
      SHELL_FUNC: '() { ignored; }',
    };
    buildTransport(
      {
        command: 'node',
        args: ['server.mjs'],
        env: {
          A2UI_TOKEN: 'secret',
          QWEN_SERVER_TOKEN: 'explicit-secret',
        },
        cwd: '/workspace',
      },
      runtimeEnv,
    );
    buildTransport({ command: 'node' }, runtimeEnv);

    const withEnv = sdkMocks.state.stdioTransports[0] as {
      options: {
        command: string;
        args: string[];
        env?: Record<string, string | undefined>;
        cwd?: string;
      };
    };
    const withoutEnv = sdkMocks.state.stdioTransports[1] as {
      options: { env?: Record<string, string | undefined> };
    };
    expect(withEnv.options).toMatchObject({
      command: 'node',
      args: ['server.mjs'],
      cwd: '/workspace',
    });
    expect(withEnv.options.env).toMatchObject({
      HOME: '/runtime/home',
      PATH: '/runtime/bin',
      RUNTIME_ONLY: 'yes',
      A2UI_TOKEN: 'secret',
      OPENAI_API_KEY: 'runtime-key',
    });
    expect(withEnv.options.env?.['BASH_FUNC_bad']).toBeUndefined();
    expect(withEnv.options.env?.['SHELL_FUNC']).toBeUndefined();
    expect(withEnv.options.env?.['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(withoutEnv.options.env?.['PATH']).toBe('/runtime/bin');
    expect(withoutEnv.options.env?.['A2UI_TOKEN']).toBe('base');
    expect(withoutEnv.options.env?.['QWEN_SERVER_TOKEN']).toBeUndefined();
  });

  // 【補足】使い捨てクライアントの一連の流れ: connect（タイムアウト 15 秒）→ 'action' ツール呼び出し（同じく 15 秒）→
  // トランスポートとクライアントを両方 1 回ずつ close。ツール結果に A2UI リソースが無いので commands は null。
  it('callA2uiAction connects, calls the action tool, and closes resources', async () => {
    const result = await callA2uiAction({ command: 'node' }, { name: 'tap' });

    const transport = sdkMocks.state.stdioTransports[0];
    const client = sdkMocks.state.clients[0] as {
      connect: unknown;
      callTool: unknown;
      close: unknown;
    };
    expect(result).toEqual({ commands: null, fallback: 'ok' });
    expect(client.connect).toHaveBeenCalledWith(transport, {
      timeout: 15_000,
    });
    expect(client.callTool).toHaveBeenCalledWith(
      { name: 'action', arguments: { name: 'tap' } },
      undefined,
      { timeout: 15_000 },
    );
    expect((transport as { close: unknown }).close).toHaveBeenCalledTimes(1);
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  // 【補足】接続に失敗しても（例外が呼び出し元に伝わりつつ）トランスポートとクライアントは必ず close される
  // （finally 相当の後始末で子プロセスやソケットのリークを防ぐ）。ツールは呼ばれない。
  it('callA2uiAction closes resources when connect fails', async () => {
    sdkMocks.state.connectError = new Error('connect failed');

    await expect(
      callA2uiAction({ command: 'node' }, { name: 'tap' }),
    ).rejects.toThrow('connect failed');

    const transport = sdkMocks.state.stdioTransports[0] as { close: unknown };
    const client = sdkMocks.state.clients[0] as {
      callTool: unknown;
      close: unknown;
    };
    expect(client.callTool).not.toHaveBeenCalled();
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  // 【補足】settings.json が存在しない、または JSON として解析できない場合は例外ではなく null を返す。
  it('findFromSettingsFile returns null for a missing or unparseable file', async () => {
    expect(await findFromSettingsFile('/definitely-missing-dir')).toBeNull();
    const ws = await fsp.mkdtemp(path.join(os.tmpdir(), 'a2ui-action-test-'));
    await fsp.mkdir(path.join(ws, '.qwen'), { recursive: true });
    await fsp.writeFile(path.join(ws, '.qwen', 'settings.json'), '{not json');
    try {
      expect(await findFromSettingsFile(ws)).toBeNull();
    } finally {
      await fsp.rm(ws, { recursive: true, force: true });
    }
  });
});
