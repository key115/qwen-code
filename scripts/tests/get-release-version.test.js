/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 本体（npm パッケージ @qwen-code/qwen-code ほか）のリリース関連スクリプトのテスト。
// 対象は 2 つのモジュール:
//   1. scripts/get-release-version.js の getVersion() / runCli():
//      nightly / preview / stable / patch / promote-nightly の各リリース種別について、次に出す版番号
//      （releaseVersion）、npm の dist-tag（npmTag: latest / preview / nightly）、リリースノートの差分起点
//      （previousReleaseTag）を決める。.github/workflows/release.yml の prepare ジョブが呼ぶ。
//   2. scripts/assert-release-version.mjs の assertVersionUnreleased() / runAssertVersionCli() /
//      runAssertChannelResumableCli(): リリースブランチを push・publish する前に「その版が未公開か」
//      「途中まで公開済みのリリースを再開しても dist-tag が逆行しないか」を確認するガード。
// 外部コマンド（npm view / git tag / git ls-remote / gh release view / git rev-parse）はすべて
// child_process.execSync 経由なので、vi.mock('node:child_process') で丸ごと偽物にして、
// コマンド文字列ごとに返す値を変えることで npm レジストリや Git の状態を再現している。
//
// 用語:
//   dist-tag: npm のチャネル名（latest=安定版、preview、nightly）が指すバージョン。npm install の既定は latest。
//   ref: リリースを実行したブランチ/コミット。その package.json の version を「チェックアウト中の版」と呼ぶ。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  getVersion,
  PUBLISHED_PACKAGES,
  runCli,
} from '../get-release-version.js';
// The guard is imported from its own module: `get-release-version.js` no
// longer re-exports it, because the release workflow must reach the guard
// only through the workflow-pinned checkout.
// ガードは専用モジュールから import する。get-release-version.js はもうこれを再エクスポートしない。
// リリースワークフローは、ワークフローが固定したチェックアウト経由でのみガードに到達しなければならないため。
// 【補足】「固定したチェックアウト」: release.yml はガード用スクリプトを信頼できる別のチェックアウトから実行する。
// リリース対象ブランチ側のコードでガードを差し替えられないようにする意図。
import {
  assertVersionUnreleased,
  runAssertVersionCli,
  runAssertChannelResumableCli,
} from '../assert-release-version.mjs';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// 【補足】vi.mock() は import より前に巻き上げられ（hoisting）、モジュール全体を自動モックに置き換える。
// node:child_process は全関数が空の vi.fn() になり、各テストで vi.mocked(execSync).mockImplementation() により挙動を与える。
// node:fs は他の関数は本物のまま、readFileSync だけを「本物を呼ぶ vi.fn」で包み、package.json の読み取りを差し替えられるようにしている。
// （importOriginal は元のモジュールを取得する Vitest の仕組み。部分モックの定番パターン。）
vi.mock('node:child_process');
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

// 【補足】getVersion() の版番号計算を検証するグループ。基本状態（mockExecSync）は:
//   npm の latest=0.6.1、preview=0.7.0-preview.1、nightly=0.8.0-nightly.20250916.abcdef、
//   git の安定版タグ v0.6.0 / v0.6.1、package.json の version=0.8.0、HEAD の短縮ハッシュ d3bf8a3d。
// 版番号の「昇格」の流れは nightly → preview → stable（例: 0.8.0-nightly → 0.8.0-preview.0 → 0.8.0）。
describe('getVersion', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // 【補足】nightly 版番号に日付（20250917）が入るため、現在時刻を固定して期待値を安定させる。
    vi.setSystemTime(new Date('2025-09-17T00:00:00.000Z'));
    // Mock package.json being read by getNightlyVersion
    // getNightlyVersion が読む package.json をモックする
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({ version: '0.8.0' }),
    );
  });

  // This is the base mock for a clean state with no conflicts or rollbacks
  // 衝突もロールバックも無い、きれいな状態を表す基本モック
  // 【補足】各テストは独自の偽実装で一部のコマンドだけ上書きし、残りは return mockExecSync(command) でこれに委ねる。
  const mockExecSync = (command) => {
    // NPM dist-tags
    // npm の dist-tag
    if (command.includes('npm view') && command.includes('--tag=latest'))
      return '0.6.1';
    if (command.includes('npm view') && command.includes('--tag=preview'))
      return '0.7.0-preview.1';
    if (command.includes('npm view') && command.includes('--tag=nightly'))
      return '0.8.0-nightly.20250916.abcdef';

    // NPM versions list
    // npm に公開済みの版一覧
    if (command.includes('npm view') && command.includes('versions --json'))
      return JSON.stringify([
        '0.6.0',
        '0.6.1',
        '0.7.0-preview.0',
        '0.7.0-preview.1',
        '0.8.0-nightly.20250916.abcdef',
      ]);

    // Deprecation checks (default to not deprecated)
    // 非推奨（deprecated）チェック（既定は非推奨ではない）
    if (command.includes('deprecated')) return '';

    // Git Tag Mocks
    // git タグのモック
    if (command.includes("git tag -l 'v*'")) return 'v0.6.0\nv0.6.1';
    if (command.includes("git tag -l 'v[0-9].[0-9].[0-9]'")) return 'v0.6.1';
    if (command.includes("git tag -l 'v*-preview*'")) return 'v0.7.0-preview.1';
    if (command.includes("git tag -l 'v*-nightly*'"))
      return 'v0.8.0-nightly.20250916.abcdef';

    // Git Hash Mock
    // git ハッシュのモック
    if (command.includes('git rev-parse --short HEAD')) return 'd3bf8a3d';

    // For doesVersionExist checks - default to not found on any package
    // doesVersionExist の存在チェック用。既定ではどのパッケージにも見つからない
    if (
      command.includes('npm view') &&
      command.includes('version 2>/dev/null')
    ) {
      throw new Error('NPM version not found');
    }
    if (command.includes('git tag -l')) return '';
    if (command.includes('gh release view')) {
      throw new Error('GH release not found');
    }

    return '';
  };

  // 【補足】正常系: 各リリース種別がどの dist-tag を基準にどんな番号を作るかの基本ルール。
  //   stable  : preview の 0.7.0-preview.1 → 0.7.0（latest へ）
  //   preview : nightly の 0.8.0-nightly... → 0.8.0-preview.0
  //   nightly : package.json の 0.8.0 + 日付 + コミットハッシュ
  //   patch   : stable なら 0.6.1 → 0.6.2、preview なら preview.1 → preview.2
  // previousReleaseTag はどの種別でも最新の安定版タグ v0.6.1。
  describe('Happy Path - Version Calculation', () => {
    it('should calculate the next stable version from the latest preview', () => {
      vi.mocked(execSync).mockImplementation(mockExecSync);
      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.7.0');
      expect(result.npmTag).toBe('latest');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    it('should calculate the next preview version from the latest nightly', () => {
      vi.mocked(execSync).mockImplementation(mockExecSync);
      const result = getVersion({ type: 'preview' });
      expect(result.releaseVersion).toBe('0.8.0-preview.0');
      expect(result.npmTag).toBe('preview');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    it('should calculate the next nightly version from package.json', () => {
      vi.mocked(execSync).mockImplementation(mockExecSync);
      const result = getVersion({ type: 'nightly' });
      // Note: The base version now comes from package.json, not the previous nightly tag.
      // 注: ベース版は以前の nightly タグではなく、現在は package.json から取る。
      expect(result.releaseVersion).toBe('0.8.0-nightly.20250917.d3bf8a3d');
      expect(result.npmTag).toBe('nightly');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    it('should calculate the next patch version for a stable release', () => {
      vi.mocked(execSync).mockImplementation(mockExecSync);
      const result = getVersion({ type: 'patch', 'patch-from': 'stable' });
      expect(result.releaseVersion).toBe('0.6.2');
      expect(result.npmTag).toBe('latest');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    it('should calculate the next patch version for a preview release', () => {
      vi.mocked(execSync).mockImplementation(mockExecSync);
      const result = getVersion({ type: 'patch', 'patch-from': 'preview' });
      expect(result.releaseVersion).toBe('0.7.0-preview.2');
      expect(result.npmTag).toBe('preview');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });
  });

  // 【補足】応用シナリオ: deprecated（非推奨化）された版の除外、番号の衝突回避、dist-tag 欠落時の
  // フォールバック、npm 障害時の扱い、そして「古い/別系列のブランチから stable を出してしまう事故」の防止など。
  describe('Advanced Scenarios', () => {
    it('should ignore a deprecated version and use the next highest', () => {
      const mockWithDeprecated = (command) => {
        // The highest nightly is 0.9.0, but it's deprecated
        // 最も高い nightly は 0.9.0 だが、非推奨（deprecated）になっている
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([
            '0.8.0-nightly.20250916.abcdef',
            '0.9.0-nightly.20250917.deprecated', // This one is deprecated （これが非推奨の版）
          ]);
        // Mock the deprecation check
        // 非推奨チェックをモックする
        if (
          command.includes(
            'npm view @qwen-code/qwen-code@0.9.0-nightly.20250917.deprecated deprecated',
          )
        )
          return 'This version is deprecated';
        // The dist-tag still points to the older, valid version
        // dist-tag はまだ古い有効な版を指している
        if (command.includes('npm view') && command.includes('--tag=nightly'))
          return '0.8.0-nightly.20250916.abcdef';

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithDeprecated);

      const result = getVersion({ type: 'preview' });
      // It should base the preview off 0.8.0, not the deprecated 0.9.0
      // preview は非推奨の 0.9.0 ではなく 0.8.0 を基準にするべき
      expect(result.releaseVersion).toBe('0.8.0-preview.0');
    });

    it('should auto-increment patch version if the calculated one already exists', () => {
      const mockWithConflict = (command) => {
        // The calculated version 0.7.0 already exists as a git tag
        // 算出した版 0.7.0 は既に git タグとして存在する
        if (command.includes("git tag -l 'v0.7.0'")) return 'v0.7.0';
        // The next version, 0.7.1, is available
        // 次の版 0.7.1 は空いている
        if (command.includes("git tag -l 'v0.7.1'")) return '';

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithConflict);

      const result = getVersion({ type: 'stable' });
      // Should have skipped 0.7.0 and landed on 0.7.1
      // 0.7.0 を飛ばして 0.7.1 になるはず
      expect(result.releaseVersion).toBe('0.7.1');
    });

    it('should auto-increment preview number if the calculated one already exists', () => {
      const mockWithConflict = (command) => {
        // The calculated preview 0.8.0-preview.0 already exists on NPM
        // 算出した 0.8.0-preview.0 は既に npm にある
        if (
          command.includes(
            'npm view @qwen-code/qwen-code@0.8.0-preview.0 version',
          )
        )
          return '0.8.0-preview.0';
        // The next one is available
        // 次の番号は空いている
        if (
          command.includes(
            'npm view @qwen-code/qwen-code@0.8.0-preview.1 version',
          )
        )
          throw new Error('Not found');

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithConflict);

      const result = getVersion({ type: 'preview' });
      // Should have skipped preview.0 and landed on preview.1
      // preview.0 を飛ばして preview.1 になるはず
      expect(result.releaseVersion).toBe('0.8.0-preview.1');
    });

    // 【補足】衝突判定は CLI 本体だけでなく、一緒に公開する全パッケージ（ここでは channel-telegram）を見る。
    // どれか 1 つでもその版を公開済みなら、同じ版では publish できないので番号を進める。
    it('should auto-increment when the version exists only on a channel package', () => {
      vi.mocked(execSync).mockImplementation((command) => {
        if (
          command.includes(
            'npm view @qwen-code/channel-telegram@0.8.0-preview.0 version',
          )
        )
          return '0.8.0-preview.0';

        return mockExecSync(command);
      });

      const result = getVersion({ type: 'preview' });
      expect(result.releaseVersion).toBe('0.8.0-preview.1');
    });

    // 【補足】greenfield（まだ何も公開されていない初期状態）でも、nightly を基準に preview を作れること。
    // 安定版が無いので previousReleaseTag は空。
    it('should keep the nightly base when no stable is published yet (greenfield)', () => {
      vi.mocked(execSync).mockImplementation((command) => {
        // No latest dist-tag
        // latest の dist-tag が無い
        if (command.includes('npm view') && command.includes('--tag=latest'))
          throw new Error('npm error code E404');
        // No versions published at all
        // 公開済みの版が 1 つも無い
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([]);
        return mockExecSync(command);
      });

      const result = getVersion({ type: 'preview' });
      expect(result.releaseVersion).toBe('0.8.0-preview.0');
      expect(result.npmTag).toBe('preview');
      expect(result.previousReleaseTag).toBe('');
    });

    // 【補足】ここから 3 件: preview のベース版と最新安定版（latest）の比較。
    // latest がベース以上（同じか先行）なら、既に出た版の preview を作らないようパッチを 1 つ上げる。
    // latest がベース未満なら、そのままのベースを使う。
    it('should bump the preview base when the latest stable matches it', () => {
      vi.mocked(execSync).mockImplementation((command) => {
        if (command.includes('npm view') && command.includes('--tag=latest'))
          return '0.8.0';
        if (command.includes("git tag -l 'v*'"))
          return 'v0.6.0\nv0.6.1\nv0.8.0';
        return mockExecSync(command);
      });

      const result = getVersion({ type: 'preview' });
      expect(result.releaseVersion).toBe('0.8.1-preview.0');
      expect(result.npmTag).toBe('preview');
      expect(result.previousReleaseTag).toBe('v0.8.0');
    });

    it('should bump the preview base when the latest stable is ahead', () => {
      vi.mocked(execSync).mockImplementation((command) => {
        if (command.includes('npm view') && command.includes('--tag=latest'))
          return '0.9.0';
        if (command.includes("git tag -l 'v*'"))
          return 'v0.6.0\nv0.6.1\nv0.9.0';
        return mockExecSync(command);
      });

      const result = getVersion({ type: 'preview' });
      expect(result.releaseVersion).toBe('0.9.1-preview.0');
      expect(result.npmTag).toBe('preview');
      expect(result.previousReleaseTag).toBe('v0.9.0');
    });

    it('should not bump the preview base when the latest stable is below it', () => {
      vi.mocked(execSync).mockImplementation((command) => {
        if (command.includes('npm view') && command.includes('--tag=latest'))
          return '0.7.9';
        if (command.includes("git tag -l 'v*'"))
          return 'v0.6.0\nv0.6.1\nv0.7.9';
        return mockExecSync(command);
      });

      const result = getVersion({ type: 'preview' });
      expect(result.releaseVersion).toBe('0.8.0-preview.0');
      expect(result.npmTag).toBe('preview');
      expect(result.previousReleaseTag).toBe('v0.7.9');
    });

    it('should fall back to the latest existing git tag when the npm baseline has no tag (half-shipped release)', () => {
      vi.mocked(execSync).mockImplementation((command) => {
        if (command.includes('npm view') && command.includes('--tag=latest'))
          // Published to npm, but its release run failed before the git
          // tag was created, so the base mock's tag list lacks v0.6.2.
          // npm には公開済みだが、そのリリース実行が git タグ作成前に失敗したため、
          // 基本モックのタグ一覧に v0.6.2 が無い。
          // 【補足】この「半分だけ出た」状態でも、実在する最新タグ v0.6.1 を差分起点にする（存在しないタグを返さない）。
          return '0.6.2';
        return mockExecSync(command);
      });

      const result = getVersion({ type: 'stable' });
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    // 【補足】ここから 4 件は previousReleaseTag の決め方: semver として解釈できないタグ（v01.2.3）は無視、
    // 並びは文字列順でなく semver 順、git が使えないときは npm 由来の値、安定版タグが無ければ空文字。
    it('should skip unparseable tags (e.g. leading zeros) when resolving the previous release tag', () => {
      vi.mocked(execSync).mockImplementation((command) => {
        if (command.includes('npm view') && command.includes('--tag=latest'))
          return '0.6.2';
        if (command.includes("git tag -l 'v*'"))
          return 'v01.2.3\nv0.6.0\nv0.6.1';
        return mockExecSync(command);
      });

      const result = getVersion({ type: 'stable' });
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    it('should sort tags by semver order, not lexicographic order', () => {
      vi.mocked(execSync).mockImplementation((command) => {
        if (command.includes("git tag -l 'v*'")) return 'v0.9.0\nv0.10.0';
        return mockExecSync(command);
      });

      const result = getVersion({ type: 'stable' });
      // semver descending: v0.10.0 > v0.9.0 (lexicographic would pick v0.9.0)
      // semver の降順では v0.10.0 > v0.9.0（文字列順だと v0.9.0 を選んでしまう）
      expect(result.previousReleaseTag).toBe('v0.10.0');
    });

    it('should keep the npm-derived previous tag when git tag listing fails', () => {
      vi.mocked(execSync).mockImplementation((command) => {
        if (command.includes("git tag -l 'v*'")) {
          throw new Error('git not available');
        }
        return mockExecSync(command);
      });

      const result = getVersion({ type: 'stable' });
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    it('should return an empty previous tag when no stable git tags exist', () => {
      vi.mocked(execSync).mockImplementation((command) => {
        if (command.includes("git tag -l 'v*'")) {
          // Only prerelease tags exist; the stable filter drops them all.
          // プレリリースのタグしか無く、安定版フィルタで全部除外される。
          return 'v0.7.0-preview.1\nv0.8.0-nightly.20250916.abcdef';
        }
        return mockExecSync(command);
      });

      const result = getVersion({ type: 'stable' });
      expect(result.previousReleaseTag).toBe('');
    });

    // 【補足】ここから: 基準となる dist-tag が無い場合のフォールバック規則。
    //   - preview / stable: 版一覧から導出を試み、それも無ければ package.json の version を使う。
    //   - promote-nightly / patch: 既存の公開版が前提の操作なので、基準が無ければエラーにする。
    it('should fall back to package.json when no nightly dist-tag exists (preview)', () => {
      const mockWithNoNightly = (command) => {
        // No nightly dist-tag exists
        // nightly の dist-tag が無い
        if (command.includes('npm view') && command.includes('--tag=nightly')) {
          throw new Error('npm error code E404');
        }
        // Stable versions exist but no nightly dist-tag
        // 安定版はあるが nightly の dist-tag は無い
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.6.0', '0.6.1']);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithNoNightly);

      const result = getVersion({ type: 'preview' });
      // Should fall back to package.json version (0.8.0) + -preview.0
      // package.json の版（0.8.0）+ -preview.0 にフォールバックするはず
      expect(result.releaseVersion).toBe('0.8.0-preview.0');
      expect(result.npmTag).toBe('preview');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    it('should fall back to package.json when no preview dist-tag exists (stable)', () => {
      const mockWithNoPreview = (command) => {
        // No preview dist-tag exists
        // preview の dist-tag が無い
        if (command.includes('npm view') && command.includes('--tag=preview')) {
          throw new Error('npm error code E404');
        }
        // Stable versions exist but no preview dist-tag
        // 安定版はあるが preview の dist-tag は無い
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.6.0', '0.6.1']);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithNoPreview);

      const result = getVersion({ type: 'stable' });
      // Should fall back to package.json version (0.8.0)
      // package.json の版（0.8.0）にフォールバックするはず
      expect(result.releaseVersion).toBe('0.8.0');
      expect(result.npmTag).toBe('latest');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    it('should throw when no nightly dist-tag exists (promote-nightly)', () => {
      const mockWithNoNightly = (command) => {
        if (command.includes('npm view') && command.includes('--tag=nightly')) {
          throw new Error('npm error code E404');
        }
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.6.0', '0.6.1']);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithNoNightly);

      expect(() => getVersion({ type: 'promote-nightly' })).toThrow(
        'Unable to determine baseline version for nightly',
      );
    });

    it('should throw when no dist-tag exists (patch)', () => {
      const mockWithNoLatest = (command) => {
        if (command.includes('npm view') && command.includes('--tag=latest')) {
          throw new Error('npm error code E404');
        }
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([]);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithNoLatest);

      expect(() =>
        getVersion({ type: 'patch', 'patch-from': 'stable' }),
      ).toThrow('Unable to determine baseline version for latest');
    });

    it('should fall back to package.json in true greenfield scenario (all dist-tags missing)', () => {
      const mockGreenfield = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=') &&
          !command.includes('versions --json')
        ) {
          throw new Error('npm error code E404');
        }
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([]);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockGreenfield);

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.8.0');
      expect(result.npmTag).toBe('latest');
      expect(result.previousReleaseTag).toBe('');
    });

    it('should handle E404 from versions list in true greenfield scenario', () => {
      const mockGreenfieldVersionsE404 = (command) => {
        if (command.includes('npm view') && command.includes('versions --json'))
          throw new Error('npm error code E404');
        if (
          command.includes('npm view') &&
          command.includes('--tag=') &&
          !command.includes('versions --json')
        ) {
          throw new Error('npm error code E404');
        }

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockGreenfieldVersionsE404);

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.8.0');
      expect(result.npmTag).toBe('latest');
      expect(result.previousReleaseTag).toBe('');
    });

    it('should derive baseline from versions list when dist-tag is missing but versions exist', () => {
      const mockWithVersionsButNoTag = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        ) {
          throw new Error('npm error code E404');
        }
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([
            '0.6.0',
            '0.6.1',
            '0.7.0-preview.0',
            '0.7.0-preview.3',
          ]);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithVersionsButNoTag);

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.7.0');
      expect(result.npmTag).toBe('latest');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    // 【補足】ここから 3 件: npm の一時的障害（ETIMEDOUT / ECONNRESET）の扱い。
    // E404（存在しない）だけが「無い」と解釈してよいエラーで、それ以外を「無い」とみなすと
    // 誤った基準で版番号を作ってしまう。そのため例外を伝播させる（版一覧の取得失敗は dist-tag で代替できる場合のみ続行）。
    it('should propagate transient NPM errors from dist-tag lookup', () => {
      const mockWithTransientError = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        ) {
          throw new Error('npm error code ETIMEDOUT');
        }

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithTransientError);

      expect(() => getVersion({ type: 'stable' })).toThrow('ETIMEDOUT');
    });

    it('should fall back to dist-tag when versions list lookup fails transiently', () => {
      const mockWithTransientVersionsError = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('versions --json')
        ) {
          throw new Error('npm error code ECONNRESET');
        }

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithTransientVersionsError);

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.7.0');
      expect(result.npmTag).toBe('latest');
    });

    it('should propagate transient NPM errors from versions list when dist-tag is also missing', () => {
      const mockWithBothFailing = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        ) {
          throw new Error('npm error code E404');
        }
        if (
          command.includes('npm view') &&
          command.includes('versions --json')
        ) {
          throw new Error('npm error code ECONNRESET');
        }

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithBothFailing);

      expect(() => getVersion({ type: 'stable' })).toThrow('ECONNRESET');
    });

    it('should derive baseline from latest versions when latest dist-tag is missing', () => {
      const mockWithNoLatestTag = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        ) {
          throw new Error('npm error code E404');
        }
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.5.0', '0.6.0', '0.6.1', '0.7.0-preview.0']);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithNoLatestTag);

      const result = getVersion({ type: 'patch', 'patch-from': 'stable' });
      expect(result.releaseVersion).toBe('0.6.2');
      expect(result.npmTag).toBe('latest');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    it('should fall back to package.json when all matching versions are deprecated (no dist-tag)', () => {
      const mockWithAllDeprecated = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=nightly') &&
          !command.includes('versions --json')
        ) {
          throw new Error('npm error code E404');
        }
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.7.0-nightly.1', '0.7.0-nightly.2']);
        if (command.includes('deprecated')) return 'Deprecated';
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithAllDeprecated);

      const result = getVersion({ type: 'preview' });
      expect(result.releaseVersion).toBe('0.8.0-preview.0');
    });

    it('should throw when no preview dist-tag exists (patch)', () => {
      const mockWithNoPreview = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        ) {
          throw new Error('npm error code E404');
        }
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([]);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithNoPreview);

      expect(() =>
        getVersion({ type: 'patch', 'patch-from': 'preview' }),
      ).toThrow('Unable to determine baseline version for preview');
    });

    it('should derive preview from nightly versions when nightly dist-tag is missing', () => {
      const mockWithNightliesButNoTag = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=nightly') &&
          !command.includes('versions --json')
        ) {
          throw new Error('npm error code E404');
        }
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([
            '0.6.0',
            '0.6.1',
            '0.8.0-nightly.20250916.abcdef',
          ]);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithNightliesButNoTag);

      const result = getVersion({ type: 'preview' });
      expect(result.releaseVersion).toBe('0.8.0-preview.0');
      expect(result.npmTag).toBe('preview');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    // 【補足】dist-tag の値が壊れている（semver でない）場合は、そこから導いた版番号を検証して拒否する。
    // 【補足】2 件目の期待メッセージが 'invalid-preview.0' なのは、nightly の 'invalid-nightly...' を
    // preview 形式に変換した値が検証で弾かれるため。
    it('should reject an invalid stable version derived from preview', () => {
      const mockWithInvalidPreview = (command) => {
        if (command.includes('npm view') && command.includes('--tag=preview'))
          return 'invalid-preview.0';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([]);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithInvalidPreview);

      expect(() => getVersion({ type: 'stable' })).toThrow(
        'Invalid derived from preview dist-tag: invalid',
      );
    });

    it('should reject an invalid preview version derived from nightly', () => {
      const mockWithInvalidNightly = (command) => {
        if (command.includes('npm view') && command.includes('--tag=nightly'))
          return 'invalid-nightly.20250916.abcdef';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([]);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithInvalidNightly);

      expect(() => getVersion({ type: 'preview' })).toThrow(
        'Invalid derived from nightly dist-tag: invalid-preview.0',
      );
    });

    // 【補足】ここから stable の安全装置のテスト群。主な規則:
    //   - 導出したベースが公開済み latest 以下なら、latest より大きくなるようパッチを上げる（dist-tag を逆行させない）。
    //   - ただし、チェックアウト中の package.json の版が latest より古い（古いリリースブランチから実行した）なら拒否。
    //   - ベースとチェックアウト中の版が別のリリース系列（0.26 と 0.27 など）なら拒否。
    // いずれも「意図しない中身を latest として配ってしまう」事故を防ぐため。
    it('should bump the stable base past the published latest when the preview lags it', () => {
      const mockWithOlderPreviewVersions = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        ) {
          throw new Error('npm error code E404');
        }
        if (command.includes('npm view') && command.includes('--tag=latest'))
          return '0.9.0';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([
            '0.7.0-preview.0',
            '0.7.0-preview.1',
            '0.9.0',
          ]);

        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithOlderPreviewVersions);
      // The checked-out ref is on the same release line as published latest.
      // チェックアウト中の ref は、公開済み latest と同じリリース系列にある。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.9.0' }),
      );

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.9.1');
      expect(result.npmTag).toBe('latest');
      expect(result.previousReleaseTag).toBe('v0.6.1');
    });

    it('should keep the preview-derived base when the latest dist-tag is missing', () => {
      // First stable release: previews exist but nothing has shipped stable,
      // so the rollback-aware latest lookup returns null.
      // 初めての安定版リリース: preview はあるが安定版はまだ出ていないので、
      // ロールバックを考慮した latest の取得は null を返す。
      const mockWithMissingLatest = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.7.0-preview.1';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          throw new Error('npm error code E404');
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.7.0-preview.0', '0.7.0-preview.1']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithMissingLatest);

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.7.0');
      expect(result.npmTag).toBe('latest');
    });

    // 【補足】latest が 'banana' のような不正値なら、比較に使わず preview 由来のベースをそのまま使う。
    it('should ignore an invalid latest dist-tag when deriving the stable base', () => {
      const mockWithInvalidLatest = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.7.0-preview.1';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return 'banana';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.7.0-preview.0', '0.7.0-preview.1']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithInvalidLatest);

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.7.0');
      expect(result.npmTag).toBe('latest');
    });

    it('should read the published latest through the rollback-aware lookup', () => {
      // A rolled-back `latest` dist-tag must not become the stable base:
      // 0.11.0 is the highest published stable even though the tag says
      // 0.9.2, and publishing 0.9.3 would move the tag backwards.
      // ロールバックされた latest の dist-tag を安定版のベースにしてはならない。
      // タグは 0.9.2 を指しているが、公開済みで最も高い安定版は 0.11.0 であり、
      // 0.9.3 を公開するとタグを過去に戻すことになる。
      // 【補足】dist-tag は運用者が手で過去の版に戻す（ロールバック）ことがあるので、版一覧の最大値も見る。
      const mockWithRolledBackLatest = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.9.0-preview.1';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return '0.9.2';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.9.0-preview.1', '0.9.2', '0.11.0']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithRolledBackLatest);
      // The ref is on the 0.11 line; only the dist-tag was rolled back.
      // ref は 0.11 系列にある。ロールバックされたのは dist-tag だけ。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.11.0' }),
      );

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.11.1');
      expect(result.npmTag).toBe('latest');
    });

    it('should refuse a versionless stable release dispatched from a ref behind latest', () => {
      // A release/0.25 dispatch resolves against the global dist-tags, which
      // have moved on to 0.26. Bumping would publish 0.25 branch content as
      // 0.26.9 under `latest`, so the stale dispatch must abort.
      // release/0.25 からの実行は全体共通の dist-tag を基準に解決されるが、それらは既に 0.26 に進んでいる。
      // 番号を上げると 0.25 ブランチの中身を 0.26.9 として latest に公開してしまうので、
      // この古い実行は中止しなければならない。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.25.9' }),
      );
      const mockWithOlderReleaseLine = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.26.3-preview.0';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return '0.26.8';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.26.3-preview.0', '0.26.8']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithOlderReleaseLine);

      expect(() => getVersion({ type: 'stable' })).toThrow(
        'is ahead of the checked-out package.json version',
      );
    });

    it('should refuse an older ref even when the preview base is ahead of latest', () => {
      // Mid-cycle the preview tag runs ahead of the published stable. A
      // release/0.25 dispatch must still abort instead of publishing its
      // content as the future minor.
      // サイクルの途中では preview タグが公開済みの安定版より先行している。
      // それでも release/0.25 からの実行は、その中身を将来のマイナー版として公開せずに中止しなければならない。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.25.9' }),
      );
      const mockWithAheadPreview = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.27.0-preview.0';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return '0.26.9';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.26.9', '0.27.0-preview.0']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithAheadPreview);

      expect(() => getVersion({ type: 'stable' })).toThrow(
        'is ahead of the checked-out package.json version',
      );
    });

    it('should refuse a stale ref when the preview base is ahead and no bump happens', () => {
      // release/v0.26 at 0.26.8 with `latest` also 0.26.8: the preview tag
      // already carries 0.27.0, so no bump is computed and only a direct
      // base-vs-ref comparison can refuse publishing 0.26 content as 0.27.0.
      // release/v0.26 が 0.26.8 で、latest も 0.26.8。preview タグは既に 0.27.0 を指しているので
      // 番号の繰り上げは計算されず、ベースと ref の直接比較だけが
      // 0.26 の中身を 0.27.0 として公開するのを拒否できる。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.26.8' }),
      );
      const mockWithAheadPreviewAtLatest = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.27.0-preview.0';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return '0.26.8';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.26.8', '0.27.0-preview.0']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithAheadPreviewAtLatest);

      expect(() => getVersion({ type: 'stable' })).toThrow(
        'Derived base 0.27.0 is on a different release line than the checked-out package.json version 0.26.8',
      );
    });

    it('should allow the ordinary next patch when the checked-out ref matches latest', () => {
      // main after v0.26.8: package.json 0.26.8, `latest` 0.26.8, and the
      // Tuesday preview already targets 0.26.9. A versionless stable dispatch
      // promotes that preview; it is not a cross-line release.
      // v0.26.8 後の main: package.json は 0.26.8、latest は 0.26.8、火曜の preview は既に 0.26.9 を対象にしている。
      // 版指定なしの stable 実行はその preview を昇格させるだけで、系列をまたぐリリースではない。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.26.8' }),
      );
      const mockWithNextPatchPreview = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.26.9-preview.0';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return '0.26.8';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.26.8', '0.26.9-preview.0']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithNextPatchPreview);

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.26.9');
      expect(result.npmTag).toBe('latest');
    });

    it('should refuse a stable release when the ref is behind latest on the same line', () => {
      // release/0.26.5 predates the 0.26.8 stable. Bumping it to 0.26.9
      // would publish older content over a newer stable.
      // release/0.26.5 は 0.26.8 の安定版より前のもの。これを 0.26.9 に上げると、
      // 新しい安定版の上に古い中身を公開してしまう。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.26.5' }),
      );
      const mockWithStaleRef = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.26.3-preview.0';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return '0.26.8';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.26.3-preview.0', '0.26.8']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithStaleRef);

      expect(() => getVersion({ type: 'stable' })).toThrow(
        'is ahead of the checked-out package.json version',
      );
    });

    it('should release a new minor when the checked-out ref is ahead of latest', () => {
      // The ordinary new-minor dispatch: the preview tag already carries the
      // next minor while the ref's base is ahead of `latest`.
      // 通常の新マイナー版リリース: preview タグは既に次のマイナー版を指し、ref のベースも latest より先行している。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.27.0' }),
      );
      const mockWithNextMinorPreview = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.27.0-preview.0';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return '0.26.9';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.26.9', '0.27.0-preview.0']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithNextMinorPreview);

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.27.0');
      expect(result.npmTag).toBe('latest');
    });

    it('should refuse a ref ahead of latest when the preview base lags it', () => {
      // The preview tag still carries 0.26 while the ref is already 0.27.0.
      // Bumping the lagging preview base to 0.26.10 would publish the 0.27.0
      // content as a 0.26 patch on `latest`.
      // preview タグはまだ 0.26 を指しているが、ref は既に 0.27.0。
      // 遅れた preview のベースを 0.26.10 に上げると、0.27.0 の中身を 0.26 のパッチとして latest に公開してしまう。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.27.0' }),
      );
      const mockWithLaggingPreview = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.26.0-preview.1';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return '0.26.9';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.26.0-preview.1', '0.26.9']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithLaggingPreview);

      expect(() => getVersion({ type: 'stable' })).toThrow(
        'would publish the checked-out 0.27.0 content on an older release line',
      );
    });

    it('should allow a bump that lands exactly on the checked-out ref version', () => {
      // A ref at 0.9.1 publishing the next patch after latest 0.9.0 is the
      // ordinary release; the cross-line guard must stay strictly-below.
      // ref が 0.9.1 で、latest 0.9.0 の次のパッチを公開するのは通常のリリース。
      // 系列をまたぐ公開を防ぐガードは「厳密に下回る」場合だけ発動しなければならない。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.9.1' }),
      );
      const mockWithExactRefBump = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.7.0-preview.1';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return '0.9.0';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([
            '0.7.0-preview.0',
            '0.7.0-preview.1',
            '0.9.0',
          ]);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithExactRefBump);

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.9.1');
      expect(result.npmTag).toBe('latest');
    });

    it('should refuse a stale ref when no preview has ever been published', () => {
      // The package.json fallback skipped the stale-ref check, so a ref at
      // 0.8.0 could select 0.8.x while latest had already moved to 0.9.0.
      // 以前は package.json へのフォールバック経路で古い ref のチェックが抜けていたため、
      // latest が既に 0.9.0 に進んでいても、0.8.0 の ref が 0.8.x を選べてしまっていた。
      // 【補足】過去の不具合の回帰テスト。
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.8.0' }),
      );
      const mockWithNoPreviewRoute = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          throw new Error('npm error code E404');
        if (command.includes('npm view') && command.includes('--tag=latest'))
          return '0.9.0';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.8.0', '0.9.0']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithNoPreviewRoute);

      expect(() => getVersion({ type: 'stable' })).toThrow(
        'is ahead of the checked-out package.json version',
      );
    });

    it('should bump the stable base when the preview base equals the published latest', () => {
      // The common ordering: previews for X.Y.Z exist, then X.Y.Z ships
      // stable. The equality arm keeps the derived version unpublished
      // even when the existence probes cannot confirm it.
      // よくある順序: X.Y.Z の preview が出た後、X.Y.Z が安定版として出る。
      // 「等しい」場合の分岐があることで、存在確認で確かめられない場合でも、導出した版が未公開の番号になる。
      const mockWithEqualLatest = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          return '0.9.0-preview.1';
        if (
          command.includes('npm view') &&
          command.includes('--tag=latest') &&
          !command.includes('versions --json')
        )
          return '0.9.0';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify(['0.9.0-preview.1', '0.9.0']);
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithEqualLatest);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.9.0' }),
      );

      const result = getVersion({ type: 'stable' });
      expect(result.releaseVersion).toBe('0.9.1');
      expect(result.npmTag).toBe('latest');
    });

    // 【補足】ベースを 0.9.1 に上げたが channel-telegram@0.9.1 が既にあるので、最終的に 0.9.2 になるケース。
    // ログでは 0.9.1 を「リリースした版」ではなく「最低でもこの版まで上げる候補」と表現していることを確認する
    // （運用者がログを読んで誤解しないため）。console.error はテスト出力を汚さないよう空実装に差し替えている。
    it('should describe the bumped stable base as a candidate, not the released version', () => {
      const mockWithTaggedCandidate = (command) => {
        if (
          command.includes('npm view') &&
          command.includes('--tag=preview') &&
          !command.includes('versions --json')
        )
          throw new Error('npm error code E404');
        if (command.includes('npm view') && command.includes('--tag=latest'))
          return '0.9.0';
        if (command.includes('npm view') && command.includes('versions --json'))
          return JSON.stringify([
            '0.7.0-preview.0',
            '0.7.0-preview.1',
            '0.9.0',
          ]);
        if (
          command.includes('npm view @qwen-code/channel-telegram@0.9.1 version')
        )
          return '0.9.1';
        return mockExecSync(command);
      };
      vi.mocked(execSync).mockImplementation(mockWithTaggedCandidate);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ version: '0.9.0' }),
      );
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = getVersion({ type: 'stable' });

      expect(result.releaseVersion).toBe('0.9.2');
      expect(errorSpy.mock.calls.flat().join('\n')).toContain(
        'bumping the stable base to at least 0.9.1.',
      );
      errorSpy.mockRestore();
    });
  });

  it('runCli default dispatch prints the version JSON and exits 0', () => {
    // The prepare job consumes this path (VERSION_JSON=$(node
    // scripts/get-release-version.js ...)); pin it through runCli, the
    // wrapper prepare actually invokes, so a dropped args pass-through or
    // a flipped exit code fails here instead of at the next release. The
    // override makes the printed version depend on args reaching
    // getVersion.
    // prepare ジョブはこの経路（VERSION_JSON=$(node scripts/get-release-version.js ...)）の出力を使う。
    // prepare が実際に呼ぶラッパーである runCli 経由で固定しておくことで、引数の受け渡し漏れや
    // 終了コードの反転を、次のリリース時ではなくここで検出できる。override を指定しているので、
    // 出力される版は引数が getVersion まで届いたかどうかに依存する。
    // 【補足】runCli は JSON を console.log で 1 回だけ出力し 0 を返す契約。シェル側は $(...) でその JSON を受け取る。
    vi.mocked(execSync).mockImplementation(mockExecSync);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runCli({ type: 'stable', stable_version_override: '9.9.9' })).toBe(
      0,
    );
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(logSpy.mock.calls[0][0])).toEqual({
      releaseTag: 'v9.9.9',
      releaseVersion: '9.9.9',
      npmTag: 'latest',
      previousReleaseTag: 'v0.6.1',
    });
  });
});

// 【補足】assertVersionUnreleased(): リリースブランチを push する直前に、その版が
// (1) 公開対象のどの npm パッケージにも無い、(2) origin に v<版> タグが無い、(3) GitHub Release が無い、
// ことを確かめるガード。既に出ている版を再公開しようとする事故を防ぐ。
// 「確認できない」場合は安全側に倒して失敗させる（fail closed）ことも重点的に検証している。
describe('assertVersionUnreleased', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】「どこにも存在しない」状態を表す execSync の偽実装。各コマンドの「見つからない」時の実際の失敗の形を再現する。
  const notFoundAnywhere = (command) => {
    if (command.includes('npm view')) throw new Error('npm error code E404');
    if (command.includes('git ls-remote')) {
      // --exit-code exits 2 when no ref matches.
      // --exit-code を付けると、一致する ref が無いとき終了コード 2 で終わる。
      throw Object.assign(new Error('no match'), { status: 2 });
    }
    if (command.includes('gh release view')) {
      throw new Error('release not found');
    }
    return '';
  };

  // The push-time refusal must tell the operator where the version was
  // found and how a partial publish resumes (matching branch reused, then
  // per-package skip) instead of pointing at manual recovery.
  // push 時の拒否メッセージは、版がどこで見つかったか、そして途中まで公開されたリリースを
  // どう再開するか（一致するブランチの再利用、その後パッケージ単位のスキップ）を運用者に伝えなければならない。
  // 手作業での復旧だけを案内するのではなく。
  const refusalMessage = (foundOn) =>
    `Version 1.2.3 has already shipped; refusing to push the release branch over it. Found on: ${foundOn}. If a previous attempt published only part of the release and its release branch still exists, re-run the failed job — the push step reuses the branch when its contents match and the publish step skips already-published packages. If the branch was deleted, restore it from the original release commit or recover the remaining packages manually.`;

  it('pins the full published-package set', () => {
    // Changing private flags must not accidentally expand the release surface.
    // private フラグの変更で、うっかり公開対象のパッケージが増えてはならない。
    // 【補足】公開対象リストを丸ごと固定するスナップショット的なテスト。変更時は意図的にここも更新する。
    expect(PUBLISHED_PACKAGES).toEqual([
      '@qwen-code/qwen-code',
      '@qwen-code/external-context-mem0',
      '@qwen-code/audio-capture',
      '@qwen-code/channel-base',
      '@qwen-code/channel-dingtalk',
      '@qwen-code/channel-dws',
      '@qwen-code/channel-feishu',
      '@qwen-code/channel-github',
      '@qwen-code/channel-msteams',
      '@qwen-code/channel-qqbot',
      '@qwen-code/channel-telegram',
      '@qwen-code/channel-wecom',
      '@qwen-code/channel-weixin',
      '@qwen-code/web-shell',
    ]);
  });

  it('passes when no package, tag, or release has shipped the version', () => {
    vi.mocked(execSync).mockImplementation(notFoundAnywhere);
    // The two scheduled releases never produce a plain X.Y.Z: the 21:00 UTC
    // nightly and the preview lane are the formats the gate actually sees at
    // runtime, so tightening the pattern must fail here rather than at 21:00.
    // 定期リリースの 2 つ（21:00 UTC の nightly と preview）は素の X.Y.Z を出さない。
    // 実行時にゲートが実際に見るのはこれらの形式なので、版の形式チェックを厳しくしすぎたら、
    // 21:00 の本番実行ではなくここで失敗しなければならない。
    for (const version of [
      '1.2.3',
      '1.2.3-preview.4',
      '0.7.0-nightly.20260907.a1b2c3d',
    ]) {
      expect(() => assertVersionUnreleased(version), version).not.toThrow();
    }
  });

  // 【補足】タグはローカルの git tag -l ではなく、リモートの git ls-remote origin で確認すること。
  // CI のチェックアウトは浅い（shallow）クローンなどでタグが揃っていないことがあるため。
  it('checks origin for tags, not the stale local checkout', () => {
    const commands = [];
    vi.mocked(execSync).mockImplementation((command) => {
      commands.push(command);
      return notFoundAnywhere(command);
    });
    assertVersionUnreleased('1.2.3');
    expect(commands).toContain(
      'git ls-remote --exit-code origin "refs/tags/v1.2.3"',
    );
    expect(commands.some((c) => c.includes('git tag -l'))).toBe(false);
  });

  it('refuses when ANY published package has shipped the version', () => {
    // Ship the version on one package at a time, middle-list packages
    // included: dropping any of them from PUBLISHED_PACKAGES must fail.
    // 1 パッケージずつその版を公開済みにする（リストの途中のパッケージも含む）。
    // PUBLISHED_PACKAGES のどれかを検査から外したら、このテストが失敗しなければならない。
    for (const pkg of PUBLISHED_PACKAGES) {
      vi.mocked(execSync).mockImplementation((command) => {
        if (command === `npm view ${pkg}@1.2.3 version`) {
          return '1.2.3';
        }
        return notFoundAnywhere(command);
      });
      expect(() => assertVersionUnreleased('1.2.3')).toThrow(/already shipped/);
    }
  });

  // 【補足】タグや GitHub Release だけが存在する場合も拒否し、メッセージに「どこで見つかったか」を入れる。
  it('refuses when the tag already exists on origin', () => {
    vi.mocked(execSync).mockImplementation((command) => {
      if (command.includes('git ls-remote')) {
        return '0123456789abcdef\trefs/tags/v1.2.3';
      }
      return notFoundAnywhere(command);
    });
    expect(() => assertVersionUnreleased('1.2.3')).toThrow(
      refusalMessage('origin tag v1.2.3'),
    );
  });

  it('refuses when the GitHub release already exists', () => {
    vi.mocked(execSync).mockImplementation((command) => {
      if (command.includes('gh release view')) return 'v1.2.3';
      return notFoundAnywhere(command);
    });
    expect(() => assertVersionUnreleased('1.2.3')).toThrow(
      refusalMessage('GitHub release v1.2.3'),
    );
  });

  it('names every shipped package after a partial publish', () => {
    // A retry of a partially published release is refused forever; the
    // refusal must name exactly which packages to complete, which needs
    // the strict scan of every package, not a stop at the first hit.
    // 途中まで公開されたリリースの再試行は永久に拒否される。だから拒否メッセージは
    // どのパッケージを補完すべきかを正確に挙げる必要があり、そのためには最初の一致で止まらず
    // 全パッケージを厳密に走査しなければならない。
    const shipped = [PUBLISHED_PACKAGES[1], PUBLISHED_PACKAGES[7]];
    const commands = [];
    vi.mocked(execSync).mockImplementation((command) => {
      commands.push(command);
      if (shipped.some((pkg) => command === `npm view ${pkg}@1.2.3 version`)) {
        return '1.2.3';
      }
      return notFoundAnywhere(command);
    });
    expect(() => assertVersionUnreleased('1.2.3')).toThrow(
      refusalMessage(shipped.join(', ')),
    );
    expect(commands.filter((c) => c.startsWith('npm view '))).toHaveLength(
      PUBLISHED_PACKAGES.length,
    );
  });

  it('stops probing once the refusal is decided', () => {
    // A shipped version already decides the refusal; running the remaining
    // probes would let a flaky one replace the refusal's recovery
    // guidance with a probe-failure error.
    // 公開済みの版が見つかった時点で拒否は確定している。残りの確認を続けると、
    // 不安定な確認が失敗した場合に、拒否メッセージの復旧手順が「確認失敗」エラーに置き換わってしまう。
    // 【補足】npm パッケージは全件走査するが、その後の ls-remote / gh release view は実行しないことを確認している。
    const commands = [];
    vi.mocked(execSync).mockImplementation((command) => {
      commands.push(command);
      if (command === `npm view ${PUBLISHED_PACKAGES[0]}@1.2.3 version`) {
        return '1.2.3';
      }
      return notFoundAnywhere(command);
    });
    expect(() => assertVersionUnreleased('1.2.3')).toThrow(/already shipped/);
    expect(commands.some((c) => c.includes('ls-remote'))).toBe(false);
    expect(commands.some((c) => c.includes('gh release view'))).toBe(false);
  });

  // 【補足】版が空・非文字列・シェル注入を含む文字列なら、検査をすり抜けず（fail open せず）エラーにする。
  // 版はシェルコマンドに埋め込まれるため、'1.2.3; echo injected' のような値を通すとコマンド注入になりうる。
  it('rejects a missing or non-string version instead of failing open', () => {
    for (const bad of [undefined, '', true, '1.2.3; echo injected']) {
      expect(() => assertVersionUnreleased(bad)).toThrow(/requires a version/);
    }
  });

  // 【補足】npm の確認が E404 以外で失敗したら「未公開」とみなさずエラーにする（fail closed）。
  it('fails closed when an npm probe errors with anything other than E404', () => {
    vi.mocked(execSync).mockImplementation((command) => {
      if (command.includes('npm view')) {
        throw new Error('npm error code ETIMEDOUT');
      }
      return notFoundAnywhere(command);
    });
    expect(() => assertVersionUnreleased('1.2.3')).toThrow(
      /Failed to verify .* on npm/,
    );
  });

  it('keeps the refusal decisive when a probe fails after a shipped hit', () => {
    // A partial publish retried during a registry disruption: the scan
    // hits on a shipped package, then a later probe errors transiently.
    // The refusal is already decided; throwing there would demote the
    // exit-3 refusal to a probe-failure exit and lose the version_refusal
    // marker the workflow keys on to skip the release-failed notification.
    // レジストリ障害中に、途中まで公開済みのリリースを再試行した状況: 走査は公開済みのパッケージに一致し、
    // その後の確認が一時的に失敗する。拒否は既に確定しているので、そこで例外を投げると
    // 終了コード 3 の拒否が「確認失敗」の終了コードに格下げされ、ワークフローがリリース失敗通知を
    // 抑止するために見ている version_refusal マーカーが失われてしまう。
    vi.mocked(execSync).mockImplementation((command) => {
      if (command === `npm view ${PUBLISHED_PACKAGES[0]}@1.2.3 version`) {
        return '1.2.3';
      }
      if (command.includes('npm view')) {
        throw new Error('npm error code ETIMEDOUT');
      }
      return notFoundAnywhere(command);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The runner parses workflow commands from both streams; this CLI emits
    // ::error:: on stdout.
    // ランナー（GitHub Actions）は両方のストリームからワークフローコマンドを解析する。この CLI は ::error:: を stdout に出す。
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertVersionCli('1.2.3')).toBe(3);
    expect(logSpy).toHaveBeenCalledWith(
      `::error::${refusalMessage(PUBLISHED_PACKAGES[0])}`,
    );
  });

  // 【補足】git ls-remote は一致なしで終了コード 2。認証失敗（128）など他の失敗は fail closed。
  it('fails closed when ls-remote errors with anything other than no-match', () => {
    vi.mocked(execSync).mockImplementation((command) => {
      if (command.includes('git ls-remote')) {
        throw Object.assign(new Error('fatal: authentication failed'), {
          status: 128,
        });
      }
      return notFoundAnywhere(command);
    });
    expect(() => assertVersionUnreleased('1.2.3')).toThrow(
      /Failed to verify tag v1\.2\.3 on origin/,
    );
  });

  it('fails closed when gh release view errors with anything other than not-found', () => {
    vi.mocked(execSync).mockImplementation((command) => {
      if (command.includes('gh release view')) {
        throw new Error('gh: To use GitHub CLI in automation, set GH_TOKEN.');
      }
      return notFoundAnywhere(command);
    });
    expect(() => assertVersionUnreleased('1.2.3')).toThrow(
      /Failed to verify release v1\.2\.3 on GitHub/,
    );
  });

  // 【補足】ここから runAssertVersionCli() の終了コード契約。ワークフロー（run-release-step.sh 等）が分岐に使う:
  //   0 = 未公開で続行可、2 = 確認失敗（一時障害の可能性があり再試行対象）、
  //   3 = 公開済みのため正当に拒否（失敗通知は出さない）、4 = 入力不正（再試行しても直らない）。
  // GitHub Actions の ::error:: アノテーションを console.log（stdout）に出すことも確認している。
  it('guard CLI: exits 3 (benign refusal) when the version has shipped', () => {
    // Exit 3 is the marker the release workflow uses to keep this
    // decisive, benign refusal out of the release-failed notification.
    // 終了コード 3 は、リリースワークフローがこの確定的で無害な拒否を
    // リリース失敗通知の対象から外すために使う目印。
    vi.mocked(execSync).mockImplementation((command) => {
      if (command.includes('npm view')) return '1.2.3';
      return notFoundAnywhere(command);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertVersionCli('1.2.3')).toBe(3);
    expect(logSpy).toHaveBeenCalledWith(
      `::error::${refusalMessage(PUBLISHED_PACKAGES.join(', '))}`,
    );
  });

  it('guard CLI: exits 2 (not the refusal marker) when a probe fails', () => {
    vi.mocked(execSync).mockImplementation((command) => {
      if (command.includes('npm view')) {
        throw new Error('npm error code ETIMEDOUT');
      }
      return notFoundAnywhere(command);
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertVersionCli('1.2.3')).toBe(2);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('::error::Failed to verify'),
    );
  });

  it('guard CLI: exits 4 (permanent, not retried) on a malformed version', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // 4, not 2: run-release-step.sh retries exit 2 three times as a
    // transient probe failure, and a malformed version never becomes valid.
    // 2 ではなく 4 にする理由: run-release-step.sh は終了コード 2 を一時的な確認失敗として 3 回再試行するが、
    // 不正な版は何度試しても正しくならないため。
    expect(runAssertVersionCli('')).toBe(4);
    expect(logSpy).toHaveBeenCalledWith(
      '::error::assert-unreleased requires a version in release format, e.g. --assert-unreleased=1.2.3',
    );
  });

  it('guard CLI: exits 0 when the version has not shipped', () => {
    vi.mocked(execSync).mockImplementation(notFoundAnywhere);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertVersionCli('1.2.3')).toBe(0);
    expect(logSpy).not.toHaveBeenCalled();
  });
});

// 【補足】runAssertChannelResumableCli(version, tag): 途中で失敗したリリースを再開（resume）してよいかの判定。
// 再開すると全パッケージの dist-tag（latest 等）を version に付け直すので、どれか 1 つでも既に
// version より新しい版を指していれば、付け直しで dist-tag が「巻き戻る」。それを防ぐのが目的。
// 終了コード: 0=再開可、1=拒否、2=確認失敗（再試行可）、4=入力不正。
// semver ライブラリに依存せず自前で比較しているため、比較規則（数値比較、安定版 > プレリリース等）も検証する。
describe('runAssertChannelResumableCli', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】全パッケージの dist-tag が同じ value を返す execSync の偽実装を作る（関数を返す関数＝カリー化）。
  const tagsAll = (value) => (command) => {
    if (command.includes('npm view')) return `${value}\n`;
    throw new Error(`unexpected command: ${command}`);
  };

  it('resumes when every published package is at or behind the version', () => {
    // The v0.28.2 shape: the CLI publishes last, so a partial release left
    // latest on the previous version; resuming moves it forward.
    // v0.28.2 のときの状況: CLI は最後に公開されるので、途中で止まったリリースでは
    // latest が前の版のまま残る。再開すればそれが前に進む。
    vi.mocked(execSync).mockImplementation(tagsAll('1.2.2'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertChannelResumableCli('1.2.3', 'latest')).toBe(0);
    expect(logSpy).not.toHaveBeenCalled();
    for (const pkg of PUBLISHED_PACKAGES) {
      expect(execSync).toHaveBeenCalledWith(`npm view ${pkg} dist-tags.latest`);
    }
  });

  it('refuses when any workspace package is ahead even if the CLI is behind', () => {
    // Two partial releases: 1.2.3 shipped only A, then 1.2.4 shipped A and B
    // before both died ahead of the CLI. pnpm would skip A but re-point B's
    // tag back to 1.2.3 — the CLI's own tag cannot speak for B.
    // 2 回の途中失敗: 1.2.3 は A だけを公開、その後 1.2.4 は A と B を公開したが、どちらも CLI より先に止まった。
    // pnpm は A をスキップするが、B のタグを 1.2.3 に付け直して巻き戻してしまう。CLI 自身のタグでは B の状態は分からない。
    // 【補足】だから CLI だけでなく全パッケージの dist-tag を個別に確認する。
    vi.mocked(execSync).mockImplementation((command) => {
      if (command === `npm view ${PUBLISHED_PACKAGES[1]} dist-tags.latest`) {
        return '1.2.4\n';
      }
      if (command.includes('npm view')) return '1.2.2\n';
      throw new Error(`unexpected command: ${command}`);
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertChannelResumableCli('1.2.3', 'latest')).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      `::error::npm latest for ${PUBLISHED_PACKAGES[1]} is 1.2.4, past 1.2.3. Resuming would regress the dist-tag.`,
    );
  });

  // 【補足】一度も公開されていないパッケージ（E404）は巻き戻りの心配が無いので再開可とする。
  it('treats a never-published package (E404) as safe to publish', () => {
    vi.mocked(execSync).mockImplementation((command) => {
      if (command === `npm view ${PUBLISHED_PACKAGES[1]} dist-tags.latest`) {
        throw new Error('npm error code E404');
      }
      if (command.includes('npm view')) return '1.2.3\n';
      throw new Error(`unexpected command: ${command}`);
    });
    expect(runAssertChannelResumableCli('1.2.3', 'latest')).toBe(0);
  });

  // 【補足】確認自体の失敗は再試行可能な終了コード 2。dist-tag の値が版として解釈できなければ拒否（1）。
  it('fails closed with the retryable exit when a probe errors', () => {
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error('npm error code ECONNRESET');
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertChannelResumableCli('1.2.3', 'latest')).toBe(2);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('::error::Failed to verify'),
    );
  });

  it('refuses a garbage channel value instead of treating it as absent', () => {
    vi.mocked(execSync).mockImplementation(tagsAll('not-a-version'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertChannelResumableCli('1.2.3', 'latest')).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Cannot compare npm latest'),
    );
  });

  // 【補足】preview.10 は preview.2 より新しい（文字列比較だと逆になる）ことを確認する。
  it('orders preview channels by semver precedence', () => {
    vi.mocked(execSync).mockImplementation(tagsAll('1.2.3-preview.10'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertChannelResumableCli('1.2.3-preview.2', 'preview')).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('is 1.2.3-preview.10, past 1.2.3-preview.2'),
    );
    vi.mocked(execSync).mockImplementation(tagsAll('1.2.3-preview.2'));
    expect(runAssertChannelResumableCli('1.2.3-preview.10', 'preview')).toBe(0);
  });

  it('compares core numbers numerically and ranks a stable above its prereleases', () => {
    // The guard compares without an external dependency, so the two rules
    // a string compare gets wrong are pinned here: 1.10.0 is ahead of
    // 1.9.0, and a shipped stable outranks any prerelease of that version.
    // このガードは外部依存なしで比較するので、文字列比較だと間違える 2 つの規則をここで固定する:
    // 1.10.0 は 1.9.0 より新しい。公開済みの安定版は、同じ版のどのプレリリースよりも上位。
    vi.mocked(execSync).mockImplementation(tagsAll('1.10.0'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertChannelResumableCli('1.9.0', 'latest')).toBe(1);
    vi.mocked(execSync).mockImplementation(tagsAll('1.2.3'));
    expect(runAssertChannelResumableCli('1.2.3-preview.2', 'preview')).toBe(1);
    vi.mocked(execSync).mockImplementation(tagsAll('1.2.3-preview.2'));
    expect(runAssertChannelResumableCli('1.2.3', 'latest')).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('is 1.2.3, past 1.2.3-preview.2'),
    );
  });

  it('resumes an equal nightly but refuses a different same-day nightly', () => {
    // Same-date nightlies end in unordered short SHAs: semver cannot prove
    // which published first, so an unequal suffix refuses conservatively.
    // 同じ日付の nightly は末尾が順序の無い短縮 SHA なので、semver ではどちらが先に公開されたか証明できない。
    // そのため末尾が異なれば保守的に拒否する。
    vi.mocked(execSync).mockImplementation(
      tagsAll('1.2.3-nightly.20261121.abc1234'),
    );
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(
      runAssertChannelResumableCli('1.2.3-nightly.20261121.abc1234', 'nightly'),
    ).toBe(0);
    expect(
      runAssertChannelResumableCli('1.2.3-nightly.20261121.fedcba9', 'nightly'),
    ).toBe(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('short SHAs cannot prove publish order'),
    );
  });

  // 【補足】不正な入力（空の版、シェル注入を含むタグ名）では npm コマンドを一切実行せずに終了コード 4。
  it('exits 4 on malformed version or tag input', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(runAssertChannelResumableCli('', 'latest')).toBe(4);
    expect(runAssertChannelResumableCli('1.2.3', 'latest; rm')).toBe(4);
    expect(logSpy).toHaveBeenCalledWith(
      '::error::assert-channel-resumable requires a release version and a plain dist-tag, e.g. --version=1.2.3 --tag=latest',
    );
    expect(execSync).not.toHaveBeenCalled();
  });
});
