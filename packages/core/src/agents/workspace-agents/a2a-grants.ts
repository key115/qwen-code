/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 外部の誰が、どのエージェントに、どの作業を依頼できるかを管理します。
 * デーモン自身の管理者認証とは別です。管理トークンが与えるのはデーモンの管理権限であり、個別の権限付与が許すのは特定の外部呼び出し元が特定のエージェントに特定の種類の作業を依頼することです。設計では管理トークンを外部の共同作業者へ渡しません。A2A リクエストはエージェント単位の権限付与に照らして確認します。
 * 保存するのは秘密値のダイジェストだけです。秘密値自体をスレッド、プロンプト、ツール引数、ログ行に含めません。
 * @fileoverview Who outside may call which agent, and to do what.
 *
 * Separate from the daemon's own authentication on purpose. The daemon's
 * management token says "you may administer this daemon"; a grant says "this
 * one external caller may ask this one agent for this one kind of work". The
 * plan is explicit that the management token is never handed to an external
 * collaborator, so authenticating as a caller must not be a route to it — a
 * grant is the only thing an A2A request is checked against, and it names an
 * agent rather than a daemon.
 *
 * Secrets are never stored, only their digests, and never travel in a thread,
 * a prompt, a tool argument or a log line.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import {
  isValidId,
  readAgentWorkspace,
  updateAgentWorkspaceCallerGrants,
} from './store.js';
import type { A2AGrant } from './types.js';

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function matchesSecret(secret: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashSecret(secret), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  // Constant-time, and length-checked first because timingSafeEqual throws on
  // a mismatch rather than returning false.
  //
  // 日本語
  // 比較は定時間で行います。timingSafeEqual は長さの不一致時に false を返すのではなく例外を送出するので、
  // 比較の前に長さを確認します。
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface IssuedGrant {
  grant: Omit<A2AGrant, 'secretHash'>;
  /** Returned exactly once, at issue. Nothing stores it. （発行時に一度だけ返し、どこにも保存しません。） */
  secret: string;
}

/**
 * Open one agent to one caller.
 *
 * A grant is per agent, not per daemon: opening agent A to a caller says
 * nothing about agent B, and the plan requires that a grant in one direction
 * confer nothing in the other.
 *
 * 日本語
 * ある呼び出し元に、特定のエージェント 1 件へのアクセスを許可します。
 * 権限付与はデーモン全体ではなくエージェント単位です。エージェント A を許可しても B には影響せず、一方向の許可が逆方向の許可を与えることもありません。
 */
export async function issueA2AGrant(
  projectRoot: string,
  input: {
    callerId: string;
    agentId: string;
    expiresAt?: number;
  },
  now = Date.now(),
): Promise<IssuedGrant> {
  const { callerId, agentId } = input;
  // The same checks the store applies when it reads the record back: one bad
  // grant written here would make the whole workspace record unreadable.
  //
  // 日本語
  // 保存時にも、ストアがレコードを読み直す際と同じ検証を行います。
  // 不正な権限付与を 1 件でも書き込むと、ワークスペースのレコード全体を読めなくなるためです。
  if (!isValidId(callerId) || !isValidId(agentId)) {
    throw new Error('A grant needs a valid caller id and agent id.');
  }
  if (input.expiresAt !== undefined && !Number.isFinite(input.expiresAt)) {
    throw new Error('A grant expiry must be a finite timestamp.');
  }
  if (!Number.isFinite(now)) {
    throw new Error('A grant creation time must be a finite timestamp.');
  }
  const secret = randomBytes(32).toString('base64url');
  const grant: A2AGrant = {
    callerId,
    agentId,
    secretHash: hashSecret(secret),
    createdAt: now,
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
  };
  await updateAgentWorkspaceCallerGrants(projectRoot, (grants) => [
    // Re-issuing replaces rather than accumulates: two live secrets for one
    // pair means revoking one leaves the caller in.
    //
    // 日本語
    // 再発行では以前の秘密値を置き換え、蓄積させません。同じ組に有効な秘密値が 2 つあると、
    // 片方を失効させても呼び出し元の権限を取り消しきれません。
    ...grants.filter(
      (existing) =>
        existing.callerId !== callerId || existing.agentId !== agentId,
    ),
    grant,
  ]);
  const { secretHash: _secretHash, ...view } = grant;
  return { grant: view, secret };
}

/** Withdraw a grant. Returns whether one was there to withdraw. （権限付与を取り消し、取り消す対象が実際にあったかを返します。） */
export async function revokeA2AGrant(
  projectRoot: string,
  input: { callerId: string; agentId: string },
): Promise<boolean> {
  let removed = false;
  await updateAgentWorkspaceCallerGrants(projectRoot, (grants) => {
    const next = grants.filter(
      (grant) =>
        grant.callerId !== input.callerId || grant.agentId !== input.agentId,
    );
    removed = next.length !== grants.length;
    return next;
  });
  return removed;
}

export type GrantCheck =
  | { ok: true; grant: Omit<A2AGrant, 'secretHash'> }
  | {
      ok: false;
      /**
       * Why it failed, for the daemon's own log. It is deliberately NOT for
       * the caller: telling an unauthorised caller whether an agent exists,
       * or whether its own secret was merely expired, hands it a way to
       * enumerate agents and to distinguish "revoked" from "never had one".
       *
       * 日本語
       * 失敗した理由はデーモン自身のログにだけ残し、呼び出し元には伝えません。未認可の相手にエージェントの存在や、資格情報の期限切れ・失効などの内部状態を明かさないためです。
       */
      reason: 'no_grant' | 'bad_secret' | 'expired';
    };

/**
 * Check one inbound call against the grants.
 *
 * Every failure mode is one refusal to the caller. The distinctions above stay
 * on this side of the boundary.
 *
 * 日本語
 * 受信した 1 件の呼び出しを権限付与に照らして検証します。
 * どの理由で失敗しても呼び出し元には同じ拒否を返し、理由の区別はこの境界の内側に保ちます。
 */
export async function checkA2AGrant(
  projectRoot: string,
  input: {
    callerId: string;
    agentId: string;
    secret: string;
  },
  now = Date.now(),
): Promise<GrantCheck> {
  const workspace = await readAgentWorkspace(projectRoot);
  const grant = (workspace.callerGrants ?? []).find(
    (candidate) =>
      candidate.callerId === input.callerId &&
      candidate.agentId === input.agentId,
  );
  if (!grant) return { ok: false, reason: 'no_grant' };
  if (!input.secret || !matchesSecret(input.secret, grant.secretHash)) {
    return { ok: false, reason: 'bad_secret' };
  }
  if (grant.expiresAt !== undefined && grant.expiresAt <= now) {
    return { ok: false, reason: 'expired' };
  }
  const { secretHash: _secretHash, ...view } = grant;
  return { ok: true, grant: view };
}

/** Grants on this workspace, without their digests. （このワークスペースの権限付与を、ダイジェストを除いて返します。） */
export async function listA2AGrants(
  projectRoot: string,
): Promise<Array<Omit<A2AGrant, 'secretHash'>>> {
  const workspace = await readAgentWorkspace(projectRoot);
  return (workspace.callerGrants ?? []).map(
    ({ secretHash: _secretHash, ...view }) => view,
  );
}
