/**
 * Unit tests for queryOptionsSchema validation
 *
 * 日本語
 * queryOptionsSchema のバリデーション（入力検証）に対するユニットテスト。
 */

// 【補足】このファイルの役割:
// SDK の query() に渡すオプションを検証する Zod スキーマ QueryOptionsSchema
// （src/types/queryOptionsSchema.ts）の受理/拒否ルールを網羅的に確認する。
// このスキーマは src/query/createQuery.ts で利用者のオプションを検証するのに使われ、
// ここで弾かれた値は CLI サブプロセスの起動前にエラーになる。
// Zod の safeParse() は例外を投げず { success, data | error } を返す（Java の Bean Validation で
// 違反リストを受け取るイメージ）。parse() は失敗時に例外を投げる。

import { describe, expect, it } from 'vitest';
import { QueryOptionsSchema } from '../../src/types/queryOptionsSchema.js';

describe('QueryOptionsSchema', () => {
  // 【補足】MCP サーバー設定の appResourceMaxBytes / appResourceTimeoutMs が、
  // 0 や小数でも丸められたり削除されたりせず、そのまま parse 結果に残ることを確認する。
  it('retains App resource limits in parsed MCP configuration', () => {
    const server = {
      httpUrl: 'https://example.com/mcp',
      appResourceMaxBytes: 0,
      appResourceTimeoutMs: 150.9,
    };
    expect(
      QueryOptionsSchema.parse({ mcpServers: { apps: server } }).mcpServers?.[
        'apps'
      ],
    ).toEqual(server);
  });

  it('accepts empty options', () => {
    const result = QueryOptionsSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  // 【補足】MCP のバージョンネゴシエーション方針は 'legacy' と 'auto' のみ許可され、
  // それ以外（'modern' など）は列挙値外として拒否されることを確認する。
  it('accepts automatic and legacy MCP negotiation policies', () => {
    expect(
      QueryOptionsSchema.safeParse({
        mcpServers: {
          legacy: { command: 'node', versionNegotiation: 'legacy' },
        },
      }).success,
    ).toBe(true);
    expect(
      QueryOptionsSchema.safeParse({
        mcpServers: {
          automatic: { command: 'node', versionNegotiation: 'auto' },
        },
      }).success,
    ).toBe(true);
    expect(
      QueryOptionsSchema.safeParse({
        mcpServers: {
          invalid: { command: 'node', versionNegotiation: 'modern' },
        },
      }).success,
    ).toBe(false);
  });

  // 【補足】fallbackModel（主モデルが使えないときの代替モデル一覧）は最大 3 件まで。
  // 上限ちょうどは許可、超過は拒否という境界値テストのペア。
  it('accepts fallbackModel with up to 3 models', () => {
    const result = QueryOptionsSchema.safeParse({
      fallbackModel: ['a', 'b', 'c'],
    });
    expect(result.success).toBe(true);
  });

  it('rejects fallbackModel with more than 3 models', () => {
    const result = QueryOptionsSchema.safeParse({
      fallbackModel: ['a', 'b', 'c', 'd'],
    });
    expect(result.success).toBe(false);
  });

  // 【補足】空白だけの proxy 文字列は「未指定」と紛らわしいため拒否されることを確認する。
  it('rejects empty proxy string', () => {
    const result = QueryOptionsSchema.safeParse({ proxy: '   ' });
    expect(result.success).toBe(false);
  });

  it('accepts extraArgs with non-reserved flags', () => {
    const result = QueryOptionsSchema.safeParse({
      extraArgs: ['--verbose', '--some-flag'],
    });
    expect(result.success).toBe(true);
  });

  // 【補足】extraArgs は CLI に追加で渡す任意フラグだが、SDK 自身が制御するフラグ
  // （入出力形式、モデル、認証、承認モード、サンドボックス、セッション再開など）を
  // 上書きされると SDK とCLI 間のプロトコルや安全設定が壊れるため「予約フラグ」として拒否する。
  // it.each は配列の各要素でテストを 1 件ずつ生成する（JUnit の @ParameterizedTest 相当）。
  // エラーの path と message まで検証し、利用者に原因が分かるメッセージになっているかも確認する。
  it.each([
    '--input-format',
    '--output-format',
    '-o',
    '--channel',
    '--model',
    '-m',
    '--auth-type',
    '--approval-mode',
    '--yolo',
    '-y',
    '--insecure',
    '--allowed-tools',
    '--exclude-tools',
    '--resume',
    '-r',
    '--continue',
    '-c',
    '--session-id',
    '--proxy',
    '--openai-base-url',
    '--mcp-config',
    '--prompt',
    '-p',
    '--prompt-interactive',
    '-i',
    '--add-dir',
    '--extensions',
    '-e',
    '--sandbox',
    '-s',
    '--no-sandbox',
    '--no-insecure',
    '--no-safe-mode',
    '--sandbox-image',
    '--fork-session',
    '--max-tool-calls',
    '--max-subagent-depth',
    '--max-session-turns',
    '--system-prompt',
    '--append-system-prompt',
    '--include-directories',
    '--allowed-mcp-server-names',
    '--disabled-slash-commands',
    '--include-partial-messages',
  ])('rejects extraArgs containing reserved flag %s', (flag) => {
    const result = QueryOptionsSchema.safeParse({ extraArgs: [flag] });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]).toMatchObject({
        path: ['extraArgs'],
        message: `extraArgs cannot contain reserved flag: ${flag}`,
      });
    }
  });

  // 【補足】追加されたオプション群を同時に指定しても、相互の制約に引っかからず通ることを確認する。
  it('accepts all new option fields together', () => {
    const result = QueryOptionsSchema.safeParse({
      forkSession: true,
      resume: 'session-123',
      maxToolCalls: 10,
      maxSubagentDepth: 3,
      includeDirectories: ['/tmp/a'],
      extraArgs: ['--verbose'],
      extensions: ['ext1'],
      allowedMcpServerNames: ['server1'],
      fallbackModel: ['model-a'],
      proxy: 'http://localhost:8080',
      sandbox: true,
      safeMode: true,
      insecure: false,
      worktree: false,
      disabledSlashCommands: ['cmd1'],
    });
    expect(result.success).toBe(true);
  });

  // 【補足】forkSession（既存セッションを分岐して新セッションにする）は、分岐元を示す
  // resume か continue が無いと意味を成さないため、組み合わせ検証（refine）で拒否される。
  it('rejects forkSession without resume or continue', () => {
    const result = QueryOptionsSchema.safeParse({ forkSession: true });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain(
        'forkSession requires resume or continue',
      );
    }
  });

  it('accepts forkSession with continue', () => {
    const result = QueryOptionsSchema.safeParse({
      forkSession: true,
      continue: true,
    });
    expect(result.success).toBe(true);
  });

  // 【補足】これらの配列オプションは CLI 引数ではカンマ区切りで 1 つの値に連結されて渡されるため、
  // 要素にカンマが含まれると CLI 側で別要素に分割されてしまう。それを防ぐために拒否する。
  it.each([
    'includeDirectories',
    'extensions',
    'allowedMcpServerNames',
    'fallbackModel',
    'disabledSlashCommands',
  ])('rejects %s items containing commas', (field) => {
    const result = QueryOptionsSchema.safeParse({
      [field]: ['valid', 'invalid,comma'],
    });
    expect(result.success).toBe(false);
  });

  // 【補足】maxSubagentDepth（サブエージェントの入れ子の最大深さ）は 1〜100 の範囲。
  // 以下 3 件で下限外・上限外・境界値を確認する。
  it('rejects maxSubagentDepth of 0', () => {
    const result = QueryOptionsSchema.safeParse({ maxSubagentDepth: 0 });
    expect(result.success).toBe(false);
  });

  it('rejects maxSubagentDepth of 101', () => {
    const result = QueryOptionsSchema.safeParse({ maxSubagentDepth: 101 });
    expect(result.success).toBe(false);
  });

  it('accepts maxSubagentDepth boundary values 1 and 100', () => {
    expect(QueryOptionsSchema.safeParse({ maxSubagentDepth: 1 }).success).toBe(
      true,
    );
    expect(
      QueryOptionsSchema.safeParse({ maxSubagentDepth: 100 }).success,
    ).toBe(true);
  });

  it('accepts continue field', () => {
    const result = QueryOptionsSchema.safeParse({ continue: true });
    expect(result.success).toBe(true);
  });

  // 【補足】`--flag=value` 形式で予約フラグを渡して検査をすり抜けることを防いでいるかを確認する。
  // フラグ名部分（= の前）で判定されるはず。
  it.each([
    '--model=qwen-max',
    '--auth-type=openai',
    '--approval-mode=yolo',
    '--insecure=true',
    '--proxy=http://localhost:8080',
  ])('rejects extraArgs with --flag=value syntax: %s', (flag) => {
    const result = QueryOptionsSchema.safeParse({ extraArgs: [flag] });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain('reserved flag');
    }
  });

  // 【補足】承認スキップ（--yolo）や API キー/接続先の差し替え、プロンプト・入力ファイル注入など、
  // 安全性に関わる危険なフラグも予約扱いで拒否されることを確認する。
  it.each([
    '--yolo',
    '-y',
    '--openai-base-url',
    '--openai-api-key',
    '--mcp-config',
    '--prompt',
    '--add-dir',
    '--input-file',
  ])('rejects extraArgs with new dangerous flags: %s', (flag) => {
    const result = QueryOptionsSchema.safeParse({ extraArgs: [flag] });
    expect(result.success).toBe(false);
  });

  // 【補足】maxToolCalls はツール呼び出し回数の上限。-1 は「無制限」を表す特別値で、それ未満は不正。
  it('rejects maxToolCalls less than -1', () => {
    const result = QueryOptionsSchema.safeParse({ maxToolCalls: -2 });
    expect(result.success).toBe(false);
  });

  it('accepts maxToolCalls of -1 (unlimited)', () => {
    const result = QueryOptionsSchema.safeParse({ maxToolCalls: -1 });
    expect(result.success).toBe(true);
  });

  // 【補足】maxSessionTurns は整数のみ。負値は拒否されず保持される（【推測】負値は CLI 側で
  // 「無制限」等として解釈されるため、スキーマ側では範囲制限していない）。
  it('rejects fractional maxSessionTurns', () => {
    const value = 0.5;
    const result = QueryOptionsSchema.safeParse({ maxSessionTurns: value });
    expect(result.success).toBe(false);
  });

  it('preserves negative maxSessionTurns values', () => {
    const result = QueryOptionsSchema.safeParse({ maxSessionTurns: -42 });
    expect(result.success).toBe(true);
  });

  // 【補足】サブエージェント定義の name などが空文字だと識別できないため拒否される。
  it('rejects agents with empty string values', () => {
    const result = QueryOptionsSchema.safeParse({
      agents: [{ name: '', description: 'test', systemPrompt: 'test' }],
    });
    expect(result.success).toBe(false);
  });

  // 【補足】Zod の .strict() により未知のキーはエラーになる。タイプミスしたオプション名が
  // 黙って無視されるのを防ぐための仕様。
  it('rejects unknown keys due to strict mode', () => {
    const result = QueryOptionsSchema.safeParse({ unknownField: true });
    expect(result.success).toBe(false);
  });
});
