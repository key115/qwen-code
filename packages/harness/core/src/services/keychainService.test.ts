/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { KeychainService, resetKeychainSelection } from './keychainService.js';
import { runLogger } from '../utils/runLogger.js';
import { FileKeychain } from './fileKeychain.js';
import { ENV_FORCE_FILE_STORAGE } from '../config/brand.js';

// 【補足】このファイルの役割: keychainService.ts の KeychainService の単体テスト。
// KeychainService は MCP サーバーの OAuth トークン等の秘密情報を保存する窓口で、
// packages/harness/core/src/mcp/token-storage/keychain-token-storage.ts などから使われる。
// 保存先の選び方は次のとおり:
//   1. OS のキーチェーン（keytar ネイティブモジュール）を動的 import し、形を検証する
//   2. macOS では `security default-keychain` で既定キーチェーンの存在を先に確認する
//      （無い状態で keytar を呼ぶと OS のポップアップで処理が止まるため）
//   3. set → get → delete の実動作テストに通ればネイティブを採用
//   4. どこかで失敗、または強制ファイル保存の環境変数が 'true' なら、暗号化ファイル（FileKeychain）にフォールバック
// テストでは keytar / FileKeychain / os.platform / spawnSync / fs.existsSync をすべてモックし、
// 各分岐を OS に依存せず再現する。

// 【補足】モックの型。各メソッドを undefined にもできるようにしているのは、
// 「keytar モジュールの形が壊れている」ケース（構造検証の失敗）を再現するため。
type MockKeychain = {
  getPassword: Mock | undefined;
  setPassword: Mock | undefined;
  deletePassword: Mock | undefined;
  findCredentials: Mock | undefined;
};

const mockKeytar: MockKeychain = {
  getPassword: vi.fn(),
  setPassword: vi.fn(),
  deletePassword: vi.fn(),
  findCredentials: vi.fn(),
};

const mockFileKeychain: MockKeychain = {
  getPassword: vi.fn(),
  setPassword: vi.fn(),
  deletePassword: vi.fn(),
  findCredentials: vi.fn(),
};

// 【補足】vi.mock はファイル先頭へ巻き上げ（hoist）られるが、ファクトリ関数は import 時に遅延実行されるため
// 上で宣言した mockKeytar / mockFileKeychain を参照できる。
// keytar は ESM の default エクスポートとして差し替える。
vi.mock('keytar', () => ({ default: mockKeytar }));

vi.mock('./fileKeychain.js', () => ({
  FileKeychain: vi.fn(() => mockFileKeychain),
}));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: { log: vi.fn() },
}));

// 【補足】node:os / node:child_process / node:fs は本物を残しつつ、
// platform（OS 判定）・spawnSync（security コマンド実行）・existsSync（キーチェーンファイルの存在確認）だけ差し替える。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, platform: vi.fn() };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn() };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: vi.fn(), promises: { ...actual.promises } };
});

describe('KeychainService', () => {
  let service: KeychainService;
  const SERVICE_NAME = 'test-service';
  let passwords: Record<string, string> = {};
  const originalEnv = process.env;

  // 【補足】KeychainService はプロセス内でサービス名ごとに選択結果をキャッシュするので、
  // resetKeychainSelection() で毎回クリアする。process.env もコピーで差し替えて、テスト後に元へ戻す。
  // passwords は keytar / FileKeychain 共通の「メモリ上の保存領域」で、モックを状態付きにするために使う。
  beforeEach(() => {
    vi.clearAllMocks();
    resetKeychainSelection();
    process.env = { ...originalEnv };
    service = new KeychainService(SERVICE_NAME);
    passwords = {};

    vi.mocked(os.platform).mockReturnValue('linux');
    vi.mocked(fs.existsSync).mockReturnValue(true);

    // Stateful mock implementation for native keychain
    // （訳）ネイティブキーチェーン用の、状態を持つモック実装。
    mockKeytar.setPassword?.mockImplementation((_svc, acc, val) => {
      passwords[acc] = val;
      return Promise.resolve();
    });
    mockKeytar.getPassword?.mockImplementation((_svc, acc) =>
      Promise.resolve(passwords[acc] ?? null),
    );
    mockKeytar.deletePassword?.mockImplementation((_svc, acc) => {
      const exists = !!passwords[acc];
      delete passwords[acc];
      return Promise.resolve(exists);
    });
    mockKeytar.findCredentials?.mockImplementation(() =>
      Promise.resolve(
        Object.entries(passwords).map(([account, password]) => ({
          account,
          password,
        })),
      ),
    );

    // Stateful mock implementation for fallback file keychain
    // （訳）フォールバック先のファイルキーチェーン用の、状態を持つモック実装。
    mockFileKeychain.setPassword?.mockImplementation((_svc, acc, val) => {
      passwords[acc] = val;
      return Promise.resolve();
    });
    mockFileKeychain.getPassword?.mockImplementation((_svc, acc) =>
      Promise.resolve(passwords[acc] ?? null),
    );
    mockFileKeychain.deletePassword?.mockImplementation((_svc, acc) => {
      const exists = !!passwords[acc];
      delete passwords[acc];
      return Promise.resolve(exists);
    });
    mockFileKeychain.findCredentials?.mockImplementation(() =>
      Promise.resolve(
        Object.entries(passwords).map(([account, password]) => ({
          account,
          password,
        })),
      ),
    );
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  // 【補足】isAvailable(): どのバックエンドを選ぶか（ネイティブかファイルか）の判定ロジックを検証する。
  // ファイルへのフォールバックがあるため、戻り値は常に true。どちらが選ばれたかは
  // FileKeychain コンストラクタが呼ばれたか・ログ出力で判断している。
  describe('isAvailable', () => {
    it('should return true on successful functional test with native keychain', async () => {
      const available = await service.isAvailable();

      expect(available).toBe(true);
      expect(mockKeytar.setPassword).toHaveBeenCalled();
    });

    // 【補足】キーチェーンがロックされている等で setPassword が例外 → エラーログを出してファイルへ。
    it('should return true (via fallback), log error, and fall back when native keychain fails', async () => {
      mockKeytar.setPassword?.mockRejectedValue(new Error('locked'));

      const available = await service.isAvailable();

      // Because it falls back to FileKeychain, it is always available.
      // （訳）FileKeychain にフォールバックするので、常に利用可能（true）になる。
      expect(available).toBe(true);
      expect(runLogger.log).toHaveBeenCalledWith(
        expect.stringContaining('encountered an error'),
        'locked',
      );
      expect(runLogger.log).toHaveBeenCalledWith(
        expect.stringContaining('Using FileKeychain fallback'),
      );
      expect(FileKeychain).toHaveBeenCalled();
    });

    // 【補足】keytar の getPassword を消して、zod スキーマによる構造検証（structural validation）を失敗させる。
    // ネイティブモジュールのビルド不整合などで関数が欠けているケースの再現。
    it('should return true (via fallback), log validation error on module load failure', async () => {
      const originalMock = mockKeytar.getPassword;
      mockKeytar.getPassword = undefined; // Break schema （スキーマを壊す）

      const available = await service.isAvailable();

      expect(available).toBe(true);
      expect(runLogger.log).toHaveBeenCalledWith(
        expect.stringContaining('failed structural validation'),
        expect.objectContaining({ getPassword: expect.any(Array) }),
      );
      expect(FileKeychain).toHaveBeenCalled();

      mockKeytar.getPassword = originalMock;
    });

    // 【補足】get が書いた値と違う値を返す → 実動作テスト失敗としてファイルへ。
    it('should log failure if functional test cycle returns false, then fallback', async () => {
      mockKeytar.getPassword?.mockResolvedValue('wrong-password');

      const available = await service.isAvailable();

      expect(available).toBe(true);
      expect(runLogger.log).toHaveBeenCalledWith(
        expect.stringContaining('functional verification failed'),
      );
      expect(FileKeychain).toHaveBeenCalled();
    });

    it('should fallback to FileKeychain when the force-file-storage env var is true', async () => {
      process.env[ENV_FORCE_FILE_STORAGE] = 'true';
      const available = await service.isAvailable();
      expect(available).toBe(true);
      expect(FileKeychain).toHaveBeenCalled();
    });

    // 【補足】3 つ同時に呼んでも初期化（実動作テスト）は 1 回だけ。
    // 同じ Promise をキャッシュして共有しているため（実キーチェーンに何度もテスト値を書かないための設計）。
    it('should cache the result and handle concurrent initialization attempts once', async () => {
      await Promise.all([
        service.isAvailable(),
        service.isAvailable(),
        service.isAvailable(),
      ]);

      expect(mockKeytar.setPassword).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】macOS 固有の事前確認。spawnSync('security', ['default-keychain']) の結果で、
  // keytar の実動作テストに進むか、スキップしてファイルへフォールバックするかが決まる。
  describe('macOS Keychain Probing', () => {
    beforeEach(() => {
      vi.mocked(os.platform).mockReturnValue('darwin');
    });

    it('should skip functional test and fallback if security default-keychain fails', async () => {
      vi.mocked(spawnSync).mockReturnValue({
        status: 1,
        stderr: 'not found',
        stdout: '',
        output: [],
        pid: 123,
        signal: null,
      });

      const available = await service.isAvailable();

      expect(available).toBe(true);
      expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(
        'security',
        ['default-keychain'],
        expect.any(Object),
      );
      expect(mockKeytar.setPassword).not.toHaveBeenCalled();
      expect(FileKeychain).toHaveBeenCalled();
      expect(runLogger.log).toHaveBeenCalledWith(
        expect.stringContaining('MacOS default keychain not found'),
      );
    });

    it('should skip functional test and fallback if security default-keychain returns non-existent path', async () => {
      vi.mocked(spawnSync).mockReturnValue({
        status: 0,
        stdout: '  "/non/existent/path"  \n',
        stderr: '',
        output: [],
        pid: 123,
        signal: null,
      });
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const available = await service.isAvailable();

      expect(available).toBe(true);
      expect(fs.existsSync).toHaveBeenCalledWith('/non/existent/path');
      expect(mockKeytar.setPassword).not.toHaveBeenCalled();
      expect(FileKeychain).toHaveBeenCalled();
    });

    it('should proceed with functional test if valid default keychain is found', async () => {
      vi.mocked(spawnSync).mockReturnValue({
        status: 0,
        stdout: '"/path/to/valid.keychain"',
        stderr: '',
        output: [],
        pid: 123,
        signal: null,
      });
      vi.mocked(fs.existsSync).mockReturnValue(true);

      const available = await service.isAvailable();

      expect(available).toBe(true);
      expect(mockKeytar.setPassword).toHaveBeenCalled();
      expect(FileKeychain).not.toHaveBeenCalled();
    });

    // 【補足】security コマンドの出力は通常ダブルクォート付きだが、無い場合も前後空白を除いてパスとして扱う。
    it('should handle unquoted paths from security output', async () => {
      vi.mocked(spawnSync).mockReturnValue({
        status: 0,
        stdout: '  /path/to/valid.keychain  \n',
        stderr: '',
        output: [],
        pid: 123,
        signal: null,
      });
      vi.mocked(fs.existsSync).mockReturnValue(true);

      await service.isAvailable();

      expect(fs.existsSync).toHaveBeenCalledWith('/path/to/valid.keychain');
    });
  });

  // 【補足】選択済みバックエンド経由のパスワード操作（保存・取得・列挙・削除）が正しく委譲されることの確認。
  // beforeEach で一度 isAvailable() を呼んで選択を確定させ、その呼び出し履歴はクリアしておく。
  describe('Password Operations', () => {
    beforeEach(async () => {
      await service.isAvailable();
      vi.clearAllMocks();
    });

    it('should store, retrieve, and delete passwords correctly', async () => {
      await service.setPassword('acc1', 'secret1');
      await service.setPassword('acc2', 'secret2');

      expect(await service.getPassword('acc1')).toBe('secret1');
      expect(await service.getPassword('acc2')).toBe('secret2');

      const creds = await service.findCredentials();
      expect(creds).toHaveLength(2);
      expect(creds).toContainEqual({ account: 'acc1', password: 'secret1' });

      expect(await service.deletePassword('acc1')).toBe(true);
      expect(await service.getPassword('acc1')).toBeNull();
      expect(await service.findCredentials()).toHaveLength(1);
    });

    it('getPassword should return null if key is missing', async () => {
      expect(await service.getPassword('missing')).toBeNull();
    });
  });
});
