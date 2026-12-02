/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { createDebugLogger, type DebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  MAX_MCP_RESOURCE_BLOB_CHARS,
  emptyMcpResourceText,
  formatMcpResourceContents,
  summarizeMcpResource,
} from './mcp-resource-content.js';

// 【補足】このファイルの役割:
// - MCP（Model Context Protocol）サーバーが公開する「リソース」（ファイルやドキュメントなど URI で
//   識別されるデータ）を、モデルが自発的に読み込むためのツール「read_mcp_resource」を定義する。
// - 実際の読み取りはツールレジストリ（config.getToolRegistry().readMcpResource）経由で MCP クライアントに
//   委譲し、整形（サイズ上限・メディア化・信頼できない出力の囲い込み）は ./mcp-resource-content.ts の
//   formatMcpResourceContents() を、ユーザー入力の `@server:uri` 参照経路と共用する。
// - 権限: trust: true のサーバーかつ信頼済みフォルダなら自動許可、それ以外は確認。許可ルールはサーバー単位。

// 【補足】ツール引数: 対象 MCP サーバー名とリソース URI。
export interface ReadMcpResourceToolParams {
  server_name: string;
  uri: string;
}

/**
 * Per-turn cumulative blob budget shared across parallel `read_mcp_resource`
 * calls. `Kind.Fetch` lets the model fire many reads concurrently, each able to
 * inject up to {@link MAX_MCP_RESOURCE_BLOB_CHARS}; without a shared cap a turn
 * with 10 parallel calls could inject ~80 MB of base64. Tool calls in one turn
 * share an `AbortSignal`, so a `WeakMap` keyed by it accumulates per turn and is
 * garbage-collected when the turn ends. The read in `execute()` is `await`ed,
 * then the get → format → set runs synchronously (no `await` between), so
 * concurrent calls serialize and the budget is enforced cumulatively.
 *
 * 日本語
 * 並行する `read_mcp_resource` 呼び出し間で共有する、ターンごとの累積 blob（バイナリ）予算。
 * `Kind.Fetch` によりモデルは多数の読み取りを同時に発行でき、それぞれが最大
 * {@link MAX_MCP_RESOURCE_BLOB_CHARS} を注入できる。共有の上限が無いと、10 並列の呼び出しを行う
 * 1 ターンで約 80 MB の base64 を注入できてしまう。1 ターン内のツール呼び出しは同じ `AbortSignal` を
 * 共有するので、それをキーにした `WeakMap` でターン単位に累積でき、ターンが終わればガベージコレクトされる。
 * `execute()` 内の読み取りは `await` されるが、その後の get → 整形 → set は同期的に（間に `await` を
 * 挟まず）実行されるので、並行呼び出しは直列化され、予算は累積的に強制される。
 * 【補足】JS はシングルスレッドのイベントループで動くため、await を挟まない区間は他の処理に割り込まれない。
 * Java のような synchronized が無くてもこの区間は原子的に実行される。
 */
const TURN_BLOB_BUDGET = new WeakMap<AbortSignal, number>();
const MAX_TURN_BLOB_CHARS = MAX_MCP_RESOURCE_BLOB_CHARS * 3; // ~18 MB binary/turn （1 ターンあたりバイナリで約 18 MB）

class ReadMcpResourceToolInvocation extends BaseToolInvocation<
  ReadMcpResourceToolParams,
  ToolResult
> {
  private readonly debugLogger: DebugLogger;

  constructor(
    private readonly config: Config,
    params: ReadMcpResourceToolParams,
  ) {
    super(params);
    this.debugLogger = createDebugLogger('READ_MCP_RESOURCE');
  }

  getDescription(): string {
    return `${this.params.server_name}:${this.params.uri}`;
  }

  /**
   * Model-initiated reads are gated like a tool call on the same MCP server:
   * a server explicitly marked `trust: true` in a trusted folder bypasses
   * confirmation (matching {@link DiscoveredMCPTool}); everything else asks.
   * Without this the base default is `'allow'`, so the model could read from
   * any configured server with no confirmation. The user-initiated `@server:uri`
   * path is unaffected.
   *
   * 日本語
   * モデル起点の読み取りは、同じ MCP サーバー上のツール呼び出しと同様に制御する: 信頼済みフォルダで
   * 明示的に `trust: true` と指定されたサーバーは確認をバイパスする（{@link DiscoveredMCPTool} と同じ）。
   * それ以外はすべて確認する。これが無いと基底クラスの既定値は `'allow'` なので、モデルは設定済みの
   * どのサーバーからでも確認なしに読み取れてしまう。ユーザー起点の `@server:uri` 経路には影響しない。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    const server = this.config.getMcpServers()?.[this.params.server_name];
    if (server?.trust === true && this.config.isTrustedFolder()) {
      return 'allow';
    }
    return 'ask';
  }

  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    return {
      type: 'info',
      title: 'Confirm MCP Resource Read',
      prompt: `Read resource ${this.params.uri} from MCP server "${this.params.server_name}"`,
      // Server-scoped rule: "always allow" persists only this server, not a
      // blanket grant over every configured MCP server. read_mcp_resource uses
      // a 'literal' specifier, matched against the server_name extracted in
      // buildPermissionCheckContext.
      // サーバー単位のルール: 「常に許可」で永続化されるのはこのサーバーだけであり、設定済みの全 MCP サーバーへの
      // 包括的な許可ではない。read_mcp_resource は 'literal' 指定子を使い、buildPermissionCheckContext で
      // 抽出された server_name と照合される。
      permissionRules: [`ReadMcpResource(${this.params.server_name})`],
      onConfirm: async (
        _outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // No-op: persistence is handled by coreToolScheduler via PM rules.
        // 何もしない: 永続化は coreToolScheduler が PM（PermissionManager）のルール経由で行う。
      },
    };
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const label = this.getDescription();
    this.debugLogger.debug(`[ReadMcpResourceTool] Reading ${label}`);
    try {
      const result = await this.config
        .getToolRegistry()
        .readMcpResource(this.params.server_name, this.params.uri, { signal });
      // Share the `@server:uri` injection path's formatter: cap text/blob size,
      // surface blobs as media parts, and frame the content so the model gets a
      // clear boundary around untrusted server output instead of a raw JSON
      // dump. Cap this call's blobs to the turn's remaining budget; get → format
      // → set is synchronous, so parallel calls accumulate correctly.
      // `@server:uri` 注入経路の整形処理を共用する: テキスト/blob のサイズに上限を設け、blob はメディアパートとして
      // 渡し、内容を枠で囲んで、生の JSON ダンプではなく信頼できないサーバー出力の明確な境界をモデルに示す。
      // この呼び出しの blob はターンの残り予算までに制限する。get → 整形 → set は同期的なので、
      // 並行呼び出しでも正しく累積される。
      const used = TURN_BLOB_BUDGET.get(signal) ?? 0;
      const formatted = formatMcpResourceContents(result, label, {
        maxBlobChars: Math.min(
          MAX_MCP_RESOURCE_BLOB_CHARS,
          Math.max(0, MAX_TURN_BLOB_CHARS - used),
        ),
      });
      TURN_BLOB_BUDGET.set(signal, used + formatted.blobChars);

      this.debugLogger.debug(
        `[ReadMcpResourceTool] ${label} -> ${summarizeMcpResource(formatted)}`,
      );

      return {
        llmContent:
          formatted.parts.length > 0
            ? formatted.parts
            : emptyMcpResourceText(formatted, label),
        // The formatter caps text and drops over-budget blobs itself, so when
        // it reports truncation this body is not the raw one — declare the
        // size unknown rather than let the scheduler measure the bounded body
        // and certify it as the producer's raw size (#13652 R2-5).
        // 整形処理はテキストに上限を設け、予算超過の blob を自ら落とすので、切り詰めを報告した場合この本文は
        // 生のものではない — スケジューラーに上限付きの本文を測らせて生成元の生サイズと認定させるのではなく、
        // サイズは不明と宣言する（#13652 R2-5）。
        ...(formatted.truncated
          ? { rawOutputSize: null, truncatedByProducer: true }
          : {}),
        returnDisplay: `Read resource ${label} — ${summarizeMcpResource(
          formatted,
        )}`,
      };
    } catch (err) {
      // 【補足】ログだけ出して再 throw する。エラー結果への変換はツールスケジューラー側が行う【推測】。
      this.debugLogger.error(
        `[ReadMcpResourceTool] ${label} failed: ${getErrorMessage(err)}`,
      );
      throw err;
    }
  }
}

export class ReadMcpResourceTool extends BaseDeclarativeTool<
  ReadMcpResourceToolParams,
  ToolResult
> {
  static readonly Name = ToolNames.READ_MCP_RESOURCE;

  constructor(private readonly config: Config) {
    super(
      ReadMcpResourceTool.Name,
      ToolDisplayNames.READ_MCP_RESOURCE,
      'Reads a resource from a configured MCP server by server_name and URI. ' +
        'The server_name must match a configured MCP server (see the session ' +
        'MCP server list or /mcp). The uri must be an exact resource URI ' +
        'previously advertised by that server. Use this tool when the user ' +
        'asks you to read a specific MCP resource; for inline prompt ' +
        'references, prefer the @server:uri syntax.',
      // Remote read with no side effects — same class as web_fetch. Using
      // Kind.Fetch (vs Kind.Other) also keeps it in CONCURRENCY_SAFE_KINDS so
      // multiple resource reads can run in parallel.
      // 副作用の無いリモート読み取り — web_fetch と同じ分類。Kind.Other ではなく Kind.Fetch を使うことで
      // CONCURRENCY_SAFE_KINDS（並行実行して安全な種類）にも含まれ、複数のリソース読み取りを並列実行できる。
      Kind.Fetch,
      {
        type: 'object',
        properties: {
          server_name: {
            type: 'string',
            minLength: 1,
            // Bound like `uri`: server_name is also reflected verbatim into the
            // frame delimiters, which sit outside the content-size cap.
            // `uri` と同様に長さを制限する: server_name も枠の区切り文字列にそのまま反映され、
            // そこは内容サイズの上限の対象外だからである。
            maxLength: 1024,
            description: 'The configured MCP server name.',
          },
          uri: {
            type: 'string',
            minLength: 1,
            // Bound model-supplied URIs: they're reflected verbatim into the
            // resource frame delimiters, which sit outside the content-size cap.
            // モデルが渡す URI の長さを制限する: URI はリソース枠の区切り文字列にそのまま反映され、
            // そこは内容サイズの上限の対象外だからである。
            maxLength: 4096,
            description: 'The exact resource URI to read from that server.',
          },
        },
        required: ['server_name', 'uri'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown （出力を Markdown として扱う）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      true, // shouldDefer — MCP resource reads are infrequent (matches web_fetch) （遅延ロード — MCP リソース読み取りは頻繁でない。web_fetch と同じ）
      false, // alwaysLoad （常時ロードしない）
      'mcp resource read uri server fetch',
    );
  }

  /**
   * Self-managed size: the formatter already caps text at
   * MAX_MCP_RESOURCE_TEXT_CHARS and blobs at the per-call/per-turn blob
   * budget, so the scheduler's char truncation is redundant — and harmful,
   * since a long `label` (server_name:uri, up to ~5K chars each in the
   * delimiters) could push a fixed budget over and slice the nonce-framed
   * output mid-content. Exempt it, like ReadFile.
   *
   * 日本語
   * サイズは自己管理: 整形処理が既にテキストを MAX_MCP_RESOURCE_TEXT_CHARS に、blob を呼び出し単位/
   * ターン単位の予算に制限しているので、スケジューラーの文字数による切り詰めは冗長であり、しかも有害である。
   * 長い `label`（server_name:uri。区切り文字列内でそれぞれ最大約 5K 文字）が固定予算を超えさせ、
   * nonce で囲んだ出力を内容の途中で切ってしまう可能性があるからだ。ReadFile と同様に対象外にする。
   */
  override get maxOutputChars(): number {
    return Number.POSITIVE_INFINITY;
  }

  override toAutoClassifierInput(
    params: ReadMcpResourceToolParams,
  ): Record<string, unknown> {
    // Expose the read target so the AUTO-mode classifier can scrutinize a
    // suspicious server/URI (mirrors web_fetch exposing { url }).
    // 読み取り対象を公開し、AUTO モードの分類器が怪しいサーバー/URI を精査できるようにする
    // （web_fetch が { url } を公開するのと同じ）。
    return { server_name: params.server_name, uri: params.uri };
  }

  protected createInvocation(
    params: ReadMcpResourceToolParams,
  ): ToolInvocation<ReadMcpResourceToolParams, ToolResult> {
    return new ReadMcpResourceToolInvocation(this.config, params);
  }
}
