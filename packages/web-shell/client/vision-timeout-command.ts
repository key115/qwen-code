/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Mirrors the CLI's `/model --vision --timeout` parsing: Web Shell handles
// `/model --vision` on the client and writes the settings itself.
// CLI の `/model --vision --timeout` の解析と同じ挙動にする。Web Shell は `/model --vision` を
// クライアント側で処理し、設定も自分で書き込むため。
//
// 【補足】このファイルの役割: Web Shell のスラッシュコマンド `/model --vision [--timeout 値] [モデル]`
// （画像を扱うビジョンモデルとその応答タイムアウトの設定）の引数解析。App.tsx から呼ばれ、
// 単体テストは vision-timeout-command.test.ts。
// 正規表現 TIMEOUT_FLAG: 行頭か空白の後の `--timeout` を探し、続けて `--` 以外で始まる値があれば
// キャプチャ 1 に取る（`--timeout=...` 形式は値を取らず、マッチした部分だけ除去される）。
const TIMEOUT_FLAG = /(?:^|\s)--timeout(?=[=\s]|$)(?:\s+(?!--)(\S+))?/;

/**
 * Splits `--timeout <value>` out of a `/model --vision` argument string in any
 * position. A flag without a value yields `timeout: ''`. Reject remaining
 * options before they can be used as the vision model selector.
 *
 * 日本語
 * `/model --vision` の引数文字列から、位置を問わず `--timeout <値>` を切り出す。値の無いフラグは
 * `timeout: ''` になる。残ったオプションは、ビジョンモデルの指定として使われる前に拒否する。
 * 【補足】戻り値のパターン:
 *   - `--vision` で始まらない（通常の /model）: そのまま返す。ただし `--timeout` があり先頭が `--` なら
 *     invalidOption='--timeout'（--vision 以外では使えないため）。
 *   - `--vision` の後に未知の `--xxx` が残る: invalidOption にそれを入れる。
 *   - 正常: timeout を除いた modelArg と timeout 値。
 *   例: `--vision --timeout 60 qwen-vl` → { modelArg: '--vision  qwen-vl'（trim 済み）, timeout: '60' }
 */
export function extractVisionTimeout(modelArg: string): {
  modelArg: string;
  timeout?: string;
  invalidOption?: string;
} {
  const match = TIMEOUT_FLAG.exec(modelArg);
  const remaining = match ? modelArg.replace(match[0], ' ').trim() : modelArg;
  if (!/^--vision(?:\s|$)/.test(remaining)) {
    return match && modelArg.startsWith('--')
      ? { modelArg, invalidOption: '--timeout' }
      : { modelArg };
  }
  const invalidOption = /\s(--\S*)/.exec(remaining)?.[1];
  if (invalidOption) return { modelArg, invalidOption };
  return match
    ? { modelArg: remaining, timeout: match[1] ?? '' }
    : { modelArg };
}

/** `60`, `60s` → seconds, `90000ms` → milliseconds; invalid → undefined. （`60`・`60s` は秒、`90000ms` はミリ秒として解釈し、ミリ秒で返す。不正なら undefined） */
// 【補足】上限 2_147_483_647 は setTimeout が受け付ける最大値（32 ビット符号付き整数）。
// これを超えると setTimeout が即時発火してしまうため範囲外として扱う。
export function parseVisionTimeoutMs(value: string): number | undefined {
  const match = /^(\d+)(s|ms)?$/.exec(value);
  if (!match) return undefined;
  const timeoutMs = Number(match[1]) * (match[2] === 'ms' ? 1 : 1000);
  return timeoutMs > 0 && timeoutMs <= 2_147_483_647 ? timeoutMs : undefined;
}
