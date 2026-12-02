/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildDashScopeSourceConfig,
  withDashScopeSourceConfig,
  withoutDashScopeSourceConfig,
} from './dashscope-source-config.js';
import {
  QWENCLOUD_CHINA_BASE_URL,
  QWENCLOUD_GLOBAL_BASE_URL,
} from '../providers/presets/qwencloud-standard.js';
import {
  QWENCLOUD_TOKEN_PLAN_CHINA_BASE_URL,
  QWENCLOUD_TOKEN_PLAN_GLOBAL_BASE_URL,
} from '../providers/presets/qwencloud-token-plan.js';

// 【補足】このファイルの役割: dashscope-source-config.ts の利用元帰属（usage attribution）ヘッダー
// `X-DashScope-Source-Config` の生成・付与・除去を検証するユニットテスト。
// - buildDashScopeSourceConfig: baseUrl（と実行チャネル）からヘッダー値（JSON 文字列）を作る
// - withDashScopeSourceConfig: 既存ヘッダーに帰属ヘッダーを上書き付与する
// - withoutDashScopeSourceConfig: ユーザー設定ヘッダーから帰属ヘッダーを取り除く
// 本体の主な呼び出し元は openaiContentGenerator/provider/dashscope.ts、
// openaiResponsesContentGenerator/responses-pipeline.ts、tools/web-search-dashscope.ts。

// 【補足】期待されるヘッダー値（JSON 文字列）。CN=千问AI平台（中国）、INTL=QwenCloud（国際）、
// PAYG=従量課金（t2: "payg" あり）、TOKEN_PLAN=サブスクリプション（t2 を省略）。
// 文字列で完全一致比較するのは、キー順まで含めてサーバー側に送る値が固定であることを保証するため。

const CN_PAYG =
  '{"channel":"qianwenai-inner-agents","source":"model","tags":{"t1":"qwen-code-cli","t2":"payg"}}';
const INTL_PAYG =
  '{"channel":"qwencloud-inner-agents","source":"model","tags":{"t1":"qwen-code-cli","t2":"payg"}}';
const CN_TOKEN_PLAN =
  '{"channel":"qianwenai-inner-agents","source":"model","tags":{"t1":"qwen-code-cli"}}';
const INTL_TOKEN_PLAN =
  '{"channel":"qwencloud-inner-agents","source":"model","tags":{"t1":"qwen-code-cli"}}';

describe('buildDashScopeSourceConfig', () => {
  // 【補足】実行チャネル（CLI / ACP / daemon / managed / vscode / 未指定）はすべて t1="qwen-code-cli"、
  // 'desktop' だけ t1="qwen-code-desktop" になることを、従量課金と Token Plan の両方で確認する。
  // `it.each` はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）で、`%s` に各行の値が入る。
  it.each([
    [undefined, 'qwen-code-cli'],
    ['CLI', 'qwen-code-cli'],
    ['ACP', 'qwen-code-cli'],
    ['daemon', 'qwen-code-cli'],
    ['managed', 'qwen-code-cli'],
    ['vscode', 'qwen-code-cli'],
    ['desktop', 'qwen-code-desktop'],
  ])('attributes runtime channel %s on both plans', (runtimeChannel, t1) => {
    // 【補足】`as const` で配列をタプル（読み取り専用・要素ごとの型）として推論させ、
    // 分割代入 `[baseUrl, tags]` の型を正しく得ている。`!` は非 null アサーション（戻り値が undefined でない前提）。
    for (const [baseUrl, tags] of [
      [QWENCLOUD_GLOBAL_BASE_URL, { t1, t2: 'payg' }],
      [QWENCLOUD_TOKEN_PLAN_GLOBAL_BASE_URL, { t1 }],
    ] as const) {
      expect(
        JSON.parse(buildDashScopeSourceConfig(baseUrl, runtimeChannel)!),
      ).toEqual({ channel: 'qwencloud-inner-agents', source: 'model', tags });
    }
  });

  // 【補足】4 種類のホスト（中国/国際 × 従量課金/Token Plan）を正しく判別すること、
  // さらに大文字ホスト・明示ポート 443・末尾スラッシュがあっても正規化されて一致することを検証する。
  it.each([
    ['https://maas.qianwenaiapi.com/compatible-mode/v1', CN_PAYG],
    ['https://maas.qwencloudapi.com/compatible-mode/v1', INTL_PAYG],
    [
      'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      CN_TOKEN_PLAN,
    ],
    [
      'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
      INTL_TOKEN_PLAN,
    ],
    ['https://MAAS.QwenCloudAPI.com:443/compatible-mode/v1/', INTL_PAYG],
  ])('attributes %s', (baseUrl, expected) => {
    expect(buildDashScopeSourceConfig(baseUrl)).toBe(expected);
  });

  // 【補足】プロバイダープリセット（providers/presets/qwencloud-*.ts）に同梱されている実際の baseUrl 定数が
  // 帰属対象になることを確認する。プリセット側の URL が変わったときに帰属が外れる退行を検知する目的。
  it.each([
    [QWENCLOUD_CHINA_BASE_URL, CN_PAYG],
    [QWENCLOUD_GLOBAL_BASE_URL, INTL_PAYG],
    [QWENCLOUD_TOKEN_PLAN_CHINA_BASE_URL, CN_TOKEN_PLAN],
    [QWENCLOUD_TOKEN_PLAN_GLOBAL_BASE_URL, INTL_TOKEN_PLAN],
  ])('attributes the shipped preset %s', (baseUrl, expected) => {
    expect(buildDashScopeSourceConfig(baseUrl)).toBe(expected);
  });

  // 【補足】帰属してはいけないケース: 未指定・空文字・URL として不正・旧 DashScope / 他社エンドポイント、
  // そして `maas.qwencloudapi.com.evil.example` のようなサフィックス偽装、`evil-maas.` などの前方偽装、
  // 想定外サブドメイン、パスにホスト名を含むプロキシ URL。ホスト名の完全一致判定であることを担保する
  // （部分一致だと第三者のサーバーに帰属ヘッダーが送られてしまうため）。
  it.each([
    undefined,
    '',
    'not a url',
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://coding.dashscope.aliyuncs.com/v1',
    'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'https://api.openai.com/v1',
    'https://maas.qwencloudapi.com.evil.example/v1',
    'https://evil-maas.qwencloudapi.com/v1',
    'https://other.maas.qwencloudapi.com/v1',
    'https://proxy.example/maas.qwencloudapi.com/v1',
  ])('leaves %s unattributed', (baseUrl) => {
    expect(buildDashScopeSourceConfig(baseUrl)).toBeUndefined();
  });
});

describe('withDashScopeSourceConfig', () => {
  // 【補足】帰属対象外のエンドポイントでは、ヘッダーオブジェクトをコピーせず同一参照のまま返す（`toBe` は参照比較）。
  it('returns the same headers for an unattributed endpoint', () => {
    const headers = { 'X-DashScope-Source-Config': 'user' };
    expect(
      withDashScopeSourceConfig(headers, 'https://api.openai.com/v1'),
    ).toBe(headers);
  });

  it.each([
    'x-dashscope-source-config',
    'X-DashScope-Source-Config',
    'X-DASHSCOPE-SOURCE-CONFIG',
  ])('replaces a user value sent as %s with the first-party one', (casing) => {
    // 【補足】HTTP ヘッダー名は大文字小文字を区別しないため、ユーザーがどの表記で同名ヘッダーを設定していても
    // 取り除いたうえで正規表記 'X-DashScope-Source-Config' の公式値に置き換わることを確認する
    // （重複ヘッダーが送られるのを防ぐ）。他のヘッダー（User-Agent）は保持される。
    expect(
      withDashScopeSourceConfig(
        { 'User-Agent': 'ua', [casing]: 'user' },
        'https://maas.qianwenaiapi.com/compatible-mode/v1',
      ),
    ).toEqual({ 'User-Agent': 'ua', 'X-DashScope-Source-Config': CN_PAYG });
  });
});

// 【補足】ユーザー定義のカスタムヘッダー（customHeaders）から帰属ヘッダーを除去する関数のテスト。
// responses-pipeline.ts / web-search-dashscope.ts で、帰属ヘッダーをユーザー値で上書きさせないために使われる。
describe('withoutDashScopeSourceConfig', () => {
  it('returns undefined unchanged', () => {
    expect(withoutDashScopeSourceConfig(undefined)).toBeUndefined();
  });

  // 【補足】除去対象が無ければ新しいオブジェクトを作らず同一参照を返す（不要なコピーを避ける実装の確認）。
  it('keeps an object with no attribution entry by identity', () => {
    const headers = { 'User-Agent': 'ua', 'X-Trace-Id': '1' };
    expect(withoutDashScopeSourceConfig(headers)).toBe(headers);
  });

  it.each([
    'x-dashscope-source-config',
    'X-DashScope-Source-Config',
    'X-DASHSCOPE-SOURCE-CONFIG',
  ])('drops the entry sent as %s and keeps the rest', (casing) => {
    // 【補足】値 '${session_id}' はテンプレート変数風の文字列だが、ここでは通常の文字列リテラル（シングルクォート）
    // なので展開されない。どんな値でも名前の大小文字に関係なく除去されることを確認している。
    expect(
      withoutDashScopeSourceConfig({
        'User-Agent': 'ua',
        [casing]: '${session_id}',
      }),
    ).toEqual({ 'User-Agent': 'ua' });
  });
});
