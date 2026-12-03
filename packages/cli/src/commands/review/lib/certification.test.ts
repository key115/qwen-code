/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  chunkOfKey,
  declaresOwnUncoverable,
  openedBrief,
  readBrief,
  readFindingsPointer,
} from './certification.js';
import { briefPath } from './prompt-record.js';
import type { AgentRecord } from './transcripts.js';

// 【補足】このファイルの役割: certification.ts の判定関数（エージェントが本当に担当範囲を確認したかを
// 実行記録 AgentRecord から判定する「認定」ロジック）のユニットテスト。
//   - chunkOfKey: レビュー計画のキー文字列から担当チャンク番号を取り出す。
//   - declaresOwnUncoverable: 担当者が「自分のチャンクはレビュー不能」と宣言したかを判定する。
//   - openedBrief / readBrief / readFindingsPointer: 指示書（brief）や指摘一覧をツール呼び出しで開いた・読んだかを判定する。
// 主な利用元: lib/coverage.ts、lib/layer-audit-gate.ts、lib/retirement.ts、recover-findings.ts。
// 実ファイルには触れず、パス文字列とシリアライズ済みツール引数（JSON 文字列）だけで判定を検証する。

// 【補足】テスト用の計画ファイルのパス。実在する必要はなく、briefPath() で指示書パスを組み立てる起点として使う。
const PLAN = '/tmp/certification-test/plan.json';

// 【補足】AgentRecord（transcripts.ts が実行記録から組み立てるエージェント 1 件分の記録）のテスト用ファクトリ。
// Partial<T> は T の全プロパティを省略可能にした型で、`...over` のスプレッド構文で既定値の一部だけを上書きする
// （Java のビルダーパターンを簡潔に書いたものに近い）。
function rec(over: Partial<AgentRecord>): AgentRecord {
  return {
    agentId: 'a1',
    agentName: 'agent-a1',
    launchPrompt: '',
    successfulToolCalls: 0,
    diffToolCalls: 0,
    diffReads: [],
    successfulCallArgs: [],
    successfulReadFileArgs: [],
    recordedSession: 's1',
    finalText: '',
    returned: true,
    mtimeMs: 0,
    ...over,
  };
}

// 【補足】chunkOfKey: `chunk-N` 単体のキーと、`--chunk-N` 区間を含む監査用キーの両方から番号を取り出せること、
// チャンクを含まないキーや「chunky」のような紛らわしい文字列では null になることを検証する。
describe('chunkOfKey', () => {
  it('parses the bare chunk key', () => {
    expect(chunkOfKey('chunk-13')).toBe(13);
  });

  it('parses the per-chunk audit key from its --chunk-N segment', () => {
    expect(chunkOfKey('reverse-audit--chunk-13--round-2--0a1b2c')).toBe(13);
  });

  it('parses a trailing --chunk-N segment', () => {
    expect(chunkOfKey('reverse-audit--chunk-7')).toBe(7);
  });

  it('assigns no chunk to chunk-free keys', () => {
    expect(chunkOfKey('verify--0a1b2c')).toBeNull();
    expect(chunkOfKey('reverse-audit--round-2--0a1b2c')).toBeNull();
  });

  it('does not mistake a digest containing "chunk" for an assignment', () => {
    // Only the exact `--chunk-<digits>` segment form assigns; an embedded
    // word does not.
    // チャンクを割り当てるのは --chunk-<数字> という完全な区間だけで、別の単語に含まれている場合は該当しない。
    expect(chunkOfKey('verify--chunky')).toBeNull();
  });
});

// 【補足】declaresOwnUncoverable: 「Uncoverable: chunk N」宣言を自分のチャンク番号と一致する場合だけ認めること、
// 正規表現の /m（複数行）・/i（大小文字無視）フラグと行頭固定 ^ の効果をそれぞれ 1 テストずつ固定する。
describe('declaresOwnUncoverable', () => {
  const declaring = 'Uncoverable: chunk 3 — binary payload, no readable lines';

  it('vetoes the record whose own return declares its own chunk', () => {
    expect(declaresOwnUncoverable(rec({ finalText: declaring }), 3)).toBe(true);
  });

  it('does not veto a declaration about a DIFFERENT chunk', () => {
    expect(declaresOwnUncoverable(rec({ finalText: declaring }), 4)).toBe(
      false,
    );
  });

  it('never vetoes a chunk-less record — a quotation is not a declaration', () => {
    // The whole-diff auditor quoting the evidence it audited.
    // 差分全体を担当した監査者が、監査した証拠を引用する場合。
    expect(declaresOwnUncoverable(rec({ finalText: declaring }), null)).toBe(
      false,
    );
  });

  it('vetoes a declaration preceded by prose on an earlier line (pins /m)', () => {
    expect(
      declaresOwnUncoverable(
        rec({ finalText: `Read what I could.\n${declaring}` }),
        3,
      ),
    ).toBe(true);
  });

  it('matches a lowercase marker (pins /i)', () => {
    expect(
      declaresOwnUncoverable(
        rec({ finalText: 'uncoverable: chunk 3 — binary payload' }),
        3,
      ),
    ).toBe(true);
  });

  it('ignores a declaration indented into prose', () => {
    // The `^` anchor with only whitespace allowed before the marker: a
    // quoted line inside a bullet does not match.
    // ^ で行頭に固定し、印の前には空白だけを認める。
    // 箇条書きの中で行を引用しても一致しない。
    const quoted = `- the agent said "${declaring}" which I verified`;
    expect(declaresOwnUncoverable(rec({ finalText: quoted }), 3)).toBe(false);
  });
});

// 【補足】openedBrief / readBrief: 指示書パスの「正確な一致」だけを認め、言及（rm コマンド・grep）、
// 接頭辞が同じ別ファイル（.bak）、別キーの指示書を誤って認定しないことを検証する。
// openedBrief は任意の成功したツール呼び出しで足りるが、readBrief は read_file の成功を要求する点が違う。
describe('openedBrief / readBrief', () => {
  const key = 'chunk-2';
  const needle = JSON.stringify(briefPath(PLAN, key));
  // 【補足】read_file などのツール引数をシリアライズした形を模した JSON 文字列。
  const arg = `{"absolute_path":${needle}}`;

  it('does not credit a shell command that merely MENTIONS the brief', () => {
    // The trap a prose matcher walks into: `findings.ts` has a
    // same-purpose-looking `namesPath` that matches on a name boundary, and
    // it credits this arg. Deleting a brief is not opening it — so this atom
    // matches the whole JSON string value instead, and keeps a different
    // name so no future consolidation unifies the two the wrong way.
    // 文章向けの照合を流用すると取り違える例。
    // findings.ts の namesPath は名前の境界で照合するため、この引数を認識する。
    // 指示書の削除は開いたことにはならないので、ここでは JSON の文字列値全体を比較し、誤って共通化されないよう別の名前を使う。
    const r = rec({
      successfulCallArgs: [
        JSON.stringify({ command: `rm ${briefPath(PLAN, key)}` }),
      ],
    });
    expect(openedBrief(r, PLAN, key)).toBe(false);
  });

  it('credits any successful tool whose args name the exact brief path', () => {
    const r = rec({ successfulCallArgs: [arg] });
    expect(openedBrief(r, PLAN, key)).toBe(true);
  });

  it('credits a match anywhere in the call list, not just the first call', () => {
    // The shared `argsNameExactPath` wrapper is an existential over the whole
    // list. Every other fixture here has 0 or 1 arg, so a first-element-only
    // regression (`args.length > 0 && …(args[0]!, path)`) ships green while
    // refusing an agent whose first successful call named another file and
    // whose LATER call opened the brief — its work re-owed. Match in the
    // second position pins the quantifier for all three atoms.
    // 共有の argsNameExactPath は引数の一覧全体のうち 1 件でも一致すれば真となる。
    // 他のテストは引数が 0 件か 1 件なので、先頭しか調べない実装でも通ってしまう。
    // その実装では、最初に他のファイルを扱い、後で指示書を開いた担当者に再作業を求める。
    // 2 番目を一致させて、3 つの判定すべてで一覧全体を調べることを確かめる。
    const other = `{"absolute_path":${JSON.stringify(`${PLAN}-other.txt`)}}`;
    expect(
      openedBrief(rec({ successfulCallArgs: [other, arg] }), PLAN, key),
    ).toBe(true);
    expect(
      readBrief(rec({ successfulReadFileArgs: [other, arg] }), PLAN, key),
    ).toBe(true);
  });

  it('does not credit a record that made zero successful tool calls', () => {
    // `[].every(...)` is true: the existential quantifier needs its own
    // negative, like its two sibling atoms already have.
    // [].every(...) は true になる。
    // 「どれか 1 件」に該当しない場合を、他の 2 つの判定と同じく確認する。
    expect(openedBrief(rec({}), PLAN, key)).toBe(false);
  });

  it('does not credit a sibling file sharing the prefix', () => {
    const bak = JSON.stringify(`${briefPath(PLAN, key)}.bak`);
    const r = rec({ successfulCallArgs: [`{"absolute_path":${bak}}`] });
    expect(openedBrief(r, PLAN, key)).toBe(false);
  });

  it('does not credit another key’s brief', () => {
    const r = rec({ successfulCallArgs: [arg] });
    expect(openedBrief(r, PLAN, 'chunk-3')).toBe(false);
  });

  it('readBrief does not credit a sibling file sharing the prefix', () => {
    const bak = JSON.stringify(`${briefPath(PLAN, key)}.bak`);
    const r = rec({ successfulReadFileArgs: [`{"absolute_path":${bak}}`] });
    expect(readBrief(r, PLAN, key)).toBe(false);
  });

  it('readBrief requires a successful read_file, not a mention', () => {
    // A grep whose args contain the path opened nothing.
    // grep の引数にパスが含まれても、ファイルを開いたことにはならない。
    const r = rec({ successfulCallArgs: [arg], successfulReadFileArgs: [] });
    expect(openedBrief(r, PLAN, key)).toBe(true);
    expect(readBrief(r, PLAN, key)).toBe(false);
    const read = rec({ successfulReadFileArgs: [arg] });
    expect(readBrief(read, PLAN, key)).toBe(true);
  });
});

// 【補足】readFindingsPointer: プロンプトが指摘一覧ファイル（findings pointer）を指定していなければ常に true、
// 指定があれば正確なパスへの read_file 成功だけを認めることを検証する。
describe('readFindingsPointer', () => {
  const pointer =
    '/tmp/certification-test/plan.json-prompts/round-2.findings.md';
  const arg = `{"absolute_path":${JSON.stringify(pointer)}}`;

  it('owes nothing when the prompt names no pointer', () => {
    expect(readFindingsPointer(rec({}), null)).toBe(true);
  });

  it('does not credit a sibling of the pointer', () => {
    const bak = JSON.stringify(`${pointer}.bak`);
    const r = rec({ successfulReadFileArgs: [`{"absolute_path":${bak}}`] });
    expect(readFindingsPointer(r, pointer)).toBe(false);
  });

  it('requires a successful read_file of the exact pointer', () => {
    expect(
      readFindingsPointer(rec({ successfulReadFileArgs: [arg] }), pointer),
    ).toBe(true);
    // Named by a listing, read by nothing.
    // 一覧に名前が出ただけで、読み取った記録はない。
    expect(
      readFindingsPointer(rec({ successfulCallArgs: [arg] }), pointer),
    ).toBe(false);
  });
});
