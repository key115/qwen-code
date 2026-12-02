/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッションでターン（プロンプト）ごとに指定されたモデル選択
// （modelId と revision）を検証・読み出す。モデル選択は入力の受理時に「入場記録（admission）」として
// 永続化されており、readHostedTurnModelSelection() はジャーナルの 'input.accepted' イベントから
// その記録を辿って取り出す。
// 主な呼び出し元: hosted-harness-session/lifecycle-routes.ts（リクエストの modelSelection を
// parseHostedModelSelection() で検証）、hosted-harness-session/takeover-routes.ts
// （readHostedTurnModelSelection() でターン再開時に選択を復元）。ほかに hosted-harness-session/turn.ts と
// interaction-routes.ts でも同じ関数が使われる。
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// 【補足】ターンで使うモデルの選択。revision はモデル定義の版（1 以上）。
export interface HostedModelSelection {
  modelId: string;
  revision: number;
}

// 【補足】未知の値を HostedModelSelection に検証・変換する。未指定は undefined、
// キーが 2 つちょうどでない・modelId が空や 512 バイト超・制御文字を含む・revision が 1 未満などは例外。
export function parseHostedModelSelection(
  value: unknown,
): HostedModelSelection | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Hosted model selection.');
  const selection = value as Record<string, unknown>;
  if (
    Object.keys(selection).length !== 2 ||
    typeof selection['modelId'] !== 'string' ||
    !selection['modelId'].trim() ||
    Buffer.byteLength(selection['modelId']) > 512 ||
    /[\p{Cc}]/u.test(selection['modelId']) ||
    typeof selection['revision'] !== 'number' ||
    !Number.isSafeInteger(selection['revision']) ||
    selection['revision'] < 1
  )
    throw new Error('Invalid Hosted model selection.');
  return {
    modelId: selection['modelId'],
    revision: selection['revision'],
  };
}

// 【補足】指定 promptId の入力について、受理時に記録されたモデル選択を読み出す。
// 1. ジャーナルから最後の 'input.accepted' イベント（inputId === promptId）を探す
// 2. hosted-harness 経由の入力でなければ、または admissionRef が無ければ undefined
// 3. 参照の種類・スキーマ版・サイズ（64KB 以下）を検証してリソースを読み、JSON をパース
// 4. modelSelection が無ければ undefined。promptId が一致しなければ取り違えとして例外
// 【補足】findLast() は ES2023 の配列メソッドで、末尾から条件に合う要素を探す。
export async function readHostedTurnModelSelection(
  session: ManagedSession,
  promptId: string,
): Promise<HostedModelSelection | undefined> {
  const accepted = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast(
      (event) =>
        event.kind === 'input.accepted' &&
        event.payload['inputId'] === promptId,
    );
  if (accepted?.payload['source'] !== 'hosted-harness') return undefined;
  const rawRef = accepted?.payload['admissionRef'];
  if (rawRef === undefined) return undefined;
  const ref = assertManagedSessionDurableRef(
    rawRef,
    'model selection admission',
  );
  if (
    ref.kind !== 'managed-admission' ||
    ref.schemaVersion !== 1 ||
    ref.byteLength > 64 * 1024
  )
    throw new Error('Invalid Hosted model selection admission.');
  const admission: unknown = JSON.parse(
    (await session.resources.read(ref)).toString('utf8'),
  );
  if (!admission || typeof admission !== 'object' || Array.isArray(admission))
    throw new Error('Invalid Hosted model selection admission.');
  const fields = admission as Record<string, unknown>;
  if (fields['modelSelection'] === undefined) return undefined;
  if (fields['promptId'] !== promptId)
    throw new Error('Hosted model selection belongs to another input.');
  return parseHostedModelSelection(fields['modelSelection']);
}
