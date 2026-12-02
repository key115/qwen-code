/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { Override } from './override.js';

// 【補足】このファイルの役割: override.ts の Override クラス（拡張機能をディレクトリ単位で有効/無効にする
// 上書きルール）の単体テスト。ルール文字列の書式は次のとおり:
//   "/path/to/dir/"   → そのディレクトリのみ（includeSubdirs=false）
//   "/path/to/dir/*"  → 配下のサブディレクトリも含む（includeSubdirs=true）
//   "!..."            → 先頭 `!` は無効化ルール（isDisable=true）
// fromInput() はユーザー入力から、fromFileRule() は保存済み文字列から Override を作る。
// 本番では extension-store.ts / extensionManager.ts がこれらを使ってルールを読み書き・照合する。

describe('Override', () => {
  // 【補足】fromInput(): パスが末尾 `/` 付きに正規化され、第 2 引数がそのまま includeSubdirs になることを確認する。
  it('should create an override from input', () => {
    const override = Override.fromInput('/path/to/dir', true);
    expect(override.baseRule).toBe(`/path/to/dir/`);
    expect(override.isDisable).toBe(false);
    expect(override.includeSubdirs).toBe(true);
  });

  // 【補足】入力の先頭 `!` が取り除かれて isDisable=true になることを確認する。
  it('should create a disable override from input', () => {
    const override = Override.fromInput('!/path/to/dir', false);
    expect(override.baseRule).toBe(`/path/to/dir/`);
    expect(override.isDisable).toBe(true);
    expect(override.includeSubdirs).toBe(false);
  });

  // 【補足】fromFileRule(): 保存済み文字列は正規化せずそのまま baseRule に使われる（末尾 `/` を補わない）ことを確認する。
  it('should create an override from a file rule', () => {
    const override = Override.fromFileRule('/path/to/dir');
    expect(override.baseRule).toBe('/path/to/dir');
    expect(override.isDisable).toBe(false);
    expect(override.includeSubdirs).toBe(false);
  });

  // 【補足】保存済み文字列の先頭 `!` から isDisable=true が復元されることを確認する。
  it('should create a disable override from a file rule', () => {
    const override = Override.fromFileRule('!/path/to/dir/');
    expect(override.isDisable).toBe(true);
    expect(override.baseRule).toBe('/path/to/dir/');
    expect(override.includeSubdirs).toBe(false);
  });

  // 【補足】保存済み文字列の末尾 `*` が取り除かれ、includeSubdirs=true として復元されることを確認する。
  it('should create an override with subdirs from a file rule', () => {
    const override = Override.fromFileRule('/path/to/dir/*');
    expect(override.baseRule).toBe('/path/to/dir/');
    expect(override.isDisable).toBe(false);
    expect(override.includeSubdirs).toBe(true);
  });

  // 【補足】conflictsWith(): 同じパスでサブディレクトリ適用の有無が異なるルールは「衝突」と判定されること。
  it('should correctly identify conflicting overrides', () => {
    const override1 = Override.fromInput('/path/to/dir', true);
    const override2 = Override.fromInput('/path/to/dir', false);
    expect(override1.conflictsWith(override2)).toBe(true);
  });

  // 【補足】パスが異なれば衝突しない。
  it('should correctly identify non-conflicting overrides', () => {
    const override1 = Override.fromInput('/path/to/dir', true);
    const override2 = Override.fromInput('/path/to/another/dir', true);
    expect(override1.conflictsWith(override2)).toBe(false);
  });

  // 【補足】isEqualTo(): パス・無効化フラグ・サブディレクトリ適用がすべて一致すれば等しい（Java の equals 相当）。
  it('should correctly identify equal overrides', () => {
    const override1 = Override.fromInput('/path/to/dir', true);
    const override2 = Override.fromInput('/path/to/dir', true);
    expect(override1.isEqualTo(override2)).toBe(true);
  });

  // 【補足】有効/無効だけが異なる場合は等しくない。
  it('should correctly identify unequal overrides', () => {
    const override1 = Override.fromInput('/path/to/dir', true);
    const override2 = Override.fromInput('!/path/to/dir', true);
    expect(override1.isEqualTo(override2)).toBe(false);
  });

  // 【補足】asRegex(): サブディレクトリ適用ルールの正規表現が、そのディレクトリ自身と配下に一致し、
  // 無関係なパスには一致しないことを確認する（実際のパス照合 matchesPath() の基礎）。
  it('should generate the correct regex', () => {
    const override = Override.fromInput('/path/to/dir', true);
    const regex = override.asRegex();
    expect(regex.test('/path/to/dir/')).toBe(true);
    expect(regex.test('/path/to/dir/subdir')).toBe(true);
    expect(regex.test('/path/to/another/dir')).toBe(false);
  });

  // 【補足】isChildOf(): 親がサブディレクトリ適用ルールで、子のパスがその範囲内なら子と判定されること。
  it('should correctly identify child overrides', () => {
    const parent = Override.fromInput('/path/to/dir', true);
    const child = Override.fromInput('/path/to/dir/subdir', false);
    expect(child.isChildOf(parent)).toBe(true);
  });

  // 【補足】入力に `*` を含めた場合でも親子判定が成立することを確認する。
  it('should correctly identify child overrides with glob', () => {
    const parent = Override.fromInput('/path/to/dir/*', true);
    const child = Override.fromInput('/path/to/dir/subdir', false);
    expect(child.isChildOf(parent)).toBe(true);
  });

  // 【補足】範囲外のパスは子と判定されない。
  it('should correctly identify non-child overrides', () => {
    const parent = Override.fromInput('/path/to/dir', true);
    const other = Override.fromInput('/path/to/another/dir', false);
    expect(other.isChildOf(parent)).toBe(false);
  });

  // 【補足】output(): 保存用文字列への変換。サブディレクトリ適用なら末尾に `*` が付く（fromFileRule() の逆変換）。
  it('should generate the correct output string', () => {
    const override = Override.fromInput('/path/to/dir', true);
    expect(override.output()).toBe(`/path/to/dir/*`);
  });

  // 【補足】無効化ルールは先頭に `!` が付き、サブディレクトリ非適用なら末尾 `*` は付かない。
  it('should generate the correct output string for a disable override', () => {
    const override = Override.fromInput('!/path/to/dir', false);
    expect(override.output()).toBe(`!/path/to/dir/`);
  });

  // 【補足】【注意: 実装との差異】テスト名は「パスを無効化する」だが、実際には直前のテストと同じく output() の
  // 文字列だけを検証しており、matchesPath() などによるパス判定は行っていない。
  it('should disable a path based on a disable override rule', () => {
    const override = Override.fromInput('!/path/to/dir', false);
    expect(override.output()).toBe(`!/path/to/dir/`);
  });
});
