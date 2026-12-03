/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';

// 【補足】このファイルの役割: ユーザー入力が `/help` や `?help` のようなスラッシュコマンドかどうかを判定し、
// コマンド名部分（トークン）を取り出す。`/etc/hosts を読んで` のようにパスで始まる通常の質問を
// コマンドと誤認しないための判定が中心。
// 主な呼び出し元: ui/hooks/slashCommandProcessor.ts、ui/AppContainer.tsx、nonInteractiveCliCommands.ts。

// 【補足】コマンド名として許可する文字（英数字・コロン・アンダースコア・ハイフン）。例: `skills:list`。
const COMMAND_NAME_RE = /^[a-zA-Z0-9:_-]+$/;

/**
 * Given the text after the leading command prefix, returns the command-name
 * token, or null when the input is not a plausible command name — a nested path
 * (`a/b`), an unsupported character set, or an existing absolute path
 * (`/etc/hosts`), all of which are ordinary prompt text that must reach the
 * model untouched.
 */
// コマンドの接頭辞に続くテキストからコマンド名のトークンを返す。
// 入れ子のパス（`a/b`）、未対応の文字、既存の絶対パス（`/etc/hosts`）なら null を返す。
// これらは通常のプロンプトとしてそのままモデルに送る必要がある。
function commandNameFromBody(body: string): string | null {
  const firstToken = body.split(/\s+/)[0] ?? '';
  if (!firstToken || firstToken.includes('/')) {
    return null;
  }

  if (!COMMAND_NAME_RE.test(firstToken)) {
    return null;
  }

  // 【補足】例: `/tmp` のようにルート直下に実在するパスなら、コマンドではなくパス付きの文章とみなす。
  return existsSync(`/${firstToken}`) ? null : firstToken;
}

/**
 * Returns a token that may resolve once command discovery finishes. Unlike the
 * unknown-command extractor, this intentionally does not reject an existing
 * root path or a non-ASCII name: the loaded catalog gets the first chance to
 * resolve the token before path fallback is applied.
 */
// コマンド検出後に解決できる可能性があるトークンを返す。
// 不明なコマンドの抽出処理と異なり、既存のルートパスや非 ASCII の名前も除外しない。
// まず読み込み済みのカタログで解決を試し、次にパスとして扱うため。
export function extractPotentialCommandStyleToken(
  rawQuery: string,
): string | null {
  const trimmed = rawQuery.trim();
  if (!trimmed.startsWith('/') && !trimmed.startsWith('?')) {
    return null;
  }
  // 【補足】`//` や `/*` はコードのコメントを貼り付けた入力とみなし、コマンド扱いしない。
  if (trimmed.startsWith('//') || trimmed.startsWith('/*')) {
    return null;
  }

  const firstToken = trimmed.slice(1).split(/\s+/)[0] ?? '';
  return firstToken && !firstToken.includes('/') ? firstToken : null;
}

/**
 * Extracts the command name from `/`-prefixed input. Used by the
 * unknown-command reporters, which only ever consider `/` a command prefix.
 */
// `/` で始まる入力からコマンド名を取り出す。
// 接頭辞として `/` だけを扱う、不明なコマンドの報告処理向け。
export function extractSlashCommandToken(rawQuery: string): string | null {
  const trimmed = rawQuery.trim();
  return trimmed.startsWith('/') ? commandNameFromBody(trimmed.slice(1)) : null;
}

/**
 * Extracts the command name from `/`- or `?`-prefixed input, matching the
 * dispatch surface of `isCommandStyleUserPromptText`. Used to decide whether an
 * input is worth waiting for the command catalog: `parseSlashCommand` strips the
 * prefix character unconditionally, so `?help` resolves to the same command as
 * `/help`.
 */
// `isCommandStyleUserPromptText` の振り分けと同様に、`/` または `?` で始まる入力からコマンド名を取り出し、カタログの準備を待つべきか判定する。
// `parseSlashCommand` は最初の１文字を無条件に取り除くので、`?help` と `/help` は同じコマンドになる。
export function extractCommandStyleToken(rawQuery: string): string | null {
  const trimmed = rawQuery.trim();
  return trimmed.startsWith('/') || trimmed.startsWith('?')
    ? commandNameFromBody(trimmed.slice(1))
    : null;
}
