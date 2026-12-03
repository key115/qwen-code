/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { KeychainTokenStorage } from './keychain-token-storage.js';
import type { OAuthCredentials } from './types.js';
import {
  KeychainService,
  resetKeychainSelection,
} from '../../services/keychainService.js';
import { coreEvents } from '../../utils/events.js';
import { KEYCHAIN_TEST_PREFIX } from '../../services/keychainTypes.js';

// 【補足】このファイルの役割: KeychainTokenStorage（keychain-token-storage.ts）のテスト。
// これは MCP サーバーの OAuth トークン（と任意の秘密値）を OS のキーチェーン（macOS Keychain、
// Windows 資格情報マネージャー等）に JSON 文字列として保存するクラス。
// 実キーチェーンにはアクセスせず、KeychainService のメソッドを Map を使った「状態を持つスパイ」に差し替えて、
// 保存→取得の振る舞いそのものを検証する。主な検証観点:
//   - 保存・取得・削除・一覧の基本動作と、壊れたデータへの対処
//   - キーチェーンが使えないときのエラー伝播と、一覧系メソッドの縮退動作（空を返して通知）
//   - 非 ASCII のサーバー名を可逆な鍵で保存すること（旧方式の名前衝突バグへの対策と移行）

describe('KeychainTokenStorage', () => {
  let storage: KeychainTokenStorage;
  const mockServiceName = 'service-name';
  let storageState: Map<string, string>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetKeychainSelection();
    storage = new KeychainTokenStorage(mockServiceName);
    storageState = new Map();

    // Use stateful spies to verify logic behaviorally
    // 状態を持つスパイを使い、ロジックを振る舞いベースで検証する
    // 【補足】vi.spyOn(クラス.prototype, 'メソッド') で全インスタンス共通のメソッドを差し替える。
    // storageState（アカウント名 → 保存文字列）が疑似的なキーチェーンの中身になる。
    // resetKeychainSelection() は、前のテストで決まったキーチェーン実装の選択結果（キャッシュ）を消す。
    vi.spyOn(KeychainService.prototype, 'getPassword').mockImplementation(
      async (account) => storageState.get(account) ?? null,
    );
    vi.spyOn(KeychainService.prototype, 'setPassword').mockImplementation(
      async (account, value) => {
        storageState.set(account, value);
      },
    );
    vi.spyOn(KeychainService.prototype, 'deletePassword').mockImplementation(
      async (account) => storageState.delete(account),
    );
    vi.spyOn(KeychainService.prototype, 'findCredentials').mockImplementation(
      async () =>
        Array.from(storageState.entries()).map(([account, password]) => ({
          account,
          password,
        })),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const validCredentials = {
    serverName: 'test-server',
    token: {
      accessToken: 'access-token',
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3600000,
    },
    updatedAt: Date.now(),
  } as OAuthCredentials;

  // 【補足】キーチェーンが利用可能な通常ケース。
  describe('with keychain available', () => {
    beforeEach(() => {
      vi.spyOn(KeychainService.prototype, 'isAvailable').mockResolvedValue(
        true,
      );
    });

    it('should store and retrieve credentials correctly', async () => {
      await storage.setCredentials(validCredentials);
      const retrieved = await storage.getCredentials('test-server');

      expect(retrieved?.token.accessToken).toBe('access-token');
      expect(retrieved?.serverName).toBe('test-server');
    });

    it('should return null if no credentials are found', async () => {
      expect(await storage.getCredentials('missing')).toBeNull();
    });

    // 【補足】期限切れのトークンも取得できる（捨てない）ことを確認。期限切れでも refresh token で
    // 更新できるため、判断は呼び出し側（OAuth の更新処理）に任せる。平文ファイル保存版と同じ振る舞いに揃えている。
    it('returns expired credentials too, as the plaintext storage does', async () => {
      const expiredCreds = {
        ...validCredentials,
        token: { ...validCredentials.token, expiresAt: Date.now() - 1000 },
      };
      await storage.setCredentials(expiredCreds);

      expect(await storage.getCredentials('test-server')).toMatchObject({
        token: expiredCreds.token,
      });
      expect((await storage.getAllCredentials()).get('test-server')).toMatchObject({
        token: expiredCreds.token,
      });
    });

    it('deleting credentials that are not there is not an error', async () => {
      await expect(storage.deleteCredentials('missing')).resolves.toBeUndefined();
    });

    it('should throw if stored data is corrupted JSON', async () => {
      storageState.set('bad-server', 'not-json');
      await expect(storage.getCredentials('bad-server')).rejects.toThrow(
        /Failed to parse/,
      );
    });

    // 【補足】一覧にはサーバーのトークンだけが出て、キーチェーン動作確認用のテストキー（KEYCHAIN_TEST_PREFIX）や
    // 任意秘密値（'__secret__' 接頭辞）のエントリは除外されることを確認。
    it('should list servers and filter internal keys', async () => {
      await storage.setCredentials(validCredentials);
      await storage.setCredentials({
        ...validCredentials,
        serverName: 'server2',
      });
      storageState.set(`${KEYCHAIN_TEST_PREFIX}internal`, '...');
      storageState.set('__secret__key', '...');

      const servers = await storage.listServers();
      expect(servers).toEqual(['test-server', 'server2']);
    });

    // 【補足】一部のエントリが壊れていても全体を失敗にせず、読めたものだけ返し、問題は emitFeedback でユーザーに通知する。
    it('should handle getAllCredentials with individual parse errors', async () => {
      await storage.setCredentials(validCredentials);
      storageState.set('bad', 'not-json');
      const emitFeedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');

      const result = await storage.getAllCredentials();
      expect(result.size).toBe(1);
      expect(emitFeedbackSpy).toHaveBeenCalled();
    });

    it('should aggregate errors in clearAll', async () => {
      storageState.set('s1', '...');
      storageState.set('s2', '...');

      // Aggregating a system error (rejection)
      // システムエラー（reject）を集約する
      // 【補足】1 件目は成功、2 件目で失敗させる。clearAll は途中で止めずに全件試し、失敗をまとめて報告する。
      vi.spyOn(KeychainService.prototype, 'deletePassword')
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('system fail'));

      await expect(storage.clearAll()).rejects.toThrow(
        /Failed to clear some credentials: system fail/,
      );

      // An entry already gone is not a failure.
      // すでに消えているエントリはエラーではない（deletePassword が false を返すケース）。
      vi.spyOn(KeychainService.prototype, 'deletePassword')
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await expect(storage.clearAll()).resolves.toBeUndefined();
    });

    // 【補足】setSecret()/getSecret() で保存する任意の秘密値は接頭辞付きのキーで管理され、
    // サーバー一覧（listServers）とは混ざらないことを確認。
    it('should manage secrets with prefix independently', async () => {
      await storage.setSecret('key1', 'val1');
      await storage.setCredentials(validCredentials);

      expect(await storage.getSecret('key1')).toBe('val1');
      expect(await storage.listSecrets()).toEqual(['key1']);
      expect(await storage.listServers()).not.toContain('key1');
    });
  });

  // 【補足】キーチェーンが使えない環境（Linux で Secret Service が無い等）を想定し、全メソッドを失敗させる。
  // 単一エントリを扱う操作はエラーを呼び出し側へ伝播し、一覧系の操作はエラー通知を出したうえで
  // 空の結果を返す（UI の一覧表示などが落ちないようにするため）ことを確認する。
  // `storage as unknown as Record<...>` は、メソッド名の文字列で動的に呼び出すための型変換。
  describe('unavailability handling', () => {
    beforeEach(() => {
      vi.spyOn(KeychainService.prototype, 'isAvailable').mockResolvedValue(
        false,
      );
      vi.spyOn(KeychainService.prototype, 'getPassword').mockRejectedValue(
        new Error('Keychain is not available'),
      );
      vi.spyOn(KeychainService.prototype, 'setPassword').mockRejectedValue(
        new Error('Keychain is not available'),
      );
      vi.spyOn(KeychainService.prototype, 'deletePassword').mockRejectedValue(
        new Error('Keychain is not available'),
      );
      vi.spyOn(KeychainService.prototype, 'findCredentials').mockRejectedValue(
        new Error('Keychain is not available'),
      );
    });

    it.each([
      { method: 'getCredentials', args: ['s'] },
      { method: 'setCredentials', args: [validCredentials] },
      { method: 'deleteCredentials', args: ['s'] },
      { method: 'clearAll', args: [] },
    ])(
      '$method should propagate unavailability error',
      async ({ method, args }) => {
        await expect(
          (
            storage as unknown as Record<
              string,
              (...args: unknown[]) => Promise<unknown>
            >
          )[method](...args),
        ).rejects.toThrow('Keychain is not available');
      },
    );

    it.each([
      { method: 'listServers' },
      { method: 'getAllCredentials' },
      { method: 'listSecrets' },
    ])('$method should emit feedback and return empty', async ({ method }) => {
      const emitFeedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');
      expect(
        await (storage as unknown as Record<string, () => Promise<unknown>>)[
          method
        ](),
      ).toEqual(method === 'getAllCredentials' ? new Map() : []);
      expect(emitFeedbackSpy).toHaveBeenCalledWith(
        'error',
        expect.any(String),
        expect.any(Error),
      );
    });
  });

  // 【補足】旧実装では非 ASCII 文字を `_` に置き換えてキーを作っていたため、
  // '语雀个人|…'（個人）と '语雀团队|…'（チーム）が同じキーになり、互いのトークンを上書きしていた。
  // 現行の可逆な鍵（`~` + base64url）で別々に保存されること、旧キーからの移行、
  // そして旧キーに別のサーバーのトークンが入っていた場合に取り違えないことを確認する。
  // legacyAccountOf() は旧方式の変換をテスト内で再現したもの。
  describe('lossless account keys', () => {
    function legacyAccountOf(serverName: string): string {
      return serverName.replace(/[^a-zA-Z0-9-_.]/g, '_');
    }

    const personal = {
      ...validCredentials,
      serverName: '语雀个人|0123456789abcdef',
    };
    const team = {
      ...validCredentials,
      serverName: '语雀团队|0123456789abcdef',
    };

    it('stores two non-ASCII names with the same identity separately', async () => {
      await storage.setCredentials(personal);
      await storage.setCredentials(team);

      expect(storageState.size).toBe(2);
      expect(
        (await storage.getCredentials(personal.serverName))?.serverName,
      ).toBe(personal.serverName);
      expect((await storage.getCredentials(team.serverName))?.serverName).toBe(
        team.serverName,
      );
    });

    it('clearing one does not delete the other', async () => {
      await storage.setCredentials(personal);
      await storage.setCredentials(team);

      await storage.deleteCredentials(personal.serverName);

      expect(await storage.getCredentials(personal.serverName)).toBeNull();
      expect((await storage.getCredentials(team.serverName))?.serverName).toBe(
        team.serverName,
      );
    });

    // 【補足】旧キーに同じサーバー名のデータがあれば、読み取り時に新キーへ移し、旧キーは消す（移行）。
    it('migrates a legacy sanitized account of the same identity', async () => {
      const legacyAccount = legacyAccountOf(personal.serverName);
      storageState.set(legacyAccount, JSON.stringify(personal));

      const migrated = await storage.getCredentials(personal.serverName);

      expect(migrated?.serverName).toBe(personal.serverName);
      expect(storageState.has(legacyAccount)).toBe(false);
      expect(
        storageState.has(
          `~${Buffer.from(personal.serverName, 'utf8').toString('base64url')}`,
        ),
      ).toBe(true);
    });

    // 【補足】旧キーに入っているのが別サーバー（team）のデータなら、personal として返さず null にする。
    // さらに personal を削除しても、他人のデータである旧キーは消さない（巻き添え削除の防止）。
    it('never returns another identity from a collided legacy account', async () => {
      const legacyAccount = legacyAccountOf(personal.serverName);
      expect(legacyAccount).toBe(
        legacyAccountOf(team.serverName),
      );
      storageState.set(legacyAccount, JSON.stringify(team));

      expect(await storage.getCredentials(personal.serverName)).toBeNull();

      await storage.deleteCredentials(personal.serverName);
      expect(storageState.has(legacyAccount)).toBe(true);
    });
  });
});
