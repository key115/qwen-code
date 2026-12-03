// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { HelpDialog } from './HelpDialog';

// 【補足】このファイルの役割: HelpDialog.tsx（/help ダイアログ）のユニットテスト。
// HelpDialog は BUILT_IN_COMMANDS（手作業で管理する組み込みコマンド名の Set）に名前があるかどうかで
// コマンドを「組み込み」と「カスタム」のタブに振り分ける。ここではその振り分けが壊れていないかを検証する。
// 1 行目の `// @vitest-environment jsdom` により、ブラウザ DOM を模した jsdom 上でテストが走る。
// HelpDialog 本体は App.tsx から DialogShell の子として描画される。

// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、React が「act() でラップされたテスト環境」と認識し、
// act() 外での state 更新に警告を出すようになる。testing-library を使わず createRoot を直接使うための設定。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】組み込み/カスタムの分類ロジックを検証するテスト群。
describe('HelpDialog built-in command classification', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】表示中のコマンド行（ボタン）のうち、テキストが `/<name>` で始まるものを返すヘルパー。
  // 見つからなければ undefined（＝そのタブに表示されていない）。
  function commandRow(name: string): HTMLButtonElement | undefined {
    return Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.startsWith(`/${name}`));
  }

  // 【補足】表示ラベルが一致するタブボタンを act() 内でクリックし、再描画まで反映させるヘルパー。
  // 末尾の `!` は非 null アサーション（見つかる前提であることを型システムに伝える。実行時チェックはしない）。
  function clickTab(label: string): void {
    const tab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === label)!;
    act(() => {
      tab.click();
    });
  }

  it('classifies /pr as built-in and an unknown command as custom', async () => {
    // BUILT_IN_COMMANDS is a hand-maintained set; without this coupling a
    // dropped 'pr' entry would silently relabel /pr as a custom command and
    // move it off the built-in tab. Removing 'pr' from the set reds this test.
    //
    // 日本語
    // BUILT_IN_COMMANDS は手作業で管理している集合である。このテストで結び付けておかないと、
    // 'pr' の登録が抜け落ちたときに /pr が黙ってカスタムコマンド扱いに変わり、組み込みタブから消えてしまう。
    // 集合から 'pr' を削除するとこのテストが失敗（赤）になる。
    // 【補足】'my-custom' は BUILT_IN_COMMANDS に無い名前なので、カスタム扱いになることの対照例。
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <HelpDialog
            commands={[
              {
                name: 'pr',
                description: 'Bind a GitHub pull request to this session',
              },
              { name: 'my-custom', description: 'A custom command' },
            ]}
          />
        </I18nProvider>,
      );
    });
    // The built-in tab lists only built-in commands: /pr appears tagged
    // built-in, the custom command does not appear here at all.
    // 組み込みタブには組み込みコマンドだけが並ぶ。/pr は built-in のタグ付きで表示され、
    // カスタムコマンドはこのタブには一切表示されない。
    // 【補足】'Built-in commands' は i18n.tsx の英語辞書 'help.tab.commands' の値。
    clickTab('Built-in commands');
    const prRow = commandRow('pr');
    expect(prRow).not.toBeUndefined();
    expect(prRow!.textContent).toContain('built-in');
    expect(commandRow('my-custom')).toBeUndefined();

    // The custom tab lists the unknown command tagged custom.
    // カスタムタブには未知のコマンドが custom のタグ付きで表示される（/pr は表示されない）。
    // 【補足】'custom-commands' は英語辞書 'help.tab.custom' の表示ラベル（タブ ID と同じ文字列）。
    clickTab('custom-commands');
    const customRow = commandRow('my-custom');
    expect(customRow).not.toBeUndefined();
    expect(customRow!.textContent).toContain('custom');
    expect(commandRow('pr')).toBeUndefined();
  });
});
