/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React, {
  createContext,
  useContext,
  useCallback,
  useSyncExternalStore,
} from 'react';
import type { I18nService } from '@qwen-code/core';

// 【補足】このファイルの役割: 国際化（i18n）サービス I18nService を React のコンテキスト（Context）で
// コンポーネントツリー全体に配り、言語が切り替わったときにコンポーネントを再描画させる。
// - I18nServiceProvider: ツリーの上位（packages/harness/cli/src/interactiveCli.tsx 付近の App 構築部）で
//   サービスを渡す。Java でいえば DI コンテナから注入される共有シングルトンのイメージ。
// - useI18nService(): 各コンポーネントが翻訳関数 get() や getTemplate() を使うためのフック（hook）。
// サービス本体は packages/harness/core/src/i18n/default-i18n-service.ts（React に依存しない）。

// 【補足】初期値 undefined は「Provider の外で使われた」ことを検出するための番兵値。
const Context = createContext<I18nService | undefined>(undefined);
export function I18nServiceProvider({
  service,
  children,
}: {
  service: I18nService;
  children: React.ReactNode;
}) {
  return <Context.Provider value={service}>{children}</Context.Provider>;
}

// 【補足】サービスを取得するフック。単に useContext するだけだと、サービスのインスタンス自体は
// 同じまま中身（ロケールやカタログ）が変わるので React は再描画しない。そこで
// useSyncExternalStore（React 外部のストアを購読する標準 API）でサービスの subscribe/getSnapshot を
// 購読し、言語設定が変わってスナップショットが差し替わったら呼び出し元コンポーネントを再描画させる。
// 戻り値のスナップショット自体は使わず、「再描画のきっかけ」を得るためだけに呼んでいる。
// useCallback で関数を安定させているのは、毎回新しい関数を渡すと購読し直しが発生するため。
export function useI18nService(): I18nService {
  const service = useContext(Context);
  if (!service)
    throw new Error(
      'useI18nService must be used within an I18nServiceProvider',
    );
  const subscribe = useCallback(
    (listener: () => void) => service.subscribe(listener),
    [service],
  );
  const getSnapshot = useCallback(() => service.getSnapshot(), [service]);
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return service;
}
