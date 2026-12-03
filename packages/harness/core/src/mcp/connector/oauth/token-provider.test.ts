/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: token-provider.ts の McpOAuthTokenProvider のテスト。
// McpOAuthTokenProvider は MCP SDK の OAuthClientProvider として、保存済み OAuth トークンを
// SDK に手渡し（tokens()）、SDK が更新したトークンを保存（saveTokens()）、サーバーに拒否された
// トークンを削除（invalidateCredentials()）する。
// 主な検証観点:
//   - 先回りの更新（MCPOAuthProvider.getValidOAuthToken）結果を、ストレージより優先して使うこと
//   - 同時呼び出しを 1 回の取得にまとめること（シングルフライト）
//   - 取得中に「クリア」が割り込んだ場合（競合状態）に古いトークンを渡さない・キャッシュしないこと
//     （内部では世代番号 generation を進めて、進行中の取得結果を無効にしている）
//   - ログにトークン本体を出さないこと
// ストレージ（MCPOAuthTokenStorage）は必要なメソッドだけを持つ偽オブジェクトで代用している。
import { describe, expect, it, vi } from 'vitest';
import type { MCPOAuthTokenStorage } from '../../oauth-token-storage.js';
import type { OAuthToken } from '../../token-storage/types.js';
import { MCPOAuthProvider } from './provider.js';
import { McpOAuthTokenProvider } from './token-provider.js';
import { runLogger } from '../../../utils/runLogger.js';

// 【補足】期限切れ（1 分前に失効）だがリフレッシュトークンを持つトークン。多くのテストの初期状態。
const stale: OAuthToken = {
  accessToken: 'A1',
  refreshToken: 'R1',
  tokenType: 'Bearer',
  expiresAt: Date.now() - 60_000,
};

// 【補足】指定したトークンを保存しているだけの偽ストレージを作る。undefined なら「保存なし」。
// `as unknown as MCPOAuthTokenStorage` は、一部のメソッドしか無いオブジェクトを本物の型として
// 扱うための二段キャスト（Java のような直接キャストは TypeScript では型が離れすぎると拒否される）。
function storageHolding(token: OAuthToken | undefined) {
  return {
    getCredentials: vi.fn(async () =>
      token ? { serverName: 'github', token, updatedAt: 0 } : null,
    ),
    isTokenExpired: (t: OAuthToken) => (t.expiresAt ?? Infinity) < Date.now(),
  } as unknown as MCPOAuthTokenStorage;
}

describe('McpOAuthTokenProvider.tokens', () => {
  // 【補足】先回りの更新が新しいトークン（A2）を返した場合、ストレージ側がまだ古い A1 でも
  // A2 を SDK に渡すことを確認する。更新結果の保存が遅れても、古いトークンで失敗しないため。
  // SDK 形式（snake_case の access_token など）に変換されていることも toMatchObject で見ている。
  it('uses the token a refresh just returned, even when storage still has the old one', async () => {
    const refreshed: OAuthToken = {
      accessToken: 'A2',
      refreshToken: 'R2',
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3_600_000,
    };
    vi.spyOn(MCPOAuthProvider.prototype, 'getValidOAuthToken').mockResolvedValue(
      refreshed,
    );

    const tokens = await new McpOAuthTokenProvider(
      'github',
      {},
      storageHolding(stale),
    ).tokens();

    expect(tokens).toMatchObject({ access_token: 'A2', refresh_token: 'R2' });
  });

  // 【補足】有効なトークンが得られない（更新が null）場合でも、期限切れの保存済みトークンを渡す。
  // リフレッシュトークンが含まれていれば、SDK 自身が 401 を受けて更新できるため。
  it('hands over the stored token when there is no valid one, so the SDK can refresh it', async () => {
    vi.spyOn(MCPOAuthProvider.prototype, 'getValidOAuthToken').mockResolvedValue(null);

    const tokens = await new McpOAuthTokenProvider(
      'github',
      {},
      storageHolding(stale),
    ).tokens();

    expect(tokens).toMatchObject({ access_token: 'A1', refresh_token: 'R1' });
  });

  // 【補足】tokens() を 2 回同時に呼んでも、ストレージ読み込みは 1 回で、同じ結果オブジェクトが
  // 返ることを確認する（OS キーチェーン読み込みは高コストなため）。
  // gate は手動で解決する Promise で、release() を呼ぶまで getCredentials を待たせ、
  // 「1 回目の取得が完了する前に 2 回目が来た」状況を確実に作っている。
  it('serves concurrent requests from one fetch', async () => {
    const stored: OAuthToken = {
      accessToken: 'A1',
      refreshToken: 'R1',
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3_600_000,
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const getCredentials = vi.fn(async () => {
      await gate;
      return { serverName: 'github', token: stored, updatedAt: 0 };
    });
    const storage = {
      getCredentials,
      isTokenExpired: () => false,
    } as unknown as MCPOAuthTokenStorage;
    vi.spyOn(MCPOAuthProvider.prototype, 'getValidOAuthToken').mockResolvedValue(null);

    const provider = new McpOAuthTokenProvider('github', {}, storage);
    const first = provider.tokens();
    const second = provider.tokens();
    release();

    const [a, b] = await Promise.all([first, second]);
    expect(a).toMatchObject({ access_token: 'A1' });
    expect(b).toBe(a);
    expect(getCredentials).toHaveBeenCalledTimes(1);
  });

  /**
   * A provider that has handed `stale` to the SDK, over a storage the SDK's
   * rejection of that token clears.
   *
   * 日本語
   * `stale` を SDK に手渡し済みのプロバイダーを作る。ストレージは、SDK がそのトークンを
   * 拒否（invalidateCredentials('tokens')）したときに消えるよう作られている。
   * 【補足】以降の競合テストの共通準備。戻り値:
   *   - provider / storage: テスト対象と偽ストレージ
   *   - signIn(token): 別経路で新たにサインインした状況を再現する（保存内容を差し替え）
   *   - clearElsewhere(): セッション制御など別の場所でのクリアを再現する
   * onRead は getCredentials がスナップショットを取った直後に呼ばれるフックで、
   * 「読み込みの最中に何かが割り込む」タイミングを作るために使う。
   * deleteInvalidToken は、渡されたトークンが今保存されているものと同一のときだけ消す
   * （本物のストレージと同じく、後からのサインインを誤って消さない）。
   */
  async function handedStale(onRead: () => Promise<void> = async () => {}) {
    let stored: OAuthToken | undefined = stale;
    const storage = {
      getCredentials: vi.fn(async () => {
        const snapshot = stored;
        await onRead();
        return snapshot ? { serverName: 'github', token: snapshot, updatedAt: 0 } : null;
      }),
      deleteInvalidToken: vi.fn(async (_name: string, token: OAuthToken) => {
        if (token !== stored) return false;
        stored = undefined;
        return true;
      }),
      isTokenExpired: (t: OAuthToken) => (t.expiresAt ?? Infinity) < Date.now(),
    } as unknown as MCPOAuthTokenStorage;
    const provider = new McpOAuthTokenProvider('github', {}, storage);
    vi.spyOn(MCPOAuthProvider.prototype, 'getValidOAuthToken').mockResolvedValueOnce(null);
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: 'A1' });
    await provider.invalidateCredentials('client'); // drops only the cache （キャッシュだけを捨てる）
    return {
      provider,
      storage,
      signIn: (token: OAuthToken) => (stored = token),
      /** A clear made elsewhere, as session control does. （セッション制御が行うような、別の場所からのクリア） */
      clearElsewhere: async () => {
        stored = undefined;
        await provider.invalidateCredentials('client');
      },
    };
  }

  // 【補足】更新（refresh）がまだ終わっていない間にトークンのクリアが起きた場合、その後に届いた
  // 更新結果（A2）を SDK に渡さず、キャッシュもしないことを確認する。
  // 手順: 1. tokens() 開始（更新は保留中） 2. invalidateCredentials('tokens') でクリア
  //       3. 更新を A2 で完了させる → 結果は undefined、その後の tokens() も undefined
  // ユーザーがサインアウトした直後に古い更新結果で復活してしまうのを防ぐための検証。
  it('does not hand out or cache a refresh that a clear overtook', async () => {
    const { provider } = await handedStale();
    let finishRefresh!: (token: OAuthToken) => void;
    vi.spyOn(MCPOAuthProvider.prototype, 'getValidOAuthToken').mockReturnValue(
      new Promise((resolve) => (finishRefresh = resolve)),
    );

    const pending = provider.tokens();
    await provider.invalidateCredentials('tokens');
    finishRefresh({
      accessToken: 'A2',
      refreshToken: 'R2',
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3_600_000,
    });

    await expect(pending).resolves.toBeUndefined();
    vi.spyOn(MCPOAuthProvider.prototype, 'getValidOAuthToken').mockResolvedValue(null);
    await expect(provider.tokens()).resolves.toBeUndefined();
  });

  // 【補足】SDK に渡したトークン（stale）が拒否されたとき、削除対象はその stale であり、
  // その後に行われた新しいサインイン（A9）は残ることを確認する。
  it('on rejection clears the token it handed out, not a sign-in made since', async () => {
    const { provider, storage, signIn } = await handedStale();
    const since: OAuthToken = { accessToken: 'A9', tokenType: 'Bearer' };
    signIn(since);

    await provider.invalidateCredentials('tokens');

    expect(storage.deleteInvalidToken).toHaveBeenCalledWith('github', stale);
    expect((await storage.getCredentials('github'))?.token).toBe(since);
  });

  it('hands out nothing when a second clear lands while it reads again', async () => {
    let reads = 0;
    let armed = false;
    // The re-read after the first clear is overtaken by a second clear once
    // it already holds its snapshot.
    // 日本語: 1 回目のクリア後の読み直しが、スナップショットを取った後で 2 回目のクリアに追い越される。
    // 【補足】流れ: tokens() 開始 → 1 回目のクリア → 再サインイン（A3）→ armed=true にしてから
    // 更新完了（A2）。世代が変わったので読み直しに入り、その読み込み中に onRead から
    // clearElsewhere() が走る。結果は undefined で、読み直しは 2 回（reads=2）であることを確認する。
    const handed = await handedStale(async () => {
      if (armed && ++reads === 1) await handed.clearElsewhere();
    });
    const { provider, signIn } = handed;
    let finishRefresh!: (token: OAuthToken) => void;
    vi.spyOn(MCPOAuthProvider.prototype, 'getValidOAuthToken').mockReturnValue(
      new Promise((resolve) => (finishRefresh = resolve)),
    );
    const later = (accessToken: string): OAuthToken => ({
      accessToken,
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3_600_000,
    });

    const pending = provider.tokens();
    await provider.invalidateCredentials('tokens');
    signIn(later('A3')); // signed in again meanwhile, then cleared again （その間に再サインインし、その後また消される）
    armed = true;
    finishRefresh(later('A2'));

    await expect(pending).resolves.toBeUndefined();
    expect(reads).toBe(2);
  });

  // 【補足】読み込みのたびに認証情報が変わる（世代が進む）と、fetchTokens() は最大 3 回で諦める。
  // その際に警告ログがちょうど 1 回出ること、ログにアクセストークン/リフレッシュトークンの
  // 値が含まれないこと（機密情報の漏えい防止）を確認する。
  it('warns once when repeated credential changes exhaust token lookup', async () => {
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    const token: OAuthToken = {
      accessToken: 'sensitive-access-token',
      refreshToken: 'sensitive-refresh-token',
      tokenType: 'Bearer',
    };
    const storage = storageHolding(token);
    const provider = new McpOAuthTokenProvider('github', {}, storage);
    vi.spyOn(MCPOAuthProvider.prototype, 'getValidOAuthToken').mockResolvedValue(null);
    vi.mocked(storage.getCredentials).mockImplementation(async () => {
      await provider.invalidateCredentials('client');
      return { serverName: 'github', token, updatedAt: 0 };
    });

    await expect(provider.tokens()).resolves.toBeUndefined();

    expect(storage.getCredentials).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "McpOAuthTokenProvider: token lookup for 'github' abandoned after 3 concurrent credential changes",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token.accessToken);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token.refreshToken);
  });

  // 【補足】まだ一度もトークンを手渡していない状態で SDK から saveTokens() が来ても、保存しないことを確認する。
  // どのトークンを更新した結果なのか分からないものを保存すると、別のサインインを上書きしかねないため。
  // デバッグログで理由が記録され、ストレージ読み込みも行わないことも検証する。
  it('saves nothing for the SDK before it was handed a token', async () => {
    const debug = vi.spyOn(runLogger, 'debug').mockImplementation(() => {});
    const storage = {
      getCredentials: vi.fn(async () => null),
      saveRefreshedToken: vi.fn(),
    } as unknown as MCPOAuthTokenStorage;

    await new McpOAuthTokenProvider('github', {}, storage).saveTokens({
      access_token: 'A2',
      token_type: 'Bearer',
    });

    expect(storage.saveRefreshedToken).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledExactlyOnceWith(
      "McpOAuthTokenProvider: SDK token save for 'github' skipped because no token was handed out",
    );
    expect(storage.getCredentials).not.toHaveBeenCalled();
  });

  // 【補足】何も保存されていなければ undefined を返し、警告も出さない（未サインインは異常ではない）。
  it('has no tokens when nothing is stored', async () => {
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    vi.spyOn(MCPOAuthProvider.prototype, 'getValidOAuthToken').mockResolvedValue(null);

    await expect(
      new McpOAuthTokenProvider('github', {}, storageHolding(undefined)).tokens(),
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });
});
