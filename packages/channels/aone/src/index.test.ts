// 【補足】このファイルの役割: index.ts がエクスポートする Aone チャネルのプラグイン記述子（plugin）の
// 単体テスト。管理画面（management）向けのフィールド定義、必須設定項目、既定のセッションスコープ、
// 設定検証関数 validateConfig の振る舞いを確認する。
import { describe, it, expect } from 'vitest';
import { plugin } from './index.js';

describe('aone plugin descriptor', () => {
  // 【補足】groupPolicy フィールドが enum 型・必須・既定値 'open' で、選択肢が 4 つ（open / allowlist /
  // pairing / disabled）であること。`if (field!.kind === 'enum')` は判別可能なユニオン型の絞り込み
  // （type narrowing）で、その中でだけ options プロパティにアクセスできる。
  it('declares groupPolicy with default open (shared injection defaults to disabled)', () => {
    const field = plugin.management?.fields.find(
      (f) => f.key === 'groupPolicy',
    );
    expect(field).toBeDefined();
    expect(field!.kind).toBe('enum');
    expect(field!.default).toBe('open');
    expect(field!.required).toBe(true);
    if (field!.kind === 'enum') {
      expect(field!.options.map((o) => o.value)).toEqual([
        'open',
        'allowlist',
        'pairing',
        'disabled',
      ]);
    }
  });

  // 【補足】チャネル種別が 'aone'、必須設定が repos と triggerPrefixes、セッションスコープの既定が
  // chat_thread（MR のスレッドごとに 1 セッション）であること。
  it('requires repos and triggerPrefixes and defaults to chat_thread scope', () => {
    expect(plugin.channelType).toBe('aone');
    expect(plugin.requiredConfigFields).toEqual(['repos', 'triggerPrefixes']);
    expect(plugin.defaultSessionScope).toBe('chat_thread');
  });

  // 【補足】監視リポジトリが空ならエラーメッセージを返し、正しい設定なら undefined（問題なし）を返すこと。
  it('validateConfig rejects an empty watch list', () => {
    expect(
      plugin.management?.validateConfig?.({
        repos: [],
        triggerPrefixes: ['qwen:'],
      }),
    ).toMatch(/non-empty array/);
    expect(
      plugin.management?.validateConfig?.({
        repos: ['g/p'],
        triggerPrefixes: ['qwen:'],
      }),
    ).toBeUndefined();
  });
});
