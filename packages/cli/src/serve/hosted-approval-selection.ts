/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスで、Turn（プロンプト 1 回分の実行）ごとの
// 「承認選択（approval selection）」— 承認モード（default / auto-edit / yolo / auto）、改訂番号（revision）、
// plan モード、権限ルール — を検証・読み出し・合成する。
//   - parseHostedApprovalSelection(): 外部から来た JSON の厳密な検証。
//   - readHostedTurnApprovalSelection(): Turn の受理イベント（input.accepted）や wake の保存値から
//     その Turn にピン留めされた選択を読む。
//   - hostedTurnApproval(): セッション定義の初期承認設定と選択を突き合わせ、Turn の実効設定を作る。
//   - createHostedLiveApprovalReader(): 待機中に承認モードの変更を追跡するポーリング用リーダー。
// 主な呼び出し元: ./hosted-harness-session/turn.ts（hostedApprovalForTurn）、
// ./hosted-harness-session/session-open.ts、takeover-routes.ts、./hosted-approval-continuation.ts。

import { isDeepStrictEqual } from 'node:util';
import {
  parseManagedPermissionRules,
  nonEmptyManagedPermissionRules,
  type ManagedPermissionRules,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import type {
  HostedApprovalMode,
  HostedApprovalSettings,
} from './hosted-tool-approval.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedSessionApprovalSelection } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';

// 【補足】承認選択。revision は制御面で選択が変わるたびに増える単調増加の番号で、0 は
// 「セッション定義の初期値そのもの」を意味する。planMode は true のときだけ存在し（`?: true` は
// 「true か未定義」しか取らない型）、permissionRules は空でないときだけ存在する。
export interface HostedApprovalSelection {
  mode: HostedApprovalMode;
  revision: number;
  planMode?: true;
  permissionRules?: ManagedPermissionRules;
}

// 【補足】unknown の値を HostedApprovalSelection に検証・変換する。undefined は「選択なし」で
// undefined を返し、不正なら Error を投げる。検証内容:
//   1. キーの総数が「mode + revision（2）＋ planMode（true のとき 1）＋ permissionRules（あれば 1）」と
//      一致すること（未知のキーを混入させない）。planMode は存在するなら true でなければならない。
//   2. mode は 4 種のいずれか。revision は安全な整数（Number.isSafeInteger）で、planMode なら 1 以上、
//      それ以外は 0 以上。
//   3. revision 0 なのに mode が 'auto' または権限ルール付きなら拒否する（制御面がこれらを設定すると
//      必ず revision が 1 以上に進む、という契約を前提にしていると思われる【推測】）。
// 戻り値は条件付きスプレッド（`...(cond ? {...} : {})`）で、不要なキーを作らないようにしている。
export function parseHostedApprovalSelection(
  value: unknown,
): HostedApprovalSelection | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Hosted approval selection.');
  const selection = value as Record<string, unknown>;
  if (
    Object.keys(selection).length !==
      (selection['planMode'] === true ? 3 : 2) +
        (selection['permissionRules'] === undefined ? 0 : 1) ||
    (Object.hasOwn(selection, 'planMode') && selection['planMode'] !== true) ||
    (selection['mode'] !== 'default' &&
      selection['mode'] !== 'auto-edit' &&
      selection['mode'] !== 'yolo' &&
      selection['mode'] !== 'auto') ||
    typeof selection['revision'] !== 'number' ||
    !Number.isSafeInteger(selection['revision']) ||
    selection['revision'] < (selection['planMode'] === true ? 1 : 0)
  )
    throw new Error('Invalid Hosted approval selection.');
  const permissionRules =
    selection['permissionRules'] === undefined
      ? undefined
      : nonEmptyManagedPermissionRules(
          parseManagedPermissionRules(selection['permissionRules']),
        );
  if (
    selection['revision'] === 0 &&
    (selection['mode'] === 'auto' || permissionRules)
  )
    throw new Error('Invalid Hosted approval selection.');
  return {
    mode: selection['mode'] as HostedApprovalMode,
    revision: selection['revision'],
    ...(selection['planMode'] === true ? { planMode: true as const } : {}),
    ...(permissionRules ? { permissionRules } : {}),
  };
}

// 【補足】Turn（promptId）に適用すべき承認選択を、セッションのジャーナルから読み出す。
// 手順:
//   1. コミット済みイベントから、この promptId の最新の input.accepted を探す（findLast）。
//   2. その source が 'hosted-harness' 以外（wake 由来の入力など）なら、readWakeSelection が渡されていれば
//      ストアの現在の選択を読み、無ければ undefined（セッション自身の設定にフォールバック）。
//   3. hosted-harness 由来なら、ペイロードの admissionRef（受理時に保存した耐久参照）を検証し、
//      リソースストアから JSON を読み、approvalSelection を取り出す。promptId が違えば別入力のものとして拒否。
// 戻り値 undefined は「この Turn に固有の選択は無い」。
export async function readHostedTurnApprovalSelection(
  session: ManagedSession,
  promptId: string,
  readWakeSelection?: () => Promise<
    ManagedSessionApprovalSelection | undefined
  >,
): Promise<HostedApprovalSelection | undefined> {
  const accepted = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast(
      (event) =>
        event.kind === 'input.accepted' &&
        event.payload['inputId'] === promptId,
    );
  if (accepted?.payload['source'] !== 'hosted-harness') {
    if (!accepted || !readWakeSelection) return undefined;
    const selection = parseHostedApprovalSelection(await readWakeSelection());
    // A wake whose store holds no selection has nothing to pin: fall back to
    // the Session's own approval settings, exactly as a hosted-harness input
    // without an admission does. Only a malformed stored selection is an
    // error, and parseHostedApprovalSelection raises that itself.
    // ストアに選択を持たない wake にはピン留めするものが無い: admission の無い hosted-harness 入力と
    // まったく同じく、セッション自身の承認設定にフォールバックする。エラーになるのは保存済みの選択が
    // 不正な形式の場合だけで、それは parseHostedApprovalSelection 自身が投げる。
    if (!selection) return undefined;
    return selection;
  }
  const rawRef = accepted?.payload['admissionRef'];
  if (rawRef === undefined) return undefined;
  const ref = assertManagedSessionDurableRef(
    rawRef,
    'approval selection admission',
  );
  if (
    ref.kind !== 'managed-admission' ||
    ref.schemaVersion !== 1 ||
    ref.byteLength > 64 * 1024
  )
    throw new Error('Invalid Hosted approval selection admission.');
  const admission: unknown = JSON.parse(
    (await session.resources.read(ref)).toString('utf8'),
  );
  if (!admission || typeof admission !== 'object' || Array.isArray(admission))
    throw new Error('Invalid Hosted approval selection admission.');
  const fields = admission as Record<string, unknown>;
  if (fields['approvalSelection'] === undefined) return undefined;
  if (fields['promptId'] !== promptId)
    throw new Error('Hosted approval selection belongs to another input.');
  return parseHostedApprovalSelection(fields['approvalSelection']);
}

// 【補足】Turn の実効承認設定を決める。pinned（呼び出し側が既に読んだ選択）が無ければジャーナルから読む。
// 選択が無ければセッション定義の initial をそのまま返す。選択があるのに initial が無い、または
// revision 0 なのに mode / 権限ルールが定義と食い違う場合は整合性違反として例外。
// 戻り値の timeoutMs は常に定義側（initial）の値を引き継ぐ（承認待ちのタイムアウトは選択で変わらない）。
// 呼び出し元: ./hosted-harness-session/turn.ts の hostedApprovalForTurn()。
export async function hostedTurnApproval(
  session: ManagedSession,
  promptId: string,
  initial: HostedApprovalSettings | undefined,
  pinned?: HostedApprovalSelection,
): Promise<HostedApprovalSettings | undefined> {
  const selection =
    pinned ?? (await readHostedTurnApprovalSelection(session, promptId));
  if (!selection) return initial;
  if (
    !initial ||
    (selection.revision === 0 &&
      (selection.mode !== initial.mode ||
        !isDeepStrictEqual(selection.permissionRules, initial.permissionRules)))
  )
    throw new Error(
      'Hosted approval selection conflicts with the Session definition.',
    );
  const permissionRules = nonEmptyManagedPermissionRules(
    selection.permissionRules,
  );
  return {
    mode: selection.mode,
    timeoutMs: initial.timeoutMs,
    ...(permissionRules ? { permissionRules } : {}),
  };
}

// 【補足】承認待ちの間、制御面の承認選択を繰り返し読むための関数（クロージャ）を作る。
// 返された関数を呼ぶたびに query() でストアを読み、検証して実効設定を返す。
// 検証（後退・矛盾の検出）:
//   - 選択が無い、revision が前回より小さい（後退）、権限ルールが定義と異なる、
//     同じ revision なのに中身が変わった、のいずれかなら例外。
// 並行性: `tail` に Promise をつなぐことで、呼び出しが重なっても読み取りを直列化し、`previous` の更新が
// 順序どおりに行われるようにする（tail 側は成功・失敗とも undefined に変換して、失敗が次の呼び出しへ
// 伝播しないようにする）。呼び出し元へは各回の結果 work をそのまま返す。
// 利用箇所: ./hosted-harness-session/turn.ts で readSettings として作られ、hostedLiveApprovalPoll() が
// 待機中にモード切替（例: yolo への変更で自動承認）を検出するのに使う。
export function createHostedLiveApprovalReader(
  initial: HostedApprovalSettings,
  admission: HostedApprovalSelection | undefined,
  query: () => Promise<ManagedSessionApprovalSelection | undefined>,
): () => Promise<HostedApprovalSettings> {
  // 【補足】比較の基準。admission（Turn にピン留めされた選択）が無ければ定義の初期値を revision 0 として扱う。
  let previous: ManagedSessionApprovalSelection = admission ?? {
    mode: initial.mode,
    revision: 0,
    ...(initial.permissionRules
      ? { permissionRules: initial.permissionRules }
      : {}),
  };
  let tail = Promise.resolve();
  return () => {
    const work = tail.then(async () => {
      const selection = parseHostedApprovalSelection(await query());
      if (
        !selection ||
        selection.revision < previous.revision ||
        !isDeepStrictEqual(
          selection.permissionRules,
          initial.permissionRules,
        ) ||
        (selection.revision === previous.revision &&
          (selection.mode !== previous.mode ||
            !isDeepStrictEqual(
              selection.permissionRules,
              previous.permissionRules,
            )))
      )
        throw new Error(
          'Hosted live approval selection is missing or regressed.',
        );
      previous = selection;
      const permissionRules = nonEmptyManagedPermissionRules(
        selection.permissionRules,
      );
      return {
        mode: selection.mode,
        timeoutMs: initial.timeoutMs,
        ...(permissionRules ? { permissionRules } : {}),
      };
    });
    tail = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  };
}
