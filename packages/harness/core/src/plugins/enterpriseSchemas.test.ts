/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MarketplaceNameSchema,
  PluginInstallationEntrySchema,
} from './schemas.js';

// 【補足】このファイルの役割: schemas.ts にある Zod スキーマ（実行時に値の形を検証する仕組み。
// Java の Bean Validation に近い）のうち、企業向け（enterprise）機能に関わる部分のテスト。
//   1. MarketplaceNameSchema: ユーザーが 'qoder-enterprise-*' / 'qoderwork-enterprise-*' という
//      マーケットプレイス名を使えないようにする（企業管理用の予約名をなりすましで使われるのを防ぐ）。
//   2. PluginInstallationEntrySchema: インストール記録に企業向けの追加フィールド（orgId、userVisible など）を
//      持てること、かつ無くても受け付けること。
// safeParse() は例外を投げずに { success, data | error } を返す検証メソッド。

// 【補足】予約済み接頭辞の保護。大文字小文字を区別せずに拒否し、似ているが異なる名前は通すこと。
describe('MarketplaceNameSchema — qoder-enterprise-* prefix protection', () => {
  it('rejects exact prefix with org id', () => {
    const result = MarketplaceNameSchema.safeParse('qoder-enterprise-acme');
    expect(result.success).toBe(false);
    if (!result.success) {
      const msg = result.error.issues
        .map((i) => i.message)
        .join(' | ');
      expect(msg).toMatch(/qoder-enterprise/);
    }
  });

  it('rejects mixed-case variant (case-insensitive)', () => {
    const result = MarketplaceNameSchema.safeParse('Qoder-Enterprise-Acme');
    expect(result.success).toBe(false);
  });

  it('rejects bare prefix without trailing org id', () => {
    // "qoder-enterprise-" is invalid because of the dangling dash but the
    // refine still adds protection in case the user supplies it
    //
    // 日本語
    // "qoder-enterprise-" は末尾のハイフンのせいでもともと不正だが、ユーザーがこれを指定した場合に備えて
    // refine（Zod の追加検証）でも保護している。
    const result = MarketplaceNameSchema.safeParse('qoder-enterprise-');
    expect(result.success).toBe(false);
  });

  it('accepts a similar-but-different name', () => {
    const result = MarketplaceNameSchema.safeParse('qoder-enterpris-acme');
    expect(result.success).toBe(true);
  });

  it('accepts a normal marketplace name', () => {
    const result = MarketplaceNameSchema.safeParse('my-team-marketplace');
    expect(result.success).toBe(true);
  });

  it('rejects qoderwork-enterprise-* prefix too', () => {
    const result = MarketplaceNameSchema.safeParse('qoderwork-enterprise-acme');
    expect(result.success).toBe(false);
  });

  it('rejects mixed-case qoderwork variant', () => {
    const result = MarketplaceNameSchema.safeParse('Qoderwork-Enterprise-X');
    expect(result.success).toBe(false);
  });

  it('accepts a name only starting with "qoderwork" but no enterprise', () => {
    const result = MarketplaceNameSchema.safeParse('qoderwork-tools');
    expect(result.success).toBe(true);
  });
});

// 【補足】インストール記録（installed_plugins の各エントリ）の企業向けフィールドの検証。
// scope: 'managed' は組織が配布・管理するプラグイン、'user' はユーザー自身がインストールしたもの。
describe('PluginInstallationEntrySchema — enterprise fields', () => {
  it('accepts a managed entry with all enterprise fields populated', () => {
    const entry = {
      scope: 'managed' as const,
      installPath: '/tmp/foo',
      version: '1.0.0',
      orgId: 'org-1',
      displayName: 'My Enterprise Plugin',
      userVisible: false,
      userCanDisable: false,
      fileHash: 'sha256:abc',
      fileSize: 1234,
    };
    const result = PluginInstallationEntrySchema.safeParse(entry);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.orgId).toBe('org-1');
      expect(result.data.userVisible).toBe(false);
      expect(result.data.userCanDisable).toBe(false);
      expect(result.data.fileHash).toBe('sha256:abc');
    }
  });

  it('accepts a normal user entry without enterprise fields', () => {
    const entry = {
      scope: 'user' as const,
      installPath: '/tmp/foo',
      version: '1.0.0',
    };
    const result = PluginInstallationEntrySchema.safeParse(entry);
    expect(result.success).toBe(true);
  });

  it('accepts a managed entry without enterprise metadata (lenient)', () => {
    // Schema does not REQUIRE enterprise fields on managed scope — they are
    // populated by the sync layer and may legitimately be missing on read of
    // a corrupted/older entry.
    //
    // 日本語
    // スキーマは managed スコープでも企業向けフィールドを「必須」にはしない — これらは同期層が埋めるもので、
    // 壊れたエントリや古いエントリを読む場合には欠けていても正当である。
    const entry = {
      scope: 'managed' as const,
      installPath: '/tmp/foo',
    };
    const result = PluginInstallationEntrySchema.safeParse(entry);
    expect(result.success).toBe(true);
  });
});
