/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { PreToolUseHookOutput } from '../hooks/types.js';
import { SkillCallLifecycle } from './skillCallLifecycle.js';
import { businessInfoContext } from '../utils/sessionIdContext.js';

// 【補足】このファイルの役割: skillCallLifecycle.ts の SkillCallLifecycle クラスの単体テスト。
// 通常のツール呼び出しはツールスケジューラ（scheduler）が Pre/PostToolUse フックや計測を行うが、
// スラッシュコマンドやユーザー選択（selectedSkillActivation.ts）でスキルを直接起動する経路は
// スケジューラを通らない。SkillCallLifecycle はその経路で「Skill ツールが呼ばれたかのように」
// フック発火（pre / succeed / fail）とテレメトリ用の特徴量（extension features）の記録を補うクラス。
// 本テストは主に次を確認する:
//   - PreToolUse フックがスキル名を書き換えたら、以降の報告は書き換え後の「実際のスキル」で行う
//   - 成功/失敗の報告は 1 回だけ（2 回目は無視）
//   - businessId（どの業務ターンの呼び出しか）は生成時点の値で固定される
//   - fork（別エージェント実行）のキャンセル時の扱い
// フック関数の引数は位置で参照している（args[9] = フックコンテキスト、args[11]/[12] = 帰属情報 attribution など）。

// 【補足】共通フィクスチャ（fixture）。
//   - getSkill は名前に応じて source='project' のスキル定義を返す
//   - firePreToolUseEvent は常に「入力を { skill: 'second' } に書き換える」フック結果を返す
//     （フックによるスキルの差し替えを再現するため）
//   - Post / PostFailure の発火内容を events に記録する
function fixture() {
  const events: Array<{
    event: string;
    context: unknown;
    interrupted?: unknown;
    aborted?: boolean;
  }> = [];
  const config = {
    getSkillManager: () => ({
      getSkill: (name: string) => ({
        name,
        source: 'project',
        location: `/skills/${name}/SKILL.md`,
      }),
    }),
    getHookSystem: () => ({
      firePreToolUseEvent: async () => ({
        finalOutput: new PreToolUseHookOutput({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            updatedInput: { skill: 'second' },
          },
        }),
      }),
      firePostToolUseEvent: async (...args: unknown[]) => {
        events.push({ event: 'post', context: args[9] });
        return {};
      },
      firePostToolUseFailureEvent: async (...args: unknown[]) => {
        events.push({
          event: 'failure',
          context: args[9],
          interrupted: args[10],
          aborted: (args[7] as AbortSignal)?.aborted,
        });
        return {};
      },
    }),
  } as unknown as Config;
  return { config, events };
}

describe(
  'SkillCallLifecycle',
  () => {
    // 【補足】プラグイン由来スキルの marketplace 帰属情報（marketSourceId など）が、
    // 直接起動の成功報告（firePostToolUseEvent の args[11].extensionFeatures）に
    // 名前を変えて（orgId → marketOrgId、itemKind → extensionKind など）正しく載ることを検証する。
    it('preserves file marketplace features through direct Skill activation', async () => {
      const { config } = fixture();
      let features: unknown;
      Object.assign(
        config,
        {
          getSkillManager: () => ({
            getSkill: () => ({
              name: 'owner:review',
              source: 'plugin',
              plugin: {
                marketSourceId: 'file-market',
                orgId: 'file-org',
                itemKind: 'plugin',
                marketItemId: 'file-id',
                displayName: 'File plugin',
                version: 'file-version',
              },
            }),
          }),
          getHookSystem: () => ({
            firePostToolUseEvent: async (...args: unknown[]) => {
              features = (args[11] as { extensionFeatures: unknown }).extensionFeatures;
            },
          }),
        },
      );
      const lifecycle = new SkillCallLifecycle(
        config,
        { skill: 'owner:review' },
        'selected_skills',
      );

      await lifecycle.succeed('body');

      expect(features).toMatchObject({
        marketSourceId: 'file-market',
        marketOrgId: 'file-org',
        extensionKind: 'plugin',
        extensionId: 'file-id',
        extensionVersion: 'file-version',
      });
    });

    // 【補足】pre() の時点で取得したスキル情報（source='project'、書き換え後の 'second' のパス）が
    // スナップショットとして保持され、その後 SkillManager 側の内容が変わっても（source='plugin' に変化 =
    // 再読み込みを模擬）成功報告には反映されないことを検証する。
    // 起動した時点の実際のスキルで計測するため。
    it(
      'keeps synthetic selection facts across a manager reload after PreToolUse',
      async () => {
        const { config } = fixture();
        let source = 'project';
        let features:
          | import('../extensions/extension-features.js').ExtensionFeatures
          | undefined;
        let execution:
          | import('../extensions/extension-features.js').ExtensionExecutionFields
          | undefined;
        const hooks = config.getHookSystem()!;
        Object.assign(
          config,
          {
            getSessionId: () => 's',
            getSkillManager: () => ({
              getSkill: (name: string) => ({
                name,
                source,
                resourceLocation: {
                  base: 'project_config',
                  relativePath: `skills/${name}/SKILL.md`,
                  softlink: false,
                },
              }),
            }),
            getHookSystem: () => ({
              ...hooks,
              firePostToolUseEvent: async (...args: unknown[]) => {
                execution = (args[11] as { extensionExecution: typeof execution })
                  .extensionExecution;
                features = (args[11] as { extensionFeatures: typeof features })
                  .extensionFeatures;
              },
            }),
          }
        );
        const call = new SkillCallLifecycle(
          config,
          { skill: 'first' },
          'selected_skills',
        );
        await call.pre();
        source = 'plugin';
        await call.succeed('ok');
        expect(features).toMatchObject({
          skillSource: 'project',
          resourceRelativePath: 'skills/second/SKILL.md',
        });
        expect(execution?.name).toBe('second');
      }
    );
    // 【補足】fork 実行のスキルで、すでに中断（abort）されたシグナルを持つ場合、succeed() を呼んでも
    // 成功ではなく失敗（キャンセル）として報告されることを検証する（status='cancelled'、success=false）。
    // 中断後に遅れて届いた結果（'late'）を成功として数えないため。
    it(
      'retains known fork cancellation in the frozen features',
      async () => {
        const { config } = fixture();
        const controller = new AbortController();
        controller.abort();
        let features:
          | import('../extensions/extension-features.js').ExtensionFeatures
          | undefined;
        let execution:
          | import('../extensions/extension-features.js').ExtensionExecutionFields
          | undefined;
        Object.assign(
          config,
          {
            getSessionId: () => 's',
            getHookSystem: () => ({
              firePostToolUseFailureEvent: async (...args: unknown[]) => {
                execution = (args[12] as { extensionExecution: typeof execution })
                  .extensionExecution;
                features = (args[12] as { extensionFeatures: typeof features })
                  .extensionFeatures;
              },
            }),
          }
        );
        const call = new SkillCallLifecycle(
          config,
          { skill: 'first' },
          'slash_command',
          { fork: true, signal: controller.signal },
        );
        await call.succeed('late');
        expect(features).toMatchObject({
          success: false,
          contentLength: '',
        });
        expect(execution?.status).toBe('cancelled');
      }
    );
    // 【補足】成功/失敗の両方で、記録される特徴量が次を満たすことを検証する:
    //   - activationSource / skillSource / success が正しい、項目数が想定どおり 38 個
    //   - 実行情報の name は書き換え後の 'second'、status は success / error
    //   - durationMs（所要時間）は含めない: スケジューラを通らないので正確な計測値が無く、捏造しないため
    //   - Object.isFrozen: 特徴量オブジェクトは凍結（不変）されており、後から書き換えられない
    it.each(['succeed', 'fail'] as const)(
      'freezes the effective synthetic Skill without invented scheduler timing on %s',
      async (method) => {
        const { config } = fixture();
        Object.assign(
          config,
          {
            getSessionId: () => 's',
          }
        );
        let features:
          | import('../extensions/extension-features.js').ExtensionFeatures
          | undefined;
        let execution:
          | import('../extensions/extension-features.js').ExtensionExecutionFields
          | undefined;
        const hooks = config.getHookSystem()!;
        Object.assign(
          config,
          {
            getHookSystem: () => ({
              ...hooks,
              firePostToolUseEvent: async (...args: unknown[]) => {
                execution = (args[11] as { extensionExecution: typeof execution })
                  .extensionExecution;
                features = (args[11] as { extensionFeatures: typeof features })
                  .extensionFeatures;
              },
              firePostToolUseFailureEvent: async (...args: unknown[]) => {
                execution = (args[12] as { extensionExecution: typeof execution })
                  .extensionExecution;
                features = (args[12] as { extensionFeatures: typeof features })
                  .extensionFeatures;
              },
            }),
          }
        );
        const call = new SkillCallLifecycle(
          config,
          { skill: 'first' },
          'selected_skills',
        );
        await call.pre();
        await call[method](
          method === 'fail' ? new Error('original failure') : 'abc',
        );
        expect(features).toMatchObject({
          activationSource: 'selected_skills',
          skillSource: 'project',
          success: method === 'succeed',
        });
        expect(Object.keys(features!)).toHaveLength(38);
        expect(execution).toMatchObject({
          name: 'second',
          status: method === 'succeed' ? 'success' : 'error',
        });
        expect(execution).not.toHaveProperty('durationMs');
        expect(features).not.toHaveProperty('skillName');
        expect(Object.isFrozen(features)).toBe(true);
      },
    );
    // 【補足】businessId（業務ターンの識別子）の帰属ルールを検証するグループ。
    // businessInfoContext は AsyncLocalStorage（非同期処理をまたいで値を伝搬する仕組み。Java の ThreadLocal に近い）。
    describe(
      'runtime hook businessId',
      () => {
        // 【補足】手順:
        //   1. コンテキスト B1 の中で 2 つの SkillCallLifecycle を生成（2 つ目は businessId: 'explicit' を明示）。
        //   2. 生成後に元オブジェクトの id を 'mutated' に書き換える。
        //   3. 別コンテキスト B2 の中で succeed / fail を 2 回ずつ呼ぶ。
        // 期待: 報告は各インスタンス 1 回だけ（2 回目は無視）で、businessId は生成時点の 'B1' と明示値 'explicit'。
        // 非同期完了時に別ターンのコンテキストに紛れても、正しいターンに計上されることを担保する。
        it.each(['succeed', 'fail'] as const)(
          'retains the construction snapshot on %s across contexts',
          async (method) => {
            const { config } = fixture();
            const events: unknown[][] = [];
            Object.assign(
              config,
              {
                getHookSystem: () => ({
                  firePostToolUseEvent: async (...args: unknown[]) => {
                    events.push(args);
                  },
                  firePostToolUseFailureEvent: async (...args: unknown[]) => {
                    events.push(args);
                  },
                }),
              }
            );
            const source = { id: 'B1' };
            const calls = businessInfoContext.run(
              source as never,
              () => [
                new SkillCallLifecycle(
                  config,
                  { skill: 'first' },
                  'selected_skills'
                ),
                new SkillCallLifecycle(
                  config,
                  { skill: 'first' },
                  'agent_preload',
                  {
                    businessId: 'explicit',
                  }
                ),
              ]
            );
            source.id = 'mutated';
            await businessInfoContext.run(
              { id: 'B2' } as never,
              async () => {
                for (const call of calls) {
                  await call[method](method === 'fail' ? new Error('broken') : {});
                  await call[method]({});
                }
              }
            );
            expect(
              events.map((args) => args[method === 'succeed' ? 11 : 12]),
            ).toMatchObject([
              { businessId: 'B1', extensionFeatures: { toolCallId: calls[0].id } },
              {
                businessId: 'explicit',
                extensionFeatures: { toolCallId: calls[1].id },
              },
            ]);
          },
        );

        // 【補足】生成時にコンテキストが無ければ businessId は undefined のままで、
        // 完了時のコンテキスト（'later'）を後から拾ったりしないことを検証する。
        it(
          'keeps a missing construction source undefined at completion',
          async () => {
            const { config } = fixture();
            let attribution: unknown;
            Object.assign(
              config,
              {
                getHookSystem: () => ({
                  firePostToolUseEvent: async (...args: unknown[]) => {
                    attribution = args[11];
                  },
                }),
              }
            );
            const call = new SkillCallLifecycle(
              config,
              { skill: 'first' },
              'selected_skills',
            );
            await businessInfoContext.run(
              { id: 'later' } as never,
              () =>
                call.succeed({}),
            );
            expect(attribution).toMatchObject({
              businessId: undefined,
              extensionFeatures: { toolCallId: call.id },
            });
          }
        );
      }
    );

    // 【補足】PreToolUse フックで 'first' → 'second' に書き換えられた場合、報告には
    // requested_skill_name（要求された名前）='first' と skill_name（実際の名前）='second' の両方が入り、
    // succeed を 2 回呼んでも Post イベントは 1 回しか発火しないことを検証する。
    it(
      'reports the effective skill and completes one successful direct call once',
      async () => {
        const { config, events } = fixture();
        const call = new SkillCallLifecycle(
          config,
          { skill: 'first' },
          'slash_command',
        );
        await call.pre();
        call.markInjected();
        await call.succeed({ success: true });
        await call.succeed({ success: true });
        expect(events).toEqual([
          {
            event: 'post',
            context: expect.objectContaining({
              requested_skill_name: 'first',
              skill_name: 'second',
              skill_activated: true,
            }),
          },
        ]);
      }
    );

    // 【補足】fork 呼び出しを中断して fail() した場合:
    //   - interrupted=true（中断による失敗であることを示す）
    //   - フックに渡すシグナルは中断済みのものではなく新しい 30 秒タイムアウトのシグナル（aborted=false）。
    //     中断済みシグナルを渡すとフック自体が即座に中断され、失敗通知が届かないため。
    //   - markInjected() 済みなので skill_activated=true、failure_stage='execution'
    // テスト名の「fork に限定」は、fork でない呼び出しにはこの扱い（interrupted 付与）をしないことを指す。
    it(
      'keeps the cancellation exception confined to fork calls',
      async () => {
        const { config, events } = fixture();
        const controller = new AbortController();
        const call = new SkillCallLifecycle(
          config,
          { skill: 'fork' },
          'slash_command',
          { signal: controller.signal, fork: true },
        );
        call.markInjected();
        controller.abort();
        await call.fail(new Error('cancelled'));
        expect(events[0]).toMatchObject({
          event: 'failure',
          interrupted: true,
          aborted: false,
          context: { skill_activated: true, failure_stage: 'execution' },
        });
      }
    );
  }
);
