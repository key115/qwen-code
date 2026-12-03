/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  checkHostedTodoWriteInput,
  HOSTED_TODO_CONTENT_MAX_CHARS,
  HOSTED_TODO_MAX_DEPENDENCIES,
  HOSTED_TODO_MAX_ITEMS,
  HOSTED_TODO_MAX_SERIALIZED_BYTES,
} from './hosted-workspace-tool-input.js';

// 【補足】このファイルの役割: hosted-workspace-tool-input.ts の checkHostedTodoWriteInput() のテスト。
// todo_write はモデルが作業の ToDo リストを書き込むツールで、Hosted セッションでは引数をワークスペースの
// リソース獲得より前にここで検証する。不正な引数は例外ではなく error 文字列で返され、
// 「todo_write の引数を直して再試行（retry）せよ」というメッセージとしてモデルに渡る。
// 検証観点: 受理される最小・空・上限ちょうどのリスト、文字数をコードポイントで数えること、
// blockedBy: null を「省略」とみなし呼び出し元の入力は書き換えないこと、各種不正入力の拒否と
// エラーメッセージの内容、エラーが最初の不正項目の番号を指すこと。

// 【補足】正しい todo 項目 1 件を作るヘルパー。overrides で一部のフィールドだけ上書き・追加できる
// （スプレッド構文で後ろのキーが前のキーを上書きする）。
const item = (overrides: Record<string, unknown> = {}) => ({
  id: 'a',
  content: 'first',
  status: 'pending',
  ...overrides,
});

describe('checkHostedTodoWriteInput', () => {
  // 【補足】最小のリストは受理され、input は元の引数と同じ内容で返る。
  it('accepts a minimal list and returns the input unchanged', () => {
    const args = { todos: [item()] };
    const check = checkHostedTodoWriteInput(args);
    expect(check.error).toBeUndefined();
    expect(check.input).toEqual(args);
  });

  // 【補足】空のリストも受理する（ToDo を全部消すリセットとして使われる）。
  it('accepts an empty list as a reset', () => {
    expect(checkHostedTodoWriteInput({ todos: [] }).error).toBeUndefined();
  });

  // 【補足】上限「ちょうど」の値が拒否されないこと（境界値テスト）を確認する:
  //   blockedBy: [] はそのまま残る / content 1000 文字 + 依存 32 件 / 項目 64 件 / id 500 文字 /
  //   シリアライズ後 16 KiB 以内に収まる 14 件 × 1000 文字のリスト。
  it('accepts an explicit empty blockedBy and a list at every limit', () => {
    const emptyDependencies = { todos: [item({ blockedBy: [] })] };
    const empty = checkHostedTodoWriteInput(emptyDependencies);
    expect(empty.error).toBeUndefined();
    expect(
      (empty.input['todos'] as Array<Record<string, unknown>>)[0]['blockedBy'],
    ).toEqual([]);
    const atLimits = {
      todos: [
        item({
          content: 'x'.repeat(HOSTED_TODO_CONTENT_MAX_CHARS),
          blockedBy: Array.from(
            { length: HOSTED_TODO_MAX_DEPENDENCIES },
            (_, index) => `d${index}`,
          ),
        }),
      ],
    };
    expect(checkHostedTodoWriteInput(atLimits).error).toBeUndefined();
    const atItems = {
      todos: Array.from({ length: HOSTED_TODO_MAX_ITEMS }, (_, index) =>
        item({ id: `i${index}` }),
      ),
    };
    expect(checkHostedTodoWriteInput(atItems).error).toBeUndefined();
    expect(
      checkHostedTodoWriteInput({ todos: [item({ id: 'x'.repeat(500) })] })
        .error,
    ).toBeUndefined();
    const nearCeiling = {
      todos: Array.from({ length: 14 }, (_, index) =>
        item({ id: `c${index}`, content: 'x'.repeat(1000) }),
      ),
    };
    expect(
      Buffer.byteLength(JSON.stringify(nearCeiling.todos), 'utf8'),
    ).toBeLessThanOrEqual(HOSTED_TODO_MAX_SERIALIZED_BYTES);
    expect(checkHostedTodoWriteInput(nearCeiling).error).toBeUndefined();
  });

  // 【補足】content の文字数は UTF-16 のコード単位（String.length）ではなくコードポイントで数える。
  // 絵文字はコード単位では 2 だがコードポイントでは 1 なので、990 + 絵文字 10 個 = 1000 文字として受理される。
  // `[...content]` はスプレッドで文字列をコードポイント単位の配列に分解する書き方。
  it('counts content in code points so astral characters fit the declared ceiling', () => {
    const content = 'x'.repeat(990) + '😀'.repeat(10);
    expect([...content].length).toBe(HOSTED_TODO_CONTENT_MAX_CHARS);
    expect(content.length).toBe(1010);
    expect(
      checkHostedTodoWriteInput({ todos: [item({ content })] }).error,
    ).toBeUndefined();
  });

  // 【補足】blockedBy: null は省略扱いとなり、返される input からはキーが消える。
  // 一方、呼び出し元が渡した args 自体は書き換えられず null のまま残る（新しいオブジェクトを返す）。
  it('treats a null blockedBy as omitted without rewriting the caller input', () => {
    const args = { todos: [item({ blockedBy: null })] };
    const check = checkHostedTodoWriteInput(args);
    expect(check.error).toBeUndefined();
    expect(
      (check.input['todos'] as Array<Record<string, unknown>>)[0],
    ).not.toHaveProperty('blockedBy');
    expect((args.todos[0] as Record<string, unknown>)['blockedBy']).toBeNull();
  });

  // 【補足】拒否されるべき入力の一覧。各行は [ラベル, 引数, エラーメッセージに含まれるべき文字列]。
  // todos 欠落・型違い、項目が null/文字列/配列、未知のキー（トップレベル・項目）、空や長すぎる id、
  // 空白だけの content、上限超えの content、未知の status、blockedBy の型違い・空 id・数値・件数超過、
  // 項目数超過、シリアライズ後のバイト数超過（40 件 × 500 文字 > 16 KiB）。
  const refusals: Array<[string, Record<string, unknown>, string]> = [
    ['no todos', {}, 'requires a todos array'],
    ['todos is a string', { todos: 'x' }, 'requires a todos array'],
    ['item is null', { todos: [null] }, 'item 0 to have an object'],
    ['item is a string', { todos: ['step'] }, 'item 0 to have an object'],
    ['item is an array', { todos: [[]] }, 'item 0 to have an object'],
    [
      'extra top-level key',
      { todos: [item()], merge: true },
      'unsupported argument "merge"',
    ],
    [
      'extra item key',
      { todos: [item({ owner: 'x' })] },
      'no argument other than id, content, status and blockedBy',
    ],
    ['empty id', { todos: [item({ id: '' })] }, 'a nonempty id'],
    ['id over 500', { todos: [item({ id: 'x'.repeat(501) })] }, 'at most 500'],
    [
      'whitespace content',
      { todos: [item({ content: '   ' })] },
      'a nonempty content',
    ],
    [
      'content over the cap',
      {
        todos: [
          item({ content: 'x'.repeat(HOSTED_TODO_CONTENT_MAX_CHARS + 1) }),
        ],
      },
      `at most ${HOSTED_TODO_CONTENT_MAX_CHARS} characters`,
    ],
    [
      'bad status',
      { todos: [item({ status: 'done' })] },
      'a status of pending',
    ],
    [
      'blockedBy is a string',
      { todos: [item({ blockedBy: 'b' })] },
      'blockedBy as an array of ids',
    ],
    [
      'blockedBy holds an empty id',
      { todos: [item({ blockedBy: [''] })] },
      'blockedBy as an array of ids',
    ],
    [
      'blockedBy holds a number',
      { todos: [item({ blockedBy: [1] })] },
      'blockedBy as an array of ids',
    ],
    [
      'blockedBy over the cap',
      {
        todos: [
          item({
            blockedBy: Array.from(
              { length: HOSTED_TODO_MAX_DEPENDENCIES + 1 },
              (_, index) => `d${index}`,
            ),
          }),
        ],
      },
      `blockedBy of at most ${HOSTED_TODO_MAX_DEPENDENCIES} ids`,
    ],
    [
      'more items than the cap',
      {
        todos: Array.from({ length: HOSTED_TODO_MAX_ITEMS + 1 }, (_, index) =>
          item({ id: `t${index}` }),
        ),
      },
      `at most ${HOSTED_TODO_MAX_ITEMS} todos`,
    ],
    [
      'more serialized bytes than the cap',
      {
        todos: Array.from({ length: 40 }, (_, index) =>
          item({ id: `t${index}`, content: 'x'.repeat(500) }),
        ),
      },
      `at most ${HOSTED_TODO_MAX_SERIALIZED_BYTES} serialized bytes`,
    ],
  ];

  // 【補足】どの拒否でもエラーには個別の理由に加え、ツール名 'todo_write' と再試行の指示 'retry' が含まれることを確認する。
  // モデルが何を直せばよいか分かるメッセージになっているかの検証。
  it.each(refusals)('refuses %s', (_label, args, expected) => {
    const check = checkHostedTodoWriteInput(args as Record<string, unknown>);
    expect(check.error).toBeDefined();
    expect(check.error).toContain(expected);
    expect(check.error).toContain('todo_write');
    expect(check.error).toContain('retry');
  });

  // 【補足】エラーが指す項目番号は 0 始まりで最初の不正項目（3 番目 = item 2）であり、リストの長さではないことを確認する。
  it('reports the index of the first bad item, not the list length', () => {
    const check = checkHostedTodoWriteInput({
      todos: [
        item({ id: 'a' }),
        item({ id: 'b' }),
        item({ id: 'c', status: 'done' }),
        item({ id: 'd' }),
      ],
    });
    expect(check.error).toContain('item 2');
  });
});
