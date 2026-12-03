/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: バックエンド（デーモンなど）のサービス可用性（service availability）を
// React コンポーネントから参照するための共通の型・コンテキスト・フックを定義する。
// 実際の状態管理（失敗の報告を受けて available/unavailable を切り替える等）は Controller の実装側にあり、
// ここはその「インターフェース」と「読み取り口」だけを持つ。
// デーモン向けには ../daemon/availability-context.tsx が型を絞って再公開しており、
// hooks/useFileUpload.ts などが利用する。

import { createContext, useContext, useSyncExternalStore } from 'react';

// 【補足】可用性の 3 状態を文字列リテラルのユニオン型（union type）で表す。Java の enum に近いが、
// 実体はただの文字列なので比較は `state === 'available'` のように書く。
//   - 'available'     : 通常どおり利用可能
//   - 'unavailable'   : 接続できない等で利用不可
//   - 'auth-required' : 認証が必要（ログイン切れなど）
export type ServiceAvailabilityState =
  | 'available'
  | 'unavailable'
  | 'auth-required';

// 【補足】可用性を管理するコントローラーの契約（Java のインターフェースと同じ役割）。
//   - getSnapshot()      : 現在の状態を同期的に返す（useSyncExternalStore が読む）
//   - subscribe(listener): 状態変化の通知を登録し、解除関数を返す
//   - assertAvailable()  : 利用不可なら例外を投げ、無駄な通信を送らせない
//                          （デーモン実装 daemon/availability.ts では DaemonUnavailableError）
//   - getGeneration()    : 状態の「世代番号」。available から外れるたびに増える。リクエスト開始時の
//                          世代を reportFailure() に渡すことで、古いリクエストの失敗報告を無視できる
//                          （例: daemon/rest-request.ts, hooks/useFileUpload.ts）
//   - reportFailure()    : 通信失敗を報告する。signal が（タイムアウト以外で）中断済みなら利用者による
//                          キャンセルとして無視する。source='fetch' なら fetch 由来の TypeError を
//                          ネットワーク到達不能とみなして即 unavailable にする、等の判断に使う
export interface ServiceAvailabilityController {
  getSnapshot(): ServiceAvailabilityState;
  subscribe(listener: () => void): () => void;
  assertAvailable(): void;
  getGeneration(): number;
  reportFailure(
    error: unknown,
    signal?: AbortSignal,
    generation?: number,
    source?: 'fetch' | 'consumer',
  ): void;
}

// 【補足】サービスが利用不可のときに投げる専用エラー。name を設定しておくと、
// ログやエラー判定（isServiceUnavailableError）で通常の Error と区別できる。
export class ServiceUnavailableError extends Error {
  constructor(message = 'The service is unavailable.') {
    super(message);
    this.name = 'ServiceUnavailableError';
  }
}

export function isServiceUnavailableError(error: unknown): boolean {
  return error instanceof ServiceUnavailableError;
}

// 【補足】Controller を配る React コンテキスト。Provider が無い場合は undefined になり、
// その場合下のフックは「常に利用可能」とみなす（埋め込み先が可用性管理をしない構成でも動くようにするため）。
export const ServiceAvailabilityContext = createContext<
  ServiceAvailabilityController | undefined
>(undefined);

const noopSubscribe = () => () => {};
const alwaysAvailable = (): ServiceAvailabilityState => 'available';

export function useServiceAvailabilityController():
  | ServiceAvailabilityController
  | undefined {
  return useContext(ServiceAvailabilityContext);
}

// 【補足】現在の可用性状態を返す React フック。useSyncExternalStore は React 外部の状態（ここでは
// Controller）を購読し、状態が変わったら再レンダリングさせる React 18 以降の標準 API。
// 第 3 引数は SSR（サーバー側描画）時のスナップショットで、常に 'available' を返す。
// Controller が無いときは何も購読せず 'available' を返す（`?.` と `??` で切り替え）。
export function useServiceAvailability(): ServiceAvailabilityState {
  const controller = useServiceAvailabilityController();
  return useSyncExternalStore(
    controller?.subscribe ?? noopSubscribe,
    controller?.getSnapshot ?? alwaysAvailable,
    alwaysAvailable,
  );
}
