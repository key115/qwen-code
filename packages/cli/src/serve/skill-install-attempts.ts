/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ZIP アーカイブからのスキルインストール「試行（attempt）」の受領証
// （receipt）をメモリ上で管理するストア。クライアントは自分で UUID の attemptId を付けてインストールを
// 依頼し、接続が切れても後から `GET .../attempts/:attemptId` で結果を確認できる（冪等な再確認）。
// - 同一所有者の同じ attemptId の再利用は 409 で拒否（二重実行防止）。
// - 同時実行は 2 件まで、保持する受領証は 256 件まで（いずれも超えると 429）。
// - 完了（settle）後 10 分で受領証を破棄する。
// 生成: server.ts（`new SkillInstallAttemptStore()`）。利用: routes/workspace-skills.ts と
// routes/skill-archive-install.ts（runSkillArchiveInstall）。

import { randomUUID } from 'node:crypto';
import {
  WorkspaceSkillManagementError,
  type WorkspaceSkillMutationResult,
  type WorkspaceSkillScope,
} from './workspace-skill-management.js';

// 【補足】定数: インストール全体の時間予算（120 秒）、完了後の受領証保持期間（10 分）、
// 受領証の最大保持数、同時実行の最大数。`120_000` の `_` は数値の桁区切り（Java と同じ）。
export const SKILL_INSTALL_BUDGET_MS = 120_000;
export const SKILL_INSTALL_RECEIPT_TTL_MS = 10 * 60_000;
export const MAX_SKILL_INSTALL_ATTEMPTS = 256;
export const MAX_ACTIVE_SKILL_INSTALLS = 2;

// 【補足】インストールの進行段階: 受信 → コピー → ロック待ち → 展開 → 公開 → 後始末。
export type SkillInstallPhase =
  | 'receiving'
  | 'copying'
  | 'waiting'
  | 'extracting'
  | 'publishing'
  | 'cleanup';
// 【補足】受領証の内容。state:
// - running: 実行中 / committed: 反映済み / not_committed: 反映されずに終了 /
//   recovery_required: 途中で失敗し手動での復旧が必要（error.retainedPaths に残ったパス）。
// result は変更結果に、スキル有効化の状況（deferred=後で有効化、reconciling=調整中）を加えた交差型。
export interface SkillInstallAttempt {
  attemptId: string;
  scope: WorkspaceSkillScope;
  skillName: string;
  workspaceId: string;
  generationId?: number;
  state: 'running' | 'committed' | 'not_committed' | 'recovery_required';
  phase: SkillInstallPhase;
  archiveSha256?: string;
  result?: WorkspaceSkillMutationResult & {
    activation?: 'deferred' | 'reconciling';
    activationWarning?: string;
  };
  error?: { code: string; message: string; retainedPaths?: string[] };
}

// 【補足】attemptId が UUID 形式か検証し、小文字に正規化して返す。引数が unknown 型なのは
// HTTP 入力など型が保証されない値を受け取るため（typeof で絞り込んでから使う）。
export function validateSkillInstallAttemptId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      value,
    )
  ) {
    throw new WorkspaceSkillManagementError(
      'invalid_skill_attempt_id',
      'attemptId must be a UUID',
    );
  }
  return value.toLowerCase();
}

// 【補足】受領証ストア本体。キーは「所有者\0attemptId」。所有者は scope（global/workspace）と
// 識別オブジェクト（ワークスペースのエントリやランタイム）から作るトークンで、別のワークスペースの
// 受領証を見たり衝突させたりしないよう名前空間を分ける。
export class SkillInstallAttemptStore {
  // 【補足】WeakMap はキーのオブジェクトが他から参照されなくなると自動でエントリが消える Map
  // （Java の WeakHashMap 相当）。ランタイムが破棄されてもトークンがメモリに残らない。
  private readonly owners = new WeakMap<object, string>();
  private readonly records = new Map<
    string,
    { receipt: SkillInstallAttempt; settledAt?: number }
  >();

  private key(owner: string, attemptId: string): string {
    return `${owner}\0${attemptId}`;
  }

  // 【補足】識別オブジェクトごとにランダムな UUID トークンを 1 度だけ割り当て、`scope:token` を返す。
  owner(scope: WorkspaceSkillScope, identity: object): string {
    let token = this.owners.get(identity);
    if (!token) {
      token = randomUUID();
      this.owners.set(identity, token);
    }
    return `${scope}:${token}`;
  }

  // 【補足】完了から TTL を過ぎた受領証を削除する。タイマーは使わず、reserve/get のたびに掃除する（遅延削除）。
  private expire(): void {
    const now = Date.now();
    for (const [key, record] of this.records) {
      if (
        record.settledAt !== undefined &&
        now - record.settledAt >= SKILL_INSTALL_RECEIPT_TTL_MS
      ) {
        this.records.delete(key);
      }
    }
  }

  // 【補足】新しい試行を予約し、running 状態の受領証を返す。返したオブジェクトは呼び出し側が
  // 直接書き換えて進捗（phase や result）を更新する（同じ参照がストア内に保持されている）。
  reserve(
    owner: string,
    input: Pick<
      SkillInstallAttempt,
      | 'attemptId'
      | 'scope'
      | 'skillName'
      | 'workspaceId'
      | 'generationId'
      | 'phase'
    >,
  ): SkillInstallAttempt {
    const attemptId = validateSkillInstallAttemptId(input.attemptId);
    this.expire();
    const key = this.key(owner, attemptId);
    if (this.records.has(key)) {
      throw new WorkspaceSkillManagementError(
        'skill_attempt_conflict',
        'This attemptId has already been used by this owner; check its result',
        409,
      );
    }
    if (
      [...this.records.values()].filter(
        (record) => record.settledAt === undefined,
      ).length >= MAX_ACTIVE_SKILL_INSTALLS
    ) {
      throw new WorkspaceSkillManagementError(
        'skill_install_busy',
        'Two archive installations are already active',
        429,
      );
    }
    if (this.records.size >= MAX_SKILL_INSTALL_ATTEMPTS) {
      throw new WorkspaceSkillManagementError(
        'skill_install_receipts_full',
        'Installation receipts are full; try again after they expire',
        429,
      );
    }
    const receipt: SkillInstallAttempt = {
      ...input,
      attemptId,
      state: 'running',
    };
    this.records.set(key, { receipt });
    return receipt;
  }

  // 【補足】試行の完了時刻を記録する（以後同時実行数に数えず、TTL の計測が始まる）。
  settle(owner: string, attemptId: string): void {
    const record = this.records.get(this.key(owner, attemptId));
    if (record && record.settledAt === undefined) record.settledAt = Date.now();
  }

  // 【補足】受領証を取得する。structuredClone で深いコピーを返すので、呼び出し側が変更しても
  // ストア内の受領証には影響しない。
  get(owner: string, attemptId: string): SkillInstallAttempt | undefined {
    this.expire();
    const receipt = this.records.get(
      this.key(owner, validateSkillInstallAttemptId(attemptId)),
    )?.receipt;
    return receipt ? structuredClone(receipt) : undefined;
  }
}
