/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  parseAgentMarkdown,
  markdownToAgentDefinition,
  loadAgentsFromDirectory,
  loadAgentsFromPath,
  parseAgentsFromJson,
  parseAgentsFromSdkInitialize,
  AgentLoadError,
} from './agentLoader.js';
import {
  RESOLVED_AGENT_REASONING,
  type LocalAgentDefinition,
} from '../types.js';
import {
  SHELL_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  GLOB_TOOL_NAME,
} from '../../tools/tool-names.js';

// 【補足】このファイルの役割: agentLoader.ts（サブエージェント定義のローダー）のテスト。
// サブエージェントは主に「YAML フロントマター付き Markdown ファイル」で定義される。例:
//   ---
//   name: my-agent            ← エージェント名
//   description: ...          ← 親が委譲先を選ぶための説明（必須）
//   tools: "Read, Glob"       ← 使えるツール（CSV 文字列）
//   ---
//   You are ...               ← 本文がシステムプロンプトになる
// 検証の流れ:
//   1. parseAgentMarkdown: ファイルを読み、フロントマターを解析・検証して中間データ（DTO）にする
//   2. markdownToAgentDefinition: DTO を内部表現 AgentDefinition（promptConfig / modelConfig など）に変換
//   3. loadAgentsFromDirectory / loadAgentsFromPath: ディレクトリやプラグインからまとめて読み込む
//   4. parseAgentsFromJson / parseAgentsFromSdkInitialize: CLI の --agents や SDK から渡される定義
// ファイル系のテストは OS の一時ディレクトリに実ファイルを書いて読ませる（モックより実挙動に近い）。

describe('loader', () => {
  const MODEL_ALIAS_PRO = 'qwen-pro';
  let tempDir: string;

  // 【補足】テストごとに専用の一時ディレクトリを作り（mkdtemp は一意な名前を付ける）、終了後に丸ごと削除する。
  // テスト間でファイルが混ざらないようにするため。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-test-'));
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】一時ディレクトリにエージェント定義ファイルを書き出し、そのパスを返すヘルパー。
  async function writeAgentMarkdown(content: string, fileName = 'test.md') {
    const filePath = path.join(tempDir, fileName);
    await fs.writeFile(filePath, content);
    return filePath;
  }

  // 【補足】Markdown ファイルの解析と検証。成功時はフロントマターの値＋本文（system_prompt）を持つ配列を返し、
  // フロントマターが無い・YAML が壊れている・必須項目（description）が無い場合は AgentLoadError を投げる。
  describe('parseAgentMarkdown', () => {
    it('should parse a valid markdown agent file', async () => {
      const filePath = await writeAgentMarkdown(`---
name: test-agent-md
description: A markdown agent
---
You are a markdown agent.`);

      const result = await parseAgentMarkdown(filePath);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        name: 'test-agent-md',
        description: 'A markdown agent',
        kind: 'local',
        system_prompt: 'You are a markdown agent.',
      });
    });

    it('should parse frontmatter with tools and model config', async () => {
      const filePath = await writeAgentMarkdown(`---
name: complex-agent
description: A complex markdown agent
tools: "${SHELL_TOOL_NAME}"
model: gemini-pro
temperature: 0.7
---
System prompt content.`);

      const result = await parseAgentMarkdown(filePath);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        name: 'complex-agent',
        description: 'A complex markdown agent',
        tools: SHELL_TOOL_NAME,
        model: 'gemini-pro',
        temperature: 0.7,
        system_prompt: 'System prompt content.',
      });
    });

    it('should parse frontmatter with mcpServers', async () => {
      const filePath = await writeAgentMarkdown(`---
name: mcp-agent
description: An agent with MCP servers
mcpServers:
  test-server:
    command: node
    args: [server.js]
    include_tools: [tool1, tool2]
---
System prompt content.`);

      const result = await parseAgentMarkdown(filePath);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        name: 'mcp-agent',
        description: 'An agent with MCP servers',
        mcpServers: {
          'test-server': {
            command: 'node',
            args: ['server.js'],
            include_tools: ['tool1', 'tool2'],
          },
        },
      });
    });

    it('should throw AgentLoadError if frontmatter is missing', async () => {
      const filePath = await writeAgentMarkdown(`Just some markdown content.`);
      await expect(parseAgentMarkdown(filePath)).rejects.toThrow(
        AgentLoadError,
      );
      await expect(parseAgentMarkdown(filePath)).rejects.toThrow(
        'Missing mandatory YAML frontmatter',
      );
    });

    it('should throw AgentLoadError if frontmatter is invalid YAML', async () => {
      const filePath = await writeAgentMarkdown(`---
[
---
Body`);
      await expect(parseAgentMarkdown(filePath)).rejects.toThrow(
        AgentLoadError,
      );
      await expect(parseAgentMarkdown(filePath)).rejects.toThrow(
        'YAML frontmatter parsing failed',
      );
    });

    it('should throw AgentLoadError if validation fails (missing required field)', async () => {
      const filePath = await writeAgentMarkdown(`---
name: test-agent
# missing description
---
Body`);
      await expect(parseAgentMarkdown(filePath)).rejects.toThrow(
        /Validation failed/,
      );
    });

    // 【補足】名前はスラッグ（小文字・ハイフン区切り）である必要はなく、空白や非 ASCII 文字も受け付ける。
    it('should accept agent names that are not slugs (e.g. spaces, non-ASCII)', async () => {
      const filePath = await writeAgentMarkdown(`---
name: Invalid Name With Spaces
description: Test
---
Body`);
      const result = await parseAgentMarkdown(filePath);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        name: 'Invalid Name With Spaces',
      });
    });

    // 【補足】エージェントの種類（kind）は 'kind: local' の明示、または tools のようなローカル専用キーの
    // 存在から推定される。推定した種類のスキーマのエラーだけを表示し、無関係な種類のエラーで
    // メッセージを分かりにくくしないことを確認する。未知のキーはエラーにせず黙って捨てる。
    describe('error formatting and kind inference', () => {
      it('should only show local agent errors when kind is inferred as local (via kind field)', async () => {
        const filePath = await writeAgentMarkdown(`---
kind: local
name: invalid-local
# missing description
---
Body`);
        const error = await parseAgentMarkdown(filePath).catch((e) => e);
        expect(error).toBeInstanceOf(AgentLoadError);
        expect(error.message).toContain('Validation failed');
        expect(error.message).toContain(
          'description: Invalid input: expected string, received undefined',
        );
      });

      it('should only show local agent errors when kind is inferred as local (via local-specific keys)', async () => {
        const filePath = await writeAgentMarkdown(`---
name: invalid-local
# missing description
tools: "${SHELL_TOOL_NAME}"
---
Body`);
        const error = await parseAgentMarkdown(filePath).catch((e) => e);
        expect(error).toBeInstanceOf(AgentLoadError);
        expect(error.message).toContain('Validation failed');
        expect(error.message).toContain(
          'description: Invalid input: expected string, received undefined',
        );
      });

      it('should silently strip unknown keys (no strict mode)', async () => {
        const filePath = await writeAgentMarkdown(`---
kind: local
name: my-agent
description: test
unknown_field: true
---
Body`);
        const result = await parseAgentMarkdown(filePath);
        expect(result).toHaveLength(1);
        expect(result[0]).toMatchObject({
          kind: 'local',
          name: 'my-agent',
          description: 'test',
        });
        // unknown_field should be silently stripped
        // unknown_field は何も言わずに取り除かれるべき
        expect(result[0]).not.toHaveProperty('unknown_field');
      });
    });
  });

  // 【補足】解析済み DTO（フロントマターのフラットな項目）から内部の AgentDefinition への変換。
  // 主な対応: system_prompt → promptConfig.systemPrompt、model → modelConfig.model（省略時 'inherit'）、
  // temperature → modelConfig.generateContentConfig、tools / disallowedTools / skills の CSV → 配列、
  // maxTurns / timeoutMins → runConfig。入力スキーマは常に「query: 文字列」1 つの形で合成される。
  describe('markdownToAgentDefinition', () => {
    it('should convert valid Markdown DTO to AgentDefinition with defaults', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'test-agent',
        description: 'A test agent',
        system_prompt: 'You are a test agent.',
      };

      const result = markdownToAgentDefinition(markdown);
      expect(result).toMatchObject({
        name: 'test-agent',
        description: 'A test agent',
        promptConfig: {
          systemPrompt: 'You are a test agent.',
          query: undefined,
        },
        modelConfig: {
          model: 'inherit',
        },
        inputConfig: {
          inputSchema: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                description: 'The task for the agent.',
              },
            },
            required: [],
          },
        },
      });
      expect(result.modelConfig.generateContentConfig).toBeUndefined();
    });

    // 【補足】temperature だけを指定したら generateContentConfig にはそれだけが入り、
    // topP などの他のサンプリング設定を勝手に補わない（モデル既定値を壊さないため）。
    it('should preserve an explicit temperature without synthesizing other sampling fields', () => {
      const result = markdownToAgentDefinition({
        kind: 'local' as const,
        name: 'temperature-agent',
        description: 'An agent with explicit sampling',
        temperature: 0.7,
        system_prompt: 'You are a test agent.',
      }) as LocalAgentDefinition;

      expect(result.modelConfig.generateContentConfig).toEqual({
        temperature: 0.7,
      });
    });

    it('should pass through model aliases', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'test-agent',
        description: 'A test agent',
        model: MODEL_ALIAS_PRO,
        system_prompt: 'You are a test agent.',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(result.modelConfig.model).toBe(MODEL_ALIAS_PRO);
    });

    // 【補足】MCP サーバー設定は変換時にキー名が snake_case から camelCase へ変わる（include_tools → includeTools）。
    it('should convert mcp_servers in local agent', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'mcp-agent',
        description: 'An agent with MCP servers',
        mcpServers: [
          {
            'test-server': {
              command: 'node',
              args: ['server.js'],
              include_tools: ['tool1'],
            },
          },
        ],
        system_prompt: 'prompt',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(result.kind).toBe('local');
      expect(result.mcpServers).toBeDefined();
      expect(result.mcpServers).toHaveLength(1);
      const firstSpec = result.mcpServers![0] as Record<string, unknown>;
      expect(firstSpec['test-server']).toMatchObject({
        command: 'node',
        args: ['server.js'],
        includeTools: ['tool1'],
      });
    });

    it('should pass through unknown model names (e.g. auto)', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'test-agent',
        description: 'A test agent',
        model: 'auto',
        system_prompt: 'You are a test agent.',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(result.modelConfig.model).toBe('auto');
    });

    it('should parse CSV tools string into array', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'csv-tools-agent',
        description: 'Agent with CSV tools',
        tools: `${READ_FILE_TOOL_NAME}, ${GLOB_TOOL_NAME}, edit_file`,
        system_prompt: 'prompt',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(result.toolConfig?.tools).toEqual([
        READ_FILE_TOOL_NAME,
        GLOB_TOOL_NAME,
        'edit_file',
      ]);
    });

    it('should parse disallowedTools CSV string', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'disallowed-tools-agent',
        description: 'Agent with disallowed tools',
        tools: '*',
        disallowedTools: `${SHELL_TOOL_NAME}, bash_command`,
        system_prompt: 'prompt',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(result.disallowedTools).toEqual([SHELL_TOOL_NAME, 'bash_command']);
    });

    it('should parse skills CSV string', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'skills-agent',
        description: 'Agent with skills whitelist',
        skills: 'commit, review-pr',
        system_prompt: 'prompt',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(result.skills).toEqual(['commit', 'review-pr']);
    });

    // 【補足】effort（推論の努力度: low〜max）は値をそのまま保持するだけで、この段階では
    // thinkingConfig（モデル固有の推論設定）への変換や RESOLVED_AGENT_REASONING の解決をしない。
    // どのモデルで動くかは実行時に決まるため、変換は実行時に遅らせる設計。
    it('should preserve effort input without resolving runtime reasoning', () => {
      const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

      for (const effort of efforts) {
        const markdown = {
          kind: 'local' as const,
          name: `effort-${effort}-agent`,
          description: `Agent with ${effort} effort`,
          effort,
          system_prompt: 'prompt',
        };

        const result = markdownToAgentDefinition(
          markdown,
        ) as LocalAgentDefinition;
        expect(result.effort).toBe(effort);
        expect(
          result.modelConfig.generateContentConfig?.['thinkingConfig'],
        ).toBeUndefined();
        expect(result[RESOLVED_AGENT_REASONING]).toBeUndefined();
      }
    });

    it('should not add thinkingConfig when effort is not specified', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'no-effort-agent',
        description: 'Agent without effort',
        system_prompt: 'prompt',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(
        result.modelConfig.generateContentConfig?.['thinkingConfig'],
      ).toBeUndefined();
    });

    it('should store initialPrompt on definition but not in promptConfig.query', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'initial-prompt-agent',
        description: 'Agent with initialPrompt',
        initialPrompt: 'Start by analyzing the codebase structure',
        system_prompt: 'prompt',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      // initialPrompt should NOT be mapped to promptConfig.query (it is only
      // used when the agent runs as the main-thread / session agent).
      //
      // 日本語
      // initialPrompt は promptConfig.query に対応付けてはいけない（これはエージェントが
      // メインスレッド／セッションのエージェントとして動くときにだけ使われる）。
      // 【補足】サブエージェントとして呼ばれる場合は親からの依頼文が query になるため、ここで埋めると上書きしてしまう。
      expect(result.promptConfig.query).toBeUndefined();
      expect(result.initialPrompt).toBe(
        'Start by analyzing the codebase structure',
      );
    });

    it('should pass through color field', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'colored-agent',
        description: 'Agent with color',
        color: 'red' as const,
        system_prompt: 'prompt',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(result.color).toBe('red');
    });

    it('should use maxTurns and timeoutMins (camelCase)', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'camel-case-agent',
        description: 'Agent with camelCase config',
        maxTurns: 50,
        timeoutMins: 20,
        system_prompt: 'prompt',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(result.runConfig?.maxTurns).toBe(50);
      expect(result.runConfig?.maxTimeMinutes).toBe(20);
    });

    // 【補足】permissionMode / hooks / memory / background / isolation などの実行時設定は、
    // ローダーではそのまま通す。プラグイン由来の場合の危険な項目の除去は別処理
    // （pluginAgentPolicy.ts の stripUnsafePluginFields）が担当する。
    it('should pass through runtime fields', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'schema-only-agent',
        description: 'Agent with schema-only fields',
        permissionMode: 'ask',
        hooks: {
          PreToolUse: [
            {
              matcher: 'Edit',
              hooks: [{ type: 'command' as const, command: 'echo started' }],
            },
          ],
        },
        memory: 'user' as const,
        background: true,
        isolation: 'worktree' as const,
        system_prompt: 'prompt',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(result.permissionMode).toBe('ask');
      expect(result.hooks).toEqual({
        PreToolUse: [
          {
            matcher: 'Edit',
            hooks: [{ type: 'command', command: 'echo started' }],
          },
        ],
      });
      expect(result.memory).toBe('user');
      expect(result.background).toBe(true);
      expect(result.isolation).toBe('worktree');
    });

    // 【補足】コマンドフックの exec 形式（command と args を分けて渡す。シェルを介さないのでクォートの問題が無い）
    // の args が、'${QWEN_PROJECT_DIR}' のような変数参照も含めてそのまま保持されることを確認する。
    // 変数展開はフック実行時に行うので、ここでは展開しない。
    it('should pass through args on command hooks for exec form', () => {
      const markdown = {
        kind: 'local' as const,
        name: 'exec-form-agent',
        description: 'Agent with an exec-form command hook',
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                {
                  type: 'command' as const,
                  command: '/bin/echo',
                  args: ['hi', '${QWEN_PROJECT_DIR}'],
                },
              ],
            },
          ],
        },
        system_prompt: 'prompt',
      };

      const result = markdownToAgentDefinition(
        markdown,
      ) as LocalAgentDefinition;
      expect(result.hooks).toEqual({
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              {
                type: 'command',
                command: '/bin/echo',
                args: ['hi', '${QWEN_PROJECT_DIR}'],
              },
            ],
          },
        ],
      });
    });

    // 【補足】未知のツール名（some_custom_tool）でも読み込み時には拒否しない。MCP ツールなど
    // 実行時にしか存在が分からないツールがあるため、ツール名の検証は実行時まで遅らせる。
    it('should not reject tool names at parse time (validation deferred to runtime)', async () => {
      const filePath = await writeAgentMarkdown(`---
name: invalid-tools-agent
description: Agent with unusual tool names
tools: "${READ_FILE_TOOL_NAME}, some_custom_tool, ${GLOB_TOOL_NAME}"
---
System prompt.`);

      const result = await parseAgentMarkdown(filePath);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        name: 'invalid-tools-agent',
        tools: `${READ_FILE_TOOL_NAME}, some_custom_tool, ${GLOB_TOOL_NAME}`,
      });
    });
  });

  // 【補足】ディレクトリ単位の読み込み。対象は .md ファイルのみで、'_' で始まるファイルは隠しファイルとして無視する。
  // 存在しないディレクトリは空の結果、壊れたファイルは他を止めずに errors に集める（1 つの不備で全滅させない）。
  describe('loadAgentsFromDirectory', () => {
    it('should load definitions from a directory (Markdown only)', async () => {
      await writeAgentMarkdown(
        `---
name: agent-1
description: Agent 1
---
Prompt 1`,
        'valid.md',
      );

      // Create a non-supported file
      // 対象外の拡張子のファイルを作る
      await fs.writeFile(path.join(tempDir, 'other.txt'), 'content');

      // Create a hidden file
      // 隠しファイル（先頭が '_'）を作る
      await writeAgentMarkdown(
        `---
name: hidden
description: Hidden
---
Hidden`,
        '_hidden.md',
      );

      const result = await loadAgentsFromDirectory(tempDir);
      expect(result.agents).toHaveLength(1);
      expect(result.agents[0].name).toBe('agent-1');
      expect(result.errors).toHaveLength(0);
    });

    it('should return empty result if directory does not exist', async () => {
      const nonExistentDir = path.join(tempDir, 'does-not-exist');
      const result = await loadAgentsFromDirectory(nonExistentDir);
      expect(result.agents).toHaveLength(0);
      expect(result.errors).toHaveLength(0);
    });

    it('should capture errors for malformed individual files', async () => {
      // Create a malformed Markdown file
      // 形式が壊れた（フロントマターの無い）Markdown ファイルを作る
      await writeAgentMarkdown('invalid markdown', 'malformed.md');

      const result = await loadAgentsFromDirectory(tempDir);
      expect(result.agents).toHaveLength(0);
      expect(result.errors).toHaveLength(1);
    });
  });

  // 【補足】プラグインのエージェント指定はファイルでもディレクトリでもよく、loadAgentsFromPath が両方を
  // 同じ入口で扱う。pluginName を渡すと名前に 'プラグイン名:' の接頭辞が付く（他と名前が衝突しないように）。
  // パスが既に存在しない場合はエラーではなく undefined を返す。
  describe('loadAgentsFromPath', () => {
    it('dispatches Markdown files and directories through the same entry point', async () => {
      const filePath = await writeAgentMarkdown(`---
name: shared-source-agent
description: Shared source agent
---
Prompt`);

      const fileResult = await loadAgentsFromPath(filePath, {
        pluginName: 'demo-plugin',
      });
      const directoryResult = await loadAgentsFromPath(tempDir, {
        pluginName: 'demo-plugin',
      });

      expect(fileResult).toMatchObject({
        sourceType: 'file',
        errors: [],
        agents: [{ name: 'demo-plugin:shared-source-agent' }],
      });
      expect(directoryResult).toMatchObject({
        sourceType: 'directory',
        errors: [],
        agents: [{ name: 'demo-plugin:shared-source-agent' }],
      });
    });

    it('returns undefined when the source path no longer exists', async () => {
      await expect(
        loadAgentsFromPath(path.join(tempDir, 'missing.md')),
      ).resolves.toBeUndefined();
    });
  });

  // 【補足】ファイル以外から渡されるインライン定義: CLI の --agents フラグの JSON 文字列と、
  // SDK の initialize リクエストのオブジェクト。どちらもキーがエージェント名になり、
  // background / memory / isolation といった実行時フィールドが落とされずに保持されることを確認する。
  describe('inline agent definitions', () => {
    it('preserves background runtime fields from --agents JSON', () => {
      const [agent] = parseAgentsFromJson(
        JSON.stringify({
          worker: {
            description: 'Background worker',
            prompt: 'Work independently.',
            background: true,
            memory: 'project',
            isolation: 'worktree',
          },
        }),
      );

      expect(agent).toMatchObject({
        name: 'worker',
        background: true,
        memory: 'project',
        isolation: 'worktree',
      });
    });

    it('preserves background runtime fields from SDK initialize', () => {
      const [agent] = parseAgentsFromSdkInitialize({
        worker: {
          description: 'Background worker',
          prompt: 'Work independently.',
          background: true,
          memory: 'local',
        },
      });

      expect(agent).toMatchObject({
        name: 'worker',
        background: true,
        memory: 'local',
      });
    });
  });
});
