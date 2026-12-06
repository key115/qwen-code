/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENV_CONFIG_DIR } from '../../config/brand.js';
import {
  buildBashPathPolicy,
  getConfigBinPathsFromEnv,
} from './bashPathPolicy.js';

// 【補足】このファイルの役割: bashPathPolicy.ts の単体テスト。
// buildBashPathPolicy は、シェルツールが bash を起動するときに先頭で実行する
// `export PATH=...` コマンドと、組み立て後の PATH 文字列を作る。
// 呼び出し元は utils/shell/bashProvider.ts（シェルツールの実行）と
// services/pty/ptySessionService.ts（PTY セッション）。
// PATH の優先順位は「設定ディレクトリの bin → プラグインの bin → リクエストの PATH → 基本 PATH」。
// これにより Qwen Code が同梱・導入したコマンドが、システムの同名コマンドより優先される。
// 重複除去・空要素除去・シングルクォートのエスケープ・Windows パスの Git Bash 形式への変換も検証する。
describe('bashPathPolicy', () => {
  // 【補足】vi.stubEnv で書き換えた環境変数を元に戻し、モジュールキャッシュも消す。
  // BRAND_ENV_PREFIX はモジュール読み込み時に評価される定数なので、テスト間で汚染させないため。
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】ブランド（製品名）ごとに環境変数の接頭辞が変わる（QWEN_CONFIG_DIR / EXAMPLE_CONFIG_DIR 等）。
  // 接頭辞は config/brand.ts の読み込み時に確定するため、環境変数を差し替えたあと
  // resetModules → 動的 import で読み込み直し、注入した接頭辞が使われることを確認する。
  // 日本語や空白を含むパスもそのまま扱えることも併せて確認している。
  it.each(['QWEN_', 'EXAMPLE_', 'EXAMPLE_CN_'])(
    'uses the injected %s namespace',
    async (prefix) => {
      vi.stubEnv('BRAND_ENV_PREFIX', prefix);
      vi.resetModules();
      const { getConfigBinPathsFromEnv } = await import('./bashPathPolicy.js');

      expect(
        getConfigBinPathsFromEnv({ [`${prefix}CONFIG_DIR`]: '/tmp/配置 space' }),
      ).toEqual(['/tmp/配置 space/bin']);
    },
  );

  it('reads the selected brand config bin path and ignores unrelated variables', () => {
    expect(
      getConfigBinPathsFromEnv({
        [ENV_CONFIG_DIR]: '/tmp/qwen-work',
        OTHER_CONFIG_DIR: '/tmp/unrelated-config',
      }),
    ).toEqual(['/tmp/qwen-work/bin']);
  });

  // 【補足】PATH の並び順と、各要素をシングルクォートで囲んで `:` で連結した export コマンドの形を確認する。
  // クォートするのは、空白などを含むディレクトリ名がシェルで分割されないようにするため。
  it('orders config bin, plugin bin, request PATH, then base PATH', () => {
    const result = buildBashPathPolicy({
      configEnv: {
        [ENV_CONFIG_DIR]: '/tmp/qwen-config',
      },
      pluginBinPaths: ['/tmp/plugin-a/bin', '/tmp/plugin-b/bin'],
      requestPath: '/request/bin:/usr/bin',
      basePath: '/base/bin:/bin',
      isWindows: false,
    });

    expect(result.path).toBe(
      [
        '/tmp/qwen-config/bin',
        '/tmp/plugin-a/bin',
        '/tmp/plugin-b/bin',
        '/request/bin',
        '/usr/bin',
        '/base/bin',
        '/bin',
      ].join(':'),
    );
    expect(result.exportCommand).toBe(
      [
        "export PATH='/tmp/qwen-config/bin'",
        ":'/tmp/plugin-a/bin'",
        ":'/tmp/plugin-b/bin'",
        ":'/request/bin'",
        ":'/usr/bin'",
        ":'/base/bin'",
        ":'/bin'",
      ].join(''),
    );
  });

  // 【補足】同じディレクトリが複数回出たら最初の出現位置だけを残す（優先順位を崩さず重複を除く）。
  it('preserves the first occurrence of each directory', () => {
    const result = buildBashPathPolicy({
      configEnv: {
        [ENV_CONFIG_DIR]: '/tmp/qwen-config',
      },
      pluginBinPaths: ['/usr/bin', '/tmp/plugin/bin'],
      requestPath: '/tmp/plugin/bin:/request/bin',
      basePath: '/usr/bin:/bin',
      isWindows: false,
    });

    expect(result.path).toBe(
      [
        '/tmp/qwen-config/bin',
        '/usr/bin',
        '/tmp/plugin/bin',
        '/request/bin',
        '/bin',
      ].join(':'),
    );
  });

  // 【補足】PATH の空要素（`::` や先頭/末尾の `:`）は、シェルでは「カレントディレクトリ」を意味して
  // しまい危険なので取り除く。
  it('ignores empty path entries', () => {
    const result = buildBashPathPolicy({
      requestPath: ':/request/bin::',
      basePath: ':/bin:',
      isWindows: false,
    });

    expect(result.path).toBe('/request/bin:/bin');
    expect(result.exportCommand).toBe("export PATH='/request/bin':'/bin'");
  });

  it('returns no export command when no PATH entries are available', () => {
    const result = buildBashPathPolicy({
      configEnv: {},
      pluginBinPaths: [],
      isWindows: false,
    });

    expect(result.path).toBeUndefined();
    expect(result.exportCommand).toBeNull();
  });

  // 【補足】includeExistingShellPath: true のときは末尾に "$PATH" を付け、シェル側の既存 PATH を
  // 最後の候補として残す。"$PATH" はシェルに展開させたいので、シングルではなくダブルクォート。
  it('can preserve the current shell PATH as the final fallback', () => {
    const result = buildBashPathPolicy({
      configEnv: { [ENV_CONFIG_DIR]: '/tmp/qwen-config' },
      pluginBinPaths: ['/tmp/plugin/bin'],
      isWindows: false,
      includeExistingShellPath: true,
    });

    expect(result.exportCommand).toBe(
      `export PATH='/tmp/qwen-config/bin':'/tmp/plugin/bin':"$PATH"`,
    );
  });

  // 【補足】シングルクォート内では ' を直接書けないため、`'\''`（クォートを閉じ → エスケープした ' →
  // 再度開く）という bash の定番手法で埋め込む。漏れるとコマンドインジェクションになりうる。
  it('escapes single quotes in PATH entries', () => {
    const result = buildBashPathPolicy({
      pluginBinPaths: ["/tmp/it's-a-plugin/bin"],
      isWindows: false,
    });

    expect(result.exportCommand).toBe(
      `export PATH='/tmp/it'\\''s-a-plugin/bin'`,
    );
  });

  // 【補足】Windows では bash として Git Bash を使うため、`C:\Users\...` 形式のパスを
  // `/c/Users/...` 形式に変換する。区切り文字も Windows の `;` から bash の `:` に変わる。
  it('converts native Windows paths to Git Bash POSIX paths', () => {
    const result = buildBashPathPolicy({
      configEnv: {
        [ENV_CONFIG_DIR]: 'C:\\Users\\alice\\.qwen',
      },
      pluginBinPaths: ['D:\\plugins\\demo\\bin'],
      requestPath: 'C:\\request\\bin;C:\\Windows\\System32',
      basePath: 'C:\\base\\bin',
      isWindows: true,
    });

    expect(result.path).toBe(
      [
        '/c/Users/alice/.qwen/bin',
        '/d/plugins/demo/bin',
        '/c/request/bin',
        '/c/Windows/System32',
        '/c/base/bin',
      ].join(':'),
    );
    expect(result.exportCommand).toBe(
      [
        "export PATH='/c/Users/alice/.qwen/bin'",
        ":'/d/plugins/demo/bin'",
        ":'/c/request/bin'",
        ":'/c/Windows/System32'",
        ":'/c/base/bin'",
      ].join(''),
    );
  });

  it('keeps POSIX Git Bash paths valid on Windows', () => {
    const result = buildBashPathPolicy({
      requestPath: '/c/request/bin:/usr/bin',
      isWindows: true,
    });

    expect(result.path).toBe('/c/request/bin:/usr/bin');
  });
});
