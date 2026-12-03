/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sdk-human-input.ts の readHumanInputFromSdkMessage() のユニットテスト。
// SDK（stream-json 入力）から来たメッセージのうち「人間が入力したもの」だけをテキストとして取り出せるかを検証する。
// 取り出したテキストは session.ts でワークフロー意図判定（例: 'ultracode' などのキーワード）に使われるため、
// ツール結果やサブエージェント由来のテキストを誤って「人間の指示」と見なすと、意図しないワークフロー起動につながる。
import { describe, expect, it } from 'vitest';
import { readHumanInputFromSdkMessage } from './sdk-human-input.js';

// 【補足】正しい形の人間入力メッセージ（基準データ）。各テストはスプレッド構文 `{ ...humanMessage, ... }` で
// 一部のフィールドだけ上書きして不正パターンを作る（Java ならビルダーで 1 項目だけ変えるイメージ）。
const humanMessage = {
  type: 'user',
  origin: { kind: 'human' },
  parent_tool_use_id: null,
  message: { role: 'user', content: '  ultracode audit\n' },
};

describe('readHumanInputFromSdkMessage', () => {
  // 【補足】前後の空白や改行を trim せず、原文のまま返すことを確認する。
  it('keeps explicitly declared original text intact', () => {
    expect(readHumanInputFromSdkMessage(humanMessage)).toEqual({
      text: '  ultracode audit\n',
    });
  });

  // 【補足】origin が欠けている・型が違う・kind が 'human' 以外の場合は「人間入力と判断できない」ため undefined。
  // `%j` はテスト名に値を JSON 形式で埋め込む vitest の書式指定子。
  it.each([
    undefined,
    null,
    [],
    'human',
    true,
    { kind: 'automatic' },
    { kind: true },
  ])('downgrades an invalid origin to unknown: %j', (origin) => {
    expect(
      readHumanInputFromSdkMessage({ ...humanMessage, origin }),
    ).toBeUndefined();
  });

  // 【補足】type が assistant、parent_tool_use_id がある（空文字でも null ではないので対象外）、
  // role が assistant、message が null、content がオブジェクト、といった「人間入力ではない形」を除外することを確認する。
  it.each([
    { type: 'assistant' },
    { parent_tool_use_id: 'tool-1' },
    { parent_tool_use_id: '' },
    { message: { role: 'assistant', content: 'ultracode' } },
    { message: null },
    { message: { role: 'user', content: {} } },
  ])('does not promote ineligible message shapes: %j', (overrides) => {
    expect(
      readHumanInputFromSdkMessage({ ...humanMessage, ...overrides }),
    ).toBeUndefined();
  });

  // 【補足】content が配列の場合、type が 'text' で text が文字列のブロックだけを順に改行で連結する。
  // image / resource 内のテキストや、text が数値のブロックは無視されることを確認する。
  it('reads only top-level text blocks in order', () => {
    expect(
      readHumanInputFromSdkMessage({
        ...humanMessage,
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'inspect this' },
            { type: 'image', data: 'ultracode' },
            { type: 'resource', resource: { text: 'workflow' } },
            { type: 'text', text: 42 },
            { type: 'text', text: 'next' },
          ],
        },
      }),
    ).toEqual({ text: 'inspect this\nnext' });
  });

  // 【補足】tool_use / tool_result ブロックが 1 つでも混ざっていれば、text ブロックがあってもメッセージ全体を拒否する。
  // ツール結果の返送メッセージに含まれるテキストを人間の入力と誤認しないための安全側の判定。
  it.each(['tool_use', 'tool_result'])(
    'rejects the entire mixed message containing %s',
    (type) => {
      expect(
        readHumanInputFromSdkMessage({
          ...humanMessage,
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'workflow' },
              { type, content: [{ type: 'text', text: 'ultracode' }] },
            ],
          },
        }),
      ).toBeUndefined();
    },
  );
});
