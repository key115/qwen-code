/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: filesystem.ts（ファイル読み書きの権限判定ロジック）の単体テスト。
// - 危険ファイル/ディレクトリ定数（.bashrc, .git, .qwen など）と、その判定関数
// - パス正規化・作業ディレクトリ内判定・パターン（`Read(/secret/**)` 等）のルート解決
// - checkReadPermissionForPath / checkWritePermissionForPath が allow / ask / deny の
//   どれを返すか（ルールの優先順位、内部パス=auto-memory/plan ファイルの特例、シンボリックリンク脱出）
// 本番では tool-checkers/file-check-flow.ts や search-permissions.ts、
// shell-permissions/shellPathConstraints.ts から呼ばれ、ツール実行前に「確認ダイアログを出すか」を決める。
// ここが壊れると、AI エージェントがユーザーに無断で危険なファイルを書き換えたり、
// 逆に安全な操作のたびに確認を求めたりする。

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  normalizeCaseForComparison,
  toPosixPath,
  relativePath,
  isDangerousFileName,
  isDangerousDirectorySegment,
  isDangerousFilePathToAutoEdit,
  hasSuspiciousWindowsPathPattern,
  checkPathSafetyForAutoEdit,
  allWorkingDirectories,
  pathInWorkingPath,
  pathInAllowedWorkingPath,
  patternWithRoot,
  rootPathForSource,
  matchingRuleForInput,
  checkReadPermissionForPath,
  checkWritePermissionForPath,
  getFileReadIgnorePatterns,
  DANGEROUS_FILES,
  DANGEROUS_DIRECTORIES,
  PROJECT_CONFIG_DIR_NAME,
  SAFE_CONFIG_SUBDIRS,
  isInternalPath,
} from './filesystem.js';
import type { PathPermissionContext } from '../tool-checkers/checker-reasons.js';
import {
  getConfigHomeDirOverride,
  sanitizePath,
  setConfigHomeDirOverride,
} from '../../utils/paths.js';

// Mock homedir for consistent test results
// テスト結果を環境に依存させないため homedir をモックする
// 【補足】vi.mock は vitest がファイル先頭へ巻き上げ（hoist）て実行するため、filesystem.ts が
// import 時に取得する homedir() も '/home/testuser' になる。importOriginal で本物の os を取り込み、
// homedir だけ差し替えている（tmpdir などは本物のまま使える）。
// `~` 展開や userSettings のルート（rootPathForSource）の期待値がこの値に依存する。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => '/home/testuser',
  };
});

/**
 * A minimal path-permission context. Callers pass rule buckets by behaviour and
 * trusted directories as paths.
 *
 * 日本語
 * 最小限のパス権限コンテキスト（PathPermissionContext）を作るヘルパー。
 * 呼び出し側はルールを振る舞い（allow / deny / ask）ごとのバケットで渡し、
 * 信頼済みの追加ディレクトリはパスの配列で渡す。
 * 【補足】各バケットは「ルールの出所（source）→ ルール文字列の配列」の Record。
 * 例: `deny: { projectSettings: ['Read(/secret/**)'] }` は「プロジェクト設定由来で
 * /secret 以下の Read を拒否」を意味する。出所によってパターンのルート（cwd か homedir か）が変わる。
 */
function makeContext(
  overrides: {
    allow?: Record<string, string[]>;
    deny?: Record<string, string[]>;
    ask?: Record<string, string[]>;
    additionalDirectories?: string[];
  } = {},
): PathPermissionContext {
  const { allow = {}, deny = {}, ask = {}, additionalDirectories = [] } =
    overrides;
  return {
    rules: { allow, deny, ask },
    additionalDirectories,
  };
}

describe('filesystem', () => {
  // ========================================================================
  // Constants
  // 定数
  // ========================================================================
  // 【補足】DANGEROUS_FILES / DANGEROUS_DIRECTORIES は「自動編集（auto-edit）でも必ず確認を挟む」
  // 対象の一覧。シェル設定や git 設定を書き換えられると、次回のシェル起動・git 操作時に任意コマンドが
  // 実行され得るため、一覧から消えていないことを固定（pin）している。

  describe('constants', () => {
    it('DANGEROUS_FILES should include shell configs', () => {
      expect(DANGEROUS_FILES).toContain('.bashrc');
      expect(DANGEROUS_FILES).toContain('.zshrc');
      expect(DANGEROUS_FILES).toContain('.profile');
    });

    it('DANGEROUS_FILES should include git configs', () => {
      expect(DANGEROUS_FILES).toContain('.gitconfig');
      expect(DANGEROUS_FILES).toContain('.gitmodules');
    });

    it('DANGEROUS_FILES should include tool configs', () => {
      expect(DANGEROUS_FILES).toContain('.mcp.json');
    });

    it('DANGEROUS_DIRECTORIES should include VCS and IDE dirs', () => {
      expect(DANGEROUS_DIRECTORIES).toContain('.git');
      expect(DANGEROUS_DIRECTORIES).toContain('.vscode');
      expect(DANGEROUS_DIRECTORIES).toContain('.idea');
      expect(DANGEROUS_DIRECTORIES).toContain('.husky');
    });

    it('DANGEROUS_DIRECTORIES should include project config dir', () => {
      expect(DANGEROUS_DIRECTORIES).toContain('.qwen');
    });
  });

  // ========================================================================
  // Path Normalization
  // パスの正規化
  // ========================================================================

  describe('normalizeCaseForComparison', () => {
    it('should lowercase paths', () => {
      expect(normalizeCaseForComparison('/Path/To/FILE')).toBe('/path/to/file');
    });
  });

  describe('toPosixPath', () => {
    it.skipIf(process.platform === 'win32')(
      'should return path as-is on non-Windows platforms',
      () => {
        // On non-Windows, toPosixPath is a no-op since backslashes
        // are not path separators on POSIX systems
        // Windows 以外では toPosixPath は何もしない。POSIX ではバックスラッシュは
        // パス区切りではない（ファイル名の一部として有効な文字）ため。
        expect(toPosixPath('C:\\Users\\test\\file.txt')).toBe(
          'C:\\Users\\test\\file.txt',
        );
      },
    );

    it('should not modify forward-slash paths', () => {
      expect(toPosixPath('/home/user/file.txt')).toBe('/home/user/file.txt');
    });
  });

  describe('relativePath', () => {
    it('should compute relative path', () => {
      expect(relativePath('/home/user', '/home/user/docs/file.txt')).toBe(
        'docs/file.txt',
      );
    });

    it('should handle same path', () => {
      expect(relativePath('/home/user', '/home/user')).toBe('');
    });

    it('should handle parent traversal', () => {
      expect(relativePath('/home/user/docs', '/home/user/other')).toBe(
        '../other',
      );
    });
  });

  // ========================================================================
  // Dangerous File/Directory Detection
  // 危険なファイル/ディレクトリの検出
  // ========================================================================
  // 【補足】大文字小文字を区別しないのは、macOS/Windows の既定ファイルシステムでは
  // `.BASHRC` と `.bashrc` が同じファイルを指すため。区別すると大文字表記で検査をすり抜けられる。

  describe('isDangerousFileName', () => {
    it('should detect dangerous filenames', () => {
      expect(isDangerousFileName('.bashrc')).toBe(true);
      expect(isDangerousFileName('.gitconfig')).toBe(true);
    });

    it('should be case-insensitive', () => {
      expect(isDangerousFileName('.BASHRC')).toBe(true);
      expect(isDangerousFileName('.BaShRc')).toBe(true);
    });

    it('should not flag safe filenames', () => {
      expect(isDangerousFileName('README.md')).toBe(false);
      expect(isDangerousFileName('package.json')).toBe(false);
    });
  });

  describe('isDangerousDirectorySegment', () => {
    it('should detect dangerous directories', () => {
      expect(isDangerousDirectorySegment('.git')).toBe(true);
      expect(isDangerousDirectorySegment('.vscode')).toBe(true);
    });

    it('should be case-insensitive', () => {
      expect(isDangerousDirectorySegment('.GIT')).toBe(true);
      expect(isDangerousDirectorySegment('.Git')).toBe(true);
    });

    it('should not flag safe directories', () => {
      expect(isDangerousDirectorySegment('src')).toBe(false);
      expect(isDangerousDirectorySegment('node_modules')).toBe(false);
    });
  });

  // 【補足】isDangerousFilePathToAutoEdit はフルパスを受け取り、危険ディレクトリ配下か
  // 危険ファイル名なら true。ただし .qwen 配下でも SAFE_CONFIG_SUBDIRS（skills/agents 等）と
  // auto-memory 用の memory/ サブツリーは例外として false（自動編集可）になることを検証する。
  describe('isDangerousFilePathToAutoEdit', () => {
    it('should detect files within dangerous directories', () => {
      expect(isDangerousFilePathToAutoEdit('/project/.git/config')).toBe(true);
      expect(
        isDangerousFilePathToAutoEdit('/project/.vscode/settings.json'),
      ).toBe(true);
    });

    it('should detect dangerous filenames', () => {
      expect(isDangerousFilePathToAutoEdit('/home/user/.bashrc')).toBe(true);
      expect(isDangerousFilePathToAutoEdit('/home/user/.gitconfig')).toBe(true);
    });

    it(`should allow extensible ${PROJECT_CONFIG_DIR_NAME} subdirectories`, () => {
      for (const subdir of SAFE_CONFIG_SUBDIRS) {
        expect(
          isDangerousFilePathToAutoEdit(
            `/project/${PROJECT_CONFIG_DIR_NAME}/${subdir}/abc/file.txt`,
          ),
        ).toBe(false);
      }
    });

    it(`should allow ${PROJECT_CONFIG_DIR_NAME}/projects/<id>/memory subtree (auto-memory write area)`, () => {
      expect(
        isDangerousFilePathToAutoEdit(
          `/Users/u/${PROJECT_CONFIG_DIR_NAME}/projects/-Users-u-cli-app/memory/MEMORY.md`,
        ),
      ).toBe(false);
      expect(
        isDangerousFilePathToAutoEdit(
          `/Users/u/${PROJECT_CONFIG_DIR_NAME}/projects/-Users-u-cli-app/memory/feedback_x.md`,
        ),
      ).toBe(false);
    });

    it(`should allow user-scope ${PROJECT_CONFIG_DIR_NAME}/memory subtree (auto-memory write area)`, () => {
      expect(
        isDangerousFilePathToAutoEdit(
          path.join(getConfigHomeDir(), 'memory', 'MEMORY.md'),
        ),
      ).toBe(false);
      expect(
        isDangerousFilePathToAutoEdit(
          path.join(getConfigHomeDir(), 'memory', 'user-employee-id.md'),
        ),
      ).toBe(false);
    });

    it(`should still block ${PROJECT_CONFIG_DIR_NAME}/projects/<id>/non-memory siblings`, () => {
      expect(
        isDangerousFilePathToAutoEdit(
          `/Users/u/${PROJECT_CONFIG_DIR_NAME}/projects/-Users-u-cli-app/cache/foo.json`,
        ),
      ).toBe(true);
    });

    it(`should block ${PROJECT_CONFIG_DIR_NAME} non-worktree files`, () => {
      expect(
        isDangerousFilePathToAutoEdit(
          `/project/${PROJECT_CONFIG_DIR_NAME}/settings.json`,
        ),
      ).toBe(true);
    });

    it('should not flag safe paths', () => {
      expect(isDangerousFilePathToAutoEdit('/project/src/main.ts')).toBe(false);
      expect(isDangerousFilePathToAutoEdit('/project/README.md')).toBe(false);
    });
  });

  // 【補足】isInternalPath は「Qwen Code 自身が管理する .qwen 内のファイル」（todo.md, memory/,
  // settings.json 等）かを判定する。内部パスは権限確認なしで扱われるため、許可リスト外（hooks.json）や
  // `settings.json/malicious.sh` のような名前を悪用したディレクトリ偽装を弾けることが重要。
  describe('isInternalPath', () => {
    const cwd = '/project';

    it('should allow todo.md', () => {
      expect(isInternalPath(`/project/${PROJECT_CONFIG_DIR_NAME}/todo.md`, cwd)).toBe(true);
    });

    it('should allow memory/ subtree', () => {
      expect(isInternalPath(`/project/${PROJECT_CONFIG_DIR_NAME}/memory/auto/MEMORY.md`, cwd)).toBe(true);
    });

    it('should allow settings.json', () => {
      expect(isInternalPath(`/project/${PROJECT_CONFIG_DIR_NAME}/settings.json`, cwd)).toBe(true);
    });

    it('should allow settings.local.json', () => {
      expect(isInternalPath(`/project/${PROJECT_CONFIG_DIR_NAME}/settings.local.json`, cwd)).toBe(true);
    });

    it('should block hooks.json (not in allowed patterns)', () => {
      expect(isInternalPath(`/project/${PROJECT_CONFIG_DIR_NAME}/hooks.json`, cwd)).toBe(false);
    });

    it('should block directory traversal using settings.json as directory name', () => {
      expect(isInternalPath(`/project/${PROJECT_CONFIG_DIR_NAME}/settings.json/malicious.sh`, cwd)).toBe(false);
    });

    it('should not match paths outside the project config dir', () => {
      expect(isInternalPath('/other/project/.qwen/settings.json', cwd)).toBe(false);
    });

    it('should be case-insensitive', () => {
      expect(isInternalPath(`/project/${PROJECT_CONFIG_DIR_NAME}/Settings.JSON`, cwd)).toBe(true);
      expect(isInternalPath(`/project/${PROJECT_CONFIG_DIR_NAME}/SETTINGS.LOCAL.JSON`, cwd)).toBe(true);
    });
  });

  // ========================================================================
  // Windows Path Safety
  // Windows パスの安全性
  // ========================================================================
  // 【補足】Windows 特有の「別名でファイルに到達できる」パス形式を検出する。
  // - ADS（代替データストリーム）: `file.txt:stream` で同じファイルの別ストリームに書ける
  // - デバイスパス: `\\?\C:\...` や `\\.\COM1`（正規化を迂回する）
  // - 8.3 短縮名: `PROGRA~1` は `Program Files` の別名
  // いずれもパターンによるルール照合をすり抜ける手段になり得る。

  describe('hasSuspiciousWindowsPathPattern', () => {
    it('should detect ADS (Alternate Data Streams)', () => {
      expect(hasSuspiciousWindowsPathPattern('file.txt:Zone.Identifier')).toBe(
        true,
      );
    });

    it('should not flag drive letter colon', () => {
      expect(hasSuspiciousWindowsPathPattern('C:\\file.txt')).toBe(false);
    });

    // skip: 现存失败
    // スキップ: 現在失敗している既知のテスト（元コメントは中国語「现存失败」）
    it.skip('should detect device paths', () => {
      expect(hasSuspiciousWindowsPathPattern('\\\\?\\C:\\file')).toBe(true);
      expect(hasSuspiciousWindowsPathPattern('\\\\.\\COM1')).toBe(true);
      expect(hasSuspiciousWindowsPathPattern('//?/C:/file')).toBe(true);
    });

    it('should detect short name aliases', () => {
      expect(hasSuspiciousWindowsPathPattern('C:\\PROGRA~1\\app')).toBe(true);
    });

    it('should not flag normal paths', () => {
      expect(hasSuspiciousWindowsPathPattern('/home/user/file.txt')).toBe(
        false,
      );
    });
  });

  // ========================================================================
  // Path Safety for Auto-Edit
  // 自動編集（auto-edit）時のパス安全性
  // ========================================================================
  // 【補足】checkPathSafetyForAutoEdit の戻り値は判別共用体（discriminated union）。
  // `safe: false` のときだけ classifierApprovable が存在するので、テストでは `if (!result.safe)` で
  // 型を絞り込んで（narrowing）から参照している（Java の instanceof 後のキャストに近い）。
  // classifierApprovable=true は「auto モードの分類器（classifier）が承認できる」、
  // false は「必ず人間の確認が必要」を意味する。

  describe('checkPathSafetyForAutoEdit', () => {
    it('should return safe for normal paths', () => {
      const result = checkPathSafetyForAutoEdit('/project/src/main.ts');
      expect(result.safe).toBe(true);
    });

    it('should block suspicious Windows patterns', () => {
      const result = checkPathSafetyForAutoEdit('file.txt:Zone.Identifier');
      expect(result.safe).toBe(false);
      if (!result.safe) {
        expect(result.classifierApprovable).toBe(false);
      }
    });

    it('should flag dangerous file paths as classifier-approvable', () => {
      const result = checkPathSafetyForAutoEdit('/home/user/.bashrc');
      expect(result.safe).toBe(false);
      if (!result.safe) {
        expect(result.classifierApprovable).toBe(true);
      }
    });

    it('should check all provided paths', () => {
      // First path is safe, second is dangerous
      // 1 つ目は安全、2 つ目は危険。どれか 1 つでも危険なら全体として unsafe になることを確認する。
      // 【補足】第 2 引数は symlink 解決後のパスなど「実際に触る可能性のある全パス」を想定している。
      const result = checkPathSafetyForAutoEdit('/project/src/main.ts', [
        '/project/src/main.ts',
        '/home/user/.bashrc',
      ]);
      expect(result.safe).toBe(false);
    });
  });

  // ========================================================================
  // Working Directory Checks
  // 作業ディレクトリの判定
  // ========================================================================
  // 【補足】作業ディレクトリ = cwd ＋ additionalDirectories（ユーザーが追加で信頼したディレクトリ）。
  // この範囲内の読み取りは確認なしで許可され、範囲外は ask（確認）になる。
  // `..` による親ディレクトリ脱出や macOS の /var → /private/var シンボリックリンクを正しく扱えないと、
  // 範囲外を範囲内と誤判定する（またはその逆）ため、境界ケースを多めに検証している。

  describe('allWorkingDirectories', () => {
    it('should include CWD', () => {
      const ctx = makeContext();
      const dirs = allWorkingDirectories(ctx, '/project');
      expect(dirs.has('/project')).toBe(true);
      expect(dirs.size).toBe(1);
    });

    it('should include additional directories', () => {
      const ctx = makeContext({
        additionalDirectories: ['/extra'],
      });
      const dirs = allWorkingDirectories(ctx, '/project');
      expect(dirs.size).toBe(2);
      expect(dirs.has('/extra')).toBe(true);
    });
  });

  describe('pathInWorkingPath', () => {
    it('should return true for paths within working directory', () => {
      expect(pathInWorkingPath('/project/src/main.ts', '/project')).toBe(true);
    });

    it('should return true for same path', () => {
      expect(pathInWorkingPath('/project', '/project')).toBe(true);
    });

    it('should return false for paths outside working directory', () => {
      expect(pathInWorkingPath('/other/file.txt', '/project')).toBe(false);
    });

    it('should return false for parent traversal', () => {
      expect(pathInWorkingPath('/project/../etc/passwd', '/project')).toBe(
        false,
      );
    });

    it('should handle macOS /private/var normalization', () => {
      expect(pathInWorkingPath('/private/var/folders/x', '/var/folders')).toBe(
        true,
      );
    });

    it('should handle macOS /private/tmp normalization', () => {
      expect(pathInWorkingPath('/private/tmp/file', '/tmp')).toBe(true);
    });

    it('should expand tilde', () => {
      expect(pathInWorkingPath('~/docs/file.txt', '/home/testuser')).toBe(true);
    });

    it('should allow directories starting with ".." that are not traversals', () => {
      // '..cache' is a legitimate directory name, not a parent traversal
      // '..cache' は正当なディレクトリ名であり、親ディレクトリへの遡り（traversal）ではない。
      // 【補足】単純に「相対パスが '..' で始まるか」で判定すると誤って範囲外扱いになるケース。
      expect(pathInWorkingPath('/workspace/..cache/a.md', '/workspace')).toBe(
        true,
      );
      expect(pathInWorkingPath('/workspace/..foo/bar', '/workspace')).toBe(
        true,
      );
    });

    it('should still reject actual parent traversal via ".."', () => {
      expect(pathInWorkingPath('/workspace/../etc/passwd', '/workspace')).toBe(
        false,
      );
      // bare '..' resolves to parent
      // 単独の '..' は親ディレクトリに解決される
      expect(pathInWorkingPath('/workspace/..', '/workspace')).toBe(false);
    });
  });

  describe('pathInAllowedWorkingPath', () => {
    it('should check against all working directories', () => {
      const ctx = makeContext({
        additionalDirectories: ['/extra'],
      });
      expect(pathInAllowedWorkingPath('/extra/file.txt', ctx, '/project')).toBe(
        true,
      );
      expect(
        pathInAllowedWorkingPath('/project/src/main.ts', ctx, '/project'),
      ).toBe(true);
    });

    it('should return false for paths outside all directories', () => {
      const ctx = makeContext();
      expect(pathInAllowedWorkingPath('/other/file.txt', ctx, '/project')).toBe(
        false,
      );
    });
  });

  // ========================================================================
  // Pattern Resolution
  // パターンの解決
  // ========================================================================
  // 【補足】ルール文字列 `Read(<pattern>)` の <pattern> がどこを起点とするかの決まり:
  //   1. `//etc/passwd` … 先頭 `//` は絶対パス（ルートは `/`）
  //   2. `~/docs/**`    … ホームディレクトリ起点
  //   3. `/src/**`      … 設定の出所に応じたルート（userSettings なら homedir、
  //                       projectSettings/localSettings/その他なら cwd）起点
  //   4. `*.test.ts`    … ルートなし（root=null）。どの場所のファイルにもマッチする

  describe('rootPathForSource', () => {
    it('should return homedir for userSettings', () => {
      expect(rootPathForSource('userSettings', '/project')).toBe(
        '/home/testuser',
      );
    });

    it('should return cwd for projectSettings', () => {
      expect(rootPathForSource('projectSettings', '/project')).toBe('/project');
    });

    it('should return cwd for localSettings', () => {
      expect(rootPathForSource('localSettings', '/project')).toBe('/project');
    });

    it('should return cwd as fallback', () => {
      expect(rootPathForSource('session', '/project')).toBe('/project');
    });
  });

  describe('patternWithRoot', () => {
    it('should handle absolute path pattern (//)', () => {
      const result = patternWithRoot('//etc/passwd', 'session', '/project');
      expect(result.root).toBe('/');
      expect(result.relativePattern).toBe('/etc/passwd');
    });

    it('should handle home directory pattern (~)', () => {
      const result = patternWithRoot('~/docs/**', 'session', '/project');
      expect(result.root).toBe('/home/testuser');
      expect(result.relativePattern).toBe('/docs/**');
    });

    it('should handle rooted pattern (/)', () => {
      const result = patternWithRoot('/src/**', 'projectSettings', '/project');
      expect(result.root).toBe('/project');
      expect(result.relativePattern).toBe('/src/**');
    });

    it('should handle rootless pattern', () => {
      const result = patternWithRoot('*.test.ts', 'session', '/project');
      expect(result.root).toBeNull();
      expect(result.relativePattern).toBe('/*.test.ts');
    });
  });

  // ========================================================================
  // Rule Matching
  // ルールの照合
  // ========================================================================
  // 【補足】matchingRuleForInput(パス, コンテキスト, 'read'|'edit', 振る舞い, cwd) は、
  // 指定した振る舞い（allow/deny/ask）のバケットから、パスに一致する最初のルールを返す（なければ null）。
  // 'read' なら Read(...) ルール、'edit' なら Edit(...) ルールが対象になる。

  describe('matchingRuleForInput', () => {
    it('should match a simple file pattern', () => {
      const ctx = makeContext({
        deny: {
          projectSettings: ['Read(/secret/**)'],
        },
      });
      const rule = matchingRuleForInput(
        '/project/secret/key.pem',
        ctx,
        'read',
        'deny',
        '/project',
      );
      expect(rule).not.toBeNull();
      expect(rule!.ruleBehavior).toBe('deny');
    });

    it('should not match when path is outside pattern root', () => {
      const ctx = makeContext({
        deny: {
          projectSettings: ['Read(/secret/**)'],
        },
      });
      const rule = matchingRuleForInput(
        '/other/secret/key.pem',
        ctx,
        'read',
        'deny',
        '/project',
      );
      expect(rule).toBeNull();
    });

    it('should match absolute path pattern', () => {
      const ctx = makeContext({
        allow: {
          session: ['Read(//tmp/data/**)'],
        },
      });
      const rule = matchingRuleForInput(
        '/tmp/data/report.csv',
        ctx,
        'read',
        'allow',
        '/project',
      );
      expect(rule).not.toBeNull();
    });

    it('should match rootless pattern from any location', () => {
      const ctx = makeContext({
        deny: {
          projectSettings: ['Read(*.secret)'],
        },
      });
      const rule = matchingRuleForInput(
        '/any/path/to/file.secret',
        ctx,
        'read',
        'deny',
        '/project',
      );
      expect(rule).not.toBeNull();
    });

    it('should return null when no rules match', () => {
      const ctx = makeContext({
        allow: {
          session: ['Read(/docs/**)'],
        },
      });
      const rule = matchingRuleForInput(
        '/project/src/main.ts',
        ctx,
        'read',
        'allow',
        '/project',
      );
      expect(rule).toBeNull();
    });

    it('should skip tool-wide rules without content', () => {
      const ctx = makeContext({
        deny: {
          projectSettings: ['Read'],
        },
      });
      const rule = matchingRuleForInput(
        '/project/any/file.txt',
        ctx,
        'read',
        'deny',
        '/project',
      );
      // Tool-wide rules (no content) don't participate in pattern matching
      // 括弧なしの `Read` のようなツール全体ルール（content なし）はパターン照合に参加しない。
      // 【補足】ツール全体ルールは別の段階（ツール単位のルール判定）で処理されるため、ここでは null になる。
      expect(rule).toBeNull();
    });

    it('should match edit tool rules', () => {
      const ctx = makeContext({
        allow: {
          localSettings: ['Edit(/src/**)'],
        },
      });
      const rule = matchingRuleForInput(
        '/project/src/component.tsx',
        ctx,
        'edit',
        'allow',
        '/project',
      );
      expect(rule).not.toBeNull();
      expect(rule!.ruleValue.toolName).toBe('Edit');
    });
  });

  // ========================================================================
  // Permission Check Pipelines
  // 権限チェックのパイプライン
  // ========================================================================
  // 【補足】checkRead/WritePermissionForPath はパス 1 つに対する最終判定（kind: allow/ask/deny）を返す。
  // 判定順序のおおまかなイメージ（テストから読み取れる優先順位）:
  //   1. 明示的な deny ルール（内部パスの特例よりも優先）
  //   2. 内部パス（auto-memory / plan ファイル / プロジェクト temp）の許可（ask ルールより優先）
  //   3. 危険パス・ネットワークパス・symlink 脱出などの安全性チェック → ask
  //   4. allow ルール、作業ディレクトリ内の読み取り → allow
  //   5. それ以外 → ask
  // 書き込みは作業ディレクトリ内でも既定で ask。モード（acceptEdits 等）に応じた最終決定は
  // 上位の resolveByMode / resolveAutoMode 側で行われる、という役割分担になっている。

  describe('checkReadPermissionForPath', () => {
    it('should allow reads within working directory', () => {
      const ctx = makeContext();
      const result = checkReadPermissionForPath(
        '/project/src/main.ts',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('allow');
    });

    // 【補足】UNC パス（`\\server\share`）を読むと Windows は自動で SMB 接続し、NTLM 認証情報を
    // 相手サーバーへ送ってしまう恐れがある。そのため Windows 上でのみ ask にする。
    // vi.stubGlobal で process を「platform だけ差し替えた複製」に置き換え、OS を偽装している
    // （Object.create で元の process をプロトタイプにするので他のプロパティは本物のまま）。
    // finally の vi.unstubAllGlobals() で必ず元に戻し、後続テストに影響させない。
    it('should ask for UNC paths (Windows-only enforcement)', () => {
      vi.stubGlobal(
        'process',
        Object.create(process, { platform: { get: () => 'win32' } }),
      );
      try {
        const ctx = makeContext();
        const result = checkReadPermissionForPath(
          '\\\\evil.com\\share',
          ctx,
          '/project',
        );
        expect(result.kind).toBe('ask');
        expect(result.kind === 'ask' ? result.reason?.decisionPoint : undefined).toBe(
          'fs_read.network_path.ask',
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('should not gate UNC paths on non-Windows platforms', () => {
      vi.stubGlobal(
        'process',
        Object.create(process, { platform: { get: () => 'linux' } }),
      );
      try {
        const ctx = makeContext();
        const result = checkReadPermissionForPath(
          '\\\\evil.com\\share',
          ctx,
          '/project',
        );
        expect(
          result.kind === 'ask' ? result.reason?.decisionPoint : undefined,
        ).not.toBe('fs_read.network_path.ask');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    // skip: 现存失败
    // スキップ: 現在失敗している既知のテスト（元コメントは中国語「现存失败」）
    it.skip('should deny suspicious Windows paths', () => {
      const ctx = makeContext();
      const result = checkReadPermissionForPath(
        'file.txt:Zone.Identifier',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('deny');
    });

    it('should apply deny rules', () => {
      const ctx = makeContext({
        deny: {
          projectSettings: ['Read(/secret/**)'],
        },
      });
      const result = checkReadPermissionForPath(
        '/project/secret/key.pem',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('deny');
    });

    // 【補足】plan ファイル = plan モードでエージェントが書く計画書（<設定ホーム>/plans/*.md）。
    // 作業ディレクトリ外にあるが、エージェント自身の作業ファイルなので読み取りは確認なしで許可される。
    it('should allow plan file reads in plan mode outside the working directory', () => {
      const ctx = makeContext();
      const planFilePath = path.join(
        getConfigHomeDir(),
        'plans',
        'session-plan.md',
      );
      const result = checkReadPermissionForPath(planFilePath, ctx, '/project');
      expect(result.kind).toBe('allow');
    });

    it('should allow plan file reads outside plan mode (mode-decoupled)', () => {
      // Behavior change: plan files are now exempted in any mode via the
      // InternalPaths.isSessionPlanFile sub-domain, decoupling exemption from
      // context.planModeActive. Plan files are now mode-independent.
      //
      // 日本語
      // 振る舞いの変更: plan ファイルは InternalPaths.isSessionPlanFile サブドメインにより
      // どのモードでも免除されるようになり、免除の判定が context.planModeActive から切り離された。
      // つまり plan ファイルの扱いはモードに依存しない。
      // 【補足】そのため上のテストと同じ入力・同じ期待値になっている（モード指定がもはや無い）。
      const ctx = makeContext();
      const planFilePath = path.join(
        getConfigHomeDir(),
        'plans',
        'session-plan.md',
      );
      const result = checkReadPermissionForPath(planFilePath, ctx, '/project');
      expect(result.kind).toBe('allow');
    });

    // 【補足】ユーザーが明示的に書いた deny ルールは、内部パスの特例よりも常に優先される。
    // `/${toPosixPath(...)}/**` と先頭に `/` を足しているのは、絶対パスを `//...` 形式の
    // 絶対パスパターンにするため（上の patternWithRoot のテスト参照）。
    it('should keep explicit read deny rules above plan file reads', () => {
      const planFilePath = path.join(
        getConfigHomeDir(),
        'plans',
        'session-plan.md',
      );
      const plansDirPattern = `/${toPosixPath(path.dirname(planFilePath))}/**`;
      const ctx = makeContext({

        deny: {
          session: [`Read(${plansDirPattern})`],
        },
      });
      const result = checkReadPermissionForPath(planFilePath, ctx, '/project');
      expect(result.kind).toBe('deny');
    });

    it('should apply allow rules for paths outside working dir', () => {
      const ctx = makeContext({
        allow: {
          session: ['Read(//tmp/data/**)'],
        },
      });
      const result = checkReadPermissionForPath(
        '/tmp/data/report.csv',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('allow');
    });

    it('should ask for paths outside working directory with no rules', () => {
      const ctx = makeContext();
      const result = checkReadPermissionForPath(
        '/other/file.txt',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.reason.attribution).toEqual({
          type: 'workingDir',
          reason: 'Path is outside allowed working directories',
        });
      }
    });

    // 【補足】ask を返すとき、UI に「今後このディレクトリの読み取りを常に許可する」選択肢を出すための
    // 提案（suggestions）が付く。実在ディレクトリが対象なら、そのディレクトリ自体を `Read(//<dir>/**)` として
    // セッション単位で許可する提案になることを検証する。実ファイルシステムを使うため
    // mkdtempSync で一時ディレクトリを作り、finally で必ず削除する。
    // realpathSync は macOS の /var → /private/var のような symlink を解決して期待値をぶれさせないため。
    it.skipIf(process.platform === 'win32')(
      'should suggest the target directory when reading an existing directory outside the working directory',
      () => {
        const tempDir = fs.realpathSync(
          fs.mkdtempSync(path.join(os.tmpdir(), 'read-dir-suggestion-')),
        );

        try {
          const projectDir = path.join(tempDir, 'project');
          const outsideDir = path.join(tempDir, 'outside');
          fs.mkdirSync(projectDir, { recursive: true });
          fs.mkdirSync(outsideDir, { recursive: true });

          const result = checkReadPermissionForPath(
            outsideDir,
            makeContext(),
            projectDir,
          );

          expect(result.kind).toBe('ask');
          if (result.kind === 'ask') {
            expect(result.suggestions).toContainEqual(
              expect.objectContaining({
                type: 'addRules',
                behavior: 'allow',
                destination: 'session',
                rules: [
                  {
                    toolName: 'Read',
                    ruleContent: `/${toPosixPath(outsideDir)}/**`,
                  },
                ],
              }),
            );
          }
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      },
    );

    // 【補足】auto-memory = エージェントが会話をまたいで覚えておく情報を書くメモリファイル。
    // ユーザー単位（<設定ホーム>/memory/）とプロジェクト単位（.qwen/projects/<id>/memory/）の 2 種類があり、
    // どちらも作業ディレクトリ外だが内部パスとして読み取り許可される。
    it('should allow auto-memory reads in default mode', () => {
      const ctx = makeContext();
      const autoMemoryPaths = [
        path.join(getConfigHomeDir(), 'memory', 'MEMORY.md'),
        `/Users/u/${PROJECT_CONFIG_DIR_NAME}/projects/-Users-u-cli-app/memory/project-context.md`,
      ];

      for (const autoMemoryPath of autoMemoryPaths) {
        const result = checkReadPermissionForPath(
          autoMemoryPath,
          ctx,
          '/project',
        );
        expect(result.kind).toBe('allow');
      }
    });

    it('should keep explicit read deny rules above auto-memory reads', () => {
      const projectMemoryDir = `/Users/u/${PROJECT_CONFIG_DIR_NAME}/projects/-Users-u-cli-app/memory`;
      const ctx = makeContext({
        deny: {
          session: [`Read(/${projectMemoryDir}/**)`],
        },
      });
      const result = checkReadPermissionForPath(
        `${projectMemoryDir}/MEMORY.md`,
        ctx,
        '/Users/u/cli/app',
      );
      expect(result.kind).toBe('deny');
    });

    // 【補足】作業ディレクトリ内に「外部ファイルを指すシンボリックリンク」を置いて読ませる攻撃の検証。
    // パス文字列上は src/secret-link.txt（作業ディレクトリ内）だが、実体は外にあるため ask になり、
    // メッセージに解決先の実パスが含まれることを確認する。Windows は symlink 作成に権限が要るのでスキップ。
    it.skipIf(process.platform === 'win32')(
      'should ask for a relative symlink file that resolves outside the working directory',
      () => {
        const tempDir = fs.realpathSync(
          fs.mkdtempSync(path.join(os.tmpdir(), 'read-symlink-perm-')),
        );

        try {
          const projectDir = path.join(tempDir, 'project');
          const projectSrcDir = path.join(projectDir, 'src');
          const outsideDir = path.join(tempDir, 'outside');
          fs.mkdirSync(projectSrcDir, { recursive: true });
          fs.mkdirSync(outsideDir, { recursive: true });

          const outsideFile = path.join(outsideDir, 'secret.txt');
          fs.writeFileSync(outsideFile, 'secret');
          fs.symlinkSync(
            outsideFile,
            path.join(projectSrcDir, 'secret-link.txt'),
            'file',
          );

          const result = checkReadPermissionForPath(
            'src/secret-link.txt',
            makeContext(),
            projectDir,
          );

          expect(result.kind).toBe('ask');
          if (result.kind === 'ask') {
            expect(result.reason.message).toContain(
              'resolves outside the working directory',
            );
            expect(result.reason.message).toContain(outsideFile);
          }
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      },
    );
  });

  // 【補足】書き込み判定。このレイヤーでは「モード」を受け取らないため、作業ディレクトリ内の
  // 通常ファイルでも ask を返し、acceptEdits モードなら allow に変える処理は上位の resolveByMode が担う。
  // テスト名に acceptEdits/auto モードとあっても同じ入力になっているのはこのため（歴史的経緯の名残）。
  describe('checkWritePermissionForPath', () => {
    it('should return ask for writes in working dir when acceptEdits mode (allow decision in resolveByMode)', () => {
      const ctx = makeContext();
      const result = checkWritePermissionForPath(
        '/project/src/main.ts',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('ask');
    });

    it('should ask for writes in working dir in default mode', () => {
      const ctx = makeContext();
      const result = checkWritePermissionForPath(
        '/project/src/main.ts',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('ask');
    });

    it('should apply deny rules', () => {
      const ctx = makeContext({
        deny: {
          projectSettings: ['Edit(/protected/**)'],
        },
      });
      const result = checkWritePermissionForPath(
        '/project/protected/config.yml',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('deny');
    });

    it('should flag dangerous paths for confirmation', () => {
      const ctx = makeContext();
      const result = checkWritePermissionForPath(
        '/home/user/.bashrc',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('ask');
    });

    it('should apply allow rules', () => {
      const ctx = makeContext({
        allow: {
          localSettings: ['Edit(/src/**)'],
        },
      });
      const result = checkWritePermissionForPath(
        '/project/src/component.tsx',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('allow');
    });

    it('should allow project-scope auto-memory writes in default mode', () => {
      const ctx = makeContext();
      const projectMemoryDir = `/Users/u/${PROJECT_CONFIG_DIR_NAME}/projects/-Users-u-cli-app/memory`;
      const autoMemoryPaths = [
        `${projectMemoryDir}/MEMORY.md`,
        `${projectMemoryDir}/feedback-testing.md`,
      ];

      for (const autoMemoryPath of autoMemoryPaths) {
        const result = checkWritePermissionForPath(
          autoMemoryPath,
          ctx,
          '/Users/u/cli/app',
        );
        expect(result.kind).toBe('allow');
      }
    });

    it('should allow user-scope auto-memory writes in default mode', () => {
      const ctx = makeContext();
      const result = checkWritePermissionForPath(
        path.join(getConfigHomeDir(), 'memory', 'user-employee-id.md'),
        ctx,
        '/project',
      );
      expect(result.kind).toBe('allow');
    });

    it('should allow user-scope auto-memory writes in acceptEdits mode', () => {
      const ctx = makeContext();
      const result = checkWritePermissionForPath(
        path.join(getConfigHomeDir(), 'memory', 'user-employee-id.md'),
        ctx,
        '/project',
      );
      expect(result.kind).toBe('allow');
    });

    it('should allow user-scope auto-memory writes in auto mode', () => {
      const ctx = makeContext();
      const result = checkWritePermissionForPath(
        path.join(getConfigHomeDir(), 'memory', 'user-employee-id.md'),
        ctx,
        '/project',
      );
      expect(result.kind).toBe('allow');
    });

    it('should keep explicit write deny rules above auto-memory writes', () => {
      const projectMemoryDir = `/Users/u/${PROJECT_CONFIG_DIR_NAME}/projects/-Users-u-cli-app/memory`;
      const ctx = makeContext({
        deny: {
          session: [`Edit(/${projectMemoryDir}/**)`],
        },
      });
      const result = checkWritePermissionForPath(
        `${projectMemoryDir}/MEMORY.md`,
        ctx,
        '/Users/u/cli/app',
      );
      expect(result.kind).toBe('deny');
    });

    // 【補足】deny とは逆に、ask ルールよりは内部パスの許可が優先される（internal → ask の順）。
    // メモリ書き込みのたびに確認が出るとエージェントの記憶機能が実用にならないため。
    it('should allow auto-memory (internal) writes above explicit write ask rules (internal before ask)', () => {
      const projectMemoryDir = `/Users/u/${PROJECT_CONFIG_DIR_NAME}/projects/-Users-u-cli-app/memory`;
      const ctx = makeContext({
        ask: {
          session: [`Edit(/${projectMemoryDir}/**)`],
        },
      });
      const result = checkWritePermissionForPath(
        `${projectMemoryDir}/MEMORY.md`,
        ctx,
        '/Users/u/cli/app',
      );
      expect(result.kind).toBe('allow');
    });

    it(`should return ask for non-memory ${PROJECT_CONFIG_DIR_NAME} writes in auto mode (deny decision in resolveAutoMode)`, () => {
      const ctx = makeContext();
      const result = checkWritePermissionForPath(
        path.join(getConfigHomeDir(), 'settings.json'),
        ctx,
        '/project',
      );
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.reason.attribution.type).toBe('safetyCheck');
      }
    });

    // 【補足】it.each は配列の各要素でテストを 1 本ずつ生成する（JUnit の @ParameterizedTest に相当）。
    // テスト名の %s に要素が埋め込まれる。プロジェクトの settings.json は権限ルール自体を含むため、
    // 書き換えは safetyCheck（protectedPath）扱いの ask にしつつ、分類器による承認は可能とする。
    it.each(['settings.json', 'settings.local.json'])(
      `should route project ${PROJECT_CONFIG_DIR_NAME}/%s writes to a classifier-approvable safety check`,
      (file) => {
        const result = checkWritePermissionForPath(
          `/project/${PROJECT_CONFIG_DIR_NAME}/${file}`,
          makeContext(),
          '/project',
        );
        expect(result.kind).toBe('ask');
        if (result.kind === 'ask') {
          expect(result.reason.attribution).toMatchObject({
            type: 'safetyCheck',
            safetyCheckKind: 'protectedPath',
            classifierApprovable: true,
          });
        }
      },
    );

    // 【補足】skills/agents/commands など .qwen 配下の「拡張用」ディレクトリは、通常の書き込みと同じ
    // ask 扱い（safetyCheck ではない）になることを検証。`Commands`（大文字）や worktrees 配下の
    // 入れ子 .qwen も同様に扱われる。
    it('should not treat config extension writes as a safety check', () => {
      const D = PROJECT_CONFIG_DIR_NAME;
      const reviewed = [
        `/project/${D}/skills/demo/SKILL.md`,
        `/project/${D}/agents/helper.md`,
        `/project/${D}/Commands/run.md`,
        `/project/${D}/worktrees/w/${D}/skills/demo/SKILL.md`,
      ];
      for (const file of reviewed) {
        const result = checkWritePermissionForPath(file, makeContext(), '/project');
        expect(result.kind).toBe('ask');
        if (result.kind === 'ask') {
          expect(result.reason.attribution.type).not.toBe('safetyCheck');
        }
      }
    });

    it('should return ask for writes in default mode (mode suggestion in resolveByMode)', () => {
      const ctx = makeContext();
      const result = checkWritePermissionForPath(
        '/project/src/main.ts',
        ctx,
        '/project',
      );
      expect(result.kind).toBe('ask');
      // Tool no longer adds mode-specific suggestions — that's resolveByMode's job.
      // The full pipeline (hasPermissionsToUseTool) will include the setMode suggestion.
      //
      // 日本語
      // このツール層はもうモード固有の提案を付けない。それは resolveByMode の役目。
      // パイプライン全体（hasPermissionsToUseTool）を通すと setMode の提案
      // （「acceptEdits モードに切り替える」など）が含まれる。
    });

    // 【補足】書き込み版の symlink 脱出テスト。linked → 外部ディレクトリへの symlink があり、
    // その先の deep/new-file.txt はまだ存在しない。存在しないパスでも、存在する親までを解決して
    // 実際の書き込み先（outside/deep/new-file.txt）が作業ディレクトリ外だと検出できる必要がある。
    it.skipIf(process.platform === 'win32')(
      'should ask before acceptEdits writes through a relative symlink directory outside the working directory',
      () => {
        const tempDir = fs.realpathSync(
          fs.mkdtempSync(path.join(os.tmpdir(), 'write-symlink-perm-')),
        );

        try {
          const projectDir = path.join(tempDir, 'project');
          const outsideDir = path.join(tempDir, 'outside');
          fs.mkdirSync(projectDir, { recursive: true });
          fs.mkdirSync(outsideDir, { recursive: true });
          fs.symlinkSync(outsideDir, path.join(projectDir, 'linked'), 'dir');

          const result = checkWritePermissionForPath(
            'linked/deep/new-file.txt',
            makeContext(),
            projectDir,
          );

          expect(result.kind).toBe('ask');
          if (result.kind === 'ask') {
            expect(result.reason.message).toContain(
              'resolves outside the working directory',
            );
            expect(result.reason.message).toContain(
              path.join(outsideDir, 'deep', 'new-file.txt'),
            );
          }
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      },
    );
  });

  // ========================================================================
  // File Read Ignore Patterns
  // ファイル読み取りの除外パターン
  // ========================================================================
  // 【補足】getFileReadIgnorePatterns は Read の deny ルールを「ルート → ignore パターン」の Map に変換する。
  // glob/grep などの検索系ツールが、読み取り禁止ファイルを結果から除外するために使う。

  describe('getFileReadIgnorePatterns', () => {
    it('should return empty map when no deny rules', () => {
      const ctx = makeContext();
      const patterns = getFileReadIgnorePatterns(ctx, '/project');
      expect(patterns.size).toBe(0);
    });

    it('should extract deny patterns for read tool', () => {
      const ctx = makeContext({
        deny: {
          projectSettings: ['Read(/secret/**)'],
        },
      });
      const patterns = getFileReadIgnorePatterns(ctx, '/project');
      expect(patterns.size).toBeGreaterThan(0);
    });
  });
});


// 【補足】設定ホーム（通常 ~/.qwen）自体がシンボリックリンクになっている環境での検証。
// ツール出力（例: web_fetch の結果）は <設定ホーム>/tmp/<サニタイズ済み cwd>/tool-outputs/ に保存され、
// エージェントが後から読み返せるよう内部パスとして読み取り許可される。
// 検証ポイント:
//   1. symlink 経由のパスでも実パスでも許可される
//   2. 設定ホーム名の `%20` を勝手にデコードして別ディレクトリ（'config root'）を信頼しない
//   3. deny ルールは内部許可より優先
//   4. 他プロジェクトの temp や、temp 内から外へ出る symlink は許可しない
// beforeEach で一時ディレクトリに storage（実体）と config（symlink）を作り、
// setConfigHomeDirOverride で設定ホームを差し替える。afterEach で元に戻して後始末する。
describe.skipIf(process.platform === 'win32')(
  'project temp reads through a symlinked config home',
  () => {
    let root: string;
    let cwd: string;
    let source: string;
    let previousConfigHome: string | undefined;

    beforeEach(() => {
      previousConfigHome = getConfigHomeDirOverride();
      root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'config-symlink-read-')),
      );
      cwd = path.join(root, 'workspace');
      fs.mkdirSync(cwd);
      const configHome = path.join(root, 'config');
      const realConfigHome = path.join(root, 'storage');
      fs.mkdirSync(realConfigHome);
      fs.symlinkSync(realConfigHome, configHome, 'dir');
      setConfigHomeDirOverride(configHome);
      source = path.join(
        configHome,
        'tmp',
        sanitizePath(cwd),
        'tool-outputs',
        'session-test',
        'webfetch.md',
      );
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(source, '# Saved page\nExact source text.\n');
    });

    afterEach(() => {
      setConfigHomeDirOverride(previousConfigHome);
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('allows the saved source through both the configured and real paths', () => {
      for (const file of [source, fs.realpathSync(source)]) {
        expect(checkReadPermissionForPath(file, makeContext(), cwd).kind).toBe(
          'allow',
        );
      }
    });

    it.each([true, false])(
      'does not decode the config root when it exists: %s',
      (configRootExists) => {
        const configHome = path.join(root, 'config%20root');
        if (configRootExists) fs.mkdirSync(configHome);
        setConfigHomeDirOverride(configHome);
        const sibling = path.join(
          root,
          'config root',
          'tmp',
          sanitizePath(cwd),
          'secret.txt',
        );
        fs.mkdirSync(path.dirname(sibling), { recursive: true });
        fs.writeFileSync(sibling, 'private');

        expect({
          read: checkReadPermissionForPath(sibling, makeContext(), cwd).kind,
          write: checkWritePermissionForPath(sibling, makeContext(), cwd).kind,
        }).toEqual({ read: 'ask', write: 'ask' });
      },
    );

    it('keeps explicit deny rules above the internal read allowance', () => {
      const realSource = fs.realpathSync(source);
      const ctx = makeContext({ deny: { session: [`Read(/${realSource})`] } });
      expect(checkReadPermissionForPath(source, ctx, cwd).kind).toBe('deny');
    });

    it('does not allow other projects or symlinks escaping the project temp directory', () => {
      const outside = path.join(root, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'secret.md'), 'private');
      const escape = path.join(path.dirname(source), 'escape');
      fs.symlinkSync(outside, escape, 'dir');
      const configHome = getConfigHomeDir();
      const sibling = path.join(
        configHome,
        'tmp',
        sanitizePath(cwd) + '-other',
        'source.md',
      );
      fs.mkdirSync(path.dirname(sibling), { recursive: true });
      fs.writeFileSync(sibling, 'other project');
      for (const file of [
        sibling,
        fs.realpathSync(sibling),
        path.join(escape, 'secret.md'),
      ]) {
        expect(checkReadPermissionForPath(file, makeContext(), cwd).kind).toBe(
          'ask',
        );
      }
      // Resolving the entire temp prefix would accidentally trust this escape.
      // temp プレフィックス全体を realpath で解決してしまうと、この脱出を誤って信頼してしまう。
      // 【補足】プロジェクト temp ディレクトリそのものを外部への symlink に差し替えたケース。
      // 「解決後のパスが解決後の temp ディレクトリ配下か」で判定すると、temp=outside と見なされて
      // outside/secret.md が許可されてしまう。実装はこれを防げていることを確認する。
      fs.rmSync(path.join(configHome, 'tmp', sanitizePath(cwd)), {
        recursive: true,
      });
      fs.symlinkSync(
        outside,
        path.join(configHome, 'tmp', sanitizePath(cwd)),
        'dir',
      );
      expect(
        checkReadPermissionForPath(
          path.join(configHome, 'tmp', sanitizePath(cwd), 'secret.md'),
          makeContext(),
          cwd,
        ).kind,
      ).toBe('ask');
    });
  },
);

// 【補足】テスト内で使う「現在の設定ホームディレクトリ」を返すヘルパー。
// ESM の import 宣言は位置に関係なくモジュール評価前に処理されるので、ファイル末尾に書いても
// 上のテストから使える（function 宣言も巻き上げ（hoisting）されるため同様）。
import { qwenInternalPathDeps } from './internal-path-deps.js';
function getConfigHomeDir(): string {
  return qwenInternalPathDeps.resolve({ cwd: '/project' }).userConfigDir!;
}
