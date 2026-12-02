/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Testing utilities for simulating 429 errors in unit tests
 *
 * 日本語
 * ユニットテストで 429 エラー（レート制限）を擬似的に発生させるためのテスト用ユーティリティ。
 *
 * 【補足】このファイルの役割: モジュールスコープの変数で「429 を擬似発生させるか」の状態を保持し、
 * テストから切り替えられるようにする。packages/core/test-setup.ts が全テストの前に setSimulate429(false) で
 * 無効化している。【注意: 実装との差異】調査時点では shouldSimulate429() を呼ぶ本番コードは見当たらず
 * （packages/core/src 内の非テストファイルから参照なし）、現状は状態管理だけが残っている形である。
 */

// 【補足】以下は擬似 429 の状態。requestCounter = 判定対象になったリクエスト数、
// simulate429AfterRequests = この回数を超えたら 429 を返す（0 なら毎回）、
// simulate429ForAuthType = 特定の認証方式だけを対象にする、fallbackOccurred = フォールバック後は発生させない。
let requestCounter = 0;
let simulate429Enabled = false;
let simulate429AfterRequests = 0;
let simulate429ForAuthType: string | undefined;
let fallbackOccurred = false;

/**
 * Check if we should simulate a 429 error for the current request
 *
 * 日本語
 * 現在のリクエストで 429 エラーを擬似発生させるべきかを判定する（呼ぶたびにカウンタが進む）。
 */
export function shouldSimulate429(authType?: string): boolean {
  if (!simulate429Enabled || fallbackOccurred) {
    return false;
  }

  // If auth type filter is set, only simulate for that auth type
  // 認証方式のフィルタが設定されていれば、その認証方式のときだけ擬似発生させる
  if (simulate429ForAuthType && authType !== simulate429ForAuthType) {
    return false;
  }

  requestCounter++;

  // If afterRequests is set, only simulate after that many requests
  // afterRequests が設定されていれば、その回数を超えた後のリクエストでのみ擬似発生させる
  if (simulate429AfterRequests > 0) {
    return requestCounter > simulate429AfterRequests;
  }

  // Otherwise, simulate for every request
  // それ以外はすべてのリクエストで擬似発生させる
  return true;
}

/**
 * Reset the request counter (useful for tests)
 *
 * 日本語
 * リクエストカウンタをリセットする（テストで便利）。
 */
export function resetRequestCounter(): void {
  requestCounter = 0;
}

/**
 * Disable 429 simulation after successful fallback
 *
 * 日本語
 * フォールバック（別モデル/別認証への切り替え）が成功した後は 429 の擬似発生を止める。
 */
export function disableSimulationAfterFallback(): void {
  fallbackOccurred = true;
}

/**
 * Create a simulated 429 error response
 *
 * 日本語
 * 擬似的な 429 エラーを作る。
 * 【補足】`as Error & { status: number }` は交差型（intersection type）へのアサーションで、
 * Error に status プロパティを追加した型として扱う。リトライ処理が HTTP ステータスを見て判定するため。
 */
export function createSimulated429Error(): Error {
  const error = new Error('Rate limit exceeded (simulated)') as Error & {
    status: number;
  };
  error.status = 429;
  return error;
}

/**
 * Reset simulation state when switching auth methods
 *
 * 日本語
 * 認証方式を切り替えたときに擬似発生の状態をリセットする。
 */
export function resetSimulationState(): void {
  fallbackOccurred = false;
  resetRequestCounter();
}

/**
 * Enable/disable 429 simulation programmatically (for tests)
 *
 * 日本語
 * 429 の擬似発生をプログラムから有効化/無効化する（テスト用）。
 * afterRequests は既定値 0（毎回発生）、forAuthType は対象の認証方式（省略時はすべて）。
 */
export function setSimulate429(
  enabled: boolean,
  afterRequests = 0,
  forAuthType?: string,
): void {
  simulate429Enabled = enabled;
  simulate429AfterRequests = afterRequests;
  simulate429ForAuthType = forAuthType;
  fallbackOccurred = false; // Reset fallback state when simulation is re-enabled （擬似発生を再設定するときはフォールバック状態もリセットする）
  resetRequestCounter();
}
