/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Drift detector for `buildAuthPreflightCell`'s env-key map.
 *
 * `AUTH_PREFLIGHT_ENV_KEYS` in `acpAgent.ts` is a hand-maintained mirror of
 * `AUTH_ENV_MAPPINGS` in `core/src/models/constants.ts` — core's table isn't
 * on the public package surface, so cli copies the relevant subset. When a
 * new provider lands in core, this map must be updated (or the new auth
 * method explicitly waived as non-env-based) — otherwise preflight silently
 * reports `status: 'unknown'` for a working provider.
 *
 * This test walks the public `AuthType` enum and asserts every value is
 * either keyed in `AUTH_PREFLIGHT_ENV_KEYS` or listed in
 * `AUTH_PREFLIGHT_WAIVED_AUTH_TYPES`. Adding a new `AuthType` without
 * triaging it here breaks CI loudly instead of degrading silently.
 *
 * Lives in its own file so it can `import` the real `AuthType` enum without
 * fighting the heavy `vi.mock('@qwen-code/qwen-code-core', ...)` block in
 * `acpAgent.test.ts`.
 *
 * 日本語
 * `buildAuthPreflightCell` が使う環境変数キー対応表の乖離（drift）検出器。
 *
 * `acpAgent.ts` の `AUTH_PREFLIGHT_ENV_KEYS` は、`core/src/models/constants.ts` の
 * `AUTH_ENV_MAPPINGS` を手作業で写した複製である。core の表はパッケージの公開 API に含まれないため、
 * cli が必要な部分だけをコピーしている。core に新しいプロバイダーが追加されたら、この対応表を
 * 更新する（または新しい認証方式を「環境変数ベースではない」として明示的に免除する）必要がある。
 * そうしないと、プリフライト（事前チェック）が動作しているプロバイダーについて黙って
 * `status: 'unknown'` を報告してしまう。
 *
 * このテストは公開されている `AuthType` 列挙型（enum）を走査し、すべての値が
 * `AUTH_PREFLIGHT_ENV_KEYS` のキーにあるか、`AUTH_PREFLIGHT_WAIVED_AUTH_TYPES` に列挙されている
 * ことを検証する。ここで仕分けせずに新しい `AuthType` を追加すると、黙って劣化するのではなく
 * CI がはっきり失敗する。
 *
 * 本物の `AuthType` を `import` できるよう、独立したファイルにしている
 * （`acpAgent.test.ts` の重い `vi.mock('@qwen-code/qwen-code-core', ...)` と衝突しないため）。
 *
 * 【補足】このファイルの役割: 上記のとおり、認証プリフライト用の環境変数表と core の AuthType の
 * 整合性を CI で保証する「ガードテスト」。buildAuthPreflightCell は acpAgent.ts にあり、
 * serve（デーモン）のプリフライト API で「認証が設定済みか」を副作用なしに判定するのに使われる。
 */
import { describe, expect, it } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core';
import {
  AUTH_PREFLIGHT_ENV_KEYS,
  AUTH_PREFLIGHT_WAIVED_AUTH_TYPES,
} from './acpAgent.js';

describe('AUTH_PREFLIGHT_ENV_KEYS drift detection', () => {
  it('covers every public AuthType value (either keyed or explicitly waived)', () => {
    const allAuthTypes = Object.values(AuthType) as string[];
    const keyed = new Set(Object.keys(AUTH_PREFLIGHT_ENV_KEYS));

    const uncovered = allAuthTypes.filter(
      (authType) =>
        !keyed.has(authType) && !AUTH_PREFLIGHT_WAIVED_AUTH_TYPES.has(authType),
    );

    // Failure here means a new AuthType value landed in core that hasn't
    // been triaged for the preflight env-key map. For each uncovered
    // entry, either:
    //   - add it to AUTH_PREFLIGHT_ENV_KEYS (env-based auth), OR
    //   - add it to AUTH_PREFLIGHT_WAIVED_AUTH_TYPES (oauth / file-based)
    // in packages/cli/src/acp-integration/acpAgent.ts.
    // ここで失敗した場合、プリフライト用環境変数表の仕分けがされていない新しい AuthType 値が
    // core に入ったことを意味する。未カバーの各エントリについて次のどちらかを行う:
    //   - AUTH_PREFLIGHT_ENV_KEYS に追加する（環境変数ベースの認証）、または
    //   - AUTH_PREFLIGHT_WAIVED_AUTH_TYPES に追加する（OAuth / ファイルベース）
    // いずれも packages/cli/src/acp-integration/acpAgent.ts 内。
    expect(uncovered).toEqual([]);
  });

  it('checks OPENAI_API_KEY for OpenAI Responses auth', () => {
    // 【補足】Responses API 方式も OPENAI_API_KEY を確認対象にしていること。
    expect(AUTH_PREFLIGHT_ENV_KEYS[AuthType.USE_OPENAI_RESPONSES]).toContain(
      'OPENAI_API_KEY',
    );
  });

  it('does not list waived auth types as keyed', () => {
    // A misconfiguration where a type is in BOTH maps would mean ambiguity.
    // ある型が両方の表に載っている誤設定は、判定を曖昧にしてしまう。
    const keyed = Object.keys(AUTH_PREFLIGHT_ENV_KEYS);
    const overlap = keyed.filter((k) =>
      AUTH_PREFLIGHT_WAIVED_AUTH_TYPES.has(k),
    );
    expect(overlap).toEqual([]);
  });

  it('every keyed entry has at least one env var candidate', () => {
    // An entry with an empty array is a sentinel for "non-env-based" —
    // belongs in AUTH_PREFLIGHT_WAIVED_AUTH_TYPES instead.
    // 空配列のエントリは「環境変数ベースではない」ことを示す番兵値（sentinel）になってしまう。
    // そういう型は代わりに AUTH_PREFLIGHT_WAIVED_AUTH_TYPES に入れるべき。
    const empty = Object.entries(AUTH_PREFLIGHT_ENV_KEYS).filter(
      ([, vars]) => vars.length === 0,
    );
    expect(empty).toEqual([]);
  });
});
