/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド補完フック useSlashCompletion（useSlashCompletion.ts）の多言語化（i18n）テスト。
// 入力欄で '/' を打つと候補一覧が出るが、各候補の説明文（description）は UI の言語（en / zh-CN など）に合わせて翻訳される。
// 翻訳は「コマンドのフルパス（例: 'goal status'）」をキーに辞書を引く。ここでは次を検証する:
//   - 言語を切り替えると、開いている候補一覧の説明文もその場で更新される。
//   - 親が違う同名サブコマンド（goal status と custom status）の翻訳が混ざらない。
//   - 別名（plugin → plugins、market → marketplace）で入力しても、正式名のキーで翻訳を引く。
//   - CommandDescriptionContext で製品側が上書きした説明キーが優先される。
import { createElement, useMemo, useState } from 'react';
import { CommandDescriptionContext } from '../contexts/CommandDescriptionContext.js';
import { describe, expect, it } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
} from '../commands/types.js';
import type { Suggestion } from '../components/SuggestionsDisplay.js';
import { DefaultI18nService, type UiLocale } from '@qwen-code/core';
import { registerCliUiMessages } from '../i18n/register.js';
// 【補足】本物の翻訳サービスに CLI の UI メッセージ辞書を登録し、指定言語の翻訳テンプレートを取り出せるようにする。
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
import { formatMessage } from '../i18n/formatMessage.js';
import type { UiMessageKey } from '../i18n/types.js';
import type { I18nService } from '@qwen-code/core';
import { useSlashCompletion } from './useSlashCompletion.js';

// 【補足】指定言語用の翻訳関数（t 関数）を作る。I18nService['get'] は「I18nService 型の get プロパティの型」を取り出す
// インデックスアクセス型（TypeScript 独自の型演算）で、本物の translate と同じシグネチャにするために使っている。
const makeT =
  (locale: 'en' | 'zh-CN'): I18nService['get'] =>
  (key, params) =>
    formatMessage(getMessageTemplate(locale, key as UiMessageKey), params);

const HELP_COMMANDS = [
  {
    name: 'help',
    description: 'Show application help and keyboard shortcuts',
    kind: CommandKind.BUILT_IN,
  },
] as const;

// 【補足】サブコマンドを持つコマンド群。goal と custom は同名サブコマンド 'status' を持ち（衝突テスト用）、
// plugins / marketplace は別名（altNames）を持つ（別名入力テスト用）。
const NESTED_COMMANDS: readonly SlashCommand[] = [
  {
    name: 'goal',
    description: 'Manage the current goal',
    kind: CommandKind.BUILT_IN,
    subCommands: [
      {
        name: 'status',
        description: 'Show current goal status',
        kind: CommandKind.BUILT_IN,
      },
    ],
  },
  {
    name: 'custom',
    description: 'Manage custom commands',
    kind: CommandKind.BUILT_IN,
    subCommands: [
      {
        name: 'status',
        description: 'Custom status description',
        kind: CommandKind.BUILT_IN,
      },
    ],
  },
  {
    name: 'plugins',
    altNames: ['plugin'],
    description: 'Manage plugins',
    kind: CommandKind.BUILT_IN,
    subCommands: [
      {
        name: 'install',
        description: 'Install a plugin',
        kind: CommandKind.BUILT_IN,
      },
      {
        name: 'marketplace',
        altNames: ['market'],
        description: 'Manage plugin marketplaces',
        kind: CommandKind.BUILT_IN,
        subCommands: [
          {
            name: 'add',
            description: 'Add a marketplace',
            kind: CommandKind.BUILT_IN,
          },
        ],
      },
    ],
  },
];

const noop = () => {};
const COMMAND_CONTEXT = {} as CommandContext;

// 【補足】テスト用の小さなフック。useSlashCompletion は結果を setSuggestions コールバック経由で返すので、
// useState で受け取って候補一覧を戻り値にする。翻訳関数は useMemo で言語が変わったときだけ作り直す。
function useHarness(
  locale: 'en' | 'zh-CN',
  query = '/',
  slashCommands: readonly SlashCommand[] = HELP_COMMANDS,
) {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const translate = useMemo(() => makeT(locale), [locale]);
  useSlashCompletion({
    enabled: true,
    query,
    slashCommands,
    commandContext: COMMAND_CONTEXT,
    setSuggestions,
    setIsLoadingSuggestions: noop,
    setIsPerfectMatch: noop,
    translate,
    locale,
  });
  return suggestions;
}

describe('useSlashCompletion i18n', () => {
  // 【補足】CommandDescriptionContext に 'custom status' → 製品用キーの対応を与えると、そのキーが翻訳関数に渡されることを確認する。
  // テスト辞書にはそのキーの訳が無いため、キー文字列がそのまま説明文として表示される。
  it('passes product keys to the resolver for canonical subcommand paths', async () => {
    const keys = { 'custom status': 'product.custom.status' };
    const rendered = await renderHook(
      () => useHarness('zh-CN', '/custom st', NESTED_COMMANDS),
      {
        wrapper: ({ children }) =>
          createElement(
            CommandDescriptionContext.Provider,
            { value: keys },
            children,
          ),
      },
    );
    await waitFor(() => {
      expect(rendered.result.current[0]?.description).toBe(
        'product.custom.status',
      );
    });
    rendered.unmount();
  });
  // 【補足】英語で候補を出した後に言語を zh-CN に変えると、入力をやり直さなくても説明文が中国語に変わることを確認する。
  it('updates an open suggestion list when the translator changes', async () => {
    const rendered = await renderHook(
      ({ locale }: { locale: 'en' | 'zh-CN' }) => useHarness(locale),
      { initialProps: { locale: 'en' as 'en' | 'zh-CN' } },
    );

    await waitFor(() => {
      expect(rendered.result.current[0]?.description).toBe(
        'Show application help and keyboard shortcuts',
      );
    });

    rendered.rerender({ locale: 'zh-CN' });
    await waitFor(() => {
      expect(rendered.result.current[0]?.description).toBe(
        '显示应用帮助和键盘快捷键',
      );
    });
    rendered.unmount();
  });

  // 【補足】'/goal st' で絞り込んだ 1 件の候補が、言語切り替え後も 1 件のまま、'goal status' の訳で表示されることを確認する。
  it('uses the full nested path and keeps the filtered suggestion across locale changes', async () => {
    const rendered = await renderHook(
      ({ locale }: { locale: 'en' | 'zh-CN' }) =>
        useHarness(locale, '/goal st', NESTED_COMMANDS),
      { initialProps: { locale: 'en' as 'en' | 'zh-CN' } },
    );

    await waitFor(() => {
      expect(rendered.result.current).toHaveLength(1);
      expect(rendered.result.current[0]).toMatchObject({
        label: 'status',
        description: 'Show current goal status',
      });
    });

    rendered.rerender({ locale: 'zh-CN' });
    await waitFor(() => {
      expect(rendered.result.current).toHaveLength(1);
      expect(rendered.result.current[0]).toMatchObject({
        label: 'status',
        description: '显示当前目标状态',
      });
    });
    rendered.unmount();
  });

  // 【補足】'custom status' には辞書の訳が無いので英語の説明のまま表示され、
  // 同名の 'goal status' の訳（显示当前目标状态）が誤って使われないことを確認する。
  it('does not collide same-name subcommands from different parents', async () => {
    const rendered = await renderHook(
      () => useHarness('zh-CN', '/custom st', NESTED_COMMANDS),
      { initialProps: undefined },
    );

    await waitFor(() => {
      expect(rendered.result.current).toHaveLength(1);
      expect(rendered.result.current[0]).toMatchObject({
        label: 'status',
        description: 'Custom status description',
      });
    });
    rendered.unmount();
  });

  // 【補足】別名で入力した場合（'/plugin i' や '/plugins market a'）も、正式名のパス（plugins install /
  // plugins marketplace add）で翻訳を引けることを確認するパラメータ化テスト。%s には各行の入力文字列が入る。
  it.each([
    ['/plugin i', 'install', '安装插件'],
    ['/plugins market a', 'add', '添加插件市场'],
  ] as const)(
    'uses canonical description keys when completing aliases from %s',
    async (query, label, description) => {
      const rendered = await renderHook(
        () => useHarness('zh-CN', query, NESTED_COMMANDS),
        { initialProps: undefined },
      );

      await waitFor(() => {
        expect(rendered.result.current).toHaveLength(1);
        expect(rendered.result.current[0]).toMatchObject({
          label,
          description,
        });
      });
      rendered.unmount();
    },
  );
});
