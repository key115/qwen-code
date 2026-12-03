// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionRenameDialog } from './SessionRenameDialog';

// 【補足】このファイルの役割: SessionRenameDialog.tsx（セッション表示名の変更ダイアログ）のテスト。
// 呼び出し元は components/managed/ManagedSessionsPage.tsx。入力値・送信中フラグ・エラーは親が持つ制御コンポーネント
// なので、テストでは props を直接与えて描画し、onSubmit/onClose のモックが呼ばれるかを確認する。
// 検証する主な点: 自動フォーカスと trim 済みの名前の送信、空白のみ/256 文字超の拒否、送信中の再送信防止と
// エラー表示、Escape/キャンセルボタンでの終了、IME 変換確定の Enter で誤送信しないこと。

describe('SessionRenameDialog', () => {
  let root: Root;
  let container: HTMLDivElement;

  // 【補足】テストごとに新しいコンテナと React ルートを作り、afterEach で片付ける。
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】指定した value/busy/error でダイアログを描画し、検査用の onSubmit/onClose モックを返すヘルパー。
  // onChange は親の状態更新を模擬しないため、入力値は value のまま固定される。
  async function render(value: string, busy = false, error?: string) {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SessionRenameDialog
            value={value}
            busy={busy}
            error={error}
            onChange={vi.fn()}
            onSubmit={onSubmit}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });
    return { onSubmit, onClose };
  }

  // 【補足】aria-label が "Rename" の入力欄を取得する。末尾の ! は「null ではない」と TypeScript に伝える非 null アサーション。
  function input() {
    return document.querySelector<HTMLInputElement>(
      'input[aria-label="Rename"]',
    )!;
  }

  // 【補足】入力欄が属する form に submit イベントを送り、フォーム送信を模擬する。
  async function submit() {
    await act(async () => {
      input().form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
  }

  // 【補足】入力欄に自動でフォーカスが当たり、maxLength が 256、送信時に前後の空白が除かれた名前が onSubmit に渡ることを検証する。
  it('focuses the forwarded input and submits a trimmed name through the form', async () => {
    const { onSubmit } = await render('  New name  ');
    expect(document.activeElement).toBe(input());
    expect(input().maxLength).toBe(256);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith('New name');
  });

  // 【補足】空白のみ・257 文字の名前では onSubmit が呼ばれず、送信ボタンも無効になることを検証する（it.each で 2 パターン）。
  it.each(['   ', 'x'.repeat(257)])(
    'does not submit an invalid name',
    async (value) => {
      const { onSubmit } = await render(value);
      await submit();
      expect(onSubmit).not.toHaveBeenCalled();
      expect(
        document.querySelector<HTMLButtonElement>('button[type="submit"]')!
          .disabled,
      ).toBe(true);
    },
  );

  // 【補足】送信中（busy=true）は入力欄が無効で再送信されず、前回の失敗メッセージが role="alert" で表示され続けることを検証する。
  it('keeps failure text visible and prevents resubmission while busy', async () => {
    const { onSubmit } = await render('Name', true, 'Outcome unknown');
    await submit();
    expect(input().disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Outcome unknown',
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】Escape キーで onClose だけが 1 回呼ばれ、入力中の名前が送信されないことを検証する（Escape 処理は DialogShell 側）。
  it('cancels with Escape without submitting', async () => {
    const { onSubmit, onClose } = await render('Unsubmitted');
    await act(async () => {
      input().dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】キャンセルボタンでも onClose だけが呼ばれ送信されないことを検証する。ボタン文言は i18n キーの値（'cancel'）で探している。
  it('cancels with the Cancel button without submitting', async () => {
    const { onSubmit, onClose } = await render('Unsubmitted');
    await act(async () => {
      [...document.querySelectorAll('button')]
        .find((button) => button.textContent === 'cancel')!
        .click();
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】IME（日本語・中国語入力など）の変換確定の Enter（isComposing=true、または keyCode 229）は
  // preventDefault() され、フォーム送信されないことを検証する。これが無いと変換確定のたびに名前が保存されてしまう。
  // %j は it.each のタイトルで値を JSON 形式に埋め込む書式。
  it.each([{ isComposing: true }, { keyCode: 229 }])(
    'does not submit an IME confirmation Enter (%j)',
    async (composition) => {
      const { onSubmit } = await render('输入中');
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        ...composition,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        input().dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );
});
