/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  getSessionEnvDir,
  getEnvFilePath,
  createEnvFile,
  getSessionEnvScript,
  invalidateSessionEnvCache,
  clearCwdEnvFiles,
  cleanupSessionEnvDir,
  cleanupOldSessionEnvDirs,
  ENV_FILE_EVENTS,
} from './sessionEnvironment.js';
import { HookEventName } from './types.js';

// 【補足】このファイルの役割: hooks/sessionEnvironment.ts（セッション環境スクリプトの管理）を検証する。
// 仕組みのおさらい: Setup / SessionStart / CwdChanged / FileChanged のフックは、渡された env ファイル
// （<設定ホーム>/session-env/<sessionId>/<イベント名>-hook-<番号>.sh）に `export FOO=bar` などを書き込む。
// 以降のシェルツール実行時に utils/shell/bashProvider.ts が getSessionEnvScript() でそれらを連結して
// source するため、venv の有効化などが各コマンドへ引き継がれる。
// ここでは実際の一時ディレクトリを使い、パスの組み立て・ファイル作成と権限・連結順序・
// セッション別キャッシュ・cwd 変更時のクリア・古いディレクトリの掃除を確認する。
//
// 【補足】ログ出力をモックにしてテスト出力を静かにする。
vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// 【補足】設定ホーム（getConfigHomeDir）を各テストの一時ディレクトリへ向けるための変数。
// 下の vi.mock のファクトリはテスト実行時に testDir を参照するので、beforeEach で値を入れ替えれば
// 実際のユーザー設定ディレクトリ（~/.qwen など）を汚さずに済む。
let testDir: string;

vi.mock('../utils/paths.js', () => ({
  getConfigHomeDir: () => testDir,
}));

describe('sessionEnvironment', () => {
  const testSessionId = 'test-session-abc123';

  // 【補足】モジュール内の Map キャッシュはテスト間で共有されるため、毎回全セッション分を無効化してから
  // 新しい一時ディレクトリを作る。
  beforeEach(() => {
    invalidateSessionEnvCache();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-env-test-'));
  });

  // 【補足】一時ディレクトリを削除する。削除失敗（Windows のロック等）はテスト結果に影響させない。
  afterEach(() => {
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // ignore
      // 無視する（削除失敗は致命的ではない）
    }
  });

  // 【補足】env ファイルを用意する対象イベントが 4 種類だけであることを確認する。
  // PreToolUse などの頻繁に発火するイベントは対象外（環境を勝手に変えられないようにするため）。
  describe('ENV_FILE_EVENTS', () => {
    it('includes Setup, SessionStart, CwdChanged, FileChanged', () => {
      expect(ENV_FILE_EVENTS.has(HookEventName.Setup)).toBe(true);
      expect(ENV_FILE_EVENTS.has(HookEventName.SessionStart)).toBe(true);
      expect(ENV_FILE_EVENTS.has(HookEventName.CwdChanged)).toBe(true);
      expect(ENV_FILE_EVENTS.has(HookEventName.FileChanged)).toBe(true);
    });

    it('does not include other events', () => {
      expect(ENV_FILE_EVENTS.has(HookEventName.PreToolUse)).toBe(false);
      expect(ENV_FILE_EVENTS.has(HookEventName.PostToolUse)).toBe(false);
      expect(ENV_FILE_EVENTS.has(HookEventName.Stop)).toBe(false);
    });
  });

  describe('getSessionEnvDir', () => {
    it('returns correct path under config home', () => {
      const dir = getSessionEnvDir(testSessionId);
      expect(dir).toBe(
        path.join(testDir, 'session-env', testSessionId),
      );
    });
  });

  // 【補足】ファイル名は「イベント名の小文字-hook-番号.sh」。この形式は読み込み側の正規表現
  // （HOOK_ENV_REGEX）と一致している必要がある。
  describe('getEnvFilePath', () => {
    it('returns correct filename with event name and index', () => {
      const filePath = getEnvFilePath(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      expect(filePath).toBe(
        path.join(
          testDir,
          'session-env',
          testSessionId,
          'sessionstart-hook-0.sh',
        ),
      );
    });

    it('uses lowercase event name', () => {
      const filePath = getEnvFilePath(
        testSessionId,
        HookEventName.CwdChanged,
        2,
      );
      expect(path.basename(filePath)).toBe('cwdchanged-hook-2.sh');
    });
  });

  // 【補足】フック実行前に空の env ファイルを作る関数。権限 0o600（所有者のみ読み書き）であること、
  // 親ディレクトリを自動作成すること、既存ファイルは空に上書きすること（前回の内容を持ち越さない）を確認する。
  // `stats.mode & 0o777` はファイル種別ビットを除いた権限ビットだけを取り出すビット演算。
  describe('createEnvFile', () => {
    it('creates empty file with correct permissions', () => {
      const filePath = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      expect(fs.existsSync(filePath)).toBe(true);
      expect(fs.readFileSync(filePath, 'utf-8')).toBe('');
      const stats = fs.statSync(filePath);
      expect(stats.mode & 0o777).toBe(0o600);
    });

    it('creates parent directory automatically', () => {
      const dir = getSessionEnvDir(testSessionId);
      expect(fs.existsSync(dir)).toBe(false);

      createEnvFile(testSessionId, HookEventName.Setup, 0);
      expect(fs.existsSync(dir)).toBe(true);
    });

    it('overwrites existing file', () => {
      const filePath = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      fs.writeFileSync(filePath, 'export OLD=value');

      const filePath2 = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      expect(filePath2).toBe(filePath);
      expect(fs.readFileSync(filePath2, 'utf-8')).toBe('');
    });
  });

  // 【補足】env ファイル群を連結して 1 つのスクリプト文字列にする関数の検証。
  //   - ディレクトリ無し／空／全ファイルが空 → null（source するものが無い）
  //   - 連結順序: イベントの優先度（setup → sessionstart → cwdchanged → filechanged）→ 同一イベント内は番号順
  //     （後のものが前の export を上書きできる順序）
  //   - キャッシュ: 一度読んだらディスクを再読込しない（シェルコマンドごとにファイル I/O しないため）。
  //     null（ファイル無し）もキャッシュされ、invalidateSessionEnvCache() で再読込させる
  //   - キャッシュはセッションごとに独立（1 プロセスで複数セッションを扱うデーモン等のため）
  describe('getSessionEnvScript', () => {
    it('returns null when directory does not exist', async () => {
      const result = await getSessionEnvScript(testSessionId);
      expect(result).toBeNull();
    });

    it('returns null when directory is empty', async () => {
      const dir = getSessionEnvDir(testSessionId);
      fs.mkdirSync(dir, { recursive: true });

      const result = await getSessionEnvScript(testSessionId);
      expect(result).toBeNull();
    });

    it('returns null when all files are empty', async () => {
      createEnvFile(testSessionId, HookEventName.SessionStart, 0);
      createEnvFile(testSessionId, HookEventName.CwdChanged, 0);

      const result = await getSessionEnvScript(testSessionId);
      expect(result).toBeNull();
    });

    it('returns concatenated content of non-empty files', async () => {
      const f1 = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      fs.writeFileSync(f1, 'export FOO=bar');

      const f2 = createEnvFile(
        testSessionId,
        HookEventName.CwdChanged,
        0,
      );
      fs.writeFileSync(f2, 'export BAZ=qux');

      const result = await getSessionEnvScript(testSessionId);
      expect(result).toBe('export FOO=bar\nexport BAZ=qux\n');
    });

    it('sorts files by event priority', async () => {
      const f1 = createEnvFile(
        testSessionId,
        HookEventName.FileChanged,
        0,
      );
      fs.writeFileSync(f1, 'export FILE=1');

      const f2 = createEnvFile(
        testSessionId,
        HookEventName.Setup,
        0,
      );
      fs.writeFileSync(f2, 'export SETUP=1');

      const f3 = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      fs.writeFileSync(f3, 'export START=1');

      const result = await getSessionEnvScript(testSessionId);
      expect(result).toBe(
        'export SETUP=1\nexport START=1\nexport FILE=1\n',
      );
    });

    it('sorts files by hook index within same event', async () => {
      const f1 = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        2,
      );
      fs.writeFileSync(f1, 'export B=2');

      const f2 = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      fs.writeFileSync(f2, 'export A=0');

      const result = await getSessionEnvScript(testSessionId);
      expect(result).toBe('export A=0\nexport B=2\n');
    });

    it('caches result after first read', async () => {
      const f1 = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      fs.writeFileSync(f1, 'export CACHED=yes');

      const result1 = await getSessionEnvScript(testSessionId);
      expect(result1).toBe('export CACHED=yes\n');

      // ディスク上のファイルを書き換えても、キャッシュされた値が返るはず
      // Modify file on disk — cached value should be returned
      fs.writeFileSync(f1, 'export CACHED=no');
      const result2 = await getSessionEnvScript(testSessionId);
      expect(result2).toBe('export CACHED=yes\n');
    });

    it('re-reads from disk after cache invalidation', async () => {
      const f1 = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      fs.writeFileSync(f1, 'export V=1');

      await getSessionEnvScript(testSessionId);

      fs.writeFileSync(f1, 'export V=2');
      invalidateSessionEnvCache();

      const result = await getSessionEnvScript(testSessionId);
      expect(result).toBe('export V=2\n');
    });

    it('caches null when no files exist', async () => {
      const dir = getSessionEnvDir(testSessionId);
      fs.mkdirSync(dir, { recursive: true });

      const result1 = await getSessionEnvScript(testSessionId);
      expect(result1).toBeNull();

      // ファイルを作っても、（null がキャッシュされているので）null のままのはず
      // Create a file — should still return null (cached)
      const f1 = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      fs.writeFileSync(f1, 'export NEW=1');
      const result2 = await getSessionEnvScript(testSessionId);
      expect(result2).toBeNull();
    });

    it('keeps each session cache entry independent', async () => {
      const otherSessionId = 'test-session-other';
      const f1 = createEnvFile(testSessionId, HookEventName.SessionStart, 0);
      fs.writeFileSync(f1, 'export FROM=first');
      const f2 = createEnvFile(otherSessionId, HookEventName.SessionStart, 0);
      fs.writeFileSync(f2, 'export FROM=second');

      expect(await getSessionEnvScript(testSessionId)).toBe(
        'export FROM=first\n',
      );
      expect(await getSessionEnvScript(otherSessionId)).toBe(
        'export FROM=second\n',
      );
      // （中国語コメントの訳）交互に呼んでも、それぞれ自分のエントリにヒットし、ディスク読み込みには戻らない
      // 交替调用各自命中自己的条目，不会退回读盘
      expect(await getSessionEnvScript(testSessionId)).toBe(
        'export FROM=first\n',
      );
    });

    it('invalidates only the named session', async () => {
      const otherSessionId = 'test-session-other';
      const f1 = createEnvFile(testSessionId, HookEventName.SessionStart, 0);
      fs.writeFileSync(f1, 'export V=1');
      const f2 = createEnvFile(otherSessionId, HookEventName.SessionStart, 0);
      fs.writeFileSync(f2, 'export V=1');

      await getSessionEnvScript(testSessionId);
      await getSessionEnvScript(otherSessionId);

      fs.writeFileSync(f1, 'export V=2');
      fs.writeFileSync(f2, 'export V=2');
      invalidateSessionEnvCache(testSessionId);

      expect(await getSessionEnvScript(testSessionId)).toBe('export V=2\n');
      // （中国語コメントの訳）もう一方のセッションのフックは実行されていないので、他セッションの無効化に巻き込まれてはいけない
      // 另一个会话的 hook 没有跑，不该被别人的失效波及
      expect(await getSessionEnvScript(otherSessionId)).toBe('export V=1\n');
    });

    // 【補足】命名規則に合わないファイル（random-file.txt）は、たとえ export 文が書かれていても読み込まない。
    // 想定外のファイルが source されるのを防ぐため。
    it('skips non-matching files', async () => {
      const dir = getSessionEnvDir(testSessionId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'random-file.txt'), 'export BAD=1');

      const f1 = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      fs.writeFileSync(f1, 'export GOOD=1');

      const result = await getSessionEnvScript(testSessionId);
      expect(result).toBe('export GOOD=1\n');
    });
  });

  // 【補足】作業ディレクトリ（cwd）が変わったときに呼ばれ、cwd 依存の env ファイル（cwdchanged / filechanged）
  // だけを空にする関数の検証。Setup / SessionStart の内容はセッション全体で有効なので残す。
  // 例: 以前のディレクトリの venv 有効化が、移動先でも残ってしまうのを防ぐ。
  // ファイル削除ではなく中身を空にする（truncate）点と、キャッシュも無効化される点を確認する。
  describe('clearCwdEnvFiles', () => {
    it('truncates cwdchanged and filechanged files', () => {
      const f1 = createEnvFile(
        testSessionId,
        HookEventName.CwdChanged,
        0,
      );
      fs.writeFileSync(f1, 'export CWD=old');

      const f2 = createEnvFile(
        testSessionId,
        HookEventName.FileChanged,
        0,
      );
      fs.writeFileSync(f2, 'export FILE=old');

      clearCwdEnvFiles(testSessionId);

      expect(fs.readFileSync(f1, 'utf-8')).toBe('');
      expect(fs.readFileSync(f2, 'utf-8')).toBe('');
    });

    it('preserves setup and sessionstart files', () => {
      const fSetup = createEnvFile(
        testSessionId,
        HookEventName.Setup,
        0,
      );
      fs.writeFileSync(fSetup, 'export SETUP=keep');

      const fStart = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      fs.writeFileSync(fStart, 'export START=keep');

      const fCwd = createEnvFile(
        testSessionId,
        HookEventName.CwdChanged,
        0,
      );
      fs.writeFileSync(fCwd, 'export CWD=clear');

      clearCwdEnvFiles(testSessionId);

      expect(fs.readFileSync(fSetup, 'utf-8')).toBe('export SETUP=keep');
      expect(fs.readFileSync(fStart, 'utf-8')).toBe('export START=keep');
      expect(fs.readFileSync(fCwd, 'utf-8')).toBe('');
    });

    it('invalidates cache', async () => {
      const f1 = createEnvFile(
        testSessionId,
        HookEventName.SessionStart,
        0,
      );
      fs.writeFileSync(f1, 'export A=1');

      const f2 = createEnvFile(
        testSessionId,
        HookEventName.CwdChanged,
        0,
      );
      fs.writeFileSync(f2, 'export B=2');

      // キャッシュを温めておく（一度読み込ませる）
      // Prime cache
      const result1 = await getSessionEnvScript(testSessionId);
      expect(result1).toBe('export A=1\nexport B=2\n');

      // cwd 依存ファイルをクリアする（キャッシュも無効化される）
      // Clear cwd files (also invalidates cache)
      clearCwdEnvFiles(testSessionId);

      // 再読込すると sessionstart の内容だけになるはず
      // Re-read should show only sessionstart content
      const result2 = await getSessionEnvScript(testSessionId);
      expect(result2).toBe('export A=1\n');
    });

    it('handles missing directory gracefully', () => {
      expect(() => clearCwdEnvFiles('nonexistent-session')).not.toThrow();
    });
  });

  // 【補足】セッション終了時にそのセッションの env ディレクトリを丸ごと削除する。存在しなくても例外にしない。
  describe('cleanupSessionEnvDir', () => {
    it('removes the session env directory', () => {
      createEnvFile(testSessionId, HookEventName.SessionStart, 0);
      const dir = getSessionEnvDir(testSessionId);
      expect(fs.existsSync(dir)).toBe(true);

      cleanupSessionEnvDir(testSessionId);
      expect(fs.existsSync(dir)).toBe(false);
    });

    it('handles non-existent directory gracefully', () => {
      expect(() =>
        cleanupSessionEnvDir('nonexistent-session'),
      ).not.toThrow();
    });
  });

  // 【補足】異常終了などで残った古いセッションディレクトリを、更新時刻（mtime）が指定期間（既定 7 日）より
  // 古いものだけ削除する。fs.utimesSync で mtime を 10 日前に偽装して判定を確認する。
  // 戻り値 true は「掃除処理が正常に完了した」ことを表す（ベースディレクトリが無い場合も true）。
  describe('cleanupOldSessionEnvDirs', () => {
    it('removes directories older than max age', () => {
      const baseDir = path.join(testDir, 'session-env');
      const oldDir = path.join(baseDir, 'old-session');
      const newDir = path.join(baseDir, 'new-session');

      fs.mkdirSync(oldDir, { recursive: true });
      fs.mkdirSync(newDir, { recursive: true });

      // old-session ディレクトリの更新時刻を 10 日前に設定する
      // Set old dir's mtime to 10 days ago
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      fs.utimesSync(oldDir, tenDaysAgo, tenDaysAgo);

      expect(cleanupOldSessionEnvDirs(7 * 24 * 60 * 60 * 1000)).toBe(true);

      expect(fs.existsSync(oldDir)).toBe(false);
      expect(fs.existsSync(newDir)).toBe(true);
    });

    it('handles missing base directory gracefully', () => {
      expect(cleanupOldSessionEnvDirs()).toBe(true);
    });
  });
});
