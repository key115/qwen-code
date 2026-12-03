// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  readWaitingGamesEnabled,
  WAITING_GAMES_STORAGE_KEY,
} from './waitingGamesConfig';

// 【補足】このファイルの役割: readWaitingGamesEnabled()（utils/waitingGamesConfig.ts）の単体テスト。
// エージェントの応答待ち中に表示される「待ち時間ミニゲーム」はオプトイン（既定で無効）で、
// 有効化の手段は 3 つある: URL クエリ（?waitingGames= / ?waiting-games=）、ホストページが注入する
// グローバル変数 window.__QWEN_CODE_WAITING_GAMES__、localStorage の保存フラグ。
// 優先順位は URL > グローバル(true のみ) > localStorage。
// 先頭の `@vitest-environment jsdom` 指定により、window/localStorage を持つ疑似ブラウザ環境で実行される。

// 【補足】`Window & {...}` は交差型（intersection type）。標準の Window 型に独自プロパティを足した型で、
// Java でいうインターフェースを継承して項目を追加するのに近い。
type WaitingGamesWindow = Window & {
  __QWEN_CODE_WAITING_GAMES__?: boolean;
};

// 【補足】各テスト後に localStorage・URL・グローバル変数をすべて初期化し、テスト間で設定が漏れないようにする。
const reset = () => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  delete (window as WaitingGamesWindow).__QWEN_CODE_WAITING_GAMES__;
};

afterEach(reset);

describe('waiting games configuration', () => {
  // 【補足】何も設定しなければ無効（オプトイン方式であること）。
  it('is off by default', () => {
    expect(readWaitingGamesEnabled()).toBe(false);
  });

  // 【補足】localStorage の値が '1' なら有効、'0' なら無効になる。
  it('reads the persisted storage flag', () => {
    window.localStorage.setItem(WAITING_GAMES_STORAGE_KEY, '1');
    expect(readWaitingGamesEnabled()).toBe(true);
    window.localStorage.setItem(WAITING_GAMES_STORAGE_KEY, '0');
    expect(readWaitingGamesEnabled()).toBe(false);
  });

  // 【補足】URL クエリが localStorage より優先されること。'0' は無効、'true'/'1' は有効で、
  // キー名はキャメルケース（waitingGames）とケバブケース（waiting-games）の両方を受け付ける。
  it('reads the URL flag and lets it override storage', () => {
    window.localStorage.setItem(WAITING_GAMES_STORAGE_KEY, '1');
    window.history.replaceState({}, '', '/?waitingGames=0');
    expect(readWaitingGamesEnabled()).toBe(false);
    window.history.replaceState({}, '', '/?waitingGames=true');
    expect(readWaitingGamesEnabled()).toBe(true);
    window.history.replaceState({}, '', '/?waiting-games=1');
    expect(readWaitingGamesEnabled()).toBe(true);
  });

  // 【補足】ホスト（Web Shell を埋め込むページ）が注入したグローバル変数で有効化できること。
  // false を入れた場合は「有効化しない」だけで、localStorage も空なので結果は無効になる。
  it('reads the host-injected global', () => {
    (window as WaitingGamesWindow).__QWEN_CODE_WAITING_GAMES__ = true;
    expect(readWaitingGamesEnabled()).toBe(true);
    (window as WaitingGamesWindow).__QWEN_CODE_WAITING_GAMES__ = false;
    expect(readWaitingGamesEnabled()).toBe(false);
  });
});
