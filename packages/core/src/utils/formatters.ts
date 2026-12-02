/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 表示・埋め込み用の小さな文字列整形ユーティリティ。
// - formatMemoryUsage(): バイト数を "12.3 MB" のような人が読める表記にする。CLI の /doctor コマンド
//   （packages/cli/src/ui/commands/doctorCommand.ts）、システム情報表示（packages/cli/src/ui/systemInfo.ts）、
//   シェル出力のバイナリ受信表示などから使われる。
// - escapeJsonTagCharacters(): JSON 文字列中の < > & を \u003c 等の Unicode エスケープにする。LLM に渡す擬似 XML タグ
//   内へ JSON を埋め込む箇所（packages/core/src/tools/tool-search.ts、packages/core/src/goals/goal-continuation-prompt.ts、
//   packages/core/src/agents/team/TeamManager.ts）や、HTML テンプレート（insight の TemplateRenderer.ts）で使われる。

// 【補足】2 進接頭辞（1 KB = 1024 バイト）を使う。
const BYTES_PER_KB = 1024;
const BYTES_PER_MB = BYTES_PER_KB * 1024;
const BYTES_PER_GB = BYTES_PER_MB * 1024;

/** The value as it will actually be printed, so the unit can be picked from it. （実際に表示される値（丸め後の値）。これを基に単位を選べるようにする） */
const roundedTo = (value: number, digits: number): number =>
  Number(value.toFixed(digits));

/**
 * Renders a byte count with a human-readable unit. This is the one
 * implementation: `packages/cli/src/ui/utils/formatters.ts` and
 * `packages/cli/src/serve/env-snapshot.ts` re-use it instead of keeping their
 * own copies, so the same byte count cannot format differently depending on
 * which code path prints it.
 *
 * 日本語
 * バイト数を人が読める単位付きで表示用文字列にする。これが唯一の実装であり、
 * `packages/cli/src/ui/utils/formatters.ts` と `packages/cli/src/serve/env-snapshot.ts` は
 * 独自のコピーを持たずにこれを再利用する。そのため、同じバイト数がどのコード経路で表示されるかによって
 * 異なる書式になることはない。
 * 【補足】KB/MB は小数 1 桁、GB は小数 2 桁で表示する。1 KB 未満でも "0.5 KB" のように KB で表示する
 * （バイト単位の表記は無い）。
 */
export const formatMemoryUsage = (bytes: number): string => {
  // The unit is chosen from the rounded figure rather than the raw byte
  // count. Rounding to one decimal can carry a value up to the next unit's
  // boundary, and testing the raw count then kept the smaller label: 1048575
  // is under a megabyte, so it took the KB branch and printed "1024.0 KB" --
  // a megabyte-sized number wearing a kilobyte label. The same happened one
  // byte below a gigabyte, which printed "1024.0 MB".
  //
  // 日本語
  // 単位は生のバイト数ではなく、丸めた後の数値から選ぶ。小数 1 桁への丸めで値が次の単位の境界まで
  // 繰り上がることがあり、生のバイト数で判定すると小さい方の単位ラベルのままになっていた。
  // 1048575 は 1 MB 未満なので KB の分岐に入り、"1024.0 KB" と表示されてしまう――
  // メガバイト相当の数値にキロバイトのラベルが付いた状態である。1 GB の 1 バイト手前でも同様に
  // "1024.0 MB" と表示されていた。
  if (roundedTo(bytes / BYTES_PER_KB, 1) < 1024) {
    return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`;
  }
  if (roundedTo(bytes / BYTES_PER_MB, 1) < 1024) {
    return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
  }
  return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`;
};

// 【補足】置換対象文字 → JSON の Unicode エスケープ表記の対応表。`Record<string, string>` は
// キー・値ともに string のオブジェクト型（Java の Map<String, String> に近いが、実体は普通のオブジェクト）。
const JSON_TAG_CHARACTER_ESCAPES: Record<string, string> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
};

/**
 * Escapes JSON tag boundary characters before embedding stringified data in a
 * pseudo-XML, HTML, or script envelope. The escaped JSON parses back to the
 * same value while preventing untrusted strings from closing surrounding tags.
 *
 * 日本語
 * 文字列化したデータを擬似 XML・HTML・script のエンベロープ（外枠のタグ）に埋め込む前に、
 * JSON 中のタグ境界文字をエスケープする。エスケープ後の JSON をパースすると元と同じ値に戻るが、
 * 信頼できない文字列が周囲のタグを閉じてしまうことは防げる。
 * 【補足】例: ツール説明に "</function>" が含まれていても "\u003c/function\u003e" になるため、
 * LLM へのプロンプト上でタグ構造が壊れたり、プロンプトインジェクションに悪用されたりしない。
 * `\u003c` は JSON の文字列リテラル内でのみ有効な表記なので、入力は JSON 文字列（またはその一部）を想定する。
 */
export const escapeJsonTagCharacters = (json: string): string =>
  json.replace(/[<>&]/g, (character) => JSON_TAG_CHARACTER_ESCAPES[character]);
