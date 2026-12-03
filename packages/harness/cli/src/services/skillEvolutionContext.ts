/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SkillDefinition, SkillSource } from '@qwen-code/core';
import path from 'node:path';

// 【補足】このファイルの役割: 現在有効なスキル一覧から、スキル進化（skill evolution: スキルを
// 自動改善する仕組み【推測】）の処理に渡す「スキル ID と取得元」「スキルが置かれたディレクトリ」
// の一覧を作る純粋関数を提供する。
// packages/harness/cli/daemon-host.ts から再公開され、CLI 外の製品側デーモンが利用する
// （このリポジトリ内では skillEvolutionContext.test.ts からも参照される）。
type ActiveSkillEvolutionEntry = {
  readonly skill: Pick<
    SkillDefinition,
    'name' | 'location' | 'source'
  >;
};

interface ActiveSkillEvolutionSkill {
  readonly id: string;
  readonly source: SkillSource | undefined;
}

interface ActiveSkillEvolutionRoot {
  readonly id: string;
  readonly dir: string;
}

interface ActiveSkillEvolutionContext {
  readonly skills: readonly ActiveSkillEvolutionSkill[];
  readonly roots: readonly ActiveSkillEvolutionRoot[];
}

export function collectActiveSkillEvolutionContext(
  entries: readonly ActiveSkillEvolutionEntry[],
): ActiveSkillEvolutionContext {
  const skills = entries.map(({ skill }) => ({
    id: skill.name,
    source: skill.source,
  }));
  // 【補足】スキル定義ファイルの親ディレクトリ単位で重複を除く。同じディレクトリに
  // 複数スキルがある場合は最初に現れたスキル名を root の id とする（Map は挿入順を保持する）。
  const rootsByDir = new Map<string, ActiveSkillEvolutionRoot>();
  for (const { skill } of entries) {
    const dir = path.dirname(skill.location);
    if (!rootsByDir.has(dir)) {
      rootsByDir.set(dir, { id: skill.name, dir });
    }
  }
  const roots = [...rootsByDir.values()];
  return { skills, roots };
}
