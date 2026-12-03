import { describe, expect, it } from 'vitest';
import type { DaemonWorkspaceSkillStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  filterSkills,
  preserveSkillSelection,
  skillExtensionLabel,
} from './skills-manager-logic';

// 【補足】このファイルの役割: スキル管理画面（SkillsManagerPage.tsx）の UI から切り出された
// 純粋関数（./skills-manager-logic.ts）の単体テスト。React を描画せず、入力と戻り値だけを検証する。
// - filterSkills: 検索語・レベル（提供元）・有効/無効でスキル一覧を絞り込む
// - preserveSkillSelection: 一覧更新後も選択中スキルを維持できるか判定する
// - skillExtensionLabel: 拡張機能の表示名を決める

// 【補足】テスト用の固定データ。skills[0] は拡張機能（extension）提供で表示名あり、
// skills[1] はユーザー（user）レベルで拡張機能なし・引数ヒント（argumentHint）付き。
const skills: DaemonWorkspaceSkillStatus[] = [
  {
    kind: 'skill',
    status: 'ok',
    name: 'frontend-design',
    description: 'Design interfaces',
    level: 'extension',
    modelInvocable: true,
    extensionName: 'design-pack',
    extensionDisplayName: 'Design Pack',
  },
  {
    kind: 'skill',
    status: 'ok',
    name: 'review',
    description: 'Review code',
    level: 'user',
    modelInvocable: false,
    argumentHint: '<path>',
  },
];

describe('skills manager logic', () => {
  // 【補足】検索語は「スキル名」だけに部分一致（大文字小文字は無視）することを確認する。
  // 拡張機能名（design-pack）や引数ヒント（<path>）では引っかからないこと、
  // レベル指定と検索語が AND 条件で効くことも検証している。
  it('filters skills by title and scope', () => {
    expect(filterSkills(skills, 'FRONTEND')).toEqual([skills[0]]);
    expect(filterSkills(skills, 'design-pack')).toEqual([]);
    expect(filterSkills(skills, '<path>')).toEqual([]);
    expect(filterSkills(skills, '', 'extension')).toEqual([skills[0]]);
    expect(filterSkills(skills, 'design', 'user')).toEqual([]);
  });

  // 【補足】有効/無効フィルタの検証。status が 'disabled' 以外（'ok'）は「有効」扱いになる。
  // 最後の 2 つは、レベルと状態の両条件を同時に満たすものだけが残ることを確認している。
  it('filters skills by enabled status', () => {
    // 【補足】`as const` を付けないと 'disabled' が string 型に広がり、status のユニオン型に代入できない。
    const disabledSkills = [
      skills[0],
      { ...skills[1], status: 'disabled' as const },
    ];
    expect(filterSkills(disabledSkills, '', 'all', 'enabled')).toEqual([
      disabledSkills[0],
    ]);
    expect(filterSkills(disabledSkills, '', 'all', 'disabled')).toEqual([
      disabledSkills[1],
    ]);
    expect(filterSkills(disabledSkills, '', 'user', 'disabled')).toEqual([
      disabledSkills[1],
    ]);
    expect(filterSkills(disabledSkills, '', 'extension', 'disabled')).toEqual(
      [],
    );
  });

  // 【補足】一覧の再読み込みで選択中スキルが消えた場合に、存在しない名前を選択したままにしないことの確認。
  it('preserves only a selection that still exists', () => {
    expect(preserveSkillSelection('review', skills)).toBe('review');
    expect(preserveSkillSelection('removed', skills)).toBeNull();
  });

  // 【補足】ラベルは 表示名 → 内部名（extensionName）→ '-'（拡張機能なし）の順にフォールバックする。
  // 表示名は画面表示専用で、検索（filterSkills）には使われない点を上のテストと合わせて担保している。
  it('uses the extension display name only for presentation', () => {
    expect(skillExtensionLabel(skills[0])).toBe('Design Pack');
    expect(
      skillExtensionLabel({
        ...skills[0],
        extensionDisplayName: undefined,
      }),
    ).toBe('design-pack');
    expect(skillExtensionLabel(skills[1])).toBe('-');
  });
});
