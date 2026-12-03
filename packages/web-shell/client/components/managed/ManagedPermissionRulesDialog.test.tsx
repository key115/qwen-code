// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ManagedPermissionRulesDialog } from './ManagedPermissionRulesDialog';
import type { ManagedPermissionRules } from './managed-agent-provider';

// 【補足】このファイルの役割: マネージドモードのセッションごとの権限ルール（ツール実行の allow / ask / deny）を
// 編集するダイアログ ManagedPermissionRulesDialog.tsx のテスト。ルールは `Bash(git status*)` のような
// 「ツール名(引数パターン)」形式で、1 行 1 ルールのテキストエリア 3 つ（allow・ask・deny の順）で入力する。
// 入力の正規化（前後空白・空行の除去）、未対応の構文や重複の拒否、別の場所で同時に変更された場合
// （リビジョン変化）の保存ブロック、保存後にダイアログを閉じてトリガーボタンへフォーカスを戻すことを検証する。
// 呼び出し元は ManagedSessionsPage.tsx。
let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;
let save: ReturnType<typeof vi.fn>;
// 【補足】既存ルールの初期値（Read を許可）。
const rules = { allow: ['Read'], ask: [], deny: [] };

// 【補足】リビジョン・現在のルール・無効化フラグを指定して描画する。ダイアログはポータル（portal 要素）に描画させる。
async function render(
  revision = 0,
  current: ManagedPermissionRules = rules,
  disabled = false,
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <ManagedPermissionRulesDialog
            rules={current}
            revision={revision}
            disabled={disabled}
            busy={false}
            onSave={save}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}

// 【補足】ボタンは本体（container）とポータル（portal）の両方から探す。
async function click(label: string) {
  const button = [
    ...container.querySelectorAll('button'),
    ...portal.querySelectorAll('button'),
  ].find((item) => item.textContent === label)!;
  expect(button).toBeDefined();
  await act(async () => button.click());
}

// 【補足】kind 番目（0=allow, 1=ask, 2=deny）のテキストエリアに値を設定する。
// HTMLTextAreaElement のネイティブ setter を使い、React に入力変化を認識させる。
async function fill(kind: number, value: string) {
  const input = portal.querySelectorAll('textarea')[kind]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// 【補足】ダイアログ内のフォームに submit イベントを発火させる。
async function submit() {
  await act(async () => {
    portal
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

// 【補足】onSave（save）は既定で false（保存しなかった/閉じない）を返すモック。
beforeEach(() => {
  container = document.createElement('div');
  portal = document.createElement('div');
  document.body.append(container, portal);
  root = createRoot(container);
  save = vi.fn().mockResolvedValue(false);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  portal.remove();
});

// 【補足】3 種のリストをそれぞれ編集して保存すると前後空白・空行が除かれた配列で onSave が呼ばれること、
// 「Clear rules」で全リストを空にして明示的に保存できることを検証。
it('edits each list in the scoped portal and explicitly clears existing rules', async () => {
  await render();
  await click('Permission rules');
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  await fill(0, ' Read \nBash(git status*)\n');
  await fill(1, 'WebFetch(domain:example.com)');
  await fill(2, 'Bash(rm *)');
  await submit();
  expect(save).toHaveBeenLastCalledWith({
    allow: ['Read', 'Bash(git status*)'],
    ask: ['WebFetch(domain:example.com)'],
    deny: ['Bash(rm *)'],
  });
  await click('Clear rules');
  await submit();
  expect(save).toHaveBeenLastCalledWith({ allow: [], ask: [], deny: [] });
});

// 【補足】未対応のパス指定ルール（Read(./secrets/**)）や重複ルールは構文エラーとして保存前に拒否することを検証。
it('rejects unsupported path rules and duplicate rules before saving', async () => {
  await render();
  await click('Permission rules');
  for (const value of ['Read(./secrets/**)', 'Read\nRead']) {
    await fill(2, value);
    await submit();
    expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
      'syntax',
    );
  }
  expect(save).not.toHaveBeenCalled();
});

// 【補足】編集中にリビジョンが変わった（他所で変更された）ら保存せず「他所で変更された」と表示し、
// 再読み込みを求めること、セッションが無効化（disabled）中も保存しないことを検証。
it('requires current rules after a concurrent revision and blocks a busy Session', async () => {
  await render();
  await click('Permission rules');
  await fill(2, 'Bash(rm *)');
  await render(1);
  await submit();
  expect(save).not.toHaveBeenCalled();
  expect(portal.textContent).toContain('changed elsewhere');
  await click('Reload policies');
  await fill(2, 'Bash(rm *)');
  await render(1, rules, true);
  await submit();
  expect(save).not.toHaveBeenCalled();
});

// 【補足】保存成功（onSave が true）でダイアログが閉じ、フォーカスが元のトリガーボタンに戻ることを検証
// （ref を正しく転送する共通トリガー部品のアクセシビリティ確認）。
it('closes and returns focus through the shared ref-aware trigger after saving', async () => {
  save.mockResolvedValue(true);
  await render();
  await click('Permission rules');
  await fill(2, 'Bash(rm *)');
  await submit();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(portal.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(container.querySelector('button'));
});
