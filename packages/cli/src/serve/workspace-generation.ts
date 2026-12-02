/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { GENERATION_MAX_PROMPT_BYTES } from '../acp-integration/generation.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { DaemonLogger } from './daemon-logger.js';
import type { SseAdmissionCaps } from './daemon-status.js';
import {
  formatGenerationSse,
  GENERATION_HEARTBEAT_MS,
  writeGenerationSseChunk,
} from './generation-sse.js';
import { checkSseAdmission, countSseStream } from './sse-occupancy.js';

// 【補足】このファイルの役割: `POST /workspace/generate` ルートを登録する。プロンプトを受け取り、
// ACP ブリッジ経由で LLM によるコンテンツ生成を行い、結果を SSE（Server-Sent Events）で
// ストリーミング返却する。
// - 呼び出し元: serve/server.ts が本ファイルの mountWorkspaceGenerationRoutes() を呼ぶ。
// - SSE の書式化とハートビート間隔: serve/generation-sse.ts。
// - 同時 SSE 接続数の上限制御: serve/sse-occupancy.ts。

// 【補足】ルートが必要とする依存の束（DI: 依存性注入）。テストで差し替えやすくするため、
// サーバー本体の関数群を直接 import せず引数で受け取る。
// - mutate: 書き込み系リクエスト用のミドルウェア（認可等）を返す関数【推測】。
// - parseClientId: クライアント ID を解析。null を返したら既にエラー応答済み。
// - safeBody: req.body を安全にレコードとして取り出す。
interface WorkspaceGenerationRouteDeps {
  bridge: AcpSessionBridge;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  parseClientId: (req: Request, res: Response) => string | undefined | null;
  safeBody: (req: Request) => Record<string, unknown>;
  sseAdmissionCaps?: SseAdmissionCaps;
  daemonLog?: DaemonLogger;
}

export function mountWorkspaceGenerationRoutes(
  app: Application,
  deps: WorkspaceGenerationRouteDeps,
): void {
  app.post('/workspace/generate', deps.mutate(), async (req, res) => {
    const body = deps.safeBody(req);
    const prompt = body['prompt'];
    if (
      typeof prompt !== 'string' ||
      prompt.trim().length === 0 ||
      Buffer.byteLength(prompt, 'utf8') > GENERATION_MAX_PROMPT_BYTES
    ) {
      res.status(400).json({
        error: `\`prompt\` must be a non-empty string no larger than ${GENERATION_MAX_PROMPT_BYTES} UTF-8 bytes`,
        code: 'invalid_prompt',
      });
      return;
    }
    const clientId = deps.parseClientId(req, res);
    if (clientId === null) return;
    if (!deps.bridge.generateWorkspaceContent) {
      res.status(501).json({
        error: 'Workspace generation is not supported by this bridge',
        code: 'generation_not_supported',
      });
      return;
    }

    if (
      !checkSseAdmission({
        surface: 'generation',
        req,
        res,
        caps: deps.sseAdmissionCaps,
        daemonLog: deps.daemonLog,
      })
    ) {
      return;
    }
    // 【補足】クライアントが接続を閉じたら（ブラウザのタブを閉じた等）生成を中断するための
    // AbortController。正常完了後の close では中断しないよう completed フラグで区別する。
    const abort = new AbortController();
    let completed = false;
    const onClose = () => {
      if (!completed) abort.abort();
    };
    res.once('close', onClose);

    const stream = deps.bridge.generateWorkspaceContent(
      prompt.trim(),
      abort.signal,
      clientId,
    );
    countSseStream('generation', req, res);
    // 【補足】SSE 用ヘッダー。X-Accel-Buffering: no は nginx 等のリバースプロキシに
    // バッファリングさせずに逐次転送させるため。flushHeaders() でヘッダーを即送信する。
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    // 【補足】書き込みを Promise チェーンで直列化する。ハートビート（setInterval）と
    // 生成イベントの書き込みが同時に走っても、SSE のチャンクが混ざらないようにするため。
    // ハートビートの書き込みに失敗したら（接続切断など）生成を中断する。
    // heartbeat.unref() はこのタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする。
    let writeChain = Promise.resolve();
    const write = (chunk: string): Promise<void> => {
      writeChain = writeChain.then(() => writeGenerationSseChunk(res, chunk));
      return writeChain;
    };
    await write(': connected\n\n');
    const heartbeat = setInterval(() => {
      void write(': heartbeat\n\n').catch(() => abort.abort());
    }, GENERATION_HEARTBEAT_MS);
    heartbeat.unref();

    // 【補足】`for await` は非同期イテレーター（AsyncIterable）から順にイベントを受け取る構文。
    // 例外時は、クライアント起因の中断でなければ詳細を stderr に出し、クライアントには
    // 詳細を含まない汎用の 'error' イベントだけを送る（内部情報を漏らさないため）。
    // finally で必ずタイマー解除・リスナー解除・レスポンス終了を行う。
    try {
      for await (const event of stream) {
        await write(formatGenerationSse(event.type, event));
      }
    } catch (error) {
      if (!abort.signal.aborted && !res.destroyed) {
        writeStderrLine(
          `qwen serve: POST /workspace/generate failed: ${
            error instanceof Error
              ? (error.stack ?? error.message)
              : String(error)
          }`,
        );
        await write(
          formatGenerationSse('error', {
            type: 'error',
            code: 'generation_failed',
            message: 'Generation failed',
          }),
        ).catch(() => undefined);
      }
    } finally {
      completed = true;
      clearInterval(heartbeat);
      res.off('close', onClose);
      if (!res.destroyed) res.end();
    }
  });
}
