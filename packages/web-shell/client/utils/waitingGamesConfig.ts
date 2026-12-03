/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The waiting card's game entry is opt-in. The activity and token views stay
// available without it.
// 待機カード（LLM 応答待ちの間に表示されるカード）のゲーム機能はオプトイン（明示的に有効化した
// ときだけ表示）。アクティビティ表示やトークン表示はゲーム無効でも利用できる。
//
// 【補足】このファイルの役割: 待機中ミニゲームを有効にするかを判定する。App.tsx と
// e2e/waiting-minigame-harness.tsx から readWaitingGamesEnabled() が呼ばれる。
// 優先順位: 1. URL クエリ ?waitingGames=1（または waiting-games）
//           2. window.__QWEN_CODE_WAITING_GAMES__ === true（埋め込み側ページからの指定）
//           3. localStorage の WAITING_GAMES_STORAGE_KEY が '1'
export const WAITING_GAMES_STORAGE_KEY = 'qwen-code-web-shell-waiting-games';

type WaitingGamesWindow = Window & {
  __QWEN_CODE_WAITING_GAMES__?: boolean;
};

// 【補足】SSR やテストなど window が無い環境では false。localStorage はプライバシーモード等で
// 例外を投げうるので try/catch で握りつぶして無効扱いにする。
export function readWaitingGamesEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    const param = params.get('waitingGames') ?? params.get('waiting-games');
    if (param !== null) {
      return param === '1' || param.toLowerCase() === 'true';
    }
    if ((window as WaitingGamesWindow).__QWEN_CODE_WAITING_GAMES__ === true) {
      return true;
    }
    return window.localStorage.getItem(WAITING_GAMES_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}
