/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: record_source ツール（record-source.ts の RecordSourceTool）の単体テスト。
// record_source は、モデルが「参照資料（ワークスペースのファイルや URL）」をセッションの
// ソース一覧（SessionSourceService, services/session-sources.ts）に登録するためのツール。
// ここでは次の 4 点を検証する:
//   1. 登録成功時はソース ID を返すだけで、ファイルを読んだりアーティファクトを作ったりしない
//   2. 永続化（persist）に失敗したら通常のツールエラーを返し、登録成功とは言わない
//   3. サブエージェント/チームメイトからの実行は拒否し、トップレベルからは引き続き登録できる
//   4. 不正な入力（添付ロケーター、未知フィールド、認証情報入り URL）は実行前の検証で弾く
import { describe, expect, it, vi } from 'vitest';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import type { Config } from '../config/config.js';
import { SessionSourceService } from '../services/session-sources.js';
import { RecordSourceTool } from './record-source.js';

// 【補足】テスト用のファクトリー。本物の SessionSourceService を作るが、ディスク I/O の代わりに
// load は空オブジェクトを返し、persist は差し替え可能な vi.fn()（モック関数）にする。
// Config は getSessionSourceService() だけ持つ最小オブジェクトを `as Config` で型を合わせている
// （Java でいうモック/スタブの代わりに、必要なメソッドだけを持つオブジェクトをキャストしている）。
function tool(persist = vi.fn(async () => undefined)) {
  const service = new SessionSourceService({
    sessionId: 'test',
    workspaceCwd: () => '/workspace',
    load: async () => ({}),
    persist,
  });
  const config = { getSessionSourceService: () => service } as Config;
  return { tool: new RecordSourceTool(config), service, persist };
}

// 【補足】正常な入力。workspace_file ロケーターのパスは実在しなくてよい
// （ツールはファイルを読まずにメタデータだけ記録するため）。`as const` はリテラル型
// 'workspace_file' に固定し、ロケーターのユニオン型に適合させるための指定。
const input = {
  title: 'Reference',
  locator: {
    type: 'workspace_file' as const,
    workspacePath: 'does-not-need-to-exist.md',
  },
};

describe('record_source', () => {
  // 【補足】成功時: persist が 1 回呼ばれ、LLM へは「Reference added: <ID>」だけを返す。
  // artifacts が undefined であることで、ファイル読み込みやアーティファクト生成をしていないことを確認する。
  it('acknowledges the persisted source ID without reading the file or creating an artifact', async () => {
    const { tool: sourceTool, persist, service } = tool();
    const result = await sourceTool
      .build(input)
      .execute(AbortSignal.timeout(1000));
    const source = (await service.list()).sources[0]!;
    expect(persist).toHaveBeenCalledOnce();
    expect(result.llmContent).toBe(`Reference added: ${source.id}`);
    expect(result.artifacts).toBeUndefined();
    expect(result.error).toBeUndefined();
  });

  // 【補足】persist が例外（ディスク満杯）を投げた場合、error を返し、成功メッセージを含めず、
  // サービス側の一覧にもソースが残らない（ロールバックされる）ことを確認する。
  // これが無いと、モデルが「登録済み」と誤解して存在しない ID を参照してしまう。
  it('returns an ordinary tool error when persistence fails and does not claim registration succeeded', async () => {
    const { tool: sourceTool, service } = tool(
      vi.fn(async () => {
        throw new Error('disk full');
      }),
    );
    const result = await sourceTool
      .build(input)
      .execute(AbortSignal.timeout(1000));
    expect(result.error?.message).toBe(
      'Source metadata could not be persisted',
    );
    expect(result.llmContent).not.toContain('Reference added');
    expect((await service.list()).sources).toEqual([]);
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。
  // runWithAgentContext / runWithTeammateIdentity は AsyncLocalStorage で「今どのエージェントとして
  // 実行中か」を設定するヘルパー。その中で実行すると親セッションのサービスへの登録は拒否される。
  // 後半では同じツールをコンテキスト外（トップレベル）で実行し、こちらは成功することも確かめる。
  it.each(['subagent', 'teammate'])(
    'rejects direct %s execution against the parent service while keeping top-level registration available',
    async (context) => {
      const { tool: sourceTool, service, persist } = tool();
      const execute = () =>
        sourceTool.build(input).execute(AbortSignal.timeout(1000));
      const result =
        context === 'subagent'
          ? await runWithAgentContext('workflow-subagent', execute)
          : await runWithTeammateIdentity(
              {
                agentId: 'scribe@demo',
                agentName: 'scribe',
                teamName: 'demo',
                isTeamLead: false,
              },
              execute,
            );

      expect(result.error?.message).toBe(
        'Only the top-level session can register sources',
      );
      expect(result.llmContent).not.toContain('Reference added');
      expect(persist).not.toHaveBeenCalled();
      expect((await service.list()).sources).toEqual([]);

      const parentResult = await sourceTool
        .build(input)
        .execute(AbortSignal.timeout(1000));
      expect(parentResult.error).toBeUndefined();
      expect(persist).toHaveBeenCalledOnce();
      expect((await service.list()).sources).toHaveLength(1);
    },
  );

  // 【補足】validateToolParams はスキーマ検証の結果（エラーメッセージ文字列 or null）を返す。
  // 次の 3 つはすべてエラー（非 null）になるべき入力:
  //   - attachment ロケーター（このツールでは受け付けない）
  //   - スキーマにない余分なフィールド（workspaceCwd）
  //   - ユーザー名/パスワードを含む URL（認証情報の漏えい防止）
  it('rejects attachment locators, unknown input fields and invalid URLs before execution', () => {
    const { tool: sourceTool } = tool();
    for (const value of [
      {
        title: 'Upload',
        locator: { type: 'attachment' as const, attachmentId: 'id' },
      },
      { ...input, workspaceCwd: '/other' },
      {
        title: 'Secret',
        locator: {
          type: 'url' as const,
          url: 'https://name:password@example.com',
        },
      },
    ])
      expect(sourceTool.validateToolParams(value)).not.toBeNull();
  });
});
