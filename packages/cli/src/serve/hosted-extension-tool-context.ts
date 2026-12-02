/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionDeclaration } from '@google/genai';
import {
  parseManagedExtensionPin,
  type ManagedExtensionPin,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import { normalizeWorkspaceRelativePath } from './managed-workspace-binding.js';

// 【補足】このファイルの役割: Session で選択された拡張機能パッケージの読み取り専用アセットに、
// 既存ツール（read_file / glob / run_shell_command）からアクセスできるようにする。
// - extensionToolDeclaration: モデルに見せるツール宣言へ extension_source /
//   extension_context 引数を追加する
// - extensionToolInput: モデルが渡した引数を検証し、内部用の managedExtension メタデータへ変換する
// どちらも packages/cli/src/serve/hosted-workspace-tool-turn.ts から呼ばれる。
// 変換後の managedExtension は packages/cli/src/serve/managed-runtime-tool-executor.ts が読み取る。

// 【補足】Session の拡張機能設定。revision は設定のリビジョン番号、packages は
// 選択されたパッケージのピン（ID・リビジョン・digest の完全一致指定）と、そのアセットの配置ルート。
export interface HostedExtensionToolConfig {
  readonly revision: number;
  readonly packages: ReadonlyArray<{
    readonly pin: ManagedExtensionPin;
    readonly assetRoot: string;
  }>;
}

// 【補足】パッケージピンを表す JSON Schema。packageDigest は SHA-256 の 16 進 64 文字。
const sourceSchema = {
  type: 'object',
  properties: {
    extensionId: { type: 'string' },
    packageRevision: { type: 'integer', minimum: 1 },
    packageDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  },
  required: ['extensionId', 'packageRevision', 'packageDigest'],
  additionalProperties: false,
};

// 【補足】拡張機能パッケージが選択されていて、かつ対象ツールが read_file / glob /
// run_shell_command の場合だけ、ツールのパラメーター Schema を複製（structuredClone）して
// 追加の引数を足す。Shell には extension_context、それ以外には extension_source を追加し、
// oneOf で「選択済みピンのいずれか 1 つと完全一致」に制限する。説明文にも使い方を追記する。
// 元の tool オブジェクトは変更しない（イミュータブル）。
export function extensionToolDeclaration(
  tool: FunctionDeclaration,
  config?: HostedExtensionToolConfig,
): FunctionDeclaration {
  if (
    !config?.packages.length ||
    !['read_file', 'glob', 'run_shell_command'].includes(tool.name ?? '')
  )
    return tool;
  const schema = structuredClone(tool.parametersJsonSchema) as {
    properties: Record<string, unknown>;
  };
  schema.properties[
    tool.name === 'run_shell_command' ? 'extension_context' : 'extension_source'
  ] = {
    ...sourceSchema,
    oneOf: config.packages.map(({ pin }) => ({
      properties: {
        extensionId: { const: pin.extensionId },
        packageRevision: { const: pin.packageRevision },
        packageDigest: { const: pin.packageDigest },
      },
    })),
  };
  return {
    ...tool,
    parametersJsonSchema: schema,
    description: `${tool.description ?? ''} Select one of the listed exact extension pins to read its read-only assets using a package-relative path or extension://<extensionId>/<path>. For Shell, select extension_context and use $QWEN_EXTENSION_ROOT for package files; cwd stays the Session working directory.`,
  };
}

// 【補足】モデルからのツール引数を実行用の引数へ変換する。手順:
// 1. extension_source / extension_context を取り除いた通常引数（ordinary）を作る
// 2. モデルが内部専用の managedExtension を直接渡してきたら拒否（なりすまし防止）
// 3. 拡張指定が無ければ通常引数をそのまま返す
// 4. ツールと引数の組み合わせ（Shell は context、read_file/glob は source）を検証
// 5. ピンが Session 設定で選択済みのパッケージと完全一致するか確認
// 6. read_file/glob では `extension://<id>/<path>` をパッケージ相対パスへ正規化
//    （別の拡張機能 ID を指していたら拒否）
// 7. Shell はフォアグラウンド実行のみ許可（バックグラウンド・モニターは拒否）
// 8. 通常引数に managedExtension（セッション ID・設定リビジョン・ピン）を付けて返す
export function extensionToolInput(
  harnessSessionId: string,
  config: HostedExtensionToolConfig | undefined,
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const { extension_source: source, extension_context: context } = input;
  const ordinary: Record<string, unknown> = { ...input };
  delete ordinary['extension_source'];
  delete ordinary['extension_context'];
  if (Object.hasOwn(input, 'managedExtension'))
    throw new Error('Private extension tool metadata is not a model argument.');
  if (source === undefined && context === undefined) return ordinary;
  const shell = toolName === 'run_shell_command';
  if (
    (!shell && !['read_file', 'glob'].includes(toolName)) ||
    (shell ? source !== undefined : context !== undefined) ||
    !config
  )
    throw new Error('This tool does not admit the selected extension context.');
  const requested = shell ? context : source;
  if (
    !requested ||
    typeof requested !== 'object' ||
    Array.isArray(requested) ||
    Object.keys(requested).sort().join(',') !==
      'extensionId,packageDigest,packageRevision'
  )
    throw new Error('Select an exact extension package pin.');
  const pin = parseManagedExtensionPin(requested);
  const selected = config.packages.find(
    (entry) =>
      entry.pin.extensionId === pin.extensionId &&
      entry.pin.packageRevision === pin.packageRevision &&
      entry.pin.packageDigest === pin.packageDigest,
  );
  if (!selected)
    throw new Error(
      'The extension package is not selected in this Session configuration.',
    );
  if (!shell) {
    for (const field of ['file_path', 'path', 'pattern']) {
      const value = ordinary[field];
      if (typeof value !== 'string' || !value.startsWith('extension://'))
        continue;
      const prefix = `extension://${pin.extensionId}/`;
      if (!value.startsWith(prefix))
        throw new Error('Asset path names another extension.');
      ordinary[field] = normalizeWorkspaceRelativePath(
        value.slice(prefix.length),
      );
    }
  }
  if (
    shell &&
    (ordinary['is_background'] === true || ordinary['is_monitor'] === true)
  )
    throw new Error('Extension Shell requires a foreground invocation.');
  return {
    ...ordinary,
    managedExtension: {
      harnessSessionId,
      configRevision: config.revision,
      pin: selected.pin,
    },
  };
}
