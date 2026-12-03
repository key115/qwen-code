/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * MCP qualified-name primitives: `mcp__{server}__{tool}`.
 *
 * A leaf module on purpose. The tool-name constants need these to classify a
 * name, and so does the MCP tool implementation — having the constants reach
 * into the implementation made every importer of a tool name pull the whole MCP
 * client with it.
 *
 * 日本語
 * MCP の修飾名（qualified name）`mcp__{server}__{tool}` を扱う基本関数群。
 *
 * 意図的に依存の末端（leaf）モジュールにしている。ツール名定数側は名前の分類のためにこれらを必要とし、
 * MCP ツール実装側も同様に必要とする。以前は定数側が実装側を参照していたため、
 * ツール名を import するだけのモジュールすべてが MCP クライアント全体を巻き込んで読み込んでいた。
 * 【補足】例: サーバー "github" のツール "create_issue" は "mcp__github__create_issue" という名前でモデルに見せる。
 */

// 【補足】このファイルの役割: MCP ツール名の組み立て・正規化・分解を行う依存の少ない共通関数群。
// 主な利用者: mcp-tool.ts（ツール登録時の名前生成）、permissions/settings/permissionsLoader.ts（権限ルールの正規化）、
// ツール名定数モジュール（名前が MCP ツールかどうかの判定）。
import { createHash } from 'node:crypto';

export const MCP_TOOL_PREFIX = 'mcp__';

/** Separator between the server and tool segments of a qualified name. （修飾名のサーバー部分とツール部分を区切るセパレーター） */
export const MCP_QUALIFIED_NAME_SEPARATOR = '__';

/** Whether `name` is an MCP qualified name. （`name` が MCP の修飾名かどうか） */
export function isMcpToolName(name: string): boolean {
  return name.startsWith(MCP_TOOL_PREFIX);
}

/**
 * Normalize one segment (a server or tool name) for use inside a qualified
 * name: anything outside `[a-zA-Z0-9_-]` becomes `_`, runs of `_` collapse, and
 * leading and trailing `_` are dropped — so a segment can never introduce a
 * false `__` delimiter when joined. Non-ASCII names also carry a stable hash
 * of the original segment: otherwise different Chinese names collapse to the
 * same (possibly empty) slug. ASCII names keep their existing spelling.
 *
 * 日本語
 * 修飾名の中で使うために 1 つのセグメント（サーバー名またはツール名）を正規化する。
 * `[a-zA-Z0-9_-]` 以外の文字は `_` になり、連続する `_` は 1 つにまとめ、先頭と末尾の `_` は取り除く。
 * これにより、連結したときにセグメントが偽の `__` 区切りを持ち込むことはない。
 * 非 ASCII の名前には元のセグメントの安定したハッシュも付ける。そうしないと、
 * 異なる中国語の名前が同じ（空かもしれない）スラッグに潰れてしまう。ASCII の名前は従来の綴りのまま。
 * 【補足】例: "my server" → "my_server"、"文件" → "u_<sha256 先頭 12 桁>"（スラッグが空なので "u" を使う）。
 */
export function normalizeMcpSegment(segment: string): string {
  const slug = segment
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  if (!/[^\p{ASCII}]/u.test(segment)) return slug;

  // A pure mapping keeps IDs stable across discovery order and reconnects.
  //
  // 日本語
  // 純粋な写像（入力だけで結果が決まる）にしておくことで、検出順や再接続に関係なく ID が安定する。
  const hash = createHash('sha256').update(segment).digest('hex').slice(0, 12);
  return `${slug || 'u'}_${hash}`;
}

// 【補足】権限ルール（例: "mcp__文件服务__*"）を、実際のツール名と同じ正規化にそろえる。
// そうしないと非 ASCII のサーバー名を含むルールが正規化後のツール名と一致しない。
// ワイルドカード `*` のセグメントは正規化せずそのまま残す。ASCII だけの名前は変換不要なので素通し。
// 呼び出し元: packages/harness/core/src/permissions/settings/permissionsLoader.ts, startup-rules.ts。
/** Apply the same identity mapping to user-authored MCP permission rules. （ユーザーが書いた MCP 権限ルールにも同じ識別子の写像を適用する） */
export function normalizeMcpRuleName(name: string): string {
  if (!isMcpToolName(name) || !/[^\p{ASCII}]/u.test(name)) return name;
  const raw = name.slice(MCP_TOOL_PREFIX.length);
  const separator = raw.indexOf(MCP_QUALIFIED_NAME_SEPARATOR);
  const parts =
    separator < 0
      ? [raw]
      : [
          raw.slice(0, separator),
          raw.slice(separator + MCP_QUALIFIED_NAME_SEPARATOR.length),
        ];
  return `${MCP_TOOL_PREFIX}${parts
    .map((part) => (part === '*' ? part : normalizeMcpSegment(part)))
    .join(MCP_QUALIFIED_NAME_SEPARATOR)}`;
}

/**
 * Split a qualified name back into its parts. Returns an empty object when the
 * name is not an MCP name or either segment is missing.
 *
 * 日本語
 * 修飾名を元のパーツに分解する。MCP の名前でない場合や、どちらかのセグメントが欠けている場合は空オブジェクトを返す。
 * 【補足】最初の `__` で分割するので、ツール名側に `__` が含まれていてもそのままツール名に残る。
 * 戻り値の型 `{ serverName?: string; toolName?: string }` は名前のない型（匿名オブジェクト型）で、Java の小さな DTO に相当する。
 */
export function parseMcpToolName(name: string): {
  serverName?: string;
  toolName?: string;
} {
  if (!isMcpToolName(name)) {
    return {};
  }
  const withoutPrefix = name.slice(MCP_TOOL_PREFIX.length);
  const sepIdx = withoutPrefix.indexOf(MCP_QUALIFIED_NAME_SEPARATOR);
  if (sepIdx <= 0) {
    return {};
  }
  const serverName = withoutPrefix.slice(0, sepIdx);
  const toolName = withoutPrefix.slice(
    sepIdx + MCP_QUALIFIED_NAME_SEPARATOR.length,
  );
  if (!serverName || !toolName) {
    return {};
  }
  return { serverName, toolName };
}
