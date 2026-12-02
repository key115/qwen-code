/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed 拡張パッケージ（サーバー側で配布・実行される拡張機能。
// managed-package.ts 参照）に含まれる Skill（SKILL.md）の内容を検証・変換するヘルパー群。
// - parseManagedSkillContent(): Managed 環境で許可しないフロントマター項目を拒否してから解析する。
//   呼び出し元: managed-package.ts の compileManagedExtensionPackage()、
//   packages/cli/src/serve/managed-runtime-skill-source.ts。
// - extensionInstructionText() / managedSkillCatalogEntry(): 拡張機能のパス変数を
//   `extension://<id>` 形式の仮想 URI に置き換える。呼び出し元:
//   packages/cli/src/serve/hosted-harness-session/configuration-routes.ts、session-open.ts。

import type { ManagedPackageSkill } from './managed-package.js';
import { parseMarkdownCommand } from '../utils/markdown-command.js';
import { parseSkillContent } from '../skills/skill-load.js';

// 【補足】Managed 環境で互換性のない Skill を検出したときの専用例外。
// 呼び出し側（managed-package.ts）は instanceof でこの型を判別し、
// ManagedPackageCompatibilityError に包み直してパッケージ全体の非互換として扱う。
export class ManagedSkillCompatibilityError extends Error {}

// 【補足】SKILL.md の文字列を解析する。手順:
// 1. フロントマター（先頭の YAML メタデータ）を取り出す（無ければ空オブジェクト。`??` は null/undefined 時の既定値）。
// 2. ツール許可（allowed-tools）・フック・パス制限・引数定義など、Managed 環境では
//    安全に再現できない項目があれば例外にする。
// 3. model は 'inherit'（呼び出し元のモデルを継承）以外の上書きを禁止する。
// 4. 問題なければ通常の Skill パーサー（packages/core/src/skills/skill-load.ts の parseSkillContent）に委ねる。
// 戻り値の型は明示せず、parseSkillContent の戻り値型が推論される。
export function parseManagedSkillContent(content: string, file: string) {
  const metadata = parseMarkdownCommand(content).frontmatter ?? {};
  for (const key of [
    'allowedTools',
    'allowed-tools',
    'hooks',
    'paths',
    'arguments',
    'args-file',
  ]) {
    if (metadata[key] !== undefined)
      throw new ManagedSkillCompatibilityError(
        `Managed Skill field ${key} is unsupported.`,
      );
  }
  if (metadata['model'] !== undefined && metadata['model'] !== 'inherit')
    throw new ManagedSkillCompatibilityError(
      'Managed Skill model override is unsupported.',
    );
  return parseSkillContent(content, file);
}

// 【補足】Skill 本文やコンテキスト文中の `${extensionPath}` / `${CLAUDE_PLUGIN_ROOT}` を
// `extension://<extensionId>` に置換する。Managed 環境ではローカルの実パスをモデルに見せず、
// 仮想的な URI で拡張機能内のファイルを参照させるため。
// ここで '${...}' は通常の文字列リテラル（シングルクォート）なのでテンプレート展開はされない。
export function extensionInstructionText(
  body: string,
  extensionId: string,
): string {
  return body
    .replaceAll('${extensionPath}', `extension://${extensionId}`)
    .replaceAll('${CLAUDE_PLUGIN_ROOT}', `extension://${extensionId}`);
}

// 【補足】Managed パッケージの Skill 1 件を、ホスト側セッションへ渡すカタログ項目（snake_case のキー）に変換する。
// asset_directory は Skill のディレクトリ（末尾の `/` を正規化）を `extension://<id>/<dir>/` 形式で表す。
export function managedSkillCatalogEntry(
  skill: ManagedPackageSkill,
  extensionId: string,
) {
  return {
    name: skill.name,
    description: skill.description,
    body: extensionInstructionText(skill.body, extensionId),
    model_invocable: skill.model_invocable,
    user_invocable: skill.user_invocable,
    asset_directory: `extension://${extensionId}/${skill.assetDirectory.replace(/\/$/u, '')}/`,
  };
}

// 【補足】Managed Skill 本文の最大サイズ（512 KiB）。managed-package-import.ts での取り込み時と
// packages/cli/src/serve/hosted-skill-catalog.ts のカタログ検証で上限チェックに使われる。
export const MANAGED_SKILL_BODY_MAX_BYTES = 512 * 1024;
