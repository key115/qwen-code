/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { V3ToV4Migration } from './v3-to-v4.js';

// 【補足】このファイルの役割: V3 → V4 の設定移行（v3-to-v4.ts の V3ToV4Migration）の単体テスト。
// V4 では general.gitCoAuthor（エージェントが作る git コミットや PR に Co-authored-by などの
// クレジットを付けるかどうか）を、単一の boolean から「コミット用」「PR 用」に分けたオブジェクトへ変える。例:
//   V3: general.gitCoAuthor: false  →  V4: general.gitCoAuthor: { commit: false, pr: false }
// ポイントは「ユーザーが無効化（opt-out）した設定を誤って有効に戻さない」こと。
// 解釈できない値は安全側（無効）に倒し、warnings で知らせる挙動を検証している。

describe('V3ToV4Migration', () => {
  const migration = new V3ToV4Migration();

  // 【補足】$version: 3 なら常に true。$version が無い場合でも、gitCoAuthor が旧形式（オブジェクト以外）なら
  // true にして、この移行で拾う必要がある（理由は下の英語コメント参照）。
  describe('shouldMigrate', () => {
    it('returns true for V3 settings', () => {
      expect(
        migration.shouldMigrate({
          $version: 3,
          general: { gitCoAuthor: false },
        }),
      ).toBe(true);
    });

    it('returns true for V3 settings without gitCoAuthor', () => {
      // Even without the relevant key, the version must still bump.
      //
      // 日本語
      // 該当するキーがなくても、バージョン番号は進める必要がある。
      expect(migration.shouldMigrate({ $version: 3 })).toBe(true);
    });

    it('returns false for V4 settings', () => {
      expect(
        migration.shouldMigrate({
          $version: 4,
          general: { gitCoAuthor: { commit: true, pr: true } },
        }),
      ).toBe(false);
    });

    it('returns false for non-object input', () => {
      expect(migration.shouldMigrate(null)).toBe(false);
      expect(migration.shouldMigrate('x')).toBe(false);
      expect(migration.shouldMigrate(42)).toBe(false);
    });

    // `gitCoAuthor` post-dates the V1 indicator-key list, so a settings
    // file that has ONLY this legacy boolean shape (no `$version`,
    // no other migration-triggering keys) wouldn't fire any earlier
    // migration. The v3→v4 step must catch it directly so the dialog
    // doesn't silently overwrite the user's stored opt-out with the
    // schema defaults on next save.
    //
    // 日本語
    // `gitCoAuthor` は V1 の目印の一覧より後に追加されたため、
    // この旧形式の真偽値しかなく `$version` や
    // ほかの移行の目印もない設定では、以前の移行は行われない。
    // v3 → v4 の処理が直接検出する必要がある。
    // そうしないとダイアログは、ユーザーが保存した無効化の設定を、
    // 次回の保存時にスキーマの既定値で通知なしに上書きする。
    it('returns true for versionless settings with legacy boolean gitCoAuthor', () => {
      expect(
        migration.shouldMigrate({
          general: { gitCoAuthor: false },
        }),
      ).toBe(true);
    });

    it('returns false for versionless settings without gitCoAuthor', () => {
      expect(migration.shouldMigrate({ general: {} })).toBe(false);
      expect(migration.shouldMigrate({})).toBe(false);
    });

    it('returns false for versionless settings with already-object gitCoAuthor', () => {
      // User who hand-edited to the v4 shape — let the loader's
      // version normalization handle it without rewriting.
      //
      // 日本語
      // ユーザーが手で v4 の形に編集した場合は、
      // 設定ローダーにバージョンの正規化を任せ、値は書き換えない。
      expect(
        migration.shouldMigrate({
          general: { gitCoAuthor: { commit: false, pr: true } },
        }),
      ).toBe(false);
    });

    // Without the migration firing on invalid versionless values, the
    // loader would stamp $version: 4 with `"off"` / `[]` / etc. left
    // on disk, and runtime normalization would silently re-enable
    // attribution. The migrate() body's drop-and-warn handles these
    // — shouldMigrate has to fire so it gets a chance to run.
    //
    // 日本語
    // バージョンがなく値も不正な場合に移行が実行されなければ、
    // ローダーは `"off"` や `[]` などをディスクに残したまま、$version: 4 を設定する。
    // すると実行時の正規化で、クレジットの付与が通知なしに
    // 再有効化される。migrate() はこれらを除去して警告するので、
    // shouldMigrate は migrate() が実行されるように移行を選ぶ必要がある。
    it.each([
      ['"off"', 'off'],
      ['empty array', []],
      ['number', 42],
      ['null', null],
    ])(
      'returns true for versionless settings with invalid gitCoAuthor (%s)',
      (_label, value) => {
        expect(
          migration.shouldMigrate({
            general: { gitCoAuthor: value },
          }),
        ).toBe(true);
      },
    );
  });

  // 【補足】it.each([...]) は表駆動テスト（JUnit の @ParameterizedTest に相当）。各行の配列要素が
  // コールバックの引数に順に渡され、テスト名の %s / %j（JSON 表示）にも埋め込まれる。
  describe('migrate', () => {
    it('expands legacy boolean true into { commit: true, pr: true }', () => {
      const input = { $version: 3, general: { gitCoAuthor: true } };
      const { settings, warnings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(
        (settings['general'] as Record<string, unknown>)['gitCoAuthor'],
      ).toEqual({ commit: true, pr: true });
      expect(settings['$version']).toBe(4);
      expect(warnings).toEqual([]);
    });

    it('expands legacy boolean false into { commit: false, pr: false }', () => {
      const input = { $version: 3, general: { gitCoAuthor: false } };
      const { settings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(
        (settings['general'] as Record<string, unknown>)['gitCoAuthor'],
      ).toEqual({ commit: false, pr: false });
    });

    it('leaves an already-object value untouched', () => {
      const input = {
        $version: 3,
        general: { gitCoAuthor: { commit: false, pr: true } },
      };
      const { settings, warnings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(
        (settings['general'] as Record<string, unknown>)['gitCoAuthor'],
      ).toEqual({ commit: false, pr: true });
      expect(warnings).toEqual([]);
    });

    it('bumps version when gitCoAuthor is absent', () => {
      const input = { $version: 3, general: {} };
      const { settings, warnings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(settings['$version']).toBe(4);
      expect(
        (settings['general'] as Record<string, unknown>)['gitCoAuthor'],
      ).toBeUndefined();
      expect(warnings).toEqual([]);
    });

    // String enable-intent forms map to {commit: true, pr: true};
    // disable-intent forms map to {commit: false, pr: false}; an
    // unrecognised string also defaults to disabled (safer-by-default
    // — same contract as the runtime `pickBool`) but emits a warning.
    //
    // 日本語
    // 有効化を意図する文字列は {commit: true, pr: true} に変換する。
    // 無効化を意図する文字列は {commit: false, pr: false} にする。
    // 認識できない文字列も、安全側の既定動作として無効にするが、
    // 実行時の `pickBool` と同じ取り決めに従い警告を出す。
    it.each([
      ['"true"', 'true', { commit: true, pr: true }, false],
      ['"yes"', 'yes', { commit: true, pr: true }, false],
      ['"on"', 'on', { commit: true, pr: true }, false],
      ['"1"', '1', { commit: true, pr: true }, false],
      ['"false"', 'false', { commit: false, pr: false }, false],
      ['"no"', 'no', { commit: false, pr: false }, false],
      ['"off"', 'off', { commit: false, pr: false }, false],
      ['"0"', '0', { commit: false, pr: false }, false],
      ['empty string', '', { commit: false, pr: false }, false],
      ['"OFF" (case)', 'OFF', { commit: false, pr: false }, false],
      ['unknown string', 'maybe', { commit: false, pr: false }, true],
    ])(
      'maps string %s to %j (warn=%s)',
      (_label, str, expected, expectWarn) => {
        const input = { $version: 3, general: { gitCoAuthor: str } };
        const { settings, warnings } = migration.migrate(input, 'user') as {
          settings: Record<string, unknown>;
          warnings: string[];
        };
        expect(
          (settings['general'] as Record<string, unknown>)['gitCoAuthor'],
        ).toEqual(expected);
        if (expectWarn) {
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toContain('gitCoAuthor');
        } else {
          expect(warnings).toHaveLength(0);
        }
      },
    );

    // Non-string invalid values (null/array/number) get the
    // safer-by-default disabled state with a warning.
    //
    // 日本語
    // null、配列、数値などの文字列でない不正な値も、
    // 安全のため無効にし、警告を出す。
    it.each([
      ['null', null],
      ['array', []],
      ['number', 42],
    ])(
      'treats %s as invalid and resets to disabled with a warning',
      (_label, bad) => {
        const input = { $version: 3, general: { gitCoAuthor: bad } };
        const { settings, warnings } = migration.migrate(input, 'user') as {
          settings: Record<string, unknown>;
          warnings: string[];
        };

        expect(
          (settings['general'] as Record<string, unknown>)['gitCoAuthor'],
        ).toEqual({ commit: false, pr: false });
        expect(warnings).toHaveLength(1);
      },
    );

    it('leaves a partially-specified object unchanged', () => {
      // Downstream normalizeGitCoAuthor fills missing sub-keys with defaults;
      // the migration only reshapes, it does not paternalistically fill defaults.
      //
      // 日本語
      // 後続の normalizeGitCoAuthor が欠けたサブキーを既定値で補う。
      // 移行処理はオブジェクトの形を変えるだけで、既定値は補わない。
      const input = {
        $version: 3,
        general: { gitCoAuthor: { commit: false } },
      };
      const { settings, warnings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(
        (settings['general'] as Record<string, unknown>)['gitCoAuthor'],
      ).toEqual({ commit: false });
      expect(warnings).toEqual([]);
    });

    it('does not mutate the input settings object', () => {
      const input = { $version: 3, general: { gitCoAuthor: false } };
      migration.migrate(input, 'user');

      expect(input).toEqual({
        $version: 3,
        general: { gitCoAuthor: false },
      });
    });

    it('throws for non-object input', () => {
      expect(() => migration.migrate(null, 'user')).toThrow();
      expect(() => migration.migrate('string', 'user')).toThrow();
    });
  });
});
