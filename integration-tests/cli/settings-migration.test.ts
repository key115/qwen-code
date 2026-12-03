/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ファイル（.qwen/settings.json）のバージョン移行チェーン
// （V1→V2→V3→V4）を、実際にビルドした CLI を起動して end-to-end で検証する統合テスト。
// 移行ロジック本体は packages/cli/src/config/migration/（versions/v1-to-v2.ts など）にあり、
// packages/cli/src/config/settings.ts の loadSettings() から MigrationScheduler 経由で呼ばれる。
// 各テストは「古い形式の settings.json を書き込む → CLI を起動 → 書き戻されたファイルを検証」の流れ。
// 入力フィクスチャは integration-tests/fixtures/settings-migration/workspaces.json にまとめてある。
// TestRig（integration-tests/test-helper.ts）は一時ディレクトリの作成・CLI 実行・後片付けを担うヘルパー。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TestRig } from '../test-helper.js';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Import settings fixtures from unified workspace file
// 統合された workspaces ファイルから設定フィクスチャをインポートする。
// 【補足】`with { type: 'json' }` は ESM の import 属性（import attributes）構文で、JSON を
// モジュールとして読み込むことを明示する（Java の resource 読み込みと違い、ビルド時に解決される）。
import workspacesSettings from '../fixtures/settings-migration/workspaces.json' with { type: 'json' };

const {
  v1Settings,
  v1ComplexSettings,
  v1ArrayAndNullSettings,
  v1ParentCollisionSettings,
  v1VersionStringSettings,
  v2Settings,
  v2MinimalSettings,
  v2BooleanStringSettings,
  v2PreexistingEnableSettings,
  v3LegacyDisableSettings,
  v999FutureVersionSettings,
  v3GitCoAuthorBooleanSettings,
} = workspacesSettings;

// Keep in sync with SETTINGS_VERSION in packages/cli/src/config/settings.ts.
// packages/cli/src/config/settings.ts の SETTINGS_VERSION と常に一致させること。
// 【補足】移行後の $version はこの値になることを各テストで期待している。
const CURRENT_SETTINGS_VERSION = 4;

/**
 * Integration tests for settings migration chain.
 *
 * These tests verify that:
 * 1. V1 settings are automatically migrated to current settings on CLI startup
 * 2. V2 settings are automatically migrated to current settings on CLI startup
 * 3. V3 settings are automatically migrated to current settings on CLI startup
 * 4. Migration is idempotent (running multiple times produces same result)
 *
 * 日本語
 * 設定移行チェーンの統合テスト。
 *
 * これらのテストは次を検証する:
 * 1. V1 設定が CLI 起動時に自動で現行形式へ移行される
 * 2. V2 設定が CLI 起動時に自動で現行形式へ移行される
 * 3. V3 設定が CLI 起動時に自動で現行形式へ移行される
 * 4. 移行は冪等（idempotent）である（何度実行しても同じ結果になる）
 */
describe('settings-migration', () => {
  let rig: TestRig;

  // 【補足】テストごとに新しい TestRig を作り、afterEach で一時ディレクトリを削除して
  // テスト間で設定ファイルの状態が漏れないようにしている。
  beforeEach(() => {
    rig = new TestRig();
  });

  afterEach(async () => {
    await rig.cleanup();
  });

  /**
   * Helper to write settings file for an existing test rig.
   * This overwrites the settings file created by rig.setup().
   *
   * 日本語
   * 既存の TestRig 用に設定ファイルを書き込むヘルパー。
   * rig.setup() が作成した settings.json を上書きする。
   * 【補足】testDir は TestRig 上で `string | null` 型のため、`as unknown as { testDir: string }` で
   * null を除いた型として扱っている（TypeScript の二段キャスト。Java のキャストより緩く、実行時チェックはない）。
   */
  const overwriteSettingsFile = (
    testRig: TestRig,
    settings: Record<string, unknown>,
  ) => {
    const qwenDir = join(
      (testRig as unknown as { testDir: string }).testDir,
      '.qwen',
    );
    writeFileSync(
      join(qwenDir, 'settings.json'),
      JSON.stringify(settings, null, 2),
    );
  };

  /**
   * Helper to read settings file from the test directory
   *
   * 日本語
   * テストディレクトリから設定ファイルを読み込むヘルパー
   */
  const readSettingsFile = (testRig: TestRig): Record<string, unknown> => {
    const qwenDir = join(
      (testRig as unknown as { testDir: string }).testDir,
      '.qwen',
    );
    const content = readFileSync(join(qwenDir, 'settings.json'), 'utf-8');
    return JSON.parse(content) as Record<string, unknown>;
  };

  describe('V1 settings migration', () => {
    it('should migrate V1 settings forward through the chain on CLI startup', async () => {
      await rig.setup('v1-to-v3-migration');

      // Write V1 settings directly (overwrites the one created by setup)
      // V1 設定を直接書き込む（setup が作成したものを上書きする）
      overwriteSettingsFile(rig, v1Settings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls.
      // `--help` is intentionally side-effect-free and does not load settings.
      // 日本語
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する。
      // `--help` は意図的に副作用がなく、設定を読み込まないため使えない。
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail, we just need the settings file to be processed
        // 失敗しても構わない（設定ファイルが読み込まれ移行処理が走りさえすればよい）
      }

      // Read migrated settings
      // 移行後の設定を読み込む
      const migratedSettings = readSettingsFile(rig);

      expect(migratedSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      expect(migratedSettings['ui']).toEqual({
        theme: 'dark',
        hideTips: false,
        accessibility: {
          enableLoadingPhrases: false,
        },
      });
      expect(migratedSettings['model']).toEqual({ name: 'gemini' });
      expect(migratedSettings['tools']).toEqual({ autoAccept: true });
      expect(migratedSettings['general']).toEqual({
        vimMode: true,
        checkpointing: true,
        enableAutoUpdate: false,
      });
      expect(migratedSettings['mcpServers']).toEqual({
        fetch: {
          command: 'node',
          args: ['fetch-server.js'],
        },
      });
      // Custom user settings should be preserved
      // ユーザー独自の設定は保持されるべき
      expect(migratedSettings['customUserSetting']).toBe('preserved-value');
    });

    it('should handle V1 settings with arrays and null values', async () => {
      await rig.setup('v1-array-and-null-migration');

      // Use fixture with arrays, null values, and string booleans
      // 配列・null 値・文字列のブール値を含むフィクスチャを使う
      overwriteSettingsFile(rig, v1ArrayAndNullSettings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      // Read migrated settings
      // 移行後の設定を読み込む
      const migratedSettings = readSettingsFile(rig);

      // Expected output based on stable test output
      // 安定したテスト出力に基づく期待値
      expect(migratedSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      expect(migratedSettings['tools']).toEqual({ autoAccept: false });
      expect(migratedSettings['context']).toEqual({ includeDirectories: [] });
      expect(migratedSettings['model']).toEqual({ name: ['gemini', 'claude'] });
      expect(migratedSettings['ui']).toEqual({ theme: null });
      expect(migratedSettings['customArray']).toEqual([{ key: 1 }]);
    });

    it('should handle V1 settings with parent key collision', async () => {
      await rig.setup('v1-parent-collision-migration');

      // Use fixture where V1 flat keys (ui, general) conflict with V2/V3 nested structure
      // V1 のフラットなキー（ui, general）が V2/V3 の入れ子構造と衝突するフィクスチャを使う
      overwriteSettingsFile(rig, v1ParentCollisionSettings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      // Read migrated settings
      // 移行後の設定を読み込む
      const migratedSettings = readSettingsFile(rig);

      expect(migratedSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      // Legacy string values for ui/general should be preserved as-is (user data)
      // ui/general の旧来の文字列値は（ユーザーデータとして）そのまま保持されるべき
      expect(migratedSettings['ui']).toBe('legacy-ui-string');
      expect(migratedSettings['general']).toBe('legacy-general-string');
      // Custom nested objects should be preserved
      // ユーザー独自の入れ子オブジェクトは保持されるべき
      expect(migratedSettings['notes']).toEqual({
        fromUser: 'preserve-custom',
      });
    });

    it('should handle V1 settings with string version and string booleans', async () => {
      await rig.setup('v1-string-version-migration');

      // Use fixture with $version as string and string boolean values
      // $version が文字列で、ブール値も文字列になっているフィクスチャを使う
      // 【補足】フィクスチャは $version: "2"（文字列）だが中身は V1 のフラット形式。文字列の版数は
      // 数値として扱われず V1 相当として移行される、という挙動を確認している。
      overwriteSettingsFile(rig, v1VersionStringSettings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      // Read migrated settings
      // 移行後の設定を読み込む
      const migratedSettings = readSettingsFile(rig);

      // Expected output based on stable test output
      // 安定したテスト出力に基づく期待値
      expect(migratedSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      expect(migratedSettings['model']).toEqual({ name: 'qwen-plus' });
      expect(migratedSettings['ui']).toEqual({
        hideWindowTitle: true,
        theme: 'light',
      });
      // String "false" for disableAutoUpdate is treated as truthy (non-empty string)
      // So enableAutoUpdate = !truthy = false, but output shows true
      // This suggests string "false" is parsed as boolean false
      // 日本語
      // disableAutoUpdate の文字列 "false" は（空でない文字列なので）truthy と扱われるはずで、
      // その場合 enableAutoUpdate = !truthy = false になるが、実際の出力は true である。
      // つまり文字列 "false" はブール値 false として解釈されていると考えられる。
      expect(
        (migratedSettings['general'] as Record<string, unknown>)?.[
          'enableAutoUpdate'
        ],
      ).toBe(true);
      // Custom sections should be preserved
      // ユーザー独自のセクションは保持されるべき
      expect(migratedSettings['customSection']).toEqual({ keepMe: true });
    });
  });

  describe('V2 settings migration', () => {
    it('should migrate V2 settings forward through the chain on CLI startup', async () => {
      await rig.setup('v2-to-v3-migration');

      // Write V2 settings directly (overwrites the one created by setup)
      // V2 設定を直接書き込む（setup が作成したものを上書きする）
      overwriteSettingsFile(rig, v2Settings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      // Read migrated settings
      // 移行後の設定を読み込む
      const migratedSettings = readSettingsFile(rig);

      expect(migratedSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);

      // Verify disable* -> enable* conversion with inversion
      // disable* → enable* への変換（値の反転を伴う）を検証する
      expect(
        (
          (migratedSettings['ui'] as Record<string, unknown>)?.[
            'accessibility'
          ] as Record<string, unknown>
        )?.['enableLoadingPhrases'],
      ).toBe(true);
      expect(
        (migratedSettings['general'] as Record<string, unknown>)?.[
          'enableAutoUpdate'
        ],
      ).toBe(true);
      expect(
        (
          (migratedSettings['context'] as Record<string, unknown>)?.[
            'fileFiltering'
          ] as Record<string, unknown>
        )?.['enableFuzzySearch'],
      ).toBe(false);

      // Verify old disable* keys are removed
      // 旧 disable* キーが削除されていることを検証する
      expect(
        (migratedSettings['general'] as Record<string, unknown>)?.[
          'disableAutoUpdate'
        ],
      ).toBeUndefined();
      expect(
        (migratedSettings['general'] as Record<string, unknown>)?.[
          'disableUpdateNag'
        ],
      ).toBeUndefined();
      expect(
        (
          (migratedSettings['ui'] as Record<string, unknown>)?.[
            'accessibility'
          ] as Record<string, unknown>
        )?.['disableLoadingPhrases'],
      ).toBeUndefined();
      expect(
        (
          (migratedSettings['context'] as Record<string, unknown>)?.[
            'fileFiltering'
          ] as Record<string, unknown>
        )?.['disableFuzzySearch'],
      ).toBeUndefined();
    });

    it('should handle V2 settings without any disable* keys', async () => {
      await rig.setup('v2-clean-migration');

      // Use minimal V2 fixture and add ui/model settings without disable* keys
      // 最小構成の V2 フィクスチャに、disable* キーを含まない ui/model 設定を追加して使う
      const cleanV2Settings = {
        ...v2MinimalSettings,
        ui: {
          theme: 'dark',
        },
        model: {
          name: 'gemini',
        },
      };

      overwriteSettingsFile(rig, cleanV2Settings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      // Read migrated settings
      // 移行後の設定を読み込む
      const migratedSettings = readSettingsFile(rig);

      expect(migratedSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      // Other settings should remain unchanged
      // その他の設定は変更されないべき
      expect(migratedSettings['ui']).toEqual({ theme: 'dark' });
      expect(migratedSettings['model']).toEqual({ name: 'gemini' });
    });

    it('should normalize legacy numeric version with no migratable keys to current version', async () => {
      await rig.setup('legacy-version-normalization');

      // Use v1Settings fixture as base but with only custom key
      // v1Settings フィクスチャをベースにするが、独自キーのみを持たせる
      // 【補足】【注意: 実装との差異】実際には v1Settings は使っておらず、下のリテラルを直接定義している。
      const legacyVersionWithoutMigratableKeys = {
        $version: 1,
        customOnlyKey: 'value',
      };

      overwriteSettingsFile(rig, legacyVersionWithoutMigratableKeys);

      // Run CLI with `mcp list` to trigger settings load/write path
      // `mcp list` で CLI を実行し、設定の読み込み／書き込み経路を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      const migratedSettings = readSettingsFile(rig);

      // Version metadata should still be normalized to current version
      // 移行対象キーが無くても、バージョンのメタデータは現行バージョンへ正規化されるべき
      expect(migratedSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      // Existing user content should be preserved
      // 既存のユーザー内容は保持されるべき
      expect(migratedSettings['customOnlyKey']).toBe('value');
    });

    it('should coerce valid string booleans and remove invalid deprecated keys while bumping V2 forward through the chain', async () => {
      await rig.setup('v2-non-boolean-disable-values-migration');

      // Cover both coercible string booleans and invalid non-boolean values:
      // - "TRUE"/"false" should be coerced and migrated
      // - invalid values should have deprecated disable* keys removed
      // 日本語
      // 変換可能な文字列ブール値と、無効な非ブール値の両方をカバーする:
      // - "TRUE"/"false" は変換（coerce）されたうえで移行されるべき
      // - 無効な値の場合は、非推奨の disable* キーが削除されるべき
      const mixedNonBooleanDisableSettings = {
        ...v2BooleanStringSettings,
        ui: {
          accessibility: {
            disableLoadingPhrases: 'yes',
          },
        },
        context: {
          fileFiltering: {
            disableFuzzySearch: null,
          },
        },
        model: {
          generationConfig: {
            disableCacheControl: [1],
          },
        },
      };
      overwriteSettingsFile(rig, mixedNonBooleanDisableSettings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      // Read migrated settings
      // 移行後の設定を読み込む
      const migratedSettings = readSettingsFile(rig);

      // Coercible strings are migrated; invalid disable* values are removed.
      // 変換可能な文字列は移行され、無効な disable* 値は削除される。
      // 【補足】無効値の場合は対応する enable* キーも生成されない（下の toBeUndefined で確認）。
      expect(migratedSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      expect(migratedSettings['general']).toEqual({
        enableAutoUpdate: false,
      });
      expect(
        (
          (migratedSettings['ui'] as Record<string, unknown>)?.[
            'accessibility'
          ] as Record<string, unknown>
        )?.['disableLoadingPhrases'],
      ).toBeUndefined();
      expect(
        (
          (migratedSettings['ui'] as Record<string, unknown>)?.[
            'accessibility'
          ] as Record<string, unknown>
        )?.['enableLoadingPhrases'],
      ).toBeUndefined();
      expect(
        (
          (migratedSettings['context'] as Record<string, unknown>)?.[
            'fileFiltering'
          ] as Record<string, unknown>
        )?.['disableFuzzySearch'],
      ).toBeUndefined();
      expect(
        (
          (migratedSettings['context'] as Record<string, unknown>)?.[
            'fileFiltering'
          ] as Record<string, unknown>
        )?.['enableFuzzySearch'],
      ).toBeUndefined();
      expect(
        (
          (migratedSettings['model'] as Record<string, unknown>)?.[
            'generationConfig'
          ] as Record<string, unknown>
        )?.['disableCacheControl'],
      ).toBeUndefined();
      expect(
        (
          (migratedSettings['model'] as Record<string, unknown>)?.[
            'generationConfig'
          ] as Record<string, unknown>
        )?.['enableCacheControl'],
      ).toBeUndefined();
    });

    it('should handle V2 settings with preexisting enable* keys', async () => {
      await rig.setup('v2-preexisting-enable-migration');

      // Use fixture with both disable* and enable* keys
      // disable* と enable* の両方のキーを持つフィクスチャを使う
      overwriteSettingsFile(rig, v2PreexistingEnableSettings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      // Read migrated settings
      // 移行後の設定を読み込む
      const migratedSettings = readSettingsFile(rig);

      // Expected output based on stable test output
      // 安定したテスト出力に基づく期待値
      expect(migratedSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      // Migration converts disable* to enable* by inverting the value
      // disableAutoUpdate: false -> enableAutoUpdate: true (inverted)
      // But disableUpdateNag: true may affect the consolidation
      // 日本語
      // 移行処理は disable* の値を反転して enable* に変換する
      // disableAutoUpdate: false -> enableAutoUpdate: true（値を反転する）
      // ただし disableUpdateNag: true が統合結果に影響しうる
      // 【補足】期待値が false なのは、disableUpdateNag: true が「更新を抑止する」側に統合されるため。
      expect(
        (migratedSettings['general'] as Record<string, unknown>)?.[
          'enableAutoUpdate'
        ],
      ).toBe(false);
      // disableLoadingPhrases: true -> enableLoadingPhrases: false (inverted)
      // disableLoadingPhrases: true -> enableLoadingPhrases: false（値を反転する）
      // 【補足】フィクスチャ側の enable* の既存値より、disable* の反転値が優先されることを確認している。
      expect(
        (
          (migratedSettings['ui'] as Record<string, unknown>)?.[
            'accessibility'
          ] as Record<string, unknown>
        )?.['enableLoadingPhrases'],
      ).toBe(false);
      // disableFuzzySearch: false -> enableFuzzySearch: true (inverted)
      // disableFuzzySearch: false -> enableFuzzySearch: true（値を反転する）
      expect(
        (
          (migratedSettings['context'] as Record<string, unknown>)?.[
            'fileFiltering'
          ] as Record<string, unknown>
        )?.['enableFuzzySearch'],
      ).toBe(true);
      // disableCacheControl: true -> enableCacheControl: false (inverted)
      // disableCacheControl: true -> enableCacheControl: false（値を反転する）
      expect(
        (
          (migratedSettings['model'] as Record<string, unknown>)?.[
            'generationConfig'
          ] as Record<string, unknown>
        )?.['enableCacheControl'],
      ).toBe(false);
      // Old disable* keys should be removed
      // 旧 disable* キーは削除されるべき
      expect(
        (migratedSettings['general'] as Record<string, unknown>)?.[
          'disableAutoUpdate'
        ],
      ).toBeUndefined();
      expect(
        (migratedSettings['general'] as Record<string, unknown>)?.[
          'disableUpdateNag'
        ],
      ).toBeUndefined();
    });
  });

  describe('V3 settings handling', () => {
    it('should handle V3 settings with legacy disable* keys', async () => {
      await rig.setup('v3-legacy-disable-keys');

      // Use fixture with V3 format but still has legacy disable* keys
      // V3 形式だが旧来の disable* キーがまだ残っているフィクスチャを使う
      overwriteSettingsFile(rig, v3LegacyDisableSettings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      // Read settings
      // 設定を読み込む
      const finalSettings = readSettingsFile(rig);

      // V3 → V4 migration bumps the version; V3→V4 only touches
      // general.gitCoAuthor, so unrelated legacy disable* keys remain as-is
      // (V2→V3 ran on original V3 load, not re-applied here).
      // 日本語
      // V3 → V4 の移行でバージョンは上がる。V3→V4 は general.gitCoAuthor にしか触れないため、
      // 無関係な旧 disable* キーはそのまま残る（V2→V3 は元の V3 読み込み時に実行済みで、ここでは再適用されない）。
      expect(finalSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      expect(
        (finalSettings['general'] as Record<string, unknown>)?.[
          'disableAutoUpdate'
        ],
      ).toBe(true);
      expect(
        (
          (finalSettings['ui'] as Record<string, unknown>)?.[
            'accessibility'
          ] as Record<string, unknown>
        )?.['disableLoadingPhrases'],
      ).toBe(false);
      // Existing enable* keys should be preserved
      // 既存の enable* キーは保持されるべき
      expect(
        (finalSettings['general'] as Record<string, unknown>)?.[
          'enableAutoUpdate'
        ],
      ).toBe(false);
      expect(
        (
          (finalSettings['ui'] as Record<string, unknown>)?.[
            'accessibility'
          ] as Record<string, unknown>
        )?.['enableLoadingPhrases'],
      ).toBe(true);
      // Custom settings should be preserved
      // ユーザー独自の設定は保持されるべき
      expect(finalSettings['custom']).toEqual({
        note: 'should remain unchanged in v3',
      });
    });

    // V3 used to allow `general.gitCoAuthor: <boolean>`. The V3→V4
    // migration must expand that boolean into the new
    // `{ commit, pr }` object shape so the user's stored opt-out
    // doesn't get silently overwritten by the schema defaults
    // (which default both sub-toggles to `true`) on the next save.
    // The unit test in `v3-to-v4.test.ts` already pins the
    // migration body, but without an end-to-end fixture the real
    // CLI load → migrate → write path could regress without
    // this suite noticing.
    //
    // 日本語
    // V3 では `general.gitCoAuthor: <boolean>` が許されていた。V3→V4 の移行は、
    // 次回保存時にユーザーが保存したオプトアウトがスキーマのデフォルト値（両サブトグルとも `true`）で
    // 黙って上書きされないよう、このブール値を新しい `{ commit, pr }` オブジェクト形式に展開しなければならない。
    // 移行本体は `v3-to-v4.test.ts` の単体テストで既に固定されているが、end-to-end のフィクスチャが無いと、
    // 実際の CLI の「読み込み → 移行 → 書き込み」経路が退行してもこのスイートでは気づけない。
    it('should expand legacy boolean general.gitCoAuthor: false through V3 → V4', async () => {
      await rig.setup('v3-gitcoauthor-boolean');

      overwriteSettingsFile(rig, v3GitCoAuthorBooleanSettings);

      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      const finalSettings = readSettingsFile(rig);

      expect(finalSettings['$version']).toBe(CURRENT_SETTINGS_VERSION);
      expect(
        (finalSettings['general'] as Record<string, unknown>)?.['gitCoAuthor'],
      ).toEqual({ commit: false, pr: false });
      // Sibling general.* keys must survive the migration unchanged.
      // 兄弟の general.* キーは移行後も変更されずに残るべき。
      expect(
        (finalSettings['general'] as Record<string, unknown>)?.[
          'disableAutoUpdate'
        ],
      ).toBe(true);
      // And so must unrelated top-level sections.
      // 無関係なトップレベルのセクションも同様。
      expect(finalSettings['custom']).toEqual({
        note: 'preserve me through v3->v4',
      });
    });
  });

  describe('Future version settings handling', () => {
    it('should not modify future version settings', async () => {
      await rig.setup('v999-future-version');

      // Use fixture with future version ($version: 999)
      // 将来バージョン（$version: 999）のフィクスチャを使う
      // 【補足】CLI が知らない新しいバージョンの設定を古い CLI が壊さない（ダウングレード耐性）ことの確認。
      overwriteSettingsFile(rig, v999FutureVersionSettings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      // Read settings
      // 設定を読み込む
      const finalSettings = readSettingsFile(rig);

      // Future version should remain unchanged
      // 将来バージョンは変更されないべき
      expect(finalSettings['$version']).toBe(999);
      expect(finalSettings['theme']).toBe('dark');
      expect(finalSettings['model']).toBe('future-model');
      expect(finalSettings['experimentalFlag']).toEqual({ enabled: true });
      // disableAutoUpdate should remain as-is since migration doesn't apply
      // 移行が適用されないので、disableAutoUpdate はそのまま残るべき
      expect(finalSettings['disableAutoUpdate']).toBe(true);
    });
  });

  describe('Migration idempotency', () => {
    it('should produce consistent results when run multiple times on V1 settings', async () => {
      await rig.setup('v1-idempotency');

      overwriteSettingsFile(rig, v1Settings);

      // Run CLI multiple times with `mcp list`
      // `mcp list` で CLI を複数回実行する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }
      const firstRunSettings = readSettingsFile(rig);

      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }
      const secondRunSettings = readSettingsFile(rig);

      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }
      const thirdRunSettings = readSettingsFile(rig);

      // All runs should produce identical results
      // すべての実行結果が同一であるべき（冪等性の確認）
      expect(secondRunSettings).toEqual(firstRunSettings);
      expect(thirdRunSettings).toEqual(firstRunSettings);
    });
  });

  describe('Complex migration scenarios', () => {
    it('should preserve custom user settings during full migration chain', async () => {
      await rig.setup('preserve-custom-settings');

      // Use v1ComplexSettings fixture which has custom user settings
      // ユーザー独自の設定を含む v1ComplexSettings フィクスチャを使う
      overwriteSettingsFile(rig, v1ComplexSettings);

      // Run CLI with `mcp list` to trigger loadSettings() + migration without API calls
      // `mcp list` で CLI を実行し、API 呼び出しなしで loadSettings() と移行処理を起動する
      try {
        await rig.runCommand(['mcp', 'list']);
      } catch {
        // Expected to potentially fail
        // 失敗しても構わない
      }

      // Read migrated settings
      // 移行後の設定を読み込む
      const migratedSettings = readSettingsFile(rig);

      // Custom keys should be preserved (v1ComplexSettings has 'custom-value' and { nested: true, items: [1, 2, 3] })
      // 独自キーは保持されるべき（v1ComplexSettings は 'custom-value' と { nested: true, items: [1, 2, 3] } を持つ）
      expect(migratedSettings['myCustomKey']).toBe('custom-value');
      expect(migratedSettings['anotherCustomSetting']).toEqual({
        nested: true,
        items: [1, 2, 3],
      });
    });
  });
});
