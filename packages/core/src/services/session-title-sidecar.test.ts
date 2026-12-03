/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  moveSessionTitleSidecar,
  readSessionTitleSidecar,
  removeSessionTitleSidecar,
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';

// 【補足】このファイルの役割: session-title-sidecar.ts の単体テスト。
// 「タイトルサイドカー」はトランスクリプト `<sessionId>.jsonl` の隣に置く `<sessionId>.title.json` で、
// セッション一覧が .jsonl 全体を読まずに表示名を出すために使う（sessionService.ts / chatRecordingService.ts が利用）。
// ここでは書き込み→読み込みの往復、不正データの拒否、壊れたファイルの扱い、移動と削除を確認する。
// 実ファイルシステムの一時ディレクトリを使う（モックなし）。
describe('session title sidecar', () => {
  let dir: string;
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'qwen-title-sidecar-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】前後の空白がトリムされて保存されること、version: 1 と source が記録されること、
  // read で同じ値が復元できることを確認する。中国語の名前を使うのは非 ASCII 文字が壊れないことの確認も兼ねる。
  it('round-trips a display name with its source', () => {
    const filePath = sessionTitleSidecarPath(dir, sessionId);
    expect(
      writeSessionTitleSidecar(filePath, '  CI 验证与复验  ', 'manual'),
    ).toBe(true);

    const stored = JSON.parse(readFileSync(filePath, 'utf8'));
    expect(stored).toMatchObject({
      version: 1,
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
    expect(readSessionTitleSidecar(filePath)).toMatchObject({
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
  });

  // 【補足】空白だけの名前は書き込まない（戻り値 false）。読み込み側も、未知の source、
  // 未対応の version、version 欠落、オブジェクトでない JSON を undefined として扱う（不正な値を一覧に出さない）。
  it('rejects empty names and unknown sources', () => {
    const filePath = sessionTitleSidecarPath(dir, sessionId);
    expect(writeSessionTitleSidecar(filePath, '   ', 'prompt')).toBe(false);

    for (const record of [
      { version: 1, displayName: 'x', source: 'other' },
      { version: 2, displayName: 'x', source: 'manual' },
      { displayName: 'x', source: 'manual' },
      'not an object',
    ]) {
      writeFileSync(filePath, JSON.stringify(record));
      expect(readSessionTitleSidecar(filePath)).toBeUndefined();
    }
  });

  // 【補足】途中で切れた JSON（書き込み中のクラッシュ等を想定）でも例外を投げず「サイドカーなし」と同じに扱う。
  // 一覧表示が 1 つの壊れたファイルで失敗しないようにするため。
  it('treats a broken sidecar as absent', () => {
    const filePath = sessionTitleSidecarPath(dir, sessionId);
    writeFileSync(filePath, '{"version":1,"displayName":');
    expect(readSessionTitleSidecar(filePath)).toBeUndefined();
  });

  // 【補足】セッションのアーカイブ（chats → chats/archive への移動）時にサイドカーも一緒に移動し、
  // セッション削除時にサイドカーも消えることを確認する。移動先ディレクトリは呼び出し側が事前に作る前提。
  it('moves the sidecar and removes it with the session', () => {
    const from = sessionTitleSidecarPath(path.join(dir, 'chats'), sessionId);
    const toDir = path.join(dir, 'chats', 'archive');
    const to = sessionTitleSidecarPath(toDir, sessionId);
    writeSessionTitleSidecar(from, 'kept', 'prompt');
    mkdirSync(toDir, { recursive: true });

    moveSessionTitleSidecar(from, to);
    expect(readSessionTitleSidecar(from)).toBeUndefined();
    expect(readSessionTitleSidecar(to)?.displayName).toBe('kept');

    removeSessionTitleSidecar(to);
    expect(readSessionTitleSidecar(to)).toBeUndefined();
  });
});
