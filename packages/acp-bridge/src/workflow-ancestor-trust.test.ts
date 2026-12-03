/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isWorkflowAncestorTrustResponse,
  parseWorkflowAncestorTrustRequest,
  WORKFLOW_ANCESTOR_TRUST_MAX_ANCESTORS,
  WORKFLOW_ANCESTOR_TRUST_MAX_PATH_BYTES,
  WORKFLOW_ANCESTOR_TRUST_MAX_PATH_CHARS,
} from './workflow-ancestor-trust.js';

// 【補足】このファイルの役割: workflow-ancestor-trust.ts が定義する「ワークフロー祖先ディレクトリ信頼確認」
// ACP 拡張メソッドのワイヤ（通信路上のデータ）検証関数をテストする。
// - parseWorkflowAncestorTrustRequest(): 子プロセス → 親（ブリッジ）のリクエストを検証・コピーする
// - isWorkflowAncestorTrustResponse(): 親 → 子のレスポンスの型ガード
// 別プロセスから届く信頼できない入力を扱うため、不正値・上限超過・穴あき配列などを fail-closed（undefined/false）で
// 弾くことを網羅的に確認する。受信側の本番呼び出し元は packages/acp-bridge/src/bridgeClient.ts の
// handleWorkflowAncestorTrust()、送信側は packages/cli/src/acp-integration/workflow-ancestor-trust.ts。

// 【補足】テスト共通の正しいリクエスト。path.resolve(path.sep, …) で OS に依らない絶対パス（例: /repo/app）を作り、
// その親ディレクトリ（/repo）を祖先として 1 件問い合わせる形。各テストはスプレッド構文 `{ ...request, x }` で一部だけ壊す。
const target = path.resolve(path.sep, 'repo', 'app');
const request = {
  v: 1,
  sessionId: 'session',
  canonicalTargetDir: target,
  ancestorDirs: [path.dirname(target)],
};

describe('workflow ancestor trust wire', () => {
  // 【補足】正しいリクエストは同値のオブジェクトとして返るが、ancestorDirs 配列は別インスタンス（防御的コピー）であること、
  // および祖先 0 件の空配列も有効であることを確認する。toEqual は値の比較、toBe は参照の同一性比較。
  it('copies a valid request and accepts an empty ancestor batch', () => {
    const parsed = parseWorkflowAncestorTrustRequest(request);
    expect(parsed).toEqual(request);
    expect(parsed?.ancestorDirs).not.toBe(request.ancestorDirs);
    expect(
      parseWorkflowAncestorTrustRequest({ ...request, ancestorDirs: [] }),
    ).toEqual({ ...request, ancestorDirs: [] });
  });

  // 【補足】it.each で不正リクエストを列挙して一括検証する（%# はテスト名に入るケース番号）。
  // null・配列・空オブジェクト、未知のバージョン、空白だけ／NUL 文字入りの sessionId、相対パスや NUL 入りのパス、
  // 配列でない ancestorDirs、undefined 要素、穴あき配列（new Array(1)）がすべて undefined（拒否）になること。
  it.each([
    null,
    [],
    {},
    { ...request, v: 2 },
    { ...request, sessionId: '' },
    { ...request, sessionId: '  ' },
    { ...request, sessionId: 'session\0other' },
    { ...request, canonicalTargetDir: 'relative/path' },
    { ...request, canonicalTargetDir: `${target}\0` },
    { ...request, ancestorDirs: 'not-an-array' },
    { ...request, ancestorDirs: [undefined] },
    { ...request, ancestorDirs: new Array(1) },
    { ...request, ancestorDirs: ['relative/path'] },
    { ...request, ancestorDirs: [`${target}\0`] },
  ])('rejects malformed request %#', (invalid) => {
    expect(parseWorkflowAncestorTrustRequest(invalid)).toBeUndefined();
  });

  // 【補足】穴あき配列の欠番をプロトタイプ経由で埋めても受け付けないことを確認する。
  // ancestors[0] を読むとプロトタイプの値（有効なパス）が返ってしまうが、実装は Object.hasOwn() で
  // 「自分自身のプロパティか」を確かめるので拒否される（プロトタイプ汚染による検証すり抜けの防止）。
  it('rejects inherited sparse elements', () => {
    const ancestors = new Array<string>(1);
    Object.setPrototypeOf(ancestors, { 0: path.dirname(target) });
    expect(
      parseWorkflowAncestorTrustRequest({
        ...request,
        ancestorDirs: ancestors,
      }),
    ).toBeUndefined();
  });

  // 【補足】祖先の個数がちょうど上限（MAX_ANCESTORS）なら受理、1 つ超えたら黙って切り詰めず全体を拒否することを確認する。
  // 切り詰めると trusted 配列との対応がずれるため、部分受理はしない設計。
  it('enforces the ancestor count without truncating a batch', () => {
    const ancestorDirs = Array<string>(
      WORKFLOW_ANCESTOR_TRUST_MAX_ANCESTORS,
    ).fill(path.dirname(target));
    expect(
      parseWorkflowAncestorTrustRequest({ ...request, ancestorDirs }),
    ).toBeDefined();
    ancestorDirs.push(path.dirname(target));
    expect(
      parseWorkflowAncestorTrustRequest({ ...request, ancestorDirs }),
    ).toBeUndefined();
  });

  // 【補足】区切り文字 + 上限文字数ぶんの 'a' で「上限 + 1 文字」のパスを作り、
  // canonicalTargetDir でも ancestorDirs の要素でも同じく拒否されることを確認する。
  it('enforces the per-path character bound', () => {
    const ancestor =
      path.sep + 'a'.repeat(WORKFLOW_ANCESTOR_TRUST_MAX_PATH_CHARS);
    expect(
      parseWorkflowAncestorTrustRequest({
        ...request,
        canonicalTargetDir: ancestor,
      }),
    ).toBeUndefined();
    expect(
      parseWorkflowAncestorTrustRequest({
        ...request,
        ancestorDirs: [ancestor],
      }),
    ).toBeUndefined();
  });

  // 【補足】合計サイズの上限が「文字数」でなく UTF-8 のバイト数で、しかも対象ディレクトリ（canonicalTargetDir）も
  // 合計に含めて数えることを確認する。'界' は UTF-8 で 3 バイトなので、文字数では上限内でもバイト数では超えうる。
  // 1) 上限に収まる最大個数 count ならば受理、2) 1 個足すと拒否、3) 同じ count 個でも target を長いパスにすると
  // target 分が加算されて拒否、の 3 段階で境界を確かめる。
  it('measures the aggregate bound in UTF-8 bytes including the target', () => {
    const ancestor = path.sep + '界'.repeat(10_000);
    const count = Math.floor(
      WORKFLOW_ANCESTOR_TRUST_MAX_PATH_BYTES /
        Buffer.byteLength(ancestor, 'utf8'),
    );
    const ancestorDirs = Array<string>(count).fill(ancestor);
    expect(
      parseWorkflowAncestorTrustRequest({ ...request, ancestorDirs }),
    ).toBeDefined();
    ancestorDirs.push(ancestor);
    expect(
      parseWorkflowAncestorTrustRequest({ ...request, ancestorDirs }),
    ).toBeUndefined();
    expect(
      parseWorkflowAncestorTrustRequest({
        ...request,
        canonicalTargetDir: ancestor,
        ancestorDirs: ancestorDirs.slice(0, count),
      }),
    ).toBeUndefined();
  });

  // 【補足】レスポンス側の不正値（第 2 引数 1 = 問い合わせた祖先数）。未知バージョン、配列でない trusted、
  // 長さ不一致（0 件・2 件）、boolean 以外の要素（数値・文字列）、穴あき配列がすべて false になること。
  it.each([
    null,
    { v: 2, trusted: [true] },
    { v: 1, trusted: true },
    { v: 1, trusted: [] },
    { v: 1, trusted: [true, false] },
    { v: 1, trusted: [1] },
    { v: 1, trusted: ['true'] },
    { v: 1, trusted: new Array(1) },
  ])('rejects malformed response %#', (response) => {
    expect(isWorkflowAncestorTrustResponse(response, 1)).toBe(false);
  });

  // 【補足】長さが期待値と完全一致し、欠番のない boolean 配列なら true。祖先 0 件なら空配列も有効。
  it('accepts exact dense boolean responses', () => {
    expect(isWorkflowAncestorTrustResponse({ v: 1, trusted: [false] }, 1)).toBe(
      true,
    );
    expect(isWorkflowAncestorTrustResponse({ v: 1, trusted: [] }, 0)).toBe(
      true,
    );
  });
});
