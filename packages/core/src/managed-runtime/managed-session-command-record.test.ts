/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントチームの「メンバー → リーダー」コマンドを表す
// `managed-session_command` レコード（スキーマ v1）の検証ロジックを、共有契約フィクスチャ
// contracts/managed-session-command-record-v1.fixtures.json に照らしてテストする。
// - 検証本体: ./managed-session-command-record.ts の parseSessionCommand など
// - ドメイン登録: ./managed-extension-projection.ts の MANAGED_EXTENSION_RECORD_BODIES.session_command
// - レコード構築: ./managed-session-command-operations.ts（sessionCommandId / outboundCommandBody /
//   inboundCommandBody）
// 同じフィクスチャを packages/sdk-java の ManagedSessionCommandRecords も再生するので、
// TypeScript 側と Java 側の検証結果がずれないことをこのテストが保証する。

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MANAGED_EXTENSION_RECORD_BODIES } from './managed-extension-projection.js';
import { parseSessionCommand } from './managed-session-command-record.js';
import {
  inboundCommandBody,
  outboundCommandBody,
  sessionCommandId,
} from './managed-session-command-operations.js';
import {
  MANAGED_SESSION_ENABLED_DOMAINS,
  assertManagedSessionDomainEnabled,
} from './managed-session-records.js';
import { sessionMessageId } from './managed-session-message-operations.js';

// 【補足】フィクスチャ 1 件の形。template（outbound/inbound の雛形）に patch を深くマージした
// レコードが valid（受理されるべきか）・start（連鎖の最初のリビジョンとして妥当か）の期待値を持つ。
interface Fixture {
  id: string;
  domain: 'session_command';
  template: 'outbound' | 'inbound';
  patch: Record<string, unknown>;
  valid: boolean;
  start: boolean;
  /** The clause substring both validators must report on an invalid case. （不正ケースで TS/Java 両方の検証器が報告しなければならないエラー文の部分文字列） */
  error?: string;
}
// 【補足】契約フィクスチャ JSON を読み込む。`new URL(相対パス, import.meta.url)` は ESM で
// 「このテストファイルからの相対パス」を解決する定石（CommonJS の __dirname の代わり）。
// successors は「before → after のリビジョン遷移が許されるか」のケース集。
// `Omit<Fixture, 'patch' | 'start'>` は Fixture から 2 つのプロパティを除いた型（TypeScript のユーティリティ型）。
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-session-command-record-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  contract: string;
  keys: readonly string[];
  fixedKeys: readonly string[];
  templates: Record<string, Record<string, unknown>>;
  cases: Fixture[];
  successors: Array<
    Omit<Fixture, 'patch' | 'start'> & {
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }
  >;
};

// 【補足】雛形 base に patch を再帰的にマージする（深いマージ）。プレーンオブジェクト同士だけを
// 再帰し、配列・null・プリミティブは丸ごと置き換える。structuredClone で雛形を複製するので、
// 共有のフィクスチャ本体はケース間で汚染されない。
function merge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const value = structuredClone(base ?? {});
  for (const [key, replacement] of Object.entries(patch)) {
    value[key] =
      replacement !== null &&
      typeof replacement === 'object' &&
      !Array.isArray(replacement)
        ? merge(
            value[key] as Record<string, unknown>,
            replacement as Record<string, unknown>,
          )
        : replacement;
  }
  return value;
}

/** Resolves a fixture's template, or fails loudly: a silent miss degenerates. （フィクスチャの雛形を解決する。見つからなければ明示的に失敗させる: 黙って見逃すとテストが無意味に退化するため） */
// 【補足】雛形名の誤記があると merge(undefined, patch) が patch だけのレコードになり、
// 「不正として拒否される」ケースが偶然通ってしまう。それを防ぐためのガード。
function templateOf(fixture: { id: string; template: string }) {
  const template = fixtures.templates[fixture.template];
  if (template === undefined) {
    throw new Error(`fixture ${fixture.id} names an unknown template`);
  }
  return template;
}

describe('managed-session-command-record/1 shared contract', () => {
  // 【補足】コマンドレコードはタスクビューに何も投影しない（taskKindOf が null）こと、
  // および session_command ドメインが提出可能なドメインとして有効化されていることを確認する。
  // 有効化されていないと authority へのコミット時に assertManagedSessionDomainEnabled で拒否される。
  it('projects no task and is enabled for submission (H4e-b3)', () => {
    const body = MANAGED_EXTENSION_RECORD_BODIES.session_command!;
    for (const template of ['outbound', 'inbound']) {
      expect(
        body.taskKindOf(parseSessionCommand(fixtures.templates[template])),
      ).toBeNull();
    }
    expect(MANAGED_SESSION_ENABLED_DOMAINS).toContain('session_command');
    expect(() =>
      assertManagedSessionDomainEnabled('session_command'),
    ).not.toThrow();
    expect(fixtures.contract).toBe('managed-session-command-record/1');
  });

  // 【補足】レコードの「閉じた」キー集合（これ以外のキーは拒否）と、リビジョン間で不変な
  // キー集合をフィクスチャ側に固定する。キーを追加・削除するとこのテストが落ちるため、
  // 契約変更が TS/Java 両実装とフィクスチャへ同時に反映されることを促す。
  it('pins the closed keys and the fixed keys', () => {
    expect([...fixtures.keys].sort()).toEqual(
      [
        'argsDigest',
        'argsRef',
        'childRunId',
        'commandId',
        'direction',
        'kind',
        'replyDigest',
        'replyRef',
        'route',
        'run',
        'senderSessionId',
        'targetSessionId',
      ].sort(),
    );
    expect([...fixtures.fixedKeys].sort()).toEqual(
      [
        'argsDigest',
        'argsRef',
        'childRunId',
        'commandId',
        'direction',
        'kind',
        'route',
        'senderSessionId',
      ].sort(),
    );
    for (const template of Object.values(fixtures.templates)) {
      expect(Object.keys(template).sort()).toEqual([...fixtures.keys].sort());
    }
  });

  // 【補足】フィクスチャの各ケースを 1 テストとして実行する（it.each、'$id' はケース名の埋め込み）。
  // 受理ケース: 解析結果がレコードと等しく、recordId が commandId で、結果とその直下の
  // オブジェクトが凍結（Object.freeze）されていること（後から改変できない不変値であること）を確認。
  // 拒否ケース: フィクスチャが指定するエラー文を含む例外が投げられること。
  // どちらでも isStart（最初のリビジョンとして妥当か）の判定がフィクスチャと一致すること。
  it.each(fixtures.cases)('$id', (fixture) => {
    const body = MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!;
    const record = merge(templateOf(fixture), fixture.patch);
    if (fixture.valid) {
      const parsed = body.parse(record);
      expect(parsed.record).toEqual(record);
      expect(parsed.recordId).toBe((record as { commandId: string }).commandId);
      expect(Object.isFrozen(parsed.record)).toBe(true);
      for (const value of Object.values(
        parsed.record as Record<string, unknown>,
      )) {
        if (
          typeof value === 'object' &&
          value !== null &&
          !Array.isArray(value)
        ) {
          expect(Object.isFrozen(value)).toBe(true);
        }
      }
    } else {
      expect(() => body.parse(record)).toThrow(fixture.error as string);
    }
    expect(body.isStart(record)).toBe(fixture.start);
  });

  // 【補足】リビジョン遷移（before → after）が許されるかを isSuccessor で判定し、フィクスチャの
  // valid と一致することを確認する（例: 返信の書き換えや配送状態の逆行は拒否される）。
  it.each(fixtures.successors)('$id', (fixture) => {
    const template = templateOf(fixture);
    expect(
      MANAGED_EXTENSION_RECORD_BODIES[fixture.domain]!.isSuccessor(
        merge(template, fixture.before),
        merge(template, fixture.after),
      ),
    ).toBe(fixture.valid);
  });

  // 【補足】同じ入力（送信者・プロンプトキー・呼び出し ID）からでも、コマンド ID は `cmd_`、
  // メッセージ ID は `msg_` という別の接頭辞になり、ID 空間が衝突しないことを確認する。
  it('commands never meet the message or task id namespaces', () => {
    const commandId = sessionCommandId({
      senderSessionId: 'session-member',
      promptKey: 'prompt-1',
      callId: 'call-1',
    });
    expect(commandId).toMatch(/^cmd_[0-9a-f]{32}$/);
    const messageId = sessionMessageId({
      senderSessionId: 'session-member',
      turnId: 'prompt-1',
      callId: 'call-1',
    });
    expect(messageId).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(commandId).not.toBe(messageId);
  });

  // 【補足】(1) sessionCommandId は決定的で、同じ入力からは常に同じ ID になる（クラッシュ後の
  // 再実行でも同じコマンドを指す = 冪等性）。(2) outboundCommandBody で作った送信箱エントリは
  // 配送状態 'planned'（未完了）として始まり、inboundCommandBody で作った受領記録は
  // 返信付きで最初から 'consumed'（受領済み）になることを確認する。
  it('derives replay-stable ids and reports unfinished outbox entries', () => {
    const one = sessionCommandId({
      senderSessionId: 'session-member',
      promptKey: 'prompt-1',
      callId: 'call-1',
    });
    const two = sessionCommandId({
      senderSessionId: 'session-member',
      promptKey: 'prompt-1',
      callId: 'call-1',
    });
    expect(one).toBe(two);
    const outbound = parseSessionCommand(
      outboundCommandBody({
        commandId: one,
        kind: 'board_write',
        childRunId: 'run-1',
        senderSessionId: 'session-member',
        argsRef: {
          resourceId: 'args-1',
          kind: 'managed-command-args',
          schemaVersion: 1,
          byteLength: 2,
          digest:
            'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        },
        executionCallId: 'call-1',
      }),
    );
    expect(outbound.run.delivery?.state).toBe('planned');
    const inbound = parseSessionCommand(
      inboundCommandBody({
        commandId: one,
        kind: 'board_write',
        childRunId: 'run-1',
        senderSessionId: 'session-member',
        targetSessionId: 'session-lead',
        argsRef: {
          resourceId: 'args-copy-1',
          kind: 'managed-command-args',
          schemaVersion: 1,
          byteLength: 2,
          digest:
            'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        },
        replyRef: {
          resourceId: 'reply-1',
          kind: 'managed-command-reply',
          schemaVersion: 1,
          byteLength: 10,
          digest:
            'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        },
      }),
    );
    expect(inbound.run.delivery?.state).toBe('consumed');
  });
});
