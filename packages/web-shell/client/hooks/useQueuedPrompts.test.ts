// 【補足】このファイルの役割: useQueuedPrompts.ts の純粋関数 mergeRestoredPromptText() の単体テスト。
// 送信に失敗したプロンプトなどをエディタへ「復元」するとき、同じ本文が何度も積み重ならない
// （冪等である）ことを確認する。React の描画を伴わないので jsdom 環境もモックも不要。
// フック本体の DOM を伴うテストは useQueuedPrompts.dom.test.tsx 等にある。
import { describe, expect, it } from 'vitest';
import { mergeRestoredPromptText } from './useQueuedPrompts';

// Regression for #7128: restoration paths can fire more than once for the
// same prompt (failed submit + reconnect/refresh, queue clear racing an
// abort), and a user retrying an identical message restores identical text.
// Stacking those copies is what surfaced as "sent messages concatenated back
// into the input box after refresh".
//
// 日本語
// #7128 の回帰テスト。復元経路は同じプロンプトに対して複数回発火しうる（送信失敗 + 再接続/リフレッシュ、
// 中断（abort）と競合するキュー消去など）。また同一メッセージを再送したユーザーでは同一テキストが復元される。
// それらのコピーを積み重ねてしまったことが「リフレッシュ後に送信済みメッセージが入力欄へ連結されて戻る」
// という不具合として表面化していた。
describe('mergeRestoredPromptText', () => {
  // 【補足】エディタが空（空白のみも含む）なら、復元テキストをそのまま入れる。
  it('fills an empty editor with the restored text', () => {
    expect(mergeRestoredPromptText('', 'hello')).toBe('hello');
    expect(mergeRestoredPromptText('   ', 'hello')).toBe('hello');
  });

  // 【補足】ユーザーが別の下書きを入力中なら、それを消さずに復元テキストを上（先頭）に改行区切りで差し込む。
  it('prepends above a different draft the user is typing', () => {
    expect(mergeRestoredPromptText('draft', 'restored')).toBe(
      'restored\ndraft',
    );
  });

  // 【補足】エディタ内容が復元テキストと完全一致なら何もしない（二重復元の防止）。
  it('is a no-op when the same text was already restored', () => {
    expect(mergeRestoredPromptText('hello', 'hello')).toBe('hello');
  });

  // 【補足】復元テキストが既にエディタ先頭行にあり、その下に下書きが続く場合も何もしない。
  it('is a no-op when the text already sits at the top of the editor', () => {
    expect(mergeRestoredPromptText('hello\ndraft', 'hello')).toBe(
      'hello\ndraft',
    );
  });

  // 【補足】同じプロンプトを 3 回続けて復元しても 1 回分だけ残ること（冪等性）。
  // 日本語以外の文字（中国語）を含むテキストでも正しく扱えるかも兼ねて確認している。
  it('stays idempotent across repeated restores of the same prompt', () => {
    let editor = '';
    for (let i = 0; i < 3; i++) {
      editor = mergeRestoredPromptText(editor, '用python写一个hello world');
    }
    expect(editor).toBe('用python写一个hello world');
  });

  // 【補足】単なる前方一致（'hello' と 'hello world'）は重複扱いしない。実装は `${text}\n` で
  // 「先頭行がまるごと一致」を判定しているため、この境界ケースを押さえておく。
  it('does not treat a same-prefix but different first line as a duplicate', () => {
    expect(mergeRestoredPromptText('hello world\ndraft', 'hello')).toBe(
      'hello\nhello world\ndraft',
    );
  });
});
