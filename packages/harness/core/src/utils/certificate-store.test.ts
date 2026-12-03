/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: certificate-store.ts の resolveCertificateTrust() と selectSystemRoots() の単体テスト。
// resolveCertificateTrust は、ランタイム同梱 CA（default）・OS の証明書ストア（system）・追加指定（extra）を
// 統合して「信頼する CA 一覧（authorities）」を作り、可能なら Node の既定 CA ストアも更新する。
// 結果の reason で「なぜその判断になったか」（システム信頼を明示採用 / Bun 既定 / API 無し / 空 / ルート無し / 読込失敗）を返す。
// utils/fetch.ts が getCertificateAuthorities() 経由でこの結果を HTTPS 接続に使う。
// 証明書 API（tls.getCACertificates 等）はテストごとに差し替え可能な引数として渡し、Node のバージョン差に依存しないようにしている。
import { describe, expect, it, vi } from 'vitest';
import { rootCertificates } from 'node:tls';
import {
  resolveCertificateTrust,
  selectSystemRoots,
} from './certificate-store.js';

// 【補足】Node 同梱のルート証明書の先頭を「本物の検証可能なシステムルート」として使う。
const systemRoot = rootCertificates[0];

describe('resolveCertificateTrust', () => {
  // 【補足】default・system・extra を重複なく連結し、既定ストア更新関数（setDefaultCACertificates）にも同じ一覧を渡すことを確認する。
  it('merges a verified system root with default and extra certificates', () => {
    const setDefaultCACertificates = vi.fn();

    const configuration = resolveCertificateTrust({
      getCACertificates: (source) => {
        if (source === 'default') return ['bundled-ca', systemRoot];
        if (source === 'system') return [systemRoot];
        if (source === 'extra') return ['extra-ca'];
        return [];
      },
      setDefaultCACertificates,
    });

    expect(configuration).toEqual({
      authorities: ['bundled-ca', systemRoot, 'extra-ca'],
      defaultCertificateCount: 2,
      systemCertificateCount: 1,
      systemRootCertificateCount: 1,
      systemIgnoredCertificateCount: 0,
      systemCertificateParseFailureCount: 0,
      extraCertificateCount: 1,
      mergedCertificateCount: 3,
      defaultStoreUpdated: true,
      reason: 'explicit-system-trust',
    });
    expect(setDefaultCACertificates).toHaveBeenCalledWith([
      'bundled-ca',
      systemRoot,
      'extra-ca',
    ]);
  });

  // 【補足】既定ストアを更新する API が無い（不変）場合でも、接続ごとに使う authorities は返す。
  it('returns connector authorities when the default store is immutable', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) => {
        if (source === 'default') return ['bundled-ca'];
        if (source === 'system') return [systemRoot];
        return [];
      },
    });

    expect(configuration.authorities).toEqual(['bundled-ca', systemRoot]);
    expect(configuration.defaultStoreUpdated).toBe(false);
    expect(configuration.reason).toBe('explicit-system-trust');
  });

  // 【補足】既定ストアの更新が例外で拒否されても、authorities は維持し defaultStoreUpdated=false にする。
  it('keeps connector authorities when the runtime rejects default mutation', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) =>
        source === 'system' ? [systemRoot] : ['bundled-ca'],
      setDefaultCACertificates: () => {
        throw new Error('immutable');
      },
    });

    expect(configuration.authorities).toEqual(['bundled-ca', systemRoot]);
    expect(configuration.defaultStoreUpdated).toBe(false);
  });

  // 【補足】システムストアに有効なルートが 1 つも無いなら authorities を undefined にし、ランタイム既定のままにする（既定ストアも触らない）。
  it('uses runtime defaults when the system store has no verified roots', () => {
    const setDefaultCACertificates = vi.fn();
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) => {
        if (source === 'default') return ['bundled-ca'];
        if (source === 'system') return ['not-a-certificate'];
        return [];
      },
      setDefaultCACertificates,
    });

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.systemRootCertificateCount).toBe(0);
    expect(configuration.systemCertificateParseFailureCount).toBe(1);
    expect(configuration.reason).toBe('system-store-no-trusted-roots');
    expect(setDefaultCACertificates).not.toHaveBeenCalled();
  });

  // 【補足】同じルートが重複して入っていても 1 件だけ採用し、残りは「無視」として数える。
  it('counts duplicate system roots as ignored candidates', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) =>
        source === 'system' ? [systemRoot, systemRoot] : [],
    });

    expect(configuration.authorities).toEqual([systemRoot]);
    expect(configuration.systemCertificateCount).toBe(2);
    expect(configuration.systemRootCertificateCount).toBe(1);
    expect(configuration.systemIgnoredCertificateCount).toBe(1);
    expect(configuration.systemCertificateParseFailureCount).toBe(0);
  });

  // 【補足】システムストアが空、証明書 API 自体が無い、ストア読込が例外、のいずれでもランタイム既定に任せ、
  // 理由（reason）をそれぞれ区別して返すことを確認する（ログで原因を追えるように）。
  it('uses runtime defaults when the system store is empty', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) =>
        source === 'default' ? ['bundled-ca'] : [],
      setDefaultCACertificates: vi.fn(),
    });

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.reason).toBe('system-store-empty');
  });

  it('uses runtime defaults when certificate APIs are unavailable', () => {
    const configuration = resolveCertificateTrust({});

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.reason).toBe('certificate-api-unavailable');
  });

  it('uses runtime defaults when reading the certificate store fails', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: () => {
        throw new Error('unavailable');
      },
    });

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.reason).toBe('certificate-store-read-failed');
  });

  // 【補足】第 2 引数 true（Bun ランタイム）の場合は、証明書選択を Bun のコンパイル時フラグに任せ、証明書 API を呼びもしない。
  it('leaves Bun certificate selection to its compiled runtime flags', () => {
    const getCACertificates = vi.fn();
    const configuration = resolveCertificateTrust(
      { getCACertificates },
      true,
    );

    expect(configuration.authorities).toBeUndefined();
    expect(configuration.reason).toBe('bun-runtime-default');
    expect(getCACertificates).not.toHaveBeenCalled();
  });
});

// 【補足】selectSystemRoots: 有効期限切れのルート（ここでは現在時刻を 200 年後に設定）は信頼せず無視することを確認する。
describe('selectSystemRoots', () => {
  it('omits an expired root instead of trusting it', () => {
    const selection = selectSystemRoots(
      [systemRoot],
      Date.now() + 200 * 365 * 24 * 60 * 60 * 1000,
    );

    expect(selection.roots).toEqual([]);
    expect(selection.ignoredCertificateCount).toBe(1);
  });
});
