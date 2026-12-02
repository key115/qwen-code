/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lspServerConfigHash()（packages/core/src/lsp/configHash.ts）を検証する。
// このハッシュは packages/core/src/lsp/lsp-server-manager.ts で設定再読み込み時に前回値と比較され、
// 値が変わった LSP サーバーだけが再起動される。したがって「意味のある変更では必ず変わり、
// 意味のない差異（オブジェクトのキー順）では変わらない」ことが重要で、各テストはその性質を確認する。
import { describe, expect, it } from 'vitest';
import type { LspServerConfig } from './types.js';
import { lspServerConfigHash } from './configHash.js';

// 【補足】比較の基準となる設定。env/settings のキーをわざとアルファベット順でない並びにしてあり、
// 'ignores object key order' テストで並べ替え版と同じハッシュになることを確かめるのに使う。
const baseConfig: LspServerConfig = {
  name: 'tsserver',
  languages: ['typescript'],
  command: 'typescript-language-server',
  args: ['--stdio'],
  transport: 'stdio',
  env: { B: '2', A: '1' },
  settings: { beta: true, alpha: { z: 1, a: 2 } },
  rootUri: 'file:///workspace',
  workspaceFolder: '/workspace',
  trustRequired: true,
};

describe('lspServerConfigHash', () => {
  // 【補足】拡張機能が管理する実行ファイルが同じパスのまま差し替えられた場合（command は同じ）でも、
  // extensionArtifactRevision が変わればハッシュが変わり、サーバーが再起動されることを検証する。
  // 同じ内容のコピー（{ ...first }）では同じハッシュになる（決定的である）ことも確認している。
  it('restarts a language server whose managed executable was replaced in place', () => {
    const first = { ...baseConfig, extensionArtifactRevision: 'package:1' };
    expect(lspServerConfigHash(first)).toBe(lspServerConfigHash({ ...first }));
    expect(lspServerConfigHash(first)).not.toBe(
      lspServerConfigHash({
        ...baseConfig,
        extensionArtifactRevision: 'package:2',
      }),
    );
  });
  // 【補足】env/settings（ネストしたオブジェクトを含む）のキー順だけが違う設定は同じハッシュになる
  // ことを検証する。configHash.ts は sortJsonValue でキーを正規化してから JSON 化している。
  // これが無いと、設定ファイルの書き方次第で不要な再起動が起きてしまう。
  it('ignores object key order', () => {
    const reordered: LspServerConfig = {
      ...baseConfig,
      env: { A: '1', B: '2' },
      settings: { alpha: { a: 2, z: 1 }, beta: true },
    };

    expect(lspServerConfigHash(reordered)).toBe(
      lspServerConfigHash(baseConfig),
    );
  });

  // 【補足】一方で配列（コマンドライン引数）の順序は意味を持つため、順序が違えば別ハッシュになる
  // ことを検証する。sortJsonValue がオブジェクトのキーだけを並べ替え、配列は並べ替えないことの確認。
  it('treats argument order as semantic', () => {
    expect(
      lspServerConfigHash({
        ...baseConfig,
        args: ['--stdio', '--log'],
      }),
    ).not.toBe(
      lspServerConfigHash({
        ...baseConfig,
        args: ['--log', '--stdio'],
      }),
    );
  });

  // 【補足】実行時の挙動に影響するフィールド（source・command・trustRequired）が変わると
  // ハッシュが変わることを検証する。trustRequired（信頼済みワークスペースでのみ起動するか）の変更でも
  // サーバーを作り直す必要があるため、ハッシュ入力に含まれていなければならない。
  it('changes when runtime config fields change', () => {
    expect(
      lspServerConfigHash({ ...baseConfig, source: 'workspace' }),
    ).not.toBe(lspServerConfigHash({ ...baseConfig, source: 'extension' }));
    expect(
      lspServerConfigHash({
        ...baseConfig,
        command: 'other-server',
      }),
    ).not.toBe(lspServerConfigHash(baseConfig));

    expect(
      lspServerConfigHash({
        ...baseConfig,
        trustRequired: false,
      }),
    ).not.toBe(lspServerConfigHash(baseConfig));
  });
});
