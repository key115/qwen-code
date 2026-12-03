/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: userStartupWarnings.ts の getUserStartupWarnings() のユニットテスト。
// CLI 起動時に、作業ディレクトリの状況に応じてユーザー向け警告を作る処理を検証する:
//   - ホームディレクトリで起動した（大量のファイルを読みに行く恐れ）→ 低優先度の警告
//   - ルートディレクトリ（/ や C:\）で起動した → 高優先度の警告
//   - ネットワーク上の場所（\\server\share の UNC パス）が作業ディレクトリ → 高優先度の警告
//   - core 側の互換性警告（getCompatibilityWarnings）の取り込み
// ホームディレクトリは os.homedir のモックで一時ディレクトリに差し替え、実ファイルシステムで判定させる。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getUserStartupWarnings } from './userStartupWarnings.js';
import * as os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  isFolderTrustEnabled,
  isWorkspaceTrusted,
} from '../config/trustedFolders.js';
import {
  getCompatibilityWarnings,
  WarningPriority,
} from '@qwen-code/core';

// Mock os.homedir to control the home directory in tests
// テストのホームディレクトリを指定できるよう os.homedir をモックにする。
vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof os>();
  return {
    ...actualOs,
    homedir: vi.fn(),
  };
});

// 【補足】core の homedir() もモック済みの os.homedir() を参照させ、互換性警告は既定で空にする。
// WarningPriority は列挙型の代わりに単純な文字列のオブジェクトで置き換えている。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    homedir: () => os.homedir(),
    getCompatibilityWarnings: vi.fn().mockReturnValue([]),
    WarningPriority: {
      Low: 'low',
      High: 'high',
    },
  };
});

// 【補足】フォルダー信頼（trusted folders: ユーザーが信頼済みとしたディレクトリ）の判定をモック化し、
// 各テストで「信頼機能が有効か」「このワークスペースが信頼済みか」を自由に設定できるようにする。
vi.mock('../config/trustedFolders.js', () => ({
  isFolderTrustEnabled: vi.fn(),
  isWorkspaceTrusted: vi.fn(),
}));

describe('getUserStartupWarnings', () => {
  let testRootDir: string;
  let homeDir: string;

  // 【補足】毎回新しい一時ディレクトリを作り、その下の home を「ホームディレクトリ」に見せかける。
  // 既定は信頼機能オフ・未信頼・互換性警告なし。
  beforeEach(async () => {
    testRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'warnings-test-'));
    homeDir = path.join(testRootDir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    vi.mocked(os.homedir).mockReturnValue(homeDir);
    vi.mocked(isFolderTrustEnabled).mockReturnValue(false);
    vi.mocked(isWorkspaceTrusted).mockReturnValue({
      isTrusted: false,
      source: undefined,
    });
    vi.mocked(getCompatibilityWarnings).mockReturnValue([]);
  });

  afterEach(async () => {
    await fs.rm(testRootDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 【補足】ホームディレクトリ判定: ホームで起動したときだけ警告し、設定でオフにしたり、
  // そのフォルダーを明示的に信頼済みにしたりした場合は警告しない。
  describe('home directory check', () => {
    it('should return a warning when running in home directory', async () => {
      const warnings = await getUserStartupWarnings({}, homeDir);
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'home-directory',
          message: expect.stringContaining(
            'Warning you are running Qwen Code in your home directory',
          ),
          priority: WarningPriority.Low,
        }),
      );
    });

    it('should not return a warning when running in a project directory', async () => {
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);
      const warnings = await getUserStartupWarnings({}, projectDir);
      expect(warnings.find((w) => w.id === 'home-directory')).toBeUndefined();
    });

    it('should not return a warning when showHomeDirectoryWarning is false', async () => {
      const warnings = await getUserStartupWarnings(
        { ui: { showHomeDirectoryWarning: false } },
        homeDir,
      );
      expect(warnings.find((w) => w.id === 'home-directory')).toBeUndefined();
    });

    it('should not return a warning when folder trust is enabled and workspace is trusted', async () => {
      vi.mocked(isFolderTrustEnabled).mockReturnValue(true);
      vi.mocked(isWorkspaceTrusted).mockReturnValue({
        isTrusted: true,
        source: 'file',
      });

      const warnings = await getUserStartupWarnings({}, homeDir);
      expect(warnings.find((w) => w.id === 'home-directory')).toBeUndefined();
    });
  });

  // 【補足】ルートディレクトリ判定。path.parse().root で OS に応じたルート（/ や C:\）を得ている。
  describe('root directory check', () => {
    it('should return a warning when running in a root directory', async () => {
      const rootDir = path.parse(testRootDir).root;
      const warnings = await getUserStartupWarnings({}, rootDir);
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'root-directory',
          message: expect.stringContaining('root directory'),
          priority: WarningPriority.High,
        }),
      );
    });

    it('should not return a warning when running in a non-root directory', async () => {
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);
      const warnings = await getUserStartupWarnings({}, projectDir);
      expect(warnings.find((w) => w.id === 'root-directory')).toBeUndefined();
    });
  });

  // 【補足】ネットワーク上の作業ディレクトリ判定。ファイルアクセスが遅く不安定になりやすいため警告する。
  // メッセージには該当するパス（追加の workingDirectories 由来でも）を含め、ローカルのパスは含めないこと、
  // また UNC パスに対して実パス解決（realpath）由来の誤った「検証できない」警告を出さないことを確認する。
  describe('network working directory check', () => {
    it('should warn and name the workspace root when it is a network location', async () => {
      const warnings = await getUserStartupWarnings(
        {},
        '\\\\fileserver\\share\\project',
      );

      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'network-working-directory',
          message: expect.stringContaining('\\\\fileserver\\share\\project'),
          priority: WarningPriority.High,
        }),
      );
    });

    it('should name a network directory added via workingDirectories', async () => {
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);

      const warnings = await getUserStartupWarnings({}, projectDir, {
        workingDirectories: ['\\\\fileserver\\share\\other'],
      });

      const notice = warnings.find(
        (w) => w.id === 'network-working-directory',
      );
      expect(notice?.message).toContain('\\\\fileserver\\share\\other');
      expect(notice?.message).not.toContain(projectDir);
    });

    it('should not warn when every working directory is local', async () => {
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);

      const warnings = await getUserStartupWarnings({}, projectDir, {
        workingDirectories: [path.join(testRootDir, 'other')],
      });

      expect(
        warnings.find((w) => w.id === 'network-working-directory'),
      ).toBeUndefined();
    });

    it('should not report a filesystem error for a network workspace root', async () => {
      // The home and root checks realpath the workspace. On a network location
      // that either repeats a handshake the launch already performed or throws,
      // which used to surface as a spurious "could not verify" warning.
      // ホームとルートの検査では、ワークスペースの実パスを取得する。
      // ネットワーク上の場所では起動時のハンドシェイクを繰り返すか例外が発生し、以前は誤って「検証できない」と警告していた。
      const warnings = await getUserStartupWarnings(
        {},
        '\\\\fileserver\\share\\project',
      );

      expect(
        warnings.some((w) => w.message.includes('Could not verify')),
      ).toBe(false);
    });
  });

  // 【補足】存在しないディレクトリでは realpath が失敗する。例外で起動を止めず、ホーム判定とルート判定の
  // 2 つの検査それぞれが「検証できなかった」警告を 1 件ずつ（計 2 件）返すこと。
  describe('error handling', () => {
    it('should handle errors when checking directory', async () => {
      const nonExistentPath = path.join(testRootDir, 'non-existent');
      const warnings = await getUserStartupWarnings({}, nonExistentPath);
      const expectedMessage =
        'Could not verify the current directory due to a file system error.';
      expect(warnings).toEqual([
        expect.objectContaining({ message: expectedMessage }),
        expect.objectContaining({ message: expectedMessage }),
      ]);
    });
  });

  // 【補足】core が返す互換性警告（実行環境の非互換など）を既定では含め、
  // ui.showCompatibilityWarnings: false の設定時は除外すること。
  describe('compatibility warnings', () => {
    it('should include compatibility warnings by default', async () => {
      const compWarning = {
        id: 'comp-1',
        message: 'Comp warning 1',
        priority: WarningPriority.High,
      };
      vi.mocked(getCompatibilityWarnings).mockReturnValue([compWarning]);
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);

      const warnings = await getUserStartupWarnings({}, projectDir);
      expect(warnings).toContainEqual(compWarning);
    });

    it('should not include compatibility warnings when showCompatibilityWarnings is false', async () => {
      const compWarning = {
        id: 'comp-1',
        message: 'Comp warning 1',
        priority: WarningPriority.High,
      };
      vi.mocked(getCompatibilityWarnings).mockReturnValue([compWarning]);
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);

      const warnings = await getUserStartupWarnings(
        { ui: { showCompatibilityWarnings: false } },
        projectDir,
      );
      expect(warnings).not.toContainEqual(compWarning);
    });
  });
});
