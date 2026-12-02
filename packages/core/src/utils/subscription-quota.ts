/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブスクリプション（Qwen の有料プラン等）の利用枠（クォータ）を使い切ったときの
// エラー情報を、表示用の構造化データ（SubscriptionQuotaDisplay）に正規化し、ユーザー向けメッセージに整形する。
// データの流れ:
//   1. API が HTTP 402 + code 'insufficient_quota' を返す
//   2. packages/core/src/qwen/subscription-errors.ts や core/openaiContentGenerator/errorHandler.ts が
//      subscriptionQuotaDisplay() で表示データを作り、エラーオブジェクトに subscriptionQuota として付与
//   3. packages/core/src/utils/errorParsing.ts が subscriptionQuotaFromError() で取り出し、
//      CLI / Web Shell の UI が formatSubscriptionQuotaDisplay() でメッセージ化する
// 外部から来る unknown 値を扱うため、各フィールドを型チェック・形式チェックしてから採用している。

// 【補足】表示用のクォータ情報。type は判別用の文字列リテラル型（'subscription_quota' 以外は代入不可）。
// memberType はプラン種別（'lite' / 'plus' / 'pro' など）、resetAt は利用枠リセット時刻（Unix 秒）、
// requestId は問い合わせ用のリクエスト ID。
export interface SubscriptionQuotaDisplay {
  type: 'subscription_quota';
  memberType?: string;
  resetAt?: number;
  requestId?: string;
}

// 【補足】任意の値（unknown）を検証して SubscriptionQuotaDisplay に変換する。type が一致しなければ undefined。
// 各フィールドは妥当な場合だけ `...(条件 ? { key } : {})` でプロパティを追加する:
//   - resetAt: 整数かつ、ミリ秒に換算して有効な Date になる値のみ
//   - requestId: 英数字と . _ - のみ、1〜128 文字（表示文字列への不正な文字の混入を防ぐ）
export function readSubscriptionQuotaDisplay(
  value: unknown,
): SubscriptionQuotaDisplay | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  if (data['type'] !== 'subscription_quota') return undefined;
  return {
    type: 'subscription_quota',
    ...(typeof data['memberType'] === 'string'
      ? { memberType: data['memberType'] }
      : {}),
    ...(typeof data['resetAt'] === 'number' &&
    Number.isInteger(data['resetAt']) &&
    Number.isFinite(new Date(data['resetAt'] * 1000).getTime())
      ? { resetAt: data['resetAt'] }
      : {}),
    ...(typeof data['requestId'] === 'string' &&
    /^[A-Za-z0-9._-]{1,128}$/.test(data['requestId'])
      ? { requestId: data['requestId'] }
      : {}),
  };
}

// 【補足】API エラーのステータスコードと詳細オブジェクト（detail）から表示データを作る。
// 402 かつ code === 'insufficient_quota' のときだけ対象。API 側のスネークケース
// （member_type / reset_at）をキャメルケースへ詰め替えて readSubscriptionQuotaDisplay() で検証する。
export function subscriptionQuotaDisplay(
  status: number | undefined,
  detail: Record<string, unknown>,
): SubscriptionQuotaDisplay | undefined {
  if (status !== 402 || detail['code'] !== 'insufficient_quota')
    return undefined;
  const quota =
    detail['quota'] && typeof detail['quota'] === 'object'
      ? (detail['quota'] as Record<string, unknown>)
      : {};
  return readSubscriptionQuotaDisplay({
    type: 'subscription_quota',
    memberType: quota['member_type'],
    resetAt: quota['reset_at'],
  });
}

// 【補足】エラーオブジェクトに付与された subscriptionQuota プロパティを取り出して検証する。
// `(error as { subscriptionQuota?: unknown })` は「このプロパティを持つかもしれない型」への型アサーション。
export function subscriptionQuotaFromError(
  error: unknown,
): SubscriptionQuotaDisplay | undefined {
  return error && typeof error === 'object'
    ? readSubscriptionQuotaDisplay(
        (error as { subscriptionQuota?: unknown }).subscriptionQuota,
      )
    : undefined;
}

// 【補足】i18n（翻訳）関数の型。英語の文言自体をキーとし、`{{name}}` のプレースホルダーを params で置換する。
// core は UI の翻訳基盤に依存しないため、呼び出し側（CLI / Web Shell）が自前の t 関数を渡す。
export type SubscriptionQuotaTranslator = (
  key: string,
  params?: Record<string, string>,
) => string;

// 【補足】クォータ情報をユーザー向けメッセージ文字列に整形する。
// t を省略した場合の既定実装は「翻訳せず `{{name}}` を params の値で置換するだけ」（params に無い名前は残す）。
// 手順:
//   1. プラン種別で文面を選ぶ: lite/plus は週次枠 +「/upgrade で追加可能」、pro は週次枠、その他は一般的な文面
//   2. resetAt が未来なら残り時間を時間単位で切り上げ、24 時間以上なら「N 日と M 時間」形式にする
//   3. requestId があれば末尾に ` (request_id: ...)` を付ける
// 【補足】`3_600_000` の `_` は数値リテラルの区切り（Java と同じ）。3,600,000 ミリ秒 = 1 時間。
export function formatSubscriptionQuotaDisplay(
  value: unknown,
  t: SubscriptionQuotaTranslator = (key, params) =>
    key.replace(
      /\{\{(\w+)\}\}/g,
      (match, name: string) => params?.[name] ?? match,
    ),
): string | undefined {
  const quota = readSubscriptionQuotaDisplay(value);
  if (!quota) return undefined;
  const { memberType: member, resetAt } = quota;
  const weekly = member === 'lite' || member === 'plus' || member === 'pro';
  const upgrade = member === 'lite' || member === 'plus';
  let reset = '';
  const remaining = resetAt === undefined ? 0 : resetAt * 1000 - Date.now();
  if (remaining > 0) {
    const totalHours = Math.ceil(remaining / 3_600_000);
    const days = remaining >= 86_400_000 ? Math.floor(totalHours / 24) : 0;
    const hours = days ? totalHours % 24 : totalHours;
    const hourText =
      hours === 1
        ? t('1 hour')
        : t('{{count}} hours', { count: String(hours) });
    const time = days
      ? t('{{days}} and {{hours}}', {
          days:
            days === 1
              ? t('1 day')
              : t('{{count}} days', { count: String(days) }),
          hours: hourText,
        })
      : hourText;
    reset = t(' Your credits are expected to reset in {{time}}.', { time });
  }
  const message = upgrade
    ? t(
        "You've used up your weekly credits.{{reset}} You can wait or run /upgrade to get more credits.",
        { reset },
      )
    : weekly
      ? t(
          "You've used up your weekly credits.{{reset}} Please try again after the reset.",
          { reset },
        )
      : t(
          "You've used up your credits.{{reset}} Please try again after the reset.",
          { reset },
        );
  return message + (quota.requestId ? ` (request_id: ${quota.requestId})` : '');
}
