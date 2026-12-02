/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Body fields accepted by `POST /session/:id/load` and
 * `POST /session/:id/resume`. The restore handler parses exactly these
 * fields — resume skips the load-only ones — and the REST documentation
 * contract test verifies the public OpenAPI schemas against this list, so a
 * drift between the implementation and the published contract fails CI.
 *
 * 日本語
 * `POST /session/:id/load` と `POST /session/:id/resume` が受け付けるボディのフィールド一覧。
 * 復元（restore）ハンドラはまさにこれらのフィールドだけを解析する（resume は load 専用のものを読み飛ばす）。
 * また REST ドキュメントの契約テストが公開 OpenAPI スキーマをこの一覧と照合するので、
 * 実装と公開された契約（contract）の間にずれが生じると CI が失敗する。
 */

// 【補足】このファイルの役割: セッション復元 API（load / resume）の「受け付けるボディフィールド名」を
// 単一の定義元（single source of truth）として持つ定数モジュール。
// 主な参照元: packages/cli/src/serve/rest-integration-docs-contract.test.ts
// （OpenAPI の requestBody プロパティ名とこの配列を toEqual で比較する）。
// 実行時ロジックは持たず、配列の定義のみ。
// 【推測】復元ハンドラ本体（packages/cli/src/serve/routes/session.ts / server/session-restore.ts）は
// この定数を import せず独自に各フィールドを解析しているため、実装との一致は上記契約テストで担保している。

/** Fields shared by both restore actions. （load / resume 両方で共通のフィールド） */
// 【補足】`as const` を付けると配列が readonly のタプル型になり、要素型も
// 'approvalMode' | 'cwd' | ... という文字列リテラルのユニオン型として推論される
// （Java の enum に近い使い方ができる。付けないと単なる string[] になる）。
export const RESTORE_SHARED_REQUEST_FIELDS = [
  'approvalMode',
  'cwd',
  'sourceId',
  'sourceType',
] as const;

/**
 * Load-only fields. Load replays history; resume restores the full journal,
 * so resume neither uses nor validates them.
 *
 * 日本語
 * load 専用のフィールド。load は履歴を再生（replay）し、resume はジャーナル全体を復元するため、
 * resume ではこれらを使わず、検証もしない。
 */
export const RESTORE_LOAD_ONLY_REQUEST_FIELDS = [
  'compactedReplayMode',
  'historyPageSize',
  'liveReplayMode',
] as const;

/** Accepted body fields of `POST /session/:id/load`, sorted. （`POST /session/:id/load` が受け付けるフィールド。ソート済み） */
// 【補足】スプレッド構文 `...` で 2 つの配列を連結してからソートする。テスト側の比較を
// 順序に依存させないため、ここで並び順を確定させている。
export const RESTORE_LOAD_REQUEST_FIELDS: readonly string[] = [
  ...RESTORE_SHARED_REQUEST_FIELDS,
  ...RESTORE_LOAD_ONLY_REQUEST_FIELDS,
].sort();

/** Accepted body fields of `POST /session/:id/resume`, sorted. （`POST /session/:id/resume` が受け付けるフィールド。ソート済み） */
export const RESTORE_RESUME_REQUEST_FIELDS: readonly string[] = [
  ...RESTORE_SHARED_REQUEST_FIELDS,
].sort();
