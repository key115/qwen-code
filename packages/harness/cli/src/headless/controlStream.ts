/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * pure headless 的最小 stdio 权限通道：只承载 `--permission-prompt-tool stdio`
 * 的 `can_use_tool` 往返。不注册任何 control_request 方法，也不输出会话正文帧。
 *
 * 日本語
 * pure headless（純粋な非対話モード）向けの最小限の stdio 権限チャネル。
 * `--permission-prompt-tool stdio` 指定時の `can_use_tool`（ツール使用可否の問い合わせ）の
 * 往復だけを担う。control_request の処理メソッドは一切登録せず、会話本文のフレームも出力しない。
 */

// 【補足】このファイルの役割: ツール実行前の権限確認を、標準入出力（stdin/stdout）上の
// NDJSON（1 行 1 JSON）で外部プロセスに問い合わせるチャネル StdioPermissionChannel を実装する。
// 流れ:
//   1. エージェントがツールを使う直前に requestCanUseTool() が呼ばれる
//      （headlessSession.ts の askOverControlChannel() 経由）。
//   2. stdout に {"type":"control_request","request_id":...,"request":{"subtype":"can_use_tool",...}} を書く。
//   3. 呼び出し側（親プロセス・SDK 等）が stdin に {"type":"control_response",...} を返す。
//   4. handleLine() → settle() で request_id が一致する待機中の Promise を解決する。
// 中断（AbortSignal）や相手からの control_cancel_request では「取り下げ（withdrawn）」として deny 扱いで解決する。

import { randomUUID } from 'node:crypto';
import { createInterface, type Interface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import {
  getAgentContext,
  ndjsonSafeStringify,
  projectConfirmationDetailsForExternalUse,
  runLogger,
  type PermissionSuggestion,
  type PermissionUpdate,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';
import type {
  ThreadCanUseToolDecision,
  ThreadCanUseToolRequest,
  ThreadReverseRequestOptions,
} from '../thread-manager/thread-session/contract/hostContext.js';
import {
  buildControlCancelRequest,
  buildControlRequest,
  isControlCancelRequest,
  parseControlResponse,
} from '../utils/controlProtocol.js';

// 【補足】requestCanUseTool() の戻り値。decision は許可/拒否の判定、updatedPermissions は
// 相手が「今後は常に許可」等を選んだときの権限ルール更新（呼び出し側で Config に適用する）。
export interface StdioCanUseToolResult {
  decision: ThreadCanUseToolDecision;
  updatedPermissions?: readonly PermissionUpdate[];
}

// 【補足】問い合わせが取り下げられた（中断・チャネル終了・キャンセル）ときの判定。
// message を空にして、ユーザー向けの拒否理由を出さない deny として扱う。
const WITHDRAWN_DECISION: ThreadCanUseToolDecision = {
  behavior: 'deny',
  message: '',
  interrupt: false,
};

// 【補足】応答の形式が不正だったときの判定。安全側に倒して deny にする。
const MALFORMED_DECISION: ThreadCanUseToolDecision = {
  behavior: 'deny',
  message: 'Malformed permission response',
  interrupt: false,
};

// 【補足】応答待ちの問い合わせ 1 件分。Promise の resolve/reject と、
// AbortSignal のリスナーを外す cleanup をまとめて保持する。
interface PendingPermission {
  resolve(result: StdioCanUseToolResult): void;
  reject(error: unknown): void;
  cleanup(): void;
}

// 【補足】stdio 権限チャネル本体。headlessSession.ts の startPermissionConnection() で
// stdin を PassThrough に流し込んだ入力と、作業用 stdout を渡して生成される。
export class StdioPermissionChannel {
  private readonly reader: Interface;
  // 【補足】request_id → 応答待ちエントリ。複数のツールが並行して権限を求めても区別できる。
  private readonly pending = new Map<string, PendingPermission>();
  // 【補足】書き込みを直列化するための Promise チェーン。前の書き込み完了後に次を書くことで、
  // 並行に要求が来ても NDJSON の行が混ざらない（Java でいう単一スレッドのキューに近い）。
  private writeChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly sessionId: string,
  ) {
    // 【補足】readline で入力を行単位に分割し、1 行ごとに handleLine() を呼ぶ。
    // crlfDelay: Infinity は \r\n を常に 1 つの改行として扱う指定。
    this.reader = createInterface({ input, crlfDelay: Infinity });
    this.reader.on('line', (line) => this.handleLine(line));
  }

  // 【補足】ツール使用可否を問い合わせ、応答が来るまで待つ Promise を返す。
  // 既に close 済み、または signal が中断済みなら、問い合わせを出さずに即座に「取り下げ」で解決する。
  requestCanUseTool(
    request: ThreadCanUseToolRequest,
    options?: ThreadReverseRequestOptions,
  ): Promise<StdioCanUseToolResult> {
    const signal = options?.signal;
    if (this.closed || signal?.aborted) {
      return Promise.resolve({ decision: WITHDRAWN_DECISION });
    }
    const requestId = randomUUID();
    return new Promise<StdioCanUseToolResult>((resolve, reject) => {
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      // 【補足】中断時は withdraw() で相手に control_cancel_request を送ってから deny で解決する。
      // withdraw() が false（既に応答済みなどで pending に無い）なら、ここで直接解決する。
      const onAbort = (): void => {
        if (!this.withdraw(requestId, true)) {
          cleanup();
          resolve({ decision: WITHDRAWN_DECISION });
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(requestId, {
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        cleanup,
      });
      // 【補足】`void` は「Promise の完了を待たない」ことを明示する書き方（未処理 Promise の lint 回避）。
      void this.writeFrame(
        this.envelope(
          buildControlRequest(requestId, encodeCanUseToolRequest(request)),
        ),
      );
    });
  }

  // 【補足】チャネルを閉じる。待機中の問い合わせはすべて「取り下げ」として deny で解決し、
  // 呼び出し側が永遠に待ち続けないようにする。HeadlessSession.run() の finally や
  // stdout エラー時に呼ばれる。2 回目以降の呼び出しは何もしない（冪等）。
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.reader.close();
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.resolve({ decision: WITHDRAWN_DECISION });
    }
    this.pending.clear();
  }

  // 【補足】stdin の 1 行を処理する。JSON として読めない行、権限と無関係な制御フレームは
  // 警告ログを出して捨てる（プロセスは止めない）。
  //   - control_response → settle() で待機中の要求を解決
  //   - control_cancel_request → 相手側からの取り下げ（こちらからキャンセルは送り返さない）
  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      runLogger.warn('[headless] dropped malformed permission frame');
      return;
    }
    const response = parseControlResponse(value);
    if (response) {
      this.settle(response);
      return;
    }
    if (isControlCancelRequest(value)) {
      this.withdraw(value.request_id, false);
      return;
    }
    runLogger.warn('[headless] dropped non-permission control frame', {
      frameType:
        typeof value === 'object' && value !== null
          ? (value as { type?: unknown }).type
          : undefined,
    });
  }

  // 【補足】待機中の要求を取り下げる。emitCancel が true なら相手にも control_cancel_request を送る。
  // 戻り値は「該当する待機中の要求があったか」。
  private withdraw(requestId: string, emitCancel: boolean): boolean {
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    this.pending.delete(requestId);
    pending.cleanup();
    if (emitCancel) {
      void this.writeFrame(
        this.envelope(buildControlCancelRequest(requestId)),
      );
    }
    pending.resolve({ decision: WITHDRAWN_DECISION });
    return true;
  }

  // 【補足】応答を待機中の要求に対応付けて解決する。subtype が 'error' なら reject（例外）、
  // それ以外は decodeCanUseToolResponse() で判定に変換して resolve。
  // 引数の型 NonNullable<ReturnType<typeof parseControlResponse>> は
  // 「parseControlResponse の戻り値型から null/undefined を除いたもの」を表す TypeScript の型演算。
  private settle(
    response: NonNullable<ReturnType<typeof parseControlResponse>>,
  ): void {
    const pending = this.pending.get(response.requestId);
    if (!pending) {
      runLogger.warn('[headless] unmatched permission response', {
        requestId: response.requestId,
      });
      return;
    }
    this.pending.delete(response.requestId);
    if (response.subtype === 'error') {
      pending.reject(new Error(response.error ?? 'permission request failed'));
      return;
    }
    pending.resolve(decodeCanUseToolResponse(response.response));
  }

  // 【補足】送信フレームにセッション ID（session_id）を付け足す。ID が空なら付けない。
  private envelope<T extends object>(frame: T): Record<string, unknown> {
    return {
      ...frame,
      ...(this.sessionId ? { session_id: this.sessionId } : {}),
    };
  }

  // 【補足】フレームを NDJSON 1 行として stdout に書く。ndjsonSafeStringify は改行コード等を
  // エスケープして 1 行に収める JSON 化。write のコールバックで書き込み完了を待ってから次へ進む。
  private writeFrame(frame: Record<string, unknown>): Promise<void> {
    const line = ndjsonSafeStringify(frame) + '\n';
    this.writeChain = this.writeChain.then(
      () =>
        new Promise<void>((resolve) => {
          this.output.write(line, () => resolve());
        }),
    );
    return this.writeChain;
  }
}

// 【補足】内部の ThreadCanUseToolRequest（camelCase）を、通信用の snake_case のオブジェクトへ変換する。
// 任意項目は値があるときだけ載せる。details は projectConfirmationDetailsForExternalUse() で
// 外部公開して良い形に絞り込む。サブエージェントからの要求なら agent_id も付ける。
function encodeCanUseToolRequest(
  request: ThreadCanUseToolRequest,
): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    subtype: 'can_use_tool',
    tool_name: request.toolName,
    input: request.input,
    tool_use_id: request.toolUseId,
    display_name: request.displayName,
  };
  if (request.details !== undefined) {
    wire['details'] = projectConfirmationDetailsForExternalUse(
      request.details as SerializableConfirmationDetails | undefined,
    );
  }
  if (request.permissionKind !== undefined) {
    wire['permission_kind'] = request.permissionKind;
  }
  if (request.options !== undefined) {
    wire['options'] = request.options;
  }
  if (request.description !== undefined) {
    wire['description'] = request.description;
  }
  if (request.title) {
    wire['title'] = request.title;
  }
  if (request.suggestions.length > 0) {
    wire['permission_suggestions'] = permissionUpdatesToSuggestions(
      request.suggestions as PermissionUpdate[],
    );
  }
  if (request.blockedPath) {
    wire['blocked_path'] = request.blockedPath;
  }
  const agentId = getAgentContext()?.agentId;
  if (agentId) {
    wire['agent_id'] = agentId;
  }
  return wire;
}

// 【補足】相手の応答を判定に変換する。
//   - behavior: 'deny'  → 拒否（message と interrupt=ターン中断の有無を引き継ぐ）
//   - behavior: 'allow' → 許可（updatedInput=書き換え後のツール入力、permissionScope=許可の有効範囲、
//                          updatedPermissions=権限ルール更新）
//   - それ以外・オブジェクトでない → MALFORMED_DECISION（拒否）
function decodeCanUseToolResponse(
  response: Record<string, unknown> | undefined,
): StdioCanUseToolResult {
  if (!isRecord(response)) {
    return { decision: MALFORMED_DECISION };
  }
  if (response['behavior'] === 'deny') {
    return {
      decision: {
        behavior: 'deny',
        message: asString(response['message']),
        interrupt: response['interrupt'] === true,
      },
    };
  }
  if (response['behavior'] !== 'allow') {
    return { decision: MALFORMED_DECISION };
  }
  const updatedInput = isRecord(response['updatedInput'])
    ? response['updatedInput']
    : undefined;
  const updatedPermissions = Array.isArray(response['updatedPermissions'])
    ? (response['updatedPermissions'] as PermissionUpdate[])
    : undefined;
  const permissionScope = toPermissionScope(response['permissionScope']);
  return {
    decision: {
      behavior: 'allow',
      updatedInput,
      ...(permissionScope ? { permissionScope } : {}),
    },
    ...(updatedPermissions ? { updatedPermissions } : {}),
  };
}

// 【補足】許可の有効範囲を 'once'（今回のみ）/'session'（このセッション中）/'persist'（設定に保存）に絞る。
// 戻り値型はリテラル型のユニオン（Java の enum に近いが、実体はただの文字列）。
function toPermissionScope(
  value: unknown,
): 'once' | 'session' | 'persist' | undefined {
  return value === 'once' || value === 'session' || value === 'persist'
    ? value
    : undefined;
}

// 【補足】権限ルール更新（PermissionUpdate）を、相手に提示する「提案（permission_suggestions）」の形へ変換する。
// update.type ごとに載せる項目が異なる（ルール追加/置換/削除、モード変更、ディレクトリ追加/削除）。
// `update.type === ...` の比較により TypeScript が型を絞り込む（判別可能なユニオン型 discriminated union）ので、
// 各 if 内では update.rules や update.mode に安全にアクセスできる。
function permissionUpdatesToSuggestions(
  updates: PermissionUpdate[] | undefined,
): PermissionSuggestion[] | undefined {
  if (!updates || updates.length === 0) {
    return undefined;
  }
  return updates.map((update): PermissionSuggestion => {
    const suggestion: PermissionSuggestion = { type: update.type };
    if (
      update.type === 'addRules' ||
      update.type === 'replaceRules' ||
      update.type === 'removeRules'
    ) {
      suggestion.rules = update.rules.map((rule) => ({
        toolName: rule.toolName,
        ruleContent: rule.ruleContent ?? '',
      }));
      suggestion.behavior = update.behavior;
      suggestion.destination = update.destination as
        | 'session'
        | 'localSettings'
        | 'projectSettings'
        | 'userSettings';
    }
    if (update.type === 'setMode') {
      suggestion.mode = update.mode;
      suggestion.destination = update.destination as
        | 'session'
        | 'localSettings'
        | 'projectSettings'
        | 'userSettings';
    }
    if (
      update.type === 'addDirectories' ||
      update.type === 'removeDirectories'
    ) {
      suggestion.directories = update.directories;
      suggestion.destination = update.destination as
        | 'session'
        | 'localSettings'
        | 'projectSettings'
        | 'userSettings';
    }
    return suggestion;
  });
}

// 【補足】`value is ...` はユーザー定義の型ガード。true を返すと呼び出し側で value の型が絞り込まれる。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
