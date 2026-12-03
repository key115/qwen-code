// 【補足】このファイルの役割: notification-text.ts のテスト。
// ターン完了時のブラウザ通知（browser-turn-notifications.tsx）や、セッションタイトル生成
// （daemon/session/turn-notification-context.ts）は、Markdown 混じりの応答テキストを
// notificationExcerpt()/notificationTextLines() で「通知に出せるプレーンな短文」に変換している。
// ここでは、その変換が (1) コードやタグを勝手に消さない、(2) リンク記法などの装飾は外す、
// (3) 巨大入力でも先頭の一定長しか読まない（性能・安全のため）ことを確認する。
import { describe, expect, it } from 'vitest';
import {
  notificationExcerpt,
  notificationTextLines,
  MAX_NOTIFICATION_SOURCE_LENGTH,
} from './notification-text';

describe('notification text', () => {
  // コードフェンス（```）の中身はそのまま残し、<br> のような HTML 風の文字列も
  // タグとして推測・除去せず文字どおり残すことを検証する。
  it('keeps literal markup and code instead of guessing HTML tags', () => {
    expect(notificationExcerpt('```html\n<br>\n```', 120)).toBe('<br>');
    expect(notificationExcerpt('Use <OldType> and <Component />', 120)).toBe(
      'Use <OldType> and <Component />',
    );
  });
  // コード内の ** や [..](..) は Markdown の強調・リンクとして解釈せず、バッククォートだけを外すこと。
  it('preserves Markdown-like syntax inside code', () => {
    expect(notificationExcerpt('```py\nx = 2 ** 3 ** 4\n```', 120)).toBe(
      'x = 2 ** 3 ** 4',
    );
    expect(
      notificationExcerpt('Use `[name](value)` and ```inline```', 120),
    ).toBe('Use [name](value) and inline');
  });
  // [text](url) リンクは URL を捨てて表示テキストだけ残す。一方 __init__ のような
  // Python 識別子を「太字記法 __x__」と誤認して下線を消さないことも確認する。
  it('removes link destinations around inline code and preserves Python identifiers', () => {
    expect(
      notificationExcerpt('[Use `Array.from`](https://example.com)', 120),
    ).toBe('Use Array.from');
    expect(
      notificationExcerpt(
        'why is __init__.py not loading; python -m __main__',
        120,
      ),
    ).toBe('why is __init__.py not loading; python -m __main__');
  });
  // 閉じ記号のない '<' '[' '`' を 100 万文字並べても、先頭 MAX_NOTIFICATION_SOURCE_LENGTH 文字しか
  // 処理しないこと（正規表現の極端な遅延や巨大文字列のコピーを防ぐ）を検証する。
  it('reads a bounded prefix even when markup has no closing delimiters', () => {
    for (const prefix of ['<', '[', '`']) {
      expect(
        notificationExcerpt(prefix.repeat(1000000), 120).length,
      ).toBeLessThanOrEqual(120);
    }
    expect(
      notificationTextLines(
        'x'.repeat(MAX_NOTIFICATION_SOURCE_LENGTH) + 'unread',
      ).join(''),
    ).toBe('x'.repeat(MAX_NOTIFICATION_SOURCE_LENGTH));
  });
  // 先頭のコードフェンス行（```ts）を取り除いてから「1 行目」を選ぶこと。
  // セッションタイトルは notificationTextLines(...)[0] で作るため、ここが壊れるとタイトルが ``` になってしまう。
  it('cleans a document before choosing a title line', () => {
    expect(
      notificationTextLines(
        '```ts\nexport const a = 1;\n```\nPlease review.',
      )[0],
    ).toBe('export const a = 1;');
  });
});
