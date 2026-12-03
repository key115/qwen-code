/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「Managed 拡張パッケージ（Managed extension package）」の
// 準備（prepare）API で SDK とデーモン（`qwen serve`）がやり取りする型を定義する。
// - DaemonClient.prepareManagedPackage() が
//   POST /workspace/extensions/managed-packages/prepare に送る要求と、返ってくる結果の型。
// - 外部の拡張ソース（Git リポジトリ等）を、プラットフォーム別にコンパイルした
//   配布用アーカイブにまとめる処理の入出力を表す。
// - index.ts から SDK の公開型として再エクスポートされる。
// 実行時コードは無く、型のみ（Java でいう DTO インターフェースに相当）。

// 【補足】パッケージのマニフェスト（中身の目録）。
// `schemaVersion: 1` のように型として数値リテラルを書くと「値が 1 のときだけ許す」
// リテラル型になる（Java には無い仕組み）。将来の形式変更を検出するための版番号。
export interface ManagedPackageManifest {
  schemaVersion: 1;
  compilerVersion: 1;
  name: string;
  version: string;
  // 【補足】対象プラットフォーム。'linux' | 'darwin' は文字列リテラルのユニオン型で、
  // Java の enum に近い役割を持つ。arch の 'any' はアーキテクチャ非依存を表す。
  target: { platform: 'linux' | 'darwin'; arch: 'arm64' | 'x64' | 'any' };
  // 【補足】パッケージに含まれる構成要素の種類（スキル、スラッシュコマンド、サブエージェント、
  // コンテキストファイル、MCP サーバー設定、フック、設定値）。
  components: Array<
    'skills' | 'commands' | 'agents' | 'context' | 'mcp' | 'hooks' | 'settings'
  >;
  sourceType?: string;
  sourceRevision?: string;
}
// 【補足】準備要求（リクエストボディ）。source は取得元（リポジトリ URL 等）、ref は
// ブランチ/タグ/コミット（省略可）。
export interface ManagedPackagePreparationRequest {
  source: string;
  ref?: string;
  target: ManagedPackageManifest['target'];
  // 【補足】`true` 固定のリテラル型。外部コードを取得・ビルドすることへの利用者の同意を
  // 型レベルで必須にしており、false や省略はコンパイルエラーになる。
  consent: true;
}
// 【補足】準備結果（レスポンス）。packageDigest はアーカイブ内容のハッシュ（改ざん検知・
// 同一性確認用）、archiveUrl は DaemonClient.readPreparedManagedPackage() で
// アーカイブ本体をダウンロードするためのデーモン上の相対パス。
export interface ManagedPackagePreparation {
  packageDigest: string;
  manifest: ManagedPackageManifest;
  sourceRevision: string;
  archiveUrl: string;
}
