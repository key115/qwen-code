// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, expect, it } from 'vitest';
import { isFocusUnclaimed } from './dom';

// 【補足】このファイルの役割: utils/dom.ts の isFocusUnclaimed() の単体テスト。
// ダイアログやパネルを閉じたとき、フォーカスを元の要素へ戻してよいか（＝今どこにも
// フォーカスが「取られていない」か）を判定する関数。Web Shell は Shadow DOM（シャドウルート）内に
// 描画されることがあり、その場合 document.activeElement はシャドウホスト要素を指すだけで
// 中身が分からないため、ルートを 1 段ずつ外側へたどって確認する実装になっている。
// 呼び出し元: components/dialogs/DialogShell.tsx、components/artifacts/TrajectoryPanel.tsx など。
// 冒頭の `@vitest-environment jsdom` は、ブラウザの DOM を模した jsdom 環境でこのテストを動かす指定。

// 【補足】各テストで document.body に追加したホスト要素を記録し、afterEach で必ず取り除く。
// 前のテストの要素やフォーカスが残ると、次のテストの判定結果に影響してしまうため。
const hosts: HTMLElement[] = [];
afterEach(() => {
  for (const host of hosts) host.remove();
  hosts.length = 0;
});

// 【補足】フォーカス可能（tabIndex=0）なホスト要素を作り、open モードのシャドウルートを付けて返す。
function shadow() {
  const host = document.createElement('div');
  host.tabIndex = 0;
  document.body.append(host);
  hosts.push(host);
  return { host, root: host.attachShadow({ mode: 'open' }) };
}

// 【補足】ホスト要素自体にフォーカスがあり、シャドウルート内部には何もない状態は
// 「誰もフォーカスを取っていない」とみなし、フォーカスの復元を許可する（true）。
it('allows recovery when only the original shadow host retains focus', () => {
  const { host, root } = shadow();
  host.focus();
  expect(document.activeElement).toBe(host);
  expect(root.activeElement).toBeNull();
  expect(isFocusUnclaimed(root)).toBe(true);
});

// 【補足】次の 2 つは、ユーザーが既に別の要素（シャドウルートの内側・外側）へフォーカスを
// 移している場合。ここで無理にフォーカスを戻すとユーザーの操作を奪うので false になるべき。
it('preserves focus acquired inside the original shadow root', () => {
  const { root } = shadow();
  const control = document.createElement('button');
  root.append(control);
  control.focus();
  expect(root.activeElement).toBe(control);
  expect(isFocusUnclaimed(root)).toBe(false);
});

it('preserves focus acquired outside the original shadow root', () => {
  const { root } = shadow();
  const other = document.createElement('button');
  document.body.append(other);
  hosts.push(other);
  other.focus();
  expect(root.activeElement).toBeNull();
  expect(isFocusUnclaimed(root)).toBe(false);
});

// 【補足】入れ子のシャドウルートでは、内側だけでなく外側のルートのフォーカスも順にたどって確認する。
it('checks focus outside a nested shadow root before recovering', () => {
  const { root } = shadow();
  const innerHost = document.createElement('div');
  innerHost.tabIndex = 0;
  root.append(innerHost);
  const inner = innerHost.attachShadow({ mode: 'open' });
  innerHost.focus();
  expect(isFocusUnclaimed(inner)).toBe(true);
  const other = document.createElement('button');
  root.append(other);
  other.focus();
  expect(isFocusUnclaimed(inner)).toBe(false);
});

// 【補足】ホストが DOM から外された（disconnected）場合は document までたどり着けないため false。
// 画面から消えた要素を基準にフォーカス復元しないようにする。
it('does not recover through a disconnected shadow host', () => {
  const { host, root } = shadow();
  host.remove();
  expect(isFocusUnclaimed(root)).toBe(false);
});
