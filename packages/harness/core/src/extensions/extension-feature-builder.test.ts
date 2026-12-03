/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: extension-feature-builder.ts の captureExtensionExecution()
// （拡張機能 = Skill / サブエージェント / MCP ツール / プラグインコマンドの 1 回の実行記録を、
// Hook に渡す固定フィールド extensionExecution と、計測用属性 extensionFeatures のスナップショットに変換する関数）
// と captureSkillFeatureFacts()（Skill 定義から実行記録の素材を取り出す関数）のテスト。
// captureExtensionExecution(config, 種別, 生記録 rawRecord, ツール結果 result, 例外 error, イベント時刻) の
// 引数の組み合わせを変えて、次を検証する:
//   - マーケットプレイス情報（プラグインのファイル由来 / MCP の initialize 由来）の振り分け
//   - 名前（name）や種別（kind）は extensionExecution 側にだけ置き、計測属性には含めない
//   - 非同期処理の前に入力をコピーし、結果を凍結する（呼び出し側の後からの変更に影響されない）
//   - 成功/失敗/タイムアウトの判定、エラーコードの抽出規則、エラーメッセージの機密情報の除去
import { describe, it, expect, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  captureExtensionExecution,
  captureSkillFeatureFacts,
} from './extension-feature-builder.js';
import { ToolErrorType } from '../tools/tool-error.js';
// 【補足】CLI バージョン取得を固定値に差し替え、共通属性（cliVersion）を安定させる。
vi.mock(
  '../utils/version.js',
  () => ({
    getVersion: async () => 'cli',
    getVersionSync: () => 'cli',
  })
);

// 【補足】captureExtensionExecution が Config から使うのは getSessionId だけなので最小限の偽 Config で足りる。
const config = { getSessionId: () => 's' } as Config;
describe(
  'extension feature builder',
  () => {
    // 【補足】plugin / skill / subagent では、ファイル由来のマーケットプレイス情報（pluginMarketplace）が
    // 計測属性の marketSourceId / marketOrgId / extensionKind / extensionId / extensionVersion に名前を変えて写される。
    it.each(['plugin', 'skill', 'subagent'] as const)(
      'maps file marketplace metadata into %s features',
      async (kind) => {
        const snapshot = await captureExtensionExecution(
          config,
          kind,
          {
            toolName: 'tool',
            pluginMarketplace: {
              marketSourceId: 'file-market',
              orgId: 'file-org',
              itemKind: 'plugin',
              marketItemId: 'file-id',
              displayName: 'File plugin',
              version: 'file-version',
            },
          },
          undefined,
          undefined,
          'ts',
        );

        expect(snapshot.extensionFeatures).toMatchObject({
          marketSourceId: 'file-market',
          marketOrgId: 'file-org',
          extensionKind: 'plugin',
          extensionId: 'file-id',
          extensionVersion: 'file-version',
        });
      },
    );

    // 【補足】MCP では、計測属性の marketItemId / displayName / version は MCP サーバーの initialize 応答
    // 由来の値（gateway-id 等）を使い、所属プラグインのファイル由来の身元情報は extensionExecution の
    // pluginMarketplaceFeatures に別枠で保持する（混ぜない）。また await 前に file.version を書き換えても
    // 結果は変わらない＝呼び出し時点で値がコピーされていることも確認している。
    it('keeps MCP initialize identity separate from the owning plugin file identity', async () => {
      const file = {
        marketSourceId: 'file-market',
        orgId: 'file-org',
        itemKind: 'plugin',
        marketItemId: 'file-id',
        displayName: 'File plugin',
        version: 'file-version',
      };
      const pending = captureExtensionExecution(
        config,
        'mcp',
        {
          toolName: 'search',
          marketItemId: 'gateway-id',
          displayName: 'Gateway MCP',
          version: 'gateway-version',
          pluginMarketplace: file,
        },
        undefined,
        undefined,
        'ts',
      );
      file.version = 'changed-after-capture';
      const snapshot = await pending;

      expect(snapshot.extensionFeatures).toMatchObject({
        marketItemId: 'gateway-id',
        displayName: 'Gateway MCP',
        version: 'gateway-version',
      });
      expect(snapshot.extensionFeatures).not.toHaveProperty('extensionId');
      expect(snapshot.extensionExecution.pluginMarketplaceFeatures).toMatchObject({
        marketSourceId: 'file-market',
        marketOrgId: 'file-org',
        extensionKind: 'plugin',
        extensionId: 'file-id',
        extensionVersion: 'file-version',
      });
    });

    // 【補足】pluginName は Skill の source が 'plugin' のときだけ取り込む（プロジェクトローカルの Skill が
    // たまたま pluginName を持っていても所属扱いしない）。`as never` は型チェックを黙らせるためのキャスト。
    it.each(['plugin', 'project'] as const)(
      'captures plugin ownership only from a plugin Skill definition (%s)',
      (source) => {
        const facts = captureSkillFeatureFacts(
          { name: 'owner:review', source, pluginName: 'loaded-owner' } as never,
          'model_tool',
        );

        expect(facts.pluginName).toBe(source === 'plugin' ? 'loaded-owner' : undefined);
      },
    );

    // 【補足】pluginName は前後の空白を除いて extensionExecution に保持するが、計測属性（extensionFeatures）には出さない。
    it.each(['skill', 'subagent', 'mcp'] as const)(
      'keeps the loaded plugin name in fixed %s execution facts',
      async (kind) => {
        const snapshot = await captureExtensionExecution(
          config,
          kind,
          { toolName: 'tool', pluginName: ' local-owner ' },
          undefined,
          undefined,
          'ts',
        );

        expect(snapshot.extensionExecution).toMatchObject({ pluginName: 'local-owner' });
        expect(snapshot.extensionFeatures).not.toHaveProperty('pluginName');
      },
    );

    // 【補足】種別ごとに「名前」をどこから取るか: skill は skillName、subagent は subagentType、
    // mcp は mcpTargetToolName（無ければ toolName）、plugin は pluginName。名前と kind は extensionExecution に入り、
    // ツール実行の詳細系のキーは計測属性に一切含まれないことも確認する。
    it.each([
      ['skill', { skillName: 'review', toolName: 'Skill' }, 'review'],
      ['subagent', { subagentType: 'reviewer', toolName: 'Agent' }, 'reviewer'],
      ['mcp', { mcpTargetToolName: 'search', toolName: 'mcp_call' }, 'search'],
      ['mcp', { toolName: 'mcp_list' }, 'mcp_list'],
      [
        'plugin',
        { pluginName: 'Receipt plugin', toolName: 'PluginCommand' },
        'Receipt plugin',
      ],
    ] as const)(
      'captures %s name separately before hooks',
      async (
        kind,
        rawRecord,
        name
      ) => {
        const snapshot = await captureExtensionExecution(
          config,
          kind,
          rawRecord,
          undefined,
          undefined,
          'ts',
        );
        expect(snapshot.extensionExecution.name).toBe(name);
        expect(snapshot.extensionExecution.kind).toBe(kind);
        for (const key of [
          'kind',
          'toolName',
          'skillName',
          'subagentType',
          'mcpTargetToolName',
          'durationMs',
          'status',
          'errorType',
          'errorCode',
        ]) {
          expect(Object.keys(snapshot.extensionFeatures)).not.toContain(key);
        }
      },
    );
    // 【補足】遅延ロード（lazy）型 MCP の get 操作では、ツール結果の data（snake_case のキー）から
    // サーバー名・トランスポート・操作種別を計測属性へ取り込み、実際の対象ツール名を name にする。
    it(
      'selects known lazy MCP get server and transport diagnostics',
      async () => {
        const result = await captureExtensionExecution(
          config,
          'mcp',
          {},
          {
            llmContent: 'tool schema',
            returnDisplay: '',
            data: {
              mcp_server_name: 'known-server',
              mcp_transport: 'stdio',
              mcp_operation: 'get',
              mcp_target_tool_name: 'actual-tool',
            },
          },
          undefined,
          'ts',
        );
        expect(result.extensionFeatures).toMatchObject({
          mcpServerName: 'known-server',
          mcpTransport: 'stdio',
          mcpOperation: 'get',
        });
        expect(result.extensionExecution.name).toBe('actual-tool');
      }
    );
    // 【補足】await の前に rawRecord がコピーされるので、直後に durationMs を 900 に変えても結果は 100 のまま。
    // finalStatus 'pending' や mcpListResultCount 0 のような「偽値に見える値」も捨てずに残す。
    // contentLength は llmContent 'abc' の長さ 3。結果オブジェクトは両方とも凍結される。
    it(
      'copies facts before awaiting common fields and retains pending',
      async () => {
        const rawRecord = {
          durationMs: 100,
          finalStatus: 'pending',
          mcpListResultCount: 0,
        };
        const pending = captureExtensionExecution(
          config,
          'mcp',
          rawRecord,
          { llmContent: 'abc', returnDisplay: '' },
          undefined,
          'fixed-ts',
        );
        rawRecord.durationMs = 900;
        const result = await pending;
        expect(result.extensionFeatures).toMatchObject({
          finalStatus: 'pending',
          contentLength: 3,
          eventTs: 'fixed-ts',
          mcpListResultCount: 0,
          success: true,
        });
        expect(result.extensionExecution).toMatchObject({
          durationMs: 100,
          status: 'success',
        });
        expect(Object.isFrozen(result.extensionFeatures)).toBe(true);
        expect(Object.isFrozen(result.extensionExecution)).toBe(true);
      }
    );
    // 【補足】例外で失敗した場合: status は 'error'、ツール結果が無いので contentLength は ''（0 を捏造しない）、
    // エラーメッセージ中の token= / password= の値は伏せ字にされる。元の Error オブジェクトは書き換えない。
    it(
      'uses original errors, sanitizes without mutating, and never fabricates result length',
      async () => {
        const error = new Error('token=secret password=hidden');
        const result = await captureExtensionExecution(
          config,
          'skill',
          {},
          undefined,
          error,
          'ts',
        );
        expect(result.extensionFeatures).toMatchObject({
          success: false,
          contentLength: '',
        });
        expect(result.extensionExecution.status).toBe('error');
        expect(result.extensionExecution.errorType).toBeUndefined();
        expect(result.extensionFeatures.errorMessage).not.toContain('secret');
        expect(result.extensionFeatures.errorMessage).not.toContain('hidden');
        expect(error.message).toContain('secret');
      }
    );
    // 【補足】ツール結果の失敗 2 種類: semantic（isError: true、結果としては返ったが内容が失敗）と
    // hard（error オブジェクト付き、実行自体の失敗）。どちらも status 'error' だが、errorType は hard の場合のみ入る。
    // contentLength は semantic なら llmContent 'semantic' の 8、hard なら error.message 'hard failure' の 12。
    it.each([false, true])(
      'handles hard/semantic failure with original result source: semantic=%s',
      async (semantic) => {
        const result = await captureExtensionExecution(
          config,
          'subagent',
          {},
          {
            llmContent: 'semantic',
            returnDisplay: '',
            ...(semantic
              ? { isError: true }
              : {
                error: {
                  message: 'hard failure',
                  type: ToolErrorType.EXECUTION_FAILED,
                },
              }),
          },
          undefined,
          'ts',
        );
        expect(result.extensionFeatures).toMatchObject({
          success: false,
          contentLength: semantic ? 8 : 12,
        });
        expect(result.extensionExecution.status).toBe('error');
        expect(result.extensionExecution.errorType).toBe(
          semantic ? undefined : ToolErrorType.EXECUTION_FAILED,
        );
        expect(Object.keys(result.extensionFeatures)).toHaveLength(41);
      },
    );
    // 【補足】例外に明示的な code（数値 1234）があれば文字列化して errorCode に入れる。
    it.each(['skill', 'mcp'] as const)(
      'captures explicit exception codes for %s',
      async (kind) => {
        const features = await captureExtensionExecution(
          config,
          kind,
          {},
          undefined,
          Object.assign(
            new Error('failure'),
            { code: 1234 }
          ),
          'ts',
        );
        expect(features.extensionExecution.errorCode).toBe('1234');
      },
    );
    // 【補足】例外コードとして受け付けるのはスカラー値（文字列・数値）だけ。cause.code も見る。
    // false やオブジェクトは無視され undefined になる（`expected || undefined` で '' を undefined に変換して比較）。
    it.each([
      [{ cause: { code: 'ECONNRESET' } }, 'ECONNRESET'],
      [{ code: 0 }, '0'],
      [{ code: false }, ''],
      [{ code: { detail: 'not a code' } }, ''],
    ])(
      'accepts only scalar exception codes: %j',
      async (
        error,
        expected
      ) => {
        const features = await captureExtensionExecution(
          config,
          'skill',
          {},
          undefined,
          error,
          'ts',
        );
        expect(features.extensionExecution.errorCode).toBe(expected || undefined);
      }
    );
    // 【補足】MCP の診断情報（data.mcp_error）からは明示的なコード項目だけを使う。errorCode を errorCauseCode より
    // 優先し、メッセージ文字列 'code=1234' から推測して作ることはしない。
    it.each([
      [{ errorCode: '-32603', errorCauseCode: 'ECONNRESET' }, '-32603'],
      [{ errorCauseCode: 'ECONNRESET' }, 'ECONNRESET'],
      [{ errorCode: 0 }, '0'],
      [{ errorMessage: 'code=1234' }, ''],
    ])(
      'uses only explicit MCP diagnostic codes: %j',
      async (
        diagnostic,
        expected
      ) => {
        const features = await captureExtensionExecution(
          config,
          'mcp',
          {},
          {
            llmContent: 'failure',
            returnDisplay: '',
            isError: true,
            data: { mcp_error: diagnostic },
          },
          undefined,
          'ts',
        );
        expect(features.extensionExecution.errorCode).toBe(expected || undefined);
      },
    );
    // 【補足】rawRecord に既に errorCode があればそれを優先し（例外の code より強い）、無い場合も
    // llmContent の 'code=123' のような文字列から Skill のコードを合成しない。
    it(
      'preserves an existing code and does not synthesize missing Skill codes',
      async () => {
        const output = {
          llmContent: 'failure code=123',
          returnDisplay: '',
          error: { message: 'failure', type: ToolErrorType.EXECUTION_FAILED },
        };
        const existing = await captureExtensionExecution(
          config,
          'skill',
          { errorCode: 'EXISTING' },
          output,
          Object.assign(
            new Error('failure'),
            { code: 'OTHER' }
          ),
          'ts',
        );
        expect(existing.extensionExecution.errorCode).toBe('EXISTING');
        const missing = await captureExtensionExecution(
          config,
          'skill',
          {},
          output,
          undefined,
          'ts',
        );
        expect(missing.extensionExecution.errorCode).toBe(undefined);
      }
    );
    // 【補足】resultKind は、toolOrigin が 'mcp' なら即時（eager）に 'mcp'、組み込み（builtin）なら結果から遅延判定して
    // 'text' になる。例外コード ETIMEDOUT は status 'timeout' として構造化され、contentLength は ''。
    it(
      'keeps eager MCP versus lazy builtin result_kind semantics and structured timeout status',
      async () => {
        const output = { llmContent: 'ok', returnDisplay: '' };
        expect(
          await captureExtensionExecution(
            config,
            'mcp',
            { toolOrigin: 'mcp' },
            output,
            undefined,
            'ts',
          ),
        ).toMatchObject({ extensionFeatures: { resultKind: 'mcp' } });
        expect(
          await captureExtensionExecution(
            config,
            'mcp',
            { toolOrigin: 'builtin' },
            output,
            undefined,
            'ts',
          ),
        ).toMatchObject({ extensionFeatures: { resultKind: 'text' } });
        expect(
          await captureExtensionExecution(
            config,
            'mcp',
            {},
            undefined,
            Object.assign(
              new Error('late'),
              { code: 'ETIMEDOUT' }
            ),
            'ts',
          ),
        ).toMatchObject({
          extensionExecution: { status: 'timeout' },
          extensionFeatures: { success: false, contentLength: '' },
        });
      }
    );
  }
);
