// 【補足】このファイルの役割: ./output-mode.ts（チャネルの出力モード設定 per_task / per_response / per_turn の
// 既定値・設定画面用の項目定義・設定値の検証）の単体テスト。parseChannelOutputMode(チャネル名, 設定値, 対応可否) は
// packages/channels/dingtalk/src/DingtalkAdapter.ts の設定読み込みで使われ、出力モードに対応した（opt-in した）
// アダプターだけがこの設定を受け付ける。設定ミスを起動時のエラーとして利用者に知らせることを確認する。
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_OUTPUT_MODE_FIELD,
  DEFAULT_CHANNEL_OUTPUT_MODE,
  parseChannelOutputMode,
} from './output-mode.js';

describe('channel output mode', () => {
  // 【補足】未設定時、対応アダプターでは既定の per_turn になり、非対応アダプターでは undefined（出力モードの概念なし）になることを検証。
  it('defaults only opted-in adapters to per turn', () => {
    expect(DEFAULT_CHANNEL_OUTPUT_MODE).toBe('per_turn');
    expect(parseChannelOutputMode('bot', undefined, true)).toBe('per_turn');
    expect(parseChannelOutputMode('bot', undefined, false)).toBeUndefined();
  });

  // 【補足】設定画面に公開する項目定義の既定値が実行時の既定値と一致し、選択肢が 3 つのモードであることを検証
  // （UI と実装の既定値のずれ防止）。
  it('publishes the three modes with the runtime default', () => {
    expect(CHANNEL_OUTPUT_MODE_FIELD.default).toBe('per_turn');
    expect(CHANNEL_OUTPUT_MODE_FIELD.options.map(({ value }) => value)).toEqual(
      ['per_task', 'per_response', 'per_turn'],
    );
  });

  // 【補足】各モードは対応アダプターでのみ受け付け、非対応アダプターに明示指定するとエラーになることを検証
  // （効かない設定が黙って無視されるのを防ぐ）。
  it.each(['per_task', 'per_response', 'per_turn'])(
    'accepts %s only on an opted-in adapter',
    (mode) => {
      expect(parseChannelOutputMode('bot', mode, true)).toBe(mode);
      expect(() => parseChannelOutputMode('bot', mode, false)).toThrow(
        'Channel "bot" does not support outputMode.',
      );
    },
  );

  // 【補足】未公開・旧名のモード名、空文字、null / boolean / 数値、未展開の環境変数参照（'$OUTPUT_MODE'）を
  // すべて拒否し、正しい選択肢を示すエラーメッセージを出すことを検証。
  it.each([
    'final_only',
    'process_and_result',
    'all',
    '',
    null,
    false,
    1,
    '$OUTPUT_MODE',
  ])('rejects invalid or unpublished mode %j', (mode) => {
    expect(() => parseChannelOutputMode('bot', mode, true)).toThrow(
      'Channel "bot" outputMode must be "per_task", "per_response", or "per_turn".',
    );
  });
});
