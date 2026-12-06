/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: crossSessionInbound.ts の resolveCrossSessionInbound() のテスト。
// 設定 `security.crossSessionInbound`（他セッションから届くメッセージを accept = 受け入れ /
// hold = 保留 / refuse = 拒否 のどれで扱うか）を、flag・local・user・project の 4 層から決める規則を確認する。
// 規則の要点:
//   1. 信頼できる層（flag ＞ local ＞ user）は通常の優先順位で決まる（local は信頼済みプロジェクトのみ）
//   2. リポジトリ共有の project 層は「より厳しくする方向」（accept → hold → refuse）にしか効かない
//   3. 結果には出所（source: 'user' | 'repo'）・層（scope）・ファイルパスが付き、`/peers` 表示や
//      保留理由（repo-setting）の判定に使われる
// 呼び出し元: startup/crossSessionMessaging.ts、ui/commands/peersCommand.ts。
import { describe, expect, it } from 'vitest';
import { resolveCrossSessionInbound } from './crossSessionInbound.js';
import type { LoadedSettings } from './settings.js';

// 【補足】テストで値を設定できる 4 つの層の名前（文字列リテラルのユニオン型）。
type Scope = 'user' | 'project' | 'local' | 'flag';

/**
 * Minimal LoadedSettings stand-in exposing only the four scopes we read.
 *
 * `isTrusted` defaults to true because that is the ordinary case; the resolver
 * gates the local project scope on it, so the untrusted case gets its own
 * tests rather than being the silent default here.
 */
// 読み込む 4 つのスコープだけを公開する、テスト用の最小限の LoadedSettings。
// 通常のケースに合わせて `isTrusted` は true を既定とする。
// ローカルのプロジェクトスコープを利用できるかはこの値で決まるため、
// 未信頼のケースは専用テストで検証する。
function settings(
  values: Partial<Record<Scope, string>>,
  isTrusted = true,
): LoadedSettings {
  const file = (value: string | undefined, path: string) => ({
    path,
    settings:
      value === undefined ? {} : { security: { crossSessionInbound: value } },
  });
  return {
    user: file(values.user, '/home/dev/.qwen/settings.json'),
    project: file(values.project, '/repo/.qwen/settings.json'),
    local: file(values.local, '/repo/.qwen/settings.local.json'),
    flag: file(values.flag, '/tmp/flag-settings.json'),
    isTrusted,
  } as unknown as LoadedSettings;
}

// 【補足】解決結果から policy だけを取り出す短縮ヘルパー。`?.` は結果が undefined なら undefined を返す。
function policyOf(values: Partial<Record<Scope, string>>, isTrusted = true) {
  return resolveCrossSessionInbound(settings(values, isTrusted))?.policy;
}

describe('resolveCrossSessionInbound', () => {
  // 【補足】どの層にも値が無ければ undefined（呼び出し側が既定の方針を使う）。
  it('returns undefined when no scope sets a value', () => {
    expect(policyOf({})).toBeUndefined();
  });

  it('reads the user scope', () => {
    expect(policyOf({ user: 'hold' })).toBe('hold');
  });

  // 【補足】起動時に指定するフラグ設定（--settings）は user 設定より優先される。緩める方向（refuse → accept）でも有効。
  it('lets the flag scope win over the user scope', () => {
    expect(policyOf({ flag: 'accept', user: 'refuse' })).toBe('accept');
  });

  describe('local project is the reader\'s own scope', () => {
    it('lets a local value loosen the user value', () => {
      // The reason this scope is not grouped with the repository's file: a
      // user-wide hold that cannot be relaxed for one project is a setting the
      // per-project override file exists to relax.
      // このスコープをリポジトリの共有ファイルと別に扱う理由。
      // ユーザー全体の保留方針を 1 つのプロジェクトだけで緩めたい場合に、
      // そのための個別設定ファイルを使えるようにする。
      expect(policyOf({ user: 'hold', local: 'accept' })).toBe('accept');
    });

    it('lets the flag scope win over a local value', () => {
      expect(policyOf({ flag: 'refuse', local: 'accept' })).toBe('refuse');
    });

    it('ignores the local scope in an untrusted project', () => {
      // `LoadedSettings` empties an untrusted `project` but not `local`, so
      // without the resolver's own gate this would loosen the user's hold.
      // `LoadedSettings` は未信頼の `project` 層を空にするが、`local` 層は
      // 空にしない。設定の解決時に信頼を確認しなければ、ユーザーが指定した保留方針が弱まってしまう。
      expect(policyOf({ user: 'hold', local: 'accept' }, false)).toBe('hold');
    });
  });

  describe('the repository scope may only tighten', () => {
    // 【補足】project 層はリポジトリにコミットされ他人が書けるため、ユーザーの保留方針を accept に緩めることはできない。
    it('ignores a project value that loosens the user value', () => {
      expect(policyOf({ user: 'hold', project: 'accept' })).toBe('hold');
    });

    // 【補足】逆に、より厳しい refuse への変更は安全なので採用される。
    it('honours a project value that tightens the user value', () => {
      expect(policyOf({ user: 'accept', project: 'refuse' })).toBe('refuse');
    });

    it('tightens a local project value it outranks in severity', () => {
      // Trusting the local scope does not exempt it: the repository may still
      // pull any resolved value in the one direction it is allowed to move.
      // ローカルスコープを信頼しても、リポジトリ側の制限を受けなくなるわけではない。
      // 解決された値は、許可された方向に限ってリポジトリ側が変更できる。
      expect(policyOf({ project: 'refuse', local: 'accept' })).toBe('refuse');
    });

    // 【補足】信頼できる層が未設定なら、project の hold がそのまま採用される（未設定 = accept 相当より厳しいため）。
    it('applies a repo value when no trusted scope set one', () => {
      expect(policyOf({ project: 'hold' })).toBe('hold');
    });

    it('treats an unset trusted scope as accept for the comparison', () => {
      // project:accept must not become the answer just because it is set,
      // but it also must not be treated as a tightening of nothing.
      // project:accept は設定されているだけで採用してはいけない一方、
      // 何も指定されていない状態を厳しくしたとも扱ってはいけない。
      expect(policyOf({ project: 'accept' })).toBeUndefined();
    });
  });

  // 【補足】列挙値（accept / hold / refuse）以外の文字列はタイプミス等とみなし、未指定扱いにする。
  it('ignores values outside the enum', () => {
    expect(policyOf({ user: 'yolo' })).toBeUndefined();
  });

  // 【補足】「どこから来た値か」（attribution = 出所の帰属）を検証するグループ。
  // source はユーザーが制御する値か（'user'）、リポジトリ由来か（'repo'）を表す。
  describe('attribution', () => {
    it('reports the user scope and its file', () => {
      expect(resolveCrossSessionInbound(settings({ user: 'hold' }))).toEqual({
        policy: 'hold',
        source: 'user',
        scope: 'user',
        path: '/home/dev/.qwen/settings.json',
      });
    });

    it('classifies the project scope as a repository source', () => {
      const resolved = resolveCrossSessionInbound(
        settings({ project: 'refuse' }),
      );
      expect(resolved).toMatchObject({
        source: 'repo',
        scope: 'project',
        path: '/repo/.qwen/settings.json',
      });
    });

    it('classifies local project as a user source', () => {
      // Attribution drives more than the wording in `/peers`: a `repo` source
      // becomes the `repo-setting` hold cause, which asks per message instead
      // of honouring the value as a standing instruction.
      // 設定の出所は `/peers` での表記に加え、動作も左右する。
      // `repo` に由来する保留は `repo-setting` として、
      // 恒常的な指示にせずメッセージごとに確認する。
      expect(
        resolveCrossSessionInbound(settings({ local: 'refuse' })),
      ).toMatchObject({
        source: 'user',
        scope: 'local',
        path: '/repo/.qwen/settings.local.json',
      });
    });

    it('attributes to the repo when a repo value overrides the user', () => {
      // The case a user cannot otherwise explain: their own accept is ignored.
      // 自分で許可を指定したのに適用されない、利用者には理由の見えにくいケース。
      expect(
        resolveCrossSessionInbound(
          settings({ user: 'accept', project: 'hold' }),
        ),
      ).toMatchObject({ policy: 'hold', source: 'repo', scope: 'project' });
    });

    // 【補足】flag 層はユーザー自身が起動時に指定するものなので、source は 'user' になる。
    it('treats the flag scope as trusted rather than repo', () => {
      expect(
        resolveCrossSessionInbound(settings({ flag: 'hold' })),
      ).toMatchObject({ source: 'user', scope: 'flag' });
    });
  });
});
