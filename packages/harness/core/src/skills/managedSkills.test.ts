/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillManager } from './skillManager.js';
import type { ManagedSkillResource } from '../config/managedResources.js';
import type { SkillDefinition } from '@qwen-code/resource';

// 【補足】このファイルの役割: SkillManager（skillManager.ts）の「管理対象スキル（managed skills）」
// の扱いを検証するテスト。管理対象スキルとは、企業・組織の管理者などが配布するスキルで、
// ManagedSkillResource（../config/managedResources.ts）として discoverSkills({ managedSkills }) に渡される。
// 主に次の仕様を確認する:
//   - 同名（大文字小文字を無視）の通常スキルより管理対象スキルが優先される（上書き）
//   - 管理対象が撤回されれば通常スキルが復活する
//   - 無効化・表示可否は通常の設定（settings.skills.disabled）ではなく管理ポリシーに従う
// 実際の SKILL.md を一時ディレクトリに書き出して読み込ませる（ファイル読み込みはモックしない）。

let root: string;
let resource: ManagedSkillResource;
let manager: SkillManager;
// 【補足】各テストの前に、frontmatter（--- で囲まれた YAML ヘッダー）付きの SKILL.md を作り、
// それを指す管理対象リソース 'review'（id: s1）を用意する。
// frontmatter の name は「表示名（displayName）」として使われ、リソースの name='review' がスキル名になる。
// setDisableBuiltinSkills(true) は組み込みスキルを読まないようにし、テスト結果を管理対象/通常スキルだけに絞るため。
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'managed-skills-'));
  const filePath = join(root, 'SKILL.md');
  await writeFile(
    filePath,
    '---\nname: Display title\ndescription: Review changes\n---\nReview supporting files.',
  );
  resource = {
    id: 's1',
    name: 'review',
    filePath,
    sourceId: 'identity',
    userVisible: true,
    userCanDisable: true,
    disabled: false,
  };
  manager = new SkillManager();
  manager.setDisableBuiltinSkills(true);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
// 【補足】比較用の「通常スキル（ユーザー配置のスキル）」を作るヘルパー。
// name を変えて大文字小文字違いの同名スキルを作り、管理対象との衝突を再現する。
const ordinary = (name = 'review'): SkillDefinition => ({
  name,
  description: 'ordinary',
  location: '/ordinary/SKILL.md',
  skillRoot: '/ordinary',
  body: 'ordinary',
  source: 'user',
});

describe('managed Skill discovery', () => {
  // 【補足】通常スキル 'REVIEW'（静的に発見されたもの）と動的発見スキル 'Review' が、
  // 大文字小文字を無視して同名の管理対象 'review' に置き換えられ、一覧に 1 件だけ残ることを検証する。
  // その後 managedSkills を空にして再発見すると、隠れていた通常スキル（body='ordinary'）が復活する。
  // 管理者がスキル配布をやめたときにユーザー自身のスキルが失われないことを保証するテスト。
  it('overrides normalized static, bundled and dynamic names, restoring ordinary candidates after withdrawal', async () => {
    await manager.discoverSkills({
      resourceSkills: [ordinary('REVIEW')],
      managedSkills: [resource],
    });
    manager.addDynamicSkills('/dynamic', [ordinary('Review')]);
    expect(
      manager
        .getAllSkills()
        .filter((skill) => skill.name.toLowerCase() === 'review'),
    ).toHaveLength(1);
    expect(manager.getSkill('review')).toMatchObject({
      displayName: 'Display title',
      managed: { id: 's1' },
    });
    await manager.discoverSkills({
      resourceSkills: [ordinary('REVIEW')],
      managedSkills: [],
    });
    expect(manager.getSkill('Review')?.body).toBe('ordinary');
  });

  // 【補足】管理対象スキル同士で名前が衝突した場合（'review' と 'Review'）、後から来た方（s3）が勝ち、
  // かつ一覧での位置も後のもの（'middle' の後ろ）になることを検証する。
  // 実装は Map で delete してから set し直すため、挿入順が「最後の勝者」の位置に更新される。
  it('keeps the last case-insensitive managed winner and its insertion order', async () => {
    await manager.discoverSkills({
      resourceSkills: [ordinary('keep'), ordinary('REVIEW')],
      managedSkills: [
        resource,
        { ...resource, id: 's2', name: 'middle' },
        { ...resource, id: 's3', name: 'Review' },
      ],
    });
    manager.addDynamicSkills('/dynamic', [ordinary('review')]);
    expect(manager.getAllSkills().map((skill) => skill.name)).toEqual([
      'keep',
      'middle',
      'Review',
    ]);
    expect(manager.getSkill('Review')?.managed?.id).toBe('s3');
  });

  // 【補足】userCanDisable=false の管理対象は「ロック」されたスキル。リソース側で disabled=true でも、
  // ユーザー設定 setDisabledSkills(['review']) でも無効化されず、常に有効であることを検証する。
  // 管理者が強制配布したスキルをユーザーが止められないようにするための仕様。
  it('does not let ordinary disabled settings disable a locked managed candidate', async () => {
    await manager.discoverSkills({
      managedSkills: [{ ...resource, userCanDisable: false, disabled: true }],
    });
    manager.setDisabledSkills(['review']);
    expect(manager.getSkill('review')?.disabled).toBe(false);
    expect(manager.getSkills().map((skill) => skill.name)).toContain('review');
  });

  // 【補足】ユーザーが無効化できる管理対象スキルの有効/無効は、名前ベースの通常設定
  // （setDisabledSkills）ではなく、管理側のリソースが持つ disabled フラグで決まることを検証する。
  it('uses the enterprise disable preference rather than ordinary name settings', async () => {
    await manager.discoverSkills({ managedSkills: [resource] });
    manager.setDisabledSkills(['review']);
    expect(manager.getSkill('review')?.disabled).toBe(false);
    await manager.discoverSkills({
      managedSkills: [{ ...resource, disabled: true }],
    });
    expect(manager.getSkill('review')?.disabled).toBe(true);
  });

  // 【補足】userVisible=false の管理対象は UI の一覧（getDisplayableSkills / getAllDiscoveredSkills）には
  // 出ないが、モデルが使えるスキル一覧（getSkills）には残ることを検証する。
  // 非表示 = ロック扱いなので disabled=true も無視される。
  it('hides user management without hiding model execution', async () => {
    await manager.discoverSkills({
      managedSkills: [{ ...resource, userVisible: false, disabled: true }],
    });
    expect(manager.getDisplayableSkills()).toEqual([]);
    expect(manager.getAllDiscoveredSkills()).toEqual([]);
    expect(manager.getSkills().map((skill) => skill.name)).toContain('review');
  });

  // 【補足】管理対象スキルでも SKILL.md の frontmatter の制約が保持されることを検証する:
  //   - disable-model-invocation: true → モデルからの自動呼び出し不可
  //   - user-invocable: false → ユーザーの UI 一覧に出さない
  // さらにセッション単位の許可リスト（setSessionSkillAllowlist）に含まれなければ
  // メインセッションでは使えない（管理対象だからといって許可リストを素通りしない）。
  it('keeps frontmatter invocation constraints and explicit session allowlists', async () => {
    await writeFile(
      resource.filePath,
      '---\ndescription: Review\ndisable-model-invocation: true\nuser-invocable: false\n---\nReview.',
    );
    await manager.discoverSkills({ managedSkills: [resource] });
    expect(manager.getSkill('review')).toMatchObject({
      disableModelInvocation: true,
      userInvocable: false,
    });
    expect(manager.getDisplayableSkills()).toEqual([]);
    manager.setSessionSkillAllowlist(['other']);
    expect(manager.isSkillAllowedForMainSession('review')).toBe(false);
  });
});
