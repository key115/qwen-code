/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { getMCPServerStatus, MCPServerStatus } from '../tools/mcp-status.js';
import { parseRule, toolMatchesRuleToolName } from './rule-parser.js';

/**
 * Post-discovery existence check for `settings.tools.eager` (#12435).
 *
 * `PermissionManager.initialize()` only shape-checks the allowlist: an entry
 * that parses cleanly is kept even when it names no tool, and because the
 * allowlist demotes every non-exempt tool it does not name, one misspelt
 * dynamic entry (`mcp__githb__create_issue`) silently shrinks the whole eager
 * tool surface. The check cannot run in `initialize()` — MCP tools are
 * discovered afterwards, so anything dynamic would look unmatched — so it runs
 * at the end of a discovery pass instead, when the registry is settled.
 *
 * Matching deliberately mirrors `getToolRegistrationStatus`: the same
 * `toolMatchesRuleToolName` against canonical registered names, so an entry
 * that keeps a tool eager is never reported and a meta-category (`Read`,
 * `Bash`) or alias (`ReadFile`) is never mistaken for a typo. Set membership
 * over instantiated tools would false-positive on both, and would also miss
 * built-ins that are still unwarmed lazy factories.
 *
 * 日本語
 * 検出後に `settings.tools.eager` の各項目が実在するツールを指すか確認します（#12435）。
 * `PermissionManager.initialize()` が確認するのは許可リストの形式だけです。正しく解析できれば、存在しないツール名でも項目が残ります。許可リストにない非例外のツールは遅延登録に移るため、動的な項目を1件入力し間違えるだけで（例 `mcp__githb__create_issue`）、先行登録されるツールの範囲が気付かないうちに狭くなります。`initialize()` の後に MCP ツールを検出するので、そこで確認すると動的なツールはすべて未一致に見えます。そこで、レジストリが確定する検出処理の最後に確認します。
 * 照合は意図的に `getToolRegistrationStatus` と同じにしています。登録された正規名に対して `toolMatchesRuleToolName` を使うため、実際にツールを先行登録する項目は報告せず、上位分類（`Read`、`Bash`）や別名（`ReadFile`）も入力間違いと見なしません。生成済みのツール名集合だけを比較すると両方で誤検出し、まだ初期化されていない遅延ファクトリーの組み込みツールも見落とします。
 */

const MCP_PREFIX = 'mcp__';

/**
 * The generated cua-driver surface is not part of the tool registry at the
 * MCP discovery boundary, so there is no reliable candidate set to check
 * these entries against. Reporting them would be a guaranteed false
 * positive; staying quiet costs one undetected typo.
 *
 * 日本語
 * 自動生成される cua-driver のツール群は、MCP の検出が完了する時点ではツールレジストリに含まれません。これらの設定項目を照合できる確実な候補がなく、警告すると必ず誤検出になります。そのため、入力間違いを1件見落とす可能性があっても警告しません。
 */
const COMPUTER_USE_PREFIX = 'computer_use__';

/**
 * Per-session warn-once ledger. Keyed by `Config` (one per session) so a
 * re-discovery — `/mcp reconnect`, an MCP hot-reload reconcile, a second
 * startup pass — does not repeat a warning the operator has already seen.
 * A `WeakMap` keeps it off the global scope and lets it die with the session.
 *
 * 日本語
 * セッションごとに警告を1度だけ出すための記録です。セッションごとに1つある `Config` をキーにし、`/mcp reconnect`、MCP 設定の再読み込みによる反映、起動時の再検出でも、表示済みの警告は繰り返しません。`WeakMap` にしてグローバルな状態を持たず、セッション終了とともに破棄できるようにします。
 */
const warnedEntriesByConfig = new WeakMap<Config, Set<string>>();

/**
 * The allowlist entries `PermissionManager.initialize()` kept, re-derived with
 * the same shape filter it applies. Entries it dropped are skipped: they are
 * already reported by its own "unusable entries" warning, and reporting them
 * again here would double up on one mistake.
 *
 * 日本語
 * `PermissionManager.initialize()` が残した許可リストの項目を、同じ形式検査でもう一度求めます。そこで除外された項目は「使用できない項目」の警告ですでに報告済みのため、同じ誤りを二重に報告しないように飛ばします。
 */
function keptEagerEntries(config: Config): string[] {
  const entries: string[] = [];
  for (const raw of config.getEagerTools() ?? []) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      continue;
    }
    const rule = parseRule(raw);
    if (rule.invalid) {
      continue;
    }
    entries.push(rule.toolName);
  }
  return entries;
}

/**
 * Whether an entry names a tool on a configured MCP server that is not
 * connected (refused by the client budget, failed handshake, disabled, still
 * connecting). That is an infrastructure outcome, not a spelling mistake, so
 * it must not be reported as "no such tool" — the operator would go fix a
 * config that is already correct. An entry whose server is not configured at
 * all is a typo and stays reportable.
 *
 * Suppression is not remembered in the warn-once ledger, so a later pass —
 * once the server is up — still reports the entry if it turns out to be wrong.
 *
 * 日本語
 * 項目が、設定済みで未接続の MCP サーバーのツール名かを判定します。クライアント側の上限による拒否、ハンドシェイク失敗、無効化、接続処理中などが該当します。入力間違いと区別されるインフラ側の状態なので、「そのツールは存在しない」と報告すると、運用者が正しい設定を直そうとしてしまいます。サーバー自体が未設定の項目は入力間違いとして報告します。
 * 警告を抑えた場合は警告済みの記録に残しません。サーバーが接続された後の再検出で誤りが判明すれば、その時点で報告できます。
 */
function isOnUnconnectedServer(config: Config, entry: string): boolean {
  if (!entry.startsWith(MCP_PREFIX)) {
    return false;
  }
  const serverName = entry.slice(MCP_PREFIX.length).split('__')[0];
  if (serverName === '') {
    return false;
  }
  const servers = config.getMcpServers() ?? {};
  if (!Object.prototype.hasOwnProperty.call(servers, serverName)) {
    return false;
  }
  return getMCPServerStatus(serverName) !== MCPServerStatus.CONNECTED;
}

/**
 * Report every active `tools.eager` entry that matches no registered tool,
 * once per entry per session. Called at the end of an MCP discovery pass;
 * never throws, because a diagnostic must not be able to fail discovery.
 *
 * 日本語
 * 登録済みツールに一致しない有効な `tools.eager` の項目を、セッションごと、項目ごとに1度報告します。MCP の検出処理の最後に呼ばれます。診断処理が検出を失敗させないよう、例外は送出しません。
 */
export function warnOnUnmatchedEagerToolEntries(config: Config): void {
  try {
    if (!config.getPermissionManager()?.isEagerToolAllowListActive()) {
      return;
    }
    const registry = config.getToolRegistry();
    if (!registry) {
      return;
    }
    const entries = keptEagerEntries(config);
    if (entries.length === 0) {
      return;
    }
    // Canonical names, including tools that are still unwarmed factories.
    //
    // 日本語
    // まだ初期化されていないファクトリーのツールも含めた正規名です。
    const registeredNames = registry.getAllToolNames();

    let warned = warnedEntriesByConfig.get(config);
    if (!warned) {
      warned = new Set<string>();
      warnedEntriesByConfig.set(config, warned);
    }

    for (const entry of entries) {
      if (warned.has(entry) || entry.startsWith(COMPUTER_USE_PREFIX)) {
        continue;
      }
      if (isOnUnconnectedServer(config, entry)) {
        continue;
      }
      if (
        registeredNames.some((name) => toolMatchesRuleToolName(entry, name))
      ) {
        continue;
      }
      warned.add(entry);
      // eslint-disable-next-line no-console -- operator-facing breadcrumb; the debug log file is off in default runs, where this reshaping would otherwise be invisible
      console.warn(
        `tools.eager: "${entry}" matches no discovered tool, so it keeps ` +
          `nothing eager and every other non-exempt tool stays deferred to ` +
          `tool_search. Check the spelling or drop the entry.`,
      );
    }
  } catch {
    // Diagnostics only: never let this surface into a discovery failure.
    //
    // 日本語
    // 診断専用の処理です。検出そのものの失敗として扱われないようにします。
  }
}
