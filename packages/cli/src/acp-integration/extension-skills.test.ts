/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: extension-skills.ts のヘルパー群の単体テスト。拡張機能（extension）が
// 無効（isActive: false）なとき、その拡張が提供するスキル（skill）をクライアントへの一覧や実行対象から
// 除外するために使われる。主な利用箇所: acp-integration/acpAgent.ts と session/Session.ts。
//  - inactiveExtensionSkillRefs(): 無効な拡張の「拡張名 + スキル名」の参照集合を作る
//  - inactiveExtensionSkillNames(): 無効な拡張のスキルをレジストリ名（`拡張名:スキル名` の小文字）で集める
//  - isInactiveExtensionSkill(): あるスキルが無効な拡張のものか判定する
// 判定を誤ると、無効化したはずの拡張のスキルが使えてしまう（fail-open）ので境界条件を固定している。
import type { Config, SkillConfig } from '@qwen-code/qwen-code-core';
import { describe, expect, it } from 'vitest';

import {
  inactiveExtensionSkillNames,
  inactiveExtensionSkillRefs,
  isInactiveExtensionSkill,
} from './extension-skills.js';

// 【補足】getExtensions() だけを持つ最小限の Config モック。
function configWithExtensions(
  extensions: ReturnType<Config['getExtensions']>,
): Config {
  return {
    getExtensions: () => extensions,
  } as unknown as Config;
}

// 【補足】`ReturnType<...>[number]` は「getExtensions() の戻り値配列の要素型」を取り出す型演算。
type TestExtension = ReturnType<Config['getExtensions']>[number];

// 【補足】name と isActive を必須、それ以外を任意として拡張機能オブジェクトを組み立てる。
// `Pick`/`Partial`/`Omit` は既存の型から必要なプロパティだけ抜き出す・任意化するユーティリティ型。
function extension(
  fields: Pick<TestExtension, 'isActive' | 'name'> &
    Partial<Omit<TestExtension, 'isActive' | 'name'>>,
): TestExtension {
  return {
    id: fields.name,
    version: '1.0.0',
    path: `/extensions/${fields.name}`,
    config: { name: fields.name, version: '1.0.0' },
    contextFiles: [],
    ...fields,
  };
}

// 【補足】判定対象となるスキル（レジストリ側の行）の最小表現。level の既定は 'extension'。
function skill(
  name: string,
  extensionName: string,
  level: SkillConfig['level'] = 'extension',
): Pick<SkillConfig, 'extensionName' | 'level' | 'name'> {
  return { name, extensionName, level };
}

// 【補足】拡張のマニフェストに載るスキル定義（SKILL.md 由来）の偽データ。
function extensionSkill(name: string): SkillConfig {
  return {
    name,
    description: `${name} description`,
    body: `${name} body`,
    filePath: `/skills/${name}/SKILL.md`,
    level: 'extension',
  };
}

describe('extension skill activity helpers', () => {
  it('matches skills from inactive extensions only by canonical name', () => {
    // 【補足】照合は拡張の正式名（name）で行い、表示名（displayName）では行わない。
    // 表示名が同じ有効な拡張があっても、そのスキルを誤って無効扱いしないことを確認する。
    const refs = inactiveExtensionSkillRefs(
      configWithExtensions([
        extension({
          name: 'canonical-ext',
          displayName: 'Shared Display',
          isActive: false,
          skills: [extensionSkill('audit')],
        }),
        extension({
          name: 'active-ext',
          displayName: 'Shared Display',
          isActive: true,
          skills: [extensionSkill('audit')],
        }),
      ]),
    );

    expect(
      isInactiveExtensionSkill(skill('audit', 'canonical-ext'), refs),
    ).toBe(true);
    expect(
      isInactiveExtensionSkill(skill('audit', 'Shared Display'), refs),
    ).toBe(false);
    expect(isInactiveExtensionSkill(skill('audit', 'active-ext'), refs)).toBe(
      false,
    );
  });

  it('matches a registry-qualified skill through its authored name', () => {
    // The registry names an extension skill `ext:audit` while the manifest —
    // what `inactiveExtensionSkillRefs` reads — keeps `audit`. Without the
    // authored-name fallback the lookup misses, which reads as "not inactive"
    // and would expose an inactive extension's skill.
    // レジストリは拡張スキルを `ext:audit` と名付けるが、マニフェスト（`inactiveExtensionSkillRefs` が
    // 読むもの）は `audit` のまま。作者が付けた名前（authoredName）へのフォールバックが無いと照合に失敗し、
    // 「無効ではない」と判断されて、無効な拡張のスキルが露出してしまう。
    const refs = inactiveExtensionSkillRefs(
      configWithExtensions([
        extension({
          name: 'ext',
          isActive: false,
          skills: [extensionSkill('audit')],
        }),
      ]),
    );

    expect(
      isInactiveExtensionSkill(
        {
          name: 'ext:audit',
          authoredName: 'audit',
          level: 'extension',
          extensionName: 'ext',
        },
        refs,
      ),
    ).toBe(true);
  });

  it('ignores skills from active extensions', () => {
    // 【補足】有効な拡張のスキルは無効扱いにならない。
    const refs = inactiveExtensionSkillRefs(
      configWithExtensions([
        extension({
          name: 'active-ext',
          isActive: true,
          skills: [extensionSkill('audit')],
        }),
      ]),
    );

    expect(isInactiveExtensionSkill(skill('audit', 'active-ext'), refs)).toBe(
      false,
    );
  });

  it('collects inactive extension skill registry names', () => {
    // 【補足】無効な拡張のスキルだけが `拡張名:スキル名` の小文字形式で集められる。
    const names = inactiveExtensionSkillNames(
      configWithExtensions([
        extension({
          name: 'inactive-ext',
          isActive: false,
          skills: [extensionSkill('Audit')],
        }),
        extension({
          name: 'active-ext',
          isActive: true,
          skills: [extensionSkill('Review')],
        }),
      ]),
    );

    expect(names).toEqual(new Set(['inactive-ext:audit']));
  });

  it('ignores non-extension skills', () => {
    // 【補足】level が 'user' など拡張以外のスキルは、名前が一致しても無効扱いにしない。
    const refs = inactiveExtensionSkillRefs(
      configWithExtensions([
        extension({
          name: 'inactive-ext',
          isActive: false,
          skills: [extensionSkill('audit')],
        }),
      ]),
    );

    expect(
      isInactiveExtensionSkill(skill('audit', 'inactive-ext', 'user'), refs),
    ).toBe(false);
  });
});
