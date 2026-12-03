/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { extensionInstructionText } from '@qwen-code/qwen-code-core/extension/managed-skill-content.js';
import { describe, expect, it } from 'vitest';
import {
  extensionToolDeclaration,
  extensionToolInput,
} from './hosted-extension-tool-context.js';

// 【補足】このファイルの役割: hosted-extension-tool-context.ts の 2 関数を単体テストする。
// - extensionToolInput: モデルが渡したツール引数（extension_source / extension_context）を検証し、
//   内部専用の managedExtension メタデータ（セッション ID・設定リビジョン・ピン）へ変換する
// - extensionToolDeclaration: モデルに見せるツール宣言へ「選択可能なパッケージピン」を追加する
// どちらも packages/cli/src/serve/hosted-workspace-tool-turn.ts から呼ばれ、
// 拡張機能パッケージの読み取り専用アセットを既存ツール（read_file / glob / Shell）で読ませるための仕組み。
// モデルの入力は信用できないため、「なりすまし・古いピン・書き込み・パス脱出」を拒否できるかが検証の中心。

// 【補足】テスト共通のフィクスチャ。
// - source: モデルが指定する公開ピン（拡張 ID・パッケージリビジョン・digest の完全一致指定）
// - pin: source に非公開の settingsRevision（設定のリビジョン）を足した内部用ピン。モデルには見せない
// - config: Session の拡張機能設定（設定リビジョン 7、選択済みパッケージ 1 件）

const source = {
  extensionId: 'one',
  packageRevision: 2,
  packageDigest: 'a'.repeat(64),
};
const pin = { ...source, settingsRevision: 3 };
const config = {
  revision: 7,
  packages: [{ pin, assetRoot: 'extension://one/' }],
};

describe('Hosted extension native tool context', () => {
  // 【補足】正常系: モデルが選んだピンが選択済みパッケージと一致すれば、
  // extension_source / extension_context が取り除かれ、managedExtension（セッション ID・
  // 設定リビジョン 7・非公開の settingsRevision 入りの pin）に置き換わることを確認する。
  // 拡張指定が無い通常の呼び出しは引数がそのまま返る（既存の動作を壊さない）ことも確認する。
  it('binds a model-selected exact package to the current Harness revision and private settings pin', () => {
    expect(
      extensionToolInput('root', config, 'read_file', {
        file_path: 'asset.txt',
        extension_source: source,
      }),
    ).toEqual({
      file_path: 'asset.txt',
      managedExtension: { harnessSessionId: 'root', configRevision: 7, pin },
    });
    expect(
      extensionToolInput('root', config, 'run_shell_command', {
        command: 'pwd',
        extension_context: source,
      }),
    ).toMatchObject({ command: 'pwd', managedExtension: { pin } });
    expect(
      extensionToolInput('root', config, 'read_file', {
        file_path: 'workspace.txt',
      }),
    ).toEqual({ file_path: 'workspace.txt' });
  });

  // 【補足】異常系: 次の入力をすべて例外にすることを確認する（as const でタプル型として固定）。
  // 1. managedExtension を直接渡す（内部メタデータのなりすまし）
  // 2. パッケージリビジョンが古いピン（stale pin）
  // 3. 非公開の settingsRevision を含むピン（キー集合が公開ピンと一致しない）
  // 4. write_file への指定（アセットは読み取り専用）
  // 5. Shell に extension_source を渡す（Shell は extension_context のみ）
  // 6. read_file に extension_context を渡す（逆の組み合わせ）
  // 7-8. Shell のバックグラウンド実行・モニター実行（フォアグラウンドのみ許可）
  it('rejects fabricated private metadata, stale pins, writes, and background execution', () => {
    for (const [tool, input] of [
      ['read_file', { managedExtension: { pin } }],
      ['read_file', { extension_source: { ...source, packageRevision: 1 } }],
      ['read_file', { extension_source: pin }],
      ['write_file', { extension_source: source }],
      ['run_shell_command', { extension_source: source }],
      ['read_file', { extension_context: source }],
      ['run_shell_command', { extension_context: source, is_background: true }],
      ['run_shell_command', { extension_context: source, is_monitor: true }],
    ] as const)
      expect(() => extensionToolInput('root', config, tool, input)).toThrow();
  });

  // 【補足】ツール宣言の拡張を検証する。
  // - extension_source に、選択済みピンと完全一致する const だけを oneOf で許す Schema が付く
  // - 元の宣言オブジェクトは変更されない（structuredClone した複製に追加している）
  // - 非公開の settingsRevision はモデルに見せる宣言に一切含まれない
  // - 対象外ツール（write_file）は同じ Schema オブジェクトをそのまま返す（toBe で同一参照を確認）
  it('publishes only public pin selectors without mutating the original native schema', () => {
    const declaration = {
      name: 'read_file',
      description: 'Read',
      parametersJsonSchema: {
        type: 'object',
        properties: { file_path: { type: 'string' } },
      },
    };
    const augmented = extensionToolDeclaration(declaration, config);
    expect(augmented.parametersJsonSchema).toMatchObject({
      properties: {
        extension_source: {
          additionalProperties: false,
          required: ['extensionId', 'packageRevision', 'packageDigest'],
          oneOf: [
            {
              properties: {
                extensionId: { const: 'one' },
                packageRevision: { const: 2 },
                packageDigest: { const: 'a'.repeat(64) },
              },
            },
          ],
        },
      },
    });
    expect(declaration.parametersJsonSchema.properties).not.toHaveProperty(
      'extension_source',
    );
    expect(JSON.stringify(augmented)).not.toContain('settingsRevision');
    expect(
      extensionToolDeclaration({ ...declaration, name: 'write_file' }, config)
        .parametersJsonSchema,
    ).toBe(declaration.parametersJsonSchema);
  });

  // 【補足】アセットパスの扱いを検証する。
  // - 指示文中の ${extensionPath} / ${CLAUDE_PLUGIN_ROOT} は extension://one/ に置換され、
  //   実行環境（Runtime）の実パスはモデルに漏れない
  // - extension://one/... は read_file / glob ではパッケージ相対パスに正規化される
  // - 別の拡張 ID を指すパスや、../ でパッケージ外へ抜けようとするパスは拒否される
  it('maps instruction assets to the selected logical package without exposing a Runtime path', () => {
    expect(
      extensionInstructionText(
        'Read ${extensionPath}/references/guide.md and ${CLAUDE_PLUGIN_ROOT}/data.txt',
        'one',
      ),
    ).toBe(
      'Read extension://one/references/guide.md and extension://one/data.txt',
    );
    expect(
      extensionToolInput('root', config, 'read_file', {
        extension_source: source,
        file_path: 'extension://one/references/guide.md',
      }),
    ).toMatchObject({
      file_path: 'references/guide.md',
      managedExtension: { pin },
    });
    expect(
      extensionToolInput('root', config, 'glob', {
        extension_source: source,
        path: 'extension://one/references',
        pattern: '**/*.md',
      }),
    ).toMatchObject({ path: 'references', pattern: '**/*.md' });
    for (const file_path of [
      'extension://other/data.txt',
      'extension://one/../private.txt',
      'extension://one//../../private.txt',
    ])
      expect(() =>
        extensionToolInput('root', config, 'read_file', {
          extension_source: source,
          file_path,
        }),
      ).toThrow();
  });
});
