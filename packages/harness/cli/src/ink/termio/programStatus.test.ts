/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { describe, expect, it } from 'vitest';
import {
  CLEAR_PROGRAM_STATUS,
  clearProgramStatusRecord,
  encodeProgramStatusText,
  formatProgramStatus,
  PROGRAM_STATUS_APP,
  PROGRAM_STATUS_QUERY,
  sanitizeProgramStatusId,
  truncateUtf8,
} from './programStatus.js';

// 【補足】このファイルの役割: termio/programStatus.ts（OSC 7501 のプログラム状態シーケンスを組み立てる関数群）のテスト。
// 形式は ESC ] 7501 ; key=value:key=value... ST（ST = ESC \）。状態（idle / working / done / blocked / error）、
// 待ちの種類（kind）、進捗（progress）、子レコードの id、自由文（msg / title は Base64 で埋め込む）を持つ。
// 端末側の仕様に沿った文字種・長さ制限を守り、自由文が区切り文字や制御文字でシーケンスを壊さないことを検証する。
// 本番では ui/hooks/useProgramStatus.ts や ui/utils/programStatus.ts がこれらの関数で状態を端末へ送る。

// 【補足】期待値を作るための UTF-8 文字列 ⇔ Base64 の変換ヘルパー（Buffer は Node.js のバイト列クラス）。
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const decode = (s: string) => Buffer.from(s, 'base64').toString('utf8');

describe('formatProgramStatus', () => {
  // 【補足】最小のルートレコード: state と、アプリ名 app が付き、ST で終わる。
  it('encodes a root record with app and ST terminator', () => {
    expect(formatProgramStatus({ state: 'idle' })).toBe(
      `\x1b]7501;state=idle:app=${PROGRAM_STATUS_APP}\x1b\\`,
    );
  });

  // 【補足】blocked（ユーザーの操作待ち）では kind（例: permission = ツール実行の許可待ち）と Base64 化した msg を付ける。
  it('encodes kind and base64 msg for blocked', () => {
    expect(
      formatProgramStatus({
        state: 'blocked',
        kind: 'permission',
        msg: 'Tool confirmation required',
      }),
    ).toBe(
      `\x1b]7501;state=blocked:kind=permission:app=${PROGRAM_STATUS_APP}:msg=${b64('Tool confirmation required')}\x1b\\`,
    );
  });

  // 【補足】kind は blocked のときだけ、progress は working / blocked のときだけ意味があるので、それ以外では出力しない。
  it('drops kind outside blocked and progress outside working/blocked', () => {
    const seq = formatProgramStatus({
      state: 'done',
      kind: 'question',
      progress: 50,
    });
    expect(seq).toBe(`\x1b]7501;state=done:app=${PROGRAM_STATUS_APP}\x1b\\`);
  });

  // 【補足】進捗は 0〜100 に丸め込み、小数は四捨五入する。NaN は進捗なしとして省略する。
  it('clamps and rounds progress', () => {
    expect(formatProgramStatus({ state: 'working', progress: 140 })).toContain(
      ':progress=100:',
    );
    expect(formatProgramStatus({ state: 'working', progress: -3 })).toContain(
      ':progress=0:',
    );
    expect(formatProgramStatus({ state: 'working', progress: 33.6 })).toContain(
      ':progress=34:',
    );
    expect(
      formatProgramStatus({ state: 'working', progress: Number.NaN }),
    ).not.toContain('progress');
  });

  // 【補足】子レコード（例: サブエージェントごとの状態）は id とタイトル（Base64）を持つ。
  it('encodes child records with id and title', () => {
    expect(
      formatProgramStatus({ state: 'working', id: 'a-explore-1', title: 'Explore' }),
    ).toBe(
      `\x1b]7501;state=working:id=a-explore-1:app=${PROGRAM_STATUS_APP}:title=${b64('Explore')}\x1b\\`,
    );
  });

  // 【補足】空白・改行だけの自由文は省略する。
  it('omits empty free text', () => {
    expect(formatProgramStatus({ state: 'working', msg: '  \n ' })).toBe(
      `\x1b]7501;state=working:app=${PROGRAM_STATUS_APP}\x1b\\`,
    );
  });

  // 【補足】自由文に区切り文字（: ; =）や別の OSC（ESC]0;... BEL）を混ぜても、Base64 化されるので
  // 本体の各ペアが「小文字のキー=安全な文字だけの値」の形を保つこと（シーケンス注入の防止）。
  it('never lets free text break the pair syntax', () => {
    const seq = formatProgramStatus({ state: 'error', msg: 'a:b;c=d\x1b]0;x\x07' });
    const body = seq.slice('\x1b]7501;'.length, -2);
    expect(body.split(':').every((pair) => /^[a-z]+=[A-Za-z0-9_.,+/=-]*$/.test(pair))).toBe(true);
  });
});

// 【補足】encodeProgramStatusText(text, maxBytes): 自由文を 1 行に整え、制御文字を除去し、バイト数を制限して Base64 化する。
describe('encodeProgramStatusText', () => {
  // 【補足】改行・タブ・ESC・C1 制御文字（\u0085）は空白に置き換わり、ESC 以降の '[31m' は普通の文字として残る。
  it('replaces control characters and collapses to one line', () => {
    expect(decode(encodeProgramStatusText('a\nb\tc\x1b[31m\u0085d', 100)!)).toBe(
      'a b c [31m d',
    );
  });

  // 【補足】'é' は UTF-8 で 2 バイト。192 バイト制限なら 96 文字で切り、文字の途中で切って
  // 置換文字（�）が出るようなことはしない。
  it('cuts to the byte limit on a code point boundary', () => {
    const out = decode(encodeProgramStatusText('é'.repeat(200), 192)!);
    expect(Buffer.byteLength(out, 'utf8')).toBe(192);
    expect(out).toBe('é'.repeat(96));
    expect(out).not.toContain('�');
  });

  // 【補足】2048 バイトを Base64 化すると約 4/3 倍の 2732 バイト以内に収まる（仕様上の上限）。
  it('keeps encoded msg within the spec limit of 2732 bytes', () => {
    const encoded = encodeProgramStatusText('😀'.repeat(2000), 2048)!;
    expect(encoded.length).toBeLessThanOrEqual(2732);
  });
});

// 【補足】truncateUtf8(text, maxBytes): UTF-8 のバイト数で切り詰める。4 バイトの絵文字を途中で分割しないこと。
describe('truncateUtf8', () => {
  it('does not split a 4-byte code point', () => {
    expect(truncateUtf8('a😀', 3)).toBe('a');
    expect(truncateUtf8('a😀', 5)).toBe('a😀');
  });
});

describe('ids and clear sequences', () => {
  // 【補足】id は仕様で許される文字（英数字と _ . + -）以外をハイフンに置き換え、最大 32 文字に切り詰める。
  // 英数字が 1 文字も残らなければ undefined（id なし）。
  it('sanitizes ids to the spec charset and length', () => {
    expect(sanitizeProgramStatusId('a-explore-abc123')).toBe('a-explore-abc123');
    expect(sanitizeProgramStatusId('a/b c:d')).toBe('a-b-c-d');
    expect(sanitizeProgramStatusId('x'.repeat(40))).toHaveLength(32);
    expect(sanitizeProgramStatusId('///')).toBeUndefined();
  });

  // 【補足】対応確認の問い合わせ（state 部分が ?）、全状態の消去、特定 id の子レコードの消去の各シーケンス。
  it('builds probe and clear sequences', () => {
    expect(PROGRAM_STATUS_QUERY).toBe('\x1b]7501;?\x1b\\');
    expect(CLEAR_PROGRAM_STATUS).toBe('\x1b]7501;state=clear\x1b\\');
    expect(clearProgramStatusRecord('a-1')).toBe(
      '\x1b]7501;state=clear:id=a-1\x1b\\',
    );
  });
});
