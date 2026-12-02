/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ExtensionPreferencesStore } from './extensionPreferences.js';

// 【補足】このファイルの役割: extensionPreferences.ts の ExtensionPreferencesStore の
// ユニットテスト。このストアは拡張機能ごとのユーザー設定（お気に入り favorites、
// インストールスコープの意図 scopes、拡張内で個別に無効化した MCP サーバー
// disabledMcpServers）を 1 つの JSON ファイルに保存する。
// 主な利用元は packages/core/src/extension/extensionManager.ts（お気に入り・スコープ・
// MCP サーバー無効化の API）で、Config.isMcpServerDisabled からも参照される。
// モックではなく実際の一時ディレクトリ（os.tmpdir() 配下）に読み書きして、
// 永続化・破損ファイル隔離（quarantine）・一時的な読み取りエラー時の挙動を検証する。

describe('ExtensionPreferencesStore', () => {
  let tmpDir: string;
  let filePath: string;
  let store: ExtensionPreferencesStore;

  // 【補足】テストごとに新しい一時ディレクトリを作り、存在しない 'nested' サブディレクトリ
  // 配下をファイルパスにする（書き込み時に親ディレクトリが自動作成されることも暗に検証）。
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-prefs-'));
    filePath = path.join(tmpDir, 'nested', 'extension-preferences.json');
    store = new ExtensionPreferencesStore(filePath);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】ファイル未作成（ENOENT）なら例外にせず空のデフォルト値を返すことを検証する。
  it('returns empty defaults when the file does not exist', () => {
    expect(store.getFavorites()).toEqual([]);
    expect(store.getScopes()).toEqual({});
    expect(store.isFavorite('foo')).toBe(false);
    expect(store.getScope('foo')).toBeUndefined();
  });

  // 【補足】toggleFavorite() が新しい状態（true/false）を返し、ファイルに永続化されて
  // 別インスタンスからも見えることを検証する。
  it('toggles favorites on and off and persists them', () => {
    expect(store.toggleFavorite('alpha')).toBe(true);
    expect(store.isFavorite('alpha')).toBe(true);
    expect(store.getFavorites()).toEqual(['alpha']);

    // A fresh store reading the same file sees the persisted state.
    // 同じファイルを読む新しいストアからも、永続化された状態が見える。
    const reopened = new ExtensionPreferencesStore(filePath);
    expect(reopened.isFavorite('alpha')).toBe(true);

    expect(store.toggleFavorite('alpha')).toBe(false);
    expect(store.isFavorite('alpha')).toBe(false);
    expect(store.getFavorites()).toEqual([]);
  });

  // 【補足】拡張ごとのスコープ意図（'user' = グローバル / 'project' = ワークスペース限定）
  // を記録・取得できることを検証する。
  it('records and reads per-extension scope intent', () => {
    store.setScope('alpha', 'project');
    store.setScope('beta', 'user');
    expect(store.getScope('alpha')).toBe('project');
    expect(store.getScope('beta')).toBe('user');
    expect(store.getScopes()).toEqual({ alpha: 'project', beta: 'user' });
  });

  // 【補足】手で編集されたファイル等に不正なスコープ値（'bogus'）があっても、
  // 読み込み時の型ガード（isExtensionScope）で捨てられることを検証する。
  it('drops unknown scope values when reading persisted preferences', () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        favorites: [],
        scopes: { alpha: 'project', beta: 'user', gamma: 'bogus' },
      }),
    );
    expect(store.getScope('alpha')).toBe('project');
    expect(store.getScope('beta')).toBe('user');
    expect(store.getScope('gamma')).toBeUndefined();
    expect(store.getScopes()).toEqual({ alpha: 'project', beta: 'user' });
  });

  // 【補足】clear() が指定拡張のお気に入り・スコープ・MCP 無効化をまとめて消し、
  // 他の拡張の設定には触れないことを検証する（拡張のアンインストール時に使われる想定）。
  it('clears all preference state for an extension', () => {
    store.toggleFavorite('alpha');
    store.setScope('alpha', 'user');
    store.setMcpServerDisabled('alpha', 'srv', true);
    store.toggleFavorite('beta');

    store.clear('alpha');

    expect(store.isFavorite('alpha')).toBe(false);
    expect(store.getScope('alpha')).toBeUndefined();
    expect(store.getDisabledMcpServers('alpha')).toEqual([]);
    // Unrelated entries are untouched.
    // 無関係なエントリーはそのまま残る。
    expect(store.isFavorite('beta')).toBe(true);
  });

  // 【補足】拡張内の MCP サーバーを個別に無効化/再有効化でき、拡張名で名前空間が
  // 分かれていること、最後の 1 件を外すと拡張のキー自体が消えることを検証する。
  it('records per-extension disabled MCP servers and persists them', () => {
    store.setMcpServerDisabled('alpha', 'srv-a', true);
    store.setMcpServerDisabled('alpha', 'srv-b', true);
    store.setMcpServerDisabled('beta', 'srv-a', true);

    expect(store.getDisabledMcpServers('alpha')).toEqual(['srv-a', 'srv-b']);
    // Namespaced: beta's same-named entry is independent of alpha's.
    // 名前空間で分離: beta の同名エントリーは alpha のものと独立している。
    expect(store.getDisabledMcpServers('beta')).toEqual(['srv-a']);

    const reopened = new ExtensionPreferencesStore(filePath);
    expect(reopened.getDisabledMcpServers('alpha')).toEqual(['srv-a', 'srv-b']);

    store.setMcpServerDisabled('alpha', 'srv-a', false);
    expect(store.getDisabledMcpServers('alpha')).toEqual(['srv-b']);
    // Removing the last entry drops the extension key entirely.
    // 最後のエントリーを外すと、その拡張のキーごと削除される。
    store.setMcpServerDisabled('alpha', 'srv-b', false);
    expect(store.getDisabledMcpServers('alpha')).toEqual([]);
    expect(store.read().disabledMcpServers['alpha']).toBeUndefined();
  });

  // 【補足】disabledMcpServers に文字列以外（42）や配列以外（'oops'）が混じっていても、
  // 文字列だけを残して安全に読み込むことを検証する。
  it('drops malformed disabledMcpServers values when reading', () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        favorites: [],
        scopes: {},
        disabledMcpServers: { alpha: ['ok', 42], beta: 'oops' },
      }),
    );
    expect(store.getDisabledMcpServers('alpha')).toEqual(['ok']);
    expect(store.getDisabledMcpServers('beta')).toEqual([]);
  });

  it('does not leak favorites between fresh stores via a shared default array', () => {
    // Toggling a favorite on a store whose file does not exist must not
    // mutate a shared module-level default, polluting other instances.
    // ファイルが存在しないストアでお気に入りを切り替えても、モジュール共通のデフォルト配列を
    // 書き換えて他のインスタンスを汚染してはならない。
    // 【補足】実装側の emptyPreferences() が毎回新しいオブジェクト/配列を返すことで防いでいる
    // （共有の定数配列を返すと、Java で static な List を返して外部から add されるのと同じ事故になる）。
    const otherFile = path.join(tmpDir, 'other', 'extension-preferences.json');
    const a = new ExtensionPreferencesStore(filePath);
    const b = new ExtensionPreferencesStore(otherFile);
    a.toggleFavorite('alpha');
    expect(b.getFavorites()).toEqual([]);
  });

  // 【補足】JSON として壊れたファイルでもデフォルト値で動作を続け、その後の書き込みも
  // 成功することを検証する。
  it('recovers from a corrupted preferences file', () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{ not valid json');
    expect(store.getFavorites()).toEqual([]);
    expect(store.getScopes()).toEqual({});
    // And can still write afterwards.
    // その後も書き込みができる。
    expect(store.toggleFavorite('alpha')).toBe(true);
    expect(store.isFavorite('alpha')).toBe(true);
  });

  // 【補足】JSON パース失敗時は元ファイルを <path>.corrupted へ退避（quarantine）し、
  // stderr に警告を出すことを検証する。stderr への出力はスパイで握りつぶしている。
  it('quarantines a corrupt file (parse error) to a .corrupted sibling', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{ not valid json');

    expect(store.getFavorites()).toEqual([]);

    // The unparseable file is moved aside so the next write can't clobber it.
    // パースできないファイルは脇へ移され、次の書き込みで上書きされて失われないようにする。
    expect(fs.existsSync(`${filePath}.corrupted`)).toBe(true);
    expect(fs.readFileSync(`${filePath}.corrupted`, 'utf-8')).toBe(
      '{ not valid json',
    );
    expect(stderr).toHaveBeenCalled();
    stderr.mockRestore();
  });

  // 【補足】一時的な読み取りエラー（ここでは EISDIR）では、中身が正しい可能性があるため
  // 退避せず、stderr への警告だけ出すことを検証する。
  it('does NOT quarantine on a transient read error, but warns on stderr', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    // A path that exists but momentarily can't be read as a file (here a
    // directory → EISDIR; same class as EACCES/EMFILE) must NOT be moved aside:
    // only a genuine JSON parse failure quarantines. statSync succeeds, then
    // readFileSync throws the transient error → outer catch returns defaults.
    //
    // 日本語
    // 存在はするが一時的にファイルとして読めないパス（ここではディレクトリ → EISDIR。
    // EACCES/EMFILE と同じ種類のエラー）は脇へ移してはならない。退避するのは本当に
    // JSON パースに失敗した場合だけ。statSync は成功し、その後 readFileSync が一時的な
    // エラーを投げる → 外側の catch がデフォルト値を返す。
    fs.mkdirSync(filePath, { recursive: true });

    expect(store.getFavorites()).toEqual([]);

    // Not quarantined, and the path is left untouched for the next read.
    // 退避されず、パスは次回の読み取りのためにそのまま残される。
    expect(fs.existsSync(`${filePath}.corrupted`)).toBe(false);
    expect(fs.existsSync(filePath)).toBe(true);
    expect(stderr).toHaveBeenCalled();
    stderr.mockRestore();
  });
});
