/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The atoms of the certification bar, defined once.
 *
 * Every consumer that decides whether a transcript's agent did the work it
 * was launched for — the coverage walk, its supersession predicates, the
 * recovered-work counter, the layer-audit gate, retirement's pairing, and
 * `recover-findings`' recovery bar — asks some conjunction of the same five
 * questions: did it return, did it disown its own territory, did it open its
 * brief, did it read the findings list its prompt names, which chunk was it
 * assigned. Five review rounds found five places where a re-implemented copy
 * of one of these atoms drifted from the original; this module exists so
 * there is nothing left to drift. Compositions still differ per consumer —
 * that is their job — and the `returned` question stays a plain field read
 * (`rec.returned`) at each site rather than an atom here; every OTHER atom
 * has exactly one definition below.
 */
// 作業の完了を認める際の基本条件をここで一度だけ定義する。
// 対象範囲の確認、その結果を後続作業で置き換える判定、復旧した作業の件数、層ごとの監査、対応付けを終える判断、recover-findings での復旧判定は、いずれも同じ 5 つの問いの組み合わせを使う。
// 担当者が結果を返したか、自分の範囲を確認できないと宣言したか、指示書を開いたか、指定された指摘一覧を読んだか、どのチャンクを割り当てられたか、という問いである。
// レビュー 5 ラウンドで、個別に書き直した判定が元とずれた箇所が 5 件見つかったため、ここに集約する。
// 条件の組み合わせは用途ごとに異なる。
// 結果を返したかは各箇所で rec.returned を直接読み、ほかの基本条件はそれぞれここに 1 つだけ定義する。

import type { AgentRecord } from './transcripts.js';
import { serializedArgsNamePath } from './transcripts.js';
import { briefPath } from './prompt-record.js';

// 【補足】このファイルの役割: レビューのサブエージェントが「割り当てられた仕事を本当にしたか」を、
// トランスクリプトから解析した AgentRecord（lib/transcripts.ts）に基づいて判定する基本述語群。
// - lib/layer-audit-gate.ts が readBrief() を、lib/retirement.ts が readFindingsPointer() を使う。
// - lib/coverage.ts が openedBrief() / declaresOwnUncoverable() / readFindingsPointer() を、
//   recover-findings.ts が chunkOfKey() 等を組み合わせて使う。
// いずれも「パス名の言及」ではなく「成功したツール呼び出しの引数がパスと完全一致するか」で判定し、
// `.bak` のような似た名前や、grep/ls での言及だけを「読んだ」と誤認しないようにしている。

/**
 * An agent's own declaration that its chunk cannot be reviewed. Anchored to a
 * line start so a quotation indented into prose does not match; the chunk
 * number is captured so the veto can stay scoped to the declarer's own
 * territory.
 */
// 自分のチャンクをレビューできないという担当者自身の宣言。
// 文章中の引用を拾わないよう行頭に固定し、自分の担当範囲だけを対象にできるようチャンク番号を取り出す。
const UNCOVERABLE_RE = /^\s*Uncoverable:\s*chunk\s+(\d+)\b/im;

/**
 * The chunk a KEY assigns: `chunk-13` → 13, and the per-chunk audit shapes —
 * `reverse-audit--chunk-13--round-2--<digest>` — carry theirs in a
 * `--chunk-N` segment. Parsing only the bare form left those keys
 * chunk-less, and with the production launch prompt carrying no
 * `chunk N of M` line either, the bar's diff-read requirement silently
 * vanished for exactly the auditors whose territory is a chunk.
 */
// キーが割り当てるチャンク。
// chunk-13 は 13、個別監査用の reverse-audit--chunk-13--round-2--<digest> などは --chunk-N の部分に番号を持つ。
// 単純な形式だけを解析すると後者からは番号を取れず、本番の起動指示には「chunk N of M」行もないため、チャンクを直接担当する監査者に限って差分を読んだかを確認できなくなっていた。
// 【補足】`a ?? b` は a が null/undefined のときだけ b を評価する（Null 合体演算子）。RegExp.exec は
// 不一致で null を返すので、まず完全形 `chunk-N`、だめなら `--chunk-N` 区切りを試す。どちらも無ければ null。
export function chunkOfKey(key: string): number | null {
  const m = /^chunk-(\d+)$/.exec(key) ?? /--chunk-(\d+)(?:--|$)/.exec(key);
  return m ? Number(m[1]) : null;
}

/**
 * Does this record's own return declare ITS OWN chunk unreachable? The veto
 * is chunk-SCOPED: applied raw, the regex also matches a QUOTATION, and
 * quoting the evidence verbatim is exactly what a reverse-audit brief
 * instructs — a whole-diff record quoting a declaration is not declaring.
 */
// この記録の担当者自身が、自分のチャンクを確認できないと宣言したかを調べる。
// 判定は該当チャンクだけに限定する。
// 正規表現だけでは引用にも一致するが、逆方向の監査では証拠を原文のまま引用するよう指示している。
// 差分全体の担当者が他者の宣言を引用しても、自分の宣言にはならない。
export function declaresOwnUncoverable(
  rec: AgentRecord,
  chunk: number | null,
): boolean {
  if (chunk === null) return false;
  const m = UNCOVERABLE_RE.exec(rec.finalText);
  return m !== null && Number(m[1]) === chunk;
}

/**
 * Does ANY of these serialized tool-call args name the EXACT `path`?
 *
 * The match itself lives in `transcripts.ts` beside the code that serializes
 * the args, and `parseTranscript`'s diff-read half calls the same function —
 * so the bar's "exact path, not a look-alike" guarantee has ONE definition,
 * not one per half. This wrapper only spreads it over a record's call list;
 * every path atom below routes through it.
 *
 * The name is deliberately not `namesPath`: `findings.ts` has a
 * module-private `namesPath` that matches a path named in PROSE on a name
 * boundary — it credits `rm /plan/chunk-3.brief.md` for naming the brief.
 * Unifying these two would make `openedBrief` credit an agent for deleting a
 * file it never opened, so they keep distinct names to stop a future reader
 * treating either as THE path matcher.
 */
// シリアライズしたツール引数のうち 1 件でも指定の path と正確に一致するかを調べる。
// 比較処理は transcripts.ts の引数シリアライズ処理の隣に定義し、parseTranscript が差分読み取りを確認する際にも使う。
// このラッパーは記録内の呼び出し一覧に同じ判定を適用するだけで、以下の各パス判定もここを通る。
// findings.ts の非公開 namesPath は文章中で単語の境界にあるパス名を認識し、指示書の削除コマンドでも名前への言及として数える。
// 両者をまとめると指示書を開かずに削除しても openedBrief を満たしてしまうので、用途の違いが分かるよう名前を分ける。
// 【補足】serializedArgsNamePath は引数の JSON 文字列に `JSON.stringify(path)`（前後の二重引用符付き）が
// 含まれるかを見るので、`"…/x.brief.md"` には一致しても `"…/x.brief.md.bak"` には一致しない。
function argsNameExactPath(args: readonly string[], path: string): boolean {
  return args.some((a) => serializedArgsNamePath(a, path));
}

/**
 * Did this record's agent open the brief recorded under `key`? Compared as a
 * whole JSON string value (`successfulCallArgs` are serialized args), so a
 * `${brief}.bak` cannot be credited for the brief. "Open" is mention-level:
 * any successful tool whose args name the exact path.
 */
// この担当者が key に対応する指示書を開いたか。
// successfulCallArgs のシリアライズ済み引数を JSON 文字列値全体で比較するため、指示書名に .bak を付けたファイルは対象外。
// この「開いた」は、成功したツールの引数に正確なパス名があることまでを指す。
export function openedBrief(
  rec: AgentRecord,
  planPath: string,
  key: string,
): boolean {
  return argsNameExactPath(rec.successfulCallArgs, briefPath(planPath, key));
}

/**
 * Did this record's agent READ the brief recorded under `key`? Stricter than
 * `openedBrief`: only a successful `read_file` of the exact path counts — a
 * grep or listing whose args merely CONTAIN the brief path named it without
 * opening a line of it. The layer-audit gate's bar.
 */
// この担当者が key に対応する指示書を読んだか。
// openedBrief より厳密に、正確なパスを指定して read_file が成功した場合だけ数える。
// grep や一覧取得の引数に指示書のパスが含まれても、本文を 1 行も開いていない。
// 層ごとの監査ではこの基準を使う。
export function readBrief(
  rec: AgentRecord,
  planPath: string,
  key: string,
): boolean {
  return argsNameExactPath(
    rec.successfulReadFileArgs,
    briefPath(planPath, key),
  );
}

/**
 * Did this record's agent successfully `read_file` the findings pointer its
 * prompt names? True when the prompt names none. Successful read_file calls
 * ONLY: every tool serializes its args, and a `search_file_content` or a
 * `list_directory` over the record dir names the path without reading a line
 * of it — the floor certifies that the list was OPENED, and a mention is not
 * an open.
 */
// この担当者がプロンプトで指定された指摘一覧を read_file で読めたか。
// プロンプトに指定がなければ true。
// どのツールも引数をシリアライズするので、成功した read_file のみを数える。
// 記録ディレクトリの search_file_content や list_directory でパス名が現れても、一覧の本文を開いたことにはならない。
export function readFindingsPointer(
  rec: AgentRecord,
  pointer: string | null,
): boolean {
  if (pointer === null) return true;
  return argsNameExactPath(rec.successfulReadFileArgs, pointer);
}
