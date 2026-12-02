/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Playwright ランタイム内部で共有する状態の型定義
// （タブ 1 つ分の状態 TabState など）。値は持たず型だけを export する。
// 利用側: playwright-session.ts（TabState を生成・管理）、playwright-runtime.ts（コマンド実行）、
// input-operations.ts / locator-operations.ts / screenshot.ts / snapshot.ts（各操作の実装）。
import type { Dialog, FileChooser, Page } from 'playwright-core';

import type { BrowserUserTabInfo, LogEntry } from '../core/primitives.js';

// 【補足】Args は zod で検証済みのコマンド引数（キー → 任意値）を表す汎用の型。
// ProviderTab はブリッジ（Chrome 拡張機能）側が報告するタブ情報。providerTabId は Chrome の
// 数値のタブ ID で、SDK に見せる文字列 ID（TabState.id）とは別物。
export type Args = Record<string, unknown>;
export interface ProviderTab {
  providerTabId: number;
  title: string | null;
  url: string | null;
  active?: boolean;
  lastOpened?: string;
  tabGroup?: string;
  derivedFromProviderTabId?: number;
}

export interface DiscoveredTab extends BrowserUserTabInfo {
  providerTabId: number;
}

/**
 * One dialog the bridge reported opening, marked when the bridge reports it
 * closed and when Playwright delivers it; see PlaywrightSession's dialog
 * observers for the pairing rule.
 *
 * 日本語
 * ブリッジが「開いた」と報告したダイアログ 1 件分の記録。ブリッジが閉じたと報告した時点で
 * closed、Playwright がそのダイアログを配送した時点で delivered に印を付ける。対応付けの規則は
 * PlaywrightSession のダイアログ監視処理（playwright-session.ts）を参照。
 */
export interface DialogTraceEntry {
  closed: boolean;
  delivered: boolean;
}

// 【補足】ランタイムが管理するタブ 1 つ分の状態。主なフィールド:
// - id: SDK に公開する文字列 ID / providerTabId: Chrome のタブ ID / page: Playwright の Page
// - stale: false=有効、'tab'=タブが閉じた・クラッシュ等で無効、'session'=セッション自体が無効
//   （`false | 'tab' | 'session'` は boolean と文字列リテラルを混ぜたユニオン型）
// - logs: コンソールログ / dialog: 現在開いている JS ダイアログ
// - fileChoosers / navigationWaiters: ID で参照する待機中のファイル選択・ナビゲーション待ち
// - ownership: 'created'=エージェントが新規作成、'claimed'=ユーザーの既存タブを引き取った
export interface TabState {
  id: string;
  providerTabId: number;
  page: Page;
  stale: false | 'tab' | 'session';
  logs: LogEntry[];
  dialog?: Dialog;
  /**
   * True when the attach-time probe found the renderer already blocked: a
   * dialog open before attach is replayed by neither Chrome nor Playwright,
   * so this is the only signal the dialog gate can honour for it.
   *
   * 日本語
   * アタッチ時の検査で、レンダラーが既にブロックされていた（ダイアログ表示中だった）場合に true。
   * アタッチ前に開いたダイアログは Chrome も Playwright も再通知しないため、ダイアログゲート
   * （操作前の DIALOG_OPEN 判定）がそのダイアログについて頼れる唯一の信号である。
   */
  dialogBlocked?: boolean;
  dialogTrace: DialogTraceEntry[];
  fileChoosers: Map<string, FileChooser>;
  navigationWaiters: Map<string, Promise<unknown>>;
  ownership: 'created' | 'claimed';
  /**
   * Refs the latest snapshot on this tab actually emitted. Playwright
   * restarts ref numbering on every new document, so a ref is valid only
   * while the snapshot that issued it is current; navigation clears the set.
   *
   * 日本語
   * このタブの最新スナップショットが実際に出力した参照 ID（ref）の集合。Playwright は新しい
   * ドキュメントごとに ref の採番をやり直すため、ref はそれを発行したスナップショットが最新で
   * ある間だけ有効である。ナビゲーションが起きるとこの集合はクリアされる。
   */
  snapshotRefs?: ReadonlySet<string>;
}
