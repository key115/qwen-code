// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SquadsSection } from './squads-section';
import type { SquadInput } from './threads-api';

// 【補足】このファイルの役割: Agents ページ（./ThreadsPage.tsx）内の「スクワッド（squad: リーダーとメンバーからなる
// エージェントのチーム）」一覧・作成/編集フォーム SquadsSection（./squads-section.tsx）の描画テスト。
// 保存処理が非同期で失敗しうるため、「保存中・保存失敗後もユーザーの入力（下書き）を消さず、成功したら閉じる」ことを固定する。
// 失敗時にフォームが閉じたり入力が消えたりすると、ユーザーが書いた内容を最初から打ち直す羽目になる。

let root: Root;
let container: HTMLDivElement;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 【補足】新規作成（create）と既存編集（edit）の両モードで同じ手順を検証する:
// 1) save モックの 1 回目は解決を手動制御できる Promise、2 回目以降は即 true（成功）を返す。
// 2) edit モードではメニューボタンに ArrowDown キーを送ってメニューを開き、最初の項目（編集）を選ぶ。
// 3) 名前・リーダー・説明を入力して submit → save が入力内容で呼ばれ、保存中もフォームは同じ要素のまま残る。
// 4) finish(false) で保存失敗にしても、フォームと入力値はそのまま。
// 5) もう一度 submit すると 2 回目は成功し、フォームが閉じる。
// 名前欄は React 制御 input なので本来のセッター経由で値を入れて input イベントを発火する。一方、説明欄は
// 直接 value を代入しているだけなので、【推測】説明欄は非制御 input（DOM が値を保持）で、submit 時に DOM から読まれる。
it.each(['create', 'edit'] as const)(
  'retains the %s draft while saving and after failure, then closes on success',
  async (mode) => {
    let finish!: (success: boolean) => void;
    const save = vi
      .fn<(input: SquadInput) => Promise<boolean>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(true);
    function Harness() {
      const [creating, setCreating] = useState(mode === 'create');
      return (
        <I18nProvider language="en">
          <SquadsSection
            squads={
              mode === 'edit'
                ? [
                    {
                      id: 'squad-1',
                      name: 'reviewers',
                      leaderAgentId: 'agent-1',
                      leaderName: 'reviewer',
                      members: [],
                      createdAt: 1,
                      updatedAt: 1,
                    },
                  ]
                : []
            }
            agents={[
              {
                id: 'agent-1',
                name: 'reviewer',
                enabled: true,
                status: 'idle',
                waiting: 0,
              },
            ]}
            creating={creating}
            onCreatingChange={setCreating}
            onCreate={save}
            onUpdate={(_id, input) => save(input)}
            onRetire={() => {}}
          />
        </I18nProvider>
      );
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
    if (mode === 'edit') {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
          .dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
          );
      });
      await act(async () => {
        document.querySelector<HTMLElement>('[role="menuitem"]')!.click();
      });
    }
    const form = container.querySelector<HTMLFormElement>('form')!;
    const name = form.querySelector<HTMLInputElement>('input[name="name"]')!;
    const description = form.querySelector<HTMLInputElement>(
      'input[name="description"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(name, 'draft-squad');
      name.dispatchEvent(new Event('input', { bubbles: true }));
      const leader = form.querySelector<HTMLSelectElement>('select')!;
      leader.value = 'agent-1';
      leader.dispatchEvent(new Event('change', { bubbles: true }));
      description.value = 'Keep this description';
    });
    await act(async () =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'draft-squad',
        description: 'Keep this description',
        leaderAgentId: 'agent-1',
      }),
    );
    expect(container.querySelector('form')).toBe(form);
    await act(async () => finish(false));
    expect(container.querySelector('form')).toBe(form);
    expect(name.value).toBe('draft-squad');
    expect(description.value).toBe('Keep this description');
    await act(async () =>
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      ),
    );
    expect(save).toHaveBeenCalledTimes(2);
    expect(container.querySelector('form')).toBeNull();
  },
);
