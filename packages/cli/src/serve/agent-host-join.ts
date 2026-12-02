/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The one-line join link a coordinator hands out under Agent → Runtime:
 * `<coordinator URL>/join/<workspace id>`.
 *
 * It only ever travels to `qwen serve --join`; nothing serves that path. The
 * single-use enrollment token travels separately in
 * QWEN_AGENT_HOST_ENROLLMENT_TOKEN so it is not exposed in process argv.
 *
 * 日本語
 * コーディネーターが「Agent → Runtime」画面で配布する 1 行の参加（join）リンク:
 * `<コーディネーター URL>/join/<ワークスペース ID>`。
 *
 * このリンクは `qwen serve --join` に渡されるだけで、そのパスを実際に提供するサーバーは無い。
 * 1 回限りの登録トークン（enrollment token）は環境変数 QWEN_AGENT_HOST_ENROLLMENT_TOKEN で
 * 別途渡されるため、プロセスの argv（`ps` 等で他ユーザーから見える）に露出しない。
 *
 * 【補足】このファイルの役割: `--join` リンクを解析・検証し、コーディネーターのベース URL と
 * ワークスペース ID に分解する。呼び出し元は packages/cli/src/commands/serve.ts と
 * packages/cli/src/commands/agents/join.ts の parseJoinLink()。
 */
export interface AgentHostJoinTarget {
  serverUrl: string;
  workspaceId: string;
}

const SEGMENT = /^[A-Za-z0-9_-]{1,256}$/;

export function parseJoinLink(link: string): AgentHostJoinTarget {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    throw new Error('--join expects the link shown by the coordinator.');
  }
  // 【補足】検証手順:
  // 1. パス中で最後に現れる `/join/` を探し、その後ろを `/` で分割して先頭をワークスペース ID とする
  //    （lastIndexOf なので、コーディネーターがサブパス配下に置かれていても動く）。
  // 2. http/https 以外、ユーザー情報（user:pass@）、クエリ、フラグメント、ID の後ろの余分なセグメント、
  //    ID の文字種・長さ違反（SEGMENT 正規表現）のいずれかがあれば拒否する。
  // 3. `/join/` より前のパス（末尾スラッシュ除去）と origin を連結したものをサーバー URL として返す。
  const marker = url.pathname.lastIndexOf('/join/');
  const [workspaceId, ...rest] =
    marker >= 0 ? url.pathname.slice(marker + '/join/'.length).split('/') : [];
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !workspaceId ||
    rest.some(Boolean) ||
    !SEGMENT.test(workspaceId)
  ) {
    throw new Error(
      '--join expects a link like https://host:4170/join/<workspace>.',
    );
  }
  const base = url.pathname.slice(0, marker).replace(/\/+$/, '');
  return {
    serverUrl: `${url.origin}${base}`,
    workspaceId,
  };
}
