/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Agent の「エージェント定義のピン（pin）」— どのエージェントの
// どのリビジョンでセッションを動かすか — を、ハーネスが受け取った JSON から厳密に検証・復元し、
// 定義に紐づくインストラクション本文を耐久ストア（resource store）から読み出して改ざんを検証する。
// 主な呼び出し元:
//   - ./hosted-harness-session/session-open.ts: セッション作成/ロード時に parseHostedAgentDefinition() で
//     リクエストを検証し、保存済み定義と sameHostedAgentDefinition() で同一性を確認する。
//   - ./hosted-harness-session/workspace-restore.ts, takeover-routes.ts, lifecycle-routes.ts:
//     readHostedAgentInstructions() でシステム指示を取得する。
//   - ./hosted-workflow-turn.ts: ピン留めモデルが使えないとき HostedModelUnavailableError を投げる。

import { createHash } from 'node:crypto';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import { HOSTED_SKILL_CATALOG_MAX_BYTES } from './hosted-skill-catalog.js';

// 【補足】エージェント定義のピン。agentId/revision/digest の 3 つ組が同一性（identity）で、
// model/instructionsRef/skillsRef は作成時（create）だけ受け付ける付随情報。
// instructionsRef/skillsRef は本文そのものではなく、耐久ストア上のオブジェクトへの参照
// （kind・schemaVersion・byteLength・digest を持つ）。
export interface HostedAgentDefinition {
  agentId: string;
  revision: string;
  digest: string;
  model?: { id: string };
  instructionsRef?: ManagedSessionDurableRef;
  skillsRef?: ManagedSessionDurableRef;
}

// 【補足】unknown の入力を検証して HostedAgentDefinition に変換する。
//   - value が undefined なら「定義なし」として undefined を返す（エラーではない）。
//   - create=true（セッション作成時）は全 6 フィールドを許可、false（既存セッションの再オープン時）は
//     同一性の 3 フィールドだけを許可する。未知のキーがあれば拒否（許可リスト方式で厳格に検証）。
//   - agentId は `agent_` + 32 桁の 16 進、revision は先頭 0 なしの最大 18 桁の 10 進文字列
//     （JavaScript の number では 2^53 を超える値を正確に扱えないため文字列で持つ【推測】）、
//     digest は 64 桁の 16 進（SHA-256）。
//   - 参照フィールドは kind/schemaVersion/サイズ上限（instructions は 64 KiB、skills はカタログ上限）を確認。
// どれかに違反すると Error を投げる。`create = true` はデフォルト引数（Java のオーバーロードの代わり）。
export function parseHostedAgentDefinition(
  value: unknown,
  create = true,
): HostedAgentDefinition | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid agent definition.');
  const pin = value as Record<string, unknown>;
  const fields = create
    ? ['agentId', 'revision', 'digest', 'model', 'instructionsRef', 'skillsRef']
    : ['agentId', 'revision', 'digest'];
  if (
    Object.keys(pin).some((key) => !fields.includes(key)) ||
    typeof pin['agentId'] !== 'string' ||
    !/^agent_[0-9a-f]{32}$/u.test(pin['agentId']) ||
    typeof pin['revision'] !== 'string' ||
    !/^[1-9][0-9]{0,17}$/u.test(pin['revision']) ||
    typeof pin['digest'] !== 'string' ||
    !/^[0-9a-f]{64}$/u.test(pin['digest'])
  )
    throw new Error('Invalid agent definition identity.');
  const result: HostedAgentDefinition = {
    agentId: pin['agentId'],
    revision: pin['revision'],
    digest: pin['digest'],
  };
  if (pin['model'] !== undefined) {
    const model = pin['model'] as Record<string, unknown> | null;
    if (
      !model ||
      typeof model !== 'object' ||
      Array.isArray(model) ||
      Object.keys(model).length !== 1 ||
      typeof model['id'] !== 'string' ||
      !model['id'].trim()
    )
      throw new Error('Invalid agent model.');
    result.model = { id: model['id'] };
  }
  if (pin['instructionsRef'] !== undefined) {
    const ref = assertManagedSessionDurableRef(
      pin['instructionsRef'] as ManagedSessionJsonValue,
      'agent instructions',
    );
    if (
      ref.kind !== 'managed-agent-instructions' ||
      ref.schemaVersion !== 1 ||
      ref.byteLength > 64 * 1024
    )
      throw new Error('Invalid agent instructions reference.');
    result.instructionsRef = ref;
  }
  if (pin['skillsRef'] !== undefined) {
    const ref = assertManagedSessionDurableRef(
      pin['skillsRef'] as ManagedSessionJsonValue,
      'agent skills',
    );
    if (
      ref.kind !== 'managed-agent-skills' ||
      ref.schemaVersion !== 1 ||
      ref.byteLength > HOSTED_SKILL_CATALOG_MAX_BYTES
    )
      throw new Error('Invalid agent skills reference.');
    result.skillsRef = ref;
  }
  return result;
}

// 【補足】保存済みと要求された定義の同一性（agentId・revision・digest の 3 つ）が一致するかを比べる。`?.` を使うので
// 両方 undefined（定義なし同士）でも true になる。片方だけ undefined なら false。
export function sameHostedAgentDefinition(
  saved: HostedAgentDefinition | undefined,
  requested: HostedAgentDefinition | undefined,
): boolean {
  return (
    saved?.agentId === requested?.agentId &&
    saved?.revision === requested?.revision &&
    saved?.digest === requested?.digest
  );
}

// 【補足】定義が参照するインストラクション本文を耐久ストアから読み、(1) 長さが参照と一致
// (2) 64 KiB 以下 (3) SHA-256 が参照の digest と一致、をすべて確認してから UTF-8 文字列として返す。
// TextDecoder の fatal: true により、不正な UTF-8 バイト列は置換文字にせず例外にする。
// 参照が無ければ undefined。resources は Pick<..., 'read'> 型で、read メソッドだけを要求する
// （テストでスタブを渡しやすくするための最小インターフェース）。
export async function readHostedAgentInstructions(
  pin: HostedAgentDefinition | undefined,
  resources: Pick<ManagedSessionResourceStore, 'read'>,
): Promise<string | undefined> {
  const ref = pin?.instructionsRef;
  if (!ref) return undefined;
  const bytes = await resources.read(ref);
  if (
    bytes.byteLength !== ref.byteLength ||
    bytes.byteLength > 64 * 1024 ||
    createHash('sha256').update(bytes).digest('hex') !== ref.digest
  )
    throw new Error('Agent instructions do not match their reference.');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// 【補足】ピン留めされたエージェントのモデルが利用できないことを表すエラー。
// ./hosted-harness-session/takeover-routes.ts は instanceof で判別し、Turn の失敗理由
// （failureReason）を 'model_unavailable' にする。`{ cause }` は ES2022 のエラー原因チェーン（Java の
// Throwable(cause) に相当）。
export class HostedModelUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('model_unavailable: The pinned agent model is unavailable.', {
      cause,
    });
    this.name = 'HostedModelUnavailableError';
  }
}
