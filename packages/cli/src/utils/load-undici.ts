/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

type UndiciModule = typeof import('undici');

export type { UndiciModule };

let undiciModulePromise: Promise<UndiciModule> | undefined;

/**
 * Load undici behind a dynamic import so it stays out of the eager startup
 * closure (issue #7264). esbuild compiles the CJS undici package into a
 * default-only dynamic chunk (no named exports), while Node and vitest
 * expose named exports directly — unwrap only the default-only shape.
 *
 * Kept package-local (mirroring core's loadUndici) so `vi.mock('undici')`
 * in cli tests intercepts the import; core resolves its own undici copy.
 *
 * 日本語
 * 起動直後の依存関係に含めないよう、undici を動的にインポートする（issue #7264）。
 * esbuild は CJS 版 undici を名前付きエクスポートのない、デフォルトエクスポートだけの動的チャンクにする。
 * Node.js と Vitest は名前付きエクスポートを直接公開するため、デフォルトだけの形式に限り展開する。
 * core の loadUndici と同じ処理をこのパッケージにも持たせ、CLI のテストで `vi.mock('undici')` が
 * インポートを差し替えられるようにする。core は自身の undici を解決する。
 */
export async function loadUndici(): Promise<UndiciModule> {
  undiciModulePromise ??= import('undici').then((mod) => {
    const keys = Object.keys(mod);
    if (keys.length === 1 && keys[0] === 'default') {
      return (mod as unknown as { default: UndiciModule }).default;
    }
    return mod;
  });
  return undiciModulePromise;
}
