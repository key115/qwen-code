import { describe, it, expect } from 'vitest';
import { escapeRegex, testBotMention, stripBotMention } from './mention.js';

// 【補足】このファイルの役割: github/src/mention.ts（GitHub コメント本文から
// ボット宛てメンション @ユーザー名 を検出・除去するユーティリティ）の単体テスト。
// mention.ts は GithubAdapter.ts と managed-github-adapter.ts から呼ばれ、
// 「このコメントにボットが反応すべきか」を決める入口になる。誤検出するとボットが
// 無関係なコメントに返信し、見逃すと呼ばれても無反応になるため、境界条件を細かく検証している。
// 外部依存がない純粋関数なのでモックは使っていない。

// 【補足】ユーザー名を RegExp に埋め込む前のエスケープ（Java の Pattern.quote() 相当）を検証。
describe('escapeRegex', () => {
  it('escapes special regex characters', () => {
    expect(escapeRegex('a.b+c')).toBe('a\\.b\\+c');
    expect(escapeRegex('bot[0]')).toBe('bot\\[0\\]');
  });
});

// 【補足】メンション検出の判定ロジックを検証する。
// - 陽性: 文頭・文中・大文字小文字違い・コロンや引用符の直後
// - 陰性: メンションのない本文（改行・連続空白・CRLF を含む）、別ユーザー名の一部、
//   単語やメールアドレスの中の @
// 「false-positive」系のテストは、以前の実装で空白や改行だけの本文を誤ってメンションと
// 判定した不具合の再発防止（回帰テスト）と【推測】される。
describe('testBotMention', () => {
  const bot = 'qwen-bot';

  it('detects a simple mention', () => {
    expect(testBotMention('hello @qwen-bot fix this', bot)).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(testBotMention('@Qwen-Bot please help', bot)).toBe(true);
    expect(testBotMention('@QWEN-BOT', bot)).toBe(true);
  });

  it('does not false-positive on trailing newline', () => {
    expect(testBotMention('Please fix.\n', bot)).toBe(false);
  });

  it('does not false-positive on double space', () => {
    expect(testBotMention('Please  fix.', bot)).toBe(false);
  });

  it('does not false-positive on CRLF body', () => {
    expect(testBotMention('line one\r\nline two\r\n', bot)).toBe(false);
  });

  it('detects mention at start of text', () => {
    expect(testBotMention('@qwen-bot fix this', bot)).toBe(true);
  });

  it('does not match partial username', () => {
    expect(testBotMention('@qwen-bot-extra hello', bot)).toBe(false);
  });

  it('does not match mention embedded in word', () => {
    expect(testBotMention('foo@qwen-bot', bot)).toBe(false);
  });

  it('matches after colon (cc:@bot)', () => {
    expect(testBotMention('cc:@qwen-bot please help', bot)).toBe(true);
  });

  it('matches after quote ("@bot")', () => {
    expect(testBotMention('"@qwen-bot" mentioned you', bot)).toBe(true);
  });

  it('does not match email addresses', () => {
    expect(testBotMention('user@qwen-bot.com', bot)).toBe(false);
  });
});

// 【補足】エージェントへ渡す本文からメンションだけを取り除くことを検証する。
// メンション以外（他ユーザーへのメンション、Markdown のインデントやネストしたリスト）を
// 壊さないことが重要: コードブロック（4 スペースインデント）が崩れるとエージェントが
// 依頼内容を正しく読めなくなるため。前後の空白は除去しない（trim は呼び出し側の責務）。
describe('stripBotMention', () => {
  const bot = 'qwen-bot';

  it('removes the bot mention', () => {
    expect(stripBotMention('@qwen-bot fix this', bot)).toBe(' fix this');
  });

  it('preserves other mentions', () => {
    expect(stripBotMention('@qwen-bot ask @alice', bot)).toBe(' ask @alice');
  });

  it('preserves markdown indentation', () => {
    const input = '@qwen-bot Repro:\n\n    const x = 1;\n    foo(x);';
    expect(stripBotMention(input, bot)).toBe(
      ' Repro:\n\n    const x = 1;\n    foo(x);',
    );
  });

  it('preserves nested list formatting', () => {
    const input = '@qwen-bot\n- a\n  - b\n    - c';
    expect(stripBotMention(input, bot)).toBe('\n- a\n  - b\n    - c');
  });

  it('is case-insensitive', () => {
    expect(stripBotMention('@Qwen-Bot fix', bot)).toBe(' fix');
  });
});
