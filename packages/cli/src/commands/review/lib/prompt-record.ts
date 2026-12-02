/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// What `agent-prompt` handed out, written down by the thing that handed it out.
//
// `agent-prompt` exists because the orchestrator, told in prose to include the
// diff path in every chunk agent's prompt, did not: 23 of 23 real chunk agents
// were launched with a prompt that named no diff file. So the prompt moved into
// code. Dogfooding the fix, the command was invoked correctly for all five
// chunks — and the orchestrator then **rewrote what it printed** before launching
// the agents. Measured against the harness's transcript of chunk 1, the delivered
// prompt had dropped the instruction not to recite a stock sentence, dropped the
// warning about half-read ranges, and replaced the project's review rules with a
// three-sentence summary of its own. It had also invented an instruction that was
// never in the original.
//
// The prompt was built in code and then edited on the way to the agent, and
// nothing could see it, because the only check on a launch prompt was "does it
// contain the diff path" — and a paraphrase keeps the path.
//
// So the builder now records what it emitted, at a path derived from the plan.
// The caller is never given that path and is never asked to write anything there;
// the check reads it back and compares it to what the harness recorded as the
// agent's actual launch prompt. The two artifacts have different authors, and
// neither is the orchestrator.
// agent-prompt が配布した内容を、配布元自身が記録する。
// すべてのチャンク担当の起動指示に差分パスを入れるよう文章で伝えても、実際には23人中23人の起動指示に差分ファイル名がなかった。
// そこで生成をコードに移した。
// その修正の実地検証では全5チャンクでコマンドが正しく呼ばれたが、起動前にオーケストレーターが出力を書き換えた。
// チャンク1のハーネス記録との比較では、定型文を繰り返さないという指示と、指定範囲の一部しか読まないことへの注意が消え、プロジェクトのレビュー規則が独自の3文の要約に置き換わり、原文にない指示も増えていた。
// 起動指示の検査は差分パスの有無だけだったので、パスを保つ言い換えを検知できなかった。
// 生成側は今、計画から導いたパスに実際の出力を記録する。
// 呼び出し側にはそのパスを渡さず、書き込みも頼まない。
// 検査はその記録と、ハーネスが取得した実際の起動指示を比較する。
// 二つの記録は別々の作成者が残し、オーケストレーターはどちらも作らない。

import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, basename, resolve } from 'node:path';
import { writeStderrLineSafe } from '../../../utils/stdioHelpers.js';

/**
 * Slack for the run-epoch fence: absorbs the sub-millisecond skew between a
 * file mtime (fractional) and `Date.now()` (integral) when a record is
 * written moments after the plan. Real cross-run gaps are minutes to hours.
 */
// 実行の開始時刻を判別する際の許容幅。
// 計画の直後に記録を書いた場合の、ファイルの更新時刻の小数部と整数値の Date.now() の間の1ミリ秒未満のずれを吸収する。
// 別の実行の間隔は実際には数分から数時間ある。
export const RUN_EPOCH_SLACK_MS = 2000;

/**
 * The run's epoch: records older than this predate the run and are ignored.
 *
 * The Date.now()-stamped artifacts key on this — the deadline stamps and the
 * session ledger — where the slack absorbs the sub-millisecond skew between a
 * file mtime and a wall-clock stamp. The FILE-mtime-fenced artifacts (prompt
 * records, transcripts) compare against the plan's strict mtime instead:
 * their timestamps and the plan's come off the same clock, so they need no
 * slack, and giving them one would re-admit a dead attempt's records written
 * in the two seconds before a re-capture. An
 * unstatable plan disables the fence (fail open, like every other malformed
 * input these readers take).
 */
// 今回の実行の基準時刻。
// これより古い記録は無視する。
// Date.now() で時刻を付ける期限の記録とセッション台帳ではこの基準を用い、ファイル時刻と実時間の差が1ミリ秒未満なら許容する。
// プロンプト記録と実行記録はファイルの更新時刻で判定するため、同じ時計で測った計画の更新時刻と厳密に比較する。
// 許容幅を設けると、計画を取り直す直前の2秒間に書かれた中断済みの試行の記録まで認めてしまう。
// 計画のファイル情報が取得できない場合は、読み取り側が他の不正入力を扱うときと同じく、時刻による制限を外す。
export function runEpochMs(planPath: string): number {
  try {
    return statSync(planPath).mtimeMs - RUN_EPOCH_SLACK_MS;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
}

/**
 * Where the prompts this plan's agents were built from are recorded.
 *
 * Derived from the plan path, by both the writer and the reader, so that neither
 * takes it as an argument. A path the model can choose is a path the model can
 * point somewhere flattering.
 */
// この計画のエージェント向けに生成したプロンプトの記録先。
// 書き手と読み手がともに計画のパスから導くため、どちらも引数では受け取らない。
// モデルがパスを選べれば、自身に有利な記録を指すこともできる。
export function promptRecordDir(planPath: string): string {
  const p = resolve(planPath);
  return join(dirname(p), `${basename(p).replace(/\.json$/i, '')}-prompts`);
}

/**
 * A key as a filename.
 *
 * An invariant agent's key carries the path of the file it owns —
 * `invariant-a--packages/cli/src/x.ts` — and a `/` in a filename is a directory
 * that does not exist. Percent-encoding is reversible, so the reader recovers the
 * key exactly rather than guessing it back from a mangled name.
 */
// キーをファイル名として使う。
// 不変条件を担当するエージェントのキーは invariant-a--packages/cli/src/x.ts のように担当パスを含むが、そのままでは / が存在しないディレクトリを指す。
// パーセントエンコードは可逆なので、変形後の名前から推測せずに元のキーを正確に復元できる。
const fileFor = (key: string) => `${encodeURIComponent(key)}.txt`;

/** Where this agent's brief lives — the file it is told to read first. */
// このエージェントが最初に読むよう指示される指示書の保存場所。
/** Where `recordPrompt` puts a key's launch prompt — the always-present record. */
// recordPrompt がキーに対応する起動指示を格納する場所。
// 常に存在する記録。
export function recordedPromptPath(planPath: string, key: string): string {
  return join(promptRecordDir(planPath), fileFor(key));
}

export function briefPath(planPath: string, key: string): string {
  return join(promptRecordDir(planPath), `${encodeURIComponent(key)}.brief.md`);
}

/** Where a round's findings list lives — the file the launch block points at. */
// ラウンドの起動ブロックが指す指摘一覧ファイルの保存場所。
export function findingsFilePath(planPath: string, key: string): string {
  return join(
    promptRecordDir(planPath),
    `${encodeURIComponent(key)}.findings.md`,
  );
}

/**
 * The findings file a recorded launch prompt points at, if any — the pointer
 * `findingsSection` bakes into the block. Anchored to the exact shape that
 * builder emits: the pointer sits alone on its own line inside its fence.
 * The anchor matters because of the write-failure fallback: when the findings
 * file could not be written, `findingsSection` inlines the LIST in that same
 * position, and a finding entry there can itself quote a
 * `read_file(file_path="….findings.md")` line. A loose first-match would then
 * extract the QUOTATION as the pointer — and the readers diverge: coverage
 * demands a read of a path no agent was told to read (spurious
 * `findings-unread` on an already-degraded run), and retirement, worse,
 * confines-and-reads an earlier round's file, flipping `yielded` to dry and
 * retiring a chunk that just reported — the one direction this module's
 * header says it never fails. A quoted pointer inside a findings entry is
 * indented or embedded in prose, so requiring it standalone removes it. A
 * brief path (`.brief.md`) can never match the `.findings.md` suffix.
 * Shared by every reader of the pointer: the delivery floor (coverage) and
 * the retirement echo-guard both extract it from the recorded prompt rather
 * than deriving a path from the record key — a per-chunk record key and its
 * round's findings file are keyed differently, so the prompt is the only
 * source that is always right.
 */
// 記録済みの起動指示に findingsSection が埋め込んだ指摘ファイルへの参照があれば返す。
// 生成側が区切り内の独立した1行に置く正確な形式を使う。
// 書き込み失敗時は同じ場所に一覧が埋め込まれ、項目自体が read_file の .findings.md 参照を引用する場合がある。
// 最初の部分一致を採ると引用を参照先と誤認する。
// その場合、網羅性の検査では誰も読むよう指示されなかったファイルの読み取りを求め、すでに代替処理中の実行に findings-unread を誤報する。
// 担当終了の判定では、範囲内であることを確認して過去ラウンドのファイルを読み、指摘あり（yielded）を指摘なしに変え、たった今報告した担当を終了する。
// これはモジュール冒頭で避けるとした誤りである。
// 項目内の引用は字下げされるか地の文中にあり、単独行の条件で除ける。
// 指示書の .brief.md も .findings.md に一致しない。
// 網羅性の検査と、担当終了時に既出指摘を除く検査はともに記録済みプロンプトからこの参照を得る。
// チャンクごとの記録キーとラウンドの一覧ファイルは別々の規則で命名するため、プロンプトが常に正しい参照元となる。
export function findingsPointerOf(prompt: string): string | null {
  const m = /^read_file\(file_path="([^"]*\.findings\.md)"\)$/m.exec(prompt);
  return m && m[1] !== undefined ? m[1] : null;
}

/**
 * Write the findings list a verify/reverse-audit launch block points at.
 *
 * The list used to be folded verbatim into every printed block — the point was
 * a record a partial delivery cannot satisfy, and inlining made the findings
 * part of the recorded prompt. On a 12-14-chunk round that made the orchestrator
 * re-emit 65-82 KB in ONE assistant message, and the stream generating that
 * message never completed (issue #8597). So the list goes where the brief already
 * goes: on disk, named by the same digest that keys the record, read by the
 * agent. The block carries the pointer; dropping it mismatches the recorded
 * prompt exactly as dropping the list did, and the delivery floor counts the
 * read it instructs exactly as it counts the brief's — an agent that opens
 * its brief but skips this file does not clear it.
 *
 * Returns null when the write fails (a read-only tmp dir): the caller then
 * inlines the list into the block — the pre-#8597 shape — instead of
 * pointing a whole round at a file that does not exist.
 */
// 検証または逆方向の監査を始めるブロックが指す指摘一覧を書き込む。
// 以前は、部分的な配布では満たせない記録を残すため、出力する各ブロックに一覧全文を埋め込み、記録対象のプロンプトに含めた。
// 12～14チャンクのラウンドではオーケストレーターが1件のアシスタントメッセージに65～82 KBを再出力することになり、その生成ストリームが完了しなかった（#8597）。
// そこで指示書と同様にディスク上で、記録のキーと同じダイジェストに基づく名前のファイルにし、担当が読む。
// ブロックにある参照が抜けると、以前一覧が抜けたときと同様に記録と一致しない。
// 配布確認では指示書と同じくこの一覧の読み取りも必須で、指示書だけを開いても通らない。
// 一時ディレクトリが読み取り専用などで書けないときは null を返す。
// 呼び出し側は #8597 以前のように一覧をブロックに埋め込み、ラウンド全員が存在しないファイルを参照する事態を避ける。
export function writeFindingsFile(
  planPath: string,
  key: string,
  content: string,
): string | null {
  const p = findingsFilePath(planPath, key);
  try {
    mkdirSync(promptRecordDir(planPath), { recursive: true });
    writeFileSync(p, content);
  } catch (err) {
    // A read-only tmp dir must not stop a review being BUILT — and it must
    // not send a whole round pointing at a file that does not exist either:
    // null makes findingsSection inline the list (the pre-#8597 shape), so
    // the agents read what they were launched with, instead of 12-14 of
    // them burning a full round against a dead path before the delivery
    // floor fails it. Say so now: a silent miss used to leave the round
    // pointing at nothing with no notice anywhere. Safe writer: this catch
    // exists to keep the build alive, so the diagnostic must not throw out
    // of it on EPIPE (`qwen … | head`).
    // 一時ディレクトリが読み取り専用でもレビューを生成し、存在しないファイルを全員に指示しない。
    // null を返すと findingsSection が #8597 以前と同じく一覧を直接埋め込む。
    // 12～14エージェントが無効なパスで1ラウンドを費やして配布確認に失敗する代わりに、受け取った一覧を読める。
    // 以前は参照先がないことをどこにも通知しなかったので、ここで診断を出す。
    // 生成継続用の catch から EPIPE が漏れないよう、安全な出力を使う（qwen の出力を head に渡す場合など）。
    writeStderrLineSafe(
      `agent-prompt: failed to write findings file ${p}: ` +
        `${(err as Error).message} — inlining the list instead`,
    );
    return null;
  }
  return p;
}

const RULES_MARKER = '## Project rules';

/**
 * Write the brief this agent is told to read.
 *
 * The brief is not in the launch prompt, and that is deliberate. Measured on a real
 * run: asked to paste a 4 652-character prompt to each of twelve agents, the
 * orchestrator delivered 2 893 characters — it kept the head, added a preamble of
 * its own, and **cut 1 900 characters out of the middle**. It will not carry
 * fifty-five kilobytes of instructions across twelve tool calls, and telling it
 * again to do so is the same prose that has failed every time.
 *
 * So the brief goes where the diff already goes: on disk, read by the agent that
 * needs it. What the orchestrator has to carry shrinks to something it will
 * actually carry — and whether the agent read it is then a fact in the harness's
 * transcript, not a hope.
 */
// エージェントが読む指示書を書く。
// 起動プロンプトから指示書を意図的に分離している。
// 実測では、12エージェントそれぞれに4,652文字を貼るよう依頼しても、オーケストレーターが実際に送ったのは2,893文字で、冒頭を残して独自の前置きを加え、中ほどを1,900文字削った。
// 12回のツール呼び出しで55キロバイト分の指示を中継できず、文章で頼み直す方法は毎回失敗していた。
// そこで差分と同じくディスクに置き、必要な担当自身が読む。
// オーケストレーターが運ぶ量は実際に渡せる大きさになり、読んだ事実もハーネスの実行記録で確かめられる。
export function writeBrief(
  planPath: string,
  key: string,
  brief: string,
): string {
  const p = briefPath(planPath, key);
  // Refuse the rules downgrade. The launch prompt POINTS at this file and never
  // mentions the rules, so rebuilding a rules-bearing brief without --rules
  // leaves the recorded launch byte-identical: every delivery check keeps
  // passing while the project's review rules silently vanish from the one file
  // the agent treats as authoritative. Reproduced upstream; refused here, at the
  // single choke point both the single-role and roster builds pass through.
  // 規則を減らす再生成を拒否する。
  // 起動指示はこのファイルを指すだけで規則本文を含まないため、規則入りの指示書を --rules なしで作り直しても起動記録はバイト単位で同じまま。
  // 配布検査がすべて通ったまま、担当が正本とみなす唯一のファイルからレビュー規則が消えてしまう。
  // 上流で再現したため、単一の役割と名簿からの生成がともに通るここで拒否する。
  let hadRules = false;
  try {
    hadRules = readFileSync(p, 'utf8').includes(RULES_MARKER);
  } catch {
    // No existing brief — nothing to downgrade.
    // 既存の指示書がなく、取り除かれる規則もない。
  }
  if (hadRules && !brief.includes(RULES_MARKER)) {
    throw new Error(
      `agent-prompt: rebuilding "${key}" without --rules would overwrite a ` +
        `rules-bearing brief with a rules-free one, and no delivery check ` +
        `could see it — the launch prompt only points at the brief. Pass the ` +
        `same --rules file as the original build; to intentionally start a ` +
        `rules-free review, delete ${promptRecordDir(planPath)} first.`,
    );
  }
  try {
    mkdirSync(promptRecordDir(planPath), { recursive: true });
    writeFileSync(p, brief);
  } catch {
    // Same reasoning as recordPrompt: a read-only tmp dir fails at the check, where
    // a reader can act on it, not here.
    // recordPrompt と同じ理由で、一時ディレクトリが読み取り専用なら、読者が対応できる検査時に失敗を知らせる。
  }
  return p;
}

/** Record the prompt `key` was built with. Best-effort: never fails a build. */
// 指定のキー用に生成したプロンプトを記録する。
// 記録に失敗しても生成は継続する。
export function recordPrompt(
  planPath: string,
  key: string,
  prompt: string,
): void {
  try {
    const dir = promptRecordDir(planPath);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fileFor(key)), prompt);
  } catch {
    // A read-only tmp dir must not stop a review from being *built*. The check
    // that reads these back reports "no prompt was recorded" and fails there,
    // where a reader can act on it, rather than here.
    // 一時ディレクトリが読み取り専用でもレビューの生成を続ける。
    // 記録を読む検査が「プロンプトの記録がない」と報告し、読者が対応できるその段階で失敗する。
  }
}

/**
 * Every prompt this plan's builder emitted, keyed as it was recorded.
 *
 * `sinceMs` is the same fence every other reader of this directory applies —
 * the plan's mtime. Nothing clears the record dir, and a run that dies
 * mid-review leaves its records beside the retry's (the CI retry re-runs the
 * review at the SAME plan path, under a freshly-captured plan): a record file
 * older than the plan belongs to that dead attempt. A caller that reads
 * records as OBLIGATIONS (coverage: "an agent was owed for this key") passes
 * nothing — an obligation is not less owed for being stale, and dropping one
 * would excuse the agent it demands. A caller that reads them as HISTORY
 * (retirement) must pass the fence, or the dead attempt's records shadow the
 * live ones.
 */
// この計画の生成側が出力した全プロンプトを記録時のキーで返す。
// sinceMs は他の読み取り側も使う時刻の境界、すなわち計画の更新時刻。
// 記録ディレクトリは消去されないため、途中で中断した実行の記録が再試行の記録と並んで残る。
// CI の再試行は同じ計画パスで計画を取り直すので、計画より古い記録は中断した試行のもの。
// 網羅性検査のように記録を「このキーに担当が必要だった」という要件として読む場合は境界を渡さない。
// 古くても要件は消えず、除外すれば必要な担当の不在を見逃す。
// 担当終了の判断で履歴として読む場合は境界を渡し、中断済みの記録が現行分を隠さないようにする。
export function readRecordedPrompts(
  planPath: string,
  sinceMs?: number,
): Map<string, string> {
  const out = new Map<string, string>();
  const dir = promptRecordDir(planPath);
  let names: string[];
  try {
    // Sorted: this module reasons per-record and pairs records against
    // transcripts, and a filesystem-order walk (`readdir` is filename-hash
    // order on ext4, not insertion order) makes the analysis order-sensitive —
    // e.g. which record's state poisons a shared cache first. A deterministic
    // walk removes that whole class.
    // 記録はソートする。
    // 各記録を実行記録と組にして扱うため、ファイルシステム順では分析が順序に左右される。
    // 例えば共有キャッシュにどの記録の状態が最初に残るかが変わる。
    // ext4 の readdir は挿入順でなくファイル名のハッシュ順なので、走査順を固定してこうした違いをなくす。
    names = readdirSync(dir).sort();
  } catch {
    return out; // Never run, or nothing to record. The caller decides what that means.（未実行か記録対象がなかった。その意味は呼び出し側が判断する。）
  }
  for (const name of names) {
    // `.txt` is the launch prompt — the thing the orchestrator must deliver
    // verbatim. `.brief.md` beside it is the agent's own reading, and is not what
    // the delivery check compares against.
    // .txt はオーケストレーターがそのまま届けるべき起動指示。
    // 隣の .brief.md は担当自身が読む指示書で、配布検査の比較対象には含めない。
    if (!name.endsWith('.txt')) continue;
    try {
      let key: string;
      try {
        key = decodeURIComponent(name.slice(0, -4));
      } catch {
        continue; // Not a name this module wrote.（このモジュールが書き込んだファイル名ではない。）
      }
      const file = join(dir, name);
      if (sinceMs !== undefined && statSync(file).mtimeMs < sinceMs) continue;
      out.set(key, readFileSync(file, 'utf8'));
    } catch {
      /* raced with a cleanup */
      // クリーンアップと競合した。
    }
  }
  return out;
}

/**
 * Was `built` delivered to the agent intact?
 *
 * **You may add. You may not remove, alter, or reorder.** Every line the builder
 * emitted has to turn up in the delivered prompt, in the order it was emitted.
 * Anything the caller puts *between* them is its own business.
 *
 * The first version of this was a straight substring test, and it was wrong in a
 * way that would have been worse than no check at all. Dogfooded on a Step 3B
 * review, it failed all nine agents — and both differences were legitimate:
 *
 *   - the caller had inserted **the one-sentence summary of the change that the
 *     skill explicitly tells it to add**, which breaks contiguity by construction;
 *   - and it had reflowed a hard-wrapped sentence onto one line, which changes not
 *     one character of meaning.
 *
 * A gate that fires on a correct run is a gate that gets talked around — this
 * skill has the dogfood transcript of a model doing exactly that, reasoning its way
 * past a refusal it had decided was noise. Precision here is not politeness; it is
 * the difference between a check that works and a check that trains the reader to
 * ignore it.
 *
 * So: normalize whitespace away entirely (a wrap is not an edit), then walk the
 * built lines and require each to appear at or after the last one's position.
 */
// 生成した指示が完全に届いたかを調べる。
// 追記だけを許し、削除・変更・並べ替えは許さない。
// 生成した各行が出力順に現れれば、呼び出し側は行間に文を追加できる。
// 初版は連続する部分文字列を探し、Step 3B の実レビューで9エージェント全員を誤って拒否した。
// 一つはスキルが求める変更の1文要約が途中に挿入されたこと、もう一つは手動改行された文が意味を変えずに1行にまとまったことによる。
// 正しい実行も拒否する検査には従わなくなり、このスキルの実行記録でも、モデルは誤報だと判断した拒否を無視して進んだ。
// 正確さが、検査が働くか、読み手が検査を無視するようになるかを分ける。
// そこで空白の違いを正規化し、生成時の各行が前の一致位置以降に順に現れるかを確かめる。
export function wasDeliveredVerbatim(
  launchPrompt: string,
  built: string,
): boolean {
  return deliveredVerbatim(flattenPrompt(launchPrompt), built);
}

/**
 * `wasDeliveredVerbatim` with the launch prompt already put through
 * `flattenPrompt`. The family exists for the one caller that pairs MANY
 * records against MANY transcripts (the retirement scheduler): flattening is
 * the expensive half of the check, and a caller that flattens each launch
 * once pays it per transcript instead of per (record, transcript) pair — a
 * few thousand full-prompt passes on the run the scheduler was built for,
 * all before the round is admitted. Same contract, same failure modes.
 */
// 起動指示側にあらかじめ flattenPrompt を適用した wasDeliveredVerbatim。
// 多数の記録と多数の実行記録を組み合わせる担当終了スケジューラーのために用意した。
// 平坦化が比較のうち高コストな部分で、起動ごとに1回行えば、記録と実行記録の組ごとに繰り返さずに済む。
// 想定された実行では、ラウンドを受け付ける前だけでプロンプト全文を数千回走査していた。
// 判定条件も失敗の扱いも同じ。
export function deliveredVerbatim(
  flattenedLaunch: string,
  built: string,
): boolean {
  if (built.trim().length === 0) return false;
  return deliveredVerbatimLines(flattenedLaunch, promptLines(built));
}

/**
 * `deliveredVerbatim` with BOTH halves pre-flattened: the launch through
 * `flattenPrompt`, the built prompt through `promptLines`. The scheduler
 * hoists each record's `promptLines` alongside each transcript's flatten, so
 * the pairing walk re-splits neither side — on the 6-chunk x 4-prior-round
 * shape the old per-pair record flatten re-split every record's whole folded
 * prompt (cumulative findings list included) once per candidate.
 */
// 双方を事前処理した deliveredVerbatim。
// 起動指示を flattenPrompt、生成指示を promptLines に通す。
// スケジューラーは各記録の行分割結果と各実行記録の平坦化結果を外で一度算出し、組み合わせごとには再分割しない。
// 以前は6チャンクと過去4ラウンドの例で、累積指摘一覧を含む整形済み指示の全体を、各候補について毎回行に分け直していた。
export function deliveredVerbatimLines(
  flattenedLaunch: string,
  builtLines: string[],
): boolean {
  // A zero-byte record is not a prompt, and the loop below would be vacuously
  // true for it (no lines) — the check would pass every agent, and the roster
  // would credit a role to whichever transcript it happened to look at first.
  // `recordPrompt` swallows its write errors by design (a read-only tmp dir
  // must not stop a review being *built*), so an empty file is exactly what a
  // partial write leaves behind. It is the one input that must fail closed.
  // 0バイトの記録はプロンプトではない。
  // 行がないため下のループだけならどのエージェントも合格し、名簿が最初に調べた実行記録に役割を割り当ててしまう。
  // recordPrompt は、読み取り専用の一時ディレクトリでもレビューを生成できるよう書き込みエラーを外に返さない。
  // 途中までの書き込みが空ファイルとして残ることがあるので、この入力だけは必ず拒否する。
  if (builtLines.length === 0) return false;
  let at = 0;
  for (const line of builtLines) {
    const i = flattenedLaunch.indexOf(line, at);
    if (i === -1) return false;
    at = i + line.length;
  }
  return true;
}

/**
 * Whitespace collapsed to single spaces: a re-wrap is not an edit. What
 * `deliveredVerbatim` expects its launch side to have been put through.
 */
// 空白の連続を空白1文字にまとめる。
// 改行位置の変更は編集とみなさない。
// deliveredVerbatim は起動指示側にこの処理を済ませてあると想定する。
export function flattenPrompt(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** The built prompt's lines, whitespace-normalized, blanks dropped. */
// 生成したプロンプトの各行。
// 空白を正規化し、空行を除く。
export function promptLines(built: string): string[] {
  return built
    .split('\n')
    .map((l) => flattenPrompt(l))
    .filter((l) => l.length > 0);
}
