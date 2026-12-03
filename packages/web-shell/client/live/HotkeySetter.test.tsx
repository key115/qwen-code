// @vitest-environment jsdom

// 【補足】このファイルの役割: ライブ音声（Live Voice）設定画面で使うショートカットキー入力欄
// HotkeySetter（live/HotkeySetter.tsx）のテスト。HotkeySetter は押されたキーを Electron の
// アクセラレータ（accelerator）文字列（例: "Command+Shift+K"）に変換して onChange で親に渡す。
// 親は live/LiveVoiceSettingsCard.tsx で、デスクトップアプリのグローバルショートカット登録に使われる。
// jsdom 環境で実際に React をマウントし、キーボードイベントを発火して振る舞いを確かめる。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HotkeySetter, formatAccelerator } from './HotkeySetter';

// 【補足】各テストで作った React ルートを記録し、afterEach で必ずアンマウントして
// DOM を空に戻す（テスト間で前のコンポーネントが残って干渉しないようにするため）。
const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

// 【補足】現在値 "Command+E" の HotkeySetter を描画するヘルパー。onChange は Promise を返す
// 非同期関数で、親側の保存処理（失敗すると例外を投げる）を模している。
function render(onChange: (accelerator: string) => Promise<void>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <HotkeySetter
        accelerator="Command+E"
        disabled={false}
        captureLabel="Press shortcut"
        clearLabel="Clear"
        offLabel="Off"
        onChange={onChange}
      />,
    );
  });
  return container;
}

describe('HotkeySetter', () => {
  // 【補足】キャプチャ開始ボタン → 入力欄で Cmd+Shift+K を押す、という通常操作で
  // "Command+Shift+K" という Electron 形式の文字列が onChange に渡ることを検証。
  // `await Promise.resolve()` は非同期 onChange の完了をマイクロタスク 1 回分待つため。
  it('captures an ordinary Electron accelerator', async () => {
    const onChange = vi.fn(async () => {});
    const container = render(onChange);
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Press shortcut"]',
    );
    act(() => button?.click());
    const input = container.querySelector('input');

    await act(async () => {
      input?.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          code: 'KeyK',
          key: 'k',
          metaKey: true,
          shiftKey: true,
        }),
      );
      await Promise.resolve();
    });

    expect(onChange).toHaveBeenCalledWith('Command+Shift+K');
  });

  // 【補足】Escape はショートカットとして登録せず「キャプチャ中止」として扱う（onChange 不発）。
  // 一方で「Clear」ボタンは明示的にショートカットを解除し、空文字 '' を onChange に渡す。
  // Escape を誤って解除扱いにしないことと、解除操作が別に用意されていることを両方確かめる。
  it('cancels capture with Escape and clears to Off explicitly', async () => {
    const onChange = vi.fn(async () => {});
    const container = render(onChange);
    const capture = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Press shortcut"]',
    );
    act(() => capture?.click());
    act(() => {
      container.querySelector('input')?.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          code: 'Escape',
          key: 'Escape',
        }),
      );
    });
    expect(onChange).not.toHaveBeenCalled();

    const clear = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Clear',
    );
    await act(async () => {
      clear?.click();
      await Promise.resolve();
    });
    expect(onChange).toHaveBeenCalledWith('');
  });

  // 【補足】保存（onChange）が失敗した場合（例: 他アプリが既に使っているショートカット）、
  // エラーメッセージを表示しつつ、表示中のショートカットは元の ⌘E のまま残ることを検証。
  // 失敗したのに新しい値が表示されると、ユーザーが登録済みだと誤解するため。
  it('shows a mutation error without changing the displayed shortcut', async () => {
    const container = render(async () => {
      throw new Error('That shortcut is already in use.');
    });
    const capture = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Press shortcut"]',
    );
    act(() => capture?.click());

    await act(async () => {
      container.querySelector('input')?.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          code: 'KeyQ',
          key: 'q',
          metaKey: true,
        }),
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain('That shortcut is already in use.');
    expect(container.textContent).toContain('⌘E');
  });

  // 【補足】表示用の整形関数 formatAccelerator() が修飾キーを macOS 風の記号
  // （⌘=Command, ⌃=Control, ⌥=Alt/Option, ⇧=Shift）に置き換えることを検証。
  it('formats Electron modifiers like Codex hotkey labels', () => {
    expect(formatAccelerator('Command+Control+Alt+Shift+E')).toBe('⌘⌃⌥⇧E');
  });
});
