/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Key } from '../contexts/KeypressContext.js';
import { isSingleLineTextInput } from './textInput.js';

// 【補足】このファイルの役割: textInput.ts の isSingleLineTextInput() を検証する。
// この関数は「キー入力が 1 行入力欄（API キーやモデル名の入力など）にそのまま挿入してよい
// テキストか」を判定する。主な呼び出し元は ui/components/SessionBrowser.tsx。
// 端末（PTY）からは複数文字がまとめて 1 チャンクで届くことがあり、そこに改行や
// 制御文字が混ざっていたら拒否する必要がある。

// 【補足】既定で「挿入可能な通常テキスト 'query'」を表す Key を作るヘルパー。
function key(overrides: Partial<Key> = {}): Key {
  return {
    name: '',
    shift: false,
    alt: false,
    ctrl: false,
    cmd: false,
    insertable: true,
    sequence: 'query',
    ...overrides,
  };
}

describe('isSingleLineTextInput', () => {
  // 【補足】複数文字のチャンク（貼り付けた API キーなど）や中国語などの Unicode 文字は受け入れる。
  it('accepts ordinary multi-character and Unicode text chunks', () => {
    expect(isSingleLineTextInput(key({ sequence: 'sk-test-value' }))).toBe(
      true,
    );
    expect(isSingleLineTextInput(key({ sequence: '模型名称' }))).toBe(true);
  });

  // 【補足】CR・CRLF・タブ・DEL(0x7f)・C1 制御文字 NEL(0x85) を含むチャンクは拒否する。
  // %j は値を JSON 形式でテスト名に埋め込む書式（制御文字が見える形で表示される）。
  it.each(['query\r', 'query\r\n', 'query\t', 'query\x7f', 'query\x85'])(
    'rejects a chunk containing control characters: %j',
    (sequence) => {
      expect(isSingleLineTextInput(key({ sequence }))).toBe(false);
    },
  );

  // 【補足】空文字、挿入不可（矢印キーなど）、Alt/Ctrl/Cmd 付きの入力はショートカット扱いなので拒否する。
  it('rejects empty, modified, or non-insertable input', () => {
    expect(isSingleLineTextInput(key({ sequence: '' }))).toBe(false);
    expect(isSingleLineTextInput(key({ insertable: false }))).toBe(false);
    expect(isSingleLineTextInput(key({ alt: true }))).toBe(false);
    expect(isSingleLineTextInput(key({ ctrl: true }))).toBe(false);
    expect(isSingleLineTextInput(key({ cmd: true }))).toBe(false);
  });
});
