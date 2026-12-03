/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder 公式ゲートウェイが返す業務エラーコード（数値）を、ユーザー向けの
// 英語メッセージに対応付ける表と、その検索関数。呼び出し元: utils/errorPresentation.ts（エラー表示の整形）、
// i18n/default-i18n-service.ts（多言語化サービスの既定文言）。
// 例: 105=認証期限切れ、110/113=利用上限到達、112/116/118/130=Credits（利用枠）切れ、
// 80411=入力が長すぎる、10605=モデル混雑（キュー待ち）。表に無いコードは undefined を返す。
// `Readonly<Record<number, string>>` は「数値キー → 文字列」の読み取り専用マップ型（Java の Map<Integer,String> に近い）。
const QODER_ERROR_TEXTS: Readonly<Record<number, string>> = {
  105: 'Your authentication has expired. Please sign in again.',
  110: 'You have reached the daily usage limit. Please try again later.',
  112: 'Your personal Credits have been exhausted. Please check your plan.',
  113: 'The usage limit has been reached. Please check your quota and try again later.',
  114: 'The free trial account limit has been reached. Please check your plan.',
  115: 'The free plan usage limit has been reached. Please check your plan.',
  116: 'Your team Credits have been exhausted. Please contact your administrator.',
  117: 'Your team member Credits limit has been reached. Please contact your administrator.',
  118: 'Your personal Credits have been exhausted. Please check your plan.',
  119: 'The free usage limit for this model has been reached. Please select another model or check your plan.',
  122: 'Your Billing Group has reached its Credits limit for this billing cycle. Please contact admin to continue.',
  130: 'Your Credits have been exhausted. Please check your plan or contact your administrator.',
  80411:
    'The input is too long for this model. Please shorten it or start a new conversation.',
  80412:
    'There are too many images or documents. Please reduce the number of attachments.',
  10605:
    'The model is busy and could not complete the request. Please try again later.',
};

// 【補足】コードは数値でも文字列でも受け付け、Number() で数値化して引く。
export function getQoderErrorText(
  code: number | string | undefined,
): string | undefined {
  return QODER_ERROR_TEXTS[Number(code)];
}
