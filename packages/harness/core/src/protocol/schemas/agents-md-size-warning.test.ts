/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  SDKAgentsMdSizeWarningMessageSchema,
  SDKMessageSchema,
} from './sdk-message.js';
// 【補足】このファイルの役割: AGENTS.md（プロジェクト用の指示ファイル）の合計サイズがしきい値に
// 達したときに CLI が出す警告メッセージ（type: 'system', subtype: 'agents_md_size_warning'）の
// zod スキーマを検証するテスト。スキーマ本体は ./sdk-message.ts の
// SDKAgentsMdSizeWarningMessageSchema で、SDK 出力メッセージ全体の判別共用体
// SDKMessageSchema にも含まれている。SDK 利用側（IDE 連携など）がこのメッセージを
// 受け取って検証できる「通信上の形（wire format）」を固定する目的。
describe('AGENTS.md size warning protocol', () => {
  // 【補足】正しい警告メッセージの見本。total_bytes / threshold_bytes はバイト数（number）、
  // threshold_source の 'qcs' はしきい値がリモート設定由来であることを示す【推測】。
  // truncated は型上リテラル false 固定（警告を出すだけで内容は切り詰めない、という契約）。
  const warning = {
    type: 'system',
    subtype: 'agents_md_size_warning',
    code: 'AGENTS_MD_SIZE_THRESHOLD_REACHED',
    severity: 'warning',
    total_bytes: 32768,
    threshold_bytes: 32768,
    threshold_source: 'qcs',
    files: [{ path: '/project/AGENTS.md', bytes: 32768 }],
    load_status: 'complete',
    truncated: false,
    uuid: 'warning',
    session_id: 'session',
  };
  // 【補足】同じメッセージが個別スキーマでも全体の共用体スキーマでも同じ値のまま通ることを確認する。
  // 共用体側に登録し忘れると、SDK 利用側で「不明なメッセージ」として弾かれてしまう。
  it('accepts the same wire message in the specific schema and output union', () => {
    expect(SDKAgentsMdSizeWarningMessageSchema().parse(warning)).toEqual(
      warning,
    );
    expect(SDKMessageSchema().parse(warning)).toEqual(warning);
  });
  // 【補足】異常系: バイト数を文字列で送る（型違い）ケースと、truncated: true（実際には切り詰めて
  // いないのに切り詰めたと主張する）ケースが safeParse で失敗することを確認する。
  // safeParse は例外を投げず { success, data | error } を返す zod の検証メソッド。
  it('rejects wrong units/types and a false truncation claim', () => {
    expect(
      SDKAgentsMdSizeWarningMessageSchema().safeParse({
        ...warning,
        threshold_bytes: '32768',
      }).success,
    ).toBe(false);
    expect(
      SDKAgentsMdSizeWarningMessageSchema().safeParse({
        ...warning,
        truncated: true,
      }).success,
    ).toBe(false);
  });
});
