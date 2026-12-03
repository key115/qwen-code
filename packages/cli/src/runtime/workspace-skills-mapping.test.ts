/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { SkillConfig } from '@qwen-code/qwen-code-core';
import { mapSkillConfigToStatus } from './workspace-skills-mapping.js';

// 【補足】このファイルの役割: mapSkillConfigToStatus()（スキル設定 SkillConfig を /workspace/skills API の
// レスポンス形式へ変換する関数）の単体テスト。呼び出し元は serve/workspace-skills-status.ts と acp-integration/acpAgent.ts。
// 有効/無効の判定、任意フィールドを「値があるときだけ出す」規則、拡張機能の接頭辞付きスキル名の照合を検証する。

// 【補足】テスト用の SkillConfig を作るヘルパー。既定値に overrides を上書きする。
// Partial<T> は T の全プロパティを省略可能にした型（必要な項目だけ渡せる）。

function makeSkill(overrides: Partial<SkillConfig> = {}): SkillConfig {
  return {
    name: 'review',
    description: 'Review changed code',
    level: 'bundled',
    filePath: '/skills/review/SKILL.md',
    body: 'Review instructions',
    ...overrides,
  };
}

describe('mapSkillConfigToStatus', () => {
  // 【補足】通常のスキルが status: 'ok'、modelInvocable: true（モデルが自動で呼べる）として、主要フィールドとともに変換されること。
  it('maps an invocable skill to an ok status with its core fields', () => {
    const status = mapSkillConfigToStatus(
      makeSkill({ argumentHint: '[pr-number]' }),
    );

    expect(status).toEqual({
      kind: 'skill',
      status: 'ok',
      name: 'review',
      description: 'Review changed code',
      level: 'bundled',
      modelInvocable: true,
      argumentHint: '[pr-number]',
      installedPath: '/skills/review/SKILL.md',
    });
  });

  // 【補足】disableModelInvocation（モデルからの自動呼び出し禁止）のスキルも、ユーザーが手動で使えるので status は 'ok' のまま。
  it('keeps a disable-model-invocation skill available for manual use', () => {
    const status = mapSkillConfigToStatus(
      makeSkill({ name: 'internal', disableModelInvocation: true }),
    );

    expect(status.status).toBe('ok');
    expect(status.modelInvocable).toBe(false);
    expect(status.name).toBe('internal');
  });

  // 【補足】userInvocable は false（手動呼び出し不可）のときだけ出力され、既定（可）ではプロパティ自体が無いこと。
  it('only emits userInvocable when manual invocation is disabled', () => {
    expect(mapSkillConfigToStatus(makeSkill())).not.toHaveProperty(
      'userInvocable',
    );
    expect(
      mapSkillConfigToStatus(makeSkill({ userInvocable: false })),
    ).toMatchObject({ userInvocable: false });
  });

  // 【補足】設定で無効化されたスキルは status: 'disabled' になり、理由（disabledReason）と
  // ロックしている設定スコープ（lockedScope）が付くこと。
  it('marks a settings-disabled skill as disabled', () => {
    const status = mapSkillConfigToStatus(
      makeSkill({ name: 'internal' }),
      new Map([['internal', { reason: 'hard', lockedScope: 'user' }]]),
    );

    expect(status.status).toBe('disabled');
    expect(status.modelInvocable).toBe(true);
    expect(status.name).toBe('internal');
    expect(status.disabledReason).toBe('hard');
    expect(status.lockedScope).toBe('user');
  });

  it('reports a legacy bare disable entry as the one blocking a prefixed skill', () => {
    // The disablement map is keyed by settings-entry name, so the row for a
    // skill registered as `acme:pdf` has to be found under either spelling.
    // A miss reads as "nothing blocks this", and the row offers a toggle
    // that appears to do nothing.
    // 無効化マップのキーは設定エントリの名前なので、`acme:pdf` として登録されたスキルの行は
    // どちらの表記（接頭辞付き `acme:pdf` / 旧形式の素の `pdf`）でも見つけられなければならない。
    // 見つけ損なうと「何もブロックしていない」と表示され、押しても何も起きないように見えるトグルが出てしまう。
    const disablements = new Map([
      ['pdf', { reason: 'hard', lockedScope: 'user' } as const],
    ]);

    expect(
      mapSkillConfigToStatus(
        makeSkill({
          name: 'acme:pdf',
          authoredName: 'pdf',
          level: 'extension',
          extensionName: 'acme',
        }),
        disablements,
      ),
    ).toMatchObject({
      status: 'disabled',
      name: 'acme:pdf',
      disabledReason: 'hard',
      lockedScope: 'user',
    });
  });

  it('does not blame a prefixed disable entry on a different skill of the same authored name', () => {
    // `other:pdf` is a restriction on another extension's skill. Matching the
    // authored part alone would disable this row for a rule that is not about
    // it — and the same mistake in the reverse direction is a privilege
    // escalation, so the pair is checked both ways.
    // `other:pdf` は別の拡張機能のスキルに対する制限である。作者が付けた名前部分（pdf）だけで照合すると、
    // 自分とは関係ないルールでこの行が無効化されてしまう。逆方向の同じ間違いは権限昇格
    // （本来無効のスキルが有効扱いになる）になるので、組み合わせは両方向で確認する。
    const disablements = new Map([['other:pdf', { reason: 'hard' } as const]]);

    expect(
      mapSkillConfigToStatus(
        makeSkill({
          name: 'acme:pdf',
          authoredName: 'pdf',
          level: 'extension',
          extensionName: 'acme',
        }),
        disablements,
      ),
    ).not.toHaveProperty('disabledReason');
  });

  // 【補足】opts.disabled（拡張機能そのものが無効）の場合は、設定による理由より優先して
  // 'inactive_extension' を理由とし、lockedScope は出さないこと。
  it('marks a forced-disabled skill as disabled', () => {
    const status = mapSkillConfigToStatus(
      makeSkill(),
      new Map([['review', { reason: 'hard', lockedScope: 'user' }]]),
      { disabled: true },
    );

    expect(status.status).toBe('disabled');
    expect(status.modelInvocable).toBe(true);
    expect(status.disabledReason).toBe('inactive_extension');
    expect(status).not.toHaveProperty('lockedScope');
  });

  // 【補足】model や拡張機能名は値があるときだけ出力され、level が 'extension' でないスキルでは
  // extensionName などが設定されていても出力されないことを確認する。
  it('surfaces optional model and extension identity only when present', () => {
    const nonExtension = mapSkillConfigToStatus(
      makeSkill({
        extensionName: 'ignored',
        extensionDisplayName: 'Ignored',
      }),
    );
    expect(nonExtension).not.toHaveProperty('model');
    expect(nonExtension).not.toHaveProperty('extensionName');
    expect(nonExtension).not.toHaveProperty('extensionDisplayName');

    const status = mapSkillConfigToStatus(
      makeSkill({
        level: 'extension',
        model: 'gpt-4o',
        extensionName: 'acme',
        extensionDisplayName: 'Acme Tools',
      }),
    );
    expect(status.model).toBe('gpt-4o');
    expect(status.extensionName).toBe('acme');
    expect(status.extensionDisplayName).toBe('Acme Tools');
  });
});
