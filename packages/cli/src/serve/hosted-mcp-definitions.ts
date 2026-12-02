/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッションの MCP プロファイルで指定される
// 「MCP サーバー定義のピン（pin）」を検証・パースする。ピンはサーバー ID・リビジョン・
// 定義内容のダイジェスト（SHA-256 の 16 進 64 文字）の組で、セッションが使う MCP サーバー定義を
// 特定のバージョンに固定するためのもの。
// 主な呼び出し元: hosted-harness-session/session-open.ts（セッション作成時の mcpServers）、
// hosted-harness-session/configuration-routes.ts（MCP 構成変更ルート）。

// 【補足】MCP サーバー定義のピン。readonly はイミュータブルなフィールド（Java の final 相当）。
// - serverId: サーバー定義の ID
// - serverRevision: 定義のリビジョン番号（1 以上の整数）
// - definitionDigest: 定義内容のハッシュ。定義が差し替えられていないことの確認に使う【推測】
export interface HostedMcpServerPin {
  readonly serverId: string;
  readonly serverRevision: number;
  readonly definitionDigest: string;
}

export function parseHostedMcpServers(
  value: unknown,
): readonly HostedMcpServerPin[] {
  // Saved Sessions retain the original pin format so they can load and detach.
  // 保存済みセッションは元のピン形式を保持しているので、読み込みやデタッチ（切り離し）ができる。
  // 【補足】検証内容: 配列で 1〜32 件、各要素はちょうど 3 キー（definitionDigest, serverId,
  // serverRevision）のみ、serverId は英数字と ._:- の 1〜128 文字、serverRevision は 1 以上の
  // 安全な整数、definitionDigest は小文字 16 進 64 文字、serverId の重複なし。
  // 結果は Object.freeze() で凍結し、呼び出し側で書き換えられないようにする。
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    throw new Error('MCP profile requires 1–32 server definitions.');
  }
  const ids = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error('Invalid MCP definition pin.');
    const pin = entry as Record<string, unknown>;
    if (
      Object.keys(pin).sort().join(',') !==
        'definitionDigest,serverId,serverRevision' ||
      typeof pin['serverId'] !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(pin['serverId']) ||
      !Number.isSafeInteger(pin['serverRevision']) ||
      Number(pin['serverRevision']) < 1 ||
      typeof pin['definitionDigest'] !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(pin['definitionDigest']) ||
      ids.has(pin['serverId'])
    )
      throw new Error('Invalid MCP definition pin.');
    ids.add(pin['serverId']);
    return Object.freeze({
      serverId: pin['serverId'],
      serverRevision: Number(pin['serverRevision']),
      definitionDigest: pin['definitionDigest'],
    });
  });
}
