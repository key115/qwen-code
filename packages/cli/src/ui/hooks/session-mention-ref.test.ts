/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-mention-ref.ts（`@session:<UUID またはタイトル>` 形式の
// セッション参照を解析・生成するユーティリティ）の単体テスト。
// 本体は ui/hooks/atCommandProcessor.ts が `@` 付き入力を処理するときに parseSessionRef を呼ぶ。
// ここでは「UUID なら id、それ以外は title として解析されるか」「OS ごとのエスケープ解除が
// 二重に行われないか」「空・非セッショントークンで null になるか」を確認する。

import { describe, it, expect, vi } from 'vitest';
import {
  parseSessionRef,
  buildSessionRef,
  isSessionId,
  SESSION_MENTION_PREFIX,
} from './session-mention-ref.js';

// 【補足】UUID_RE（8-4-4-4-12 桁の 16 進数）に一致するサンプル UUID。
const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

describe('sessionMentionRef', () => {
  // 【補足】`session:` で始まらない通常のファイルパスや他の拡張参照（ext:）は対象外で null を返すこと。
  // null になることで atCommandProcessor はファイル参照など別の処理経路に進める。
  it('returns null for non-session tokens', () => {
    expect(parseSessionRef('file.txt')).toBeNull();
    expect(parseSessionRef('ext:foo')).toBeNull();
  });

  // 【補足】プレフィックス後の部分が UUID 形式なら「セッション ID 指定」として { id } を返すこと。
  it('parses a UUID remainder as an id', () => {
    expect(parseSessionRef(`${SESSION_MENTION_PREFIX}${UUID}`)).toEqual({
      id: UUID,
    });
  });

  // 【補足】UUID 形式でない文字列（空白を含んでもよい）は「セッションタイトル指定」として { title } を返すこと。
  it('parses a non-UUID remainder as a title', () => {
    expect(parseSessionRef('session:Fix auth bug')).toEqual({
      title: 'Fix auth bug',
    });
  });

  // 【補足】コマンドパーサー（parseAllAtCommands）がすでに正規化したタイトルを、そのまま変えずに返すこと。
  it('preserves the already-normalized title passed by the command parser', () => {
    expect(parseSessionRef('session:My Chat')).toEqual({ title: 'My Chat' });
  });

  // 【補足】Windows ではパーサーがバックスラッシュ（パス区切り）を残すため、parseSessionRef 自身が
  // シェル特殊文字のエスケープ（実際の文字列 `a\&b` → `a&b`）を 1 回だけ解除する必要がある。
  // vi.spyOn(process, 'platform', 'get') で getter をモックし、Linux 上でも Windows を装って検証する。
  // try/finally で mockRestore するのは、他のテストに偽の platform が漏れないようにするため。
  it('unescapes Windows session titles exactly once', () => {
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    try {
      expect(parseSessionRef('session:a\\&b')).toEqual({ title: 'a&b' });
    } finally {
      platformSpy.mockRestore();
    }
  });

  // 【補足】POSIX（Linux/macOS）ではパーサー側でアンエスケープ済みなので、ここで再度解除しないこと。
  // 二重に解除すると、ユーザーが意図して入力したバックスラッシュが消えてタイトルが一致しなくなる。
  it('does not unescape an already-normalized POSIX title again', () => {
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('linux');
    try {
      expect(parseSessionRef('session:a\\&b')).toEqual({ title: 'a\\&b' });
    } finally {
      platformSpy.mockRestore();
    }
  });

  // 【補足】`session:` だけ（中身が空）は参照として不完全なので null を返すこと。
  it('treats an empty remainder as null (lone prefix)', () => {
    expect(parseSessionRef('session:')).toBeNull();
  });

  // 【補足】buildSessionRef は先頭に `@` を付けない形を返す（`@` は呼び出し側＝補完処理が付与する）。
  it('builds a ref without a leading @', () => {
    expect(buildSessionRef(UUID)).toBe(`session:${UUID}`);
  });

  // 【補足】isSessionId が UUID 形式の判定を正しく行うこと（id / title の振り分けの根拠になる）。
  it('recognizes UUIDs', () => {
    expect(isSessionId(UUID)).toBe(true);
    expect(isSessionId('not-a-uuid')).toBe(false);
  });
});
