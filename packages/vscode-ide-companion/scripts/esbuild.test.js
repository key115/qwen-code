/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// VS Code 拡張のビルドスクリプト esbuild.js が生成する esbuild 設定（拡張ホスト用 node と
// Webview 用 browser の 2 つ）を検証する。
// VS Code の拡張ホストでは `navigator` を読むと例外を投げる getter が仕掛けられているため、
// esbuild.js は define で navigator を undefined に置換している。その置換が効いていて、
// 一方 Webview（ブラウザ環境）では本物の navigator.language を使った言語判定が残っていることを確認する。
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { beforeAll, expect, it, vi } from 'vitest';

// 【補足】vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）られて実行されるため、そこで使う
// 変数も vi.hoisted() で先に用意する必要がある。esbuild.context() をモックに差し替え、
// esbuild.js が渡したオプションを buildOptions に記録するだけにする（実ビルドや watch はしない）。
const { buildOptions } = vi.hoisted(() => ({ buildOptions: [] }));

vi.mock('esbuild', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    default: {
      ...actual.default,
      context: async (options) => {
        buildOptions.push(options);
        return { rebuild: async () => {}, dispose: async () => {} };
      },
    },
  };
});

const packageDir = fileURLToPath(new URL('../', import.meta.url));

// 【補足】esbuild.js を import すると、トップレベルで 2 つの context()（node 用と browser 用）が
// 非同期に呼ばれる。両方の設定が記録されるまで vi.waitFor で待つ。
beforeAll(async () => {
  await import('../esbuild.js');
  await vi.waitFor(() => expect(buildOptions).toHaveLength(2));
});

// 【補足】node 用設定の define を使って zod を含むコードをバンドルし、navigator を読むと例外を投げる
// getter を持つサンドボックス（node:vm の別コンテキスト）で実行する。getter が一度も呼ばれず、
// zod のスキーマ解析が動き、navigator 参照が 'undefined' に置換されていることを確認する。
// zod は内部で navigator の存在を調べるため、置換が無いと拡張の起動時に落ちる。
it('loads bundled schemas without reading the extension host navigator', async () => {
  const options = buildOptions.find(({ platform }) => platform === 'node');
  const result = await build({
    stdin: {
      contents: `
        import { z } from 'zod/v4';
        export const parsed = z.object({ name: z.string() }).parse({ name: 'qwen' });
        export const probes = [typeof navigator, typeof globalThis.navigator];
      `,
      resolveDir: packageDir,
    },
    bundle: true,
    format: 'cjs',
    platform: options.platform,
    define: options.define,
    write: false,
    logLevel: 'silent',
  });
  const navigatorGetter = vi.fn(() => {
    throw new Error(
      'PendingMigrationError: navigator is now a global in nodejs',
    );
  });
  const sandbox = { module: { exports: {} } };
  Object.defineProperty(sandbox, 'navigator', { get: navigatorGetter });

  runInNewContext(result.outputFiles[0].text, sandbox);

  expect(navigatorGetter).not.toHaveBeenCalled();
  expect(sandbox.module.exports.parsed).toEqual({ name: 'qwen' });
  expect(sandbox.module.exports.probes).toEqual(['undefined', 'undefined']);
  expect(Object.getOwnPropertyDescriptor(sandbox, 'navigator').get).toBe(
    navigatorGetter,
  );
});

// 【補足】browser 用（Webview）設定では navigator を置換してはいけない。src/webview/strings.ts の
// readLanguage() が、document の lang が空のとき navigator.language（ここでは zh-CN）に
// フォールバックできることを確認する。
it('preserves the browser navigator language fallback in the webview', async () => {
  const options = buildOptions.find(({ platform }) => platform === 'browser');
  const result = await build({
    absWorkingDir: packageDir,
    entryPoints: ['src/webview/strings.ts'],
    bundle: true,
    format: 'cjs',
    platform: options.platform,
    define: options.define,
    write: false,
    logLevel: 'silent',
  });
  const sandbox = {
    module: { exports: {} },
    document: { documentElement: { lang: '' } },
    navigator: { language: 'zh-CN' },
  };

  runInNewContext(result.outputFiles[0].text, sandbox);

  expect(sandbox.module.exports.readLanguage()).toBe('zh-CN');
});
