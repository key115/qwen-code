/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-branch-sidecar.ts（チェックポイントから分岐したセッションの
// 分岐元コミット baseCommit を `<sessionId>.branch.json` に保存するサイドカー）の単体テスト。
// 実ファイルシステム上の一時ディレクトリ（mkdtempSync）を使い、モックは使わない。
// 検証する観点:
//   1. 書いた値をそのまま読み戻せるか（round-trip）
//   2. 空・欠落・壊れた JSON・version 違いを「分岐情報なし（undefined）」として安全に扱うか
//   3. アーカイブ時の移動・削除がベストエフォート（失敗しても例外を投げない）か
// 本体は sessionService.ts（アーカイブ・削除）や cli の session-restore.ts（復元時の再適用）から使われる。
import {
  existsSync,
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
  moveSessionBranchSidecar,
  readSessionBranchSidecar,
  removeSessionBranchSidecar,
  sessionBranchSidecarPath,
  writeSessionBranchSidecar,
} from './session-branch-sidecar.js';

// 【補足】sessionId は実運用と同じ UUID 形式、baseCommit は 40 桁の SHA-1 風文字列（'a' x 40）を使う。
describe('session branch sidecar', () => {
  let dir: string;
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';
  const baseCommit = 'a'.repeat(40);

  // 【補足】各テストごとに独立した一時ディレクトリを作り、afterEach で丸ごと削除する。
  // テスト間でファイルが残って結果に影響しないようにするため（JUnit の @TempDir に相当）。
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'qwen-branch-sidecar-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】前後に空白を付けた baseCommit を書き込み、保存時に trim されることと、
  // ファイル上の JSON 形式（version: 1）と読込結果が一致することを確認する。
  it('round-trips the recorded branch point', () => {
    const filePath = sessionBranchSidecarPath(dir, sessionId);
    expect(writeSessionBranchSidecar(filePath, `  ${baseCommit}  `)).toBe(true);
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      version: 1,
      baseCommit,
    });
    expect(readSessionBranchSidecar(filePath)).toEqual({
      version: 1,
      baseCommit,
    });
  });

  // 【補足】空白だけの baseCommit は書き込み自体を拒否（false を返しファイルも作らない）し、
  // 存在しないファイルの読込は例外ではなく undefined になることを確認する。
  it('rejects an empty base commit and a missing or malformed file', () => {
    const filePath = sessionBranchSidecarPath(dir, sessionId);
    expect(writeSessionBranchSidecar(filePath, '   ')).toBe(false);
    expect(readSessionBranchSidecar(filePath)).toBeUndefined();
    expect(
      readSessionBranchSidecar(path.join(dir, 'absent.branch.json')),
    ).toBeUndefined();
  });

  // 【補足】手で壊れたファイルを書き、読込側の検証（JSON 構文・version===1・baseCommit 必須）が
  // すべて undefined に倒れることを確認する。将来フォーマットが変わった場合（version: 2）に
  // 古いコードが誤って解釈しないための保証でもある。
  it('rejects malformed JSON, a wrong version, and a missing base commit', () => {
    const filePath = sessionBranchSidecarPath(dir, sessionId);
    writeFileSync(filePath, '{not json', 'utf8');
    expect(readSessionBranchSidecar(filePath)).toBeUndefined();
    writeFileSync(filePath, JSON.stringify({ version: 2, baseCommit }), 'utf8');
    expect(readSessionBranchSidecar(filePath)).toBeUndefined();
    writeFileSync(filePath, JSON.stringify({ version: 1 }), 'utf8');
    expect(readSessionBranchSidecar(filePath)).toBeUndefined();
  });

  // 【補足】セッションのアーカイブ（archived/ への移動）でサイドカーも一緒に動くこと、
  // および移動元が無い場合や二重削除でも例外を投げないこと（ベストエフォート）を確認する。
  it('moves across archive states and removes best-effort', () => {
    const from = sessionBranchSidecarPath(dir, sessionId);
    const archivedDir = path.join(dir, 'archived');
    mkdirSync(archivedDir, { recursive: true });
    const to = sessionBranchSidecarPath(archivedDir, sessionId);
    writeSessionBranchSidecar(from, baseCommit);
    moveSessionBranchSidecar(from, to);
    expect(existsSync(from)).toBe(false);
    expect(readSessionBranchSidecar(to)).toEqual({ version: 1, baseCommit });
    // A missing source is a no-op, not a throw.
    // 移動元が無い場合は何もしない（例外は投げない）。
    moveSessionBranchSidecar(from, to);
    removeSessionBranchSidecar(to);
    expect(existsSync(to)).toBe(false);
    // 【補足】既に削除済みのファイルをもう一度削除しても例外にならないことの確認。
    removeSessionBranchSidecar(to);
  });
});
