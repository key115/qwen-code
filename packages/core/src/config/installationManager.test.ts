/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./installationManager.ts の InstallationManager（インストールごとの一意 ID を
// ~/.qwen/installation_id に保存・再利用するクラス）の単体テスト。この ID はテレメトリ
// （packages/core/src/telemetry/qwen-logger/qwen-logger.ts）や LLM 生成器の初期化
// （packages/core/src/core/llm-content-generator/index.ts）で利用者のインストール識別に使われる。
// os.homedir() を一時ディレクトリに向け、実ファイルの読み書きで「初回作成・既存読み込み・再利用・読み込み失敗時の代替 ID」を確認する。

import type { Mock } from 'vitest';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { InstallationManager } from './installationManager.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// 【補足】fs は本物の処理を残したまま readFileSync / existsSync だけを「本物を呼ぶモック関数」で包む
// （後のテストで 1 回だけ例外を投げさせるため）。homedir と randomUUID は戻り値を制御できるモックにする。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    existsSync: vi.fn(actual.existsSync),
  } as typeof actual;
});

vi.mock('os', async (importOriginal) => {
  const os = await importOriginal<typeof import('os')>();
  return {
    ...os,
    homedir: vi.fn(),
  };
});

vi.mock('crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('crypto')>();
  return {
    ...crypto,
    randomUUID: vi.fn(),
  };
});

describe('InstallationManager', () => {
  let tempHomeDir: string;
  let installationManager: InstallationManager;
  const installationIdFile = () =>
    path.join(tempHomeDir, '.qwen', 'installation_id');

  // 【補足】テストごとに空の一時ホームディレクトリを作り、homedir() がそこを返すようにする（実際の ~/.qwen を汚さない）。
  beforeEach(() => {
    tempHomeDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'gemini-cli-test-home-'),
    );
    (os.homedir as Mock).mockReturnValue(tempHomeDir);
    installationManager = new InstallationManager();
  });

  afterEach(() => {
    fs.rmSync(tempHomeDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  describe('getInstallationId', () => {
    it('should create and write a new installation ID if one does not exist', () => {
      const newId = 'new-uuid-123';
      (randomUUID as Mock).mockReturnValue(newId);

      const installationId = installationManager.getInstallationId();

      expect(installationId).toBe(newId);
      expect(fs.existsSync(installationIdFile())).toBe(true);
      expect(fs.readFileSync(installationIdFile(), 'utf-8')).toBe(newId);
    });

    it('should read an existing installation ID from a file', () => {
      const existingId = 'existing-uuid-123';
      fs.mkdirSync(path.dirname(installationIdFile()), { recursive: true });
      fs.writeFileSync(installationIdFile(), existingId);

      const installationId = installationManager.getInstallationId();

      expect(installationId).toBe(existingId);
    });

    it('should return the same ID on subsequent calls', () => {
      const firstId = installationManager.getInstallationId();
      const secondId = installationManager.getInstallationId();
      expect(secondId).toBe(firstId);
    });

    // 【補足】ファイル読み込みが例外になった場合も例外を外に出さず、固定の代替 ID '123456789' を返すこと
    // （ID が取れないことで CLI の起動やテレメトリ送信を失敗させないため）。
    it('should handle read errors and return a fallback ID', () => {
      vi.mocked(fs.existsSync).mockReturnValueOnce(true);
      const readSpy = vi.mocked(fs.readFileSync);
      readSpy.mockImplementationOnce(() => {
        throw new Error('Read error');
      });

      const id = installationManager.getInstallationId();

      expect(id).toBe('123456789');
    });
  });
});
