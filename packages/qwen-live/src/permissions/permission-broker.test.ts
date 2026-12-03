/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  BackendAdaptor,
  BackendHandle,
  PermissionOption,
} from '../adaptor/types.js';
import { PermissionBroker } from './permission-broker.js';
// 【補足】このファイルの役割: permission-broker.ts の PermissionBroker（音声 UI 側の権限確認の仲介役）の単体テスト。
// バックエンドのコーディングエージェントが「このコマンドを実行してよいか」と尋ねてきたとき、
// 1. 未回答の要求を req_1, req_2… という音声向けハンドルで管理し、
// 2. ユーザーの音声回答（allow / deny / allow_always）をアダプタ（respondPermission）へ届け、
// 3. 「常に許可（allow_always）」はブローカー内だけのセッション単位・TTL 付きルールとして保持し、
//    完全に同じコマンドの再要求にだけ黙って自動応答する、
// という仕様を検証する。権限まわりは安全性に直結するため、「許可が広がりすぎない」ことを特に細かく確認している。
// 実運用の呼び出し元は packages/qwen-live/src/orchestrator/live-session.ts。

// 【補足】テストで使う固定のバックエンド識別子（セッション ID 's1'、アダプタ種別 'fake'）。
const BACKEND: BackendHandle = { id: 's1', adaptor: 'fake' };

// 【補足】権限要求に付く選択肢（許可 / 拒否）。readonly 配列なのでテスト中に変更されない。
const OPTIONS: readonly PermissionOption[] = [
  { optionId: 'allow', kind: 'proceed' },
  { optionId: 'deny', kind: 'reject' },
];

// 【補足】アダプタの偽物。respondPermission（回答をバックエンドへ届ける）だけを持ち、既定で 'delivered'（配達済み）を返す。
// テストごとに mockResolvedValueOnce 等で 'already_resolved' や例外に差し替えて異常系を作る。
function createAdaptor() {
  return {
    respondPermission: vi.fn(
      async (): Promise<'delivered' | 'already_resolved'> => 'delivered',
    ),
  };
}

// 【補足】ReturnType<typeof createAdaptor> は「関数の戻り値の型」を取り出す TypeScript の型演算。モック付きの型をそのまま使える。
type FakeAdaptor = ReturnType<typeof createAdaptor>;

// 【補足】テスト用の一式（rig）。clock.now を書き換えることで、ブローカーが参照する現在時刻を自由に進められる。
interface Rig {
  adaptor: FakeAdaptor;
  broker: PermissionBroker;
  clock: { now: number };
  logEvents: Array<{ type: string; payload: Record<string, unknown> }>;
}

// 【補足】ブローカーを組み立てるヘルパー。ruleTtlMs（常に許可ルールの有効期間）を指定したときだけ渡し、
// それ以外は既定値（30 分）を使わせる。log に渡されたイベントは logEvents に記録して後で検証する。
// `adaptor as unknown as BackendAdaptor` は、一部メソッドしか持たない偽物を本物の型として扱うための二段階キャスト。
function createBroker(options?: { ruleTtlMs?: number }): Rig {
  const adaptor = createAdaptor();
  const clock = { now: 1_000_000 };
  const logEvents: Rig['logEvents'] = [];
  const broker = new PermissionBroker({
    adaptorFor: () => adaptor as unknown as BackendAdaptor,
    now: () => clock.now,
    ...(options?.ruleTtlMs !== undefined
      ? { ruleTtlMs: options.ruleTtlMs }
      : {}),
    log: (type, payload) => {
      logEvents.push({ type, payload });
    },
  });
  return { adaptor, broker, clock, logEvents };
}

// 【補足】バックエンドからの権限要求を 1 件発生させるヘルパー。省略時は requestId='r1'、
// セッション 'session_1'、タイトル 'Bash: rm -rf /a'（危険なコマンドの例）になる。
// jobRef は指定時のみ含める（条件付きスプレッド `...(cond ? {...} : {})` は「プロパティを入れる/入れない」の切り替えによく使う書き方）。
function request(
  broker: PermissionBroker,
  fields?: {
    requestId?: string;
    sessionHandle?: string;
    jobRef?: string;
    title?: string;
  },
) {
  return broker.onRequest({
    requestId: fields?.requestId ?? 'r1',
    backend: BACKEND,
    sessionHandle: fields?.sessionHandle ?? 'session_1',
    ...(fields?.jobRef !== undefined ? { jobRef: fields.jobRef } : {}),
    title: fields?.title ?? 'Bash: rm -rf /a',
    options: OPTIONS,
  });
}

describe('PermissionBroker', () => {
  // 【補足】ルールに該当しない要求は保留（pending）として記録され、ハンドルが req_1, req_2 と連番になること。
  // この段階ではアダプタへ何も送られない。pendingForSession() はそのセッションの最新の保留要求（req_2）を返す。
  it('records pending asks with incrementing handles when no rule matches', async () => {
    const { adaptor, broker } = createBroker();

    const first = await request(broker, { requestId: 'r1' });
    expect(first.autoAnswered).toBe(false);
    expect(first.pending.requestHandle).toBe('req_1');
    expect(first.pending.requestId).toBe('r1');
    expect(first.pending.sessionHandle).toBe('session_1');

    const second = await request(broker, { requestId: 'r2' });
    expect(second.autoAnswered).toBe(false);
    expect(second.pending.requestHandle).toBe('req_2');

    expect(broker.pendingCount).toBe(2);
    expect(adaptor.respondPermission).not.toHaveBeenCalled();
    expect(
      broker.pendingRequests.map((pending) => pending.requestHandle),
    ).toEqual(['req_1', 'req_2']);
    expect(
      broker.pendingUserRequests.map((pending) => pending.requestHandle),
    ).toEqual(['req_1', 'req_2']);
    expect(broker.pendingForSession('session_1')?.requestHandle).toBe('req_2');
    expect(broker.pendingForSession('session_99')).toBeUndefined();
  });

  // 【補足】同じ requestId の要求が再送（replay、再接続時などに起こりうる）されても、新しい保留を作らず
  // 既存のものを返す（冪等 idempotent）こと。alreadyPending=true で再送だと分かる。重複するとユーザーに二度尋ねてしまう。
  it('keeps a replayed backend request idempotent', async () => {
    const { broker } = createBroker();
    const first = await request(broker, { requestId: 'r1' });
    const replay = await request(broker, { requestId: 'r1' });

    expect(replay.pending).toBe(first.pending);
    expect(replay.alreadyPending).toBe(true);
    expect(first.alreadyPending).toBe(false);
    expect(broker.pendingCount).toBe(1);
    expect(broker.pendingRequests[0]?.requestHandle).toBe('req_1');
  });

  // 【補足】pendingForJob() は、バックエンドと jobRef（どのジョブの要求か）が完全に一致する保留だけを返すこと。
  it('finds pending permissions only for their exact backend job', async () => {
    const { broker } = createBroker();
    await request(broker, { requestId: 'r1', jobRef: 'job-ref-1' });
    await request(broker, { requestId: 'r2', jobRef: 'job-ref-2' });

    expect(broker.pendingForJob(BACKEND, 'job-ref-1')?.requestHandle).toBe(
      'req_1',
    );
    expect(broker.pendingForJob(BACKEND, 'job-ref-2')?.requestHandle).toBe(
      'req_2',
    );
    expect(broker.pendingForJob(BACKEND, 'job-ref-3')).toBeUndefined();
  });

  // 【補足】ユーザーが許可すると、アダプタへ (バックエンド, 元の requestId, 'allow') が届き、保留が消えること。
  it('delivers an allow vote and clears the pending ask', async () => {
    const { adaptor, broker } = createBroker();
    await request(broker, { requestId: 'r1' });

    const outcome = await broker.respond('req_1', 'allow');

    expect(outcome).toBe('delivered');
    expect(adaptor.respondPermission).toHaveBeenCalledWith(
      BACKEND,
      'r1',
      'allow',
    );
    expect(broker.pendingCount).toBe(0);
    expect(broker.resolveHandle('req_1')).toBeUndefined();
  });

  // 【補足】セッションが閉じたら、そのセッションの保留要求だけが消え、他のセッションの要求は残ること。
  it('clears pending requests when a session closes', async () => {
    const { broker } = createBroker();
    await request(broker, { requestId: 'r1', sessionHandle: 'session_1' });
    await request(broker, { requestId: 'r2', sessionHandle: 'session_2' });

    broker.clearSession('session_1');

    expect(broker.resolveHandle('req_1')).toBeUndefined();
    expect(broker.resolveHandle('req_2')).toBeDefined();
  });

  // 【補足】allow_always はバックエンドへは 1 回限りの 'allow' として送られ（永続的な許可はバックエンドに渡さない設計）、
  // その後、同じセッション・正規化後に同じタイトル（空白の数や前後の空白の違いは無視）の要求には自動で allow が返ること。
  it('translates allow_always to a one-shot allow and auto-answers identical repeats', async () => {
    const { adaptor, broker } = createBroker();
    await request(broker, { requestId: 'r1', title: 'Bash: rm -rf /a' });

    await broker.respond('req_1', 'allow_always');
    // The protocol vote never carries the standing grant.
    // プロトコル上の投票（vote）には、継続的な許可（standing grant）は決して含まれない。
    expect(adaptor.respondPermission).toHaveBeenLastCalledWith(
      BACKEND,
      'r1',
      'allow',
    );

    // Same session, same normalized title: the grant covers the repeat.
    // 同じセッション・正規化後に同じタイトルなので、この再要求は許可ルールの対象になる。
    const ask = await request(broker, {
      requestId: 'r2',
      title: 'Bash:  rm  -rf /a ',
    });
    expect(ask.autoAnswered).toBe(true);
    expect(adaptor.respondPermission).toHaveBeenLastCalledWith(
      BACKEND,
      'r2',
      'allow',
    );
    expect(broker.pendingCount).toBe(0);
  });

  // 【補足】常に許可ルールはコマンド全体に対して効き、先頭部分（prefix）一致では効かないこと。
  // 'git push origin main' を許可しても '--force' 付きは別物、'rm -rf /a' を許可しても 'rm -rf /b' は別物。
  // 前方一致だと、ユーザーが許可していない破壊的な変種まで黙って実行されてしまう。
  it('scopes the standing rule to the whole approved command, not its prefix', async () => {
    const { broker } = createBroker();
    await request(broker, {
      requestId: 'r1',
      title: 'Bash: git push origin main',
    });
    await broker.respond('req_1', 'allow_always');
    await request(broker, { requestId: 'r2', title: 'Bash: rm -rf /a' });
    await broker.respond('req_2', 'allow_always');

    // A flag variant is a different command; the user approved a command,
    // not its destructive variants.
    // フラグ違いの変種は別のコマンドである。ユーザーが承認したのはそのコマンドであり、
    // その破壊的な変種ではない。
    const forced = await request(broker, {
      requestId: 'r3',
      title: 'Bash: git push --force origin main',
    });
    expect(forced.autoAnswered).toBe(false);

    // Same two-token prefix, different target: likewise not covered.
    // 先頭 2 トークンは同じでも対象が違う。これも同様にルールの対象外。
    const differentTarget = await request(broker, {
      requestId: 'r4',
      title: 'Bash: rm -rf /b',
    });
    expect(differentTarget.autoAnswered).toBe(false);

    // The identical repeat is.
    // まったく同じコマンドの再要求は対象になる。
    const repeat = await request(broker, {
      requestId: 'r5',
      title: 'Bash: git push origin main',
    });
    expect(repeat.autoAnswered).toBe(true);
  });

  // 【補足】タイトル（キー）が異なる要求は自動応答しないこと。
  it('does not auto-answer requests with a different title key', async () => {
    const { broker } = createBroker();
    await request(broker, { requestId: 'r1', title: 'Bash: rm -rf /a' });
    await broker.respond('req_1', 'allow_always');

    const ask = await request(broker, {
      requestId: 'r2',
      title: 'Bash: ls -la',
    });
    expect(ask.autoAnswered).toBe(false);
  });

  // 【補足】ルールの有効期限（TTL）: 60 秒に設定し、59.999 秒後はまだ自動応答、さらに 2ms 進めた期限切れ後は自動応答しないこと。
  // 許可が無期限に残ると、ユーザーが忘れた頃に危険な操作が黙って実行されるため。
  it('stops auto-answering once the standing rule expires', async () => {
    const { broker, clock } = createBroker({ ruleTtlMs: 60_000 });
    await request(broker, { requestId: 'r1' });
    await broker.respond('req_1', 'allow_always');

    clock.now += 59_999;
    const beforeExpiry = await request(broker, { requestId: 'r2' });
    expect(beforeExpiry.autoAnswered).toBe(true);

    clock.now += 2;
    const afterExpiry = await request(broker, { requestId: 'r3' });
    expect(afterExpiry.autoAnswered).toBe(false);
  });

  // 【補足】ルールは許可したセッションだけに効き、別セッションの同じ要求には効かないこと。
  it('scopes standing rules to the session that granted them', async () => {
    const { broker } = createBroker();
    await request(broker, { requestId: 'r1', sessionHandle: 'session_1' });
    await broker.respond('req_1', 'allow_always');

    const otherSession = await request(broker, {
      requestId: 'r2',
      sessionHandle: 'session_2',
    });
    expect(otherSession.autoAnswered).toBe(false);
  });

  // 【補足】拒否もアダプタへ届けられること。存在しないハンドル（req_99）への回答は 'not_found' で、アダプタは呼ばれないこと。
  it('delivers deny votes and reports unknown handles', async () => {
    const { adaptor, broker } = createBroker();
    await request(broker, { requestId: 'r1' });

    const denied = await broker.respond('req_1', 'deny');
    expect(denied).toBe('delivered');
    expect(adaptor.respondPermission).toHaveBeenCalledWith(
      BACKEND,
      'r1',
      'deny',
    );

    const missing = await broker.respond('req_99', 'allow');
    expect(missing).toBe('not_found');
    expect(adaptor.respondPermission).toHaveBeenCalledTimes(1);
  });

  // 【補足】onResolved() は、別の場所（例: WebShell の画面）で解決されたという通知を受けたときに呼ばれ、
  // 該当する保留を 1 回だけ返して消すこと（2 回目は undefined）。音声で尋ねる予定だった確認を取り下げるのに使う。
  it('onResolved returns the pending ask once and clears it', async () => {
    const { broker } = createBroker();
    await request(broker, { requestId: 'r1' });

    const pending = broker.onResolved(BACKEND, 'r1');
    expect(pending?.requestHandle).toBe('req_1');
    expect(broker.pendingCount).toBe(0);

    expect(broker.onResolved(BACKEND, 'r1')).toBeUndefined();
  });

  it('scopes requestIds by owning adaptor — one backend never retracts another', async () => {
    // Request ids are adaptor-local (serve UUIDs vs an ACP counter), so two
    // backends can mint the same id; a resolution from one must leave the
    // other's pending ask intact.
    // リクエスト ID はアダプタごとのローカルな値（serve は UUID、ACP はカウンター）なので、
    // 2 つのバックエンドが同じ ID を発行しうる。一方の解決通知が、もう一方の保留中の確認を消してはならない。
    // 【補足】そのため、保留の検索キーは（アダプタ種別, requestId）の組になっている。
    const { broker } = createBroker();
    const otherBackend: BackendHandle = { id: 's1', adaptor: 'acp' };
    await request(broker, { requestId: 'perm-1' });
    await broker.onRequest({
      requestId: 'perm-1',
      backend: otherBackend,
      sessionHandle: 'session_2',
      title: 'write_file: other.txt',
      options: OPTIONS,
    });
    expect(broker.pendingCount).toBe(2);

    const resolved = broker.onResolved(BACKEND, 'perm-1');
    expect(resolved?.requestHandle).toBe('req_1');

    // The acp backend's identical id is untouched…
    // acp バックエンド側の同じ ID の保留は手つかずのまま残り…
    expect(broker.pendingCount).toBe(1);
    // …and resolves only against its own backend.
    // …自分のバックエンドに対してだけ解決される。
    expect(broker.onResolved(otherBackend, 'perm-1')?.requestHandle).toBe(
      'req_2',
    );
    expect(broker.pendingCount).toBe(0);
  });

  // 【補足】要求（permission.request）と決定（permission.decision）がログに残り、決定には自動応答かどうか（auto）が記録されること。
  // 監査（後から「誰が・自動で許可したか」を追う）のために必要。
  it('logs requests and decisions with the auto flag', async () => {
    const { broker, logEvents } = createBroker();

    await request(broker, { requestId: 'r1', title: 'Bash: rm -rf /a' });
    await broker.respond('req_1', 'allow_always');
    await request(broker, { requestId: 'r2', title: 'Bash: rm -rf /a' });

    expect(logEvents.map((event) => event.type)).toEqual([
      'permission.request',
      'permission.decision',
      'permission.request',
      'permission.decision',
    ]);
    expect(logEvents[0]?.payload).toMatchObject({
      requestHandle: 'req_1',
      requestId: 'r1',
      session: 'session_1',
      title: 'Bash: rm -rf /a',
    });
    expect(logEvents[1]?.payload).toMatchObject({
      requestHandle: 'req_1',
      decision: 'allow',
      auto: false,
      outcome: 'delivered',
    });
    expect(logEvents[3]?.payload).toMatchObject({
      requestHandle: 'req_2',
      requestId: 'r2',
      decision: 'allow',
      auto: true,
    });
  });

  // 【補足】ユーザーが音声で付けた条件メモ（例:「このファイルだけ」）が決定ログの note に残ること。
  it("records the user's spoken constraint note in the decision log", async () => {
    const { broker, logEvents } = createBroker();
    await request(broker, { requestId: 'r1' });

    const outcome = await broker.respond('req_1', 'allow', 'only this file');

    expect(outcome).toBe('delivered');
    const decision = logEvents.find(
      (event) => event.type === 'permission.decision',
    );
    expect(decision?.payload).toMatchObject({
      requestHandle: 'req_1',
      decision: 'allow',
      note: 'only this file',
    });
  });

  // 【補足】アダプタが「既に解決済み（already_resolved）」と返した場合も、保留を消すこと。
  it('clears the pending ask when the backend reports it already resolved', async () => {
    const { adaptor, broker } = createBroker();
    await request(broker, { requestId: 'r1' });
    adaptor.respondPermission.mockResolvedValueOnce('already_resolved');

    const outcome = await broker.respond('req_1', 'allow');

    expect(outcome).toBe('already_resolved');
    expect(broker.pendingCount).toBe(0);
    expect(broker.resolveHandle('req_1')).toBeUndefined();
    // The handle is gone: a second relay reports not_found instead of
    // re-voting on a settled request.
    // ハンドルはもう無いので、2 回目の中継（relay）は解決済みの要求に再投票せず not_found を報告する。
    expect(await broker.respond('req_1', 'allow')).toBe('not_found');
    expect(adaptor.respondPermission).toHaveBeenCalledTimes(1);
  });

  // 【補足】ルールに該当して黙って自動許可しようとしたが、バックエンドに届かなかった（例外）場合、
  // 呼び出し元をクラッシュさせず、通常の保留（音声でユーザーに尋ねる）にフォールバックすること。
  // ログには outcome='delivery_failed'・auto=true が残る。
  it('falls back to a spoken ask when the silent auto-approval fails to deliver', async () => {
    const { adaptor, broker, logEvents } = createBroker();
    const first = await request(broker, { requestId: 'r1' });
    await broker.respond(first.pending.requestHandle, 'allow_always');

    // The standing rule matches, but the backend is unreachable: the ask
    // must surface to the user instead of crashing the caller.
    // 常に許可ルールには一致するが、バックエンドに到達できない。この場合、呼び出し元を落とすのではなく、
    // 確認をユーザーに提示しなければならない。
    adaptor.respondPermission.mockRejectedValueOnce(
      new Error('daemon unreachable'),
    );
    const second = await request(broker, { requestId: 'r2' });

    expect(second.autoAnswered).toBe(false);
    expect(broker.resolveHandle(second.pending.requestHandle)).toBeDefined();
    const failure = logEvents.find(
      (event) =>
        event.type === 'permission.decision' &&
        event.payload['outcome'] === 'delivery_failed',
    );
    expect(failure?.payload).toMatchObject({ auto: true, decision: 'allow' });
  });

  // 【補足】ルールのキーは、コマンド中のコロン（:）以降も含めたコマンド全体で作ること。
  it('keeps the whole command after colons in the standing-rule key', async () => {
    // `git commit -m "fix: bug"` — the command itself contains a colon;
    // the key must not truncate at it (or a different -m message with the
    // same prefix would silently match).
    // `git commit -m "fix: bug"` のように、コマンド自体にコロンが含まれることがある。
    // キーをそこで切り詰めてはならない（さもないと、同じ前半部分を持つ別の -m メッセージが黙って一致してしまう）。
    const { broker } = createBroker();
    await request(broker, {
      requestId: 'r1',
      title: 'Shell: git commit -m "fix: bug"',
    });
    await broker.respond('req_1', 'allow_always');

    const different = await request(broker, {
      requestId: 'r2',
      title: 'Shell: git commit -m "fix: something else entirely"',
    });
    expect(different.autoAnswered).toBe(false);

    const identical = await request(broker, {
      requestId: 'r3',
      title: 'Shell: git commit -m "fix: bug"',
    });
    expect(identical.autoAnswered).toBe(true);
  });

  // 【補足】ルールのキーで大文字小文字を同一視しないこと。Linux 等では /a と /A は別のパスなので、同一視すると許可が広がる。
  it('does not case-fold the standing-rule key — /a and /A are different paths', async () => {
    const { broker } = createBroker();
    await request(broker, { requestId: 'r1', title: 'Bash: rm -rf /a' });
    await broker.respond('req_1', 'allow_always');

    const different = await request(broker, {
      requestId: 'r2',
      title: 'Bash: rm -rf /A',
    });
    expect(different.autoAnswered).toBe(false);
  });

  // 【補足】ルールに一致した要求をユーザーが明示的に拒否したら、そのルールは取り消されること（以後は自動応答しない）。
  // 手順: 自動許可が配達失敗 → 音声で確認にフォールバック → ユーザーが deny → 同じ要求はもう自動応答されない。
  it('an explicit deny revokes the standing rule that matched the request', async () => {
    const { broker, adaptor } = createBroker();
    await request(broker, { requestId: 'r1', title: 'Bash: rm -rf /a' });
    await broker.respond('req_1', 'allow_always');

    // The silent auto-answer fails and falls back to a spoken ask…
    // 黙った自動応答が失敗し、音声での確認にフォールバックする…
    adaptor.respondPermission.mockImplementation(async () => {
      throw new Error('daemon unreachable');
    });
    const fallback = await request(broker, {
      requestId: 'r2',
      title: 'Bash: rm -rf /a',
    });
    expect(fallback.autoAnswered).toBe(false);

    // …and the user says deny. The rule must not survive the refusal.
    // …そしてユーザーが拒否する。拒否された後もルールが生き残ってはならない。
    adaptor.respondPermission.mockImplementation(
      async () => 'delivered' as const,
    );
    await broker.respond('req_2', 'deny');
    const again = await request(broker, {
      requestId: 'r3',
      title: 'Bash: rm -rf /a',
    });
    expect(again.autoAnswered).toBe(false);
  });
});
