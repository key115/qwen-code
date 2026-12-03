/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { buildSessionPathname, parseSessionId } from './sessionPath';

// 【補足】このファイルの役割: utils/sessionPath.ts のテスト。
// Web Shell の URL パスは「<ベースパス>/session/<セッション ID>」の形で、開いているセッションを表す
// （ブックマークやリロードで同じセッションに戻れるようにするため）。
// - buildSessionPathname(現在のパス, 新しいセッション ID): 既存の /session/... 部分を差し替えたパスを作る。
//   ID が undefined ならセッション部分を外したベースパスを返す。
// - parseSessionId(パス): パスからセッション ID を取り出す（なければ undefined）。
// /app のようなサブパス配置（リバースプロキシ配下など）でもベースパスを壊さないことが重要。
// 呼び出し元: config/daemon.ts、ManagedStandaloneApp.tsx、utils/splitUrl.ts など。

describe('buildSessionPathname', () => {
  it('replaces an existing session segment at the root', () => {
    expect(buildSessionPathname('/session/old', 'new')).toBe('/session/new');
  });

  it('preserves a sub-path deployment base', () => {
    expect(buildSessionPathname('/app/session/old', 'new')).toBe(
      '/app/session/new',
    );
  });

  it('appends a session under a base path with no existing session', () => {
    expect(buildSessionPathname('/app', 'new')).toBe('/app/session/new');
  });

  it('appends a session at the root when there is no existing session', () => {
    expect(buildSessionPathname('/', 'new')).toBe('/session/new');
  });

  it('strips a trailing slash from the base path', () => {
    expect(buildSessionPathname('/app/', 'new')).toBe('/app/session/new');
  });

  it('strips a trailing slash after an existing session id', () => {
    expect(buildSessionPathname('/session/old/', 'new')).toBe('/session/new');
    expect(buildSessionPathname('/app/session/old/', 'new')).toBe(
      '/app/session/new',
    );
  });

  // 【補足】ID に空白やスラッシュが含まれてもパスが壊れないよう、パーセントエンコードする。
  it('encodes the session id', () => {
    expect(buildSessionPathname('/', 'a b/c')).toBe('/session/a%20b%2Fc');
  });

  it('returns the base path when no session is given', () => {
    expect(buildSessionPathname('/app/session/old', undefined)).toBe('/app');
  });

  it('returns "/" when no session is given at the root', () => {
    expect(buildSessionPathname('/', undefined)).toBe('/');
    expect(buildSessionPathname('/session/old', undefined)).toBe('/');
  });
});

describe('parseSessionId', () => {
  it('reads the session id at the root', () => {
    expect(parseSessionId('/session/abc')).toBe('abc');
  });

  it('reads the last session segment under a base path', () => {
    expect(parseSessionId('/app/session/abc')).toBe('abc');
  });

  it('ignores a trailing slash', () => {
    expect(parseSessionId('/session/abc/')).toBe('abc');
  });

  it('decodes the session id', () => {
    expect(parseSessionId('/session/a%20b%2Fc')).toBe('a b/c');
  });

  // 【補足】不正なパーセントエンコードでは decodeURIComponent が例外を投げるが、
  // それを握って undefined を返す（URL を手で壊されても画面が落ちないように）。
  it('returns undefined for malformed percent-encoding', () => {
    expect(parseSessionId('/session/%E0%A4%A')).toBeUndefined();
  });

  it('returns undefined when there is no session segment', () => {
    expect(parseSessionId('/')).toBeUndefined();
    expect(parseSessionId('/app')).toBeUndefined();
  });

  it('returns undefined for an empty session id', () => {
    expect(parseSessionId('/app/session/')).toBeUndefined();
  });
});

// 【補足】build で書いた ID が parse で必ず読み戻せること（往復一致）。
// ベースパスが "/session/" で終わる紛らわしいケースでも、最後の session セグメントを読む。
describe('build/parse round-trip', () => {
  it('reads back the written session id', () => {
    for (const base of ['/', '/app', '/app/', '/app/session/old']) {
      expect(parseSessionId(buildSessionPathname(base, 'real-id'))).toBe(
        'real-id',
      );
    }
  });

  it('reads back the written id when the base path ends in a session segment', () => {
    const pathname = buildSessionPathname('/app/session/', 'real-id');
    expect(parseSessionId(pathname)).toBe('real-id');
  });
});

// 【補足】/plugins や /settings のような画面ルートにいる状態からセッションリンクを作っても、
// そのページ名をベースパスと誤認せず取り除くこと（例: /agentic-code/plugins → /agentic-code/session/next）。
describe('page route base compatibility', () => {
  it.each(['plugins', 'channels', 'scheduled-tasks', 'goals', 'settings'])(
    'keeps page %s alongside sessions when building links',
    (page) => {
      expect(buildSessionPathname(`/agentic-code/${page}`, 'next')).toBe(
        '/agentic-code/session/next',
      );
      expect(buildSessionPathname(`/${page}`, undefined)).toBe('/');
    },
  );
});
