/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';

// 【補足】このファイルの役割:
// - チャット Webview がエディタ領域のタブとして開かれているとき、その左隣 / 右隣のエディタグループ
//   （VS Code の分割エディタの列。ViewColumn は左から 1, 2, 3 …）を探す。
// - 用途: 差分表示やファイルを開く際に、チャット画面の上に重ねず隣の列に表示するため。
//   呼び出し元: packages/vscode-ide-companion/src/diff-manager.ts、
//   webview/handlers/FileMessageHandler.ts（左 → 右 → 既定の順で試す）。

// 【補足】VS Code 内部でパネル型 Webview のタブに付く viewType。拡張で登録した 'qwenCode.chat' に
// 'mainThreadWebview-' 接頭辞が付いた値になる。
const CHAT_WEBVIEW_TYPE = 'mainThreadWebview-qwenCode.chat';

function isChatWebview(tab: vscode.Tab): boolean {
  const input: unknown = (tab as { input?: unknown }).input;
  return (
    !!input &&
    typeof input === 'object' &&
    (input as { viewType: string }).viewType === CHAT_WEBVIEW_TYPE
  );
}

function findWebviewGroup(): vscode.TabGroup | undefined {
  return vscode.window.tabGroups.all.find((group) =>
    group.tabs.some(isChatWebview),
  );
}

// 【補足】全エディタグループのうち isOnSide を満たすもの（例: チャットより左）から、
// isCloser の基準で最もチャットに近い列を選ぶ。高階関数（関数を引数に取る）で左右の探索を共通化している。
function findNeighborGroup(
  isOnSide: (v: vscode.ViewColumn) => boolean,
  isCloser: (cur: vscode.ViewColumn, cand: vscode.ViewColumn) => boolean,
): vscode.ViewColumn | undefined {
  let candidate: vscode.ViewColumn | undefined;
  for (const g of vscode.window.tabGroups.all) {
    if (!isOnSide(g.viewColumn)) {
      continue;
    }
    if (candidate === undefined || isCloser(candidate, g.viewColumn)) {
      candidate = g.viewColumn;
    }
  }
  return candidate;
}

/**
 * Find the editor group immediately to the left of the Qwen chat webview.
 * - If the chat webview group is the leftmost group, returns undefined.
 * - If no chat webview is found in any editor group, returns undefined.
 *
 * 日本語
 * Qwen チャット Webview のすぐ左にあるエディタグループを探す。
 * - チャット Webview のグループが一番左なら undefined を返す。
 * - どのエディタグループにもチャット Webview が見つからなければ undefined を返す。
 */
export function findLeftGroupOfChatWebview(): vscode.ViewColumn | undefined {
  try {
    const webviewGroup = findWebviewGroup();
    if (!webviewGroup) {
      return undefined;
    }

    // Among groups with smaller viewColumn, pick the largest (closest neighbor).
    // viewColumn が小さいグループのうち、最大のもの（最も近い隣）を選ぶ。
    return findNeighborGroup(
      (v) => v < webviewGroup.viewColumn,
      (cur, cand) => cand > cur,
    );
  } catch (_err) {
    return undefined;
  }
}

/**
 * Find the editor group immediately to the right of the Qwen chat webview.
 * - If the chat webview group is the rightmost group, returns undefined.
 * - If no chat webview is found in any editor group, returns undefined.
 *
 * 日本語
 * Qwen チャット Webview のすぐ右にあるエディタグループを探す。
 * - チャット Webview のグループが一番右なら undefined を返す。
 * - どのエディタグループにもチャット Webview が見つからなければ undefined を返す。
 */
export function findRightGroupOfChatWebview(): vscode.ViewColumn | undefined {
  try {
    const webviewGroup = findWebviewGroup();
    if (!webviewGroup) {
      return undefined;
    }

    // Among groups with larger viewColumn, pick the smallest (closest neighbor).
    // viewColumn が大きいグループのうち、最小のもの（最も近い隣）を選ぶ。
    return findNeighborGroup(
      (v) => v > webviewGroup.viewColumn,
      (cur, cand) => cand < cur,
    );
  } catch (_err) {
    return undefined;
  }
}
