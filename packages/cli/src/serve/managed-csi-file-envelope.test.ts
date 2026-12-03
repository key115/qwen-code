/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createManagedCsiFileAttestationRequest,
  createManagedCsiFileReady,
  parseManagedCsiFileBoot,
  parseManagedCsiFileJson,
  readManagedCsiFileContext,
  readManagedCsiFileDrain,
  readManagedCsiNativeAuthority,
  validateManagedCsiFileAttestationResponse,
  wrapManagedCsiFileContext,
} from './managed-csi-file-envelope.js';
import {
  parseManagedCsiBoot,
  type ManagedCsiPodIdentity,
} from './managed-csi-envelope.js';
import { CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST } from './managed-csi-file-profile.js';

// 【補足】このファイルの役割: managed-csi-file-envelope.ts（CSI ファイルワーカー＝プロトコル
// 'managed-csi/2' 用の boot v4〜v6・ready・context ラッパー・attest・drain 文書の解析/検証）の単体テスト。
// boot の版ごとの違いは次のとおりで、テストは「版をまたいだ取り違え」を特に重点的に拒否する:
//   - v4: 基本形（identity + context + storage）
//   - v5: v4 + authority（ネイティブ権限サーバーの接続先）
//   - v6: v5 + finalization（退役確定プロトコル 'qwen-csi-file-finalize/1' の固定ピン）
// 期待値は contracts/managed-csi-files-v2.fixtures.json（Java 側の生成器と共有する契約フィクスチャ）から読む。

// 【補足】フィクスチャの形。boot / executionBoot5 / finalizationBoot6 がそれぞれ v4/v5/v6 の正しい boot、
// *Ready* は各 boot から作られるべき ready 文書、validAuthorityOrigins / invalidAuthorityOrigins は
// authority.origin として受理/拒否すべき URL の一覧、invalidJson は拒否すべき生 JSON 文字列の一覧。
const fixture = JSON.parse(
  readFileSync(
    new URL('./contracts/managed-csi-files-v2.fixtures.json', import.meta.url),
    'utf8',
  ),
) as {
  boot: unknown;
  ready: unknown;
  executionBoot5: unknown;
  executionReady5: unknown;
  finalizationBoot6: unknown;
  finalizationReady6: unknown;
  validAuthorityOrigins: string[];
  invalidAuthorityOrigins: string[];
  expectedPod: ManagedCsiPodIdentity;
  attestationRequest: unknown;
  attestationResponse: Record<string, unknown>;
  contextAttestationRequest: { context: unknown };
  drainRequest: unknown;
  invalidJson: string[];
};

describe('closed CSI file construction contract', () => {
  // 【補足】診断用プロファイル 'csi-files-retirement/2' は、identity と context の両方の
  // capabilityDigest が診断用ダイジェストに揃っていれば受理される。identity だけ差し替えて
  // context を元のままにした「混ざった」boot は拒否されることを確認する（権限の取り違え防止）。
  it('accepts the independently pinned diagnostics profile and refuses mixed identity', () => {
    const boot = parseManagedCsiFileBoot(fixture.finalizationBoot6);
    const next = {
      ...boot,
      identity: {
        ...boot.identity,
        profile: 'csi-files-retirement/2',
        capabilityDigest: CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST,
      },
      context: {
        ...boot.context,
        capabilityDigest: CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST,
      },
    };
    expect(parseManagedCsiFileBoot(next).identity.profile).toBe(
      'csi-files-retirement/2',
    );
    expect(() =>
      parseManagedCsiFileBoot({ ...next, context: boot.context }),
    ).toThrow();
  });
  // 【補足】boot v6 の検証:
  //   1. 正しい v6 から作る ready / attest リクエストがフィクスチャと一致し、attest レスポンスも通る。
  //   2. finalization が欠落・null・空オブジェクト・別版（/2）なら拒否。
  //   3. version だけを 4/5/7 に書き換えた文書も拒否（キー集合と版が一致しないため）。
  //   4. v5 の文書に version: 6 を付けただけの「格上げ」も拒否。
  //   5. 既存の v4 / v5 フィクスチャはそれぞれの版のまま解析される（勝手に昇格しない）。
  it('requires the fixed boot6 finalization pin without upgrading boot4 or boot5', () => {
    const boot = parseManagedCsiFileBoot(fixture.finalizationBoot6);
    expect(boot.version).toBe(6);
    expect(createManagedCsiFileReady(boot, 43190)).toEqual(
      fixture.finalizationReady6,
    );
    expect(createManagedCsiFileAttestationRequest(boot)).toEqual(
      fixture.attestationRequest,
    );
    validateManagedCsiFileAttestationResponse(
      fixture.attestationResponse,
      boot,
      fixture.expectedPod,
    );
    for (const finalization of [
      undefined,
      null,
      {},
      'qwen-csi-file-finalize/2',
    ])
      expect(() =>
        parseManagedCsiFileBoot({ ...boot, finalization }),
      ).toThrow();
    for (const version of [4, 5, 7])
      expect(() => parseManagedCsiFileBoot({ ...boot, version })).toThrow();
    expect(() =>
      parseManagedCsiFileBoot({
        ...(fixture.executionBoot5 as object),
        version: 6,
      }),
    ).toThrow();
    expect(parseManagedCsiFileBoot(fixture.boot).version).toBe(4);
    expect(parseManagedCsiFileBoot(fixture.executionBoot5).version).toBe(5);
  });

  // 【補足】boot v5 の検証: authority は boot 内に保持（freeze 済み）されるが、ready 文書には
  // 含まれず（フィクスチャと一致）、attest リクエストも v4 と同じ形のまま変わらないこと。
  // authority の欠落・余分なキー（token）・版違い・origin=null は拒否し、v4/v5 の取り違えや
  // managed-csi/1 のパーサーへの流用も拒否されることを確認する。
  it('retains the boot5 authority without exposing it in readiness or changing CSI2 attestation', () => {
    const boot = parseManagedCsiFileBoot(fixture.executionBoot5);
    expect(boot.version).toBe(5);
    expect(createManagedCsiFileReady(boot, 43190)).toEqual(
      fixture.executionReady5,
    );
    expect(createManagedCsiFileAttestationRequest(boot)).toEqual(
      fixture.attestationRequest,
    );
    validateManagedCsiFileAttestationResponse(
      fixture.attestationResponse,
      boot,
      fixture.expectedPod,
    );
    // 【補足】ここでの if は型の絞り込み（narrowing）用。boot はユニオン型なので、version===5 と
    // 確定させてから boot.authority にアクセスできるようにしている（Java の instanceof + キャストに近い）。
    if (boot.version !== 5) throw new Error('Expected boot5');
    expect(Object.isFrozen(boot.authority)).toBe(true);
    for (const authority of [
      undefined,
      {},
      { ...boot.authority, token: 'foreign' },
      { ...boot.authority, protocolVersion: 2 },
      { ...boot.authority, origin: null },
    ])
      expect(() => parseManagedCsiFileBoot({ ...boot, authority })).toThrow();
    expect(() => parseManagedCsiFileBoot({ ...boot, version: 4 })).toThrow();
    expect(() =>
      parseManagedCsiFileBoot({ ...(fixture.boot as object), version: 5 }),
    ).toThrow();
    expect(() => parseManagedCsiBoot(boot)).toThrow();
  });

  // 【補足】authority.origin の正規形チェック。受理すべきオリジン（例: 小文字ホスト名・IPv6・明示ポート）と、
  // 拒否すべきオリジン（パス/末尾スラッシュ付き、Punycode、大文字、ポート 0 など）を
  // フィクスチャの一覧でまとめて確認する。接続先のすり替えを防ぐための厳格な検証。
  it.each(fixture.validAuthorityOrigins)(
    'accepts the canonical authority origin %s',
    (origin) => {
      expect(
        readManagedCsiNativeAuthority({ protocolVersion: 1, origin }),
      ).toEqual({ protocolVersion: 1, origin });
    },
  );

  it.each(fixture.invalidAuthorityOrigins)(
    'refuses the noncanonical authority origin %s',
    (origin) => {
      expect(() =>
        readManagedCsiNativeAuthority({ protocolVersion: 1, origin }),
      ).toThrow();
    },
  );

  // 【補足】v4（従来形）の boot について、Java 側が生成するフィクスチャと TS 側の出力が一致することの確認:
  // ready 文書、attest リクエスト/レスポンス、drain（seal 操作）リクエスト、context ラッパーの往復
  // （read → wrap で元に戻る）。また v2 の boot を managed-csi/1 のパーサーに渡すと拒否されること
  // （従来形の受理範囲を広げていない）も確認する。
  it('matches the paired Java producer fixture without broadening legacy boot', () => {
    const boot = parseManagedCsiFileBoot(fixture.boot);
    expect(createManagedCsiFileReady(boot, 43190)).toEqual(fixture.ready);
    expect(createManagedCsiFileAttestationRequest(boot)).toEqual(
      fixture.attestationRequest,
    );
    validateManagedCsiFileAttestationResponse(
      fixture.attestationResponse,
      boot,
      fixture.expectedPod,
    );
    expect(
      readManagedCsiFileDrain(fixture.drainRequest, boot, fixture.expectedPod),
    ).toEqual({
      operation: 'seal',
      retirementId: 'd911c54f-ad76-420f-8c76-fb124c0ce623',
    });
    expect(
      wrapManagedCsiFileContext(
        boot,
        readManagedCsiFileContext(fixture.contextAttestationRequest, boot),
      ),
    ).toEqual(fixture.contextAttestationRequest);
    expect(() => parseManagedCsiBoot(boot)).toThrow();
    expect(Object.isFrozen(boot.identity)).toBe(true);
  });

  // 【補足】閉じたスキーマ（closed contract）の確認: 必須のトップレベルキーを 1 つ消すと拒否、
  // 未知のキー（extra）を足しても拒否。
  it.each(['type', 'version', 'managedCsi', 'identity', 'context', 'storage'])(
    'refuses missing %s and unknown outer keys',
    (key) => {
      const boot = { ...parseManagedCsiFileBoot(fixture.boot) } as Record<
        string,
        unknown
      >;
      delete boot[key];
      expect(() => parseManagedCsiFileBoot(boot)).toThrow();
      expect(() =>
        parseManagedCsiFileBoot({ ...(fixture.boot as object), extra: true }),
      ).toThrow();
    },
  );

  // 【補足】「混線」した文書の拒否:
  //   - identity: プロファイル違い・余分なキー・UUID でない/大文字を含むセッション ID・ダイジェスト違い
  //   - context: isolationClass が 'workspace'（ファイルワーカーとしては不正）やダイジェスト違い
  //   - context ラッパー: 別セッション ID の identity を付けたもの
  //   - attest レスポンス: 別の PVC（pvcUid）を指す storage や、秘密の token が混入したもの
  // 他セッション・他ディスクの文書を誤って受け入れると、別テナントのデータに触れてしまうため。
  it('refuses crossed profile, Session, context and physical identity', () => {
    const boot = parseManagedCsiFileBoot(fixture.boot);
    for (const identity of [
      { ...boot.identity, profile: 'other' },
      { ...boot.identity, extra: true },
      { ...boot.identity, sessionId: 'not-a-uuid' },
      { ...boot.identity, sessionId: 'C911c54f-ad76-420f-8c76-fb124c0ce623' },
      { ...boot.identity, capabilityDigest: `sha256:${'a'.repeat(64)}` },
    ]) {
      expect(() => parseManagedCsiFileBoot({ ...boot, identity })).toThrow();
    }
    for (const context of [
      { ...boot.context, isolationClass: 'workspace' },
      { ...boot.context, capabilityDigest: `sha256:${'a'.repeat(64)}` },
    ])
      expect(() => parseManagedCsiFileBoot({ ...boot, context })).toThrow();
    expect(() =>
      readManagedCsiFileContext(
        {
          ...fixture.contextAttestationRequest,
          identity: {
            ...boot.identity,
            sessionId: 'd911c54f-ad76-420f-8c76-fb124c0ce623',
          },
        },
        boot,
      ),
    ).toThrow();
    expect(() =>
      validateManagedCsiFileAttestationResponse(
        {
          ...fixture.attestationResponse,
          storage: { ...boot.storage, pvcUid: 'foreign' },
        },
        boot,
        fixture.expectedPod,
      ),
    ).toThrow();
    expect(() =>
      validateManagedCsiFileAttestationResponse(
        { ...fixture.attestationResponse, token: boot.context.token },
        boot,
        fixture.expectedPod,
      ),
    ).toThrow();
  });

  // 【補足】parseManagedCsiFileJson（ワイヤ上の生 JSON の厳格解析）が、非正規な数値表記や
  // 重複キーなど「解釈が曖昧になる」JSON をすべて拒否することの確認。第 2 引数はバイト上限。
  it.each(fixture.invalidJson)(
    'refuses noncanonical or ambiguous wire JSON %s',
    (text) => {
      expect(() => parseManagedCsiFileJson(Buffer.from(text), 32768)).toThrow();
    },
  );

  // 【補足】不正 UTF-8 とサイズ超過は拒否する一方、managed-csi/1 の ACK パーサーと違って
  // 0 という数値は許可される（ネイティブ側の件数 pendingStarts: 0 などを表すため）ことを確認する。
  it('refuses invalid UTF-8 and size overflow, allowing zero native counts', () => {
    expect(() => parseManagedCsiFileJson(Buffer.from([0xff]), 32768)).toThrow();
    expect(() => parseManagedCsiFileJson(Buffer.from('{}'), 1)).toThrow();
    expect(
      parseManagedCsiFileJson(Buffer.from('{"pendingStarts":0}'), 32768),
    ).toEqual({ pendingStarts: 0 });
  });
});
