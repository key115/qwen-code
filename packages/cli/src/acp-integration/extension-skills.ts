/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  authoredSkillName,
  qualifySkillName,
  type Config,
  type SkillConfig,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: 無効化（isActive === false）された拡張機能（extension）に含まれる
// スキルを判定するためのヘルパー群。ACP セッションで利用可能なスキル一覧から、
// 無効な拡張のスキルを除外するのに使う。
// 主な呼び出し元: packages/cli/src/acp-integration/session/Session.ts（inactiveExtensionSkillRefs と
// isInactiveExtensionSkill）。inactiveExtensionSkillNames は現状テスト
// （extension-skills.test.ts）からのみ参照されている。
// スキル名の表記には 2 種類ある: マニフェストに書かれた「作者表記（authored name）」と、
// レジストリ上の「拡張名:スキル名」形式（qualifySkillName、packages/core/src/skills/types.ts）。

// 【補足】拡張名とスキル名を NUL 文字（\0）で連結したキー。名前に現れない区切り文字を使うことで、
// 「a:b」+「c」と「a」+「b:c」のような組み合わせが衝突しないようにしている。
function extensionSkillRef(extensionName: string, skillName: string): string {
  return `${extensionName}\0${skillName}`;
}

// 【補足】無効な拡張に含まれる全スキルについて、(拡張名, 作者表記のスキル名) のキー集合を作る。
export function inactiveExtensionSkillRefs(config: Config): Set<string> {
  const refs = new Set<string>();
  for (const extension of config.getExtensions()) {
    if (extension.isActive) continue;
    for (const skill of extension.skills ?? []) {
      refs.add(extensionSkillRef(extension.name, skill.name));
    }
  }
  return refs;
}

// 【補足】無効な拡張に含まれる全スキルのレジストリ名（`拡張名:スキル名` の小文字）の集合を作る。
export function inactiveExtensionSkillNames(config: Config): Set<string> {
  const names = new Set<string>();
  for (const extension of config.getExtensions()) {
    if (extension.isActive) continue;
    for (const skill of extension.skills ?? []) {
      // Registry spelling, matching the live registry rows: callers compare
      // these against registry identities, where the authored spelling would
      // read as "not inactive" for a renamed skill (fail-open).
      // レジストリ表記（実際のレジストリ行と一致する形）を使う。呼び出し側はこれをレジストリ上の
      // 識別子と比較するため、作者表記のままだと名前が変わった（接頭辞付きの）スキルが
      // 「無効ではない」と判定され、本来ブロックすべきものが通ってしまう（fail-open）。
      names.add(qualifySkillName(extension.name, skill.name).toLowerCase());
    }
  }
  return names;
}

// 【補足】あるスキルが「無効な拡張に属するスキル」かを判定する。
// `Pick<SkillConfig, ...>` は SkillConfig 型から指定したプロパティだけを抜き出した型で、
// 呼び出し側は必要な 4 項目だけを持つオブジェクトを渡せばよい。
export function isInactiveExtensionSkill(
  skill: Pick<SkillConfig, 'extensionName' | 'level' | 'name' | 'authoredName'>,
  inactiveSkillRefs: Set<string>,
): boolean {
  return (
    skill.level === 'extension' &&
    skill.extensionName !== undefined &&
    // The ref set holds authored names because it is built from the manifest,
    // while the registry name carries the owner prefix.
    // 参照集合はマニフェストから作るので作者表記の名前を保持している。一方レジストリ上の名前には
    // 所有者（拡張名）の接頭辞が付いているため、authoredSkillName() で作者表記に戻して照合する。
    inactiveSkillRefs.has(
      extensionSkillRef(skill.extensionName, authoredSkillName(skill)),
    )
  );
}
