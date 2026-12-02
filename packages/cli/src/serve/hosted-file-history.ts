/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  HarnessCheckpointPhase,
  HarnessRunAuthorization,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { HTTP_MANAGED_SESSION_STORE_CONTRACT } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { sanitizeDaemonLogLine } from '../utils/stdioHelpers.js';
import {
  parseHostedFileHistoryRecord,
  type HostedFileHistoryRecord,
} from './hosted-file-history-protocol.js';

// 【補足】このファイルの役割: Hosted ハーネスセッションのファイル履歴レコード（HostedFileHistoryRecord）を
// Session Store（ManagedSession の authority / resources / sink）へ読み書きする永続化層。
//   - readHostedFileHistory: 最新の 'file_history' ドメインレコードを読んで検証
//   - commitHostedFileHistory: 変化があればドメインレコードとしてコミット
//   - assertHostedFileHistoryCapacity: コミット前に Store のインライン容量上限を超えないか事前確認
//   - canSettleHostedFileHistory: 未決着ターン（pendingTurn）が安全に決着できるかを判定（コールドロード時の回復判定）
//   - dropPendingHostedFileHistoryTurn: 再開不能になったターンの pendingTurn マーカーを破棄
// 主な呼び出し元: packages/cli/src/serve/hosted-harness-session/ 配下の lifecycle-routes.ts（undo ルート）、
// takeover-routes.ts、runtime-ownership.ts、turn-cancellation.ts。
// データ形式と検証は hosted-file-history-protocol.ts に分離されている。

export { HOSTED_UUID } from './hosted-file-history-protocol.js';
export type { HostedFileHistoryRecord } from './hosted-file-history-protocol.js';

// 【補足】容量超過などで「ファイル変更を開始する前に」拒否したことを表す例外。呼び出し側（lifecycle-routes.ts 等）は
// instanceof で判別し、HTTP 409（hosted_file_history_capacity_exceeded）に変換する。
export class HostedFileHistoryRefusedError extends Error {}

// 【補足】レコードをコミットした場合に Store のインラインリソース上限（maxInlineResourceBytes）を超えないかを、
// 実際のファイル変更を始める前に見積もって確認する。見積もりは最悪ケースで行う:
//   - すべての追跡ファイルの指紋を最大長のダミー値（64 桁の 0 と mode 0o7777）に置き換える
//   - pendingUndo があれば、全ファイルを filesChanged に含む受領記録が追加されたと仮定する
// 超える場合は HostedFileHistoryRefusedError を投げる（ファイルには一切触れていない状態で拒否できる）。
// `??` は null/undefined の時だけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
export async function assertHostedFileHistoryCapacity(
  session: ManagedSession,
  record: HostedFileHistoryRecord,
): Promise<void> {
  const files = Object.keys(record.state.files);
  const receipts =
    record.undoReceipts ??
    (await readHostedFileHistory(session))?.undoReceipts ??
    [];
  const content = await fileHistoryContent(session, {
    ...record,
    state: {
      ...record.state,
      files: Object.fromEntries(
        files.map((file) => [
          file,
          { digest: `sha256:${'0'.repeat(64)}`, mode: 0o7777 },
        ]),
      ),
    },
    undoReceipts: [
      ...receipts,
      ...(record.pendingUndo
        ? [{ ...record.pendingUndo, filesChanged: files, conflict: false }]
        : []),
    ],
  });
  // Reserve the authority's UUID command, revision and prior resource reference.
  // Fingerprints and undo receipts above bound the record after file effects.
  //
  // 日本語
  // Authority 側が付け足す UUID のコマンド ID・リビジョン・直前のリソース参照のぶんの余白（1024 バイト）を確保する。
  // 上で作った最大長の指紋と undo 受領記録により、ファイル変更後のレコードサイズの上限を見積もっている。
  if (
    Buffer.byteLength(JSON.stringify(content)) >
    HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes - 1024
  )
    throw new HostedFileHistoryRefusedError(
      'Hosted file history capacity is exhausted; no file mutation was started. Use a new Session for further Write/Edit.',
    );
}

// 【補足】Store に書き込む実際のコンテンツを組み立てる。レコード本体に加えて、会話履歴（transcript）上の
// 'system' / 'file_history_snapshot' エントリ（record）を添える。parentUuid に会話の最後のエントリを指定して
// 会話チェーンにつなげるため、会話が 1 件も無い（所有する会話が無い）場合はエラーとする。
// `.at(-1)` は配列の末尾要素を返す（空なら undefined）。
async function fileHistoryContent(
  session: ManagedSession,
  record: HostedFileHistoryRecord,
) {
  const previous = (await session.sink.project()).at(-1);
  if (!previous)
    throw new Error('Hosted file history has no owning conversation.');
  return {
    ...record,
    record: {
      uuid: randomUUID(),
      parentUuid: previous.uuid,
      sessionId: record.state.ownerSessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'file_history_snapshot',
      cwd: previous.cwd,
      version: previous.version,
      systemPayload: { snapshots: record.state.snapshots },
    },
  };
}

// 【補足】Authority が保持する最新の 'file_history' ドメインレコードを読み、リソース本体（JSON）を取得して
// 所有セッション ID 付きで検証する。まだ一度も保存されていなければ undefined を返す。
export async function readHostedFileHistory(
  session: ManagedSession,
): Promise<HostedFileHistoryRecord | undefined> {
  const latest = session.authority.domainRecord('file_history');
  if (!latest) return undefined;
  return parseHostedFileHistoryRecord(
    JSON.parse(
      (await session.resources.read(latest.recordRef)).toString('utf8'),
    ),
    session.authority.sessionHeader.sessionKey.sessionId,
  );
}

// 【補足】`Extract<U, {status: 'blocked'}>` はユニオン型 U から status が 'blocked' のメンバーだけを取り出す
// ユーティリティ型。その `['reason']` で、ブロック理由の文字列リテラル型を得ている。
type HarnessRunAuthorizationBlockedReason = Extract<
  HarnessRunAuthorization,
  { status: 'blocked' }
>['reason'];

/** One name per conjunct that can keep the pending turn from settling. （未決着ターンの決着を妨げうる条件（論理積の各項）ごとに 1 つずつ付けた名前） */
// 【補足】テンプレートリテラル型（`authorization_blocked_${...}` など）は、文字列リテラル型を組み合わせて
// 新しい文字列リテラル型の集合を作る TypeScript 固有の機能。閉じた（列挙可能な）ユニオンになる。
export type HostedFileHistorySettleBlocker =
  // (production-unreachable: the caller checked pendingUndo upstream)
  // （本番では到達不能: 呼び出し元が上流で pendingUndo を確認済み）
  | 'undo_pending'
  // (production-unreachable: every caller requires a pending turn)
  // （本番では到達不能: どの呼び出し元も pendingTurn があることを前提にしている）
  | 'no_pending_turn'
  | 'no_pending_message'
  | 'authorization_initial'
  | `authorization_blocked_${HarnessRunAuthorizationBlockedReason}`
  | 'checkpoint_identity_mismatch'
  // (production-unreachable from the load gate)
  // （ロード時のゲートからは本番で到達不能）
  // 【補足】'pending_turn_mismatch' は canSettleHostedFileHistory() 自身は返さず、
  // hosted-harness-session/session-open.ts や hosted-workspace-tool-turn.ts が「別ターンの記録」を検出した時に使う。
  | 'pending_turn_mismatch'
  // (production-unreachable other than the phases the caller proves gated)
  // （呼び出し元がゲート済みと証明しているフェーズ以外は、本番で到達不能）
  | `phase_${HarnessCheckpointPhase}`
  | 'pending_message_not_ready'
  // (production-unreachable: parsers refuse an unsettled tool item)
  // （本番では到達不能: パーサーが未決着のツール項目を拒否する）
  | 'tool_item_unsettled'
  | 'pending_message_absent'
  | 'assistant_mismatch'
  | 'no_pending_tool_calls'
  | 'unexpected_tail_item'
  | 'duplicate_tool_call_id'
  | 'tool_results_mismatch';

/**
 * The settle verdict: `blocker` names the blocking conjunct and stays a
 * byte-identical member of the closed union; `detail` rides beside it with
 * the sub-cause core recorded — today only a blocked authorization's
 * message — and is never concatenated into the ground.
 *
 * 日本語
 * 決着判定の結果。`blocker` は決着を妨げている条件の名前で、閉じたユニオン型のメンバーと
 * バイト単位で同一のまま保たれる。`detail` はその横に添えられる、コアが記録した下位原因
 * （現状はブロックされた認可（authorization）のメッセージのみ）で、理由文字列（ground）に連結されることはない。
 * 【補足】ログやエラー理由の機械的な照合（テストやモニタリング）を壊さないよう、可変テキストを分離している。
 */
export interface HostedFileHistorySettlement {
  blocker: HostedFileHistorySettleBlocker;
  detail?: string;
}

/**
 * Null when the pending turn settles clean; otherwise the blocking conjunct
 * the cold-load refusal may log. Conjuncts are evaluated pending undo first,
 * then pending turn, then pending message, then authorization and tail, so a
 * multi-fault record names the earliest conjunct this order produces.
 *
 * 日本語
 * 未決着のターンがきれいに決着できる場合は null を返し、そうでなければコールドロード時の拒否処理が
 * ログに出せる「決着を妨げている条件」を返す。条件は pending undo → pending turn → pending message →
 * 認可（authorization）と末尾（tail）の順に評価されるので、複数の不備があるレコードではこの順で最初に
 * 引っかかった条件が名前として返る。
 * 【補足】「きれいに決着できる」とは、チェックポイントが results_ready フェーズにあり、会話履歴上で
 * 対象アシスタントメッセージの後ろに tool_result だけが並び、全ツール呼び出し ID に過不足なく結果がそろっている状態。
 * 呼び出し元: packages/cli/src/serve/hosted-harness-session/turn-cancellation.ts、session-open.ts（コールドロード時）、
 * packages/cli/src/serve/hosted-workspace-tool-turn.ts。
 */
export async function canSettleHostedFileHistory(
  session: ManagedSession,
  record: Pick<
    HostedFileHistoryRecord,
    'pendingTurn' | 'pendingUndo' | 'pendingMessageId'
  >,
): Promise<HostedFileHistorySettlement | null> {
  if (record.pendingUndo) return { blocker: 'undo_pending' };
  if (!record.pendingTurn) return { blocker: 'no_pending_turn' };
  if (!record.pendingMessageId) return { blocker: 'no_pending_message' };
  const authorization = await session.authority.harnessRunAuthorization();
  if (authorization.status !== 'runnable')
    return authorization.status === 'blocked'
      ? {
          blocker: `authorization_blocked_${authorization.reason}`,
          // The message is Store-influenced free text that rides into the
          // single-line stderr tags and the thrown recovery Error, so it is
          // stripped and capped here, once, at the point it is produced.
          // このメッセージは Store の影響を受ける自由テキストで、1 行形式の stderr タグや投げられる回復用 Error に
          // そのまま乗るため、生成されるこの地点で 1 回だけ（制御文字等を）除去し長さを制限する。
          detail:
            authorization.message === undefined
              ? undefined
              : sanitizeDaemonLogLine(authorization.message),
        }
      : { blocker: `authorization_${authorization.status}` };
  const checkpoint = authorization.checkpoint;
  const items = checkpoint.tools?.items ?? [];
  if (
    checkpoint.identity.promptId !== record.pendingTurn ||
    checkpoint.identity.turnId !== record.pendingTurn
  )
    return { blocker: 'checkpoint_identity_mismatch' };
  if (checkpoint.continuation.phase !== 'results_ready')
    return { blocker: `phase_${checkpoint.continuation.phase}` };
  if (!items.some((item) => item.modelMessageId === record.pendingMessageId))
    return { blocker: 'pending_message_not_ready' };
  // The parser enforces state === 'settled' iff outcomeRef !== null, so the
  // state arm alone decides for every checkpoint that can reach here.
  // パーサーが「state === 'settled' ⇔ outcomeRef !== null」を強制しているので、ここに到達しうる
  // すべてのチェックポイントについて state の判定だけで十分。
  if (items.some((item) => item.state !== 'settled'))
    return { blocker: 'tool_item_unsettled' };
  // 【補足】ここから会話履歴（sink.project()）側の検証。対象ターンのエントリだけを抽出し、
  // 最後のアシスタントメッセージを探して、それが pendingMessageId と一致するか、その後ろ（tail）が
  // tool_result だけで、functionCall の ID 集合と functionResponse の ID 集合が一致するかを確認する。
  const current = (await session.sink.project()).filter(
    (item) => item.daemonPromptId === record.pendingTurn,
  );
  const index = current.findLastIndex((item) => item.type === 'assistant');
  const assistant = index === -1 ? undefined : current[index];
  if (assistant === undefined) return { blocker: 'pending_message_absent' };
  if (assistant.uuid !== record.pendingMessageId)
    return { blocker: 'assistant_mismatch' };
  const calls =
    assistant.message?.parts?.flatMap((part) =>
      part.functionCall?.id ? [part.functionCall.id] : [],
    ) ?? [];
  const tail = current.slice(index + 1);
  const results = tail.flatMap(
    (item) =>
      item.message?.parts?.flatMap((part) =>
        part.functionResponse?.id ? [part.functionResponse.id] : [],
      ) ?? [],
  );
  if (calls.length === 0) return { blocker: 'no_pending_tool_calls' };
  if (!tail.every((item) => item.type === 'tool_result'))
    return { blocker: 'unexpected_tail_item' };
  if (new Set(calls).size !== calls.length)
    return { blocker: 'duplicate_tool_call_id' };
  return isDeepStrictEqual(calls.sort(), results.sort())
    ? null
    : { blocker: 'tool_results_mismatch' };
}

// 【補足】ファイル履歴レコードを Store にコミットする。
//   1. 引数に undoReceipts が無ければ保存済みのものを引き継ぐ（受領記録を誤って消さないため）
//   2. 保存済みと深い等価（isDeepStrictEqual）なら何もしない（無駄な書き込み・リビジョン増加を避ける）
//   3. commandId はランダム UUID、contentDigest はレコード JSON の SHA-256 として commitDomainRecord を呼ぶ
// 第 3 引数 { class: 'trusted_entry' } は書き込み主体（アクター）の分類で、「信頼された入口（デーモン）」が
// 書いたことを示す（packages/core/src/managed-runtime/managed-session-records.ts の MANAGED_SESSION_ACTOR_CLASSES）。
export async function commitHostedFileHistory(
  session: ManagedSession,
  record: HostedFileHistoryRecord,
): Promise<void> {
  const saved = await readHostedFileHistory(session);
  record = {
    ...record,
    undoReceipts: record.undoReceipts ?? saved?.undoReceipts ?? [],
  };
  if (isDeepStrictEqual(saved, record)) return;
  const content = await fileHistoryContent(session, record);
  await session.authority.commitDomainRecord(
    {
      operation: 'commitFileHistory',
      commandId: `hosted-history:${randomUUID()}`,
      sessionKey: session.authority.sessionHeader.sessionKey,
      contentDigest: createHash('sha256')
        .update(JSON.stringify(record))
        .digest('hex'),
    },
    {
      domain: 'file_history',
      content,
    },
    { class: 'trusted_entry' },
  );
}

/** A Turn that can no longer resume never reconciles its pending file
 * history, so the obligation dies with it — the cancel and continue routes
 * both own this retirement, and any later route that finds the marker owed
 * after a settled Turn runs it again.
 *
 * 日本語
 * 再開できなくなったターン（Turn）は、保留中のファイル履歴を突き合わせ（reconcile）することがないので、
 * その義務もターンと一緒に消える。cancel ルートと continue ルートの両方がこの破棄処理を担い、
 * 決着済みターンの後でマーカーが残っているのを見つけた後続ルートは、これを再度実行する。
 * 【補足】保存済みの pendingTurn が引数 promptId と一致する場合のみ、pendingTurn / pendingUndo を null にして
 * コミットする（undoReceipts は commitHostedFileHistory 側で引き継がれる）。一致しなければ何もしない（冪等）。
 * 呼び出し元: hosted-harness-session/ 配下の takeover-routes.ts、runtime-ownership.ts、session-open.ts、turn.ts。 */
export async function dropPendingHostedFileHistoryTurn(
  session: ManagedSession,
  promptId: string,
): Promise<void> {
  const saved = await readHostedFileHistory(session);
  if (saved?.pendingTurn !== promptId) return;
  await commitHostedFileHistory(session, {
    schemaVersion: 1,
    state: saved.state,
    pendingTurn: null,
    pendingUndo: null,
  });
}
