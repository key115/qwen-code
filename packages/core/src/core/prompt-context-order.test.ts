/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content, Part } from '@google/genai';
import { movePromptContextAheadOfUserText } from './prompt-context-order.js';
import { createUserPromptSubmitContextPart } from '../hooks/user-prompt-submit-context.js';
import { wrapAsyncHookContext } from '../hooks/async-hook-context.js';
import { REATTACH_BOUNDARY_METADATA } from '../services/image-payload-references.js';
import { fnResponse } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: ./prompt-context-order.ts の movePromptContextAheadOfUserText() のテスト。
// LLM 送信用の会話履歴で、user メッセージ内のユーザー自身のテキストの後ろに付いた注入コンテキスト
// （system-reminder・UserPromptSubmit フック出力・非同期フック出力）を、ユーザーテキストの前へ移す
// ことで、モデルが最後に読む内容がユーザーの指示になるようにする。一方で、ツール結果を含むエントリや
// 画像の再添付領域などは並べ替えず、入力配列も変更しない（純粋関数）ことを検証する。
// 実装は ./llm-chat.ts と services/chatCompressionService.ts から呼ばれる。

// 【補足】Part（メッセージの部品）を作る小さなファクトリ群:
// own = ユーザー自身のテキスト、reminder = <system-reminder> で包んだ注入テキスト、
// hook = UserPromptSubmit フックの出力パート、asyncHook = 非同期フックの出力パート。
const own = (text: string): Part => ({ text });
const reminder = (text = 'active todo'): Part => ({
  text: `<system-reminder>\n${text}\n</system-reminder>`,
});
const hook = (text = 'hook context'): Part =>
  createUserPromptSubmitContextPart(text);
const asyncHook = (text = 'async hook output'): Part => ({
  text: wrapAsyncHookContext(text),
});

describe('movePromptContextAheadOfUserText', () => {
  // 【補足】ユーザーテキストの後ろに続く注入パートの連続（run）だけが前へ移動し、元から前にあった
  // reminder はその位置のまま、移動したものはその直後に入る。
  it('moves the injected run trailing the caller text ahead of it', () => {
    const content: Content = {
      role: 'user',
      parts: [reminder(), own('do the thing'), hook()],
    };

    expect(movePromptContextAheadOfUserText([content])).toEqual([
      { role: 'user', parts: [reminder(), hook(), own('do the thing')] },
    ]);
  });

  it('hoists a trailing async hook block ahead of the caller text', () => {
    const content: Content = {
      role: 'user',
      parts: [own('do the thing'), asyncHook()],
    };

    expect(movePromptContextAheadOfUserText([content])).toEqual([
      { role: 'user', parts: [asyncHook(), own('do the thing')] },
    ]);
  });

  it('hoists async + sync injected blocks ahead of the caller text, keeping their order', () => {
    // The co-occurrence stored shape: the client splices async ahead of the
    // trailing sync receipt, so the entry is [own, async, sync]. The wire
    // copy must end in the user's instruction, not in hook output.
    // （同時発生時に保存される形: クライアントは非同期出力を末尾の同期受領記録の前に挿入するので、
    // エントリは [own, async, sync] になる。送信用コピーは、フック出力ではなくユーザーの指示で
    // 終わらなければならない）
    const content: Content = {
      role: 'user',
      parts: [own('do the thing'), asyncHook(), hook()],
    };

    expect(movePromptContextAheadOfUserText([content])).toEqual([
      { role: 'user', parts: [asyncHook(), hook(), own('do the thing')] },
    ]);
  });

  // 【補足】ユーザー自身のパートが無い（注入パートだけの）エントリは移動先が無いので、そのまま返す。
  it('returns an all-injected entry unchanged', () => {
    const content: Content = { role: 'user', parts: [reminder(), hook()] };

    expect(movePromptContextAheadOfUserText([content])).toEqual([content]);
  });

  // Pins the `lastOwnIndex === -1` half of the early return: without it the
  // splice re-emits parts[0], duplicating one tool_result under the same call
  // id — the shape `nonInteractiveCli` produces for parallel tool calls.
  // （早期リターンのうち `lastOwnIndex === -1` 側を固定する。これが無いと splice が parts[0] を
  // 再出力し、同じ呼び出し ID の tool_result が重複してしまう。これは `nonInteractiveCli` が
  // 並列ツール呼び出しで作る形である）
  it('returns an all-tool-result entry unchanged', () => {
    const content: Content = {
      role: 'user',
      parts: [
        fnResponse('read_file', { output: 'one' }, 'c1'),
        fnResponse('read_file', { output: 'two' }, 'c2'),
      ],
    };

    expect(movePromptContextAheadOfUserText([content])).toEqual([content]);
  });

  // 【補足】ツール結果（functionResponse）がエントリの途中にある場合は、tool_call と tool_result の
  // 対応関係を崩さないよう、並べ替え自体を行わない。
  it('leaves an entry whose tool result sits mid-entry unchanged', () => {
    const content: Content = {
      role: 'user',
      parts: [
        own('do it'),
        fnResponse('read_file', { output: 'x' }, 'c1'),
        hook(),
      ],
    };

    expect(movePromptContextAheadOfUserText([content])).toEqual([content]);
  });

  // 【補足】ユーザーパートの間にある reminder は移動の境界になり、移動するのは最後のユーザーパートの
  // 後ろにある注入パートだけ（それが最後のユーザーパート 'step 2' の前に入る）。
  it('keeps a reminder the caller placed between its own parts', () => {
    const content: Content = {
      role: 'user',
      parts: [own('step 1'), reminder('mid'), own('step 2'), hook()],
    };

    expect(movePromptContextAheadOfUserText([content])).toEqual([
      {
        role: 'user',
        parts: [own('step 1'), reminder('mid'), hook(), own('step 2')],
      },
    ]);
  });

  // 【補足】REATTACH_BOUNDARY_METADATA 付きのマーカー以降（画像の再添付領域）は常に末尾に残す。
  it('keeps the reattach region last', () => {
    const marker: Part = {
      text: '[Image #abc: image/png, 3 bytes]',
      partMetadata: { [REATTACH_BOUNDARY_METADATA]: true },
    };
    const image: Part = {
      inlineData: { mimeType: 'image/png', data: 'png' },
    };
    const content: Content = {
      role: 'user',
      parts: [own('describe it'), hook(), marker, image],
    };

    expect(movePromptContextAheadOfUserText([content])).toEqual([
      { role: 'user', parts: [hook(), own('describe it'), marker, image] },
    ]);
  });

  // 【補足】保存済み履歴を壊さないため、入力を変更しないこと（JSON で深いコピーを取って比較）を検証する。
  it('does not mutate the entries it is given', () => {
    const parts = [reminder(), own('do the thing'), hook()];
    const contents: Content[] = [{ role: 'user', parts }];
    const before = JSON.parse(JSON.stringify(contents));

    movePromptContextAheadOfUserText(contents);

    expect(JSON.parse(JSON.stringify(contents))).toEqual(before);
  });
});
