/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Browser Use の SDK（src/sdk/*）とランタイム（src/playwright/*）の
// 間で受け渡す基本的なデータ型（ブラウザ・タブ情報、スクリーンショット、ログ、ロケーター手順など）
// を定義する。import を持たない純粋な型定義ファイルで、package.json の "files" により
// dist/core/primitives.d.ts として公開される（SDK 利用者向けの型の一部）。

// 【補足】接続中のブラウザ（現状は拡張機能経由の Chrome のみ）の情報。
// type / family は文字列リテラル型で、値がそれ以外になり得ないことを型で表している。
export interface BrowserInfo {
  id: string;
  name: string;
  type: 'extension';
  family: 'chrome';
}

export interface TabInfo {
  id: string;
  title: string | null;
  url: string | null;
}

// 【補足】finalize() 時にタブをどう扱うかの指定。playwright-session.ts の finalize() では
// 'handoff' は何もせずそのまま残し、'deliverable' は制御を解放（release）してタブを残す。
// 指定のないエージェント作成タブは閉じられる。`as const` で読み取り専用タプル型になり、
// 次行の `(typeof X)[number]` で要素の文字列リテラルのユニオン型
// （'handoff' | 'deliverable'）を導出する。Java の enum を配列と型の両方で表す TS の定石。
export const FINALIZE_TAB_STATUSES = ['handoff', 'deliverable'] as const;

export type FinalizeTabStatus = (typeof FINALIZE_TAB_STATUSES)[number];

export interface FinalizeTabDisposition {
  tabId: string;
  status: FinalizeTabStatus;
}

// 【補足】browser.user.openTabs() が返す、ユーザーが開いているタブの情報。
// claimTab() にはこのオブジェクトをそのまま渡す（タイトル/URL の変化検出に使われる）。
export interface BrowserUserTabInfo {
  id: string;
  title: string | null;
  url: string | null;
  lastOpened?: string;
  tabGroup?: string;
}

export interface BrowserHistoryEntry {
  url: string;
  title: string | null;
  dateVisited: string;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

// 【補足】スクリーンショット結果。JPEG 画像（base64）に加えて、元画像サイズ・ビューポート・
// デバイスピクセル比・座標系を同梱し、モデルが画像上の座標を CSS ピクセル座標に正しく
// 対応付けられるようにする（tab.cua.click({x,y}) などで使う）。
export interface ScreenshotEnvelope {
  base64: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  viewport: {
    width: number;
    height: number;
  };
  devicePixelRatio: number;
  coordinateSpace: 'css-pixels';
  /** Document point of the image's top-left pixel. （画像の左上ピクセルに対応するドキュメント上の座標） */
  origin: {
    x: number;
    y: number;
  };
}

export interface LogEntry {
  level: 'debug' | 'info' | 'log' | 'warn' | 'error';
  message: string;
  timestamp: string;
  url?: string;
}

// 【補足】DOM スナップショットのノード参照 ID の形式。例: "e12"（メインフレーム）、
// "f1e3"（iframe 内の要素）。dom_cua.click({ node_id }) の引数検証などに使う。
export const SNAPSHOT_REF_PATTERN = /^(?:f\d{1,9})?e\d{1,9}$/;

// 【補足】DispatchResult はランタイムのディスパッチが返せる値の型。自分自身を参照する
// 再帰的なユニオン型で、JSON シリアライズ可能な値（配列・オブジェクトの入れ子を含む）に限定する。
type JsonPrimitive = string | number | boolean | null;
export type DispatchResult =
  | JsonPrimitive
  | BrowserInfo
  | TabInfo
  | BrowserUserTabInfo
  | BrowserHistoryEntry
  | ScreenshotEnvelope
  | Box
  | DispatchResult[]
  | { readonly [key: string]: DispatchResult };

// 【補足】LocatorMatcher は文字列または正規表現（RegExp はそのままでは JSON 化できないため
// { regex, flags } で表す）。LocatorStep は SDK の Locator チェーン（getByRole().filter().nth()
// など）を 1 手順ずつ記録した判別共用体（discriminated union。kind で種類を判別）で、
// src/playwright/locator-operations.ts で Playwright の Locator に組み立て直される。
export type LocatorMatcher = string | { regex: string; flags?: string };
export type LocatorStep =
  | { kind: 'locator'; selector: string }
  | { kind: 'frame'; selector: string }
  | { kind: 'getByRole'; role: string; name?: LocatorMatcher; exact?: boolean }
  | {
      kind: 'getByText' | 'getByLabel' | 'getByPlaceholder';
      text: LocatorMatcher;
      exact?: boolean;
    }
  | { kind: 'getByTestId'; testId: string }
  | {
      kind: 'filter';
      hasText?: LocatorMatcher;
      hasNotText?: LocatorMatcher;
      has?: LocatorStep[];
      hasNot?: LocatorStep[];
      visible?: boolean;
    }
  | { kind: 'first' | 'last' }
  | { kind: 'nth'; index: number }
  | { kind: 'and' | 'or'; steps: LocatorStep[] };
// 【補足】selectOption の選択肢指定。文字列、または index / label / value のうち
// 少なくとも 1 つを必須とするオブジェクト（3 通りのユニオンでその制約を型で表現している）。
export type BrowserSelectOption =
  | string
  | (
      | { index: number; label?: string; value?: string }
      | { index?: number; label: string; value?: string }
      | { index?: number; label?: string; value: string }
    );
