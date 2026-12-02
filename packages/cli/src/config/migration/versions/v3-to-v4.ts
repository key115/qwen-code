/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingsMigration } from '../types.js';
import {
  getNestedProperty,
  setNestedPropertySafe,
} from '../../settingsUtils.js';

const GIT_CO_AUTHOR_PATH = 'general.gitCoAuthor';

/**
 * V3 -> V4 migration (gitCoAuthor boolean → object expansion).
 *
 * Before V4, `general.gitCoAuthor` was a single boolean that governed both
 * commit message attribution and PR body attribution. V4 splits those into
 * two independent sub-toggles so users can disable one without losing the
 * other. This migration rewrites any stored boolean into `{ commit: v,
 * pr: v }` so the user's prior choice carries over to both new toggles and
 * the settings dialog reads the expected object shape.
 *
 * Compatibility strategy:
 * - Boolean values are expanded in place.
 * - Object values with `commit`/`pr` keys are left untouched (forward-
 *   compatible — a user who edited their settings.json by hand to the new
 *   shape is already on V4-equivalent data).
 * - Any other present value (string, number, array, null) is dropped with
 *   a warning so the caller sees an actionable message.
 *
 * 日本語
 * V3 から V4 への移行で、gitCoAuthor を真偽値からオブジェクトにする。
 * V4 より前は、`general.gitCoAuthor` の 1 つの真偽値でコミットメッセージと PR 本文の
 * クレジット付与を両方制御していた。V4 ではどちらか一方だけを無効にできる。
 * 保存済みの真偽値は `{ commit: v, pr: v }` に展開する。以前の選択を両方に引き継ぎ、
 * 設定ダイアログが期待するオブジェクトの形にするため。
 * - 真偽値はその位置で展開する。
 * - `commit` と `pr` のキーを持つオブジェクトは変更しない。手で新しい形に直したデータはすでに V4 相当。
 * - 文字列、数値、配列、null など、それ以外の値は除去し、対処できる警告を出す。
 */
export class V3ToV4Migration implements SettingsMigration {
  readonly fromVersion = 3;
  readonly toVersion = 4;

  shouldMigrate(settings: unknown): boolean {
    if (typeof settings !== 'object' || settings === null) {
      return false;
    }
    const s = settings as Record<string, unknown>;
    if (s['$version'] === 3) {
      return true;
    }
    // Versionless settings file (no $version key): the V1/V2 migrations
    // don't list `gitCoAuthor` as an indicator key (it post-dates them),
    // so a settings file with ONLY this shape wouldn't trigger any
    // earlier migration. Catch it here so:
    //   - legacy boolean (`gitCoAuthor: false`) gets expanded to
    //     `{commit: false, pr: false}` instead of being silently
    //     overwritten by the dialog's schema defaults on first save;
    //   - invalid shapes (`gitCoAuthor: "off"`, `gitCoAuthor: []`,
    //     etc.) get reset by the migrate() body's drop-and-warn path
    //     so runtime normalization doesn't quietly re-enable
    //     attribution against the user's intent.
    //
    // 日本語
    // バージョンのない設定（$version キーがない）では、V1 と V2 の移行処理は
    // 後から追加された `gitCoAuthor` を目印のキーとして扱わない。
    // この形しかない設定では、以前の移行がどれも実行されないため、
    // ここで検出する。
    // - 旧形式の真偽値（`gitCoAuthor: false`）を
    //   `{commit: false, pr: false}` に展開する。
    //   これにより、初回の保存時にダイアログが既定値で通知なしに上書きするのを防ぐ。
    // - 不正な形（`gitCoAuthor: "off"`、`gitCoAuthor: []` など）は、
    //   migrate() で取り除いて警告を出す。
    //   実行時の正規化によって、ユーザーの意図に反して
    //   クレジットが通知なしに再有効化されないようにする。
    if (s['$version'] === undefined) {
      const value = getNestedProperty(s, GIT_CO_AUTHOR_PATH);
      if (value === undefined) return false;
      // Already in the v4 shape — leave the loader to stamp $version: 4.
      //
      // 日本語
      // すでに v4 の形なら、$version: 4 の設定はローダーに任せる。
      if (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value)
      ) {
        return false;
      }
      // Anything else (boolean, string, number, array, null) needs
      // rewriting via migrate().
      //
      // 日本語
      // 真偽値、文字列、数値、配列、null など、それ以外の形は
      // migrate() で書き換える。
      return true;
    }
    return false;
  }

  migrate(
    settings: unknown,
    scope: string,
  ): { settings: unknown; warnings: string[] } {
    if (typeof settings !== 'object' || settings === null) {
      throw new Error('Settings must be an object');
    }

    const result = structuredClone(settings) as Record<string, unknown>;
    const warnings: string[] = [];

    const value = getNestedProperty(result, GIT_CO_AUTHOR_PATH);

    if (typeof value === 'boolean') {
      // Legacy shape — rewrite as { commit, pr } preserving the prior choice.
      //
      // 日本語
      // 旧形式。以前の選択を保ったまま { commit, pr } に書き換える。
      setNestedPropertySafe(result, GIT_CO_AUTHOR_PATH, {
        commit: value,
        pr: value,
      });
    } else if (typeof value === 'string') {
      // String forms: a user who hand-edited `"gitCoAuthor": "off"` (or
      // similar) to disable the feature must NOT see attribution
      // silently re-enable just because we couldn't parse the literal
      // shape. Map disable-intent strings to `{commit: false, pr: false}`,
      // enable-intent strings to `{commit: true, pr: true}`, and
      // anything else to disabled with a warning (safer-by-default
      // than enabling against an ambiguous opt-out).
      //
      // 日本語
      // 文字列の場合。`"gitCoAuthor": "off"` などを手で設定して無効化したユーザーの環境で、
      // 値の形を解析できなかっただけで、クレジットの付与を
      // 通知なしに再有効化してはいけない。
      // 無効化を意図する文字列は `{commit: false, pr: false}`、
      // 有効化を意図する文字列は `{commit: true, pr: true}` にする。
      // ほかの値は無効にして警告する。
      // 無効化の意図が曖昧な場合に、有効へ戻すことを避けるため。
      const lowered = value.trim().toLowerCase();
      const disableIntent = ['false', 'no', 'off', '0', 'disabled', ''];
      const enableIntent = ['true', 'yes', 'on', '1', 'enabled'];
      if (enableIntent.includes(lowered)) {
        setNestedPropertySafe(result, GIT_CO_AUTHOR_PATH, {
          commit: true,
          pr: true,
        });
      } else if (disableIntent.includes(lowered)) {
        setNestedPropertySafe(result, GIT_CO_AUTHOR_PATH, {
          commit: false,
          pr: false,
        });
      } else {
        setNestedPropertySafe(result, GIT_CO_AUTHOR_PATH, {
          commit: false,
          pr: false,
        });
        warnings.push(
          `Reset '${GIT_CO_AUTHOR_PATH}' in ${scope} settings to {commit: false, pr: false} because the stored string '${value}' was not a recognized boolean form.`,
        );
      }
    } else if (
      value !== undefined &&
      (typeof value !== 'object' || value === null || Array.isArray(value))
    ) {
      // Invalid non-string shape (number, array, null). Drop and
      // disable rather than re-enable on ambiguity — same
      // safer-by-default contract as `pickBool` at runtime.
      //
      // 日本語
      // 数値、配列、null などの文字列でない不正な形。値を除去し、
      // 判断が曖昧な場合は再有効化せず無効にする。
      // 実行時の `pickBool` と同じ、安全側の既定動作。
      setNestedPropertySafe(result, GIT_CO_AUTHOR_PATH, {
        commit: false,
        pr: false,
      });
      warnings.push(
        `Reset '${GIT_CO_AUTHOR_PATH}' in ${scope} settings to {commit: false, pr: false} because the stored value was not a boolean or object.`,
      );
    }
    // Object values (including the new shape) pass through unchanged.
    //
    // 日本語
    // オブジェクト値は、新形式を含めてそのまま返す。

    result['$version'] = 4;

    return { settings: result, warnings };
  }
}

export const v3ToV4Migration = new V3ToV4Migration();
