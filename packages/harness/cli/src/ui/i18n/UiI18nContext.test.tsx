/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Text } from 'ink';
import type React from 'react';
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { SettingScope } from '../../config/settings.js';
import { renderWithProviders } from '../../test-utils/render.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { T } from './RichMessage.js';
import { useI18nService } from './I18nServiceContext.js';
import { I18nTestProvider as UiI18nProvider } from '../../test-utils/I18nTestProvider.js';

// 【補足】このファイルの役割: UI 言語の決定ロジック全体（設定 ui.language → bindI18nSettings →
// I18nService → React 描画）を、実際の Provider を組み合わせて結合的に検証する。
// - renderWithProviders（test-utils/render.tsx）は設定コンテキスト等を含めて描画するヘルパー。
//   内部で必ず I18nTestProvider を挟むので、<LocaleProbe /> を直接渡しても翻訳が使える。
//   テスト内でさらに UiI18nProvider で包んだ場合は、内側（近い方）の Provider が優先される。
// - UiI18nProvider は test-utils/I18nTestProvider.tsx の別名 import。本番では Framework が
//   サービスを用意するが、テストではこの Provider がサービス生成と設定バインドを行う。
// - createMockSettings は settings.json を読まずにメモリ上で設定（user/project スコープ）を作る。
//   readOnly: true は実ファイルへの書き込みを避けるため。

// 【補足】現在の i18n 状態を「locale|preference|dynamicContentEnabled|訳1|訳2」の形で
// 1 行に出力するプローブ（観測用）コンポーネント。lastFrame() の文字列比較で状態を検証できる。
// `get: t` は分割代入での別名付け（get プロパティをローカル変数 t として受け取る）。
function LocaleProbe(): React.JSX.Element {
  const {
    locale,
    preference,
    dynamicContentEnabled,
    get: t,
  } = useI18nService();
  return (
    <Text>
      {locale}|{preference}|{String(dynamicContentEnabled)}|
      {t('settings.language.label')}|{t('commands.empty')}
    </Text>
  );
}

describe('UiI18nProvider', () => {
  // 【補足】ui.language 未設定なら、OS のロケール（systemLocale="zh-CN"）が中国語でも英語になる
  // ことを検証。「未設定 = auto（OS に従う）」ではなく「未設定 = 英語」という既定値の仕様を固定する。
  it('uses English when ui.language is not configured', async () => {
    const settings = createMockSettings({});
    const result = await renderWithProviders(
      <UiI18nProvider systemLocale="zh-CN">
        <LocaleProbe />
      </UiI18nProvider>,
      { settings },
    );

    expect(result.lastFrame()).toContain('en|en|true|Display Language');
    expect(result.lastFrame()).toContain('No commands available.');
    result.unmount();
  });

  // 【補足】設定を en → zh-CN → en と変更したとき、コンポーネントを作り直さず（再マウントなし）
  // 表示言語だけが切り替わることを検証。/settings 画面等で言語を変えた直後に UI 全体へ
  // 反映されるための前提となる動作。
  it('reacts to a persisted setting change without remounting', async () => {
    const settings = createMockSettings({
      user: {
        path: '/read-only/settings.json',
        settings: { ui: { language: 'en' } },
        originalSettings: { ui: { language: 'en' } },
        readOnly: true,
      },
    });
    const result = await renderWithProviders(<LocaleProbe />, { settings });

    expect(result.lastFrame()).toContain('en|en|true|Display Language');
    expect(result.lastFrame()).toContain('No commands available.');

    act(() => {
      settings.setValue(SettingScope.User, 'ui.language', 'zh-CN');
    });
    await result.waitUntilReady();
    expect(result.lastFrame()).toContain('zh-CN|zh-CN|true|界面语言');
    expect(result.lastFrame()).toContain('没有可用命令。');

    act(() => {
      settings.setValue(SettingScope.User, 'ui.language', 'en');
    });
    await result.waitUntilReady();
    expect(result.lastFrame()).toContain('en|en|true|Display Language');
    expect(result.lastFrame()).toContain('No commands available.');
    result.unmount();
  });

  // 【補足】ユーザー設定（~/.qwen/settings.json 相当）が en、ワークスペース（プロジェクト）設定が
  // zh-CN のとき、より限定的なワークスペース側が優先されることを検証（設定のマージ優先順位）。
  it('uses workspace scope over user scope', async () => {
    const settings = createMockSettings({
      user: {
        path: '/read-only/user.json',
        settings: { ui: { language: 'en' } },
        originalSettings: { ui: { language: 'en' } },
        readOnly: true,
      },
      project: {
        path: '/read-only/workspace.json',
        settings: { ui: { language: 'zh-CN' } },
        originalSettings: { ui: { language: 'zh-CN' } },
        readOnly: true,
      },
    });
    const result = await renderWithProviders(<LocaleProbe />, { settings });

    expect(result.lastFrame()).toContain('zh-CN|zh-CN|true|界面语言');
    expect(result.lastFrame()).toContain('没有可用命令。');
    result.unmount();
  });

  // 【補足】<T>（RichMessage.tsx）は翻訳テンプレート中のプレースホルダー（例: {path}）に
  // React 要素（色付き Text など）を差し込める。差し込んだ中身（ファイルパス）は翻訳対象ではなく、
  // そのまま表示されることを検証する。
  it('renders rich slots without translating their content', async () => {
    const settings = createMockSettings({
      user: {
        path: '/read-only/settings.json',
        settings: { ui: { language: 'zh-CN' } },
        originalSettings: { ui: { language: 'zh-CN' } },
        readOnly: true,
      },
    });
    const result = await renderWithProviders(
      <Text>
        <T
          id="settings.scope.savedTo"
          slots={{ path: <Text color="cyan">/work/settings.json</Text> }}
        />
      </Text>,
      { settings },
    );

    expect(result.lastFrame()).toContain('设置将保存到 /work/settings.json');
    result.unmount();
  });

  // 【補足】リモート操作（セッション連携）用の UI では、設定が zh-CN でも forcedLocale="en" で
  // 英語に固定し、dynamicContentEnabled=false にできることを検証。
  // 本番では interactiveCli.tsx がセッション連携時に同じオプションを bindI18nSettings に渡す。
  it('forces remote-control UI to English and disables dynamic content', async () => {
    const settings = createMockSettings({ ui: { language: 'zh-CN' } });
    const result = await renderWithProviders(
      <UiI18nProvider forcedLocale="en" dynamicContentEnabled={false}>
        <LocaleProbe />
      </UiI18nProvider>,
      { settings },
    );

    expect(result.lastFrame()).toContain('en|en|false|Display Language');
    result.unmount();
  });
});
