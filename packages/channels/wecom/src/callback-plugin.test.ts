import { describe, expect, it } from 'vitest';
import { callbackPlugin } from './callback-plugin.js';
import { parseCallbackConfig } from './wecom-callback-adapter.js';

// 【補足】このファイルの役割: callback-plugin.ts の callbackPlugin（channelType 'wecom-callback'）の
// 「設定項目の定義」と「保存前の検証 validateConfig()」をテストする。
// validateConfig() は設定管理画面（management）から設定を保存するときに呼ばれ、
// エラー文字列を返すと保存が拒否される。ここが緩いと不正な設定が保存され、
// チャネル起動時に初めて失敗するので、受理/拒否の境界を細かく固定している。
// モックは使わず、純粋に入力→出力（undefined か エラー文字列か）を確認する。

// 【補足】正しい最小構成の設定。encodingAESKey は WeCom の仕様どおり
// 32 バイトの鍵を Base64 化して末尾の '=' を落とした 43 文字の文字列にしている。

const config = {
  corpId: 'corp',
  agentId: '1000002',
  corpSecret: 'secret',
  token: 'token',
  encodingAESKey: Buffer.alloc(32, 42).toString('base64').slice(0, -1),
};

describe('callback plugin configuration', () => {
  // 【補足】必須項目の一覧が config のキー順と一致すること、秘密情報（kind: 'secret'）として
  // 扱う項目が corpSecret/token/encodingAESKey の 3 つであること（画面やログで伏せ字にされる対象）、
  // 正しい設定なら検証が通る（undefined を返す）ことを確認する。
  it('marks callback credentials as required and secrets as redacted fields', () => {
    expect(callbackPlugin.requiredConfigFields).toEqual(Object.keys(config));
    expect(
      callbackPlugin.management?.fields
        .filter((field) => field.kind === 'secret')
        .map((field) => field.key),
    ).toEqual(['corpSecret', 'token', 'encodingAESKey']);
    expect(callbackPlugin.management?.validateConfig?.(config)).toBeUndefined();
  });

  // 【補足】it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest 相当）。
  // `%s` にはその要素が埋め込まれる。
  // ここでは `$ENV_NAME` 形式の環境変数参照が保存時には受理されることを確認する。
  // 同時に 1) 入力を Object.freeze しても例外にならない＝validateConfig が入力を書き換えない
  // （内部でコピーしてダミー値に置換している）こと、2) 実際の parseCallbackConfig() には
  // 未解決の参照のままでは通らないこと（＝本当の検証は起動時に環境変数を解決してから行う）も確かめる。
  it.each([
    { agentId: '$WECOM_AGENT_ID' },
    { encodingAESKey: '$WECOM_ENCODING_AES_KEY' },
    { agentId: '$WECOM_AGENT_ID', encodingAESKey: '$WECOM_ENCODING_AES_KEY' },
  ])('accepts environment references for management saves %s', (override) => {
    const input = Object.freeze({ ...config, ...override });
    expect(callbackPlugin.management?.validateConfig?.(input)).toBeUndefined();
    expect(input).toEqual({ ...config, ...override });
    expect(() => parseCallbackConfig(input)).toThrow();
  });

  // 【補足】拒否されるべき設定の一覧。空の corpId、数値でない/0/安全な整数範囲
  // （Number.MAX_SAFE_INTEGER）を超える agentId、長さ不正の鍵、`$9BAD` や `${...}` のような
  // 環境変数参照として不正な書式、参照と不正値の混在、範囲外/文字列のポート、空のホストなど。
  // いずれもエラーメッセージ（string）が返ることだけを確認する。
  it.each([
    { corpId: '' },
    { agentId: 'not-number' },
    { agentId: '0' },
    { agentId: '9007199254740993' },
    { encodingAESKey: 'wrong' },
    { agentId: '$9BAD' },
    { agentId: '${WECOM_AGENT_ID}' },
    { encodingAESKey: '$9BAD' },
    { encodingAESKey: '${WECOM_ENCODING_AES_KEY}' },
    { agentId: '$WECOM_AGENT_ID', encodingAESKey: 'wrong' },
    { agentId: '0', encodingAESKey: '$WECOM_ENCODING_AES_KEY' },
    { webhookPort: 0 },
    { webhookPort: 65536 },
    { webhookPort: '8645' },
    { webhookHost: '' },
  ])('rejects invalid settings %s', (override) => {
    expect(
      callbackPlugin.management?.validateConfig?.({ ...config, ...override }),
    ).toBeTypeOf('string');
  });
});
