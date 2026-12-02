/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「外部ツールガード（external tool guard）」の HTTP クライアント。
// `qwen serve` を外部ツールガード必須モード（externalToolGuard.mode === 'required'）で起動すると、
// エージェントがツールを実行する前に、ループバック（127.0.0.1 / localhost / ::1）上で動く
// 外部のガードサーバーへ「このツール呼び出しを許可してよいか」を問い合わせる。
// - 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts が動的 import で読み込み、
//   new RequiredExternalToolGuard(...) → initialize()（ハンドシェイク）→ prepare を
//   daemon-git-worktree-guard.ts の createDaemonToolGuard() にハンドラとして渡す。
// - 実際の判定要求は packages/acp-bridge/src/bridgeClient.ts の
//   handleExternalToolGuardPrepare() から ExternalToolGuardHandler として呼ばれる。
// - プロトコル: POST /v1/handshake（nonce を返させて互換性確認）、POST /v1/prepare
//   （requestId 付きで許可/拒否を受け取る）。Bearer トークンで認証する。
// - セキュリティ境界なので、応答のキー集合・サイズ・Content-Type を厳密に検証し、
//   不正なら例外（＝フェイルクローズ: 許可しない）にする。

import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import type {
  ExternalToolGuardHandler,
  ExternalToolGuardPrepareRequest,
  ExternalToolGuardPrepareResult,
} from '@qwen-code/acp-bridge/bridgeOptions';
import {
  containsUnsafeExternalToolGuardControlCharacter,
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  isValidExternalToolGuardDenialReason,
} from '@qwen-code/acp-bridge/externalToolGuard';

// 【補足】プロトコルのバージョンとタイムアウト（既定 3 秒、許容範囲 100ms〜30 秒）。
// 応答は最大 64KiB、要求は最大 1MiB に制限してメモリ枯渇や異常入力を防ぐ。
export const EXTERNAL_TOOL_GUARD_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_EXTERNAL_TOOL_GUARD_TIMEOUT_MS = 3000;
export const MIN_EXTERNAL_TOOL_GUARD_TIMEOUT_MS = 100;
export const MAX_EXTERNAL_TOOL_GUARD_TIMEOUT_MS = 30_000;

const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_REQUEST_BYTES = 1024 * 1024;

export interface RequiredExternalToolGuardOptions {
  endpoint: string;
  token: string;
  timeoutMs?: number;
}

// 【補足】`value is Record<...>` は型ガード（type guard）。true を返した分岐では TypeScript が
// value をその型として扱う（Java の instanceof 後の自動キャストに近い）。配列と null は除外する。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】必須キーがすべて存在し、かつ「必須＋任意」以外のキーが 1 つも無いことを確認する。
// 未知のフィールドを許さない厳格な検証で、プロトコル不一致を早期に検出する。
function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    keys.every((key) => allowed.has(key))
  );
}

// 【補足】エンドポイント URL の検証。許可するのは「http/https・ループバックのホスト名・
// 認証情報なし・パスは / のみ・クエリやハッシュなし」のオリジンだけ。
// 外部ホストへツール引数（機密を含みうる）を送ってしまう事故を防ぐ。
function normalizeEndpoint(raw: unknown): URL {
  if (typeof raw !== 'string') {
    throw new TypeError(
      'Invalid external tool guard endpoint: expected an absolute loopback HTTP(S) origin.',
    );
  }
  let endpoint: URL;
  try {
    endpoint = new URL(raw);
  } catch {
    throw new TypeError(
      'Invalid external tool guard endpoint: expected an absolute loopback HTTP(S) origin.',
    );
  }
  const hostname = endpoint.hostname.toLowerCase();
  if (
    (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') ||
    (hostname !== '127.0.0.1' &&
      hostname !== 'localhost' &&
      hostname !== '::1' &&
      hostname !== '[::1]') ||
    endpoint.username !== '' ||
    endpoint.password !== '' ||
    endpoint.pathname !== '/' ||
    endpoint.search !== '' ||
    endpoint.hash !== ''
  ) {
    throw new TypeError(
      'Invalid external tool guard endpoint: expected an origin-only loopback HTTP(S) URL.',
    );
  }
  return endpoint;
}

// 【補足】Bearer トークンの検証。制御文字（ヘッダーインジェクションの原因になる）を拒否し、
// 前後空白を除いたうえで 1〜8192 文字であることを要求する。
function normalizeToken(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    containsUnsafeExternalToolGuardControlCharacter(raw)
  ) {
    throw new TypeError(
      `Invalid ${EXTERNAL_TOOL_GUARD_TOKEN_ENV}: expected a non-blank token without control characters.`,
    );
  }
  const token = raw.trim();
  if (token.length === 0 || token.length > 8192) {
    throw new TypeError(
      `Invalid ${EXTERNAL_TOOL_GUARD_TOKEN_ENV}: expected a non-blank token without control characters.`,
    );
  }
  return token;
}

// 【補足】タイムアウト値の検証。未指定なら既定値、範囲外や非整数なら例外。
function normalizeTimeout(timeoutMs: unknown): number {
  const value = timeoutMs ?? DEFAULT_EXTERNAL_TOOL_GUARD_TIMEOUT_MS;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_EXTERNAL_TOOL_GUARD_TIMEOUT_MS ||
    value > MAX_EXTERNAL_TOOL_GUARD_TIMEOUT_MS
  ) {
    throw new TypeError(
      `Invalid external tool guard timeout: expected an integer in [${MIN_EXTERNAL_TOOL_GUARD_TIMEOUT_MS}, ${MAX_EXTERNAL_TOOL_GUARD_TIMEOUT_MS}] ms.`,
    );
  }
  return value;
}

// 【補足】ハンドシェイク応答の検証。送った nonce（使い捨て乱数）がそのまま返ってくることで、
// 古い応答の再送や別サーバーの応答でないことを確認し、capabilities.prepare === true を要求する。
function validateHandshakeResponse(value: unknown, nonce: string): void {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['protocolVersion', 'nonce', 'capabilities']) ||
    value['protocolVersion'] !== EXTERNAL_TOOL_GUARD_PROTOCOL_VERSION ||
    value['nonce'] !== nonce ||
    !isRecord(value['capabilities']) ||
    !hasExactKeys(value['capabilities'], ['prepare']) ||
    value['capabilities']['prepare'] !== true
  ) {
    throw new Error('External tool guard handshake response is incompatible.');
  }
}

// 【補足】prepare（許可判定）応答の検証。
// - requestId が要求時のものと一致すること（応答の取り違え防止）
// - allowed: true のときは reason を含んではならない
// - allowed: false のときの reason は任意だが、含むなら安全な文字列であること
//   （isValidExternalToolGuardDenialReason。拒否理由はモデルやクライアントに表示されうるため）
function validatePrepareResponse(
  value: unknown,
  requestId: string,
): ExternalToolGuardPrepareResult {
  if (
    !isRecord(value) ||
    !hasExactKeys(
      value,
      ['protocolVersion', 'requestId', 'allowed'],
      ['reason'],
    ) ||
    value['protocolVersion'] !== EXTERNAL_TOOL_GUARD_PROTOCOL_VERSION ||
    value['requestId'] !== requestId ||
    typeof value['allowed'] !== 'boolean'
  ) {
    throw new Error('External tool guard prepare response is invalid.');
  }
  if (value['allowed']) {
    if (Object.hasOwn(value, 'reason')) {
      throw new Error('External tool guard allow response contains a reason.');
    }
    return { allowed: true };
  }
  if (!Object.hasOwn(value, 'reason')) return { allowed: false };
  const reason = value['reason'];
  if (!isValidExternalToolGuardDenialReason(reason)) {
    throw new Error(
      'External tool guard denial response contains an unsafe reason.',
    );
  }
  return { allowed: false, reason };
}

/**
 * Small direct HTTP(S) client. It intentionally does not use global fetch:
 * Qwen's model proxy may install a process-global dispatcher, while this
 * security boundary must stay on the validated loopback origin and must not
 * inherit proxy routing or redirect behavior.
 *
 * 日本語
 * 小さな直接 HTTP(S) クライアント。意図的にグローバルの fetch を使っていない。
 * Qwen のモデル用プロキシはプロセス全体の dispatcher を差し込むことがあるが、この
 * セキュリティ境界は検証済みのループバックのオリジンに留まらねばならず、プロキシの経路制御や
 * リダイレクトの挙動を引き継いではならないからである。
 * 【補足】使い方: コンストラクタで設定を検証 → initialize() でハンドシェイク成功を確認 →
 * prepare をツール実行前の判定ハンドラとして使う。initialize() 前に prepare を呼ぶと例外。
 */
export class RequiredExternalToolGuard {
  private readonly endpoint: URL;
  private readonly token: string;
  private readonly timeoutMs: number;
  private initialized = false;

  constructor(options: RequiredExternalToolGuardOptions) {
    this.endpoint = normalizeEndpoint(options.endpoint);
    this.token = normalizeToken(options.token);
    this.timeoutMs = normalizeTimeout(options.timeoutMs);
  }

  async initialize(): Promise<void> {
    const nonce = randomUUID();
    const response = await this.request('/v1/handshake', {
      protocolVersion: EXTERNAL_TOOL_GUARD_PROTOCOL_VERSION,
      nonce,
      client: 'qwen-code',
    });
    validateHandshakeResponse(response, nonce);
    this.initialized = true;
  }

  // 【補足】prepare はメソッドではなくアロー関数を値に持つプロパティとして定義している。
  // こうすると `provider.prepare` を単独の関数として渡しても `this` が失われない
  // （JS のメソッドは切り離すと this が undefined になるため）。run-qwen-serve.ts で
  // externalToolGuardHandler = provider.prepare のように渡されている。
  readonly prepare: ExternalToolGuardHandler = async (
    request: ExternalToolGuardPrepareRequest,
  ): Promise<ExternalToolGuardPrepareResult> => {
    if (!this.initialized) {
      throw new Error('External tool guard has not completed its handshake.');
    }
    const requestId = randomUUID();
    const response = await this.request('/v1/prepare', {
      protocolVersion: EXTERNAL_TOOL_GUARD_PROTOCOL_VERSION,
      requestId,
      sessionId: request.sessionId,
      promptId: request.promptId,
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      arguments: request.arguments,
    });
    return validatePrepareResponse(response, requestId);
  };

  // 【補足】JSON を POST して JSON 応答を受け取る共通処理。
  // 1. 要求ボディを JSON 化し、サイズ上限を確認
  // 2. node:http / node:https で直接リクエスト（agent: false でグローバル Agent を使わない）
  // 3. 応答を受信しながらサイズ上限を監視し、超えたら接続を破棄
  // 4. 終了時に HTTP 200・Content-Type が application/json・JSON として正しいことを確認
  // 5. タイムアウト・通信エラー・中断はいずれも Error で reject
  // settled フラグ付きの finish() で、複数のイベントが重なっても Promise を一度だけ確定させる。
  private request(pathname: string, value: unknown): Promise<unknown> {
    let body: Buffer;
    try {
      body = Buffer.from(JSON.stringify(value), 'utf8');
    } catch {
      return Promise.reject(
        new Error('External tool guard request is not JSON serializable.'),
      );
    }
    if (body.byteLength > MAX_REQUEST_BYTES) {
      return Promise.reject(
        new Error('External tool guard request exceeds the size limit.'),
      );
    }

    const transport = this.endpoint.protocol === 'https:' ? https : http;
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, result?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      // 【補足】localhost は名前解決を経ずに 127.0.0.1 へ固定して接続する（【推測】名前解決の結果に
      // 左右されずループバックに留めるため）。https の場合は証明書検証用に servername を localhost にする。
      // IPv6 の `[::1]` は URL 上の角括弧を外して接続先ホストに渡す。
      const hostname = this.endpoint.hostname;
      const localhost = hostname.toLowerCase() === 'localhost';
      const request = transport.request(
        {
          protocol: this.endpoint.protocol,
          hostname: localhost
            ? '127.0.0.1'
            : hostname.startsWith('[') && hostname.endsWith(']')
              ? hostname.slice(1, -1)
              : hostname,
          port: this.endpoint.port || undefined,
          // A security boundary must not inherit a process-global Agent that
          // an embedding or dependency could have replaced with proxy logic.
          // セキュリティ境界は、埋め込み元や依存ライブラリがプロキシ処理に差し替えたかもしれない
          // プロセス全体の Agent を引き継いではならない。
          agent: false,
          ...(localhost && this.endpoint.protocol === 'https:'
            ? { servername: 'localhost' }
            : {}),
          method: 'POST',
          path: pathname,
          headers: {
            authorization: `Bearer ${this.token}`,
            'content-type': 'application/json',
            accept: 'application/json',
            host: this.endpoint.host,
            'content-length': String(body.byteLength),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let received = 0;
          response.on('data', (chunk: Buffer | string) => {
            const bytes = Buffer.isBuffer(chunk)
              ? chunk
              : Buffer.from(chunk, 'utf8');
            received += bytes.byteLength;
            if (received > MAX_RESPONSE_BYTES) {
              finish(
                new Error(
                  'External tool guard response exceeds the size limit.',
                ),
              );
              response.destroy();
              return;
            }
            chunks.push(bytes);
          });
          response.on('end', () => {
            if (response.statusCode !== 200) {
              finish(
                new Error(
                  `External tool guard returned HTTP ${response.statusCode ?? 'unknown'}.`,
                ),
              );
              return;
            }
            const contentType = response.headers['content-type'];
            if (
              typeof contentType !== 'string' ||
              !/^application\/json(?:\s*;|$)/iu.test(contentType)
            ) {
              finish(
                new Error(
                  'External tool guard returned a non-JSON content type.',
                ),
              );
              return;
            }
            try {
              finish(
                undefined,
                JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
              );
            } catch {
              finish(new Error('External tool guard returned malformed JSON.'));
            }
          });
          response.on('error', () => {
            finish(new Error('External tool guard response failed.'));
          });
          response.on('aborted', () => {
            finish(new Error('External tool guard response was aborted.'));
          });
        },
      );
      // 【補足】timer.unref() により、このタイマーだけが残っている場合でも Node.js プロセスの
      // 終了を妨げない。timer は finish() 内で参照されるが、const の巻き上げ（TDZ）に触れないよう
      // finish() が呼ばれるのはこの行の実行後（非同期イベント）になる。
      const timer = setTimeout(() => {
        request.destroy();
        finish(new Error('External tool guard request timed out.'));
      }, this.timeoutMs);
      timer.unref();
      request.on('error', () => {
        finish(new Error('External tool guard request failed.'));
      });
      request.end(body);
    });
  }
}
