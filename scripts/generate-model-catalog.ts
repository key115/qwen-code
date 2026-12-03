/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Refreshes the bundled models.dev snapshot that ships with the CLI as the
 * offline floor for model context windows, output limits, and modalities.
 *
 * Usage: npm run generate:model-catalog [-- <url-or-path-to-api.json>]
 *
 * The runtime refresh (`packages/core/src/models/model-catalog-refresh.ts`)
 * applies the same projection to whatever it downloads, so the committed
 * file and the per-user cache always share one shape.
 *
 * 日本語
 * CLI に同梱している models.dev のスナップショットを更新する。これはモデルのコンテキスト
 * ウィンドウ（context window）、出力上限、モダリティ（入出力の種類: テキスト/画像など）の
 * 「オフライン時の最低保証値（offline floor）」として使われる。
 *
 * 使い方: npm run generate:model-catalog [-- <api.json の URL またはパス>]
 *
 * 実行時の更新処理（`packages/core/src/models/model-catalog-refresh.ts`）も、ダウンロードした
 * データに同じ射影（projection: 必要なフィールドだけを抜き出す変換）を適用する。そのため
 * コミット済みファイルとユーザーごとのキャッシュは常に同じ形になる。
 *
 * 【補足】このファイルの役割: 出力先は packages/core/src/models/generated/model-registry.json。
 * 流れ: (1) 入力（既定は MODELS_DEV_URL）を取得 → (2) 欠落チェック → (3) trimModelsDevCatalog で
 * 必要な情報だけに縮小 → (4) 空でないこと・サイズ上限を確認 → (5) JSON として書き出す。
 * 異常時は例外で終了し、既存のスナップショットを壊さない。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertCatalogPayloadComplete,
  MODELS_DEV_URL,
  trimModelsDevCatalog,
  type ModelsDevApi,
} from '../packages/core/src/models/model-catalog-refresh.js';

// 【補足】生成 JSON のサイズ上限（200 KiB）。CLI に同梱されるため肥大化を防ぐ。
const MAX_BYTES = 200 * 1024;

const input = process.argv[2] ?? MODELS_DEV_URL;
// The provenance stamped into the committed snapshot must stay meaningful to
// its readers: a local input path is machine-specific, so stamp the
// canonical catalog URL instead — the payload is models.dev data regardless
// of where this machine happened to store it.
//
// 日本語
// コミットされるスナップショットに記録する出所（provenance）は、読む人にとって意味のあるもので
// なければならない。ローカルの入力パスはマシン固有なので、その場合は正規のカタログ URL を
// 記録する。どこに保存されていたかに関係なく、中身は models.dev のデータだから。
const source = /^https?:\/\//.test(input) ? input : MODELS_DEV_URL;

async function fetchApi(url: string): Promise<ModelsDevApi> {
  const response = await fetch(url);
  if (!response.ok) {
    // Release the socket before throwing so the process exits cleanly.
    // 日本語: 例外を投げる前にレスポンス本文を破棄してソケットを解放し、プロセスがきれいに終了できるようにする。
    await response.body?.cancel().catch(() => {});
    throw new Error(`fetching ${url}: HTTP ${response.status}`);
  }
  return (await response.json()) as ModelsDevApi;
}

const api: ModelsDevApi = /^https?:\/\//.test(input)
  ? await fetchApi(input)
  : JSON.parse(fs.readFileSync(input, 'utf8'));

// Same coverage guard the runtime refresh applies: a truncated download or
// a mirror that omits one provider must not replace the committed snapshot.
// 日本語: 実行時の更新処理と同じ網羅性チェック。途中で切れたダウンロードや、一部プロバイダーが
// 欠けたミラーのデータで、コミット済みスナップショットを置き換えてはならない。
assertCatalogPayloadComplete(api);
const catalog = trimModelsDevCatalog(api, new Date().toISOString(), source);
// A 200 that projects to nothing is not a catalog (a renamed upstream field
// or a gateway error body); never overwrite the committed snapshot with it.
// 日本語: HTTP 200 なのに射影結果が空なら、それはカタログではない（上流でフィールド名が変わった、
// あるいはゲートウェイのエラー本文が返った等）。そんなものでスナップショットを上書きしない。
if (Object.keys(catalog.models).length === 0) {
  throw new Error(
    `no catalog entries projected from ${input}; leaving the committed snapshot untouched`,
  );
}
const json = JSON.stringify(catalog, null, 2) + '\n';
const bytes = Buffer.byteLength(json);
if (bytes > MAX_BYTES) {
  throw new Error(
    `Trimmed catalog is ${bytes} bytes, over the ${MAX_BYTES}-byte budget; tighten MODELS_DEV_PROVIDERS or the projection.`,
  );
}

const outputPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../packages/core/src/models/generated/model-registry.json',
);
fs.writeFileSync(outputPath, json);
console.log(
  `Generated model catalog at: ${outputPath} (${Object.keys(catalog.models).length} models, ${bytes} bytes)`,
);
