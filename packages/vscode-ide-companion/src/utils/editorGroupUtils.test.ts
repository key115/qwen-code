/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割:
// - editorGroupUtils.ts の findLeftGroupOfChatWebview() / findRightGroupOfChatWebview() を検証する。
//   これらは「チャット Webview タブがあるエディタグループ（列）の左隣 / 右隣の列番号（ViewColumn）」を返し、
//   diff-manager.ts や FileMessageHandler.ts がファイルや差分をチャットの隣に開くために使う。
// - 本物の VS Code API はテストでは動かないため、`vscode` モジュールをモックし、
//   window.tabGroups.all（全エディタグループの配列）をテストごとに差し替えて状況を再現する。
// - 検証の観点: 最も近い隣の列を選ぶこと、端・チャット無し・グループ無しで undefined を返すこと、
//   VS Code API が例外を投げてもクラッシュせず undefined を返すこと。

// 【補足】チャットパネルのタブが持つ viewType。実装側はこの値でチャットのタブを見分ける。
const chatViewType = 'mainThreadWebview-qwenCode.chat';

// 【補足】vi.hoisted() はこのブロックをファイル先頭（import より前）へ巻き上げて実行させる。
// vi.mock() のファクトリも巻き上げられるため、そこで参照する変数はこうして先に作っておく必要がある。
// テストからは vscodeMock.window.tabGroups.all を書き換えてエディタの列構成を自由に作れる。

const vscodeMock = vi.hoisted(() => ({
  ViewColumn: { One: 1, Two: 2, Three: 3, Four: 4 },
  window: {
    tabGroups: {
      all: [] as Array<{ tabs: Array<{ input: unknown }>; viewColumn: number }>,
    },
  },
}));

// 【補足】`import * as vscode from 'vscode'` をこのモックに置き換える（VS Code 外では本物が存在しない）。
vi.mock('vscode', () => vscodeMock);

import {
  findLeftGroupOfChatWebview,
  findRightGroupOfChatWebview,
} from './editorGroupUtils.js';

// 【補足】チャット Webview のタブと、通常のエディタタブを作るテスト用ヘルパー。
function chatTab() {
  return { input: { viewType: chatViewType } };
}

function regularTab() {
  return { input: { viewType: 'default' } };
}

// 【補足】チャット列の左隣の列を探す関数のテスト。
describe('findLeftGroupOfChatWebview', () => {
  // 【補足】各テストの前にモックの呼び出し記録と列構成をリセットし、テスト同士が影響しないようにする。
  beforeEach(() => {
    vi.clearAllMocks();
    vscodeMock.window.tabGroups.all = [];
  });

  // 【補足】列 1 | チャット列 2 | 列 3 の構成で、左隣の 1 が返ることを確認する基本ケース。
  it('returns the nearest left neighbor when chat webview has a group to its left', () => {
    vscodeMock.window.tabGroups.all = [
      { tabs: [regularTab()], viewColumn: 1 },
      { tabs: [chatTab()], viewColumn: 2 },
      { tabs: [regularTab()], viewColumn: 3 },
    ];

    expect(findLeftGroupOfChatWebview()).toBe(1);
  });

  // 【補足】左側に複数の列があるとき、一番左ではなくチャットに最も近い列を選ぶことを確認する。
  // 列番号が飛んでいる（2 の次が 4）構成でも正しく比較できるかも見ている。
  it('returns the closest left neighbor when multiple left groups exist', () => {
    vscodeMock.window.tabGroups.all = [
      { tabs: [regularTab()], viewColumn: 1 },
      { tabs: [regularTab()], viewColumn: 2 },
      { tabs: [chatTab()], viewColumn: 4 },
      { tabs: [regularTab()], viewColumn: 5 },
    ];

    // closest left is group 2, not group 1
    // 最も近い左隣はグループ 2 であり、グループ 1 ではない
    expect(findLeftGroupOfChatWebview()).toBe(2);
  });

  // 【補足】チャットが一番左の列にあれば左隣は無いので undefined（呼び出し側は右隣や既定位置を試す）。
  it('returns undefined when chat webview is in the leftmost group', () => {
    vscodeMock.window.tabGroups.all = [
      { tabs: [chatTab()], viewColumn: 1 },
      { tabs: [regularTab()], viewColumn: 2 },
    ];

    expect(findLeftGroupOfChatWebview()).toBeUndefined();
  });

  // 【補足】チャットがエディタタブとして開かれていない（例: サイドバー表示）ときは undefined。
  it('returns undefined when no chat webview is found', () => {
    vscodeMock.window.tabGroups.all = [
      { tabs: [regularTab()], viewColumn: 1 },
      { tabs: [regularTab()], viewColumn: 2 },
    ];

    expect(findLeftGroupOfChatWebview()).toBeUndefined();
  });

  // 【補足】エディタグループが 1 つも無い状況でも例外にならず undefined を返す。
  it('returns undefined when there are no tab groups', () => {
    vscodeMock.window.tabGroups.all = [];

    expect(findLeftGroupOfChatWebview()).toBeUndefined();
  });

  // 【補足】VS Code API へのアクセスが例外を投げても、関数内で握りつぶして undefined を返すことを確認する。
  // ファイルを開く処理全体が失敗しないための防御。Object.defineProperty で .all をゲッター（getter）に
  // 差し替え、読んだ瞬間に例外が出る状態を作っている。
  it('returns undefined when tabGroups access throws', () => {
    // make .all throw on access
    // .all を読んだときに例外を投げるようにする
    Object.defineProperty(vscodeMock.window.tabGroups, 'all', {
      get: () => {
        throw new Error('unexpected error');
      },
      configurable: true,
    });

    expect(findLeftGroupOfChatWebview()).toBeUndefined();

    // restore
    // 元に戻す（後続テストが .all に代入できるよう、通常の書き込み可能プロパティに戻す）
    Object.defineProperty(vscodeMock.window.tabGroups, 'all', {
      value: [],
      configurable: true,
      writable: true,
    });
  });
});

// 【補足】チャット列の右隣の列を探す関数のテスト。左版と同じ観点を左右反転で確認する。
describe('findRightGroupOfChatWebview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vscodeMock.window.tabGroups.all = [];
  });

  // 【補足】列 1 | チャット列 2 | 列 3 の構成で、右隣の 3 が返ることを確認する基本ケース。
  it('returns the nearest right neighbor when chat webview has a group to its right', () => {
    vscodeMock.window.tabGroups.all = [
      { tabs: [regularTab()], viewColumn: 1 },
      { tabs: [chatTab()], viewColumn: 2 },
      { tabs: [regularTab()], viewColumn: 3 },
    ];

    expect(findRightGroupOfChatWebview()).toBe(3);
  });

  // 【補足】右側に複数の列があるとき、チャットに最も近い列を選ぶことを確認する。
  it('returns the closest right neighbor when multiple right groups exist', () => {
    vscodeMock.window.tabGroups.all = [
      { tabs: [regularTab()], viewColumn: 1 },
      { tabs: [chatTab()], viewColumn: 2 },
      { tabs: [regularTab()], viewColumn: 3 },
      { tabs: [regularTab()], viewColumn: 5 },
    ];

    // closest right is group 3, not group 5
    // 最も近い右隣はグループ 3 であり、グループ 5 ではない
    expect(findRightGroupOfChatWebview()).toBe(3);
  });

  // 【補足】チャットが一番右の列にあれば右隣は無いので undefined。
  it('returns undefined when chat webview is in the rightmost group', () => {
    vscodeMock.window.tabGroups.all = [
      { tabs: [regularTab()], viewColumn: 1 },
      { tabs: [chatTab()], viewColumn: 3 },
    ];

    expect(findRightGroupOfChatWebview()).toBeUndefined();
  });

  // 【補足】チャットがエディタタブとして開かれていない（例: サイドバー表示）ときは undefined。
  it('returns undefined when no chat webview is found', () => {
    vscodeMock.window.tabGroups.all = [
      { tabs: [regularTab()], viewColumn: 1 },
      { tabs: [regularTab()], viewColumn: 2 },
    ];

    expect(findRightGroupOfChatWebview()).toBeUndefined();
  });

  // 【補足】エディタグループが 1 つも無い状況でも例外にならず undefined を返す。
  it('returns undefined when there are no tab groups', () => {
    vscodeMock.window.tabGroups.all = [];

    expect(findRightGroupOfChatWebview()).toBeUndefined();
  });

  // 【補足】左版と同様、.all の読み取りで例外が出ても undefined を返すことを確認する（最後に元に戻す）。
  it('returns undefined when tabGroups access throws', () => {
    Object.defineProperty(vscodeMock.window.tabGroups, 'all', {
      get: () => {
        throw new Error('unexpected error');
      },
      configurable: true,
    });

    expect(findRightGroupOfChatWebview()).toBeUndefined();

    Object.defineProperty(vscodeMock.window.tabGroups, 'all', {
      value: [],
      configurable: true,
      writable: true,
    });
  });
});
