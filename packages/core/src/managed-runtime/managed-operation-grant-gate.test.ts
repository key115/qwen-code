/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ManagedOperationGrantGate } from './managed-operation-grant-gate.js';
import { ManagedSessionConflictError } from './managed-session-authority.js';
import {
  ManagedSessionRecordError,
  type ManagedSessionKey,
} from './managed-session-records.js';

// 【補足】このファイルの役割: managed-operation-grant-gate.ts の ManagedOperationGrantGate の単体テスト。
// OperationGrant（操作許可証）は、Managed 拡張の操作（operationId）が特定の phase（例: send_segment,
// query_receipt）を期限（expiresAt）まで実行してよいことを示すリース（lease）。ゲートは操作ごとに
// 最新の許可証 1 件を保持し、同一許可証の再インストールは冪等、更新や新リビジョンは置き換え、
// 古いものは拒否、取り消し（revoke）されたリビジョンは二度と復活しない。
// 本番では packages/cli/src/serve/managed-extension-command-runtime.ts が保持して使う。
// 判定ルールは contracts/managed-extension-record-v1.fixtures.json の共有フィクスチャ（Java 側と共通）で検証する。

// 【補足】テストで扱う許可証の形（フィクスチャ JSON の型付け用）。readonly は Java の final フィールドに近い。
interface Grant {
  readonly sessionKey: ManagedSessionKey;
  readonly operationId: string;
  readonly operationRevision: number;
  readonly expiresAt: number;
  readonly resourceScope: {
    readonly phases: string[];
    readonly recordRef: Readonly<Record<string, unknown>>;
  };
}

const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      'contracts',
      'managed-extension-record-v1.fixtures.json',
    ),
    'utf8',
  ),
) as {
  readonly grant: Grant;
  readonly grantSuccessorCases: ReadonlyArray<{
    readonly id: string;
    readonly valid: boolean;
    readonly previous: Grant;
    readonly next: Grant;
  }>;
};

// 【補足】2 つの許可証が同じセッション・同じ操作を指すかを判定するヘルパー。
// 別操作なら別エントリになるので、契約上の後継判定とは無関係に 'installed' になる。
function sameOperation(left: Grant, right: Grant): boolean {
  return (
    JSON.stringify(left.sessionKey) === JSON.stringify(right.sessionKey) &&
    left.operationId === right.operationId
  );
}

describe('managed operation grant gate', () => {
  // 【補足】共有フィクスチャの各「前 → 次」ケースについて、ゲートの振る舞いが契約どおりかを検証する:
  // - previous 自体が不正なら RecordError
  // - 完全に同一なら 'unchanged'、正当な後継または別操作なら 'installed'
  // - 不正な形式の next は（衝突ではなく）RecordError で拒否し、既存の許可証は残ったまま
  // - 形式は正しいが後継として許されない next は ConflictError
  it.each(fixtures.grantSuccessorCases)(
    'replaces a grant as the contract allows: $id',
    (each) => {
      const gate = new ManagedOperationGrantGate();
      if (each.id === 'invalid-previous') {
        expect(() => gate.install(each.previous)).toThrow(
          ManagedSessionRecordError,
        );
        return;
      }
      expect(gate.install(each.previous)).toBe('installed');
      if (JSON.stringify(each.previous) === JSON.stringify(each.next)) {
        // An identical grant replaces nothing and is answered as before.
        // 同一の許可証は何も置き換えず、以前と同じ応答（unchanged）を返す。
        expect(gate.install(each.next)).toBe('unchanged');
      } else if (each.valid || !sameOperation(each.previous, each.next)) {
        // Another Session or operation has a gate of its own.
        // 別のセッションや操作は、それぞれ独自のゲート（エントリ）を持つ。
        expect(gate.install(each.next)).toBe('installed');
      } else {
        let thrown: unknown;
        try {
          gate.install(each.next);
        } catch (error) {
          thrown = error;
        }
        if (
          each.id === 'invalid-next' ||
          each.id === 'next-past-double-range' ||
          each.id === 'replacement-with-a-non-text-digest'
        ) {
          // A malformed grant is refused as malformed, not as a conflict,
          // which is a subclass of the record error.
          //
          // 日本語
          // 不正な形式の許可証は「衝突」ではなく「形式不正」として拒否される。
          // ConflictError は RecordError のサブクラスなので、not.toBeInstanceOf で区別している。
          expect(thrown).toBeInstanceOf(ManagedSessionRecordError);
          expect(thrown).not.toBeInstanceOf(ManagedSessionConflictError);
          expect(
            gate.admits(
              each.previous.sessionKey,
              each.previous.operationId,
              each.previous.resourceScope.phases[0],
              0,
            ),
          ).toBe(true);
          // The refusal left the previous grant installed, not the refused
          // one: installing it again is idempotent, so it answers unchanged.
          //
          // 日本語
          // 拒否後も残っているのは拒否された方ではなく以前の許可証。
          // それを再インストールするのは冪等なので unchanged が返る。
          expect(gate.install(each.previous)).toBe('unchanged');
        } else {
          expect(thrown).toBeInstanceOf(ManagedSessionConflictError);
        }
      }
    },
  );

  // 【補足】インストール前は不許可、インストール後は列挙された phase だけを expiresAt の直前まで許可し、
  // expiresAt ちょうどで期限切れ（排他的な上限）になることを検証する。
  it('admits only listed phases until the lease ends', () => {
    const gate = new ManagedOperationGrantGate();
    const grant = fixtures.grant;
    const [phase] = grant.resourceScope.phases;
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      false,
    );
    gate.install(grant);
    expect(
      gate.admits(
        grant.sessionKey,
        grant.operationId,
        phase,
        grant.expiresAt - 1,
      ),
    ).toBe(true);
    expect(
      gate.admits(grant.sessionKey, grant.operationId, phase, grant.expiresAt),
    ).toBe(false);
    expect(
      gate.admits(grant.sessionKey, grant.operationId, 'other_phase', 0),
    ).toBe(false);
  });

  // 【補足】取り消したリビジョンは、同一内容でも期限延長でも再インストールできず、
  // より新しいリビジョンなら再びインストールして許可できることを検証する。
  it('never reopens a revoked revision', () => {
    const gate = new ManagedOperationGrantGate();
    const grant = fixtures.grant;
    const [phase] = grant.resourceScope.phases;
    gate.install(grant);
    gate.revoke(grant.sessionKey, grant.operationId, grant.operationRevision);
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      false,
    );
    expect(() => gate.install(grant)).toThrow(/was revoked/);
    expect(() =>
      gate.install({ ...grant, expiresAt: grant.expiresAt + 1 }),
    ).toThrow(/was revoked/);
    const next = { ...grant, operationRevision: grant.operationRevision + 1 };
    expect(gate.install(next)).toBe('installed');
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      true,
    );
  });

  // 【補足】取り消し後も、取り消された許可証が「次の許可証の制約」として残ること。
  // 古いワークスペース世代（workspaceGeneration '5' → '3'）や別ドメイン（child_run）への置き換えは拒否され、
  // 正当な次リビジョンだけが受理される（取り消しを悪用して古い世代を戻せないようにするため）。
  it('bounds the next grant by the one it revoked', () => {
    const gate = new ManagedOperationGrantGate();
    const grant = { ...fixtures.grant, workspaceGeneration: '5' };
    const [phase] = grant.resourceScope.phases;
    gate.install(grant);
    gate.revoke(grant.sessionKey, grant.operationId, grant.operationRevision);
    const next = { ...grant, operationRevision: grant.operationRevision + 1 };
    expect(() => gate.install({ ...next, workspaceGeneration: '3' })).toThrow(
      /cannot replace/,
    );
    expect(() =>
      gate.install({
        ...next,
        domain: 'child_run',
        resourceScope: {
          ...next.resourceScope,
          recordRef: {
            ...next.resourceScope.recordRef,
            kind: 'managed-child_run',
          },
        },
      }),
    ).toThrow(/cannot replace/);
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      false,
    );
    expect(gate.install(next)).toBe('installed');
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      true,
    );
  });

  // 【補足】取り消し済みリビジョンの上限（revokedThrough）は最大値を保持し、順序が入れ替わった取り消しで下がらないこと。
  it('keeps the highest revocation', () => {
    const gate = new ManagedOperationGrantGate();
    const grant = { ...fixtures.grant, operationRevision: 5 };
    const [phase] = grant.resourceScope.phases;
    gate.install(grant);
    gate.revoke(grant.sessionKey, grant.operationId, 5);
    // A late revocation of an older revision lowers nothing.
    // 古いリビジョンの取り消しが遅れて届いても、取り消し済みの上限は下がらない。
    gate.revoke(grant.sessionKey, grant.operationId, 3);
    expect(() => gate.install(grant)).toThrow(/was revoked/);
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      false,
    );
  });

  // 【補足】不正なキー（workspaceId 欠落）・空の operationId・不正なリビジョン番号での取り消しは
  // 「該当なしで何もしない」のではなく RecordError で拒否されること（取り消し漏れを黙って見逃さないため）。
  // admits も不正キーなら例外。拒否は状態を変えず、正しい取り消しで初めて不許可になる。
  // `{ workspaceId: _omitted, ...partialKey }` は分割代入（destructuring）で特定プロパティを除いたコピーを作る書き方。
  it('refuses a malformed revocation instead of missing its grant', () => {
    const gate = new ManagedOperationGrantGate();
    const grant = fixtures.grant;
    const [phase] = grant.resourceScope.phases;
    gate.install(grant);
    const { workspaceId: _omitted, ...partialKey } = grant.sessionKey;
    for (const revoke of [
      () =>
        gate.revoke(
          partialKey as unknown as ManagedSessionKey,
          grant.operationId,
          grant.operationRevision,
        ),
      () => gate.revoke(grant.sessionKey, '', grant.operationRevision),
      ...[
        undefined,
        Number.NaN,
        0,
        1.5,
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER + 1,
      ].map(
        (revision) => () =>
          gate.revoke(
            grant.sessionKey,
            grant.operationId,
            revision as unknown as number,
          ),
      ),
    ]) {
      expect(revoke).toThrow(ManagedSessionRecordError);
    }
    expect(() =>
      gate.admits(
        partialKey as unknown as ManagedSessionKey,
        grant.operationId,
        phase,
        0,
      ),
    ).toThrow(ManagedSessionRecordError);
    // The refusals changed nothing: the grant admits until a real revocation.
    // 拒否は何も変更していない: 本当の取り消しが来るまで許可証は有効なまま。
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      true,
    );
    gate.revoke(grant.sessionKey, grant.operationId, grant.operationRevision);
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      false,
    );
  });

  // 【補足】許可証より先に取り消しが届いた場合（順序の逆転）でも取り消しを記録し、後から届いた許可証を拒否すること。
  it('keeps a revocation that arrives before its grant', () => {
    const gate = new ManagedOperationGrantGate();
    const grant = fixtures.grant;
    const [phase] = grant.resourceScope.phases;
    gate.revoke(grant.sessionKey, grant.operationId, grant.operationRevision);
    // An entry the first revocation created holds no grant, and a lookup
    // admits nothing rather than reading it.
    //
    // 日本語
    // 最初の取り消しが作ったエントリは許可証を持たないので、参照しても何も許可しない。
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      false,
    );
    expect(() => gate.install(grant)).toThrow(/was revoked/);
  });

  // 【補足】新しいリビジョンが phase を絞り込んだ場合、外された phase（send_segment）は
  // 旧許可証の期限内でも許可されなくなり、残った phase（query_receipt）だけが許可されることを検証する。
  it('withdraws the phases a replacement does not list', () => {
    const gate = new ManagedOperationGrantGate();
    const narrowing = fixtures.grantSuccessorCases.find(
      (each) => each.id === 'next-revision',
    )!;
    expect(narrowing.valid).toBe(true);
    gate.install(narrowing.previous);
    expect(
      gate.admits(
        narrowing.previous.sessionKey,
        narrowing.previous.operationId,
        'send_segment',
        0,
      ),
    ).toBe(true);
    expect(gate.install(narrowing.next)).toBe('installed');
    // The newest revision narrowed the phases, so the older list admits no
    // more of the phase it withdrew.
    //
    // 日本語
    // 最新リビジョンが phase を絞り込んだので、外された phase は古いリストでももう許可されない。
    expect(
      gate.admits(
        narrowing.next.sessionKey,
        narrowing.next.operationId,
        'send_segment',
        narrowing.previous.expiresAt,
      ),
    ).toBe(false);
    expect(
      gate.admits(
        narrowing.next.sessionKey,
        narrowing.next.operationId,
        'query_receipt',
        narrowing.previous.expiresAt,
      ),
    ).toBe(true);
  });

  // 【補足】同じリビジョンで期限だけを延ばした許可証は「更新（renewal）」として置き換わり、
  // 旧期限の時点でも許可され、新期限で期限切れになることを検証する。
  it('renews a grant in place, so its lease extends', () => {
    const gate = new ManagedOperationGrantGate();
    const grant = fixtures.grant;
    const [phase] = grant.resourceScope.phases;
    gate.install(grant);
    const renewal = { ...grant, expiresAt: grant.expiresAt + 60_000 };
    // Decision 7: issuing the same revision again renews it.
    // 設計判断 7: 同じリビジョンを再発行するとそれは更新（renew）になる。
    expect(gate.install(renewal)).toBe('installed');
    expect(
      gate.admits(grant.sessionKey, grant.operationId, phase, grant.expiresAt),
    ).toBe(true);
    expect(
      gate.admits(
        grant.sessionKey,
        grant.operationId,
        phase,
        renewal.expiresAt,
      ),
    ).toBe(false);
  });

  // 【補足】衝突（同リビジョンで phase を変える）や形式不正（expiresAt が文字列）で拒否されても、
  // 既存の許可証（incumbent）はそのまま有効であることを検証する。
  it('keeps the incumbent when a conflict or a malformed grant is refused', () => {
    const gate = new ManagedOperationGrantGate();
    const grant = fixtures.grant;
    const [phase] = grant.resourceScope.phases;
    gate.install(grant);
    expect(() =>
      gate.install({
        ...grant,
        resourceScope: {
          ...grant.resourceScope,
          phases: ['other_phase'],
        },
      }),
    ).toThrow(ManagedSessionConflictError);
    expect(() =>
      gate.install({
        ...grant,
        expiresAt: 'later' as unknown as number,
      }),
    ).toThrow(ManagedSessionRecordError);
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      true,
    );
    expect(gate.install(grant)).toBe('unchanged');
  });

  // 【補足】ワークスペースが異なれば同じ operationId でも別エントリとして扱われ、一方の取り消しが他方に影響しないこと。
  // （実装のキーは tenantId / workspaceId / sessionId / operationId を NUL 文字で連結したもの）
  it('keeps the grants of separate Workspaces apart', () => {
    const gate = new ManagedOperationGrantGate();
    const grant = fixtures.grant;
    const other = {
      ...grant,
      sessionKey: { ...grant.sessionKey, workspaceId: 'workspace-2' },
    };
    const [phase] = grant.resourceScope.phases;
    gate.install(grant);
    expect(gate.install(other)).toBe('installed');
    gate.revoke(grant.sessionKey, grant.operationId, grant.operationRevision);
    expect(gate.admits(grant.sessionKey, grant.operationId, phase, 0)).toBe(
      false,
    );
    // The other Workspace's bucket is independent of the revocation.
    // 別ワークスペースの枠（bucket）はこの取り消しの影響を受けない。
    expect(gate.admits(other.sessionKey, other.operationId, phase, 0)).toBe(
      true,
    );
  });
});
