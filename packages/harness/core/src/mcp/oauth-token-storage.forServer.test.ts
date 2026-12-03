/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: ./oauth-token-storage.ts の MCPOAuthTokenStorage.forServer()
// （サーバー ID ごとに OAuth トークンを保存するストレージ）を、本物のファイル保存とロックを使って検証する。
// 主な観点:
//   1. キーの分離: 企業（enterprise）ユーザー間、ユーザー設定とプラグイン、URL 違いで資格情報を混ぜない
//   2. 旧形式（サーバー名だけをキーにした legacy エントリ）の読み取り・移行（adoptLegacy）・削除
//   3. 並行処理: トークン更新（refresh）中の削除・再ログイン・ロック奪取があっても、古いトークンを
//      書き戻したり、新しいサインインを消したりしないこと
//   4. 中断（AbortSignal）されたリフレッシュの結果を保存しないこと
// describe.each で「平文ファイル」と「暗号化ファイル」の 2 つの保存方式それぞれに同じテストを流す。
// トークン保存は認証情報の漏えいに直結するため、競合状態（race condition）まで細かく固定している。

// 【補足】一時ディレクトリのパス。vi.mock のファクトリから参照するため vi.hoisted で先に作る。
const dirs = vi.hoisted(() => ({ root: '' }));
// 【補足】設定ディレクトリとトークンファイルの場所を一時ディレクトリへ差し替える。
vi.mock('../config/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/storage.js')>();
  return {
    ...actual,
    Storage: Object.assign(Object.create(actual.Storage), {
      getMcpOAuthTokensPath: () => join(dirs.root, 'mcp-oauth-tokens.json'),
      getGlobalConfigDir: () => dirs.root,
    }),
  };
});
vi.mock('../utils/paths.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getConfigHomeDir: () => dirs.root,
}));
// 【補足】ファイルロックの振る舞いをテストから切り替えるためのフラグ群。
//   fail             … 書き込みロック（write）を「使用中」にして取得失敗させる
//   writeCompromised … ロック取得後に「他プロセスに奪われた」ことを assertHeld で報告させる
//   refresh.fail     … リフレッシュ用ロックを使用中にし、その直前に beforeFail を実行する
const locks = vi.hoisted(() => ({
  fail: false,
  /** Runs the write-lock action with an `assertHeld` that reports a takeover. （書き込みロック中の処理を、「奪われた」と報告する `assertHeld` 付きで実行する） */
  writeCompromised: false,
  refresh: {
    fail: false,
    /** Runs before the refresh lock is reported busy, i.e. "meanwhile". （リフレッシュロックが使用中と報告される前に実行される処理。つまり「その間に」起きる出来事） */
    beforeFail: undefined as (() => Promise<void>) | undefined,
  },
}));
vi.mock('./oauthFileLock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./oauthFileLock.js')>();
  return {
    ...actual,
    // `locks.fail` makes the `write` lock busy; `locks.refresh.fail` the
    // refresh lock, so a test can act while a refresh waits for it.
    // `locks.fail` は `write` ロックを使用中にし、`locks.refresh.fail` はリフレッシュロックを
    // 使用中にする。これにより、リフレッシュがロック待ちの間にテストが割り込んで操作できる。
    lockMcpOAuthCredential: async (
      ...args: Parameters<typeof actual.lockMcpOAuthCredential>
    ) => {
      if (locks.fail && args[0] === 'write') throw new Error('lock busy');
      if (locks.refresh.fail && args[0] === 'refresh') {
        await locks.refresh.beforeFail?.();
        throw new Error('refresh lock busy');
      }
      return actual.lockMcpOAuthCredential(...args);
    },
    withMcpOAuthCredentialLock: async (
      ...args: Parameters<typeof actual.withMcpOAuthCredentialLock>
    ) => {
      if (locks.fail && args[0] === 'write') {
        throw new Error('lock busy');
      }
      if (locks.writeCompromised && args[0] === 'write') {
        const { LockLostError } = await import('../utils/fileLock.js');
        return args[2](() => {
          throw new LockLostError('lock taken over');
        });
      }
      return actual.withMcpOAuthCredentialLock(...args);
    },
  };
});

import {
  MCP_ENTERPRISE_SOURCE,
  type MCPServerConfig,
} from './mcpServerConfig.js';
import type { OAuthToken } from './token-storage/types.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import { MCPOAuthProvider } from './connector/oauth/provider.js';
import { McpOAuthTokenProvider } from './connector/oauth/token-provider.js';
import { lockMcpOAuthCredential } from './oauthFileLock.js';
import { OAuthTokenEndpointError } from '../utils/oauth-flow.js';
import { mcpOAuthCredentialIdentity } from './oauthCredentialIdentity.js';
import { FORCE_ENCRYPTED_FILE_ENV_VAR } from './token-storage/index.js';
import {
  FORCE_FILE_STORAGE_ENV_VAR,
  resetKeychainSelection,
} from '../services/keychainService.js';
import { prepareHttpConnection } from './connector/httpPreparation.js';

// 【補足】共通の設定: ユーザー設定のサーバー（user）と、同じ URL のプラグインのサーバー（plugin）。
const URL_ = 'https://mcp.example.com/mcp';
const user: MCPServerConfig = { url: URL_ };
const plugin: MCPServerConfig = {
  url: URL_,
  plugin: { id: 'github@market', name: 'gh', path: '/p' },
};
const token = (accessToken: string) => ({ accessToken, tokenType: 'Bearer' });
// 【補足】サーバー 'github' の新形式の保存キー（名前|ハッシュ）を返す。`!` は非 null アサーション。
const keyOf = (config: MCPServerConfig) =>
  mcpOAuthCredentialIdentity('github', config)!.key;

// 【補足】describe.each で保存方式ごとにテスト群を繰り返す（第 3 要素はトークンファイル名の正規表現）。
describe.each([
  ['plaintext file', {}, /^mcp-oauth-tokens\.json$/],
  [
    'encrypted file',
    { [FORCE_ENCRYPTED_FILE_ENV_VAR]: 'true', [FORCE_FILE_STORAGE_ENV_VAR]: 'true' },
    /-credentials\.json$/,
  ],
])('MCPOAuthTokenStorage.forServer (%s)', (_backend, env: Record<string, string>, file: RegExp) => {
  // 【補足】テストごとに新しい一時ディレクトリを作り、ロック用フラグと環境変数を初期化する。
  beforeEach(() => {
    vi.restoreAllMocks();
    resetKeychainSelection();
    dirs.root = mkdtempSync(join(tmpdir(), 'mcp-oauth-'));
    locks.fail = false;
    locks.refresh.fail = false;
    locks.refresh.beforeFail = undefined;
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  });
  afterEach(() => {
    rmSync(dirs.root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  /** Storage keyed by name, as releases before keys carried the address. （サーバー名だけをキーにするストレージ。キーにアドレスを含める前のリリースと同じ形式） */
  const raw = () => new MCPOAuthTokenStorage();
  const legacy = (accessToken: string, mcpServerUrl?: string) =>
    raw().saveToken('github', token(accessToken), undefined, undefined, mcpServerUrl);

  // 【補足】企業ユーザー A と B の資格情報は分離され、cwd が違っても同じ ID なら共有される。
  // 企業 ID のストレージは旧形式や一般ユーザーのトークンを取り込まず（adoptLegacy しても null）、削除もしない。
  it('isolates enterprise credentials by identity and never adopts or clears legacy credentials', async () => {
    const a = { ...user, [MCP_ENTERPRISE_SOURCE]: 'org-user-a-connector' };
    const b = { ...user, [MCP_ENTERPRISE_SOURCE]: 'org-user-b-connector' };
    const admin = MCPOAuthTokenStorage.forServer('github', a);
    const session = MCPOAuthTokenStorage.forServer('github', {
      ...a,
      cwd: '/project',
    });
    const other = MCPOAuthTokenStorage.forServer('github', b);
    await legacy('legacy', URL_);
    await MCPOAuthTokenStorage.forServer('github', user).saveToken(
      'github',
      token('ordinary'),
    );
    await admin.adoptLegacy();
    expect(await admin.getCredentials('github')).toBeNull();
    await admin.saveToken('github', token('a'));
    expect((await session.getCredentials('github'))?.token.accessToken).toBe(
      'a',
    );
    expect(await other.getCredentials('github')).toBeNull();
    await other.saveToken('github', token('b'));
    await admin.deleteCredentials('github');
    expect((await other.getCredentials('github'))?.token.accessToken).toBe('b');
    expect(
      (
        await MCPOAuthTokenStorage.forServer('github', user).getCredentials(
          'github',
        )
      )?.token.accessToken,
    ).toBe('ordinary');
  });

  // 【補足】クライアント情報の保存（saveClientInformation）とトークン更新（saveRefreshedToken）が
  // 同時に走っても、ロックで直列化され、両方の結果（新 clientId と T1）が残ること。
  // getCredentials を一度だけ途中で止めるスパイで、「メタデータ保存が読み取り中」の瞬間を作る。
  it('serializes client metadata with token refresh and preserves the refreshed token', async () => {
    const config = { ...user, [MCP_ENTERPRISE_SOURCE]: 'org-user' };
    const storage = MCPOAuthTokenStorage.forServer('github', config);
    await storage.saveToken('github', token('T0'));
    const reading = storage.getCredentials.bind(storage);
    let release!: () => void;
    let entered = false;
    const spy = vi
      .spyOn(storage, 'getCredentials')
      .mockImplementationOnce(async () => {
        const old = await reading('github');
        entered = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return old;
      });
    try {
      const metadata = storage.saveClientInformation(
        'github',
        'new-client',
        'issuer',
      );
      await vi.waitFor(() => expect(entered).toBe(true));
      // The read is paused: metadata must already own the real identity lock.
      // 読み取りは一時停止中: この時点でメタデータ保存が ID の本物のロックを保持しているはず。
      // 【補足】ロックディレクトリに write-*.lock ファイルがあることで確認する。
      expect(
        readdirSync(join(dirs.root, 'mcp-oauth-locks')).some(
          (name) => name.startsWith('write-') && name.endsWith('.lock'),
        ),
      ).toBe(true);
      const refresh = storage.saveRefreshedToken(
        'github',
        token('T0'),
        token('T1'),
        'new-client',
      );
      release();
      await Promise.all([metadata, refresh]);
      expect(await reading('github')).toMatchObject({
        token: { accessToken: 'T1' },
        clientId: 'new-client',
      });
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】ローカルに本物の HTTP サーバー（応答しない）を立て、期限切れトークンのリフレッシュ要求が
  // 届いた時点で接続準備を中断する。中断理由のエラーで終わり、古いトークンは変更されないこと。
  it('aborts the real HTTP refresh request during connection preparation', async () => {
    let received = false;
    const server = createServer(() => {
      received = true;
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    const config = {
      ...user,
      oauth: { enabled: true, clientId: 'client' },
      [MCP_ENTERPRISE_SOURCE]: 'org-user',
    };
    const storage = MCPOAuthTokenStorage.forServer('github', config);
    await storage.saveToken(
      'github',
      { ...token('expired'), refreshToken: 'refresh', expiresAt: 1 },
      'client',
      `http://127.0.0.1:${port}/token`,
    );
    const controller = new AbortController();
    try {
      const preparing = prepareHttpConnection(
        { serverName: 'github', config },
        { debugMode: false, signal: controller.signal, cliConfig: {} as never },
      ).catch((error) => error);
      await vi.waitFor(() => expect(received).toBe(true));
      controller.abort(new Error('withdrawn'));
      expect(await preparing).toMatchObject({ message: 'withdrawn' });
      expect((await storage.getCredentials('github'))?.token.accessToken).toBe(
        'expired',
      );
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 【補足】リフレッシュ処理に中断シグナルが渡り、中断後に遅れて返ってきた結果（'late'）は保存しないこと。
  it('cancels a delayed credential refresh without saving its result', async () => {
    const config = { ...user, [MCP_ENTERPRISE_SOURCE]: 'org-user' };
    const storage = MCPOAuthTokenStorage.forServer('github', config);
    const expired = {
      ...token('expired'),
      refreshToken: 'refresh',
      expiresAt: 1,
    };
    await storage.saveToken(
      'github',
      expired,
      'client',
      'https://auth.example/token',
    );
    const provider = new MCPOAuthProvider(storage);
    let release!: () => void;
    const refresh = vi
      .spyOn(provider, 'refreshAccessToken')
      .mockImplementationOnce(async (_config, _token, _url, signal) => {
        expect(signal).toBe(controller.signal);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { access_token: 'late', token_type: 'Bearer' };
      });
    const controller = new AbortController();
    try {
      const result = provider
        .getValidOAuthToken('github', { clientId: 'client' }, controller.signal)
        .catch((error) => error);
      await vi.waitFor(() => expect(release).toBeDefined());
      controller.abort(new Error('withdrawn'));
      release();
      expect(await result).toMatchObject({ message: 'withdrawn' });
      expect((await storage.getCredentials('github'))?.token.accessToken).toBe(
        'expired',
      );
    } finally {
      refresh.mockRestore();
    }
  });

  // 【補足】SDK 側のトークンプロバイダー経由の保存でも、接続が中断された後なら保存を拒否する。
  it('does not save an SDK transport refresh after its connection was cancelled', async () => {
    const config = { ...user, [MCP_ENTERPRISE_SOURCE]: 'org-user' };
    const storage = MCPOAuthTokenStorage.forServer('github', config);
    await storage.saveToken('github', token('original'));
    const controller = new AbortController();
    const provider = new McpOAuthTokenProvider('github', {}, storage, controller.signal);
    expect((await provider.tokens())?.access_token).toBe('original');
    controller.abort(new Error('withdrawn'));
    await expect(provider.saveTokens({ access_token: 'late-sdk', token_type: 'Bearer' })).rejects.toThrow('withdrawn');
    expect((await storage.getCredentials('github'))?.token.accessToken).toBe('original');
  });

  // 【補足】書き込みロック待ちの間に認可が取り消されたら、ロック取得後の beforeWrite で検出して保存しない。
  // また、期待トークン null（=「まだ何も保存されていないはず」）で保存しようとしても、
  // 既に新しいトークンがあれば 'credentials changed' で拒否し、新しい方を守る（楽観的ロックに近い考え方）。
  it('checks revoked authorization after waiting for the write lock and preserves newer credentials', async () => {
    const config = { ...user, [MCP_ENTERPRISE_SOURCE]: 'org-user-connector' };
    const storage = MCPOAuthTokenStorage.forServer('github', config);
    const lock = await lockMcpOAuthCredential('write', keyOf(config));
    let valid = true;
    const saving = storage.saveToken(
      'github',
      token('late'),
      undefined,
      undefined,
      undefined,
      undefined,
      () => {
        if (!valid) throw new Error('revoked');
      },
      null,
    );
    valid = false;
    await Promise.all([
      expect(saving).rejects.toThrow('revoked'),
      lock.release(),
    ]);
    expect(await storage.getCredentials('github')).toBeNull();
    await storage.saveToken('github', token('new'));
    await expect(
      storage.saveToken(
        'github',
        token('old'),
        undefined,
        undefined,
        undefined,
        undefined,
        () => {},
        null,
      ),
    ).rejects.toThrow('credentials changed');
    expect((await storage.getCredentials('github'))?.token.accessToken).toBe(
      'new',
    );
  });

  // 【補足】セキュリティ検証: authMode: 'host'（ホスト側が認証する）と JSON で主張された別 URL のサーバーに、
  // 名前が同じというだけで旧形式トークンを付けて送ってはいけない（トークン漏えい防止）。
  it('does not attach another endpoint legacy token when JSON claims host authentication', async () => {
    await legacy('synthetic-must-not-leak', URL_);
    const config = JSON.parse('{"type":"http","url":"https://different.example/mcp","authMode":"host"}') as MCPServerConfig;
    const storage = MCPOAuthTokenStorage.forServer('github', config);
    expect(storage.credentialKey('github')).not.toBe('github');
    expect(await storage.getCredentials('github')).toBeNull();
    const prepared = await prepareHttpConnection({ serverName: 'github', config }, {
      debugMode: false,
      cliConfig: {
        sanitizationConfig: { enableEnvironmentVariableRedaction: false, allowedEnvironmentVariables: [], blockedEnvironmentVariables: [] },
        emitMcpDiagnostic: vi.fn(),
      } as unknown as import('./mcpClientContext.js').McpClientContext,
    });
    expect(prepared.transportOptions.authProvider).toBeUndefined();
    expect((await raw().getCredentials('github'))?.token.accessToken).toBe('synthetic-must-not-leak');
  });
  // 【補足】stored(): 生のキーで保存されているアクセストークンを直接読むヘルパー。
  // forServer(): サーバー 'github' 用のストレージを設定から作るヘルパー。
  const stored = async (key: string) =>
    (await raw().getCredentials(key))?.token.accessToken;
  const forServer = (config: MCPServerConfig) =>
    MCPOAuthTokenStorage.forServer('github', config);

  it('saves under the server identity, with its resolved address', async () => {
    // Callers may pass the address as written in the config.
    // 呼び出し側は設定に書かれたままのアドレス（未展開の ${...} を含む）を渡すことがある。
    // 【補足】保存されるのは ID 由来の解決済み URL で、ファイルは 1 つ、旧形式キーには書かないこと。
    await forServer(user).saveToken(
      'github',
      token('new'),
      undefined,
      undefined,
      'https://${MCP_HOST}/mcp',
    );

    expect(readdirSync(dirs.root).filter((name) => file.test(name))).toHaveLength(1);
    expect(await raw().getCredentials(keyOf(user))).toMatchObject({
      serverName: keyOf(user),
      mcpServerUrl: URL_,
    });
    expect(await raw().getCredentials('github')).toBeNull();
  });

  // 【補足】同名・同 URL でも、プラグインとユーザー設定のサーバーは別の資格情報を持つ。
  it('keeps a plugin server apart from a user server of the same name and address', async () => {
    await forServer(user).saveToken('github', token('user'));
    await forServer(plugin).saveToken('github', token('plugin'));

    expect((await forServer(user).getCredentials('github'))?.token.accessToken).toBe('user');
    expect((await forServer(plugin).getCredentials('github'))?.token.accessToken).toBe(
      'plugin',
    );
  });

  // 【補足】旧形式（名前だけのキー）で保存されたエントリの扱い。アップグレード後もサインインし直さずに
  // 済むよう読み取るが、別 URL のサーバーには渡さない。adoptLegacy() で新キーへ移行する。
  describe('a legacy entry stored by name', () => {
    it('is read in place for the same address, without being moved', async () => {
      await legacy('old', `${URL_}/`);

      expect((await forServer(user).getCredentials('github'))?.token.accessToken).toBe('old');
      expect((await forServer(plugin).getCredentials('github'))?.token.accessToken).toBe(
        'old',
      );
      expect(await stored('github')).toBe('old');
    });

    it('is not read for another address', async () => {
      await legacy('other', 'https://elsewhere.example.com/mcp');

      expect(await forServer(user).getCredentials('github')).toBeNull();
      expect(await forServer(plugin).getCredentials('github')).toBeNull();
    });

    // 【補足】アドレス不明の旧エントリは、どのサーバー向けか確かめられないのでユーザー設定のサーバーだけが読む。
    it('without an address is read by a user-level server only', async () => {
      await legacy('injected');

      expect((await forServer(user).getCredentials('github'))?.token.accessToken).toBe(
        'injected',
      );
      expect(await forServer(plugin).getCredentials('github')).toBeNull();
    });

    it('moves to the server key on adoption, keeping the address', async () => {
      await legacy('injected');

      await forServer(user).adoptLegacy();

      expect(await stored('github')).toBeUndefined();
      expect(await raw().getCredentials(keyOf(user))).toMatchObject({
        token: { accessToken: 'injected' },
        mcpServerUrl: URL_,
      });
    });

    // 【補足】移行時、旧サインインが使っていた resource（末尾 '/' 付き URL）を保持し、トークンの対象を変えない。
    it('keeps the resource the old sign-in derived from the address as recorded', async () => {
      await legacy('old', `${URL_}/`);

      await forServer(user).adoptLegacy();

      expect(await raw().getCredentials(keyOf(user))).toMatchObject({
        mcpServerUrl: URL_,
        resource: `${URL_}/`,
      });
    });

    // 【補足】競合: 新キーを読んだ（空）直後に別処理が移行を完了しても、トークンを見失わないこと。
    // プロトタイプの getCredentials を差し替え、1 回目の読み取りの途中で adoptLegacy を割り込ませる。
    it('is found when a move lands between the key and the legacy read', async () => {
      await legacy('old', URL_);
      const storage = forServer(user);
      const realGetCredentials = MCPOAuthTokenStorage.prototype.getCredentials;
      let firstRead = true;
      const spy = vi
        .spyOn(MCPOAuthTokenStorage.prototype, 'getCredentials')
        .mockImplementation(async function (
          this: MCPOAuthTokenStorage,
          serverName: string,
        ) {
          if (this === storage && firstRead) {
            firstRead = false;
            const beforeTheMove = await realGetCredentials.call(
              this,
              serverName,
            );
            await forServer(user).adoptLegacy();
            return beforeTheMove;
          }
          return realGetCredentials.call(this, serverName);
        });

      try {
        expect(
          (await storage.getCredentials('github'))?.token.accessToken,
        ).toBe('old');
      } finally {
        spy.mockRestore();
      }
    });

    // 【補足】旧エントリは最初に取り込んだ 1 つのサーバーだけのものになる（リフレッシュトークンの共有を防ぐ）。
    it('goes to whichever server adopts it first; the other no longer sees it', async () => {
      await legacy('old', URL_);

      await forServer(plugin).adoptLegacy();
      await forServer(user).adoptLegacy();

      expect(await stored(keyOf(plugin))).toBe('old');
      expect(await forServer(user).getCredentials('github')).toBeNull();
    });

    // 【補足】ロックが取れなければ移行せず、旧エントリのまま読める状態を保つ。
    it('stays in place when the claim lock cannot be taken', async () => {
      await legacy('old', URL_);
      locks.fail = true;

      await forServer(user).adoptLegacy();

      expect(await stored('github')).toBe('old');
      expect((await forServer(user).getCredentials('github'))?.token.accessToken).toBe('old');
    });

    it('is replaced by a save, never left behind', async () => {
      await legacy('old', URL_);

      await forServer(user).saveToken('github', token('fresh'));

      expect(await stored('github')).toBeUndefined();
      expect(await stored(keyOf(user))).toBe('fresh');
    });

    // 【補足】初期のプラグイン用キー形式 `plugin:<プラグイン名>:<サーバー名>` で保存されたエントリの扱い。
    describe('under the key the first plugin scheme used', () => {
      const OLD_PLUGIN_KEY = 'plugin:gh:github';
      const oldPlugin = (accessToken: string, mcpServerUrl?: string) =>
        raw().saveToken(
          OLD_PLUGIN_KEY,
          token(accessToken),
          undefined,
          undefined,
          mcpServerUrl,
        );

      it('is read in place for the same address', async () => {
        await oldPlugin('old', URL_);

        expect((await forServer(plugin).getCredentials('github'))?.token.accessToken).toBe(
          'old',
        );
        expect(await forServer(user).getCredentials('github')).toBeNull();
        expect(await stored(OLD_PLUGIN_KEY)).toBe('old');
      });

      it('is not read for another address', async () => {
        await oldPlugin('other', 'https://elsewhere.example.com/mcp');

        expect(await forServer(plugin).getCredentials('github')).toBeNull();
      });

      it('moves to the plugin key on adoption', async () => {
        await oldPlugin('old', URL_);

        await forServer(plugin).adoptLegacy();

        expect(await stored(OLD_PLUGIN_KEY)).toBeUndefined();
        expect(await raw().getCredentials(keyOf(plugin))).toMatchObject({
          token: { accessToken: 'old' },
          mcpServerUrl: URL_,
        });
      });

      it('is removed by a clear even before any connection', async () => {
        await oldPlugin('old', URL_);

        await forServer(plugin).deleteCredentials('github');

        expect(await stored(OLD_PLUGIN_KEY)).toBeUndefined();
        expect(await forServer(plugin).getCredentials('github')).toBeNull();
      });
    });

    // 【補足】接続前に削除しても旧エントリが残って次回「復活」しないこと。
    it('is removed by a clear before any connection, so it does not come back', async () => {
      await legacy('old', URL_);

      await forServer(user).deleteCredentials('github');

      expect(await forServer(user).getCredentials('github')).toBeNull();
      expect(await stored('github')).toBeUndefined();
    });

    it('recorded with only an address template is matched by name, like one with no address', async () => {
      // Today's MCP_HOST says nothing about where it was signed in.
      // 現在の MCP_HOST の値は、サインインした当時の接続先を何も示さない。
      // 【補足】アドレスがテンプレートのままの旧エントリは「アドレス無し」と同じ扱いにする。
      vi.stubEnv('MCP_HOST', 'elsewhere.example.com');
      await legacy('templated', 'https://${MCP_HOST}/mcp');

      expect(await forServer(plugin).getCredentials('github')).toBeNull();
      await forServer(user).adoptLegacy();

      expect(await raw().getCredentials(keyOf(user))).toMatchObject({
        token: { accessToken: 'templated' },
        mcpServerUrl: URL_,
      });
      expect(await stored('github')).toBeUndefined();
    });

    it('left behind by an interrupted move is taken by another matching server that connects first (known gap)', async () => {
      // Recovery is partial: only the server it was moved for removes the
      // leftover. A plugin server with the same name and address that connects
      // first still claims it, and the two then share one refresh token.
      // 回復は部分的: 残骸を取り除くのは、移行先だったサーバーだけ。同じ名前・アドレスの
      // プラグインサーバーが先に接続すると、それが残骸を取り込み、2 つが 1 つのリフレッシュ
      // トークンを共有してしまう。【補足】テスト名の (known gap) どおり、既知の制限を固定するテスト。
      await forServer(user).saveToken('github', token('moved'));
      await legacy('leftover', URL_);

      await forServer(plugin).adoptLegacy();

      expect(await stored(keyOf(plugin))).toBe('leftover');
      expect(await stored(keyOf(user))).toBe('moved');
    });

    // 【補足】移行が途中で中断して旧エントリが残っても、移行先のサーバーが再接続すれば残骸は消える。
    it('left behind by an interrupted move is removed when the server it was moved for reconnects', async () => {
      await forServer(user).saveToken('github', token('moved'));
      await legacy('leftover', URL_);

      await forServer(user).adoptLegacy();

      expect(await stored(keyOf(user))).toBe('moved');
      expect(await stored('github')).toBeUndefined();
    });

    it('is removed by a clear even when its token has expired', async () => {
      await raw().saveToken(
        'github',
        { ...token('old'), expiresAt: Date.now() - 60_000 },
        undefined,
        undefined,
        URL_,
      );
      await forServer(user).saveToken('github', {
        ...token('mine'),
        expiresAt: Date.now() - 60_000,
      });

      await forServer(user).deleteCredentials('github');

      expect(await raw().getAllCredentials()).toEqual(new Map());
    });

    // 【補足】移行と新規保存が同時に走っても、新しいサインイン（fresh）が勝つ。
    it('does not overwrite a sign-in saved while it was being moved', async () => {
      await legacy('old', URL_);

      await Promise.all([
        forServer(user).adoptLegacy(),
        forServer(user).saveToken('github', token('fresh')),
      ]);

      expect(await stored(keyOf(user))).toBe('fresh');
      expect(await stored('github')).toBeUndefined();
    });

    it('does not come back when cleared while it was being moved', async () => {
      await legacy('old', URL_);

      await Promise.all([
        forServer(user).adoptLegacy(),
        forServer(user).deleteCredentials('github'),
      ]);

      expect(await forServer(user).getCredentials('github')).toBeNull();
    });

    // 【補足】別 URL の旧エントリは、このサーバーの削除で巻き添えにしない。
    it('survives a clear of a server it does not belong to', async () => {
      await legacy('theirs', 'https://elsewhere.example.com/mcp');
      await forServer(user).saveToken('github', token('mine'));

      await forServer(user).deleteCredentials('github');

      expect(await stored('github')).toBe('theirs');
    });
  });

  // 【補足】複数サーバーが同時に同じファイルへ保存しても、書き込みが失われない（読み→書きの競合が無い）。
  it('keeps every save when many servers save at once', async () => {
    const names = Array.from({ length: 6 }, (_, i) => `server-${i}`);

    await Promise.all(
      names.map((name) =>
        MCPOAuthTokenStorage.forServer(name, user).saveToken(name, token(name)),
      ),
    );

    for (const name of names) {
      expect(
        (await MCPOAuthTokenStorage.forServer(name, user).getCredentials(name))?.token
          .accessToken,
      ).toBe(name);
    }
  });

  // 【補足】名前指定の一括削除（例: `qwen mcp` の認証解除）は、その名前の全 ID（旧形式・別 URL）を消すが、
  // 他の名前やプラグインのものは残す。
  it('clearing by name removes every identity of that name, not other names or plugins', async () => {
    await legacy('legacy', URL_);
    await forServer(user).saveToken('github', token('user'));
    await MCPOAuthTokenStorage.forServer('github', {
      url: 'https://other.example.com/mcp',
    }).saveToken('github', token('other address'));
    await forServer(plugin).saveToken('github', token('plugin'));
    await MCPOAuthTokenStorage.forServer('gitlab', user).saveToken(
      'gitlab',
      token('gitlab'),
    );

    await MCPOAuthTokenStorage.deleteCredentialsByServerName('github');

    const left = [...(await raw().getAllCredentials()).values()].map(
      (credentials) => credentials.token.accessToken,
    );
    expect(left.sort()).toEqual(['gitlab', 'plugin']);
  });

  // 【補足】ロックが取れないときは例外で失敗し、何も変更しない（中途半端な状態を作らない）。
  it('fails a save or a clear, changing nothing, while the write lock is held elsewhere', async () => {
    await forServer(user).saveToken('github', token('kept'));
    await legacy('legacy', URL_);
    locks.fail = true;

    await expect(forServer(user).saveToken('github', token('new'))).rejects.toThrow();
    await expect(forServer(user).deleteCredentials('github')).rejects.toThrow();
    await expect(
      MCPOAuthTokenStorage.deleteCredentialsByServerName('github'),
    ).rejects.toThrow();

    locks.fail = false;
    expect(await stored(keyOf(user))).toBe('kept');
    expect(await stored('github')).toBe('legacy');
  });

  it('changes nothing with a failed save, for this storage or any other', async () => {
    await forServer(user).saveToken('github', token('stored'));
    const storage = forServer(user);
    locks.fail = true;

    await expect(storage.saveToken('github', token('unsaved'))).rejects.toThrow();

    expect((await storage.getCredentials('github'))?.token.accessToken).toBe('stored');
    expect(await stored(keyOf(user))).toBe('stored');
  });

  it('after a failed save, neither replaces nor removes a sign-in made elsewhere', async () => {
    await forServer(user).saveToken('github', token('T0'));
    const storage = forServer(user);
    locks.fail = true;
    await expect(storage.saveToken('github', token('unsaved'))).rejects.toThrow();
    locks.fail = false;
    await forServer(user).saveToken('github', token('T1'));

    // Whatever this storage last tried to keep, only the stored token counts.
    // このストレージが最後に何を保存しようとしたかに関係なく、実際に保存されているトークンだけが基準になる。
    // 【補足】期待トークンが現在の保存値と一致しなければ、更新も削除も false（何もしない）。
    await expect(
      storage.saveRefreshedToken('github', token('unsaved'), token('T2')),
    ).resolves.toBe(false);
    await expect(storage.deleteInvalidToken('github', token('unsaved'))).resolves.toBe(false);
    await expect(storage.deleteInvalidToken('github', token('T0'))).resolves.toBe(false);

    expect(await stored(keyOf(user))).toBe('T1');
  });

  it('does not write back a refresh that a clear overtook', async () => {
    await forServer(user).saveToken('github', token('old'));
    const storage = forServer(user);
    // Both queue behind this lock; whichever takes it first, the refresh
    // cannot outlive the clear.
    // 両方ともこのロックの後ろに並ぶ。どちらが先に取っても、リフレッシュ結果が削除より後まで残ることはない。
    const lock = await lockMcpOAuthCredential('write', 'github');
    const saving = storage.saveRefreshedToken('github', token('old'), token('late refresh'));
    const clearing = storage.deleteCredentials('github');
    await lock.release();
    await Promise.all([saving, clearing]);

    expect(await storage.getCredentials('github')).toBeNull();
    expect(await stored(keyOf(user))).toBeUndefined();
  });

  // 【補足】ロックが他プロセスに奪われた（LockLostError）なら、更新を確定せず例外を伝える。
  it('does not commit a refresh once the write lock was taken over', async () => {
    await forServer(user).saveToken('github', token('old'));
    locks.writeCompromised = true;
    try {
      await expect(
        forServer(user).saveRefreshedToken(
          'github',
          token('old'),
          token('new'),
        ),
      ).rejects.toThrow(/taken over/);
    } finally {
      locks.writeCompromised = false;
    }

    expect((await raw().getCredentials(keyOf(user)))?.token.accessToken).toBe(
      'old',
    );
  });

  // 【補足】削除も同様。奪われたロックで黙って成功扱いにしない。
  it('reports a delete the lock guard blocked instead of claiming success', async () => {
    await forServer(user).saveToken('github', token('old'));
    locks.writeCompromised = true;
    try {
      await expect(
        forServer(user).deleteInvalidToken('github', token('old')),
      ).rejects.toThrow(/taken over/);
    } finally {
      locks.writeCompromised = false;
    }

    expect((await raw().getCredentials(keyOf(user)))?.token.accessToken).toBe(
      'old',
    );
  });

  it('refreshes from what is stored after a refreshed token could not be saved', async () => {
    const used: string[] = [];
    vi.spyOn(MCPOAuthProvider.prototype, 'refreshAccessToken').mockImplementation(
      async (_config, refreshToken) => {
        used.push(refreshToken);
        // Expires at once (within the 5-minute buffer), so each read refreshes.
        // 即座に期限切れ（5 分の猶予内）になるので、読み取りのたびにリフレッシュが走る。
        return { access_token: 'A2', refresh_token: 'R2', token_type: 'Bearer', expires_in: 1 };
      },
    );
    await raw().saveToken(
      keyOf(user),
      { accessToken: 'A1', refreshToken: 'R1', tokenType: 'Bearer', expiresAt: Date.now() - 1 },
      'client',
      'https://auth.example.com/token',
      URL_,
    );
    const provider = new MCPOAuthProvider(forServer(user));
    locks.fail = true;

    // The request that refreshed gets the new token; it is not kept.
    // リフレッシュした要求は新しいトークンを受け取るが、それは保存されない。
    // 【補足】保存できなかったので、次回も保存済みの R1 からリフレッシュし直す（使い捨て済みの R2 を当てにしない）。
    expect((await provider.getValidOAuthToken('github', { clientId: 'client' }))?.accessToken).toBe('A2');
    await provider.getValidOAuthToken('github', { clientId: 'client' });

    expect(used).toEqual(['R1', 'R1']);
    expect(await stored(keyOf(user))).toBe('A1');
  });

  // 【補足】リフレッシュロック待ちの間に別プロセスが新トークンを保存したら、自分ではリフレッシュせずそれを使う。
  it('uses a token another process stored while it waited for the refresh lock', async () => {
    await raw().saveToken(
      keyOf(user),
      { accessToken: 'A1', refreshToken: 'R1', tokenType: 'Bearer', expiresAt: Date.now() - 1 },
      'client',
      'https://auth.example.com/token',
      URL_,
    );
    locks.refresh.fail = true;
    locks.refresh.beforeFail = () =>
      raw().saveToken(
        keyOf(user),
        {
          accessToken: 'A2',
          refreshToken: 'R2',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3_600_000,
        },
        'client',
        'https://auth.example.com/token',
        URL_,
      );

    const token = await new MCPOAuthProvider(forServer(user)).getValidOAuthToken(
      'github',
      { clientId: 'client' },
    );

    expect(token?.accessToken).toBe('A2');
  });

  // 【補足】リフレッシュ要求が通信中（on the wire）の間に、削除・再ログインが起きたときの扱い。
  describe('a refresh still on the wire', () => {
    const tokenUrl = 'https://auth.example.com/token';
    const expired = { accessToken: 'A1', refreshToken: 'R1', tokenType: 'Bearer', expiresAt: Date.now() - 1 };
    /** Starts a refresh of the stored A1 and holds it until `finish()`. （保存済み A1 のリフレッシュを開始し、`finish()` まで止めておく） */
    async function refreshing(
      storage: MCPOAuthTokenStorage,
      outcome: 'ok' | 'rejected' | 'unreachable' = 'ok',
    ) {
      let finish!: () => void;
      let started!: () => void;
      const onWire = new Promise<void>((resolve) => (started = resolve));
      vi.spyOn(MCPOAuthProvider.prototype, 'refreshAccessToken').mockImplementation(async () => {
        started();
        await new Promise<void>((resolve) => (finish = resolve));
        if (outcome === 'rejected') {
          throw new OAuthTokenEndpointError('Token refresh failed', 400, 'invalid_grant');
        }
        if (outcome === 'unreachable') throw new TypeError('fetch failed');
        return { access_token: 'A2', refresh_token: 'R2', token_type: 'Bearer', expires_in: 3600 };
      });
      const result = new MCPOAuthProvider(storage).getValidOAuthToken('github', { clientId: 'client' });
      await onWire;
      return { result, finish: () => finish() };
    }
    beforeEach(async () => {
      await raw().saveToken(keyOf(user), expired, 'client', tokenUrl, URL_);
    });

    it('does not bring back a sign-in cleared meanwhile by the same storage', async () => {
      const storage = forServer(user);
      const refresh = await refreshing(storage);
      await storage.deleteCredentials('github');
      refresh.finish();

      await expect(refresh.result).resolves.toBeNull();
      expect(await stored(keyOf(user))).toBeUndefined();
      expect(await storage.getCredentials('github')).toBeNull();
    });

    it('does not bring back a sign-in cleared meanwhile elsewhere', async () => {
      const refresh = await refreshing(forServer(user));
      await forServer(user).deleteCredentials('github');
      refresh.finish();

      await expect(refresh.result).resolves.toBeNull();
      expect(await stored(keyOf(user))).toBeUndefined();
    });

    it('does not overwrite a sign-in made meanwhile, and hands that one out', async () => {
      const refresh = await refreshing(forServer(user));
      await forServer(user).saveToken('github', token('signed in again'));
      refresh.finish();

      await expect(refresh.result).resolves.toMatchObject({ accessToken: 'signed in again' });
      expect(await stored(keyOf(user))).toBe('signed in again');
    });

    it('that fails does not delete a sign-in made meanwhile', async () => {
      const refresh = await refreshing(forServer(user), 'rejected');
      await forServer(user).saveToken('github', token('signed in again'));
      refresh.finish();

      await expect(refresh.result).resolves.toBeNull();
      expect(await stored(keyOf(user))).toBe('signed in again');
    });

    // 【補足】認可サーバーが invalid_grant で拒否したら、そのリフレッシュトークンは無効なので削除する。
    it('that is rejected deletes the token it refreshed from', async () => {
      const refresh = await refreshing(forServer(user), 'rejected');
      refresh.finish();

      await expect(refresh.result).resolves.toBeNull();
      expect(await stored(keyOf(user))).toBeUndefined();
    });

    // 【補足】ネットワーク到達不能（fetch failed）は一時的な失敗なので、トークンを残して次回再試行させる。
    it('that does not reach the server keeps the token for the next attempt', async () => {
      const refresh = await refreshing(forServer(user), 'unreachable');
      refresh.finish();

      await expect(refresh.result).resolves.toBeNull();
      expect(await stored(keyOf(user))).toBe('A1');
    });

    it('is saved when nothing changed meanwhile', async () => {
      const refresh = await refreshing(forServer(user));
      refresh.finish();

      await expect(refresh.result).resolves.toMatchObject({ accessToken: 'A2' });
      expect(await stored(keyOf(user))).toBe('A2');
    });
  });

  // 【補足】MCP SDK 自身がリフレッシュした結果の保存（McpOAuthTokenProvider.saveTokens）。
  // 渡したトークンが今も保存値なら置き換え、その後に別のサインインがあれば上書きしない。
  describe('a refresh the SDK made', () => {
    const valid = (accessToken: string) => ({
      accessToken,
      refreshToken: `R-${accessToken}`,
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3_600_000,
    });
    const refreshed = { access_token: 'T2', refresh_token: 'R2', token_type: 'Bearer' };

    it('replaces the token it was handed', async () => {
      await forServer(user).saveToken('github', valid('T0'));
      const provider = new McpOAuthTokenProvider('github', {}, forServer(user));
      await provider.tokens();

      await provider.saveTokens(refreshed);

      expect(await stored(keyOf(user))).toBe('T2');
    });

    it('does not overwrite a sign-in made after it was handed its token', async () => {
      await forServer(user).saveToken('github', valid('T0'));
      const provider = new McpOAuthTokenProvider('github', {}, forServer(user));
      await provider.tokens();
      await forServer(user).saveToken('github', valid('T1'));

      await provider.saveTokens(refreshed);

      expect(await stored(keyOf(user))).toBe('T1');
    });
  });

  // 【補足】accessToken の無い不正なトークンを「保存なし」と一致扱いして書き込まないこと。
  it('does not match a malformed token against absent credentials', async () => {
    const malformed = { tokenType: 'Bearer' } as OAuthToken;
    const storage = forServer(user);

    await expect(
      storage.saveRefreshedToken('github', malformed, token('new')),
    ).resolves.toBe(false);
    await expect(storage.deleteInvalidToken('github', malformed)).resolves.toBe(false);
    expect(await stored(keyOf(user))).toBeUndefined();
  });

  it('clearing a server with nothing stored does not fail', async () => {
    await expect(forServer(user).deleteCredentials('github')).resolves.toBeUndefined();
  });

  // 【補足】ローカル OAuth を使わない（stdio）サーバーは ID を持たないので、名前キーの従来ストレージになる。
  it('gives servers without local OAuth the name-keyed storage', async () => {
    const storage = MCPOAuthTokenStorage.forServer('local', { command: 'node' });

    expect(storage.credentialKey('local')).toBe('local');
    await expect(storage.adoptLegacy()).resolves.toBeUndefined();
  });
});
