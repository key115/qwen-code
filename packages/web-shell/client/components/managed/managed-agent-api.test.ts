import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  OUTPUT,
  renderManagedAgentApi,
  webShellContract,
} from '../../../scripts/generate-managed-agent-api.mjs';

// 【補足】このファイルの役割: packages/web-shell/scripts/generate-managed-agent-api.mjs が
// managed-agent-server の OpenAPI 定義から生成する型ファイル
// （client/components/managed/generated/managed-agent-api.ts）が最新かどうか、
// および生成対象の絞り込み（WebShell タグのみ・planned 要素の除外）が正しいかを検証する。
// サーバー側の OpenAPI を変更したのに型を再生成し忘れると、1 つ目のテストが失敗して気付ける。

// 【補足】OpenAPI 拡張属性 x-qwen-implementation-status が 'planned'（未実装・計画中）であることを示すマーカー。
// スプレッド構文（...planned）で各テスト用ノードに混ぜ込み、除外されることを確かめるのに使う。
const planned = { 'x-qwen-implementation-status': 'planned' };

describe('Managed Agent API types', () => {
  // 【補足】ディスク上の生成済みファイルと、今 OpenAPI から生成し直した結果が完全一致することを検証する。
  // expect の第 2 引数は失敗時に表示されるメッセージで、再生成コマンドを案内している。
  it('match the OpenAPI contract', async () => {
    expect(
      await readFile(OUTPUT, 'utf8'),
      'Run `npm run generate:managed-agent-api` in packages/web-shell.',
    ).toBe(await renderManagedAgentApi());
  });

  // 【補足】webShellContract() が次の 3 種を落とすことを、小さな架空の OpenAPI で検証する:
  //   1. WebShell 以外のタグの操作（/v1/sessions の Public）
  //   2. planned な操作（/web/sessions/close）・パラメーター（draft）・プロパティ（capabilities）・allOf 要素
  //   3. 上記の除外で参照されなくなったスキーマ（Caps / Close / Public）
  // 未実装の API を本番クライアントへ型として出さないため（サーバー実装前に使われるのを防ぐ）。
  it('generate only implemented WebShell surface', () => {
    // 【補足】$ref で指定スキーマを参照する JSON リクエスト/レスポンス本体を作るヘルパー。
    const body = (name: string) => ({
      content: {
        'application/json': {
          schema: { $ref: `#/components/schemas/${name}` },
        },
      },
    });
    const contract = webShellContract({
      paths: {
        '/web/sessions/get': {
          post: {
            tags: ['WebShell'],
            parameters: [{ name: 'draft', in: 'query', ...planned }],
            requestBody: body('Request'),
            responses: { '200': body('Session') },
          },
        },
        '/web/sessions/close': {
          post: { tags: ['WebShell'], ...planned, requestBody: body('Close') },
        },
        '/v1/sessions': {
          get: { tags: ['Public'], responses: { '200': body('Public') } },
        },
      },
      components: {
        schemas: {
          Request: { properties: { sessionId: { type: 'string' } } },
          Session: {
            required: ['sessionId', 'capabilities'],
            allOf: [
              { required: ['sessionId'] },
              { required: ['capabilities'], ...planned },
            ],
            properties: {
              sessionId: { type: 'string' },
              capabilities: { $ref: '#/components/schemas/Caps', ...planned },
            },
          },
          Caps: { type: 'object' },
          Close: { type: 'object' },
          Public: { type: 'object' },
        },
      },
    });

    // 【補足】残るのは実装済み WebShell 操作だけ。required からも planned な capabilities が消えている点に注目。
    expect(Object.keys(contract.paths)).toEqual(['/web/sessions/get']);
    expect(contract.paths['/web/sessions/get'].post.parameters).toEqual([]);
    expect(Object.keys(contract.components.schemas)).toEqual([
      'Request',
      'Session',
    ]);
    expect(contract.components.schemas.Session).toEqual({
      required: ['sessionId'],
      allOf: [{ required: ['sessionId'] }],
      properties: { sessionId: { type: 'string' } },
    });
  });
});
