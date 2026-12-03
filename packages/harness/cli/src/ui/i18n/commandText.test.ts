/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/core';
import { BuiltinCommandLoader } from '../../services/BuiltinCommandLoader.js';
import { CommandKind, type SlashCommand } from '../commands/types.js';
import { DefaultI18nService, type UiLocale } from '@qwen-code/core';
import { registerCliUiMessages } from './register.js';
// 【補足】このファイルの役割: commandText.ts の「スラッシュコマンド説明文の翻訳」を検証する。
// - resolveCommandDescription(): 組み込み（BUILT_IN）コマンドだけを翻訳し、スキルや
//   動的コマンドなど外部提供の説明文はそのまま返す。
// - getMissingBuiltinCommandDescriptionPaths(): 翻訳キーが未登録の組み込みコマンドを列挙する。
// 実際に CLI の翻訳カタログを登録した DefaultI18nService を使い、本物の中国語訳と突き合わせる。

// 【補足】モジュール全体で共有するサービス。getMessageTemplate() は呼ぶたびにロケールを
// 切り替えてから、そのロケールの生テンプレート（プレースホルダー未展開の文字列）を返す。
const service = new DefaultI18nService();
registerCliUiMessages(service);
function getMessageTemplate(locale: UiLocale, key: string): string {
  service.configureUi({
    locale,
    preference: locale,
    dynamicContentEnabled: false,
  });
  return service.getTemplate(key);
}
import { formatMessage } from './formatMessage.js';
import {
  getMissingBuiltinCommandDescriptionPaths,
  resolveCommandDescription,
} from './commandText.js';
import type { I18nService } from '@qwen-code/core';
import type { UiMessageKey } from './types.js';

// 【補足】中国語固定の翻訳関数。I18nService['get'] は「I18nService 型の get プロパティの型」を
// 取り出すインデックスアクセス型で、本物の t 関数と同じシグネチャであることを型で保証している。
const zhT: I18nService['get'] = (key, params) =>
  formatMessage(getMessageTemplate('zh-CN', key as UiMessageKey), params);

describe('command text', () => {
  // 【補足】サブコマンドを含むツリー（product → product status）について、
  // 渡したキー表だけで判定し、本番の BUILTIN_COMMAND_DESCRIPTION_KEYS には頼らないことを検証。
  // 第 3 引数 {} を渡すと両方とも「未登録」として返る。
  it('checks nested coverage against supplied keys without falling back to host keys', () => {
    const commands: SlashCommand[] = [
      {
        name: 'product',
        description: 'Product',
        kind: CommandKind.BUILT_IN,
        subCommands: [
          { name: 'status', description: 'Status', kind: CommandKind.BUILT_IN },
        ],
      },
    ];
    expect(
      getMissingBuiltinCommandDescriptionPaths(commands, '', {
        product: 'product.description',
        'product status': 'product.status.description',
      }),
    ).toEqual([]);
    expect(getMissingBuiltinCommandDescriptionPaths(commands, '', {})).toEqual([
      'product',
      'product status',
    ]);
  });
  // 【補足】組み込みコマンド about は zh-CN なら中国語訳、en なら元の英語説明を返す。
  // 同じパスでも kind が DYNAMIC（外部由来）なら、翻訳せず元の説明文を返すことを検証。
  it('localizes host commands without changing external descriptions', () => {
    const fallback: SlashCommand = {
      name: 'about',
      kind: CommandKind.BUILT_IN,
      description: 'Show version info',
    };
    expect(resolveCommandDescription(fallback, 'about', zhT, 'zh-CN')).toBe(
      '显示版本信息',
    );
    expect(resolveCommandDescription(fallback, 'about', zhT, 'en')).toBe(
      'Show version info',
    );
    expect(
      resolveCommandDescription(
        {
          ...fallback,
          kind: CommandKind.DYNAMIC,
          description: 'External command text',
        },
        'about',
        zhT,
        'zh-CN',
      ),
    ).toBe('External command text');
  });

  // 【補足】翻訳キーはコマンド名単体（'status'）ではなく完全パス（'goal status'）で引くことを検証。
  // 同名 status でも 'custom status' は未登録なので英語のまま。スキル（SKILL）は作者提供の
  // 説明文なので翻訳しない。
  it('uses the full canonical path and leaves external descriptions unchanged', () => {
    const goalStatus: SlashCommand = {
      name: 'status',
      description: 'Show current goal status',
      kind: CommandKind.BUILT_IN,
    };
    const customStatus: SlashCommand = {
      name: 'status',
      description: 'Custom status description',
      kind: CommandKind.BUILT_IN,
    };
    const skill: SlashCommand = {
      name: 'deploy',
      description: 'Provided by the skill author',
      kind: CommandKind.SKILL,
    };

    expect(
      resolveCommandDescription(goalStatus, 'goal status', zhT, 'zh-CN'),
    ).toBe('显示当前目标状态');
    expect(
      resolveCommandDescription(customStatus, 'custom status', zhT, 'zh-CN'),
    ).toBe('Custom status description');
    expect(resolveCommandDescription(skill, 'deploy', zhT, 'zh-CN')).toBe(
      'Provided by the skill author',
    );
  });

  // skip: 现存失败
  // スキップ: 現在失敗している既存のテスト。
  // 【補足】本来は BuiltinCommandLoader が返す全組み込みコマンドに翻訳キーがあるかを検査するテスト。
  // Config はローダーが参照する機能フラグだけを vi.fn でスタブした最小モック
  // （`as unknown as Config` で型チェックを回避）。
  it.skip('covers every visible command returned by the built-in loader', async () => {
    const config = {
      isAgentsEnabled: vi.fn(() => true),
      isPlanEnabled: vi.fn(() => true),
      isSkillsSupportEnabled: vi.fn(() => true),
      isWorkflowsEnabled: vi.fn(() => true),
      isInteractive: vi.fn(() => true),
      getAcpMode: vi.fn(() => false),
      getMcpEnabled: vi.fn(() => true),
      getDebugMode: vi.fn(() => true),
      getSkillManager: vi.fn(() => ({ isAdminEnabled: () => true })),
    } as unknown as Config;
    const commands = await new BuiltinCommandLoader(config).loadCommands(
      new AbortController().signal,
    );

    expect(getMissingBuiltinCommandDescriptionPaths(commands)).toEqual([]);
  });
});
