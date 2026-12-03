/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import { findRetainedCompactionTail } from './retained-compaction-tail.js';
import { markApiHistoryPrompt } from '../utils/api-history-metadata.js';

// 【補足】このファイルの役割: retained-compaction-tail.ts の findRetainedCompactionTail() の単体テスト。
// この関数は会話圧縮（compaction）時に「要約せず原文のまま残してよい末尾」の開始インデックスを返す
// （呼び出し元: chatCompressionService.ts）。ツール呼び出し（functionCall）と結果（functionResponse）の
// 対応が少しでも曖昧なまま末尾を残すと、API に不整合な履歴を送ってエラーになるため、
// 「確実に安全なときだけ数値、それ以外は undefined」という保守的な判定をここで網羅的に確認する。

// 【補足】テスト用の共通データ。prefix は「過去にやり取り済み」の履歴（user→model→user）で、
// インデックス 3 以降に検証対象の末尾を付け足して使う。そのため成功時の期待値は 3 になる。
// call()/result() は id を省略可能なツール呼び出し・ツール結果のエントリを作るヘルパー。
const prefix: Content[] = [
  { role: 'user', parts: [{ text: 'Earlier task' }] },
  { role: 'model', parts: [{ text: 'Earlier response' }] },
  { role: 'user', parts: [{ text: 'Continue' }] },
];
const call = (id?: string): Content => ({
  role: 'model',
  parts: [{ functionCall: { id, name: 'edit', args: {} } }],
});
const result = (id?: string): Content => ({
  role: 'user',
  parts: [{ functionResponse: { id, name: 'edit', response: { ok: true } } }],
});

describe('findRetainedCompactionTail', () => {
  // 【補足】正常系: モデルの応答（ツール呼び出し）→ その結果 → プロンプト ID 付きの次の入力。
  // markApiHistoryPrompt でプロンプト ID を付けた user エントリは「所有者が明確な入力」として許可される。
  it('selects one response with all its following results and input', () => {
    const followup = { ...prefix[0] };
    markApiHistoryPrompt(followup, 'followup-prompt');
    expect(
      findRetainedCompactionTail([...prefix, call('a'), result('a'), followup]),
    ).toBe(3);
  });
  // 【補足】プロンプト ID を持たない（＝誰が入れたか分からない）後続入力があれば undefined。
  // 例: システムが差し込んだリマインダー、parts が空、ツール結果と無関係なテキストの混在。
  // 3 つ目のケースは自身が functionResponse を含むので、result('a') を別途付けずに検証している。
  it.each([
    { role: 'user', parts: [{ text: 'Injected reminder.' }] },
    { role: 'user', parts: [] },
    {
      role: 'user',
      parts: [...result('a').parts!, { text: 'Unowned following input.' }],
    },
  ] as Content[])(
    'rejects following input without reliable ownership: %j',
    (entry) => {
      const tail = entry.parts?.some((part) => part.functionResponse)
        ? [call('a'), entry]
        : [call('a'), result('a'), entry];
      expect(findRetainedCompactionTail([...prefix, ...tail])).toBeUndefined();
    },
  );
  // 【補足】まだ履歴に追加されていないツール結果（pendingToolResult）も対応付けに使えること、
  // かつ渡した history 配列自体は変更しない（副作用がない）ことを確認。
  it('uses a pending result without changing stored history', () => {
    const history = [...prefix, call('a')];
    expect(findRetainedCompactionTail(history, result('a'))).toBe(3);
    expect(history).toHaveLength(4);
  });
  // 【補足】id が無くても、名前で 1 対 1 に対応付けられるなら許可される。
  it('accepts an unambiguous no-ID pair', () => {
    expect(findRetainedCompactionTail([...prefix, call(), result()])).toBe(3);
  });
  // 【補足】不完全・曖昧なツール対応はすべて undefined（末尾を残さない）にフォールバックする:
  //   - 結果が無い / id が違う / 同じ結果が 2 回 / 片方だけ id がある
  //   - id 無しの同名呼び出しが 2 つ（どちらの結果か特定できない）
  //   - テキスト応答の後に以前のツール結果が来る（対応する呼び出しが無い）
  // (...tail) は残余引数（rest parameter）。it.each に配列の配列を渡すと各要素が展開されて渡るため、
  // それを再び配列にまとめている。
  it.each([
    [call('a')],
    [call('a'), result('b')],
    [call('a'), result('a'), result('a')],
    [call('a'), result()],
    [call(), result('a')],
    [
      { role: 'model', parts: [...call().parts!, ...call().parts!] },
      result(),
      result(),
    ],
    [{ role: 'model', parts: [{ text: 'Done' }] }, result('earlier')],
  ] as Content[][])(
    'falls back for incomplete or ambiguous tools: %j',
    (...tail) => {
      expect(findRetainedCompactionTail([...prefix, ...tail])).toBeUndefined();
    },
  );
  // 【補足】圧縮時にシステムが挿入する定型の了解応答（'Got it. Thanks for...'）は「本物の応答」と
  // みなさない。それより前に本物の応答が無ければ、末尾を残す意味がないので undefined。
  it('requires earlier progress rather than just a summary acknowledgment', () => {
    const synthetic = {
      role: 'model',
      parts: [{ text: 'Got it. Thanks for the additional context!' }],
    };
    expect(
      findRetainedCompactionTail([
        prefix[0],
        synthetic,
        prefix[2],
        call('a'),
        result('a'),
      ]),
    ).toBeUndefined();
    expect(findRetainedCompactionTail([...prefix, synthetic])).toBeUndefined();
  });
  // 【補足】最初の応答しかない履歴（それ以前に進捗が無い）や、思考（thought）だけの途中応答は
  // 保持対象にしないことを確認。
  it('does not preserve a first response or thought-only partial', () => {
    expect(
      findRetainedCompactionTail([prefix[0], call('a'), result('a')]),
    ).toBeUndefined();
    expect(
      findRetainedCompactionTail([
        ...prefix,
        { role: 'model', parts: [{ text: 'thinking', thought: true }] },
      ]),
    ).toBeUndefined();
  });
});
