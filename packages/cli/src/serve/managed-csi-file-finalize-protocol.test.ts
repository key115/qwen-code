/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseManagedCsiFileBoot } from './managed-csi-file-envelope.js';
import {
  csiFileFinalizeRequest,
  csiFinalizationDigest,
  readCsiFileFinalizeRequest,
  requireSavedCsiApplicationCut,
} from './managed-csi-file-finalize-protocol.js';

// 【補足】このファイルの役割: managed-csi-file-finalize-protocol.ts（CSI ファイルワーカー退役時の
// finalize プロトコル）の単体テスト。退役は 2 段階で、
//   1. 'observe'（pre-cut）: ワーカーが受付を封鎖し、凍結候補の在庫を観測する
//   2. 'finalize': コントロールプレーンに保存された「アプリケーションカット（application cut）」と
//      観測結果のハッシュが一致することを確認してから確定する
// ここでは (a) リクエストの組み立てと厳格な検証、(b) 正規化 JSON の SHA-256 ダイジェスト、
// (c) コントロールプレーンへの問い合わせ（fetch）と応答検証、の 3 点を確認する。

// 【補足】共通の前提データ。boot は finalization 付きの v6 フィクスチャ、installed は導入済み context、
// pod / mount は期待する Pod 識別とマウント情報。operation は observe 段階の可変部分
// （observe では frozenRequestSha256 / cutSha256 が null でなければならない）。
const fixture = JSON.parse(
  readFileSync(
    new URL('./contracts/managed-csi-files-v2.fixtures.json', import.meta.url),
    'utf8',
  ),
);
const boot = parseManagedCsiFileBoot(fixture.finalizationBoot6);
const installed = fixture.installationRequest.context;
const pod = fixture.expectedPod;
const mount = fixture.attestationResponse.mount;
const operation = {
  operation: 'observe' as const,
  retirementId: 'e911c54f-ad76-420f-8c76-fb124c0ce623',
  preparedCommitSha256: 'a'.repeat(64),
  frozenRequestSha256: null,
  cutSha256: null,
};
// 【補足】observe リクエストと finalize リクエストを毎回新しく作るファクトリ関数。
// finalize では frozenRequestSha256 / cutSha256 に 64 桁の 16 進ハッシュが必須。
const request = () =>
  csiFileFinalizeRequest(boot, installed, pod, mount, operation);
const finalRequest = () =>
  csiFileFinalizeRequest(boot, installed, pod, mount, {
    ...operation,
    operation: 'finalize',
    frozenRequestSha256: 'b'.repeat(64),
    cutSha256: 'c'.repeat(64),
  });

// 【補足】テスト内で vi.stubGlobal('fetch', ...) によりグローバル fetch を差し替えるので、
// 各テスト後に元へ戻して他のテストへ影響しないようにする。
afterEach(() => vi.unstubAllGlobals());

describe('original CSI file finalization protocol', () => {
  // 【補足】Java 側（受信側）と共有するフィクスチャ managed-csi-file-finalize-v1.fixtures.json との一致確認。
  // observe / finalize それぞれについて、TS で組み立てたリクエストが完全一致し、
  // 正規化ダイジェストも Java 側が計算した値と一致すること。どちらかがずれると、
  // 退役時にハッシュ照合が失敗して退役が進まなくなる。
  it('shares exact request and canonical digest fixtures with the Java consumer', () => {
    const shared = JSON.parse(
      readFileSync(
        new URL(
          './contracts/managed-csi-file-finalize-v1.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    );
    for (const action of ['observe', 'finalize']) {
      const original = shared[action];
      expect(
        csiFileFinalizeRequest(
          boot,
          original.installedContext,
          pod,
          mount,
          original,
        ),
      ).toEqual(original);
      expect(csiFinalizationDigest(original)).toBe(
        shared[`${action}CanonicalSha256`],
      );
    }
  });

  // 【補足】リクエスト検証の網羅テスト:
  //   1. 自分で組み立てた完全なリクエストは受理される。
  //   2. どのキーを 1 つ欠落させても拒否。
  //   3. 「混線」した値（余分なキー、boot ダイジェスト違い、他セッション、他 context/Pod/デバイス、
  //      observe なのにハッシュあり、finalize なのに cutSha256 なし、大文字ハッシュ、UUID 不正、
  //      値を配列で包んだ型違い）はすべて拒否。
  //   4. finalization を持たない古い boot（v4 / v5）ではリクエスト自体を作れない。
  it('pins the original boot and accepts only the complete exact request', () => {
    const original = request();
    expect(
      readCsiFileFinalizeRequest(original, boot, installed, pod, mount),
    ).toEqual(original);
    for (const key of Object.keys(original)) {
      const missing = { ...original } as Record<string, unknown>;
      delete missing[key];
      expect(() =>
        readCsiFileFinalizeRequest(missing, boot, installed, pod, mount),
      ).toThrow();
    }
    for (const crossed of [
      { ...original, extra: true },
      { ...original, bootSha256: 'd'.repeat(64) },
      { ...original, identity: { ...original.identity, sessionId: 'foreign' } },
      {
        ...original,
        installedContext: { ...installed, contextDigest: 'other' },
      },
      { ...original, pod: { ...pod, uid: 'replacement' } },
      { ...original, mount: { ...mount, device: 'other' } },
      { ...original, frozenRequestSha256: 'b'.repeat(64) },
      { ...original, operation: 'finalize' },
      { ...finalRequest(), cutSha256: null },
      { ...original, preparedCommitSha256: 'A'.repeat(64) },
      { ...original, retirementId: 'not-a-uuid' },
      { ...original, retirementId: [original.retirementId] },
      { ...original, preparedCommitSha256: [original.preparedCommitSha256] },
      { ...finalRequest(), frozenRequestSha256: ['b'.repeat(64)] },
      { ...finalRequest(), cutSha256: ['c'.repeat(64)] },
    ])
      expect(() =>
        readCsiFileFinalizeRequest(crossed, boot, installed, pod, mount),
      ).toThrow();
    for (const oldBoot of [fixture.boot, fixture.executionBoot5])
      expect(() =>
        csiFileFinalizeRequest(
          parseManagedCsiFileBoot(oldBoot),
          installed,
          pod,
          mount,
          operation,
        ),
      ).toThrow('original worker does not support');
  });

  // 【補足】csiFinalizationDigest の仕様確認: オブジェクトはキーをソートして直列化（キー順に非依存）、
  // 配列は順序を保つ（[1,2] と [2,1] は別ハッシュ）、undefined は表現できないので例外。
  // 'é' のような非 ASCII 文字もエスケープせず UTF-8 のままハッシュされることを期待値で示している。
  it('hashes sorted JSON fields while preserving array order and values', () => {
    expect(csiFinalizationDigest({ z: [2, 1], a: { y: null, x: 'é' } })).toBe(
      createHash('sha256')
        .update('{"a":{"x":"é","y":null},"z":[2,1]}')
        .digest('hex'),
    );
    expect(csiFinalizationDigest({ a: 1, b: 2 })).toBe(
      csiFinalizationDigest({ b: 2, a: 1 }),
    );
    expect(csiFinalizationDigest([1, 2])).not.toBe(
      csiFinalizationDigest([2, 1]),
    );
    expect(() => csiFinalizationDigest(undefined)).toThrow();
  });

  // 【補足】requireSavedCsiApplicationCut（保存済みアプリケーションカットの確認）のテスト。
  // 外部のコントロールプレーンへは繋がず、グローバル fetch をモック（vi.fn）に差し替えて応答を制御する。
  //   1. 正しい応答なら成功し、boot の authority.origin 宛てに POST・リダイレクト禁止・
  //      Bearer トークンとテナント ID ヘッダー付きでリクエストしたことを確認する。
  //   2. 応答のどのフィールドを 'other' に変えても「保存されたカットと矛盾」で失敗する。
  //   3. 余分なキー、409 応答、cache-control/content-type ヘッダーなし、16 KiB 超過、
  //      重複キーを含む JSON もすべて拒否する。
  it('uses the original authority and checks every saved cut field', async () => {
    const final = finalRequest();
    const observationHash = 'd'.repeat(64);
    const authority = {
      format: 'qwen-csi-application-cut-authority/1',
      retirementId: final.retirementId,
      preparedCommitSha256: final.preparedCommitSha256,
      frozenRequestSha256: final.frozenRequestSha256,
      cutSha256: final.cutSha256,
      preCutObservationSha256: observationHash,
      workerRequestSha256: csiFinalizationDigest(final),
    };
    // 【補足】テスト用の Response を作るヘルパー。本物の実装は no-store と JSON の content-type を要求する。
    const response = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: {
          'cache-control': 'no-store',
          'content-type': 'application/json',
        },
      });
    // 【補足】mockResolvedValue は「毎回この値で解決する Promise を返す」設定。後半の
    // mockResolvedValueOnce は次の 1 回だけ別の応答を返させる（Mockito の thenReturn に近い）。
    const fetcher = vi.fn().mockResolvedValue(response(authority));
    vi.stubGlobal('fetch', fetcher);
    await requireSavedCsiApplicationCut(boot, final, observationHash);
    if (boot.version !== 6) throw new Error('Expected boot6 fixture');
    expect(fetcher).toHaveBeenCalledWith(
      `${boot.authority.origin}/internal/managed-session-store/v1/sessions/${boot.identity.sessionId}/csi-retirement:worker-authority`,
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        body: JSON.stringify(final),
        headers: expect.objectContaining({
          authorization: `Bearer ${boot.context.token}`,
          'X-Qwen-Tenant-Id': boot.context.tenantId,
        }),
      }),
    );
    for (const key of Object.keys(authority)) {
      fetcher.mockResolvedValueOnce(response({ ...authority, [key]: 'other' }));
      await expect(
        requireSavedCsiApplicationCut(boot, final, observationHash),
      ).rejects.toThrow('Saved original CSI cut conflicts');
    }
    for (const bad of [
      response({ ...authority, extra: true }),
      response(authority, 409),
      new Response(JSON.stringify(authority)),
      response({ huge: 'x'.repeat(16 * 1024) }),
      new Response('{"format":"a","format":"b"}', {
        headers: {
          'cache-control': 'no-store',
          'content-type': 'application/json',
        },
      }),
    ]) {
      fetcher.mockResolvedValueOnce(bad);
      await expect(
        requireSavedCsiApplicationCut(boot, final, observationHash),
      ).rejects.toThrow();
    }
  });
});
