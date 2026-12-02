/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared `writeStderrLine` helper for `bridge.ts` + `bridgeClient.ts`.
 *
 * Originally inlined per-file to keep the
 * modules free of any reverse import on `cli/src/utils/stdioHelpers.ts`.
 * Both consumers now live in the
 * **same** `@qwen-code/acp-bridge` package — the cross-package
 * justification no longer applies, and a future behavior change
 * (timestamp prefix, log level, structured field) would require
 * touching two identical copies. Extracted here so both `bridge.ts`
 * and `bridgeClient.ts` import from a single source of truth.
 *
 * Not part of the package's public API — `internal/` subpath is
 * excluded from `exports` in `package.json`. `spawnChannel.ts`
 * deliberately does NOT consume this (its stderr writes carry their
 * own `[serve pid=… cwd=…]` line prefix and use raw
 * `process.stderr.write` for that reason).
 *
 * Byte-identical to the original `cli/src/utils/stdioHelpers.ts`
 * implementation.
 *
 * 日本語
 * `bridge.ts` と `bridgeClient.ts` で共有する `writeStderrLine` ヘルパー。
 *
 * もともとは、`cli/src/utils/stdioHelpers.ts` への逆方向の import を持たないよう、各ファイルに
 * インラインで書かれていた。両方の利用者が今では **同じ** `@qwen-code/acp-bridge` パッケージに
 * あるため、パッケージをまたぐという理由はもう当てはまらない。また将来の挙動変更（タイムスタンプの
 * 接頭辞、ログレベル、構造化フィールド）で同一のコピー 2 つを直す必要が生じる。そこで、
 * `bridge.ts` と `bridgeClient.ts` が単一の情報源（single source of truth）から import できるよう
 * ここに切り出した。
 *
 * パッケージの公開 API ではない — `internal/` サブパスは `package.json` の `exports` から
 * 除外されている。`spawnChannel.ts` は意図的にこれを使わない（その stderr 出力は独自の
 * `[serve pid=… cwd=…]` という行頭接頭辞を持ち、そのために生の `process.stderr.write` を使う）。
 *
 * 元の `cli/src/utils/stdioHelpers.ts` の実装とバイト単位で同一。
 *
 * 【注意: 実装との差異】現在 `bridge.ts` はこの関数を import していない。実際の利用者は
 * bridgeClient.ts、channel-harness.ts、channel-startup.ts、session-control-plane.ts、
 * sessionArtifacts.ts（`bridge.ts` の処理がこれらのファイルに分割された結果と思われる【推測】）。
 * 【補足】処理内容: メッセージが改行で終わっていなければ `\n` を補って stderr に書き出す。
 * 診断ログを stderr に出すのは、stdout を機械可読な出力と混ぜないためと思われる【推測】。
 */
export function writeStderrLine(message: string): void {
  process.stderr.write(message.endsWith('\n') ? message : `${message}\n`);
}
