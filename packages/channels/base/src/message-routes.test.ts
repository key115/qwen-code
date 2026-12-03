// 【補足】このファイルの役割: ./message-routes.ts の matchMessageRoute() の単体テスト。
// メッセージルートは「本文が `/review` のような接頭辞で始まったら、対応する追加指示を付けてエージェントに渡す」
// チャネル設定で、ChannelBase.ts の admitsMessageRoute() / applyMessageRoute() がこの関数を使う。
// 一致しない（undefined）メッセージは ChannelBase 側で受け付けない扱いになるため、一致条件の厳密さが重要。
import { describe, expect, it } from 'vitest';
import { matchMessageRoute } from './message-routes.js';

describe('matchMessageRoute', () => {
  // 【補足】ルート表（接頭辞 → 追加指示）。'/review' と '/review deep' のように前方一致が重なるものと、
  // 大文字の '/QA' を含めて、最長一致と大文字小文字の区別を確かめられるようにしている。
  const routes = new Map([
    ['/review', 'Review changes.'],
    ['/review deep', 'Review thoroughly.'],
    ['/QA', 'Answer questions.'],
  ]);

  // 【補足】先頭のメンション（`@one` や Slack 形式の `<@two>`）を剥がし、重なる接頭辞のうち最長の '/review deep' を選び、
  // 残りの本文 '123' を返すことを検証。
  it('selects the longest matching prefix and strips leading mentions', () => {
    expect(matchMessageRoute('@one <@two> /review deep 123', routes)).toEqual({
      prefix: '/review deep',
      instructions: 'Review thoroughly.',
      text: '123',
    });
  });

  // 【補足】既定ルートが無い場合に一致しない（＝受け付けない）入力を検証: 単語の途中で切れる '/reviewer'、
  // 大文字小文字が違う '/qa'、本文が空または空白のみの '/review'、接頭辞なしの 'hello'。
  it.each(['/reviewer 123', '/qa question', '/review', '/review   ', 'hello'])(
    'filters %s without a default',
    (text) => {
      expect(matchMessageRoute(text, routes)).toBeUndefined();
    },
  );

  // 【補足】既定ルート（'/QA'）を指定した場合、どの接頭辞にも一致しない本文は前後の空白も含めてそのまま既定ルートに
  // 割り当てられ、一方で明示的に一致する接頭辞があればそちらが優先されることを検証。
  it('preserves ordinary text when falling back to the configured default', () => {
    expect(matchMessageRoute(' hello ', routes, '/QA')).toEqual({
      prefix: '/QA',
      instructions: 'Answer questions.',
      text: ' hello ',
    });
    expect(matchMessageRoute('/review 123', routes, '/QA')?.prefix).toBe(
      '/review',
    );
  });
});
