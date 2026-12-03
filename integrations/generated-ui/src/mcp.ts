/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFile } from 'node:fs/promises';
import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { checkDocument } from './check.js';
import { APP_URI, createShowResult, showInputSchema } from './contracts.js';
import type { BUNDLED_APP_URI } from './contracts.js';

// 【補足】このファイルの役割: Generated UI の MCP サーバー本体を組み立てる。
// 1. ツール generated_ui_show を登録する。モデルが title/summary/html/css/javascript を渡すと、
//    入力検証（contracts.ts の createShowResult）→ 事前実行チェック（check.ts の checkDocument）を経て、
//    カード表示用のツール結果を返す。
// 2. MCP Apps のリソース（ui://.../view-v1.html = ビルド済み dist/app.html）を登録する。
//    ホスト（Web Shell 等）はツール結果を受けると、このリソースを iframe に読み込み、結果を渡して描画する。
// 呼び出し元: src/main.ts（手動インストール版）と src/bundled-main.ts（Qwen Code 同梱版）。

// 【補足】入力が仕様（文字数・結果サイズ上限など）に合わないときにモデルへ返すエラー文。
// 先頭の "INVALID_DOCUMENT:" はモデルが失敗の種類を判別しやすくするための固定プレフィックス。
const invalidDocument =
  'INVALID_DOCUMENT: Supply a complete generated view within the documented field and 24,000-byte result limits.';

// 【補足】MCP サーバーを生成して返す（接続はしない。呼び出し側が connect(transport) する）。
// appUri によって「手動インストール版（APP_URI）」か「同梱版（BUNDLED_APP_URI）」かを切り替え、
// ツール説明文（モデルが読む description）の一部を変える。手動版のカードでは Web Shell が
// 状態保存・コピー/ダウンロード・revises を扱わないため、モデルに過剰な期待をさせないよう説明を分けている。
// 引数の型 `typeof APP_URI | typeof BUNDLED_APP_URI` は「その 2 つの文字列リテラルのどちらか」だけを許す
// ユニオン型（Java の enum に近い制約を string で表現している）。
export function createGeneratedUiServer(
  appUri: typeof APP_URI | typeof BUNDLED_APP_URI = APP_URI,
): McpServer {
  const stateDescription =
    appUri === APP_URI
      ? 'With this manually installed provider, ui.state.get/set keeps data only for the current activation.'
      : 'With a state-capable host and daemon, ui.state.get/set restores a small JSON value that the host confirmed saved.';
  const effectDescription =
    appUri === APP_URI
      ? 'With this manually installed provider, Web Shell performs neither ui.copy nor ui.download.'
      : 'In a click handler, ui.copy(text) and ui.download(filename, mimeType, text) ask the host to copy or download the current result.';
  const revisionDescription =
    appUri === APP_URI
      ? 'Every call creates a separate card; with this manually installed provider, Web Shell ignores revises.'
      : 'Every call creates a new card. To change or extend a card shown earlier, call again with the complete document and pass the cardId from its result as revises; the host then shows the earlier card as replaced by this one.';
  // 【補足】maxToolInputElements は 1 回の tools/call の arguments に含まれる配列要素数＋オブジェクトメンバー数の
  // 合計上限（MCP SDK の McpServerOptions）。巨大な入力でサーバーが疲弊しないよう 10 万に制限している。
  const server = new McpServer(
    { name: 'generated-ui', version: '1.0.0' },
    { maxToolInputElements: 100_000 },
  );
  server.registerTool(
    'generated_ui_show',
    {
      description: `Show one complete local interactive view in the conversation for parameter simulation, option comparison or a small list the user keeps editing. Use it when the user wants to adjust values and see results in the chat; write files instead only when the user asks for a file, page or project code. Supply title, readable summary, HTML body, CSS and JavaScript using the documented ui.on/input/text/html/value API. ${stateDescription} ${effectDescription} JavaScript runs in an isolated bounded interpreter, without browser DOM, network, imports, timers, Intl, files or MCP tools/messages. Before display, the initial calculation is checked once in the same interpreter against the initial input values in the markup; a VIEW_ERROR result names the problem so you can correct the document. ${revisionDescription} Field limits: title 120, summary 2000, HTML 12000, CSS 6000, JavaScript 12000 characters; complete result must fit 24000 characters and UTF-8 bytes. Use the generated-ui skill for the API and examples.`,
      // 【補足】zod（実行時スキーマ検証ライブラリ）の strictObject で、未知のフィールドが来たら
      // "INVALID_DOCUMENT: Unknown fields are not supported." というモデル向けメッセージで拒否する。
      // error コールバックで undefined を返した場合は zod の既定メッセージが使われる。
      inputSchema: z.strictObject(showInputSchema.shape, {
        error: (issue) =>
          issue.code === 'unrecognized_keys'
            ? 'INVALID_DOCUMENT: Unknown fields are not supported.'
            : undefined,
      }),
      // 【補足】ツールの性質をホストに伝える注釈（annotations）。読み取り専用・非破壊・冪等・
      // 外部世界に触れない、と宣言しているので、ホストは承認ダイアログを省略するなどの判断に使える。
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      // 【補足】_meta.ui.resourceUri が MCP Apps の肝で、「このツールの結果は appUri の App で表示する」と
      // ホストに知らせる。visibility: ['model'] は「モデル（エージェント）だけが呼べる。App（iframe）からは呼べない」
      // という指定（既定は ['model', 'app']）。
      _meta: { ui: { resourceUri: appUri, visibility: ['model'] } },
    },
    // 【補足】ツール実行ハンドラー。処理順:
    //   1. createShowResult() でスキーマ検証・サニタイズ・ハッシュ付与・サイズ予算チェックを行い結果を作る。
    //      失敗したら invalidDocument を isError: true で返す（例外の詳細はモデルに見せない）。
    //   2. checkDocument() で HTML を簡易解析し、JavaScript の初期化を QuickJS で 1 回だけ試し実行する。
    //      問題があれば VIEW_ERROR として理由を返し、モデルに修正・再呼び出しを促す（何も表示されない）。
    //      revises（差し替え対象のカード ID）付きだった場合は、再呼び出しでも同じ値を付けるよう指示を足す。
    //   3. 問題がなければ 1 で作った結果をそのまま返す。ホストがそれを App（iframe）に渡して描画する。
    async (input) => {
      let result;
      try {
        result = createShowResult(input);
      } catch {
        return {
          isError: true,
          content: [{ type: 'text', text: invalidDocument }],
        };
      }
      const problem = await checkDocument(input);
      if (problem) {
        const revisionRetry = input.revises
          ? ` Keep revises set to "${input.revises}".`
          : '';
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `VIEW_ERROR: ${problem} Nothing was displayed. Correct the document and call generated_ui_show again with all five required fields.${revisionRetry}`,
            },
          ],
        };
      }
      return result;
    },
  );
  // 【補足】App リソースに付ける CSP（Content Security Policy）設定。接続先・外部リソース・
  // 子フレーム・base URI をすべて空にして、iframe 内の App が外部ネットワークへ一切出られないようにする。
  const ui = {
    csp: {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    },
  };
  // 【補足】App 本体（ビルド済み dist/app.html）をリソースとして登録する。ホストが appUri を読みに来るたびに
  // ファイルを読み込んで返す。new URL('./app.html', import.meta.url) は「このモジュール（dist/*.js）と同じ
  // ディレクトリの app.html」という意味で、ESM で __dirname の代わりに使う定番の書き方。
  registerAppResource(
    server,
    'Generated UI',
    appUri,
    { _meta: { ui } },
    async () => ({
      contents: [
        {
          uri: appUri,
          mimeType: RESOURCE_MIME_TYPE,
          text: await readFile(new URL('./app.html', import.meta.url), 'utf8'),
          _meta: { ui },
        },
      ],
    }),
  );
  return server;
}
