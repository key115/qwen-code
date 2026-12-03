/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: createSessionManager()（session-manager-factory.ts）のスモークテスト。
// 既定構成（FileSystemSessionReader + transcript ストア）の StandardSessionManager が組み立てられ、
// SessionManager インターフェースの主要メソッドを備えていることだけを確認する（動作の詳細は
// domain/impl/manager/standard-session-manager.test.ts が担当）。
import { describe, expect, it } from 'vitest';
import { createSessionManager } from './session-manager-factory.js';

describe('createSessionManager', () => {
  it('returns a SessionManager with required lifecycle methods', () => {
    const manager = createSessionManager();

    expect(typeof manager.create).toBe('function');
    expect(typeof manager.loadLatest).toBe('function');
    expect(typeof manager.loadById).toBe('function');
    expect(typeof manager.loadByIndex).toBe('function');
    expect(typeof manager.loadByIdOrIndex).toBe('function');
    expect(typeof manager.loadByStamp).toBe('function');
    expect(typeof manager.delete).toBe('function');
    expect(typeof manager.list).toBe('function');
  });
});
