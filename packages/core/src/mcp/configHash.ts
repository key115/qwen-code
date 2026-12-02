/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import type { MCPServerConfig } from '../config/config.js';

/**
 * Top-level fields excluded from the approval hash: pure provenance / cosmetic
 * metadata that does not change what the server executes or connects to.
 * Editing these must NOT send an approved project-scoped server back to
 * `pending` — only behavioral changes (command/args/env/url/headers/...) do.
 *
 * 日本語
 * 承認用のハッシュから除外する最上位のフィールドです。出所や表示に関するメタデータで、サーバーが何を実行し、どこに接続するかには影響しません。これらの編集で承認済みのプロジェクト単位のサーバーを `pending` に戻してはいけません。command、args、env、url、headers など、挙動に関わる変更だけが承認を取り消します。
 */
const NON_BEHAVIORAL_FIELDS = new Set<string>([
  'scope', // where the config came from (settings / .mcp.json / extension)（設定の出所です（設定ファイル、.mcp.json、拡張機能）。）
  'extensionName', // owning extension — provenance only（所有する拡張機能です。出所を示すためだけに使います。）
  'description', // cosmetic label shown in listings（一覧に表示する見た目上のラベルです。）
]);

/**
 * Stable, canonical hash of an MCP server config used to bind a user's approval
 * decision to the exact configuration they reviewed. If a project-scoped
 * `.mcp.json` server is later edited, its hash changes and the server returns to
 * `pending` approval (see issue #4615).
 *
 * Object keys are sorted recursively so `{a:1,b:2}` and `{b:2,a:1}` hash the
 * same; array order is preserved (e.g. `args` order is behavioral). Provenance
 * and cosmetic fields are stripped at the TOP level only — a user-defined nested
 * key that happens to be named e.g. `description` inside `env`/`headers` is
 * still hashed.
 *
 * Claude Code truncates similar hashes for reload detection, where collisions
 * are harmless. Approval binding is security-sensitive, so keep the full digest.
 *
 * 日本語
 * MCP サーバー設定の安定した正規ハッシュです。ユーザーの承認を、確認した設定そのものに紐付けます。後でプロジェクト単位の `.mcp.json` のサーバーを編集すると、ハッシュが変わり、承認待ちの `pending` に戻ります（#4615 を参照）。
 * オブジェクトのキーは再帰的にソートするため、`{a:1,b:2}` と `{b:2,a:1}` は同じハッシュになります。配列の順序は維持します。たとえば `args` の順序は挙動に影響します。出所や表示用のフィールドの除外は最上位だけに適用し、`env` や `headers` の下にユーザーが `description` という名前のキーを作った場合もハッシュに含めます。
 * Claude Code は、衝突しても問題のない再読み込み検出用のハッシュを短縮します。承認との紐付けは安全性に関わるため、ここではダイジェスト全体を使います。
 */
export function hashMcpServerConfig(config: MCPServerConfig): string {
  const behavioral: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (!NON_BEHAVIORAL_FIELDS.has(key)) {
      behavioral[key] = value;
    }
  }

  const stable = JSON.stringify(behavioral, (_key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(obj).sort()) {
        sorted[k] = obj[k];
      }
      return sorted;
    }
    return value;
  });

  return crypto.createHash('sha256').update(stable).digest('hex');
}
