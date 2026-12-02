/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークフロー祖先ディレクトリ信頼確認（workflow ancestor trust）の
// ACP 拡張メソッドについて、メソッド名・上限値・リクエスト／レスポンス型と、その入力検証関数を定義する。
// ACP 子プロセス（qwen CLI の ACP エージェント）が「作業ディレクトリの祖先ディレクトリ群にあるワークフロー定義を
// 信頼してよいか」を親（ブリッジ／デーモン）へ問い合わせるためのプロトコル定義で、両側から共有される。
// - 子（送信側）: packages/cli/src/acp-integration/workflow-ancestor-trust.ts の
//   createParentWorkflowAncestorTrustProvider()（リクエスト組み立てと応答検証に使う）
// - 親（受信側）: packages/acp-bridge/src/bridgeClient.ts の handleWorkflowAncestorTrust()
// - 親の判定ハンドラー実装: packages/cli/src/serve/workflow-ancestor-trust.ts
// 外部（別プロセス）から届く値を扱うため、型は `unknown` で受けて手動で厳密に検証する（fail-closed）。

import * as path from 'node:path';

// 【補足】ACP 拡張メソッド名（extMethod に渡す文字列）。
// 以下 3 つは悪意ある／壊れたリクエストによるメモリ肥大化を防ぐ上限:
// 祖先ディレクトリの最大個数、1 パスの最大文字数、全パス合計の最大バイト数（UTF-8）。
export const WORKFLOW_ANCESTOR_TRUST_METHOD =
  'qwen/control/workflow/ancestor-trust';
export const WORKFLOW_ANCESTOR_TRUST_MAX_ANCESTORS = 256;
export const WORKFLOW_ANCESTOR_TRUST_MAX_PATH_CHARS = 32_768;
export const WORKFLOW_ANCESTOR_TRUST_MAX_PATH_BYTES = 1024 * 1024;

// 【補足】子 → 親のリクエスト。v はプロトコルバージョン（リテラル型 `1` なので 1 以外は型エラー）。
// canonicalTargetDir は realpath 済みの対象ディレクトリ、ancestorDirs は問い合わせる祖先ディレクトリの配列。
// `readonly` は Java の final フィールドに近く、代入を型レベルで禁止する（実行時の凍結ではない）。
export interface WorkflowAncestorTrustRequest {
  readonly v: 1;
  readonly sessionId: string;
  readonly canonicalTargetDir: string;
  readonly ancestorDirs: readonly string[];
}

// 【補足】親 → 子のレスポンス。trusted[i] が ancestorDirs[i] の信頼可否（同じ長さ・同じ順序）。
export interface WorkflowAncestorTrustResponse {
  readonly v: 1;
  readonly trusted: readonly boolean[];
}

// 【補足】ブリッジがホスト側ハンドラーへ渡す判定材料。リクエスト内容に加え、ブリッジが把握している
// セッションのワークスペース（workspaceCwd）と実効作業ディレクトリ（effectiveCwd）を含む。
export interface WorkflowAncestorTrustContext {
  readonly sessionId: string;
  readonly workspaceCwd: string;
  readonly effectiveCwd: string;
  readonly canonicalTargetDir: string;
  readonly ancestorDirs: readonly string[];
}

// 【補足】ホスト側ハンドラーの判定結果。isCurrent() は判定後に状態が変わっていないかを確かめる関数で、
// bridgeClient.ts の handleWorkflowAncestorTrust() が最後に呼び、false なら全拒否に倒す（TOCTOU 対策）。
export interface WorkflowAncestorTrustDecision {
  readonly trusted: readonly boolean[];
  /** Rechecks the host's captured runtime and policy after bridge I/O. （ブリッジ側の I/O（realpath 等）の後で、ホストが判定時に捕捉したランタイムとポリシーがまだ有効かを再確認する。） */
  readonly isCurrent: () => boolean;
}

// 【補足】ホスト側の判定ハンドラーの関数型（Java の関数型インターフェースに相当）。
// packages/acp-bridge/src/bridgeOptions.ts の onWorkflowAncestorTrust オプションとして渡される。
export type WorkflowAncestorTrustHandler = (
  context: WorkflowAncestorTrustContext,
) => Promise<WorkflowAncestorTrustDecision>;

// 【補足】型ガード（戻り値型 `value is string`）。true を返した分岐では TypeScript が value を string とみなす。
// 文字列・長さ上限以内・NUL 文字（\0）を含まない・絶対パス、をすべて満たすときだけ有効なパスとする。
// NUL を拒否するのは、OS のシステムコールで文字列が途中で切れてパスがすり替わるのを防ぐため。
function isPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= WORKFLOW_ANCESTOR_TRUST_MAX_PATH_CHARS &&
    !value.includes('\0') &&
    path.isAbsolute(value)
  );
}

// 【補足】受信した params（unknown）を検証し、正しければ新しい WorkflowAncestorTrustRequest を、
// 不正なら undefined を返す（呼び出し側は undefined を invalidParams エラーや拒否として扱う）。
// 入力オブジェクトをそのまま返さず必要なフィールドだけをコピーして作り直すので、余計なプロパティは捨てられる。
export function parseWorkflowAncestorTrustRequest(
  value: unknown,
): WorkflowAncestorTrustRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const request = value as Record<string, unknown>;
  if (
    request['v'] !== 1 ||
    typeof request['sessionId'] !== 'string' ||
    request['sessionId'].trim().length === 0 ||
    request['sessionId'].includes('\0') ||
    !isPath(request['canonicalTargetDir']) ||
    !Array.isArray(request['ancestorDirs']) ||
    request['ancestorDirs'].length > WORKFLOW_ANCESTOR_TRUST_MAX_ANCESTORS
  )
    return;

  // 【補足】各祖先パスを検証しつつ、対象ディレクトリと合わせた UTF-8 バイト数の合計を上限と比較する。
  // Object.hasOwn() で「穴あき配列（sparse array、例: [ , 'a']）」の欠番を検出して拒否している。
  const ancestorDirs: string[] = [];
  let bytes = Buffer.byteLength(request['canonicalTargetDir'], 'utf8');
  for (let index = 0; index < request['ancestorDirs'].length; index++) {
    if (!Object.hasOwn(request['ancestorDirs'], index)) return;
    const ancestor = request['ancestorDirs'][index];
    if (!isPath(ancestor)) return;
    bytes += Buffer.byteLength(ancestor, 'utf8');
    if (bytes > WORKFLOW_ANCESTOR_TRUST_MAX_PATH_BYTES) return;
    ancestorDirs.push(ancestor);
  }
  return {
    v: 1,
    sessionId: request['sessionId'],
    canonicalTargetDir: request['canonicalTargetDir'],
    ancestorDirs,
  };
}

// 【補足】レスポンスの型ガード。v === 1、trusted が配列で長さが expectedLength（問い合わせた祖先数）と一致し、
// 全要素が欠番なしの boolean であるときだけ true。長さ不一致を許すと判定とディレクトリの対応がずれるため厳密に確認する。
export function isWorkflowAncestorTrustResponse(
  value: unknown,
  expectedLength: number,
): value is WorkflowAncestorTrustResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  const trusted = response['trusted'];
  if (
    response['v'] !== 1 ||
    !Array.isArray(trusted) ||
    trusted.length !== expectedLength
  )
    return false;
  for (let index = 0; index < trusted.length; index++) {
    if (!Object.hasOwn(trusted, index) || typeof trusted[index] !== 'boolean')
      return false;
  }
  return true;
}
