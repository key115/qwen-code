/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { I18nService, UiLocale } from '@qwen-code/core';

// 【補足】このファイルの役割: React コンポーネントの外（通常のモジュールや非同期処理）からも
// 「現在の UI 言語」を参照・購読できるようにする、モジュールスコープのグローバル状態。
// React 内なら useI18nService() で済むが、例えば packages/harness/cli/src/changelog/changelogRefresh.ts は
// React の外で動くので、getUiLocale() / onUiLocaleChange() で言語を知り、言語が変わったら変更履歴を取り直す。
// サービスとの結び付けは packages/harness/cli/src/interactiveCli.tsx の bindUiLocale(i18nService) で行う。
//
// 状態:
// - current: 現在結び付いている I18nService（未結び付けなら undefined）
// - stopBinding: 現在の結び付けを解除する関数
// - listeners: ロケール変更を通知するコールバックの集合（Set なので同じ関数の二重登録は無視される）
type UiLocaleListener = (locale: UiLocale) => void;
let current: I18nService | undefined;
let stopBinding: (() => void) | undefined;
const listeners = new Set<UiLocaleListener>();
export function getUiLocale(): UiLocale | undefined {
  return current?.locale;
}
// 【補足】ロケール変更リスナーを登録し、登録解除関数を返す。
export function onUiLocaleChange(listener: UiLocaleListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
// 【補足】サービスを結び付ける。処理手順:
//   1. 既存の結び付けがあれば先に解除（二重購読を防ぐ）
//   2. 現在のロケールを直ちに全リスナーへ通知
//   3. service.subscribe で変更を購読。サービスはロケール以外の変化（カタログ登録など）でも
//      通知するので、ロケールが本当に変わったときだけリスナーを呼ぶ
//      （[...listeners] でコピーしてから回すのは、通知中にリスナーが登録解除しても安全にするため）
//   4. 解除関数 cleanup を返す。cleanup は「自分がまだ最新の結び付けである場合だけ」グローバル状態を
//      クリアする（後から別のサービスが結び付いていたら、それを壊さないため）。
export function bindUiLocale(service: I18nService): () => void {
  stopBinding?.();
  current = service;
  let locale = service.locale;
  for (const listener of listeners) listener(locale);
  const stop = service.subscribe(() => {
    if (locale === service.locale) return;
    locale = service.locale;
    for (const listener of [...listeners]) listener(locale);
  });
  const cleanup = () => {
    stop();
    if (stopBinding === cleanup) {
      current = undefined;
      stopBinding = undefined;
    }
  };
  stopBinding = cleanup;
  return cleanup;
}
// 【補足】テスト専用: 結び付けとリスナーを全部消して、テスト間で状態が漏れないようにする。
export function resetUiLocaleForTest(): void {
  stopBinding?.();
  listeners.clear();
}
