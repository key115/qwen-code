/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unmocked regression tests that run the real ripgrep binary through
 * runRipgrep(). These exist because the mocked unit tests never observe the
 * trailing JSON summary event that ripgrep emits under --json, which caused
 * the exit-1 no-match gate to misclassify every negative search as
 * incomplete (PR #7888 review).
 *
 * 日本語
 * モックを使わず、runRipgrep() 経由で本物の ripgrep バイナリを実行する回帰テスト。
 * これがあるのは、モックを使った単体テストでは、ripgrep が --json 指定時に最後に出力する JSON の
 * 集計（summary）イベントを一度も観測できず、そのせいで「終了コード 1 = 一致なし」の判定ゲートが、
 * 一致しなかった検索をすべて「不完全（incomplete）」と誤分類していたためである（PR #7888 のレビュー）。
 *
 * 【補足】このファイルの役割: ripgrepUtils.ts（rg の選択・健全性確認・実行）を本物の rg で検証する結合テスト。
 * 同梱の rg（vendor/ripgrep）が無い環境では describe ごとスキップする。
 * PATH を空ディレクトリに差し替える（vi.stubEnv）ことでシステムの rg を見えなくし、
 * 同梱版が選ばれる（selectionMode='builtin'）状況や、偽のラッパースクリプトをシステム rg に見せかける状況を作る。
 * 本番では tools/ripGrep.ts（GrepTool）がこの runRipgrep を使って検索するため、ここが誤ると
 * 「一致なし」が失敗扱いになったり、壊れたシステム rg を使い続けたりする。
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  vi,
} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  _resetRipgrepUtilsCachesForTest,
  getBuiltinRipgrep,
  canUseRipgrep,
  runRipgrep,
} from './ripgrepUtils.js';

const rgPath = getBuiltinRipgrep();
const hasBuiltinRg = rgPath !== null && fs.existsSync(rgPath);

describe.skipIf(!hasBuiltinRg)('runRipgrep with real ripgrep binary', () => {
  let tmpDir: string;
  let emptyPath: string;

  beforeAll(() => {
    _resetRipgrepUtilsCachesForTest();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-real-test-'));
    emptyPath = fs.mkdtempSync(path.join(tmpDir, 'path-'));
    fs.writeFileSync(
      path.join(tmpDir, 'hello.ts'),
      'const greeting = "hello world";\n',
    );
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    _resetRipgrepUtilsCachesForTest();
  });

  // 【補足】各テスト後に環境変数の差し替えを戻し、rg の選択結果キャッシュを消す（テスト間で選択結果が残らないように）。
  afterEach(() => {
    vi.unstubAllEnvs();
    _resetRipgrepUtilsCachesForTest();
  });

  // 【補足】PR #7888 の回帰テスト本体: 一致しないパターンで検索すると rg は終了コード 1 を返すが、
  // それはエラーでも不完全でもなく「正常な 0 件」として扱われ、再試行も起きないことを確認する。
  it('returns clean no-match result for an absent pattern', async () => {
    vi.stubEnv('PATH', emptyPath);
    const result = await runRipgrep([
      '--json',
      '--no-messages',
      '--path-separator',
      '/',
      '--regexp',
      'zzz_absent_zzz',
      '--threads',
      '4',
      tmpDir,
    ]);

    expect(result.recovery.selectionMode).toBe('builtin');
    expect(result.incomplete).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.recovery.retryTriggered).toBe(false);
    expect(result.recovery.failureKind).toBeUndefined();
  });

  it('returns matches for a present pattern', async () => {
    vi.stubEnv('PATH', emptyPath);
    const result = await runRipgrep([
      '--json',
      '--no-messages',
      '--path-separator',
      '/',
      '--regexp',
      'hello',
      '--threads',
      '4',
      tmpDir,
    ]);

    expect(result.recovery.selectionMode).toBe('builtin');
    expect(result.incomplete).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain('"type":"match"');
    expect(result.stdout).toContain('hello');
  });
  // 【補足】PATH 上に偽の 'rg' シェルスクリプトを置き、それをシステムの rg に見せかけるヘルパー。
  // 環境変数 QWEN_TEST_VENDOR_RG に本物（同梱版）のパスを渡し、ラッパーから本物へ処理を委譲できるようにする。
  // 戻り値はラッパーを削除する後片付け関数。
  function installSystemWrapper(script: string): () => void {
    const wrapper = path.join(emptyPath, 'rg');
    fs.writeFileSync(wrapper, script, { mode: 0o755 });
    vi.stubEnv('PATH', emptyPath);
    vi.stubEnv('QWEN_TEST_VENDOR_RG', rgPath!);
    return () => fs.rmSync(wrapper, { force: true });
  }

  // 【補足】'hello' を大文字小文字無視で検索する共通の検索呼び出し（GrepTool が実際に渡す引数に近い形）。
  function search(): ReturnType<typeof runRipgrep> {
    return runRipgrep([
      '--json',
      '--no-messages',
      '--path-separator',
      '/',
      '--ignore-case',
      '--regexp',
      'hello',
      '--threads',
      '4',
      tmpDir,
    ]);
  }

  // 【補足】正常に動くシステム rg（本物に委譲するだけのラッパー）があれば、同梱版よりシステム版を優先して選ぶ。
  it.skipIf(process.platform === 'win32')(
    'selects a system wrapper that can emit real JSON matches',
    async () => {
      const cleanup = installSystemWrapper(
        '#!/bin/sh\nexec "$QWEN_TEST_VENDOR_RG" "$@"\n',
      );
      try {
        const result = await search();
        expect(result.recovery.selectionMode).toBe('system');
        expect(result.error).toBeUndefined();
        expect(result.stdout).toContain('"type":"match"');
      } finally {
        cleanup();
      }
    },
  );

  // 【補足】--version には答えるが、実際の検索で必要な --path-separator を知らない古い rg（12.0.0 を装う）の場合:
  //   - canUseRipgrep()（既定 = 同梱版へのフォールバックあり）は true
  //   - 実際の検索は同梱版（builtin）にフォールバックして成功する
  //   - canUseRipgrep(false)（システム版のみ確認）は 'unrecognized flag' エラーで reject される
  // --version だけで健全と判断すると、検索のたびに失敗する古い rg を使い続けてしまうため、実検索でプローブしている。
  it.skipIf(process.platform === 'win32')(
    'falls back for a wrapper that answers --version but lacks --path-separator',
    async () => {
      const cleanup = installSystemWrapper(`#!/bin/sh
case "$*" in *--version*) printf 'ripgrep 12.0.0\\n'; exit 0;; esac
for arg do
  if [ "$arg" = "--path-separator" ]; then
    printf 'rg: unrecognized flag --path-separator\\n' >&2
    exit 2
  fi
done
exec "$QWEN_TEST_VENDOR_RG" "$@"
`);
      try {
        await expect(canUseRipgrep()).resolves.toBe(true);
        const result = await search();
        expect(result.recovery.selectionMode).toBe('builtin');
        expect(result.error).toBeUndefined();
        expect(result.stdout).toContain('"type":"match"');
        await expect(canUseRipgrep(false)).rejects.toThrow('unrecognized flag');
      } finally {
        cleanup();
      }
    },
  );
});
