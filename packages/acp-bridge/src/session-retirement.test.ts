/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionRetirementLedger } from './session-retirement.js';

// 【補足】このファイルの役割: packages/acp-bridge/src/session-retirement.ts の SessionRetirementLedger
// （セッションの「退役（retirement）」をディスクに記録し、退役中・退役後の同じセッション ID を
// フェンス＝締め出しする台帳）の単体テスト。実ファイルシステムの一時ディレクトリを使う。
// 状態遷移 (記録なし) → retiring → retired / result_unknown、result_unknown → retired、
// retiring → (記録なし)（releaseNotStarted）の許可・拒否と、台帳を開き直しても記録が残ることを検証する。
// 本番では packages/acp-bridge/src/session-control-plane.ts の retireSessionIfIdle() が
// begin() → close → settle() の順に呼び、セッションの load/prompt 等の入口で assertOpen() を呼ぶ。

describe('native retirement ledger', () => {
  // 【補足】runtime はテストごとに新しく作る一時ディレクトリ（台帳の保存先ルート）。
  // identity は 1 回の退役操作を識別する 3 つ組（sessionId / operationId / eventEpoch）で、
  // テスト内で一部だけ別の UUID に差し替えて「別の操作」を表現する。
  let runtime: string;
  const identity = {
    sessionId: randomUUID(),
    operationId: randomUUID(),
    eventEpoch: randomUUID(),
  };

  beforeEach(() => {
    runtime = mkdtempSync(path.join(tmpdir(), 'qwen-retire-ledger-'));
  });

  afterEach(() => rmSync(runtime, { recursive: true, force: true }));

  // 【補足】基本の流れを検証する:
  // 1. 記録が無ければ read は undefined。begin で retiring のフェンスが置かれ、assertOpen は 'fenced' で失敗する
  //    （セッション ID は小文字化してファイル名にするので、大文字で渡しても同じセッションとして弾かれる）。
  // 2. 別の operationId で begin すると session_retire_identity_conflict。別の eventEpoch での settle も拒否。
  // 3. 正しい identity で settle('retired') すると受領記録（receipt）が返る。
  // 4. 新しいインスタンスで開き直しても同じ記録が読める（永続化）。ただし別ワークスペース
  //    （'/destination'）の台帳には見えない（保存先はワークスペースのハッシュごとに分かれる）。
  it('fences a source before a receipt and keeps a verified receipt after reopening the ledger', () => {
    const ledger = new SessionRetirementLedger(runtime, '/source');
    expect(ledger.read(identity.sessionId)).toBeUndefined();
    ledger.begin(identity);
    expect(() => ledger.assertOpen(identity.sessionId)).toThrow('fenced');
    expect(() => ledger.assertOpen(identity.sessionId.toUpperCase())).toThrow(
      'fenced',
    );
    expect(() =>
      ledger.begin({ ...identity, operationId: randomUUID() }),
    ).toThrow(
      expect.objectContaining({ code: 'session_retire_identity_conflict' }),
    );
    expect(() =>
      ledger.settle({ ...identity, eventEpoch: randomUUID() }, 'retired'),
    ).toThrow();
    expect(ledger.settle(identity, 'retired')).toEqual({
      ...identity,
      state: 'retired',
    });
    expect(
      new SessionRetirementLedger(runtime, '/source').read(identity.sessionId),
    ).toEqual({
      ...identity,
      state: 'retired',
    });
    expect(
      new SessionRetirementLedger(runtime, '/destination').read(
        identity.sessionId,
      ),
    ).toBeUndefined();
  });

  // 【補足】close の結果が分からなかった（result_unknown）場合も記録が永続化され、開き直した後でも
  // releaseNotStarted でフェンスを外すことはできず、セッションはフェンスされたままであることを検証する。
  // 閉じたかもしれないセッションを再び開いてしまう事故を防ぐため。
  it('retains an unknown outcome and never reopens a retired identity', () => {
    const ledger = new SessionRetirementLedger(runtime, '/source');
    ledger.begin(identity);
    ledger.settle(identity, 'result_unknown');
    const reopened = new SessionRetirementLedger(runtime, '/source');
    expect(reopened.read(identity.sessionId)).toEqual({
      ...identity,
      state: 'result_unknown',
    });
    expect(() => reopened.releaseNotStarted(identity)).toThrow();
    expect(() => reopened.assertOpen(identity.sessionId)).toThrow('fenced');
  });

  // 【補足】result_unknown の後に遅れて届いた確認応答（acknowledgement）で retired に確定できるのは、
  // eventEpoch と operationId が完全に一致する同じ世代（generation）の操作だけであることを検証する。
  // retired 確定後に result_unknown へ戻す遷移も拒否される。
  it('accepts a delayed acknowledgement only for the exact fenced generation', () => {
    const ledger = new SessionRetirementLedger(runtime, '/source');
    ledger.begin(identity);
    ledger.settle(identity, 'result_unknown');
    expect(() =>
      ledger.settle({ ...identity, eventEpoch: randomUUID() }, 'retired'),
    ).toThrow();
    expect(() =>
      ledger.settle({ ...identity, operationId: randomUUID() }, 'retired'),
    ).toThrow();
    expect(ledger.settle(identity, 'retired')).toEqual({
      ...identity,
      state: 'retired',
    });
    expect(() => ledger.settle(identity, 'result_unknown')).toThrow();
  });

  // 【補足】close を開始する前に確定的に拒否された場合（releaseNotStarted）は記録が削除され、
  // セッションは再び開ける状態に戻り、同じ操作で begin をやり直せることを検証する。
  it('permits same-operation retry after definitive refusal before close', () => {
    const ledger = new SessionRetirementLedger(runtime, '/source');
    ledger.begin(identity);
    ledger.releaseNotStarted(identity);
    expect(ledger.read(identity.sessionId)).toBeUndefined();
    expect(() => ledger.assertOpen(identity.sessionId)).not.toThrow();
    expect(() => ledger.begin(identity)).not.toThrow();
  });
});
