/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Converter for Claude Code plugins to Qwen Code format.
 * （Claude Code のプラグインを Qwen Code 形式へ変換するコンバーター。）
 */
// 【補足】このファイルの役割: Claude Code のプラグイン（.claude-plugin/plugin.json）や
// マーケットプレイス（.claude-plugin/marketplace.json）を Qwen Code の拡張機能形式
// （qwen-extension.json）に変換する。主な変換内容:
//   - plugin.json → qwen-extension.json（commands/skills/agents/hooks/mcpServers/lspServers 等のパス解決）
//   - サブエージェント（agents/*.md）の YAML フロントマターのキー名・ツール名・権限モードの変換
//   - マーケットプレイスからのプラグイン選択と、github/url/git-subdir 等の外部ソースの取得
// 呼び出し元: packages/core/src/extension/extension-converter.ts の convertCompatibleExtension()
// （convertClaudePluginPackage / convertClaudePluginStandalone）、および marketplace 関連処理。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { glob } from 'glob';
import type { ExtensionConfig } from './extensionManager.js';
import { ExtensionStorage } from './storage.js';
import type {
  ExtensionInstallMetadata,
  MCPServerConfig,
} from '../config/config.js';
import type { HookEventName, HookDefinition } from '../hooks/types.js';
import { cloneFromGit, downloadFromGitHubRelease } from './github.js';
import { createHash } from 'node:crypto';
import {
  copyDirectory,
  isPathWithin,
  realPathWithin,
} from './gemini-converter.js';
import {
  parse as parseYaml,
  stringify as stringifyYaml,
} from '../utils/yaml-parser.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { normalizeContent, stripAnsiAndControl } from '../utils/textUtils.js';
import { substituteHookVariables } from './variables.js';
import { parseAgentExecutionBackend } from '../subagents/execution-backend.js';

const debugLogger = createDebugLogger('CLAUDE_CONVERTER');

/**
 * Strips terminal escape/control sequences from untrusted values before they
 * are interpolated into error messages. Conversion errors here propagate to the
 * TUI install status area, so a hostile plugin `source`/`path` could otherwise
 * smuggle ANSI/OSC sequences to the terminal during a failed install. Aliases
 * the shared `stripAnsiAndControl` so the rule stays in one place.
 *
 * 日本語
 * 信頼できない値をエラーメッセージへ埋め込む前に、端末のエスケープ/制御シーケンスを取り除く。
 * ここでの変換エラーは TUI のインストール状況表示エリアまで伝わるため、悪意あるプラグインの
 * `source`/`path` が、インストール失敗時に ANSI/OSC シーケンスを端末へ紛れ込ませることができてしまう。
 * 共有の `stripAnsiAndControl` の別名にして、ルールを 1 箇所にまとめている。
 */
const sanitizeForError = stripAnsiAndControl;

// 【補足】Claude Code の plugin.json の形。commands/agents/skills 等は「パス文字列」か「パスの配列」、
// hooks/mcpServers/lspServers は「設定ファイルへのパス」か「インラインの設定オブジェクト」のどちらでもよい
// （`string | {...}` のユニオン型）。`{ [K in HookEventName]?: HookDefinition[] }` は
// マップ型（mapped type）で、フックイベント名ごとに任意のキーを持つオブジェクト型を表す。
export interface ClaudePluginConfig {
  name: string;
  version: string;
  description?: string;
  author?: { name?: string; email?: string; url?: string };
  homepage?: string;
  repository?: string;
  license?: string;
  keywords?: string[];
  dependencies?: unknown;
  commands?: string | string[];
  agents?: string | string[];
  skills?: string | string[];
  hooks?: string | { [K in HookEventName]?: HookDefinition[] };
  mcpServers?: string | Record<string, MCPServerConfig>;
  workflows?: string | string[];
  outputStyles?: string | string[];
  lspServers?: string | Record<string, unknown>;
}

/**
 * Claude Code subagent configuration format.
 * Based on https://code.claude.com/docs/en/sub-agents
 *
 * 日本語
 * Claude Code のサブエージェント設定の形式。
 * https://code.claude.com/docs/en/sub-agents に基づく。
 */
export interface ClaudeAgentConfig {
  /** Unique identifier using lowercase letters and hyphens （英小文字とハイフンからなる一意の識別子） */
  name: string;
  /** When Claude should delegate to this subagent （Claude がどんなときにこのサブエージェントへ委任すべきか） */
  description: string;
  /** Tools the subagent can use. Inherits all tools if omitted （サブエージェントが使えるツール。省略時はすべてのツールを継承） */
  tools?: string[];
  /** Tools to deny, removed from inherited or specified list （拒否するツール。継承または指定された一覧から除外される） */
  disallowedTools?: string[];
  /** Model to use: sonnet, opus, haiku, or inherit （使用するモデル: sonnet / opus / haiku / inherit） */
  model?: string;
  /** Permission mode: default, acceptEdits, dontAsk, bypassPermissions, or plan （権限モード: default / acceptEdits / dontAsk / bypassPermissions / plan） */
  permissionMode?: string;
  /** Skills to load into the subagent's context at startup （起動時にサブエージェントのコンテキストへ読み込むスキル） */
  skills?: string[];
  /** Hooks configuration (CC `TKO` shape; nested per HookEventName) （フック設定（Claude Code の `TKO` の形。HookEventName ごとに入れ子）） */
  hooks?: unknown;
  /** Per-agent MCP server overrides (CC `gS8` shape; record of server-name → spec) （エージェント単位の MCP サーバー上書き設定（Claude Code の `gS8` の形。サーバー名 → 仕様 のレコード）） */
  mcpServers?: unknown;
  /** System prompt content （システムプロンプトの内容） */
  systemPrompt?: string;
  /** subagent color （サブエージェントの表示色） */
  color?: string;
}

// 【補足】マーケットプレイス上のプラグインの取得元。`source` プロパティの値で形が決まる
// 判別可能なユニオン型（discriminated union）。`if (s.source === 'github')` と分岐すると、
// その中では TypeScript が repo プロパティを持つ型に自動で絞り込む（Java の sealed interface + パターンマッチに近い）。
export type ClaudePluginSource =
  | { source: 'github'; repo: string }
  | { source: 'url'; url: string }
  | {
      // A plugin that lives in a subdirectory of a git repository.
      // git リポジトリのサブディレクトリに置かれたプラグイン。
      source: 'git-subdir';
      url: string;
      path: string;
      ref?: string;
      sha?: string;
    };

// 【補足】marketplace.json の plugins 配列の 1 要素。source が文字列ならマーケットプレイス内の相対パス。
// strict が true ならプラグイン側に信頼できる plugin.json が必須。false（既定）なら plugin.json が無くても
// このエントリ自体を設定として使う（convertClaudePluginPackage のステップ 3 参照）。
export interface ClaudeMarketplacePluginConfig extends ClaudePluginConfig {
  source: string | ClaudePluginSource;
  category?: string;
  strict?: boolean;
  tags?: string[];
}

export interface ClaudeMarketplaceConfig {
  name: string;
  owner: { name: string; email: string };
  plugins: ClaudeMarketplacePluginConfig[];
  metadata?: { description?: string; version?: string; pluginRoot?: string };
}

// 【補足】Claude Code のツール名 → Qwen Code のツール名の対応表。
// 'None' は Qwen Code に相当するツールが無いため変換時に削除することを意味する。
// 表に無いツール名（MCP ツール等）はそのまま残す（claudeBuildInToolsTransform 参照）。
const CLAUDE_TOOLS_MAPPING: Record<string, string | string[]> = {
  AskUserQuestion: 'AskUserQuestion',
  Bash: 'Shell',
  BashOutput: 'None',
  Edit: 'Edit',
  ExitPlanMode: 'ExitPlanMode',
  Glob: 'Glob',
  Grep: 'Grep',
  KillShell: 'None',
  NotebookEdit: 'NotebookEdit',
  Read: 'ReadFile',
  Skill: 'Skill',
  Task: 'Task',
  TodoWrite: 'TodoList',
  WebFetch: 'WebFetch',
  WebSearch: 'WebSearch',
  Write: 'WriteFile',
  LS: 'ListFiles',
};

const claudeBuildInToolsTransform = (tools: string[]): string[] => {
  const transformedTools: string[] = [];
  tools.forEach((tool) => {
    if (!CLAUDE_TOOLS_MAPPING[tool]) {
      transformedTools.push(tool);
    } else {
      if (CLAUDE_TOOLS_MAPPING[tool] === 'None') {
        return;
      } else if (Array.isArray(CLAUDE_TOOLS_MAPPING[tool])) {
        transformedTools.push(...CLAUDE_TOOLS_MAPPING[tool]);
      } else {
        transformedTools.push(CLAUDE_TOOLS_MAPPING[tool]);
      }
    }
  });
  return transformedTools;
};

/**
 * Parses a value that can be either a comma-separated string or an array.
 * Claude agent config can have tools like 'Glob, Grep, Read' or ['Glob', 'Grep', 'Read']
 *
 * 日本語
 * カンマ区切りの文字列または配列のどちらでもよい値をパースする。
 * Claude のエージェント設定では tools が 'Glob, Grep, Read' とも ['Glob', 'Grep', 'Read'] とも書ける。
 * @param value The value to parse （パースする値）
 * @returns Array of strings or undefined （文字列の配列、または undefined）
 */
function parseStringOrArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map(String);
  }
  if (typeof value === 'string') {
    // Split by comma and trim whitespace
    // カンマで分割し、前後の空白を取り除く（空要素は除外）
    return value
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return undefined;
}

/**
 * Converts a Claude agent config to Qwen Code subagent format.
 *
 * 日本語
 * Claude のエージェント設定を Qwen Code のサブエージェント形式へ変換する。
 * 【補足】キー名の変換: permissionMode → approvalMode（値も変換）。tools は Qwen のツール名へ変換。
 * name/description/color/systemPrompt/model/hooks/mcpServers/skills/disallowedTools はそのまま引き継ぐ。
 * @param claudeAgent Claude agent configuration （Claude のエージェント設定）
 * @returns Converted agent config compatible with Qwen Code SubagentConfig （Qwen Code の SubagentConfig と互換な変換後の設定）
 */
export function convertClaudeAgentConfig(
  claudeAgent: ClaudeAgentConfig,
): Record<string, unknown> {
  // Base config with required fields
  // 必須フィールドを持つ基本設定
  const qwenAgent: Record<string, unknown> = {
    name: claudeAgent.name,
    description: claudeAgent.description,
  };

  if (claudeAgent.color) {
    qwenAgent['color'] = claudeAgent.color;
  }

  // Convert system prompt if present
  // システムプロンプトがあれば変換する
  if (claudeAgent.systemPrompt) {
    qwenAgent['systemPrompt'] = claudeAgent.systemPrompt;
  }

  // Convert tools using claudeBuildInToolsTransform
  // claudeBuildInToolsTransform でツール名を変換する
  if (claudeAgent.tools && claudeAgent.tools.length > 0) {
    qwenAgent['tools'] = claudeBuildInToolsTransform(claudeAgent.tools);
  }

  // Preserve Claude's top-level model selector.
  // Claude のトップレベルのモデル指定をそのまま保持する。
  if (claudeAgent.model) {
    qwenAgent['model'] = claudeAgent.model;
  }

  // Map Claude permission mode aliases to Qwen ApprovalMode values.
  // Note: Claude's `dontAsk` denies any tool call that would prompt the user,
  // making it restrictive. We map it to `default` (which also requires approval)
  // rather than `auto-edit` (which auto-approves), preserving the restrictive
  // intent. `bypassPermissions` is the Claude mode that auto-approves everything.
  // Claude の権限モードの別名を Qwen の ApprovalMode の値へ対応付ける。
  // 注意: Claude の `dontAsk` はユーザーへの確認が必要になるツール呼び出しをすべて拒否する制限的なモード。
  // 自動承認する `auto-edit` ではなく（同じく承認が必要な）`default` に対応付け、制限的な意図を保つ。
  // すべてを自動承認する Claude のモードは `bypassPermissions`（Qwen の 'yolo'）である。
  // 【補足】対応表に無い値は変換せずそのまま approvalMode に入れる（`??` は左辺が null/undefined のときだけ右辺）。
  if (claudeAgent.permissionMode) {
    const claudeToQwenMode: Record<string, string> = {
      default: 'default',
      plan: 'plan',
      acceptEdits: 'auto-edit',
      dontAsk: 'default',
      bypassPermissions: 'yolo',
      auto: 'auto-edit',
    };
    const mapped =
      claudeToQwenMode[claudeAgent.permissionMode] ??
      claudeAgent.permissionMode;
    qwenAgent['approvalMode'] = mapped;
  }
  if (claudeAgent.hooks) {
    qwenAgent['hooks'] = claudeAgent.hooks;
  }
  if (claudeAgent.mcpServers) {
    qwenAgent['mcpServers'] = claudeAgent.mcpServers;
  }
  if (claudeAgent.skills && claudeAgent.skills.length > 0) {
    qwenAgent['skills'] = claudeAgent.skills;
  }
  if (claudeAgent.disallowedTools && claudeAgent.disallowedTools.length > 0) {
    qwenAgent['disallowedTools'] = claudeAgent.disallowedTools;
  }

  return qwenAgent;
}

/**
 * Converts all agent files in a directory from Claude format to Qwen format.
 * Parses the YAML frontmatter, converts the configuration, and writes back.
 *
 * 日本語
 * ディレクトリ内のすべてのエージェントファイルを Claude 形式から Qwen 形式へ変換する。
 * YAML フロントマターをパースし、設定を変換して、ファイルへ書き戻す（その場で上書き）。
 * 【補足】1 ファイルの変換に失敗しても警告ログを出して次のファイルへ進む（全体は止めない）。
 * @param agentsDir Directory containing agent markdown files （エージェントの Markdown ファイルを含むディレクトリ）
 */
async function convertAgentFiles(agentsDir: string): Promise<void> {
  if (!fs.existsSync(agentsDir)) {
    return;
  }

  const files = await fs.promises.readdir(agentsDir);

  for (const file of files) {
    if (!file.endsWith('.md')) continue;

    const filePath = path.join(agentsDir, file);

    try {
      const content = await fs.promises.readFile(filePath, 'utf-8');
      const normalizedContent = normalizeContent(content);

      // Parse frontmatter
      // フロントマターをパースする（`---` で囲まれた YAML 部分と本文に分ける）
      const frontmatterRegex = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
      const match = normalizedContent.match(frontmatterRegex);

      if (!match) {
        // No frontmatter, skip this file
        // フロントマターが無いのでこのファイルはスキップ
        continue;
      }

      const [, frontmatterYaml, body] = match;
      // Reject before rewriting so the extension loader can retain a named refusal.
      // 書き換える前に拒否する。そうすれば拡張機能ローダーが、名前付きの拒否理由を保持できる。
      // 【補足】`const [, a, b] = match` は配列の分割代入で、先頭（マッチ全体）を読み飛ばしている。
      // parseAgentExecutionBackend は不正な実行バックエンド指定なら例外を投げ、ファイルは書き換えられずに残る【推測】。
      const executionBackend = parseAgentExecutionBackend(frontmatterYaml);
      const frontmatter = parseYaml(frontmatterYaml) as Record<string, unknown>;

      // Build Claude agent config from frontmatter
      // Note: Claude tools/disallowedTools/skills can be comma-separated strings like 'Glob, Grep, Read'
      // フロントマターから Claude のエージェント設定を組み立てる
      // 注意: Claude の tools/disallowedTools/skills は 'Glob, Grep, Read' のようなカンマ区切り文字列でもよい
      const claudeAgent: ClaudeAgentConfig = {
        name: String(frontmatter['name'] || ''),
        description: String(frontmatter['description'] || ''),
        tools: parseStringOrArray(frontmatter['tools']),
        disallowedTools: parseStringOrArray(frontmatter['disallowedTools']),
        model: frontmatter['model'] as string | undefined,
        permissionMode: frontmatter['permissionMode'] as string | undefined,
        skills: parseStringOrArray(frontmatter['skills']),
        hooks: frontmatter['hooks'] as ClaudeAgentConfig['hooks'],
        mcpServers: frontmatter[
          'mcpServers'
        ] as ClaudeAgentConfig['mcpServers'],
        color: frontmatter['color'] as string | undefined,
        systemPrompt: body.trim(),
      };

      // Convert to Qwen format
      // Qwen 形式に変換する
      const qwenAgent = convertClaudeAgentConfig(claudeAgent);
      if (executionBackend !== undefined) {
        qwenAgent['executionBackend'] = executionBackend;
      }

      // Build new frontmatter (excluding systemPrompt as it goes in body).
      // 新しいフロントマターを組み立てる（systemPrompt は本文に入るので除く）。
      const newFrontmatter: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(qwenAgent)) {
        if (key !== 'systemPrompt' && value !== undefined) {
          newFrontmatter[key] = value;
        }
      }

      // Write converted content back. Trim to drop the trailing newline
      // `yaml.stringify` appends so the assembled file has the same single
      // blank line between the closing `---` and the body that
      // `subagent-manager.ts:serializeSubagent` produces — without `.trim()`
      // the converter emits an extra blank line before the closing `---`.
      // 変換した内容を書き戻す。`yaml.stringify` が末尾に付ける改行を trim で落とし、組み立てたファイルの
      // 閉じ `---` と本文の間の空行が、`subagent-manager.ts:serializeSubagent` が出力するのと同じ 1 行になるようにする。
      // `.trim()` が無いと、閉じ `---` の前に余分な空行が出力されてしまう。
      const newYaml = stringifyYaml(newFrontmatter).trim();
      const systemPrompt = (qwenAgent['systemPrompt'] as string) || body.trim();
      const newContent = `---
${newYaml}
---

${systemPrompt}
`;

      await fs.promises.writeFile(filePath, newContent, 'utf-8');
    } catch (error) {
      debugLogger.warn(
        `[Claude Converter] Failed to convert agent file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * Maps a single Claude `.mcp.json` server entry to Qwen's MCPServerConfig shape.
 * Claude discriminates transport with a `type` field (`http`/`sse`/`stdio`),
 * whereas Qwen keys off which field is set: `httpUrl` (streamable HTTP),
 * `url` (SSE) or `command` (stdio). A Claude `type: 'http'` entry therefore has
 * to move its `url` to `httpUrl`. Qwen reserves `type` for `'sdk'`, so any other
 * `type` value (Claude's transport discriminator) is dropped while `'sdk'` —
 * which `isSdkMcpServerConfig` depends on — is always preserved.
 *
 * 日本語
 * Claude の `.mcp.json` のサーバーエントリ 1 件を、Qwen の MCPServerConfig の形へ対応付ける。
 * Claude は `type` フィールド（`http`/`sse`/`stdio`）でトランスポートを区別するが、
 * Qwen はどのフィールドが設定されているかで決める: `httpUrl`（streamable HTTP）、`url`（SSE）、
 * `command`（stdio）。そのため Claude の `type: 'http'` のエントリは `url` を `httpUrl` へ移す必要がある。
 * Qwen は `type` を `'sdk'` 用に予約しているので、それ以外の `type` の値（Claude のトランスポート識別子）は
 * 削除し、`isSdkMcpServerConfig` が依存する `'sdk'` は常に保持する。
 */
export function normalizeClaudeMcpServer(
  raw: MCPServerConfig,
): MCPServerConfig {
  const server = raw as unknown as Record<string, unknown>;
  // stdio / already-Qwen-shaped configs pass through; only a non-sdk `type`
  // (Claude's transport discriminator) is stripped.
  // stdio や既に Qwen の形になっている設定はそのまま通す。sdk 以外の `type`
  // （Claude のトランスポート識別子）だけを取り除く。
  // 【補足】`raw as unknown as Record<...>` は二重キャスト。互換性の無い型どうしでも一度 unknown を挟めば
  // 変換できる TypeScript の抜け道で、実行時には何もしない（Java のキャストと違い検査も行われない）。
  if (server['command'] || server['httpUrl'] || server['tcp']) {
    if (server['type'] === undefined || server['type'] === 'sdk') {
      return raw;
    }
    const rest = { ...server };
    delete rest['type'];
    return rest as unknown as MCPServerConfig;
  }
  if (typeof server['url'] === 'string') {
    const rest = { ...server };
    delete rest['url'];
    if (rest['type'] !== 'sdk') {
      delete rest['type'];
    }
    return {
      ...rest,
      ...(server['type'] === 'http'
        ? { httpUrl: server['url'] }
        : { url: server['url'] }),
    } as unknown as MCPServerConfig;
  }
  return raw;
}

/**
 * Maps Claude `.mcp.json` server entries to Qwen's MCPServerConfig shape.
 * @see normalizeClaudeMcpServer for the per-server transport mapping.
 *
 * 日本語
 * Claude の `.mcp.json` のサーバーエントリ群を Qwen の MCPServerConfig の形へ対応付ける。
 * サーバーごとのトランスポートの対応付けは normalizeClaudeMcpServer を参照。
 */
function normalizeClaudeMcpServers(
  servers: Record<string, MCPServerConfig>,
): Record<string, MCPServerConfig> {
  const normalized: Record<string, MCPServerConfig> = {};
  for (const [name, raw] of Object.entries(servers)) {
    normalized[name] = normalizeClaudeMcpServer(raw);
  }
  return normalized;
}

/**
 * Converts a Claude plugin config to Qwen Code format.
 *
 * 日本語
 * Claude のプラグイン設定を Qwen Code 形式へ変換する。
 * 【補足】ここで変換するのは name/version/description/mcpServers（インライン定義のみ）/lspServers/hooks
 * （インライン定義のみ）。commands/skills/agents のファイル群やパス指定の hooks は、
 * 呼び出し側（convertClaudePluginPackage / convertClaudePluginStandalone）がフォルダ単位で処理する。
 * @param claudeConfig Claude plugin configuration （Claude のプラグイン設定）
 * @returns Qwen ExtensionConfig （Qwen の ExtensionConfig）
 */
export function convertClaudeToQwenConfig(
  claudeConfig: ClaudePluginConfig,
): ExtensionConfig {
  // Validate required fields
  // 必須フィールドを検証する
  if (!claudeConfig.name) {
    throw new Error('Claude plugin config must have name field');
  }

  // Parse MCP servers
  // MCP サーバー設定をパースする
  let mcpServers: Record<string, MCPServerConfig> | undefined;
  if (claudeConfig.mcpServers) {
    if (typeof claudeConfig.mcpServers === 'string') {
      // TODO: Load from file path
      // TODO: ファイルパスから読み込む（現状はパス指定に未対応で警告のみ）
      debugLogger.warn(
        `[Claude Converter] MCP servers path not yet supported: ${claudeConfig.mcpServers}`,
      );
    } else {
      mcpServers = normalizeClaudeMcpServers(claudeConfig.mcpServers);
    }
  }

  // Parse hooks
  // フック設定をパースする
  let hooks: { [K in HookEventName]?: HookDefinition[] } | undefined;
  if (claudeConfig.hooks) {
    if (typeof claudeConfig.hooks === 'string') {
      // If it's a string, it's a file path, we handle it later in the conversion process
      // hooks will be loaded from file path in the convertClaudePluginPackage function
      // 文字列ならファイルパスなので、変換処理の後のほうで扱う。
      // フックは convertClaudePluginPackage 関数の中でファイルパスから読み込まれる。
    } else {
      // Assume it's already in the correct format
      // 既に正しい形式であるとみなす
      hooks = claudeConfig.hooks as { [K in HookEventName]?: HookDefinition[] };
    }
  } else {
    hooks = undefined;
  }

  // Warn about unsupported fields
  // 未対応のフィールドについて警告する
  if (claudeConfig.outputStyles) {
    debugLogger.warn(
      `[Claude Converter] Output styles are not yet supported in ${claudeConfig.name}`,
    );
  }
  // Direct field mapping - commands, skills, agents will be collected as folders
  // フィールドを直接対応付ける — commands・skills・agents はフォルダとして集められる
  return {
    name: claudeConfig.name,
    version: claudeConfig.version,
    description: claudeConfig.description,
    mcpServers,
    lspServers: claudeConfig.lspServers,
    hooks, // Assign the properly typed hooks variable （適切に型付けされた hooks 変数を代入）
  };
}

/**
 * Converts a complete Claude plugin package to Qwen Code format.
 * Creates a new temporary directory with:
 * 1. Converted qwen-extension.json
 * 2. Commands, skills, and agents collected to respective folders
 * 3. MCP servers resolved from JSON files if needed
 * 4. All other files preserved
 *
 * 日本語
 * Claude のプラグインパッケージ全体を Qwen Code 形式へ変換する。
 * 次の内容を持つ新しい一時ディレクトリを作る:
 * 1. 変換済みの qwen-extension.json
 * 2. それぞれのフォルダに集められた commands・skills・agents
 * 3. 必要なら JSON ファイルから解決された MCP サーバー
 * 4. それ以外のすべてのファイル（そのまま保持）
 *
 * 【補足】marketplace.json から pluginName のプラグインを探し、その source（相対パス/github/url/git-subdir）を
 * 解決して取得し、変換結果のディレクトリを返す。呼び出し元: extension-converter.ts の convertCompatibleExtension()。
 * 戻り値の externalContent は、マーケットプレイスのリポジトリ外（別リポジトリや URL）から取得した内容かを表す
 * （resolvePluginSource の戻り値をそのまま返す。true ならマーケットプレイスのコミットはインストール内容を表さない）。
 */
export async function convertClaudePluginPackage(
  extensionDir: string,
  pluginName: string,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
  signal?: AbortSignal,
): Promise<{
  config: ExtensionConfig;
  convertedDir: string;
  externalContent: boolean;
}> {
  signal?.throwIfAborted();
  // Step 1: Load marketplace.json
  // ステップ 1: marketplace.json を読み込む
  const marketplaceJsonPath = path.join(
    extensionDir,
    '.claude-plugin',
    'marketplace.json',
  );
  if (!fs.existsSync(marketplaceJsonPath)) {
    throw new Error(
      `Marketplace configuration not found at ${marketplaceJsonPath}`,
    );
  }
  // The manifest itself can be a symlink in an untrusted clone; refuse to read
  // it when it resolves outside the plugin (would leak a JSON-shaped host file).
  // 信頼できないクローンではマニフェスト自体がシンボリックリンクのことがある。プラグインの外へ解決される場合は
  // 読み込みを拒否する（さもないとホスト上の JSON 形式のファイルが漏洩しうる）。
  if (!realPathWithin(marketplaceJsonPath, extensionDir)) {
    throw new Error(
      `Marketplace configuration at ${marketplaceJsonPath} resolves through a symlink outside the plugin`,
    );
  }

  const marketplaceContent = fs.readFileSync(marketplaceJsonPath, 'utf-8');
  const marketplaceConfig: ClaudeMarketplaceConfig =
    JSON.parse(marketplaceContent);

  // Find the target plugin in marketplace
  // マーケットプレイスから対象のプラグインを探す
  const marketplacePlugin = marketplaceConfig.plugins.find(
    (p) => p.name === pluginName,
  );
  if (!marketplacePlugin) {
    throw new Error(`Plugin ${pluginName} not found in marketplace.json`);
  }

  // Step 2: Resolve plugin source directory based on source field
  // ステップ 2: source フィールドに基づいてプラグインのソースディレクトリを解決する
  // 【補足】取得先の作業ディレクトリ名は `plugin<sha256(extensionDir/pluginName)>` で、
  // プラグイン名に '../' 等が含まれてもパスとして解釈されないようハッシュ化している【推測】。
  const pluginDir = path.join(
    extensionDir,
    `plugin${createHash('sha256').update(`${extensionDir}/${pluginName}`).digest('hex')}`,
  );
  await fs.promises.mkdir(pluginDir, { recursive: true });

  const { pluginSource, externalContent } = await resolvePluginSource(
    marketplacePlugin,
    extensionDir,
    pluginDir,
    networkPolicy,
    signal,
  );

  if (!fs.existsSync(pluginSource)) {
    throw new Error(`Plugin source directory not found: ${pluginSource}`);
  }

  // Step 3: Load and merge plugin.json if exists (based on strict mode)
  // ステップ 3: plugin.json があれば読み込んでマージする（strict モードに応じて）
  // 【補足】plugin.json があればマーケットプレイスのエントリとマージ（mergeClaudeConfigs）し、
  // 無ければ（strict でない限り）マーケットプレイスのエントリだけを設定として使う。
  const strict = marketplacePlugin.strict ?? false;
  let mergedConfig: ClaudePluginConfig;

  const pluginJsonPath = path.join(
    pluginSource,
    '.claude-plugin',
    'plugin.json',
  );
  if (strict && !fs.existsSync(pluginJsonPath)) {
    throw new Error(`Strict mode requires plugin.json at ${pluginJsonPath}`);
  }
  // Treat a symlinked plugin.json (pointing outside the source) as absent
  // rather than reading an arbitrary host file into the merged config.
  // （ソースの外を指す）シンボリックリンクの plugin.json は、ホスト上の任意のファイルをマージ後の設定に
  // 読み込むのではなく、存在しないものとして扱う。
  const pluginJsonSafe =
    fs.existsSync(pluginJsonPath) &&
    realPathWithin(pluginJsonPath, pluginSource);
  if (pluginJsonSafe) {
    const pluginContent = fs.readFileSync(pluginJsonPath, 'utf-8');
    const pluginConfig: ClaudePluginConfig = JSON.parse(pluginContent);
    mergedConfig = mergeClaudeConfigs(marketplacePlugin, pluginConfig);
  } else {
    // `existsSync` follows symlinks, so the strict check at line 500 passes
    // when plugin.json is a symlink to an existing host file — but the file is
    // not trusted (`realPathWithin` rejected it). Strict mode must fail here
    // rather than silently fall back to the marketplace entry.
    // `existsSync` はシンボリックリンクをたどるので、plugin.json がホスト上の既存ファイルへのリンクだと
    // 500 行目の strict チェックは通過してしまう — しかしそのファイルは信頼できない（`realPathWithin` が拒否した）。
    // strict モードは、黙ってマーケットプレイスのエントリへフォールバックするのではなく、ここで失敗しなければならない。
    // 【補足】【注意: 実装との差異】「500 行目」は古い行番号で、現在の該当チェックは少し上の
    // `if (strict && !fs.existsSync(pluginJsonPath))`（基準コミットのソースでは 529 行目）を指す。
    if (strict) {
      throw new Error(
        `Strict mode requires a trusted plugin.json at ${pluginJsonPath}`,
      );
    }
    if (fs.existsSync(pluginJsonPath)) {
      debugLogger.warn(
        `Ignoring plugin.json at ${pluginJsonPath}; it resolves through a symlink outside the plugin.`,
      );
    }
    mergedConfig = marketplacePlugin as ClaudePluginConfig;
  }

  const converted = await buildQwenExtensionFromPlugin(
    pluginSource,
    mergedConfig,
  );
  return { ...converted, externalContent };
}

/**
 * Resolves a plugin-relative file reference, refusing absolute paths or any
 * path that escapes `pluginSource`. Plugin configs come from untrusted sources
 * (arbitrary git repos / marketplaces), so an absolute or `../`-laden value
 * could otherwise make the converter read sensitive files outside the plugin.
 * Returns the confined absolute path, or null when the reference is unsafe.
 *
 * 日本語
 * プラグイン相対のファイル参照を解決する。絶対パスや `pluginSource` の外へ出るパスは拒否する。
 * プラグイン設定は信頼できない取得元（任意の git リポジトリやマーケットプレイス）から来るため、
 * 絶対パスや `../` を含む値を許すと、コンバーターがプラグイン外の機密ファイルを読んでしまいうる。
 * 封じ込められた絶対パスを返し、参照が安全でなければ null を返す。
 */
export function resolvePluginRelativeFile(
  pluginSource: string,
  relativePath: string,
): string | null {
  if (path.isAbsolute(relativePath)) {
    debugLogger.warn(
      `Ignoring absolute path "${relativePath}" in plugin config; only paths inside the plugin are allowed.`,
    );
    return null;
  }
  const resolved = path.resolve(pluginSource, relativePath);
  const base = path.resolve(pluginSource);
  if (!isPathWithin(resolved, base)) {
    debugLogger.warn(
      `Ignoring path "${relativePath}" in plugin config; it escapes the plugin directory.`,
    );
    return null;
  }
  // The lexical check above is purely string-based; a symlink whose name stays
  // inside the plugin can still point its target outside it (e.g.
  // `skills/leak.txt -> ~/.ssh/id_rsa`). Downstream reads/copies follow
  // symlinks, so re-verify the real path when the target exists.
  // 上の字句的なチェックは純粋に文字列ベース。名前がプラグイン内に収まるシンボリックリンクでも、
  // リンク先はプラグイン外を指せる（例: `skills/leak.txt -> ~/.ssh/id_rsa`）。後続の読み込み/コピーは
  // シンボリックリンクをたどるので、対象が存在する場合は実パスで再検証する。
  if (fs.existsSync(resolved) && !realPathWithin(resolved, pluginSource)) {
    debugLogger.warn(
      `Ignoring path "${relativePath}" in plugin config; it resolves through a symlink outside the plugin directory.`,
    );
    return null;
  }
  return resolved;
}

/**
 * Builds a converted Qwen extension directory from a resolved Claude plugin
 * source directory and its merged config. Shared by the marketplace-based
 * (`convertClaudePluginPackage`) and standalone (`convertClaudePluginStandalone`)
 * conversion paths.
 *
 * 日本語
 * 解決済みの Claude プラグインのソースディレクトリとマージ済み設定から、変換後の Qwen 拡張機能ディレクトリを作る。
 * マーケットプレイス経由（`convertClaudePluginPackage`）と単体（`convertClaudePluginStandalone`）の
 * 両方の変換経路で共有される。
 *
 * 【補足】処理の流れ:
 *   1. 変換前の Claude マニフェストを JSON 文字列として退避（後で .claude-plugin/plugin.json として書き出す）。
 *   2. mcpServers がファイルパスなら、プラグイン内に収まることを確認して読み込む。
 *   3. 一時ディレクトリ（ExtensionStorage.createTmpDir）へソースを丸ごとコピーし、.git を削除。
 *   4. commands/skills/agents は設定で指定があればその分だけ collectResources で集め直す。
 *      指定が無く元ソースにもフォルダが無ければコピー先から削除する。
 *   5. workflows が宣言されていれば collectWorkflowResources で相対パスを保ったまま集める。
 *   6. hooks がファイルパスなら読み込み、command フック内の ${CLAUDE_PLUGIN_ROOT} をソースのパスに置換する
 *      （substituteHookVariables）。
 *   7. agents/*.md を Qwen 形式に書き換え（convertAgentFiles）、qwen-extension.json を書き出す。
 *   途中で失敗したら一時ディレクトリを削除して例外を投げ直す。
 */
export async function buildQwenExtensionFromPlugin(
  pluginSource: string,
  mergedConfig: ClaudePluginConfig,
): Promise<{ config: ExtensionConfig; convertedDir: string }> {
  // Mod discovery needs the effective paths before classic config is resolved.
  // Mod の検出には、従来の設定が解決される前の実際のパスが必要。
  // 【補足】そのため、mcpServers/hooks のパスを中身で置き換える前の状態を文字列として先に保存しておく。
  const claudeManifest = JSON.stringify(mergedConfig, null, 2);
  // Resolve MCP servers from a JSON file path if needed.
  // 必要なら JSON ファイルのパスから MCP サーバー設定を解決する。
  if (mergedConfig.mcpServers && typeof mergedConfig.mcpServers === 'string') {
    const mcpServersPath = resolvePluginRelativeFile(
      pluginSource,
      mergedConfig.mcpServers,
    );

    if (mcpServersPath && fs.existsSync(mcpServersPath)) {
      try {
        const mcpContent = fs.readFileSync(mcpServersPath, 'utf-8');
        mergedConfig.mcpServers = JSON.parse(mcpContent) as Record<
          string,
          MCPServerConfig
        >;
      } catch (error) {
        debugLogger.warn(
          `Failed to parse MCP servers file ${mcpServersPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  const tmpDir = await ExtensionStorage.createTmpDir();

  try {
    await copyDirectory(pluginSource, tmpDir);

    const manifestDir = path.join(tmpDir, '.claude-plugin');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(
      path.join(manifestDir, 'plugin.json'),
      claudeManifest,
      'utf-8',
    );

    // A standalone plugin's source is a full git clone; drop VCS metadata so
    // it isn't shipped into the installed extension.
    // 単体プラグインのソースは完全な git クローンなので、VCS のメタデータを削除して
    // インストール後の拡張機能に含めないようにする。
    const gitDir = path.join(tmpDir, '.git');
    if (fs.existsSync(gitDir)) {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }

    // Handle commands/skills/agents folders: if the config specifies resources
    // collect only those, otherwise keep the existing folder from the source.
    // commands/skills/agents フォルダの扱い: 設定がリソースを指定していればそれだけを集め、
    // そうでなければソースにある既存のフォルダをそのまま残す。
    const resourceConfigs = [
      { name: 'commands', config: mergedConfig.commands },
      { name: 'skills', config: mergedConfig.skills },
      { name: 'agents', config: mergedConfig.agents },
    ];

    for (const { name, config } of resourceConfigs) {
      const folderPath = path.join(tmpDir, name);
      const sourceFolderPath = path.join(pluginSource, name);

      if (config) {
        if (fs.existsSync(folderPath)) {
          fs.rmSync(folderPath, { recursive: true, force: true });
        }
        await collectResources(config, pluginSource, folderPath);
      } else if (
        !fs.existsSync(sourceFolderPath) &&
        fs.existsSync(folderPath)
      ) {
        fs.rmSync(folderPath, { recursive: true, force: true });
      }
    }

    // Declared workflows keep their relative paths, so same-named files in
    // different directories do not overwrite each other, and the converted
    // manifest lists the exact files. Undeclared, the copied workflows/ stays.
    // 宣言されたワークフローは相対パスを保つので、別ディレクトリにある同名ファイルが互いに上書きされず、
    // 変換後のマニフェストには正確なファイルが列挙される。宣言が無ければ、コピーされた workflows/ がそのまま残る。
    // 【補足】`== null` は null と undefined の両方に一致する（`===` との違いに注意）。
    const workflowPaths =
      mergedConfig.workflows == null
        ? undefined
        : collectWorkflowResources(
            mergedConfig.workflows,
            pluginSource,
            tmpDir,
          );

    // Handle hooks from a file path if needed.
    // 必要ならファイルパスからフック設定を扱う。
    // 【補足】ファイルが `{ "hooks": {...} }` の形ならその中身を、そうでなければトップレベル全体をフック定義とみなす。
    if (mergedConfig.hooks && typeof mergedConfig.hooks === 'string') {
      const hooksPath = resolvePluginRelativeFile(
        pluginSource,
        mergedConfig.hooks,
      );

      if (hooksPath && fs.existsSync(hooksPath)) {
        try {
          const hooksContent = fs.readFileSync(hooksPath, 'utf-8');
          const parsedHooks = JSON.parse(hooksContent);

          let hooksData;
          if (parsedHooks.hooks && typeof parsedHooks.hooks === 'object') {
            hooksData = parsedHooks.hooks as {
              [K in HookEventName]?: HookDefinition[];
            };
          } else {
            hooksData = parsedHooks as {
              [K in HookEventName]?: HookDefinition[];
            };
          }

          mergedConfig.hooks = substituteHookVariables(hooksData, pluginSource);
        } catch (error) {
          debugLogger.warn(
            `Failed to parse hooks file ${hooksPath}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    const agentsDestDir = path.join(tmpDir, 'agents');
    await convertAgentFiles(agentsDestDir);

    const qwenConfig = convertClaudeToQwenConfig(mergedConfig);
    if (workflowPaths !== undefined) {
      qwenConfig.workflows = workflowPaths;
    }

    const qwenConfigPath = path.join(tmpDir, 'qwen-extension.json');
    fs.writeFileSync(
      qwenConfigPath,
      JSON.stringify(qwenConfig, null, 2),
      'utf-8',
    );

    return {
      config: qwenConfig,
      convertedDir: tmpDir,
    };
  } catch (error) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
      // 後片付けのエラーは無視する
    }
    throw error;
  }
}

/**
 * Converts a standalone Claude plugin to Qwen Code format. A standalone plugin
 * is a repo whose root holds `.claude-plugin/plugin.json` (no marketplace.json),
 * as produced by installing a Claude Code plugin directly from a git URL.
 *
 * MCP servers declared in a root `.mcp.json` are folded into the config when
 * plugin.json does not list them itself.
 *
 * 日本語
 * 単体の Claude プラグインを Qwen Code 形式へ変換する。単体プラグインとは、ルートに
 * `.claude-plugin/plugin.json` を持つ（marketplace.json は持たない）リポジトリのことで、
 * Claude Code のプラグインを git URL から直接インストールしたときに生じる形。
 *
 * plugin.json 自身が MCP サーバーを列挙していない場合は、ルートの `.mcp.json` で宣言された
 * MCP サーバーを設定に取り込む。
 * 【補足】呼び出し元: extension-converter.ts の convertCompatibleExtension()。
 */
export async function convertClaudePluginStandalone(
  extensionDir: string,
): Promise<{ config: ExtensionConfig; convertedDir: string }> {
  const pluginJsonPath = path.join(
    extensionDir,
    '.claude-plugin',
    'plugin.json',
  );
  if (!fs.existsSync(pluginJsonPath)) {
    throw new Error(`Plugin configuration not found at ${pluginJsonPath}`);
  }
  // The manifest may be a symlink in an untrusted clone; refuse to follow it
  // outside the package (would read an arbitrary JSON-shaped host file).
  // 信頼できないクローンではマニフェストがシンボリックリンクのことがある。パッケージ外へたどるのは拒否する
  // （さもないとホスト上の任意の JSON 形式のファイルを読んでしまう）。
  if (!realPathWithin(pluginJsonPath, extensionDir)) {
    throw new Error(
      `Plugin configuration at ${pluginJsonPath} resolves through a symlink outside the plugin`,
    );
  }

  const parsedConfig: unknown = JSON.parse(
    fs.readFileSync(pluginJsonPath, 'utf-8'),
  );
  // A plugin.json whose body is `null`, an array, or a scalar would otherwise
  // throw an opaque `Cannot read properties of null` on the deref below. Fail
  // with a clear message instead (the marketplace path tolerates this via
  // `mergeClaudeConfigs`, so guard the standalone path to match).
  // 本体が `null`・配列・スカラー値の plugin.json だと、下の参照で分かりにくい `Cannot read properties of null` が
  // 投げられてしまう。代わりに明確なメッセージで失敗させる（マーケットプレイス経路は `mergeClaudeConfigs` で
  // これを許容しているので、単体経路にも同等のガードを設ける）。
  if (
    typeof parsedConfig !== 'object' ||
    parsedConfig === null ||
    Array.isArray(parsedConfig)
  ) {
    throw new Error(
      `Invalid plugin configuration at ${pluginJsonPath}: expected a JSON object`,
    );
  }
  const mergedConfig = parsedConfig as ClaudePluginConfig;

  // 【補足】plugin.json に mcpServers が無ければ、ルートの .mcp.json（Claude Code の MCP 設定ファイル）を
  // プラグイン内に収まる場合に限って読み、その mcpServers を取り込む。
  if (!mergedConfig.mcpServers) {
    const mcpJsonPath = path.join(extensionDir, '.mcp.json');
    if (
      fs.existsSync(mcpJsonPath) &&
      realPathWithin(mcpJsonPath, extensionDir)
    ) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf-8'));
        if (
          parsed?.mcpServers &&
          typeof parsed.mcpServers === 'object' &&
          !Array.isArray(parsed.mcpServers)
        ) {
          mergedConfig.mcpServers = parsed.mcpServers as Record<
            string,
            MCPServerConfig
          >;
        } else {
          debugLogger.warn(
            `.mcp.json at ${mcpJsonPath} has no valid "mcpServers" object; skipping.`,
          );
        }
      } catch (error) {
        debugLogger.warn(
          `Failed to parse .mcp.json at ${mcpJsonPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else if (fs.existsSync(mcpJsonPath)) {
      // The file exists but resolves through a symlink outside the plugin.
      // Mirror the plugin.json skip-warning so a missing-MCP-servers
      // investigation has a breadcrumb instead of a silent drop.
      // ファイルは存在するが、プラグイン外へのシンボリックリンクとして解決される。
      // plugin.json の場合のスキップ警告にならい、MCP サーバーが無い原因を調べるときに
      // 黙って捨てられるのではなく手がかりが残るようにする。
      debugLogger.warn(
        `Ignoring .mcp.json at ${mcpJsonPath}; it resolves through a symlink outside the plugin.`,
      );
    }
  }

  return buildQwenExtensionFromPlugin(extensionDir, mergedConfig);
}

/**
 * Copies a plugin's declared workflow files into the converted extension at
 * their relative paths and returns that file list for the manifest. Reads one
 * directory level of `.js` files, every source confined to the plugin: a
 * symlink is accepted only when its target resolves inside the plugin, like
 * `collectResources`, and the copy dereferences it, so the converted extension
 * holds a regular file the workflow loader will read. Re-copying restores a
 * workflow file the commands/skills/agents remapping removed.
 *
 * 日本語
 * プラグインが宣言したワークフローファイルを、相対パスを保ったまま変換後の拡張機能へコピーし、
 * そのファイル一覧をマニフェスト用に返す。ディレクトリは 1 階層分の `.js` ファイルだけを読み、
 * すべてのソースをプラグイン内に限定する: シンボリックリンクは `collectResources` と同様に
 * リンク先がプラグイン内に解決される場合のみ受け入れ、コピー時にはリンクを実体化するので、
 * 変換後の拡張機能にはワークフローローダーが読む通常ファイルが置かれる。
 * コピーし直すことで、commands/skills/agents の再配置で消されたワークフローファイルも復元される。
 * 【補足】戻り値は '/' 区切りの相対パス（重複は Set で除外）。
 */
function collectWorkflowResources(
  resourcePaths: unknown,
  pluginRoot: string,
  destDir: string,
): string[] {
  const paths = Array.isArray(resourcePaths) ? resourcePaths : [resourcePaths];
  const collected = new Set<string>();

  const copy = (srcFile: string) => {
    const relativePath = path
      .relative(pluginRoot, srcFile)
      .split(path.sep)
      .join('/');
    if (collected.has(relativePath)) return;
    const destFile = path.join(destDir, relativePath);
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.copyFileSync(srcFile, destFile);
    collected.add(relativePath);
  };

  for (const resourcePath of paths) {
    if (typeof resourcePath !== 'string' || resourcePath.length === 0) {
      debugLogger.warn(
        'Ignoring a non-string workflows entry in plugin config',
      );
      continue;
    }
    const resolvedPath = resolvePluginRelativeFile(pluginRoot, resourcePath);
    if (!resolvedPath) continue;
    if (!fs.existsSync(resolvedPath)) {
      debugLogger.warn(`Workflow path not found: ${resolvedPath}`);
      continue;
    }
    const stat = fs.statSync(resolvedPath);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(resolvedPath).sort()) {
        if (!name.endsWith('.js')) continue;
        const srcFile = path.join(resolvedPath, name);
        if (!isRegularFileWithinPlugin(srcFile, pluginRoot)) {
          debugLogger.debug(
            `Skipping workflow file that is not a regular file inside the plugin: ${srcFile}`,
          );
          continue;
        }
        copy(srcFile);
      }
    } else if (stat.isFile() && resolvedPath.endsWith('.js')) {
      copy(resolvedPath);
    } else {
      debugLogger.warn(
        `Ignoring workflows entry that is neither a directory nor a .js file: ${resolvedPath}`,
      );
    }
  }
  return [...collected];
}

/** True when `filePath` resolves, through any symlink, to a regular file inside the plugin. （`filePath` がシンボリックリンクを含めて解決した結果、プラグイン内の通常ファイルであれば true。） */
function isRegularFileWithinPlugin(
  filePath: string,
  pluginRoot: string,
): boolean {
  try {
    // The shared containment primitive, so this rule cannot drift from the
    // other symlink guards; `isFile()` excludes the plugin root itself.
    // 共通の封じ込め判定（realPathWithin）を使うので、このルールが他のシンボリックリンク対策とずれることはない。
    // `isFile()` によりプラグインのルート自体は除外される。
    return (
      fs.statSync(filePath).isFile() && realPathWithin(filePath, pluginRoot)
    );
  } catch {
    return false;
  }
}

/**
 * Collects resources (commands, skills, agents) to a destination folder.
 * Resources are always copied unconditionally — the caller
 * (`convertClaudePluginPackage`) clears `destDir` beforehand so it can
 * honor selective sub-entry lists.
 *
 * 日本語
 * リソース（commands・skills・agents）をコピー先フォルダへ集める。
 * リソースは常に無条件でコピーされる — 呼び出し側（`convertClaudePluginPackage`）が事前に `destDir` を
 * 空にしているので、サブエントリを選択的に列挙したリストにも従える。
 * 【補足】【注意: 実装との差異】現在 destDir を事前に削除している呼び出し側は
 * `buildQwenExtensionFromPlugin`（convertClaudePluginPackage から間接的に呼ばれる）。
 * @param resourcePaths String or array of resource paths （リソースパスの文字列または配列）
 * @param pluginRoot Root directory of the plugin （プラグインのルートディレクトリ）
 * @param destDir Destination directory for collected resources （集めたリソースのコピー先ディレクトリ）
 */
async function collectResources(
  resourcePaths: string | string[],
  pluginRoot: string,
  destDir: string,
): Promise<void> {
  const paths = Array.isArray(resourcePaths) ? resourcePaths : [resourcePaths];

  // Create destination directory
  // コピー先ディレクトリを作る
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }

  // Get the destination folder name (e.g., 'commands', 'skills', 'agents')
  // コピー先フォルダの名前を得る（例: 'commands'・'skills'・'agents'）
  const destFolderName = path.basename(destDir);

  for (const resourcePath of paths) {
    // Resource paths come from an untrusted manifest; confine them to the
    // plugin so a value like "/etc/ssh" or "../../secrets" can't be copied in.
    // リソースパスは信頼できないマニフェストから来る。プラグイン内に限定し、
    // "/etc/ssh" や "../../secrets" のような値がコピーされないようにする。
    const resolvedPath = resolvePluginRelativeFile(pluginRoot, resourcePath);
    if (!resolvedPath) continue;

    if (!fs.existsSync(resolvedPath)) {
      debugLogger.warn(`Resource path not found: ${resolvedPath}`);
      continue;
    }

    const stat = fs.statSync(resolvedPath);

    if (stat.isDirectory()) {
      const dirName = path.basename(resolvedPath);

      // Determine destination layout.
      //
      // When the marketplace entry points at the *whole* resource folder
      // (e.g. `commands: ["./commands/"]`, deep-wiki style), the source
      // directory name matches the destination folder name and we want to
      // copy the directory's contents *flat* into destDir — otherwise we'd
      // end up with `tmpDir/commands/commands/...`.
      //
      // When the entry points at a sub-folder (e.g. `skills: ["./skills/xlsx"]`,
      // anthropics/skills style), we preserve the sub-folder name so each
      // entry lands at `tmpDir/skills/<sub>/`.
      //
      // Note: the caller (`convertClaudePluginPackage`) deletes destDir
      // before invoking us, so we always copy unconditionally; there is no
      // safe "already in the correct location" shortcut.
      //
      // 日本語
      // コピー先の配置を決める。
      //
      // マーケットプレイスのエントリがリソースフォルダ「全体」を指す場合（例: `commands: ["./commands/"]`、
      // deep-wiki 方式）、ソースのディレクトリ名がコピー先フォルダ名と一致するので、ディレクトリの中身を
      // destDir へ「平らに」コピーしたい — さもないと `tmpDir/commands/commands/...` になってしまう。
      //
      // エントリがサブフォルダを指す場合（例: `skills: ["./skills/xlsx"]`、anthropics/skills 方式）は、
      // サブフォルダ名を保ち、各エントリが `tmpDir/skills/<sub>/` に置かれるようにする。
      //
      // 注意: 呼び出し側（`convertClaudePluginPackage`）は呼び出す前に destDir を削除しているので、常に無条件で
      // コピーする。「既に正しい場所にある」という安全な近道は存在しない。
      const finalDestDir =
        dirName === destFolderName ? destDir : path.join(destDir, dirName);

      // Copy all files from the directory
      // ディレクトリ内のすべてのファイルをコピーする
      // 【補足】glob の dot: false により '.' で始まる隠しファイルはコピー対象外になる。
      const files = await glob('**/*', {
        cwd: resolvedPath,
        nodir: true,
        dot: false,
      });

      for (const file of files) {
        const srcFile = path.join(resolvedPath, file);
        const destFile = path.join(finalDestDir, file);

        // Check if the source is a regular file (skip sockets, FIFOs, directories behind symlinks, etc.)
        // ソースが通常ファイルか確認する（ソケット、FIFO、シンボリックリンク先のディレクトリなどはスキップ）
        try {
          // A symlink inside the resource folder can point its target outside
          // the plugin; statSync would follow it and copy the host file. Skip
          // any symlink whose real target escapes the resource directory.
          // リソースフォルダ内のシンボリックリンクはリンク先をプラグイン外に向けられる。statSync はそれをたどって
          // ホストのファイルをコピーしてしまうので、実際のリンク先がリソースディレクトリの外に出るリンクはスキップする。
          const fileLstat = fs.lstatSync(srcFile);
          if (
            fileLstat.isSymbolicLink() &&
            !realPathWithin(srcFile, resolvedPath)
          ) {
            debugLogger.warn(
              `Skipping symlink that escapes the plugin: ${srcFile}`,
            );
            continue;
          }
          const fileStat = fs.statSync(srcFile);
          if (!fileStat.isFile()) {
            debugLogger.debug(`Skipping non-regular file: ${srcFile}`);
            continue;
          }
        } catch {
          debugLogger.debug(`Failed to stat file, skipping: ${srcFile}`);
          continue;
        }

        // Ensure parent directory exists
        // 親ディレクトリが存在することを保証する
        const destFileDir = path.dirname(destFile);
        if (!fs.existsSync(destFileDir)) {
          fs.mkdirSync(destFileDir, { recursive: true });
        }

        fs.copyFileSync(srcFile, destFile);
      }
    } else {
      // File entry (e.g. `agents: ["./agents/wiki-architect.md"]`).
      // Always copy — the caller has already cleared destDir, so the
      // file is missing even when the relative path looks like it's
      // "already in the destination folder".
      // ファイルのエントリ（例: `agents: ["./agents/wiki-architect.md"]`）。
      // 常にコピーする — 呼び出し側が既に destDir を空にしているので、相対パスが
      // 「既にコピー先フォルダにある」ように見えても、ファイルは存在しない。
      const fileName = path.basename(resolvedPath);
      const destFile = path.join(destDir, fileName);
      fs.copyFileSync(resolvedPath, destFile);
    }
  }
}

/**
 * Merges marketplace plugin config with the actual plugin.json config.
 * Marketplace config takes precedence for conflicting fields.
 *
 * 日本語
 * マーケットプレイスのプラグイン設定と実際の plugin.json の設定をマージする。
 * 競合するフィールドはマーケットプレイスの設定が優先される。
 * 【補足】plugin.json のコピーを土台に、マーケットプレイス側で値が設定されている（truthy な）フィールドだけを上書きする。
 * plugin.json が無ければ name とバージョン '1.0.0' だけの土台から始める。
 * @param marketplacePlugin Marketplace plugin definition （マーケットプレイスのプラグイン定義）
 * @param pluginConfig Actual plugin.json config (optional if strict=false) （実際の plugin.json の設定（strict=false なら省略可））
 * @returns Merged Claude plugin config （マージ済みの Claude プラグイン設定）
 */
export function mergeClaudeConfigs(
  marketplacePlugin: ClaudeMarketplacePluginConfig,
  pluginConfig?: ClaudePluginConfig,
): ClaudePluginConfig {
  if (!pluginConfig && marketplacePlugin.strict === true) {
    throw new Error(
      `Plugin ${marketplacePlugin.name} requires plugin.json (strict mode)`,
    );
  }

  // Start with plugin.json config (if exists)
  // plugin.json の設定（あれば）から始める
  const merged: ClaudePluginConfig = pluginConfig
    ? { ...pluginConfig }
    : {
        name: marketplacePlugin.name,
        version: '1.0.0', // Default version if not in marketplace （マーケットプレイスに無い場合の既定バージョン）
      };

  // Overlay marketplace config (takes precedence)
  // マーケットプレイスの設定を上に重ねる（こちらが優先）
  if (marketplacePlugin.name) merged.name = marketplacePlugin.name;
  if (marketplacePlugin.version) merged.version = marketplacePlugin.version;
  if (marketplacePlugin.description)
    merged.description = marketplacePlugin.description;
  if (marketplacePlugin.author) merged.author = marketplacePlugin.author;
  if (marketplacePlugin.homepage) merged.homepage = marketplacePlugin.homepage;
  if (marketplacePlugin.repository)
    merged.repository = marketplacePlugin.repository;
  if (marketplacePlugin.license) merged.license = marketplacePlugin.license;
  if (marketplacePlugin.keywords) merged.keywords = marketplacePlugin.keywords;
  if (marketplacePlugin.dependencies !== undefined)
    merged.dependencies = marketplacePlugin.dependencies;
  if (marketplacePlugin.commands) merged.commands = marketplacePlugin.commands;
  if (marketplacePlugin.agents) merged.agents = marketplacePlugin.agents;
  if (marketplacePlugin.skills) merged.skills = marketplacePlugin.skills;
  // `null` reads as undeclared, as it does in the workflow loader.
  // ワークフローローダーと同様に、`null` は未宣言として扱う。
  if (marketplacePlugin.workflows != null)
    merged.workflows = marketplacePlugin.workflows;
  if (marketplacePlugin.hooks) merged.hooks = marketplacePlugin.hooks;
  if (marketplacePlugin.mcpServers)
    merged.mcpServers = marketplacePlugin.mcpServers;
  if (marketplacePlugin.outputStyles)
    merged.outputStyles = marketplacePlugin.outputStyles;
  if (marketplacePlugin.lspServers)
    merged.lspServers = marketplacePlugin.lspServers;

  return merged;
}

/**
 * Checks if a config object is in Claude plugin format.
 *
 * 日本語
 * 設定オブジェクトが Claude プラグイン形式かどうかを確認する。
 * 【補足】【注意: 実装との差異】実際の引数は設定オブジェクトではなく extensionDir と
 * { extensionSource, pluginName }。extensionDir の .claude-plugin/marketplace.json を読み、
 * name（文字列）・owner（オブジェクト）・plugins（配列）を持ち、その中に pluginName のプラグインがあれば true。
 * marketplace.extensionSource は参照されていない。基準コミット時点でテスト以外からの呼び出し元は見当たらない。
 * @param config Configuration object to check （確認する設定オブジェクト）
 * @returns true if config appears to be Claude format （Claude 形式とみられれば true）
 */
export function isClaudePluginConfig(
  extensionDir: string,
  marketplace: { extensionSource: string; pluginName: string },
) {
  const marketplaceConfigFilePath = path.join(
    extensionDir,
    '.claude-plugin/marketplace.json',
  );
  if (!fs.existsSync(marketplaceConfigFilePath)) {
    return false;
  }

  const marketplaceConfigContent = fs.readFileSync(
    marketplaceConfigFilePath,
    'utf-8',
  );
  const marketplaceConfig = JSON.parse(marketplaceConfigContent);

  if (typeof marketplaceConfig !== 'object' || marketplaceConfig === null) {
    return false;
  }

  const marketplaceConfigObj = marketplaceConfig as Record<string, unknown>;

  // Must have name and owner
  // name と owner が必須
  if (
    typeof marketplaceConfigObj['name'] !== 'string' ||
    typeof marketplaceConfigObj['owner'] !== 'object'
  ) {
    return false;
  }

  if (!Array.isArray(marketplaceConfigObj['plugins'])) {
    return false;
  }

  const marketplacePluginObj = marketplaceConfigObj['plugins'].find(
    (plugin: ClaudeMarketplacePluginConfig) =>
      plugin.name === marketplace.pluginName,
  );

  if (!marketplacePluginObj) return false;

  return true;
}

/**
 * Resolve plugin source from marketplace plugin configuration.
 * Returns the absolute path to the plugin source directory and whether the
 * plugin content was fetched from a source external to the marketplace
 * repository (in which case the marketplace clone's commit does not describe
 * the installed content).
 *
 * 日本語
 * マーケットプレイスのプラグイン設定からプラグインのソースを解決する。
 * プラグインのソースディレクトリの絶対パスと、プラグインの内容がマーケットプレイスのリポジトリ外の
 * 取得元から取得されたかどうか（その場合、マーケットプレイスのクローンのコミットはインストールされた内容を表さない）を返す。
 *
 * 【補足】source の種類ごとの扱い:
 *   - 文字列で http(s):// で始まる → GitHub リリースのダウンロードを試み、失敗したら git clone（外部）。
 *   - その他の文字列 → マーケットプレイス内の相対パス。外へ出ないこと（字句的にも実パスでも）を確認し、
 *     '.' 等でマーケットプレイス自体を指すならそのまま、そうでなければ pluginDir へコピー（内部）。
 *   - { source: 'github' } / { source: 'url' } → リリースのダウンロード、失敗時は clone（外部）。
 *   - { source: 'git-subdir' } → sha（優先）または ref に固定して clone し、path のサブディレクトリを返す（外部）。
 *   ダウンロード失敗時の catch では、まず中断（signal）されていないかを確認してから clone に切り替える。
 */
async function resolvePluginSource(
  pluginConfig: ClaudeMarketplacePluginConfig,
  marketplaceDir: string,
  pluginDir: string,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
  signal?: AbortSignal,
): Promise<{ pluginSource: string; externalContent: boolean }> {
  signal?.throwIfAborted();
  const source = pluginConfig.source;

  // Handle string source (relative path or URL)
  // 文字列のソース（相対パスまたは URL）を扱う
  if (typeof source === 'string') {
    // Check if it's a URL (scheme is case-insensitive, e.g. HTTPS://)
    // URL かどうか確認する（スキームは大文字小文字を区別しない。例: HTTPS://）
    const lowerSource = source.toLowerCase();
    if (
      lowerSource.startsWith('http://') ||
      lowerSource.startsWith('https://')
    ) {
      // Download from URL
      // URL からダウンロードする
      const installMetadata: ExtensionInstallMetadata = {
        source,
        type: 'git',
        originSource: 'Claude',
        networkPolicy,
      };
      try {
        await downloadFromGitHubRelease(installMetadata, pluginDir, signal);
      } catch {
        signal?.throwIfAborted();
        await cloneFromGit(installMetadata, pluginDir, signal);
      }
      return { pluginSource: pluginDir, externalContent: true };
    }

    // Relative path within marketplace. Confine it: a manifest source like
    // "../../../../etc/ssh" must not resolve outside the marketplace dir.
    // マーケットプレイス内の相対パス。これを封じ込める: "../../../../etc/ssh" のようなマニフェストの
    // source がマーケットプレイスのディレクトリ外へ解決されてはならない。
    const pluginRoot = marketplaceDir;
    const sourcePath = path.join(pluginRoot, source);
    const resolvedSource = path.resolve(sourcePath);
    const marketplaceBase = path.resolve(marketplaceDir);
    if (
      resolvedSource !== marketplaceBase &&
      !resolvedSource.startsWith(marketplaceBase + path.sep)
    ) {
      throw new Error(
        `Plugin source "${sanitizeForError(source)}" escapes the marketplace directory`,
      );
    }

    if (!fs.existsSync(sourcePath)) {
      throw new Error(
        `Plugin source not found at ${sanitizeForError(sourcePath)}`,
      );
    }

    // The lexical check is string-only; reject a source that reaches outside
    // the marketplace dir through a symlink before copying it in.
    // 字句的なチェックは文字列のみ。コピーする前に、シンボリックリンク経由でマーケットプレイスの
    // ディレクトリ外へ届くソースを拒否する。
    if (!realPathWithin(sourcePath, marketplaceDir)) {
      throw new Error(
        `Plugin source "${sanitizeForError(source)}" resolves through a symlink outside the marketplace directory`,
      );
    }

    // If source path equals marketplace dir (source is '.' or ''),
    // return marketplaceDir directly to avoid copying to subdirectory of self
    // ソースのパスがマーケットプレイスのディレクトリと等しい（source が '.' や ''）場合は、
    // 自分自身のサブディレクトリへコピーするのを避けるため、marketplaceDir をそのまま返す
    if (path.resolve(sourcePath) === path.resolve(marketplaceDir)) {
      return { pluginSource: marketplaceDir, externalContent: false };
    }

    // Copy to plugin directory
    // プラグインディレクトリへコピーする
    await fs.promises.cp(sourcePath, pluginDir, { recursive: true });
    return { pluginSource: pluginDir, externalContent: false };
  }

  // Handle object source (github or url)
  // オブジェクトのソース（github または url）を扱う
  if (source.source === 'github') {
    const installMetadata: ExtensionInstallMetadata = {
      source: `https://github.com/${source.repo}`,
      type: 'git',
      networkPolicy,
    };
    try {
      await downloadFromGitHubRelease(installMetadata, pluginDir, signal);
    } catch {
      signal?.throwIfAborted();
      await cloneFromGit(installMetadata, pluginDir, signal);
    }
    return { pluginSource: pluginDir, externalContent: true };
  }

  if (source.source === 'url') {
    const installMetadata: ExtensionInstallMetadata = {
      source: source.url,
      type: 'git',
      networkPolicy,
    };
    try {
      await downloadFromGitHubRelease(installMetadata, pluginDir, signal);
    } catch {
      signal?.throwIfAborted();
      await cloneFromGit(installMetadata, pluginDir, signal);
    }
    return { pluginSource: pluginDir, externalContent: true };
  }

  if (source.source === 'git-subdir') {
    // The plugin lives in a subdirectory of a git repository. Clone the repo
    // (pinned to the provided ref/sha when present) and return the subdir.
    // プラグインは git リポジトリのサブディレクトリにある。リポジトリをクローンし
    // （ref/sha が指定されていればそれに固定）、そのサブディレクトリを返す。
    const installMetadata: ExtensionInstallMetadata = {
      source: source.url,
      type: 'git',
      // Prefer the immutable SHA pin when present; fall back to a named ref.
      // 不変の SHA 固定があればそれを優先し、無ければ名前付きの ref にフォールバックする。
      ref: source.sha || source.ref,
      originSource: 'Claude',
      networkPolicy,
    };
    await cloneFromGit(installMetadata, pluginDir, signal);
    // `source.path` comes from an untrusted manifest. Confine it to the cloned
    // repo so a value like "../../.ssh" (or an absolute path) cannot escape.
    // `source.path` は信頼できないマニフェストから来る。クローンしたリポジトリ内に限定し、
    // "../../.ssh"（や絶対パス）のような値で外へ出られないようにする。
    if (!source.path || source.path === '.' || path.isAbsolute(source.path)) {
      throw new Error(
        `Invalid plugin subdirectory "${sanitizeForError(String(source.path))}" for ${sanitizeForError(source.url)}`,
      );
    }
    const subDir = path.resolve(pluginDir, source.path);
    const repoRoot = path.resolve(pluginDir);
    if (!subDir.startsWith(repoRoot + path.sep)) {
      throw new Error(
        `Plugin subdirectory "${sanitizeForError(source.path)}" escapes the repository root of ${sanitizeForError(source.url)}`,
      );
    }
    if (!fs.existsSync(subDir)) {
      throw new Error(
        `Plugin subdirectory "${sanitizeForError(source.path)}" not found in ${sanitizeForError(source.url)} (ref: ${sanitizeForError(source.ref ?? source.sha ?? 'HEAD')})`,
      );
    }
    // The lexical `startsWith` check above is string-only; `cloneFromGit`
    // checks out symlinks on macOS/Linux, so a hostile repo can commit the
    // subdir as a symlink whose name stays inside the clone but whose target
    // escapes it (e.g. `evil -> /etc`). Re-verify the real path before
    // returning it as the copy source.
    // 上の字句的な `startsWith` チェックは文字列のみ。`cloneFromGit` は macOS/Linux ではシンボリックリンクを
    // チェックアウトするので、悪意あるリポジトリは、名前はクローン内に収まるがリンク先は外へ出る
    // シンボリックリンク（例: `evil -> /etc`）としてサブディレクトリをコミットできる。
    // コピー元として返す前に実パスで再検証する。
    if (!realPathWithin(subDir, pluginDir)) {
      throw new Error(
        `Plugin subdirectory "${sanitizeForError(source.path)}" resolves through a symlink outside the repository root of ${sanitizeForError(source.url)}`,
      );
    }
    return { pluginSource: subDir, externalContent: true };
  }

  throw new Error(`Unsupported plugin source type: ${JSON.stringify(source)}`);
}
