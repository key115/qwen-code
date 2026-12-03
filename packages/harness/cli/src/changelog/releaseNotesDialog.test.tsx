/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: changelog/releaseNotesDialog.tsx の ReleaseNotesDialog（CLI バージョンごとの
// リリースノートをタブで切り替えて表示するダイアログ）の表示を検証する。
// renderWithProviders / renderWithI18n（test-utils/render.js）は Ink（端末向け React）コンポーネントを
// 仮想端末に描画し、lastFrame() で最後に描画された画面文字列を取れるテスト用ヘルパー。
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { renderWithI18n, renderWithProviders } from '../test-utils/render.js';
import { createMockSettings } from '../test-utils/settings.js';
import { ReleaseNotesDialog } from './releaseNotesDialog.js';

describe('ReleaseNotesDialog', () => {
  // 【補足】幅 40 桁の狭い端末で 10 個のバージョンを渡すと、先頭から収まる分（1.0.0, 1.0.1）と
  // 末尾（1.0.9）だけがタブとして表示され、間（1.0.2〜1.0.8）は省かれることを確認する（computeVisibleEntries の仕様）。
  it('keeps leading versions and pins the last version when space is limited', async () => {
    const entries = Array.from({ length: 10 }, (_, index) => ({
      version: `1.0.${index}`,
      content: `Notes ${index}`,
    }));
    const rendered = await renderWithProviders(
      <ReleaseNotesDialog entries={entries} />,
      { width: 40 },
    );
    await rendered.waitUntilReady();
    expect(rendered.lastFrame()).toContain('1.0.0');
    expect(rendered.lastFrame()).toContain('1.0.1');
    expect(rendered.lastFrame()).toContain('1.0.9');
    for (const entry of entries.slice(2, -1))
      expect(rendered.lastFrame()).not.toContain(entry.version);
    rendered.unmount();
  });
  // 【補足】Tab で 2 番目のタブを選んだ後、エントリーが更新されても選択中のバージョンが残っていればそれを維持し、
  // 消えた場合は先頭のタブに選択を戻す（useEffect による activeKey の修復）ことを確認する。
  it('preserves an existing active version and repairs a missing one', async () => {
    const first = { version: '1.0.0', content: 'First notes' };
    const second = { version: '0.9.0', content: 'Second notes' };
    const rendered = await renderWithProviders(
      <ReleaseNotesDialog entries={[first, second]} />,
    );
    await rendered.waitUntilReady();
    expect(rendered.lastFrame()).toContain('First notes');

    act(() => rendered.stdin.write('\t'));
    await rendered.waitUntilReady();
    expect(rendered.lastFrame()).toContain('Second notes');

    rendered.rerender(
      <ReleaseNotesDialog
        entries={[first, { ...second, content: 'TRANSLATED SECOND' }]}
      />,
    );
    await rendered.waitUntilReady();
    expect(rendered.lastFrame()).toContain('TRANSLATED SECOND');

    rendered.rerender(<ReleaseNotesDialog entries={[first]} />);
    await rendered.waitUntilReady();
    expect(rendered.lastFrame()).toContain('First notes');
    rendered.unmount();
  });

  // 【補足】エントリーが空のとき、表示言語（zh-CN）に応じた「更新情報なし」のメッセージが出て、英語文言は出ないことを確認する。
  it('localizes the empty state', async () => {
    const settings = createMockSettings({
      ui: { language: 'zh-CN' },
    });
    const rendered = await renderWithI18n(
      <ReleaseNotesDialog entries={[]} />,
      80,
      1000,
      settings,
    );
    await rendered.waitUntilReady();
    expect(rendered.lastFrame()).toContain('暂无版本更新');
    expect(rendered.lastFrame()).not.toContain('No release notes');
    rendered.unmount();
  });

  // 【補足】英語・中国語 × 端末幅 60/80/120 の全組み合わせで、バージョン、Markdown 本文中のコード（/release-notes）、
  // 操作ヒント（Tab/←→ で切り替え）が崩れずに表示されることを確認する。
  // 設定は読み取り専用（readOnly）のユーザー設定ファイルとして与え、表示言語だけを指定している。
  it.each([
    { locale: 'en' as const, width: 60 },
    { locale: 'en' as const, width: 80 },
    { locale: 'en' as const, width: 120 },
    { locale: 'zh-CN' as const, width: 60 },
    { locale: 'zh-CN' as const, width: 80 },
    { locale: 'zh-CN' as const, width: 120 },
  ])(
    'renders $locale release notes and navigation hints at $width columns',
    async ({ locale, width }) => {
      const settings = createMockSettings({
        user: {
          path: '/read-only/settings.json',
          settings: { ui: { language: locale } },
          originalSettings: { ui: { language: locale } },
          readOnly: true,
        },
      });
      const rendered = await renderWithProviders(
        <ReleaseNotesDialog
          entries={[
            {
              version: '1.2.3',
              content: 'Stable layout note for `/release-notes`',
            },
            { version: '1.2.2', content: 'Previous release' },
          ]}
        />,
        { width, settings },
      );
      await rendered.waitUntilReady();

      expect(rendered.lastFrame()).toContain('1.2.3');
      expect(rendered.lastFrame()).toContain('/release-notes');
      expect(rendered.lastFrame()).toContain(
        locale === 'zh-CN' ? 'Tab/←→ 切换' : 'Tab/←→ switch',
      );
      rendered.unmount();
    },
  );
});
