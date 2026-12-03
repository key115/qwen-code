/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';

// 【補足】このファイルの役割: Live Voice のグローバルショートカット（ホットキー）を設定する小さな UI 部品。
// ボタンを押すと「キー入力待ち」状態になり、次に押されたキーの組み合わせを
// Electron のアクセラレータ文字列（例: 'Control+Shift+Space'）に変換して onChange で保存する。
// 呼び出し元: live/LiveVoiceSettingsCard.tsx（設定カードのショートカット行）。
// 【補足】Electron 形式を使うのは、グローバルショートカットを実際に登録するのが
// デスクトップ側（Qwen Live Host 等の Electron アプリ）だから【推測】。

// 【補足】KeyboardEvent.key の名前を Electron のキー名に対応付ける表。
const NAMED_KEYS: Readonly<Record<string, string>> = {
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  Backspace: 'Backspace',
  Delete: 'Delete',
  End: 'End',
  Enter: 'Enter',
  Home: 'Home',
  PageDown: 'PageDown',
  PageUp: 'PageUp',
  Space: 'Space',
  Tab: 'Tab',
};

// 【補足】記号キーは event.code（物理キー位置）から引く。event.key だと Shift の有無やキーボード配列で
// 文字が変わる（例: Shift+1 は '!'）ため、物理位置で判断している。
const PUNCTUATION_KEYS: Readonly<Record<string, string>> = {
  Backquote: '`',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Equal: '=',
  Minus: '-',
  Period: '.',
  Quote: "'",
  Semicolon: ';',
  Slash: '/',
};

// 【補足】修飾キー以外の「主キー」を Electron のキー名に変換する。A〜Z・0〜9・F1〜F24・名前付きキー・記号に
// 該当しなければ null（Shift だけ押した等の場合で、まだ確定しない）。
function electronKey(event: KeyboardEvent<HTMLInputElement>): string | null {
  if (/^Key[A-Z]$/.test(event.code)) return event.code.slice(3);
  if (/^Digit[0-9]$/.test(event.code)) return event.code.slice(5);
  if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(event.code)) return event.code;
  return NAMED_KEYS[event.key] ?? PUNCTUATION_KEYS[event.code] ?? null;
}

// 【補足】キーボードイベントを 'Command+Control+Alt+Shift+Key' 形式の文字列に変換する。主キーが無ければ null。
export function acceleratorFromKeyboardEvent(
  event: KeyboardEvent<HTMLInputElement>,
): string | null {
  const key = electronKey(event);
  if (!key) return null;
  const parts: string[] = [];
  if (event.metaKey) parts.push('Command');
  if (event.ctrlKey) parts.push('Control');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

// 【補足】表示用に、修飾キーを macOS 風の記号（⌘⌃⌥⇧）に置き換えて連結する。例: 'Control+Shift+K' → '⌃⇧K'。
export function formatAccelerator(accelerator: string): string {
  if (!accelerator) return '';
  return accelerator
    .split('+')
    .map((part) => {
      if (part === 'Command') return '⌘';
      if (part === 'Control') return '⌃';
      if (part === 'Alt') return '⌥';
      if (part === 'Shift') return '⇧';
      return part === 'Space' ? 'Space' : part;
    })
    .join('');
}

export function HotkeySetter({
  accelerator,
  disabled,
  captureLabel,
  clearLabel,
  offLabel,
  onChange,
}: {
  accelerator: string;
  disabled: boolean;
  captureLabel: string;
  clearLabel: string;
  offLabel: string;
  onChange: (accelerator: string) => Promise<void>;
}) {
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (capturing) inputRef.current?.focus();
  }, [capturing]);

  // 【補足】確定したショートカットを保存する。onChange（保存処理）が失敗したらエラーメッセージを表示する。
  // 空文字 '' を渡すとショートカットの解除になる。
  const commit = async (next: string) => {
    setCapturing(false);
    setError(undefined);
    setPending(true);
    try {
      await onChange(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  // 【補足】描画内容: capturing（キー入力待ち）中は読み取り専用の入力欄を表示し、onKeyDown で
  // キー入力を横取りする（preventDefault で既定動作を、stopPropagation で他のショートカット処理を止める）。
  // Escape で取り消し、キーリピートは無視する。待ち状態でなければ現在のショートカットのボタンと「解除」ボタンを表示する。
  return (
    <div className="flex min-w-0 flex-col items-end gap-1 max-md:items-start">
      <div className="flex items-center gap-2">
        {capturing ? (
          <Input
            ref={inputRef}
            readOnly
            aria-label={captureLabel}
            value={captureLabel}
            className="w-40"
            onBlur={() => setCapturing(false)}
            onKeyDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (event.key === 'Escape') {
                setCapturing(false);
                return;
              }
              if (event.repeat) return;
              const next = acceleratorFromKeyboardEvent(event);
              if (next) void commit(next);
            }}
          />
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || pending}
            aria-label={captureLabel}
            onClick={() => {
              setError(undefined);
              setCapturing(true);
            }}
          >
            {accelerator ? formatAccelerator(accelerator) : offLabel}
          </Button>
        )}
        {accelerator && !capturing ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled || pending}
            onClick={() => void commit('')}
          >
            {clearLabel}
          </Button>
        ) : null}
      </div>
      {error ? (
        <span className="max-w-72 text-right text-xs text-destructive max-md:text-left">
          {error}
        </span>
      ) : null}
    </div>
  );
}
