/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SkillLevel } from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';
import { extensionOwnerLabel } from '../../services/commandMetadata.js';

// 【補足】このファイルの役割: スキル（Skill）の出どころ（level: project/user/extension/bundled）を
// ユーザー向けのラベル文字列に変換する。拡張機能（extension）由来のスキルには拡張機能名を出す。
// 主な利用元: packages/cli/src/ui/commands/skillsCommand.ts、
// packages/cli/src/ui/components/views/SkillsList.tsx、
// packages/cli/src/ui/components/skills/SkillsManagerDialog.tsx。

// Call at render/command time, not module-load, so `/language` switches take effect.
// モジュール読み込み時ではなく描画時/コマンド実行時に呼ぶこと。そうすれば `/language` での
// 言語切り替えが反映される。
// 【補足】t() は呼び出し時点の言語で翻訳するため、結果を定数にキャッシュすると切替が効かなくなる。
export function levelLabel(level: SkillLevel): string {
  switch (level) {
    case 'project':
      return t('Project');
    case 'user':
      return t('User');
    case 'extension':
      return t('Extension');
    case 'bundled':
      return t('Bundled');
    default: {
      // 【補足】網羅性チェック（exhaustive check）。SkillLevel はユニオン型（'project' | 'user' | ...）で、
      // 全ケースを処理していれば level の型はここで never になる。新しい値が追加されて case を
      // 書き忘れると代入がコンパイルエラーになり、漏れに気付ける（Java の sealed + switch に近い）。
      const _exhaustive: never = level;
      return _exhaustive;
    }
  }
}

/**
 * The parenthesised origin shown next to a skill on the surfaces the user
 * reads — `(Extension: Rust)` for an extension skill, the bare level word for
 * everything else.
 *
 * An extension skill gets the owner rather than the level because the level
 * says nothing the reader can act on when several extensions are installed:
 * `(Extension)` on twenty rows does not tell you which one to go configure.
 * Every other level keeps its word, because there the level *is* the answer to
 * "where did this come from".
 *
 * The owner comes from `extensionOwnerLabel`, never from parsing `name` — `:`
 * is legal inside an authored skill name.
 *
 * 日本語
 * ユーザーが読む画面でスキルの横に表示する、括弧付きの出どころ表示。拡張機能のスキルなら
 * `(Extension: Rust)`、それ以外は単にレベル名を表示する。
 *
 * 拡張機能のスキルでレベルではなく所有者（拡張機能名）を出すのは、複数の拡張機能が
 * インストールされていると、レベルだけでは読み手が行動に移せる情報にならないため。
 * 20 行すべてに `(Extension)` と出ても、どの拡張機能を設定しに行けばよいか分からない。
 * 他のレベルではその語のままにする。そこではレベル自体が「これはどこから来たのか」への答えだから。
 *
 * 所有者は `extensionOwnerLabel` から得る。`name` を解析して得ることは決してしない
 * （作成者が付けたスキル名の中に `:` を含めることは許されているため）。
 */
export function skillOriginLabel(skill: {
  level: SkillLevel;
  /**
   * Never read. A `SkillConfig` variable already satisfies this parameter
   * structurally; the field is declared so an object literal that *does* name
   * one — the anti-reparse fixture in `skill-level-label.test.ts` — passes
   * excess-property checking.
   *
   * 日本語
   * 一度も読まれない。`SkillConfig` 型の変数は構造的にすでにこの引数型を満たすが、
   * name を明示したオブジェクトリテラル（`skill-level-label.test.ts` の「再解析しない」ことを
   * 確かめるテスト用データ）が余剰プロパティチェック（excess-property checking）を通るよう
   * 宣言している。
   * 【補足】TypeScript は構造的型付け（structural typing）で、Java のように型名ではなく形で互換性を
   * 判定する。ただしオブジェクトリテラルを直接渡す場合だけは未宣言のプロパティがエラーになる。
   */
  name?: string;
  extensionName?: string;
  extensionDisplayName?: string;
}): string {
  if (skill.level === 'extension') {
    return `(${extensionOwnerLabel({
      name: skill.extensionName,
      displayName: skill.extensionDisplayName,
    })})`;
  }
  // Delegated so the exhaustive level switch stays in one place.
  // 網羅的なレベルの switch を 1 か所にまとめておくため、levelLabel に委譲する。
  return `(${levelLabel(skill.level)})`;
}
