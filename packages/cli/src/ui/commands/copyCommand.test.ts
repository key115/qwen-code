/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { copyCommand } from './copyCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import { countMarkdownSourceBlocks } from '../utils/MarkdownDisplay.js';

// 【補足】このファイルの役割: `/copy [N] [<lang>|code|latex|mermaid] [<index>]` コマンド
// （copyCommand.ts）の単体テスト。/copy は AI の応答（role: 'model' の履歴）またはその一部
// （コードブロック・LaTeX 数式・mermaid 図など）をクリップボードにコピーする。主な検証観点:
//   1. 履歴が無い/AI 応答が無い場合のメッセージ
//   2. 応答全体のコピー（複数テキストパートの連結、思考（thought）パート・非テキストパートの除外）
//   3. コードブロック/LaTeX の抽出。Markdown のフェンス（``` や ~~~）の開始・終了判定が、画面の
//      描画側（ui/utils/MarkdownDisplay.tsx の countMarkdownSourceBlocks）と一致すること
//   4. 引数の解釈（`/copy 2` = 2 番目に新しい応答、`/copy code 2` = 2 個目のコードブロックなど）
//   5. クリップボード書き込み失敗時のエラー処理
// 実際のクリップボード操作（OS コマンド呼び出し）は副作用が大きいので vi.mock で差し替えている。

// 【補足】ui/utils/commandUtils.js を丸ごとモックし、copyToClipboard を「何もしない vi.fn()」に置き換える。
// これでテスト中に本物のクリップボードが書き換わらず、呼ばれた引数（コピー内容）だけを検証できる。
vi.mock('../utils/commandUtils.js', () => ({
  copyToClipboard: vi.fn(),
}));

describe('copyCommand', () => {
  let mockContext: CommandContext;
  let mockCopyToClipboard: Mock;
  let mockGetChat: Mock;
  let mockGetHistory: Mock;
  // 【補足】/copy が実際に履歴の取得に使うのは getHistoryShallow()（浅いコピーで軽量）。
  // 各テストではこれの戻り値に会話履歴を設定する。
  let mockGetHistoryShallow: Mock;

  // 【補足】毎テスト前にモックの呼び出し記録をリセットし、
  // config.getLlmClient().getChat() → { getHistory, getHistoryShallow } と辿れるコンテキストを作る。
  beforeEach(() => {
    vi.clearAllMocks();

    mockCopyToClipboard = vi.mocked(copyToClipboard);
    mockGetChat = vi.fn();
    mockGetHistory = vi.fn();
    mockGetHistoryShallow = vi.fn();

    mockContext = createMockCommandContext({
      services: {
        config: {
          getLlmClient: () => ({
            getChat: mockGetChat,
          }),
          getDebugLogger: () => ({
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
          }),
        },
      },
    });

    mockGetChat.mockReturnValue({
      getHistory: mockGetHistory,
      getHistoryShallow: mockGetHistoryShallow,
    });
  });

  // 【補足】「偽のフェンス（false fence）」の後でも、/copy が画面の描画側と同じブロックを選ぶこと。
  // 例: ```text で始まったコードブロック内の "```not-a-close" は（後ろに文字があるので）閉じフェンスでは
  // ない。そのため直後の $$hidden$$ はまだコードブロックの中身であり、数式として扱ってはならない。
  // 本当の閉じフェンス ``` の後の $$visible$$ が 1 番目の LaTeX ブロックになる。
  // まず描画側の countMarkdownSourceBlocks で「描画側が認識するブロック」を確認し、
  // 次に /copy が同じ内容をコピーすることを確かめている（両者の判定のずれを防ぐ）。
  it.each([
    {
      kind: 'latex',
      markdown: [
        '```text',
        '```not-a-close',
        '$$',
        'hidden',
        '$$',
        '$hidden_inline$',
        '```',
        '$$',
        'visible',
        '$$',
        '$visible_inline$',
      ].join('\n'),
      expected: 'visible',
    },
    {
      kind: 'mermaid',
      markdown: [
        '````text',
        '````not-a-close',
        '```mermaid',
        'flowchart LR',
        '  H[Hidden] --> X[Target]',
        '```',
        '````',
        '```mermaid',
        'flowchart LR',
        '  V[Visible] --> Y[Target]',
        '```',
      ].join('\n'),
      expected: 'flowchart LR\n  V[Visible] --> Y[Target]',
    },
  ])(
    'copies the $kind source identified by the renderer after a false fence',
    async ({ kind, markdown, expected }) => {
      const sources: Array<{ kind: string; source: string; index: number }> =
        [];
      countMarkdownSourceBlocks(markdown, (kind, source, index) => {
        sources.push({ kind, source, index });
      });
      expect(sources).toEqual([{ kind, source: expected, index: 1 }]);
      mockGetHistoryShallow.mockReturnValue([
        { role: 'model', parts: [{ text: markdown }] },
      ]);
      mockCopyToClipboard.mockResolvedValue(undefined);

      await copyCommand.action!(mockContext, `${kind} 1`);

      expect(mockCopyToClipboard).toHaveBeenCalledExactlyOnceWith(expected);
    },
  );

  // 【補足】以下 3 件: チャットが無い / 履歴が空 / ユーザー発言しかない場合は、何もコピーせず
  // 「No output in history」を返すこと。
  // `if (!copyCommand.action) throw ...` は action が省略可能（optional）なプロパティであるため、
  // 型を「必ず存在する」に絞り込む（型ガード）目的の定型句。
  it('should return info message when no history is available', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetChat.mockReturnValue(undefined);

    const result = await copyCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'No output in history',
    });

    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  it('should return info message when history is empty', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([]);

    const result = await copyCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'No output in history',
    });

    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  it('should return info message when no AI messages are found in history', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const historyWithUserOnly = [
      {
        role: 'user',
        parts: [{ text: 'Hello' }],
      },
    ];

    mockGetHistoryShallow.mockReturnValue(historyWithUserOnly);

    const result = await copyCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'No output in history',
    });

    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】基本の成功ケース: 引数なしの /copy で直近の AI 応答のテキストをコピーし、成功メッセージを返す。
  it('should copy last AI message to clipboard successfully', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const historyWithAiMessage = [
      {
        role: 'user',
        parts: [{ text: 'Hello' }],
      },
      {
        role: 'model',
        parts: [{ text: 'Hi there! How can I help you?' }],
      },
    ];

    mockGetHistoryShallow.mockReturnValue(historyWithAiMessage);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Last output copied to the clipboard',
    });

    expect(mockCopyToClipboard).toHaveBeenCalledWith(
      'Hi there! How can I help you?',
    );
  });

  // 【補足】1 つの応答が複数のテキストパートに分かれている場合（ストリーミングで分割されて保存される等）、
  // 区切り文字なしでそのまま連結してコピーすること。
  it('should handle multiple text parts in AI message', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const historyWithMultipleParts = [
      {
        role: 'model',
        parts: [{ text: 'Part 1: ' }, { text: 'Part 2: ' }, { text: 'Part 3' }],
      },
    ];

    mockGetHistoryShallow.mockReturnValue(historyWithMultipleParts);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('Part 1: Part 2: Part 3');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Last output copied to the clipboard',
    });
  });

  // 【補足】thought: true のパート（モデルの内部推論 = 思考過程）はコピー対象から除外すること。
  // ユーザーが欲しいのは画面に表示される最終回答なので。
  it('should not copy thought parts from the last AI message', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const historyWithThoughtPart = [
      {
        role: 'model',
        parts: [
          { text: 'internal reasoning', thought: true },
          { text: 'Visible report' },
        ],
      },
    ];

    mockGetHistoryShallow.mockReturnValue(historyWithThoughtPart);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('Visible report');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Last output copied to the clipboard',
    });
  });

  // 【補足】画像などテキスト以外のパートは無視し、テキストパートだけを連結すること。
  it('should filter out non-text parts', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const historyWithMixedParts = [
      {
        role: 'model',
        parts: [
          { text: 'Text part' },
          { image: 'base64data' }, // Non-text part （テキストではないパート）
          { text: ' more text' },
        ],
      },
    ];

    mockGetHistoryShallow.mockReturnValue(historyWithMixedParts);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('Text part more text');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Last output copied to the clipboard',
    });
  });

  // 【補足】AI 応答が複数あるときは、履歴の末尾に最も近い（最新の）応答をコピーすること。
  it('should get the last AI message when multiple AI messages exist', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const historyWithMultipleAiMessages = [
      {
        role: 'model',
        parts: [{ text: 'First AI response' }],
      },
      {
        role: 'user',
        parts: [{ text: 'User message' }],
      },
      {
        role: 'model',
        parts: [{ text: 'Second AI response' }],
      },
    ];

    mockGetHistoryShallow.mockReturnValue(historyWithMultipleAiMessages);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('Second AI response');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Last output copied to the clipboard',
    });
  });

  // 【補足】`/copy code` は言語を問わず「最後の」コードブロック（ここでは 2 個目の mermaid）の中身を
  // フェンス行を除いてコピーし、何番目のブロックだったかをメッセージに含めること。
  it('should copy the last fenced code block with /copy code', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              'Example:',
              '```js',
              'const first = true;',
              '```',
              '```mermaid',
              'flowchart TD',
              '  A --> B',
              '```',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'code');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('flowchart TD\n  A --> B');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Code block 2 copied to the clipboard',
    });
  });

  // 【補足】コードブロック内の「フェンスに見えるが閉じフェンスではない行」は中身として残すこと
  // （CommonMark の規則に沿った判定）:
  //   - "```not-a-close"   : フェンス記号の後ろに文字があるので閉じない
  //   - "~~~~ still-code"  : 同上（~~~ フェンス内）
  //   - "``` "        : 後ろがノーブレークスペース（通常の空白ではない）なので閉じない
  it.each([
    ['```', '```not-a-close'],
    ['~~~', '~~~~ still-code'],
    ['```', '```\u00a0'],
  ])(
    'keeps %s fence-looking content in the copied block',
    async (fence, contentLine) => {
      const content = [
        `${fence}text`,
        'alpha',
        contentLine,
        'beta',
        fence,
      ].join('\n');
      mockGetHistoryShallow.mockReturnValue([
        { role: 'model', parts: [{ text: content }] },
      ]);

      await copyCommand.action!(mockContext, 'code');

      expect(mockCopyToClipboard).toHaveBeenCalledExactlyOnceWith(
        `alpha\n${contentLine}\nbeta`,
      );
    },
  );

  // 【補足】開始フェンスより長い閉じフェンス（```` など）や、後ろに空白・タブだけが続く閉じフェンスは
  // 正しく閉じフェンスとして認識すること。改行コードが CRLF（\r\n、Windows 形式）でも同様。
  it.each(['```', '~~~'])(
    'accepts a longer %s closing fence followed by spaces and tabs',
    async (fence) => {
      const content = [`${fence}text`, 'alpha', `${fence}${fence[0]} \t`].join(
        '\r\n',
      );
      mockGetHistoryShallow.mockReturnValue([
        { role: 'model', parts: [{ text: content }] },
      ]);

      await copyCommand.action!(mockContext, 'code');

      expect(mockCopyToClipboard).toHaveBeenCalledExactlyOnceWith('alpha');
    },
  );

  // 【補足】コードブロック内の LaTeX（$$...$$ や $...$）は数式として数えず、正しい閉じフェンスの後の
  // ものだけを対象にすること。ブロック数式（latex）とインライン数式（inline-latex）の両方で確認する。
  it.each(['```', '~~~'])(
    'keeps LaTeX inside %s code until a valid closing fence',
    async (fence) => {
      const content = [
        `${fence}text`,
        `${fence}not-a-close`,
        '$$',
        'hidden',
        '$$',
        '$hidden_inline$',
        fence,
        '$$',
        'visible',
        '$$',
        '$visible_inline$',
      ].join('\n');
      mockGetHistoryShallow.mockReturnValue([
        { role: 'model', parts: [{ text: content }] },
      ]);

      await copyCommand.action!(mockContext, 'latex 1');
      expect(mockCopyToClipboard).toHaveBeenLastCalledWith('visible');
      await copyCommand.action!(mockContext, 'inline-latex 1');
      expect(mockCopyToClipboard).toHaveBeenLastCalledWith('visible_inline');
    },
  );

  // 【補足】"```still-code" のように文字付きのフェンスでしか終わっていないブロックは未完了とみなし、
  // コピーせずに「該当するコードブロックが無い」と返すこと。
  it('does not copy an unfinished block closed only by a fence with text', async () => {
    mockGetHistoryShallow.mockReturnValue([
      { role: 'model', parts: [{ text: '```text\nalpha\n```still-code' }] },
    ]);

    const result = await copyCommand.action!(mockContext, 'code');

    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      content: 'No matching code block found in the last AI output.',
    });
  });

  // 【補足】`/copy code 2` は先頭から数えて 2 番目のコードブロック（1 始まり）をコピーすること。
  it('should copy a numbered fenced code block with /copy code 2', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '```ts',
              'const first = 1;',
              '```',
              '```json',
              '{"second": true}',
              '```',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'code 2');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('{"second": true}');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Code block 2 copied to the clipboard',
    });
  });

  // The argument hint is `[N] [<lang>|code|latex|mermaid] [<index>]`, every
  // group optional, so "message N, block M" is a documented form. The leading
  // N is stripped as the message index, leaving a bare number as the whole
  // selector argument.
  //
  // 日本語
  // 引数ヒントは `[N] [<lang>|code|latex|mermaid] [<index>]` で、どの部分も省略可能なので、
  // 「N 番目の応答の M 番目のブロック」（例: `/copy 1 2`）は文書化された正しい書き方である。
  // 先頭の N はメッセージ番号として取り除かれ、残った裸の数字だけがセレクター引数全体になる。
  // 【補足】つまり `/copy 1 2` は「最新の応答の 2 番目のコードブロック」を意味する。
  it('should copy a numbered code block with /copy 1 2', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '```ts',
              'const first = 1;',
              '```',
              '```json',
              '{"second": true}',
              '```',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '1 2');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('{"second": true}');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Code block 2 copied to the clipboard',
    });
  });

  // 【補足】`/copy 1 1` = 最新の応答の 1 番目のコードブロック。
  it('should copy the first code block with /copy 1 1', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '```ts',
              'const first = 1;',
              '```',
              '```json',
              '{"second": true}',
              '```',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '1 1');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('const first = 1;');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Code block 1 copied to the clipboard',
    });
  });

  // Passes before the fix as well, but for the wrong reason: the old code
  // filtered for a language named "9" and found nothing. Pinned so the
  // out-of-range path keeps reporting a miss now that the index is real.
  // 修正前でもこのテストは通るが、理由が間違っていた: 古いコードは「9」という名前の言語で
  // 絞り込み、何も見つからなかっただけだった。番号が本当の番号として扱われるようになった今も、
  // 範囲外の番号では「見つからない」と報告し続けることを固定しておく。
  it('should report a missing block for an out-of-range index with /copy 1 9', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [{ text: ['```ts', 'const only = 1;', '```'].join('\n') }],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '1 9');

    expect(mockCopyToClipboard).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'No matching code block found in the last AI output.',
    });
  });

  // Over-correction guard: dropping the pre-assignment must not stop a bare
  // language from selecting. Passes both before and after.
  // 修正しすぎの防止: 事前代入（数字以外も言語名として先に代入していた処理）を取り除いたことで、
  // 裸の言語名（json）による選択ができなくなってはならない。修正前後どちらでも通るテスト。
  it('should still select by language with /copy 1 json', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '```ts',
              'const first = 1;',
              '```',
              '```json',
              '{"second": true}',
              '```',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '1 json');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('{"second": true}');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'json code block 1 copied to the clipboard',
    });
  });

  // 【補足】以下 3 件は言語指定の選択: `/copy code mermaid` は mermaid ブロックのうち最後のもの、
  // `/copy code mermaid 1` と `/copy mermaid 1` はその 1 番目。フェンスの情報文字列に
  // title="First" のような属性が付いていても、先頭の単語を言語名として判定する。
  it('should copy the last matching language code block with /copy code mermaid', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '```mermaid title="First"',
              'flowchart LR',
              '  A --> B',
              '```',
              '```mermaid',
              'sequenceDiagram',
              '  A->>B: hello',
              '```',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'code mermaid');

    expect(mockCopyToClipboard).toHaveBeenCalledWith(
      'sequenceDiagram\n  A->>B: hello',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'mermaid code block 2 copied to the clipboard',
    });
  });

  it('should copy a numbered matching language block with /copy code mermaid 1', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '```mermaid',
              'flowchart LR',
              '  A --> B',
              '```',
              '```mermaid',
              'flowchart TD',
              '  C --> D',
              '```',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'code mermaid 1');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('flowchart LR\n  A --> B');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'mermaid code block 1 copied to the clipboard',
    });
  });

  it('should copy a numbered matching language block with /copy mermaid 1', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '```ts',
              'const before = true;',
              '```',
              '```mermaid',
              'flowchart LR',
              '  A --> B',
              '```',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'mermaid 1');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('flowchart LR\n  A --> B');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'mermaid code block 1 copied to the clipboard',
    });
  });

  // 【補足】LaTeX ブロック（$$ で囲まれた数式）の選択: `/copy latex` は最後のブロック、
  // `/copy latex 1` は 1 番目。中身は $$ 行を除いた数式本体だけをコピーする。
  // テスト中の '\\alpha' は JavaScript 文字列のエスケープで、実際の値は「\alpha」。
  it('should copy the last LaTeX block with /copy latex', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '$$',
              '\\alpha + \\beta',
              '$$',
              '$$',
              '\\sum_{i=1}^{n} x_i',
              '$$',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'latex');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('\\sum_{i=1}^{n} x_i');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'LaTeX block 2 copied to the clipboard',
    });
  });

  it('should copy a numbered LaTeX block with /copy latex 1', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '$$',
              '\\alpha + \\beta',
              '$$',
              '$$',
              '\\gamma + \\delta',
              '$$',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'latex 1');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('\\alpha + \\beta');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'LaTeX block 1 copied to the clipboard',
    });
  });

  // 【補足】コードブロック（```md）の中に書かれた $$ ... $$ は数式ではなく「コードの例」なので数えないこと。
  it('should not copy LaTeX blocks from fenced code blocks', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '```md',
              '$$',
              'ignored_code_math',
              '$$',
              '```',
              '$$',
              '\\alpha + \\beta',
              '$$',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'latex 1');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('\\alpha + \\beta');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'LaTeX block 1 copied to the clipboard',
    });
  });

  // 【補足】インライン数式（文中の $...$）の選択: `/copy latex inline` は最後のインライン数式をコピーする。
  // ブロック数式（$$...$$）はインライン数式として数えない。
  it('should copy the last inline LaTeX expression with /copy latex inline', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              'Inline math: $x^2 + \\alpha$ and $e^{i\\pi} + 1 = 0$',
              '$$',
              '\\sum_{i=1}^{n} x_i',
              '$$',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'latex inline');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('e^{i\\pi} + 1 = 0');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Inline LaTeX expression 2 copied to the clipboard',
    });
  });

  // 【補足】1 文字だけの数式（$x$）もインライン数式として拾い、一方で
  //   - バックスラッシュでエスケープされた \$（ただのドル記号）
  //   - インラインコード `$xy$` や ``a `$zz$` b``（コードの中身）
  // は数式として扱わないこと。結果、1 番目は "x"、2 番目は "\alpha" になる。
  it('should copy single-character inline math and skip escaped/code spans', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: 'Literal \\$xy$, code `$xy$`, longer ``a `$zz$` b``, then $x$ and $\\alpha$.',
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const first = await copyCommand.action(mockContext, 'inline-latex 1');
    expect(mockCopyToClipboard).toHaveBeenLastCalledWith('x');
    expect(first).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Inline LaTeX expression 1 copied to the clipboard',
    });

    const second = await copyCommand.action(mockContext, 'inline-latex 2');
    expect(mockCopyToClipboard).toHaveBeenLastCalledWith('\\alpha');
    expect(second).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Inline LaTeX expression 2 copied to the clipboard',
    });
  });

  // 【補足】エスケープされたドル記号（\$）を含む数式や、\$ と隣接する数式も正しく切り出すこと。
  //   - "formula $x + \$5$"       → "x + \$5"（数式の中の \$ は数式の一部）
  //   - "\$$x^2$"                 → "x^2"（先頭の \$ はただの文字、その後の $x^2$ が数式）
  //   - "$x^2\$$"                 → "x^2\$"（末尾の \$ は数式の一部、最後の $ で閉じる）
  // String.raw`...` はバックスラッシュをエスケープとして解釈しない「生の」テンプレート文字列。
  it('should copy formulas containing or adjacent to escaped dollars', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: String.raw`literal \$x$
formula $x + \$5$
literal then math: \$$x^2$
math then literal: $x^2\$$`,
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const expected = [String.raw`x + \$5`, 'x^2', String.raw`x^2\$`];
    for (const [offset, expression] of expected.entries()) {
      await copyCommand.action(mockContext, `inline-latex ${offset + 1}`);
      expect(mockCopyToClipboard).toHaveBeenLastCalledWith(expression);
    }
  });

  // 【補足】番号指定（`/copy latex inline 1`）と別名（`/copy inline-latex 1`）の両方の書き方で
  // インライン数式を選べること。
  it('should copy a numbered inline LaTeX expression with /copy latex inline 1', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              'Formula $x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$',
              'Identity $e^{i\\pi} + 1 = 0$',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'latex inline 1');

    expect(mockCopyToClipboard).toHaveBeenCalledWith(
      'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Inline LaTeX expression 1 copied to the clipboard',
    });
  });

  it('should copy inline LaTeX with the /copy inline-latex alias', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [{ text: 'Inline math: $\\alpha + \\beta$' }],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'inline-latex 1');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('\\alpha + \\beta');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Inline LaTeX expression 1 copied to the clipboard',
    });
  });

  // 【補足】コードブロック内の $x^2$ も、ブロック数式（$$...$$）の中身も、インライン数式には
  // 数えないこと。対象が無いので「見つからない」メッセージを返し、何もコピーしない。
  it('should not copy inline LaTeX from code fences or display math blocks', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '```md',
              'Ignored $x^2$',
              '```',
              '$$',
              '\\alpha + \\beta',
              '$$',
            ].join('\n'),
          },
        ],
      },
    ]);

    const result = await copyCommand.action(mockContext, 'latex inline');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'No matching inline LaTeX expression found in the last AI output.',
    });
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】該当する LaTeX ブロック/コードブロックが無いときは、種類に応じた「見つからない」
  // メッセージ（info）を返し、クリップボードには触れないこと。
  it('should report when /copy latex has no matching LaTeX block', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [{ text: 'No math block here.' }],
      },
    ]);

    const result = await copyCommand.action(mockContext, 'latex');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'No matching LaTeX block found in the last AI output.',
    });
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  it('should report when /copy code has no matching code block', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [{ text: 'No code here.' }],
      },
    ]);

    const result = await copyCommand.action(mockContext, 'code');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'No matching code block found in the last AI output.',
    });
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】クリップボードへの書き込みが失敗した場合（例: アクセス拒否、Linux で xclip 等が無い）、
  // 例外を外に投げずに messageType: 'error' のメッセージとして返すこと。次のテストは
  // Error 以外の値（文字列など）が throw された場合でも同様に扱えることを確認する。
  it('should handle clipboard copy error', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const historyWithAiMessage = [
      {
        role: 'model',
        parts: [{ text: 'AI response' }],
      },
    ];

    mockGetHistoryShallow.mockReturnValue(historyWithAiMessage);
    const clipboardError = new Error('Clipboard access denied');
    mockCopyToClipboard.mockRejectedValue(clipboardError);

    const result = await copyCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: `Failed to copy to the clipboard. ${clipboardError.message}`,
    });
  });

  it('should handle non-Error clipboard errors', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const historyWithAiMessage = [
      {
        role: 'model',
        parts: [{ text: 'AI response' }],
      },
    ];

    mockGetHistoryShallow.mockReturnValue(historyWithAiMessage);
    const rejectedValue = 'String error';
    mockCopyToClipboard.mockRejectedValue(rejectedValue);

    const result = await copyCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: `Failed to copy to the clipboard. ${rejectedValue}`,
    });
  });

  // 【補足】直近の AI 応答にテキストパートが 1 つも無い（画像だけ等）場合は、コピーせず
  // 「コピーするテキストが無い」と返すこと。
  it('should return info message when no text parts found in AI message', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const historyWithEmptyParts = [
      {
        role: 'model',
        parts: [{ image: 'base64data' }], // No text parts （テキストパートなし）
      },
    ];

    mockGetHistoryShallow.mockReturnValue(historyWithEmptyParts);

    const result = await copyCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Last AI output contains no text to copy.',
    });

    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】`/copy N` は「後ろから N 番目の AI 応答」（N=1 が最新）をコピーすること。
  // ユーザーの発言は数えない。ここでは N=2 で真ん中の応答が選ばれる。
  it('should copy the Nth-last AI message with /copy N', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const history = [
      { role: 'model', parts: [{ text: 'oldest AI reply' }] },
      { role: 'user', parts: [{ text: 'user 1' }] },
      { role: 'model', parts: [{ text: 'middle AI reply' }] },
      { role: 'user', parts: [{ text: 'user 2' }] },
      { role: 'model', parts: [{ text: 'newest AI reply' }] },
    ];

    mockGetHistoryShallow.mockReturnValue(history);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '2');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('middle AI reply');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'AI message 2 copied to the clipboard',
    });
  });

  // 【補足】N を指定したときのエラーメッセージは「Last AI output」ではなく「AI message N」と
  // 対象を明示すること（テキスト無し・セレクター不一致の両方）。どの応答の話か分かるようにするため。
  it('should label the error with AI message N when /copy N has no text', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const history = [
      { role: 'model', parts: [{ image: 'base64data' }] },
      { role: 'user', parts: [{ text: 'user' }] },
      { role: 'model', parts: [{ text: 'newest reply with text' }] },
    ];

    mockGetHistoryShallow.mockReturnValue(history);

    const result = await copyCommand.action(mockContext, '2');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'AI message 2 contains no text to copy.',
    });
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  it('should label the error with AI message N when /copy N <selector> misses', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const history = [
      { role: 'model', parts: [{ text: 'no code blocks here' }] },
      { role: 'user', parts: [{ text: 'user' }] },
      { role: 'model', parts: [{ text: 'newest reply' }] },
    ];

    mockGetHistoryShallow.mockReturnValue(history);

    const result = await copyCommand.action(mockContext, '2 code');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'No matching code block found in AI message 2.',
    });
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】`/copy 1` は引数なしの `/copy` と同じ（最新の応答、メッセージ文言も同じ）であること。
  it('should treat /copy 1 the same as /copy (last AI message)', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const history = [
      { role: 'model', parts: [{ text: 'earlier reply' }] },
      { role: 'model', parts: [{ text: 'latest reply' }] },
    ];

    mockGetHistoryShallow.mockReturnValue(history);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '1');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('latest reply');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Last output copied to the clipboard',
    });
  });

  // 【補足】メッセージ番号 N とサブセレクター（code / 言語 / latex / ブロック番号）の組み合わせ:
  //   - `/copy 2 code python`     → 2 番目に新しい応答の最後の python ブロック
  //   - `/copy 3 code python 2`   → 3 番目に新しい応答の 2 個目の python ブロック
  //   - `/copy 2 latex`           → 2 番目に新しい応答の最後の LaTeX ブロック
  // 最新の応答にコードが無くても、指定した古い応答から探すことを確認する。
  it('should combine /copy N with a code sub-selector', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const history = [
      {
        role: 'model',
        parts: [
          {
            text: [
              '```python',
              'print("from older")',
              '```',
              '```js',
              'console.log("from older js")',
              '```',
            ].join('\n'),
          },
        ],
      },
      { role: 'user', parts: [{ text: 'newer prompt' }] },
      {
        role: 'model',
        parts: [{ text: 'newer reply (no code)' }],
      },
    ];

    mockGetHistoryShallow.mockReturnValue(history);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '2 code python');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('print("from older")');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'python code block 1 copied to the clipboard',
    });
  });

  it('should resolve /copy N code <lang> M to the Mth lang block in Nth-last message', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const history = [
      {
        role: 'model',
        parts: [
          {
            text: [
              '```python',
              'first_in_oldest = 1',
              '```',
              '```python',
              'second_in_oldest = 2',
              '```',
            ].join('\n'),
          },
        ],
      },
      { role: 'user', parts: [{ text: 'next' }] },
      {
        role: 'model',
        parts: [
          {
            text: ['```python', 'middle_only = 1', '```'].join('\n'),
          },
        ],
      },
      { role: 'user', parts: [{ text: 'and then' }] },
      { role: 'model', parts: [{ text: 'newest plain reply' }] },
    ];

    mockGetHistoryShallow.mockReturnValue(history);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '3 code python 2');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('second_in_oldest = 2');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'python code block 2 copied to the clipboard',
    });
  });

  it('should combine /copy N with a latex sub-selector', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const history = [
      {
        role: 'model',
        parts: [
          {
            text: ['$$', '\\alpha + \\beta', '$$'].join('\n'),
          },
        ],
      },
      { role: 'user', parts: [{ text: 'next prompt' }] },
      { role: 'model', parts: [{ text: 'plain newer reply' }] },
    ];

    mockGetHistoryShallow.mockReturnValue(history);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, '2 latex');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('\\alpha + \\beta');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'LaTeX block 1 copied to the clipboard',
    });
  });

  // 【補足】メッセージ番号の範囲チェック:
  //   - `/copy 0` は不正（1 始まり）なので分かりやすい説明を返す
  //   - AI 応答の数を超える番号は「このセッションには M 件しかない」と返す（単数/複数形も切り替える）
  it('should reject /copy 0 with a friendly error', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      { role: 'model', parts: [{ text: 'reply' }] },
    ]);

    const result = await copyCommand.action(mockContext, '0');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Message index must be a positive integer (1 = last AI message).',
    });
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  it('should report when /copy N exceeds the AI message count', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      { role: 'model', parts: [{ text: 'only reply' }] },
    ]);

    const result = await copyCommand.action(mockContext, '5');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Only 1 AI message in this session.',
    });
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  it('should pluralize the out-of-range message when multiple AI messages exist', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      { role: 'model', parts: [{ text: 'first' }] },
      { role: 'model', parts: [{ text: 'second' }] },
      { role: 'model', parts: [{ text: 'third' }] },
    ]);

    const result = await copyCommand.action(mockContext, '99');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Only 3 AI messages in this session.',
    });
    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】`/copy code python 2` の末尾の数字は、セレクターの後ろにあるのでメッセージ番号ではなく
  // コードブロック番号として解釈すること（メッセージ番号として扱うのは先頭の数字だけ）。
  it('should preserve /copy code <lang> N as a code-block index, not message index', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    mockGetHistoryShallow.mockReturnValue([
      {
        role: 'model',
        parts: [
          {
            text: [
              '```python',
              'first = 1',
              '```',
              '```python',
              'second = 2',
              '```',
            ].join('\n'),
          },
        ],
      },
    ]);
    mockCopyToClipboard.mockResolvedValue(undefined);

    const result = await copyCommand.action(mockContext, 'code python 2');

    expect(mockCopyToClipboard).toHaveBeenCalledWith('second = 2');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'python code block 2 copied to the clipboard',
    });
  });

  // 【補足】config サービスが null（初期化前など）でも例外にならず、適切なメッセージを返すこと。
  it('should handle unavailable config service', async () => {
    if (!copyCommand.action) throw new Error('Command has no action');

    const nullConfigContext = createMockCommandContext({
      services: { config: null },
    });

    const result = await copyCommand.action(nullConfigContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'No output in history',
    });

    expect(mockCopyToClipboard).not.toHaveBeenCalled();
  });
});
