/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime（管理されたツール実行環境）のツール実行結果に含まれる
// インラインメディア（画像・音声・動画・PDF の base64 データ）を検証し、そのバイト数を数える。
// ACP の NDJSON パイプは 1 フレームのサイズや JSON 構造に上限があるため、送る前に「実際に通信路に
// 載る形（JSON 化後）」で上限内かを確認する。
// 主な呼び出し元: packages/cli/src/serve/managed-runtime-provider-protocol.ts で
// managedToolResponseMediaBytes() を呼び、メディア付き結果が許容量を超えていないか判定する。

// The leaf module, not spawnChannel: that one loads about 1.5 MiB of modules
// into every Managed Runtime worker for this one constant.
// 日本語
// spawnChannel ではなく依存の無い末端（leaf）モジュールから import する。spawnChannel を使うと、
// この定数 1 つのために約 1.5 MiB 分のモジュールがすべての Managed Runtime ワーカーに読み込まれてしまう。
import {
  DAEMON_ACP_NDJSON_LIMITS,
  hasBoundedJsonStructure,
} from '@qwen-code/acp-bridge/ndJsonStream';

// Leave room for the JSON-RPC/HTTP envelopes without changing ACP capacity.
// ACP の容量自体は変えずに、JSON-RPC / HTTP の外側の包み（エンベロープ）の分の余裕を残す。
// 【補足】1 フレーム上限（64 MiB）から 64 KiB を引いた値。
export const MAX_MANAGED_MEDIA_RESPONSE_BYTES =
  DAEMON_ACP_NDJSON_LIMITS.maxFrameBytes - 64 * 1024;

// 【補足】操作名がメディア検証対象の 3 種（execute / status / cancel）かを判定する型ガード。
// 戻り値型 `operation is ...` により、true のとき呼び出し側で operation の型が 3 つのリテラルに絞り込まれる。
export function isManagedMediaOperation(
  operation: string,
): operation is 'execute' | 'status' | 'cancel' {
  return (
    operation === 'execute' || operation === 'status' || operation === 'cancel'
  );
}

// 【補足】値が（配列でない）プレーンなオブジェクトならそれを返し、そうでなければ undefined を返す。
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// 【補足】文字列が正規（canonical）な base64 かを検証する。
// 1. 長さが 4 の倍数であること。
// 2. 末尾のパディング（`=` / `==`）を除いた本体が base64 の文字だけでできていること。
// 3. パディングがある場合、最後の文字の使われない下位ビット（`==` なら下位 4 ビット、`=` なら下位 2 ビット）
//    が 0 であること。これで同じバイト列に対する別表記（非正規な base64）を拒否する。
function isBase64(data: string): boolean {
  if (data.length % 4 !== 0) return false;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const body = data.slice(0, data.length - padding);
  if (/[^A-Za-z0-9+/]/.test(body)) return false;
  if (padding === 0) return true;
  const last =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(
      body.at(-1)!,
    );
  return padding === 2 ? (last & 15) === 0 : (last & 3) === 0;
}

// 【補足】処理の流れ:
// 1. JSON 化してサイズ上限を確認し、パースし直して「通信路上の形」を得る。
// 2. JSON-RPC 応答として包んだ形で、構造上限（深さ・ノード数・配列長）内かを確認する。
// 3. status / cancel 操作は state が 'settled'（確定）でなければメディアなしとして 0 を返す。
// 4. 実行状態（executionStatus）が既知の 4 種でなければ 0 を返す。
// 5. llmContent の各パートのうち inlineData を持つものについて、MIME タイプと base64 を検証し、
//    base64 文字列長を合計して返す。不正なら例外を投げる。
/** Validate the actual wire projection before sending it to the bounded ACP pipe. （上限付きの ACP パイプに送る前に、実際に通信路に載る形を検証する。） */
export function managedToolResponseMediaBytes(
  result: unknown,
  operation: 'execute' | 'status' | 'cancel',
): number {
  const json = JSON.stringify(result);
  if (
    json === undefined ||
    Buffer.byteLength(json) > MAX_MANAGED_MEDIA_RESPONSE_BYTES
  ) {
    throw new Error('Managed Runtime media response exceeded its size limit.');
  }
  // Native results may contain undefined optional fields; JSON omits them.
  // ネイティブの結果には値が undefined の任意フィールドが含まれうるが、JSON 化すると省かれる
  // （そのため、パースし直したものを実際に送られる形として検証する）。
  const wire: unknown = JSON.parse(json);
  if (!hasBoundedJsonStructure({ jsonrpc: '2.0', id: '0', result: wire })) {
    throw new Error(
      'Managed Runtime media response exceeded ACP structure limits.',
    );
  }
  const status = record(wire);
  if (operation !== 'execute' && status?.['state'] !== 'settled') return 0;
  const execution =
    operation === 'execute' ? status : record(status?.['result']);
  if (
    !['not_started', 'success', 'error', 'cancelled'].includes(
      String(execution?.['executionStatus']),
    )
  )
    return 0;
  const content = record(execution?.['result'])?.['llmContent'];
  const parts = Array.isArray(content) ? content : [content];
  let mediaBytes = 0;
  for (const part of parts) {
    const object = record(part);
    if (!object || !Object.hasOwn(object, 'inlineData')) continue;
    const inline = record(object['inlineData']);
    if (
      !inline ||
      typeof inline['data'] !== 'string' ||
      typeof inline['mimeType'] !== 'string' ||
      !/^(?:(?:image|audio|video)\/[a-z0-9.+-]+|application\/pdf)$/i.test(
        inline['mimeType'],
      ) ||
      !isBase64(inline['data'])
    ) {
      throw new Error('Managed Runtime returned invalid inline media.');
    }
    mediaBytes += inline['data'].length;
  }
  return mediaBytes;
}
