import { describe, expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';
import { copyFromLastAssistantMessage } from './copyCommand';

// 【補足】このファイルの役割: utils/copyCommand.ts の copyFromLastAssistantMessage() の単体テスト。
// Web Shell の `/copy` スラッシュコマンドの本体で、直近の AI 回答（assistant メッセージ）から
// 次のいずれかをクリップボードにコピーする:
//   - 引数なし: 回答全文 / `code [n]` または `n`: n 番目（省略時は最後）のコードブロック
//   - `<言語名> [n]`（例: `mermaid 1`）: その言語のコードブロック
//   - `latex [n]`: `$$...$$` の数式ブロック / `inline-latex [n]`: `$...$` のインライン数式
// 第 3 引数 writeText はクリップボード書き込み関数で、テストではモック（vi.fn）を渡して
// 「何がコピーされたか」を検証する（依存性注入: 本番では utils/clipboard.ts の関数が既定値）。
// Markdown のコードフェンス（``` や ~~~）の開始/終了判定が CommonMark 仕様どおりかを細かく確認している。

// 【補足】テスト用の assistant / user メッセージを作るヘルパー。
function assistant(content: string): Message {
  return {
    id: `assistant-${content.length}`,
    role: 'assistant',
    content,
  };
}

function user(content: string): Message {
  return {
    id: `user-${content.length}`,
    role: 'user',
    content,
  };
}

describe('copyFromLastAssistantMessage', () => {
  it('returns an info message when there is no assistant output', async () => {
    const writeText = vi.fn();

    const result = await copyFromLastAssistantMessage(
      [user('hello')],
      '',
      writeText,
    );

    expect(result).toEqual({
      status: 'info',
      message: 'No output in history',
    });
    expect(writeText).not.toHaveBeenCalled();
  });

  it('copies the last assistant text by default', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    const result = await copyFromLastAssistantMessage(
      [assistant('first'), user('again'), assistant('second')],
      '',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('second');
    expect(result).toEqual({
      status: 'info',
      message: 'Last output copied to the clipboard',
    });
  });

  // 【補足】番号を省略した `/copy code` は最後のコードブロック（ここでは 2 番目の mermaid）をコピーする。
  it('copies the last fenced code block with /copy code', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      'Example:',
      '```js',
      'const first = true;',
      '```',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'code',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('flowchart TD\n  A --> B');
    expect(result).toEqual({
      status: 'info',
      message: 'Code block 2 copied to the clipboard',
    });
  });

  // 【補足】フェンスに見えるが閉じフェンスではない行（後ろに文字が続く、記号の種類が違う、
  // ノーブレークスペース   が続く）は、コードブロックの中身として残ることを確認する。
  // CommonMark では閉じフェンスの後ろに書けるのは空白（スペース/タブ）だけ。
  it.each([
    ['```', '```not-a-close'],
    ['~~~', '~~~~ still-code'],
    ['```', '```\u00a0'],
  ])(
    'keeps %s fence-looking content in the copied block',
    async (fence, contentLine) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const content = [
        `${fence}text`,
        'alpha',
        contentLine,
        'beta',
        fence,
      ].join('\n');

      await copyFromLastAssistantMessage(
        [assistant(content)],
        'code',
        writeText,
      );

      expect(writeText).toHaveBeenCalledExactlyOnceWith(
        `alpha\n${contentLine}\nbeta`,
      );
    },
  );

  // 【補足】開始より長い閉じフェンス（```` など）と末尾の空白・タブ、CRLF 改行も正しく扱えるか。
  it.each(['```', '~~~'])(
    'accepts a longer %s closing fence followed by spaces and tabs',
    async (fence) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const content = [`${fence}text`, 'alpha', `${fence}${fence[0]} \t`].join(
        '\r\n',
      );

      await copyFromLastAssistantMessage(
        [assistant(content)],
        'code',
        writeText,
      );

      expect(writeText).toHaveBeenCalledExactlyOnceWith('alpha');
    },
  );

  // 【補足】コードブロック内の `$$` や `$...$` は数式として拾わない。正しい閉じフェンスより後ろの
  // 数式だけが `latex 1` / `inline-latex 1` の対象になる。
  it.each(['```', '~~~'])(
    'keeps LaTeX inside %s code until a valid closing fence',
    async (fence) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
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

      await copyFromLastAssistantMessage(
        [assistant(content)],
        'latex 1',
        writeText,
      );
      expect(writeText).toHaveBeenLastCalledWith('visible');
      await copyFromLastAssistantMessage(
        [assistant(content)],
        'inline-latex 1',
        writeText,
      );
      expect(writeText).toHaveBeenLastCalledWith('visible_inline');
    },
  );

  // 【補足】閉じていない（未完了の）コードブロックはコピー対象にしない。
  it('does not copy an unfinished block closed only by a fence with text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = '```text\nalpha\n```still-code';

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'code',
      writeText,
    );

    expect(writeText).not.toHaveBeenCalled();
    expect(result.message).toBe(
      'No matching code block found in the last AI output.',
    );
  });

  it('copies a numbered fenced code block with /copy code 2', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '```ts',
      'const first = 1;',
      '```',
      '```json',
      '{"second": true}',
      '```',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'code 2',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('{"second": true}');
    expect(result.message).toBe('Code block 2 copied to the clipboard');
  });

  // The argument hint is `[code|<lang>|latex|inline-latex] [index]`, both
  // groups optional, so a bare index is a documented form.
  // （訳）引数のヒント表示は `[code|<lang>|latex|inline-latex] [index]` で、どちらのグループも省略可能。
  // したがって番号だけ（例: `/copy 2`）も仕様として明記された書き方である。
  it('copies a numbered fenced code block with a bare index', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '```ts',
      'const first = 1;',
      '```',
      '```json',
      '{"second": true}',
      '```',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      '2',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('{"second": true}');
    expect(result.message).toBe('Code block 2 copied to the clipboard');
  });

  it('reports a missing block for a bare index that is out of range', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = ['```ts', 'const only = 1;', '```'].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      '9',
      writeText,
    );

    expect(writeText).not.toHaveBeenCalled();
    expect(result.message).toBe(
      'No matching code block found in the last AI output.',
    );
  });

  // 【補足】`code mermaid` は言語が mermaid のブロックだけを対象にし、その最後を選ぶ。
  // 情報文字列（info string）に `title="First"` のような属性があっても言語名は先頭の語で判定する。
  it('copies the last matching language code block', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '```mermaid title="First"',
      'flowchart LR',
      '  A --> B',
      '```',
      '```mermaid',
      'sequenceDiagram',
      '  A->>B: hello',
      '```',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'code mermaid',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('sequenceDiagram\n  A->>B: hello');
    expect(result.message).toBe('mermaid code block 2 copied to the clipboard');
  });

  it('copies a numbered matching language block without the code token', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '```ts',
      'const before = true;',
      '```',
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'mermaid 1',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('flowchart LR\n  A --> B');
    expect(result.message).toBe('mermaid code block 1 copied to the clipboard');
  });

  it('copies display LaTeX blocks', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '$$',
      '\\alpha + \\beta',
      '$$',
      '$$',
      '\\gamma',
      '$$',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'latex 1',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('\\alpha + \\beta');
    expect(result.message).toBe('LaTeX block 1 copied to the clipboard');
  });

  it('copies inline LaTeX expressions', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      'Formula $x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$',
      'Identity $e^{i\\pi} + 1 = 0$',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'inline-latex 1',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith(
      'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
    );
    expect(result.message).toBe(
      'Inline LaTeX expression 1 copied to the clipboard',
    );
  });

  it('does not select LaTeX from fenced code blocks', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const content = [
      '```md',
      '$$',
      'ignored_code_math',
      '$$',
      '```',
      '$$',
      '\\alpha + \\beta',
      '$$',
    ].join('\n');

    const result = await copyFromLastAssistantMessage(
      [assistant(content)],
      'latex 1',
      writeText,
    );

    expect(writeText).toHaveBeenCalledWith('\\alpha + \\beta');
    expect(result.message).toBe('LaTeX block 1 copied to the clipboard');
  });

  it('reports missing code blocks', async () => {
    const writeText = vi.fn();

    const result = await copyFromLastAssistantMessage(
      [assistant('No code here.')],
      'code',
      writeText,
    );

    expect(result).toEqual({
      status: 'info',
      message: 'No matching code block found in the last AI output.',
    });
    expect(writeText).not.toHaveBeenCalled();
  });

  // 【補足】クリップボード書き込みが例外（reject）になっても例外を外へ投げず、
  // 理由付きの status: 'error' 結果に変換して返すことを確認する（UI はそれを表示するだけでよい）。
  it('reports clipboard copy failures', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));

    const result = await copyFromLastAssistantMessage(
      [assistant('copy me')],
      '',
      writeText,
    );

    expect(result).toEqual({
      status: 'error',
      message: 'Failed to copy to the clipboard. denied',
    });
  });
});
