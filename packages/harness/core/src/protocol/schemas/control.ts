/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Zod schemas for the control protocol envelopes.
 *
 * Coverage policy:
 *
 * - Outer envelopes (`control_request`, `control_response`,
 *   `control_cancel_request`, `control_cancel`, `keep_alive`) are validated
 *   strictly. The CLI's NDJSON reader uses these to reject malformed input
 *   instead of silently dropping it.
 *
 * - Inner request payloads (`request.type === 'initialize'`, `'set_model'`,
 *   …) are validated only at the discriminant level (`{ type: string,
 *   subtype?: string, … }.passthrough()`). Field-level validation lives in
 *   the per-handler dispatch points — that's where we already need
 *   purpose-specific logic to construct responses. Adding deep schemas here
 *   would duplicate that work.
 *
 * Each envelope schema is bound to its `../wire/control.ts` type via
 * `satisfies z.ZodType<...>`, so envelope-shape drift is a compile error.
 *
 * 日本語
 * 制御プロトコル（control protocol）のエンベロープ（封筒＝外側の枠）用 Zod スキーマ。
 *
 * 検証範囲の方針:
 *
 * - 外側のエンベロープ（`control_request`, `control_response`, `control_cancel_request`,
 *   `control_cancel`, `keep_alive`）は厳密に検証する。CLI の NDJSON リーダーはこれを使い、
 *   不正な入力を黙って捨てるのではなく拒否する。
 *
 * - 内側のリクエスト本体（`request.type === 'initialize'`, `'set_model'` …）は、判別子（discriminant）の
 *   レベルでのみ検証する（`{ type: string, subtype?: string, … }.passthrough()`）。フィールド単位の検証は
 *   ハンドラーごとの振り分け（dispatch）箇所で行う。そこではもともとレスポンスを組み立てるための専用ロジックが
 *   必要なので、ここで深いスキーマを足すと同じ作業の重複になる。
 *
 * 各エンベロープのスキーマは `satisfies z.ZodType<...>` で `../wire/control.ts` の型に結び付けているので、
 * エンベロープの形がずれるとコンパイルエラーになる。
 *
 * 【補足】このファイルの役割: SDK（親プロセス・IDE 拡張など）と CLI の間で、標準入出力上の NDJSON
 * （1 行 1 JSON）としてやり取りされる「制御メッセージ」の外枠を検証する。
 * 主な利用箇所: core/src/io/structured-io-reader.ts（入力行の解析）。core/src/protocol/index.ts から再エクスポート。
 */

import { z } from 'zod';
import type {
  SDKControlCancelRequest as ProtoSDKControlCancelRequest,
  SDKKeepAliveMessage as ProtoSDKKeepAliveMessage,
} from '../wire/index.js';
import { lazySchema } from '../utils/lazySchema.js';

/**
 * NOTE on `satisfies` coverage:
 *
 * - `SDKControlCancelRequestSchema` and `SDKKeepAliveSchema` are bound to
 *   their protocol types via `satisfies z.ZodType<...>`. Their shapes are
 *   simple enough to fully validate, so drift becomes a compile error.
 *
 * - `SDKControlRequestEnvelopeSchema` and `SDKControlResponseEnvelopeSchema`
 *   intentionally use a permissive shape for the inner request/response
 *   payload (`Record<string, unknown>` with a discriminant check). Binding
 *   them to the strict `SDKControlRequest` / `SDKControlResponse` types
 *   would force a fully-deep zod schema for every inner request type,
 *   doubling the surface area we'd have to maintain. Per-handler dispatch
 *   already does field-level validation when it constructs a typed view of
 *   the inner payload — adding a redundant deep schema here was the
 *   trade-off considered and rejected.
 *
 * 日本語
 * `satisfies` による型の結び付け範囲についての注記:
 *
 * - `SDKControlCancelRequestSchema` と `SDKKeepAliveSchema` は `satisfies z.ZodType<...>` でプロトコル型に
 *   結び付けている。形が単純なので完全に検証でき、ずれはコンパイルエラーになる。
 *
 * - `SDKControlRequestEnvelopeSchema` と `SDKControlResponseEnvelopeSchema` は、内側のリクエスト/レスポンス
 *   本体にあえて緩い形（判別子チェック付きの `Record<string, unknown>`）を使っている。厳密な
 *   `SDKControlRequest` / `SDKControlResponse` 型に結び付けると、内側のリクエスト種別ごとに完全な深い zod
 *   スキーマが必要になり、保守すべき範囲が倍増する。ハンドラーごとの振り分け処理が内側の本体を型付きで
 *   扱う際にすでにフィールド単位の検証をしているので、冗長な深いスキーマを足す案は検討のうえ却下した。
 */

/**
 * Inner control request body — minimum shape: must have `type` (string)
 * OR `subtype` (string). Some legacy variants (e.g. permission_response,
 * mcp_message) use `subtype` instead of `type`.
 *
 * 日本語
 * 制御リクエストの内側の本体。最低限の形として、`type`（文字列）か `subtype`（文字列）のどちらかを持つこと。
 * 古い形式の一部（例: permission_response, mcp_message）は `type` の代わりに `subtype` を使う。
 *
 * 【補足】`.passthrough()` は未知のキーを捨てずに残す指定（既定の z.object は未知キーを除去する）。
 * `.refine()` は任意の条件による追加検証で、ここでは「type と subtype の少なくとも一方が文字列」を確認する。
 */
const ControlRequestInnerLooseSchema = z
  .object({
    type: z.string().optional(),
    subtype: z.string().optional(),
  })
  .passthrough()
  .refine((v) => typeof v.type === 'string' || typeof v.subtype === 'string', {
    message: 'control_request body must have a `type` or `subtype` string',
  });

/** `control_request` envelope. Inner payload validated only by discriminant. （`control_request` のエンベロープ。内側の本体は判別子だけを検証する） */
// 【補足】`.strict()` は未知のキーがあるとエラーにする指定。外側の枠は厳密に、という方針の実装。
// request_id はレスポンスとの対応付けに使う ID、session_id は省略可能だが指定するなら空文字不可。
export const SDKControlRequestEnvelopeSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('control_request'),
      session_id: z.string().min(1).optional(),
      request_id: z.string(),
      request: ControlRequestInnerLooseSchema,
    })
    .strict(),
);

/** Inner of `control_response`: success or error. （`control_response` の内側: 成功またはエラー） */
const ControlSuccessResponseSchema = z.object({
  subtype: z.literal('success'),
  request_id: z.string(),
  response: z.record(z.string(), z.unknown()).optional(),
});

const ControlErrorResponseSchema = z.object({
  subtype: z.literal('error'),
  request_id: z.string(),
  error: z.string(),
  code: z.string().optional(),
  retryable: z.boolean().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  // pending_permission_requests intentionally typed loose — a self-referential
  // schema for SDKControlRequest would force the recursive zod dance for
  // little gain. Field-level handlers know what to expect.
  // pending_permission_requests は意図的に緩い型にしている。SDKControlRequest を自己参照するスキーマに
  // すると、得るものが少ないのに zod の再帰定義の面倒な手順が必要になる。フィールドを扱うハンドラー側で
  // 中身の想定は分かっている。
  pending_permission_requests: z.array(z.unknown()).optional(),
});

/** `control_response` envelope. Outer envelope strict; inner success body permissive. （`control_response` のエンベロープ。外側は厳密、内側の成功本体は緩く検証） */
// 【補足】response は subtype が 'success' か 'error' かで形が変わるユニオン（z.union）。
export const SDKControlResponseEnvelopeSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('control_response'),
      session_id: z.string().min(1).optional(),
      response: z.union([
        ControlSuccessResponseSchema,
        ControlErrorResponseSchema,
      ]),
    })
    .strict(),
);

/** `control_cancel_request` / `control_cancel` envelope. （進行中の制御リクエストを request_id で取り消すためのエンベロープ。2 つの名前を受け付ける） */
export const SDKControlCancelRequestSchema = lazySchema(
  () =>
    z
      .object({
        type: z.union([
          z.literal('control_cancel_request'),
          z.literal('control_cancel'),
        ]),
        session_id: z.string().min(1).optional(),
        request_id: z.string(),
      })
      .strict() satisfies z.ZodType<ProtoSDKControlCancelRequest>,
);

/** `keep_alive` heartbeat. （`keep_alive` ハートビート。接続が生きていることを知らせるだけのメッセージ） */
export const SDKKeepAliveSchema = lazySchema(
  () =>
    z.object({
      type: z.literal('keep_alive'),
    }) satisfies z.ZodType<ProtoSDKKeepAliveMessage>,
);
