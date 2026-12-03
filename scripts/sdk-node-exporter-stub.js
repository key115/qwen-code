/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared logic for the esbuild plugin that stubs the OTLP exporter packages
 * `@opentelemetry/sdk-node` eagerly require()s for env-based auto-configuration
 * (issue #7264). Extracted from esbuild.config.js so the resolve decision — the
 * security-critical part that keeps both protocol chains out of the sdk-impl
 * static closure — is unit-testable without running a full bundle.
 *
 * 日本語
 * `@opentelemetry/sdk-node` が環境変数ベースの自動設定のために即時に require() してしまう
 * OTLP エクスポーター系パッケージを、esbuild プラグインでスタブ（ダミー）に差し替えるための
 * 共通ロジック（issue #7264）。esbuild.config.js から切り出したのは、セキュリティ上重要な
 * 「解決（resolve）の判定」— 両プロトコル系統（grpc/http）を sdk-impl の静的依存閉包に
 * 含めないための部分 — を、バンドル全体を走らせずに単体テストできるようにするため。
 * 【補足】呼び出し元: esbuild.config.js の 'sdk-node-exporter-stub' プラグイン（onResolve）。
 * テストは scripts/tests/sdk-node-exporter-stub.test.js。スタブにしないと、使わない
 * エクスポーター（@grpc/grpc-js や protobufjs など）がバンドルに丸ごと入り、サイズや起動時間が増える。
 */

// Exporter packages sdk-node eagerly require()s: the three OTLP signals across
// grpc/http/proto transports, plus zipkin and prometheus. From sdk-node 0.221
// on, the env auto-configuration helpers were extracted into
// `@opentelemetry/configuration`, `@opentelemetry/otlp-exporter-base`, and
// `@opentelemetry/otlp-grpc-exporter-base`, which sdk-node's utils/start
// modules now require eagerly; the grpc one pulls @grpc/grpc-js and
// protobufjs, so all three need the same stub treatment.
//
// 日本語
// sdk-node が即時に require() するエクスポーターパッケージ: 3 種類の OTLP シグナル
// （trace / logs / metrics）× grpc/http/proto の各トランスポート、加えて zipkin と prometheus。
// sdk-node 0.221 以降、環境変数による自動設定ヘルパーが `@opentelemetry/configuration`、
// `@opentelemetry/otlp-exporter-base`、`@opentelemetry/otlp-grpc-exporter-base` に切り出され、
// sdk-node の utils/start モジュールがそれらを即時に require するようになった。grpc 版は
// @grpc/grpc-js と protobufjs を引き込むため、3 つとも同じスタブ扱いが必要。
// 【補足】パッケージ名に完全一致（^...$）する正規表現を、配列を '|' で連結して組み立てている。
export const SDK_NODE_STUBBED_EXPORTERS = new RegExp(
  '^@opentelemetry/(' +
    [
      'exporter-trace-otlp-(grpc|http|proto)',
      'exporter-logs-otlp-(grpc|http|proto)',
      'exporter-metrics-otlp-(grpc|http|proto)',
      'exporter-zipkin',
      'exporter-prometheus',
      'configuration',
      'otlp-exporter-base',
      'otlp-grpc-exporter-base',
    ].join('|') +
    ')$',
);

/**
 * Decide whether an esbuild import should resolve to the loud stub.
 *
 * True only when a stubbed exporter package is imported *by sdk-node itself* —
 * our own protocol modules keep resolving the real packages. The importer path
 * is normalized to forward slashes so the match holds on Windows (where esbuild
 * emits backslash-separated paths) as well as POSIX.
 *
 * 日本語
 * esbuild の import を「失敗時に大声で知らせる（loud）スタブ」へ解決すべきかを判定する。
 * スタブ対象のパッケージが *sdk-node 自身から* import された場合だけ true。自前の
 * プロトコルモジュールからの import は引き続き本物のパッケージに解決される。
 * import 元（importer）のパスはスラッシュ区切りに正規化するので、Windows（esbuild が
 * バックスラッシュ区切りのパスを渡す）でも POSIX でも同じように一致判定できる。
 * 【補足】importPath = import される側のモジュール名、importer = import している側のファイルパス。
 * importer が空・非文字列（エントリポイント等）の場合は差し替えない。
 */
export function isStubbedSdkNodeExporterImport(importPath, importer) {
  if (!SDK_NODE_STUBBED_EXPORTERS.test(importPath)) return false;
  if (typeof importer !== 'string' || importer.length === 0) return false;
  const normalizedImporter = importer.replace(/\\/g, '/');
  return normalizedImporter.includes('@opentelemetry/sdk-node');
}
