/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { SkillDefinition } from '@qwen-code/resource';
import type { Config } from '../config/config.js';
import { activateSelectedSkills } from './selectedSkillActivation.js';
import { businessInfoContext } from '../utils/sessionIdContext.js';

// 【補足】このファイルの役割: selectedSkillActivation.ts の activateSelectedSkills() の単体テスト。
// この関数は、ユーザーがプロンプト入力と一緒に UI などで「選択したスキル」（selected_skills）を
// まとめて起動する処理で、input/processor.ts から呼ばれる。各スキルは inlineSkillActivation.ts の
// activateInlineSkill()（スラッシュコマンドやモデルの Skill ツールと同じ実装）で起動され、
// SkillCallLifecycle（skillCallLifecycle.ts）で Pre/PostToolUse フックの発火も行う。
// 主な仕様: 全選択を先に検証 → 順番に起動 → 1 件目の失敗はターン全体を失敗させるが、
// 2 件目以降の失敗はエラーメッセージを残して残りを続行する。

// 【補足】テスト用スキル定義を作るヘルパー。本文に $ARGUMENTS を含めておき、
// 引数が本文に正しく埋め込まれたかを検証できるようにしている。
function skill(
  name: string,
  overrides: Partial<SkillDefinition> = {},
): SkillDefinition {
  return {
    name,
    description: `${name} description`,
    location: `/workspace/.qwen/skills/${name}/SKILL.md`,
    skillRoot: `/workspace/.qwen/skills/${name}`,
    body: `${name} body: $ARGUMENTS`,
    ...overrides,
  } as SkillDefinition;
}

// 【補足】Config と SkillManager の偽オブジェクトを作る。
//   - getSkill は大文字小文字を無視して検索（本物の SkillManager と同じ挙動に合わせる）
//   - activateSkill / recordUsage はモック関数で、呼び出し順や引数を検証に使う
//   - renderedBodies は前回描画した本文のキャッシュ（重複排除の判定に使われる）
// getHookSystem や getConversationMessages は必要なテストで Object.assign により後から追加する。
function setup(skills: SkillDefinition[]) {
  const renderedBodies = new Map<string, string>();
  const activateSkill = vi.fn((name: string, body: string) => {
    renderedBodies.set(name, body);
  });
  const recordUsage = vi.fn(async () => {});
  const skillMap = new Map(skills.map((value) => [value.name.toLowerCase(), value]));
  const config = {
    isSkillsSupportEnabled: () => true,
    isWorkflowsEnabled: () => false,
    isSkillShellExecutionDisabled: () => false,
    getSessionId: () => 'session-1',
    getModel: () => 'test-model',
    getToolRegistry: () => ({ getFunctionDeclarations: () => [] }),
    getSkillManager: () => ({
      isAdminEnabled: () => true,
      getSkill: (name: string) => skillMap.get(name.toLowerCase()) ?? null,
      getRenderedBody: (name: string) => renderedBodies.get(name),
      activateSkill,
      recordUsage,
    }),
  } as unknown as Config;
  return { config, activateSkill, recordUsage };
}

describe('activateSelectedSkills', () => {
  // 【補足】選択スキルでも本文の重複排除が効くことを検証する。
  // 1 回目の本文メッセージ（messages[1]、isMeta=true）が会話履歴にあれば 2 回目は 'instructions unchanged' に、
  // 履歴に無ければ全文（'Review carefully.'）を再送する。
  it.each([false, true])(
    'deduplicates selected skill instructions (body in context=%s)',
    async (hasBody) => {
      const { config } = setup([
        skill('review', { body: 'Review carefully. '.repeat(30) }),
      ]);
      const first = await activateSelectedSkills(config, [{ name: 'review' }]);
      Object.assign(config, {
        getConversationMessages: () => (hasBody ? [first.messages[1]] : []),
      });
      const repeated = await activateSelectedSkills(config, [{ name: 'review' }]);

      expect(JSON.stringify(repeated.messages[1])).toContain(
        hasBody ? 'instructions unchanged' : 'Review carefully.',
      );
    },
  );
  // 【補足】複数スキルを選択したとき、スキルごとに Pre → Post の順でフックイベントが発火し、
  // Post 側のコンテキストに skill_name / activation_source='selected_skills' / skill_activated が入ることを検証する。
  // また businessInfoContext（AsyncLocalStorage = 非同期処理をまたいで値を引き回す仕組み、
  // Java の ThreadLocal に近い）に設定した businessId が、各スキルの帰属情報（attribution）に引き継がれることも確認する。
  // args[7] / args[9] / args[11] は fire*Event の引数位置（コンテキストや帰属情報が入る位置）に依存した参照。
  it('runtime hook businessId: reports each selected skill with its construction attribution', async () => {
    const { config } = setup([skill('review'), skill('explain')]);
    const events: Array<{ event: string; context: unknown }> = [];
    const attributions: unknown[] = [];
    Object.assign(config, {
      getHookSystem: () => ({
        clearSessionHooks: () => {},
        firePreToolUseEvent: async (...args: unknown[]) => {
          events.push({ event: 'pre', context: args[7] });
          return {};
        },
        firePostToolUseEvent: async (...args: unknown[]) => {
          events.push({ event: 'post', context: args[9] });
          attributions.push(args[11]);
          return {};
        },
      }),
    });
    const result = await businessInfoContext.run(
      { id: 'selected' } as never,
      () =>
        activateSelectedSkills(config, [{ name: 'review' }, { name: 'explain' }]),
    );
    expect(attributions).toMatchObject([
      { businessId: 'selected', extensionExecution: { name: 'review' } },
      { businessId: 'selected', extensionExecution: { name: 'explain' } },
    ]);
    expect(result.messages).toHaveLength(4);
    expect(events.map((event) => event.event)).toEqual([
      'pre',
      'post',
      'pre',
      'post',
    ]);
    expect(events[1].context).toMatchObject({
      skill_name: 'review',
      activation_source: 'selected_skills',
      skill_activated: true,
    });
    expect(events[3].context).toMatchObject({
      skill_name: 'explain',
      activation_source: 'selected_skills',
      skill_activated: true,
    });
  });
  // 【補足】ユーザーが選んだスキルは、disable-model-invocation（モデルからの起動禁止）が付いていても起動できる
  // （ユーザー自身の明示的な選択なので、モデル向けの制限だけを迂回する）ことを検証する。併せて:
  //   - allowedTools はスキル間で和集合（重複除去、順序維持）になる
  //   - メッセージはスキルごとに 2 件: [メタデータ（/review など、isMeta でない）, 本文（isMeta=true）]
  //   - 引数 '--strict' は本文側にだけ展開され、メタデータ側には本文が混ざらない
  //   - activateSkill は選択順に 'main' エージェントとして呼ばれる
  it('activates multiple user-selected skills in order and bypasses only the model gate', async () => {
    const first = skill('review', {
      disableModelInvocation: true,
      allowedTools: ['Read', 'Grep'],
    });
    const second = skill('explain', {
      allowedTools: ['Grep', 'Write'],
    });
    const { config, activateSkill } = setup([first, second]);

    const result = await activateSelectedSkills(config, [
      { name: 'review', arguments: '--strict' },
      { name: 'explain' },
    ]);

    expect(result.allowedTools).toEqual(['Read', 'Grep', 'Write']);
    expect(result.skillActivations).toEqual([
      expect.objectContaining({
        skillName: 'review',
        activationSource: 'selected_skills',
      }),
      expect.objectContaining({
        skillName: 'explain',
        activationSource: 'selected_skills',
      }),
    ]);
    expect(result.messages).toHaveLength(4);
    expect(result.messages[0]?.type).toBe('user');
    expect(JSON.stringify(result.messages[0])).toContain('/review');
    expect(result.messages[0]?.isMeta).not.toBe(true);
    expect(JSON.stringify(result.messages[0])).not.toContain(
      'review body: --strict',
    );
    expect(JSON.stringify(result.messages[1])).toContain('review body: --strict');
    expect(result.messages[1]?.isMeta).toBe(true);
    expect(JSON.stringify(result.messages[2])).toContain('/explain');
    expect(result.messages[2]?.isMeta).not.toBe(true);
    expect(JSON.stringify(result.messages[3])).toContain('explain body:');
    expect(result.messages[3]?.isMeta).toBe(true);
    expect(activateSkill).toHaveBeenNthCalledWith(
      1,
      'review',
      expect.stringContaining('review body: --strict'),
      'main',
    );
    expect(activateSkill).toHaveBeenNthCalledWith(
      2,
      'explain',
      expect.stringContaining('explain body:'),
      'main',
    );
  });

  // 【補足】1 件でも存在しないスキルが含まれていれば、どのスキルも起動せずに全体をエラーにすることを検証する。
  // 途中まで起動してから失敗すると、状態が中途半端に残るため。
  it('validates every selection before activating any skill', async () => {
    const { config, activateSkill } = setup([skill('review')]);

    await expect(
      activateSelectedSkills(config, [
        { name: 'review' },
        { name: 'missing' },
      ]),
    ).rejects.toThrow('Selected skill "missing" is unavailable.');
    expect(activateSkill).not.toHaveBeenCalled();
  });

  // 【補足】1 件目のスキルの本文展開が失敗した場合:
  //   - 失敗フック（firePostToolUseFailureEvent）に businessId と success:false 付きの帰属情報が渡る
  //   - 1 件目の失敗はターン全体を失敗させ（例外を再送出）、2 件目の準備（getBody）は行われない
  //   - どのスキルも起動済み（activateSkill）にならない
  it('runtime hook businessId: preserves selected Skill failure attribution', async () => {
    const preparationOrder: string[] = [];
    const firstBody = vi.fn(async () => {
      preparationOrder.push('first');
      throw new Error('first body failed');
    });
    const secondBody = vi.fn(async () => {
      preparationOrder.push('second');
      return 'second body';
    });
    const { config, activateSkill } = setup([
      skill('first', { getBody: firstBody }),
      skill('second', { getBody: secondBody }),
    ]);
    const attributions: unknown[] = [];
    Object.assign(config, {
      getHookSystem: () => ({
        firePreToolUseEvent: async () => undefined,
        firePostToolUseFailureEvent: async (...args: unknown[]) => {
          attributions.push(args[12]);
        },
      }),
    });

    await expect(
      businessInfoContext.run({ id: 'selected-failure' } as never, () =>
        activateSelectedSkills(config, [{ name: 'first' }, { name: 'second' }]),
      ),
    ).rejects.toThrow('first body failed');
    expect(attributions).toMatchObject([{ businessId: 'selected-failure', extensionExecution: { name: 'first' }, extensionFeatures: { success: false } }]);

    expect(preparationOrder).toEqual(['first']);
    expect(secondBody).not.toHaveBeenCalled();
    expect(activateSkill).not.toHaveBeenCalled();
  });

  // 【補足】2 件目以降（積み重ね = stacked）のスキルが失敗した場合は、system メッセージ（level: 'error'）で
  // 失敗を報告し、残り（third）の起動は続ける。失敗したスキルの allowedTools / model は結果に反映されない。
  // メッセージ数 5 = first の 2 件 + エラー 1 件 + third の 2 件。
  it('reports a later failure and continues activating remaining Skills', async () => {
    const secondBody = vi.fn(async () => {
      throw new Error('second body failed');
    });
    const { config, activateSkill } = setup([
      skill('first', { allowedTools: ['Read'], model: 'model-a' }),
      skill('second', {
        allowedTools: ['Write'],
        getBody: secondBody,
        model: 'failed-model',
      }),
      skill('third', {
        allowedTools: ['Grep'],
        effort: 'high',
        model: 'model-c',
      }),
    ]);

    const result = await activateSelectedSkills(config, [
      { name: 'first' },
      { name: 'second' },
      { name: 'third' },
    ]);

    expect(activateSkill).toHaveBeenCalledTimes(2);
    expect(activateSkill).toHaveBeenNthCalledWith(
      1,
      'first',
      expect.stringContaining('first body:'),
      'main',
    );
    expect(activateSkill).toHaveBeenNthCalledWith(
      2,
      'third',
      expect.stringContaining('third body:'),
      'main',
    );
    expect(result.messages).toHaveLength(5);
    expect(result.messages[2]).toMatchObject({
      type: 'system',
      subtype: 'informational',
      level: 'error',
    });
    expect(JSON.stringify(result.messages[2])).toContain(
      'Stacked skill /second failed to load: second body failed',
    );
    expect(result.allowedTools).toEqual(['Read', 'Grep']);
    expect(result.model).toBe('model-c');
    expect(result.effort).toBe('high');
    expect(result.skillActivations.map(({ skillName }) => skillName)).toEqual([
      'first',
      'third',
    ]);
  });

  // 【補足】複数スキルが model / effort（推論の手間の度合い）を指定している場合、
  // 最後に成功したスキルの値で上書きされる（後勝ち）ことを検証する。
  it('uses the last successful Skill model and effort overrides', async () => {
    const { config, activateSkill } = setup([
      skill('review', { effort: 'low', model: 'model-a' }),
      skill('explain', { effort: 'high', model: 'model-b' }),
    ]);

    const result = await activateSelectedSkills(config, [
      { name: 'review' },
      { name: 'explain' },
    ]);

    expect(result.model).toBe('model-b');
    expect(result.effort).toBe('high');
    expect(activateSkill).toHaveBeenCalledTimes(2);
  });

  // 【補足】入力検証の 2 ケース:
  //   - 大文字小文字だけが違う同名スキルの重複選択は拒否（'appears more than once'）
  //   - context: 'fork'（別エージェントで実行するスキル）は他のプロンプト入力と組み合わせられないので拒否し、
  //     スラッシュコマンドとして実行するよう案内する
  it('rejects duplicate and fork-scoped selections', async () => {
    const { config } = setup([skill('review'), skill('forked', { context: 'fork' })]);

    await expect(
      activateSelectedSkills(config, [
        { name: 'review' },
        { name: 'REVIEW' },
      ]),
    ).rejects.toThrow('appears more than once');
    await expect(
      activateSelectedSkills(config, [{ name: 'forked' }]),
    ).rejects.toThrow('Invoke it as a slash command instead.');
  });
});
