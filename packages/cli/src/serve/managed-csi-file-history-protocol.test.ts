/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  readCsiNativeRequest,
  readCsiNativeResponse,
} from './managed-csi-native-readback.js';
import {
  csiHistoryPreparationFixture,
  csiFileHistoryEnvelope,
} from './__tests__/csi-history-preparation-fixture.js';
import { parseManagedCsiFileBoot } from './managed-csi-file-envelope.js';
import {
  readCsiFileHistoryEnvelope,
  readCsiFileHistoryObservation,
  readCsiFileHistoryOperation,
  readCsiPreparationEvidence,
} from './managed-csi-file-history-protocol.js';

// 【補足】このファイルの役割: managed-csi-file-history-protocol.ts（CSI ファイルワーカーの
// 「ファイル編集履歴（file history）」プロトコル文書の検証）の単体テスト。主に 3 種類を確認する:
//   1. 履歴の観測値（状態 + バックアップディレクトリ + 保持中バックアップ）の検証
//   2. 履歴操作リクエスト（bind / snapshot / prepare）の封筒（envelope）の検証
//   3. prepare の証拠（evidence）: コントロールプレーンから読み戻した元のリソースのバイト列から、
//      Read/Write/Edit ツール呼び出しの一覧と編集対象パスを復元・照合する処理
// 証拠の偽装（ハッシュは整合しているが中身が改ざんされたもの）を確実に拒否することが重点。

// 【補足】履歴プロトコルの契約フィクスチャ。valid / invalid は「受理/拒否すべき観測値」の名前付き一覧。
const fixture = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-csi-file-history-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  request: {
    identity: { sessionId: string };
    installedContext: Record<string, unknown>;
  };
  valid: Array<{ name: string; observation: unknown }>;
  invalid: Array<{ name: string; observation: unknown }>;
};
// 【補足】ネイティブ読み戻し（native readback）の契約フィクスチャ。ここからは boot（v5/v6）だけを使う。
const native = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-csi-native-readback-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
);

describe('shared private CSI history wire contract', () => {
  // 【補足】owner は履歴の所有者となるセッション ID。観測値の ownerSessionId と一致しないと拒否される。
  const owner = fixture.request.identity.sessionId;
  it.each(fixture.valid)(
    'preserves $name descriptor and backup evidence',
    (candidate) => {
      expect(
        readCsiFileHistoryObservation(candidate.observation, owner),
      ).toEqual(candidate.observation);
    },
  );
  it.each(fixture.invalid)('refuses $name', (candidate) => {
    expect(() =>
      readCsiFileHistoryObservation(candidate.observation, owner),
    ).toThrow();
  });
  // 【補足】操作リクエストの検証:
  //   - bind / snapshot の封筒は往復（作成 → 読み取り）で元の operation に戻る。
  //   - installedContext の operationId を差し替えた封筒は拒否（導入時の context と完全一致が必要）。
  //   - 呼び出し側が paths を付け足した operation は拒否（パスは証拠から復元するもので、外部指定させない）。
  //   - 'prepare' は preparationRef が必須なので、それなしでは拒否。未知の 'rewind' も拒否。
  it('requires the exact original installation and the three closed operations', () => {
    const boot = parseManagedCsiFileBoot(native.boot);
    const installed = fixture.request.installedContext;
    for (const action of ['bind', 'snapshot'] as const) {
      const operation = {
        kind: 'csi-file-history',
        version: 1,
        action,
      } as const;
      const envelope = csiFileHistoryEnvelope(boot, installed, operation);
      expect(readCsiFileHistoryEnvelope(envelope, boot, installed)).toEqual(
        operation,
      );
      expect(() =>
        readCsiFileHistoryEnvelope(
          {
            ...envelope,
            installedContext: { ...installed, operationId: 'other' },
          },
          boot,
          installed,
        ),
      ).toThrow();
      expect(() =>
        readCsiFileHistoryOperation({ ...operation, paths: ['caller.txt'] }),
      ).toThrow();
    }
    expect(() =>
      readCsiFileHistoryOperation({
        kind: 'csi-file-history',
        version: 1,
        action: 'prepare',
      }),
    ).toThrow();
    expect(() =>
      readCsiFileHistoryOperation({
        kind: 'csi-file-history',
        version: 1,
        action: 'rewind',
      }),
    ).toThrow();
  });
});

// 【補足】prepare の証拠検証。csiHistoryPreparationFixture()（__tests__/csi-history-preparation-fixture.ts）は
// read_file / write_file / edit の 3 呼び出しを含む「意図（intent）」レコードと、それを裏付ける
// リソース（入力・ツール定義）を SHA-256 付きで組み立てたテスト用の証拠を返す。
describe('preparation paths from original resource bytes', () => {
  // 【補足】正常系: 証拠から準備情報と観測値がそのまま復元される。ordinal（呼び出しの通し番号）は
  // 0, 2, 4 と飛び番になっていても詰めずに保持される（間の番号は拒否された呼び出し等を表す想定）。
  // また read_file の対象 'read-only.txt' は読み取りのみなので編集対象パスに含まれない。
  it('preserves the full Read/Write/Edit membership and refusal ordinal gaps', () => {
    const sample = csiHistoryPreparationFixture();
    expect(readCsiPreparationEvidence(sample.response)).toEqual({
      preparation: sample.preparation,
      observation: sample.observation,
    });
    expect(sample.preparation.invocations.map((item) => item.ordinal)).toEqual([
      0, 2, 4,
    ]);
    expect(sample.preparation.paths).not.toContain('read-only.txt');
  });

  // 【補足】改ざん検出テスト。意図レコード本体を書き換えたうえで、byteLength と digest を
  // 書き換え後の値に再計算する＝「ハッシュ的には整合している」偽装を作る。それでも
  //   - paths: 編集対象パスを別のものに差し替え
  //   - membership: 呼び出しを 1 件削除（members との件数不一致）
  //   - owner: runtimeSessionId を他人に
  //   - read-only-path: 読み取り専用のパスを編集対象に追加
  // のいずれも、ツール呼び出しの入力から再計算した内容と食い違うため拒否されることを確認する。
  it.each(['paths', 'membership', 'owner', 'read-only-path'])(
    'refuses coherent resource hashes with changed %s',
    (fault) => {
      const sample = csiHistoryPreparationFixture();
      const resources = sample.response.evidence['resources'] as Array<{
        reference: Record<string, unknown>;
        bytesBase64: string;
      }>;
      const item = resources.find(
        (item) => item.reference['resourceId'] === sample.intentRef.resourceId,
      )!;
      const body = JSON.parse(
        Buffer.from(item.bytesBase64, 'base64').toString(),
      );
      if (fault === 'paths') body.preparation.paths = ['caller.txt'];
      if (fault === 'membership') body.preparation.invocations.shift();
      if (fault === 'owner') body.runtimeSessionId = 'foreign';
      if (fault === 'read-only-path')
        body.preparation.paths.push('read-only.txt');
      const bytes = Buffer.from(JSON.stringify(body));
      item.bytesBase64 = bytes.toString('base64');
      item.reference['byteLength'] = bytes.length;
      item.reference['digest'] = createHash('sha256')
        .update(bytes)
        .digest('hex');
      expect(() => readCsiPreparationEvidence(sample.response)).toThrow();
    },
  );

  // 【補足】意図レコードと members 側の両方で requestDigest/argsDigest を同じ誤った値に揃え、
  // さらにネイティブ読み戻しのリクエスト/レスポンス検証も通るよう組み直した、最も巧妙な偽装。
  // それでも入力リソースの実際のバイト列から計算したダイジェストと一致しないので拒否される。
  // 「申告されたダイジェスト」ではなく「元のバイト列」を信頼の根拠にしていることの確認。
  it('refuses a coherent intent whose request digest differs from the original payload bytes', () => {
    const sample = csiHistoryPreparationFixture();
    const evidence = sample.response.evidence;
    const resources = evidence['resources'] as Array<{
      reference: Record<string, unknown>;
      bytesBase64: string;
    }>;
    const intent = resources.find(
      (item) => item.reference['resourceId'] === sample.intentRef.resourceId,
    )!;
    const body = JSON.parse(
      Buffer.from(intent.bytesBase64, 'base64').toString(),
    );
    const wrongDigest = `sha256:${'0'.repeat(64)}`;
    body.preparation.invocations[1].requestDigest = wrongDigest;
    (evidence['members'] as Array<Record<string, unknown>>)[1]['argsDigest'] =
      wrongDigest;
    const bytes = Buffer.from(JSON.stringify(body));
    intent.bytesBase64 = bytes.toString('base64');
    intent.reference['byteLength'] = bytes.length;
    intent.reference['digest'] = createHash('sha256')
      .update(bytes)
      .digest('hex');
    evidence['intentRef'] = intent.reference;
    const request = readCsiNativeRequest({
      ...sample.request,
      subject: intent.reference,
    });
    const response = readCsiNativeResponse(sample.response, request);
    expect(() => readCsiPreparationEvidence(response)).toThrow();
  });
});
