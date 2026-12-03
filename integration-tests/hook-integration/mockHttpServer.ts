/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServer,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from 'http';

// 【補足】このファイルの役割: HTTP フック（設定で URL を指定し、フックイベント発生時に CLI が
// JSON を POST する種類のフック）を統合テストするための、ローカルのモック HTTP サーバー。
// - integration-tests/hook-integration/hooks-advanced.test.ts から import され、
//   start() でランダムポートに起動 → getUrl() の URL をフック設定に書き込む → CLI を実行、
//   という流れで使われる。
// - パスごとに返すフック出力（HookOutput）を setResponse() で登録でき、受信したリクエスト本文は
//   getRequestLogs() で後から検証できる（CLI がどんな入力をフックへ送ったかの確認用）。
// - HttpHookResponses はよく使う応答パターン（allow/block/deny/ask など）の定義集。

/**
 * Hook output type for HTTP hook responses
 *
 * 日本語
 * HTTP フックが返すレスポンス（フック出力）の型。
 * 【補足】continue=false で処理続行を止める、decision でツール実行の可否を返す、
 * hookSpecificOutput でイベント固有の追加情報（additionalContext など）を返す、という CLI 側の
 * フック出力スキーマを模したもの。`?` 付きプロパティは省略可能（Java の null 許容フィールドに近い）。
 */
export interface HookOutput {
  continue?: boolean;
  stopReason?: string;
  suppressOutput?: boolean;
  systemMessage?: string;
  decision?: 'ask' | 'block' | 'deny' | 'approve' | 'allow';
  reason?: string;
  hookSpecificOutput?: Record<string, unknown>;
}

/**
 * Mock HTTP Server for testing HTTP hooks
 * Provides endpoints that simulate various hook response scenarios
 *
 * 日本語
 * HTTP フックのテスト用モック HTTP サーバー。
 * さまざまなフック応答シナリオを再現するエンドポイントを提供する。
 * 【補足】responses はパス → 固定の HookOutput、または「リクエスト本文を受け取り HookOutput を返す関数」
 * の Map。関数を登録すると入力内容に応じて応答を変えられる（ユニオン型で両方を許容している）。
 */
export class MockHttpServer {
  private server: Server | null = null;
  private port: number = 0;
  private readonly responses: Map<
    string,
    HookOutput | ((input: Record<string, unknown>) => HookOutput)
  > = new Map();
  private readonly requestLogs: Array<{
    url: string;
    body: Record<string, unknown>;
    timestamp: number;
  }> = [];

  /**
   * Start the mock server on a random available port
   *
   * 日本語
   * 空いているランダムなポートでモックサーバーを起動する。
   * 【補足】listen(0) で OS に空きポートを割り当てさせ、listen 完了コールバックで実ポート番号を取得して
   * Promise を解決する。コールバック形式の Node API を Promise でラップする典型パターン。
   * テストの並列実行でもポート衝突しないための工夫。
   */
  async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.handleRequest(req, res);
      });

      this.server.listen(0, () => {
        const address = this.server!.address();
        if (address && typeof address === 'object') {
          this.port = address.port;
          resolve(this.port);
        } else {
          reject(new Error('Failed to get server port'));
        }
      });

      this.server.on('error', reject);
    });
  }

  /**
   * Stop the mock server
   *
   * 日本語
   * モックサーバーを停止する（未起動なら何もせず完了）。
   */
  async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => {
          this.server = null;
          resolve();
        });
      } else {
        resolve();
      }
    });
  }

  /**
   * Get the server's base URL
   *
   * 日本語
   * サーバーのベース URL を返す（フック設定の url に使う）。
   */
  getUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /**
   * Set response for a specific path
   *
   * 日本語
   * 指定パスに対する応答を設定する。
   */
  setResponse(
    path: string,
    response: HookOutput | ((input: Record<string, unknown>) => HookOutput),
  ): void {
    this.responses.set(path, response);
  }

  /**
   * Get all received request logs
   *
   * 日本語
   * 受信したリクエストログをすべて返す。
   * 【補足】スプレッド構文 [...] でコピーを返すので、呼び出し側が配列を変更しても内部状態は壊れない。
   */
  getRequestLogs(): Array<{
    url: string;
    body: Record<string, unknown>;
    timestamp: number;
  }> {
    return [...this.requestLogs];
  }

  /**
   * Clear request logs
   *
   * 日本語
   * リクエストログを消去する（length = 0 で readonly 配列の中身を空にする）。
   */
  clearRequestLogs(): void {
    this.requestLogs.length = 0;
  }

  /**
   * Handle incoming HTTP request
   *
   * 日本語
   * 受信した HTTP リクエストを処理する。
   * 【補足】処理の流れ:
   * 1. 'data' イベントで本文チャンクを文字列として連結する（Node のストリームはイベント駆動）。
   * 2. 'end' で JSON としてパースし、URL・本文・時刻をログに記録する。
   * 3. URL に一致する登録応答があればそれ（関数なら本文を渡して生成）を、無ければ continue: true を返す。
   * 本文が不正な JSON だと JSON.parse が例外を投げるが、テスト用なので特に保護していない。
   */
  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });

    req.on('end', () => {
      const parsedBody = JSON.parse(body || '{}');

      // Log the request
      // リクエストを記録する
      this.requestLogs.push({
        url: req.url || '/',
        body: parsedBody,
        timestamp: Date.now(),
      });

      // Find matching response
      // 一致する応答を探す
      const response = this.responses.get(req.url || '/');

      if (response) {
        const output =
          typeof response === 'function' ? response(parsedBody) : response;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(output));
      } else {
        // Default response: allow with continue
        // 既定の応答: 続行を許可する（continue: true）
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ continue: true }));
      }
    });

    req.on('error', (err) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });
  }
}

/**
 * Pre-defined response scenarios for HTTP hook testing
 *
 * 日本語
 * HTTP フックテスト用の定義済み応答シナリオ集。
 * 【補足】`as HookOutput` は型アサーション（Java のキャストに近いが実行時の変換はしない）。
 * decision のリテラル型をそのまま HookOutput として扱わせるために付けている。
 * 関数になっているものは引数で文言を変えられる応答のファクトリ。
 */
export const HttpHookResponses = {
  /** Allow execution （実行を許可する） */
  allow: { decision: 'allow', continue: true } as HookOutput,

  /** Block execution （実行をブロックする） */
  block: {
    decision: 'block',
    reason: 'Blocked by HTTP hook',
    continue: false,
  } as HookOutput,

  /** Ask for permission （ユーザーに許可を求める） */
  ask: { decision: 'ask', reason: 'User confirmation required' } as HookOutput,

  /** Deny execution （実行を拒否する） */
  deny: { decision: 'deny', reason: 'Denied by HTTP hook' } as HookOutput,

  /** Return additional context （追加コンテキストを返す。モデルへの入力に付け足される） */
  withContext: (context: string): HookOutput => ({
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: context,
    },
  }),

  /** Return system message （システムメッセージを返す） */
  withSystemMessage: (message: string): HookOutput => ({
    continue: true,
    systemMessage: message,
  }),

  /** PreToolUse allow with permission decision （PreToolUse イベントで permissionDecision=allow を返す） */
  preToolUseAllow: {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: 'Tool execution approved by HTTP hook',
    },
  } as HookOutput,

  /** PreToolUse deny with permission decision （PreToolUse イベントで permissionDecision=deny を返し、ツール実行を拒否する） */
  preToolUseDeny: {
    continue: false,
    decision: 'deny',
    reason: 'Tool execution denied by HTTP hook',
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Security policy violation',
    },
  } as HookOutput,

  /** PreToolUse ask for confirmation （PreToolUse イベントでユーザー確認を要求する） */
  preToolUseAsk: {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: 'Requires user confirmation',
    },
  } as HookOutput,

  /** UserPromptSubmit with additional context （ユーザープロンプト送信時に追加コンテキストを返す） */
  userPromptSubmitContext: (context: string): HookOutput => ({
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: context,
    },
  }),

  /** PostToolUse with additional context （ツール実行後に追加コンテキストを返す） */
  postToolUseContext: (context: string): HookOutput => ({
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: context,
    },
  }),

  /** Stop hook with stop reason （停止理由付きの Stop フック応答） */
  stopWithReason: (reason: string): HookOutput => ({
    continue: true,
    stopReason: reason,
    hookSpecificOutput: {
      hookEventName: 'Stop',
      additionalContext: `Stop reason: ${reason}`,
    },
  }),
};
