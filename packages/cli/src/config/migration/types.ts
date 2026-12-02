/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Interface that all settings migrations must implement.
 * Each migration handles a single version transition (N → N+1).
 *
 * 日本語
 * すべての設定移行処理が実装するインターフェース。
 * それぞれが 1 バージョン分（N → N+1）を処理する。
 */
export interface SettingsMigration {
  /** Source version number （移行元のバージョン番号。） */
  readonly fromVersion: number;

  /** Target version number （移行先のバージョン番号。） */
  readonly toVersion: number;

  /**
   * Determines whether this migration should be applied to the given settings.
   * The migration inspects the settings object to detect its current version
   * and returns true if this migration is applicable.
   *
   *
   * 日本語
   * 指定した設定にこの移行を適用するか判断する。
   * 設定オブジェクトを調べて現在のバージョンを特定し、適用できるなら true を返す。
   * @param settings - The current settings object
   *
   * 現在の設定オブジェクト
   * @returns true if this migration should be applied, false otherwise
   *
   * 移行を適用するなら true、適用しないなら false。
   */
  shouldMigrate(settings: unknown): boolean;

  /**
   * Executes the migration transformation.
   * This should be a pure function that does not modify the input object.
   *
   *
   * 日本語
   * 移行による変換を実行する。入力オブジェクトを変更しない純粋関数でなければならない。
   * @param settings - The current settings object of version N
   *
   * バージョン N の設定オブジェクト
   * @param scope - The scope of settings being migrated
   *
   * 移行対象の設定スコープ
   * @returns The migrated settings object of version N+1 with optional warnings
   *
   * バージョン N+1 に移行した設定オブジェクト。警告を含む場合がある。
   * @throws Error if the migration fails
   *
   * 移行に失敗すると Error を投げる。
   */
  migrate(
    settings: unknown,
    scope: string,
  ): { settings: unknown; warnings: string[] };
}

/**
 * Result of a migration execution by MigrationScheduler.
 *
 * 日本語
 * MigrationScheduler が返す移行の実行結果。
 */
export interface MigrationResult {
  /** The final settings object after all applicable migrations （適用可能なすべての移行が終わった後の設定オブジェクト。） */
  settings: unknown;

  /** The final version number after migrations （移行後の最終バージョン番号。） */
  finalVersion: number;

  /** List of migrations that were executed （実行した移行の一覧。） */
  executedMigrations: Array<{ fromVersion: number; toVersion: number }>;

  /** List of warning messages generated during migration （移行中に発生した警告メッセージの一覧。） */
  warnings: string[];
}
