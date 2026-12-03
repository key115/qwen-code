import { describe, it, expect } from 'vitest';
import { testBotMention, stripBotMention, escapeRegex } from './mention.js';

// 【補足】このファイルの役割: gitlab/src/mention.ts（GitLab のコメント本文中のボット宛て
// @メンションを検出・除去するユーティリティ）の単体テスト。mention.ts は
// GitlabAdapter.ts の buildEnvelope() から呼ばれ、「ボットが呼ばれたか（isMentioned）」の判定と
// エージェントへ渡す本文からのメンション除去に使われる。
// github/src/mention.test.ts とほぼ同じ観点だが、GitLab 版は先読みで `.` も区切りとみなさない
// （`@bot.com` を別名扱いする）点が異なる。純粋関数なのでモックは使っていない。

describe('escapeRegex', () => {
  it('escapes special regex characters', () => {
    expect(escapeRegex('a.b*c')).toBe('a\\.b\\*c');
    expect(escapeRegex('user[name]')).toBe('user\\[name\\]');
  });
});

// 【補足】メンション検出の陽性（文頭・文中・文末・括弧の直後・大文字小文字違い）と
// 陰性（別ユーザー名の一部、メールアドレス風、@ なし）を確認する。
// 誤検出はボットの不要な返信、見逃しは無反応につながるため境界を細かく見ている。
describe('testBotMention', () => {
  const bot = 'test-bot';

  it('matches @bot at start of text', () => {
    expect(testBotMention('@test-bot hello', bot)).toBe(true);
  });

  it('matches @bot mid-sentence', () => {
    expect(testBotMention('hey @test-bot please fix', bot)).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(testBotMention('@TEST-BOT hello', bot)).toBe(true);
    expect(testBotMention('@Test-Bot hello', bot)).toBe(true);
  });

  it('matches @bot after bracket', () => {
    expect(testBotMention('(@test-bot) hello', bot)).toBe(true);
  });

  it('does not match partial username', () => {
    expect(testBotMention('@test-bot-extra hello', bot)).toBe(false);
  });

  it('does not match email-like patterns', () => {
    expect(testBotMention('user@test-bot.com', bot)).toBe(false);
  });

  it('does not match without @', () => {
    expect(testBotMention('test-bot hello', bot)).toBe(false);
  });

  it('matches @bot at end of text', () => {
    expect(testBotMention('hello @test-bot', bot)).toBe(true);
  });

  // 【補足】ユーザー名の `.` が escapeRegex でエスケープされていることの確認。
  // エスケープしないと `.` が「任意の 1 文字」になり、@myXbot も一致してしまう。
  it('handles username with dots', () => {
    expect(testBotMention('@my.bot hello', 'my.bot')).toBe(true);
    expect(testBotMention('@myXbot hello', 'my.bot')).toBe(false);
  });
});

// 【補足】エージェントへ渡す本文からメンションだけを（複数あればすべて）取り除き、
// 別ユーザー名の一部（@test-bot-extra）は残すことを確認する。前後の空白は残る仕様。
describe('stripBotMention', () => {
  const bot = 'test-bot';

  it('removes @bot from text', () => {
    expect(stripBotMention('@test-bot please fix', bot)).toBe(' please fix');
  });

  it('removes multiple @bot occurrences', () => {
    expect(stripBotMention('@test-bot hello @test-bot', bot)).toBe(' hello ');
  });

  it('preserves text without @bot', () => {
    expect(stripBotMention('no mention here', bot)).toBe('no mention here');
  });

  it('does not strip partial matches', () => {
    expect(stripBotMention('@test-bot-extra hello', bot)).toBe(
      '@test-bot-extra hello',
    );
  });
});
