/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  createUserPromptSubmitContextPart,
  deliveredUserPromptSubmitContexts,
  hasUserPromptSubmitContext,
  isUserPromptSubmitContextPartText,
  restoreUserPromptSubmitContextReceipt,
  stripTrailingUserPromptSubmitContextPart,
  USER_PROMPT_SUBMIT_CONTEXT_OPEN_TAG,
  USER_PROMPT_SUBMIT_CONTEXT_CLOSE_TAG,
} from './user-prompt-submit-context.js';
import { wrapUserPromptSubmitContext } from '../utils/transcript-records.js';

// 【補足】このファイルの役割: user-prompt-submit-context.ts の単体テスト。
// UserPromptSubmit フックが返した additionalContext は、予約タグ（<qwen:user-prompt-submit-context> … ）で
// 囲んだテキスト part として、LLM に送るユーザーメッセージの末尾に追加される。このモジュールはその part の
// 生成・判定・除去・再開時の復元を担う（呼び出し元: core/llm-chat.ts、core/client.ts、
// services/session-api-history.ts、services/sessionTitle.ts など）。
// 最重要の設計点は「タグの見た目だけで注入済みと判定しない」こと。生成時に Symbol キーの“受領印（receipt）”を
// part に付け、ユーザーが同じ形のタグを手書きしても注入済みと誤認しない（重複注入の抑止を悪用されない）ことを
// 多くのテストで確認している。

// 【補足】タグで囲む処理（実体は utils/transcript-records.ts）の検証群。開始タグ・改行・本文・改行・終了タグの形になり、
// isUserPromptSubmitContextPartText で「タグ付き part」と認識されることを確認する。
describe('wrapUserPromptSubmitContext', () => {
  it('wraps context between the open and close tags', () => {
    expect(wrapUserPromptSubmitContext('extra context')).toBe(
      `${USER_PROMPT_SUBMIT_CONTEXT_OPEN_TAG}\nextra context\n${USER_PROMPT_SUBMIT_CONTEXT_CLOSE_TAG}`,
    );
  });

  it('produces text recognized by isUserPromptSubmitContextPartText', () => {
    expect(
      isUserPromptSubmitContextPartText(
        wrapUserPromptSubmitContext('multi\nline\ncontext'),
      ),
    ).toBe(true);
  });
});

// 【補足】末尾のタグ付き part を取り除く処理（セッションタイトル生成時に注入コンテキストを除外するのに使う）の検証群。
// 他に part がある場合だけ末尾を除去し、唯一の part や「タグを含むだけの文章」は残す。
// 除去しない場合は同じ配列参照（toBe）をそのまま返すことも確認している。
describe('stripTrailingUserPromptSubmitContextPart', () => {
  it('drops a trailing whole-part tagged block when other parts exist', () => {
    const tagged = wrapUserPromptSubmitContext('ctx');
    expect(
      stripTrailingUserPromptSubmitContextPart([
        { text: 'my prompt' },
        { text: tagged },
      ]),
    ).toEqual([{ text: 'my prompt' }]);
  });

  it('keeps a sole part that matches the tag shape', () => {
    const tagged = wrapUserPromptSubmitContext('ctx');
    const parts = [{ text: tagged }];
    expect(stripTrailingUserPromptSubmitContextPart(parts)).toBe(parts);
  });

  it('keeps parts when the trailing part is not a whole tagged block', () => {
    const parts = [
      { text: 'my prompt' },
      { text: `quote: ${wrapUserPromptSubmitContext('ctx')}` },
    ];
    expect(stripTrailingUserPromptSubmitContextPart(parts)).toBe(parts);
  });
});

// 【補足】part 生成の検証群。テキストはタグで囲んだブロックになり、受領印付きなので
// hasUserPromptSubmitContext で注入済みと判定されることを確認する。
describe('createUserPromptSubmitContextPart', () => {
  it('produces a part whose text is the wrapped block', () => {
    expect(createUserPromptSubmitContextPart('ctx').text).toBe(
      wrapUserPromptSubmitContext('ctx'),
    );
  });

  it('produces a part that satisfies hasUserPromptSubmitContext', () => {
    const part = createUserPromptSubmitContextPart('ctx');
    expect(
      hasUserPromptSubmitContext(
        { role: 'user', parts: [{ text: 'my prompt' }, part] },
        'ctx',
      ),
    ).toBe(true);
  });
});

// 【補足】受領印の復元の検証群。Symbol キーは JSON に保存されないため、セッション再開でトランスクリプトから
// 履歴を再構築すると受領印が失われる。記録された hookContext と本文が一致する末尾 part にだけ印を押し直し、
// 一致しないものには押さないことを確認する（唯一の part の場合も対象）。
describe('restoreUserPromptSubmitContextReceipt', () => {
  it('re-stamps a trailing matching tagged part', () => {
    const entry = {
      role: 'user',
      parts: [
        { text: 'my prompt' },
        { text: wrapUserPromptSubmitContext('ctx') },
      ],
    };
    expect(hasUserPromptSubmitContext(entry, 'ctx')).toBe(false);
    restoreUserPromptSubmitContextReceipt(entry, 'ctx');
    expect(hasUserPromptSubmitContext(entry, 'ctx')).toBe(true);
  });

  it('leaves a non-matching or malformed entry untouched', () => {
    const entry = {
      role: 'user',
      parts: [
        { text: 'my prompt' },
        { text: wrapUserPromptSubmitContext('other ctx') },
      ],
    };
    restoreUserPromptSubmitContextReceipt(entry, 'ctx');
    expect(hasUserPromptSubmitContext(entry, 'ctx')).toBe(false);
  });

  it('re-stamps a sole matching part from recorded hook provenance', () => {
    const sole = {
      role: 'user',
      parts: [{ text: wrapUserPromptSubmitContext('ctx') }],
    };
    expect(hasUserPromptSubmitContext(sole, 'ctx')).toBe(false);
    restoreUserPromptSubmitContextReceipt(sole, 'ctx');
    expect(hasUserPromptSubmitContext(sole, 'ctx')).toBe(true);
  });
});

// 【補足】hasUserPromptSubmitContext（このコンテキストが既に注入済みか）の検証群。注入済みと判定する条件:
//   1. user ロールのエントリであること（model の応答内では不可）
//   2. 本文が完全一致し、かつ受領印が付いていること（手書きの同形タグや別メタデータ付き part は不可）
//   3. 先頭（index 0）以外の位置にあること。ただし part が 1 つだけなら可（履歴圧縮後に救出された場合）
// 後から別の part が追加されても判定は維持される。不正な形の入力には例外でなく false を返す。
describe('hasUserPromptSubmitContext', () => {
  it('matches a receipt-stamped trailing block in a user entry', () => {
    const entry = {
      role: 'user',
      parts: [{ text: 'my prompt' }, createUserPromptSubmitContextPart('ctx')],
    };
    expect(hasUserPromptSubmitContext(entry, 'ctx')).toBe(true);
  });

  it('does not match when the payload bytes differ', () => {
    const entry = {
      role: 'user',
      parts: [
        { text: 'my prompt' },
        createUserPromptSubmitContextPart('older ctx'),
      ],
    };
    expect(hasUserPromptSubmitContext(entry, 'new ctx')).toBe(false);
  });

  it('does not match caller-authored tagged text, byte-for-byte identical', () => {
    // Caller-authored tags and catalog metadata cannot carry the receipt.
    // 呼び出し側が書いたタグやカタログのメタデータは受領印を持ち得ない。
    const entry = {
      role: 'user',
      parts: [
        { text: 'my prompt' },
        {
          text: wrapUserPromptSubmitContext('ctx'),
          partMetadata: { 'qwen-code:memory-catalog-snapshot': true },
        },
        { text: 'caller-authored catalog' },
      ],
    };
    expect(hasUserPromptSubmitContext(entry, 'ctx')).toBe(false);
  });

  it('does not match a receipt-stamped block in a model entry', () => {
    const entry = {
      role: 'model',
      parts: [{ text: 'my answer' }, createUserPromptSubmitContextPart('ctx')],
    };
    expect(hasUserPromptSubmitContext(entry, 'ctx')).toBe(false);
  });

  it('matches a receipt-stamped sole part rescued after compaction', () => {
    const entry = {
      role: 'user',
      parts: [createUserPromptSubmitContextPart('ctx')],
    };
    expect(hasUserPromptSubmitContext(entry, 'ctx')).toBe(true);
  });

  it('does not match a caller-authored sole tagged part', () => {
    const entry = {
      role: 'user',
      parts: [{ text: wrapUserPromptSubmitContext('ctx') }],
    };
    expect(hasUserPromptSubmitContext(entry, 'ctx')).toBe(false);
  });

  it('matches a delivered block after another part is appended', () => {
    const entry = {
      role: 'user',
      parts: [
        { text: 'my prompt' },
        createUserPromptSubmitContextPart('ctx'),
        { text: 'later ordinary context' },
      ],
    };
    expect(hasUserPromptSubmitContext(entry, 'ctx')).toBe(true);
  });

  it('does not match a stamped part at index zero', () => {
    const entry = {
      role: 'user',
      parts: [createUserPromptSubmitContextPart('ctx'), { text: 'my prompt' }],
    };
    expect(hasUserPromptSubmitContext(entry, 'ctx')).toBe(false);
  });

  it('returns false for an empty or malformed entry', () => {
    expect(hasUserPromptSubmitContext(undefined, 'ctx')).toBe(false);
    expect(hasUserPromptSubmitContext(null, 'ctx')).toBe(false);
    expect(hasUserPromptSubmitContext({}, 'ctx')).toBe(false);
    expect(hasUserPromptSubmitContext({ parts: 'not-an-array' }, 'ctx')).toBe(
      false,
    );
    expect(hasUserPromptSubmitContext({ role: 'user' }, 'ctx')).toBe(false);
    expect(hasUserPromptSubmitContext({ role: 'user', parts: [] }, 'ctx')).toBe(
      false,
    );
  });
});

// 【補足】テキストが「タグ付きブロックそのもの」かを判定する関数の検証群。前後の空白は許容するが、
// タグの前後にユーザーの文章がある・本文に予約タグが入れ子になっている・終了タグが無い・
// 開始/終了タグ直後/直前の改行が無い・終了タグだけ・空文字 はすべて拒否する（厳格な形式チェック）。
describe('isUserPromptSubmitContextPartText', () => {
  it('accepts a wrapped block with surrounding whitespace', () => {
    expect(
      isUserPromptSubmitContextPartText(
        `\n  ${wrapUserPromptSubmitContext('ctx')}\n`,
      ),
    ).toBe(true);
  });

  it('rejects text with user prose before the tag', () => {
    expect(
      isUserPromptSubmitContextPartText(
        `my own text ${wrapUserPromptSubmitContext('ctx')}`,
      ),
    ).toBe(false);
  });

  it('rejects text with user prose after the tag', () => {
    expect(
      isUserPromptSubmitContextPartText(
        `${wrapUserPromptSubmitContext('ctx')} trailing text`,
      ),
    ).toBe(false);
  });

  it('rejects nested reserved tags in the body', () => {
    expect(
      isUserPromptSubmitContextPartText(
        wrapUserPromptSubmitContext(
          `inner ${USER_PROMPT_SUBMIT_CONTEXT_OPEN_TAG} tag`,
        ),
      ),
    ).toBe(false);
  });

  it('rejects an unterminated open tag', () => {
    expect(
      isUserPromptSubmitContextPartText(
        `${USER_PROMPT_SUBMIT_CONTEXT_OPEN_TAG}\nctx`,
      ),
    ).toBe(false);
  });

  it('rejects a complete block without newline delimiters', () => {
    expect(
      isUserPromptSubmitContextPartText(
        `${USER_PROMPT_SUBMIT_CONTEXT_OPEN_TAG}ctx${USER_PROMPT_SUBMIT_CONTEXT_CLOSE_TAG}`,
      ),
    ).toBe(false);
  });

  it('rejects a lone close tag', () => {
    expect(
      isUserPromptSubmitContextPartText(USER_PROMPT_SUBMIT_CONTEXT_CLOSE_TAG),
    ).toBe(false);
  });

  it('rejects empty text', () => {
    expect(isUserPromptSubmitContextPartText('')).toBe(false);
  });
});

// 【補足】エントリ内で「配信済み」のコンテキスト一覧を返す関数（core/client.ts で使用）の検証群。
// hasUserPromptSubmitContext と同じ基準（user ロール・受領印あり・先頭以外または唯一の part）で判定する。
describe('deliveredUserPromptSubmitContexts', () => {
  // 【補足】複数フックのコンテキストを連結した 1 ブロック（第 2 引数 segments 付き）は元のコンテキスト単位で、
  // segments の無いブロックは本文全体で列挙されることを検証。
  it('lists a joined block context by context, and an unstamped one whole', () => {
    expect(
      deliveredUserPromptSubmitContexts({
        role: 'user',
        parts: [
          { text: 'prompt' },
          createUserPromptSubmitContextPart('a\n\nb', ['a', 'b']),
          createUserPromptSubmitContextPart('c\n\nd'),
        ],
      }),
    ).toEqual(['a', 'b', 'c\n\nd']);
  });

  it('ignores blocks without the receipt, a leading block and model entries', () => {
    const block = createUserPromptSubmitContextPart('a');
    expect(
      deliveredUserPromptSubmitContexts({
        role: 'user',
        parts: [{ text: 'prompt' }, { text: wrapUserPromptSubmitContext('a') }],
      }),
    ).toEqual([]);
    expect(
      deliveredUserPromptSubmitContexts({
        role: 'user',
        parts: [block, { text: 'prompt' }],
      }),
    ).toEqual([]);
    expect(
      deliveredUserPromptSubmitContexts({
        role: 'model',
        parts: [{ text: 'x' }, block],
      }),
    ).toEqual([]);
    expect(
      deliveredUserPromptSubmitContexts({ role: 'user', parts: [block] }),
    ).toEqual(['a']);
  });
});
