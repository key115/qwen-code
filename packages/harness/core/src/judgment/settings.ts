/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';

// 【補足】このファイルの役割: 判定（judgment）バックエンドの接続設定を zod で検証する。
// jev-settings.ts（自動許可モードの設定読み込み）から parseJudgmentSettings() が呼ばれ、
// 結果は typesafe.ts の TypeSafeJudge のコンストラクタに渡される。
// 不正な設定は、HTTP リクエストを送る前（＝起動・設定読み込み時）に明確なエラーで弾くのが目的。

// 【補足】各フィールドの検証ルール:
//   - model: 前後空白を除いて 1 文字以上
//   - apiKey: 1 文字以上で、`${VAR}` や `$VAR` のような未展開の環境変数参照が残っていないこと
//     （設定ファイル側で環境変数を展開し終えた実際のキーでなければならない。未展開のまま
//      送ると認証に失敗するうえ、変数名がそのまま外部に送られてしまう）
//   - baseUrl: http/https の URL で、ユーザー名・パスワード・クエリ・フラグメントを含まないこと
//     （認証情報は apiKey で Authorization ヘッダーに載せる。URL に埋め込むとログ等に漏れやすい）
const model = z.string().trim().min(1);
const apiKey = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => !/\$\{|^\$\w+$/.test(value),
    'must resolve from the environment',
  );
const baseUrl = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  }, 'must be an HTTP(S) API root without credentials, query or fragment');

// Compatibility data shape; commercial parsing and defaults are supplied by the host.
// 互換性のためのデータ形状。商用版でのパースと既定値はホスト（製品側）が提供する。
// 【補足】backend が 'typesafe' と 'bailian' の 2 種類のユニオン型。ただしこのファイルで検証できるのは
// 'typesafe' のみで、'bailian' は製品側の独自パーサー（jev-settings.ts の options.parseJudgment）が扱う前提【推測】。
export type JudgmentSettings =
  | { backend: 'typesafe'; model: string; baseUrl: string; apiKey: string }
  | { backend: 'bailian'; model: string };
export const typeSafeJudgmentSettingsSchema = z.object({
  backend: z.literal('typesafe'),
  model,
  baseUrl,
  apiKey,
});
// 【補足】z.infer<typeof schema> は zod スキーマから TypeScript の型を自動生成する。
// スキーマ（実行時検証）と型（コンパイル時検査）を二重に書かずに済む。
export type TypeSafeJudgmentSettings = z.infer<
  typeof typeSafeJudgmentSettingsSchema
>;
// 【補足】設定値（unknown）を検証して TypeSafeJudgmentSettings を返す。
// undefined（未設定）なら undefined を返し、判定バックエンドを使わない。
// 不正なら最初の問題点（例: "apiKey must resolve from the environment"）を含むエラーを投げる。
export function parseJudgmentSettings(
  value: unknown,
): TypeSafeJudgmentSettings | undefined {
  if (value === undefined) return undefined;
  const parsed = typeSafeJudgmentSettingsSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `Invalid judgment configuration: ${issue.path.join('.')} ${issue.message}`,
    );
  }
  return parsed.data;
}
