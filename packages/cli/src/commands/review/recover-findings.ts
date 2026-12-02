/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Hand a resumed run the interrupted attempt's agent results, from the
// harness's records — never from the orchestrator's memory of them.
//
// A review's findings normally live only in the orchestrator's context: each
// agent returns inline, and no file carries the returns. A resumed run is a
// NEW session, so that context is gone — but the harness's transcripts are
// not, and each one ends with the agent's own final text. This command pairs
// the CLI's prompt records with those transcripts (the same two-author proof
// `check-coverage` runs on) and writes the certified agents' final texts to a
// file the resumed orchestrator reads back.
//
// It is an assessment, not a gate: exit 0 with whatever could be recovered,
// and `check-coverage` remains the authority on what is still owed. The one
// hard failure is missing transcript infrastructure — a resume with no
// evidence to read should say so rather than print an empty recovery.
//
// 日本語
// 再開した実行に、中断された試行のエージェント結果を渡す。ハーネスの記録から取り出し、
// オーケストレーターの記憶からは決して取らない。
//
// レビューの指摘は通常、オーケストレーターのコンテキストの中にしか存在しない。各エージェントはインラインで結果を返し、
// その返り値を保持するファイルは無い。再開した実行は「新しい」セッションなのでそのコンテキストは失われているが、
// ハーネスのトランスクリプトは残っており、各トランスクリプトはエージェント自身の最終テキストで終わる。
// このコマンドは CLI のプロンプト記録とそれらのトランスクリプトを対応付け（`check-coverage` が使うのと同じ
// 「2 者の作者による証明」）、認定されたエージェントの最終テキストを、再開後のオーケストレーターが読み戻すファイルに書く。
//
// これは評価であってゲートではない: 回収できたものが何であれ exit 0 で終わり、まだ残っている作業の判断は
// 引き続き `check-coverage` が権威を持つ。唯一の致命的な失敗はトランスクリプト基盤が無いことで、読むべき証拠が
// 無い再開は、空の回収結果を出力するのではなくその旨を伝えるべきである。
//
// 【補足】このファイルの役割: `qwen review recover-findings` サブコマンドの実装。/review スキル（SKILL.md）の
// `--resume` 分岐で、`fetch-pr --resume` が `resumed: true` を返した後のセットアップ一括実行の一員として呼ばれる。
// 処理の概要:
//   1. plan レポート（fetch-pr の出力）を読み、その mtime を「この実行の起点（epoch）」とする
//   2. CLI が記録したプロンプト（prompt-record）とハーネスのトランスクリプトを読み、逐語的に届いたものを対応付ける
//   3. meetsBar() で、各トランスクリプトが本番パイプラインと同じ認定基準を満たすか判定する
//   4. 認定された最終テキストを Markdown（--out）に、統計を JSON（stdout）に出す
// 関連: ./lib/transcripts.ts、./lib/prompt-record.ts、./lib/certification.ts、./lib/coverage.ts、check-coverage.ts。
// 【補足】「2 者の作者による証明」とは、プロンプトは CLI が書き（記録）、実際の起動と実行はハーネスが書いた
// （トランスクリプト）という、出どころの異なる 2 つの記録が一致することで、モデルの自己申告に頼らず確認する考え方【推測】。

import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { CommandModule } from 'yargs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  readRunTranscripts,
  TranscriptsUnavailableError,
  type AgentRecord,
} from './lib/transcripts.js';
import {
  promptRecordDir,
  readRecordedPrompts,
  deliveredVerbatimLines,
  flattenPrompt,
  promptLines,
  findingsPointerOf,
} from './lib/prompt-record.js';
import { priorSessionIds } from './lib/run-ledger.js';
import { assignedChunk, pointedAt } from './lib/coverage.js';
import {
  chunkOfKey,
  declaresOwnUncoverable,
  openedBrief,
  readFindingsPointer,
} from './lib/certification.js';
import { readBudgetStop, type BudgetStop } from './lib/deadline.js';

// 【補足】yargs の引数: --plan（fetch-pr の plan レポートのパス）と --out（回収結果 Markdown の書き出し先）。
interface RecoverFindingsArgs {
  plan: string;
  out: string;
}

/** One findings list a prior round left on disk, named by its record key. （前のラウンドがディスクに残した指摘リスト 1 つ。記録キーで名前が付いている） */
interface FindingsFileEntry {
  key: string;
  path: string;
  /** The `--round-<k>` baked into the key, when the key carries one. （キーに埋め込まれた `--round-<k>` の値。キーに含まれる場合のみ） */
  round: number | null;
}

// 【補足】コマンドの結果。stdout に JSON 1 行で出力され、スキルの手順（LLM）がこれを読んで次の行動を決める。
// `schemaVersion: 1` はリテラル型で、値 1 しか取れない（形式の版番号を型で固定している）。
export interface RecoverFindingsResult {
  schemaVersion: 1;
  out: string;
  /** Keys whose agent was certified and whose final text was recovered. （エージェントが認定され、最終テキストを回収できたキー） */
  recoveredKeys: string[];
  /** Keys the CLI built a prompt for with no certifiable transcript. （CLI がプロンプトを作ったが、認定できるトランスクリプトが無いキー） */
  missingKeys: string[];
  /**
   * Every `.findings.md` in the record dir whose path a CERTIFIED
   * transcript's recorded prompt points at — the model-state snapshots.
   * The record dir is attempt-1-writable, and a planted list the mtime
   * fence admits would otherwise be relayed as the interrupted attempt's
   * own cumulative state; the pointer a certified agent was launched with
   * is the authorship corroboration, and a file it names nowhere is not
   * enumerated.
   *
   * 日本語
   * 記録ディレクトリ内の `.findings.md` のうち、「認定済み」トランスクリプトの記録プロンプトがそのパスを指しているもの
   * すべて（モデルの状態のスナップショット）。記録ディレクトリは試行 1 から書き込めるため、mtime の柵を通過する
   * 仕込まれたリストがあると、それが中断された試行自身の累積状態として中継されてしまう。認定されたエージェントの
   * 起動時に渡されたポインタが作者性の裏付けであり、どこからも指されていないファイルは列挙しない。
   */
  findingsFiles: FindingsFileEntry[];
  /** Highest round among certified reverse-audit agents, null if none. （認定済み reverse-audit エージェントの最大ラウンド。無ければ null） */
  latestReverseAuditRound: number | null;
  /** The budget-stop marker still standing, if any (round-cap survives). （まだ有効な予算停止マーカー。あれば（ラウンド上限は持ち越される）） */
  budgetStop: BudgetStop | null;
  /** How many earlier sessions the run ledger names. （実行台帳（run ledger）に記された以前のセッション数） */
  priorSessions: number;
  /**
   * The errno when the prompt-record directory could not be listed, else
   * null. An empty recovery and an unreadable one must not print alike: the
   * first says the interrupted attempt achieved nothing, the second says
   * this run cannot tell.
   *
   * 日本語
   * プロンプト記録ディレクトリを列挙できなかったときの errno。それ以外は null。回収結果が空なのと、読めなかったのとは
   * 同じ表示にしてはならない。前者は「中断された試行は何も成し遂げなかった」、後者は「この実行には分からない」を意味する。
   */
  recordDirUnreadable: string | null;
}

// 【補足】キー中の `--round-<数字>`（後ろに `--` が続くか末尾）を捕捉する正規表現。例: `reverse-audit--chunk-13--round-2--<digest>` → 2。
const ROUND_IN_KEY_RE = /--round-(\d+)(?:--|$)/;

/**
 * Certify one transcript against one built prompt — the SAME bar the live
 * pipeline holds a launch to, branch for branch.
 *
 * It used to be a re-implementation, and re-implementing a bar means drifting
 * from it: five review rounds found five branches where the copy was weaker
 * than the original. The atoms now come from `lib/certification.ts` — the
 * one definition each of the chunk-scoped uncoverable veto, the
 * brief-opened floor, and the findings-pointer read — so what remains here
 * is only the composition recovery needs (the `returned` field read among
 * them).
 *
 * 日本語
 * 1 つのトランスクリプトを 1 つの組み立て済みプロンプトに対して認定する。本番パイプラインが起動に課すのと「同じ」基準を、
 * 分岐ごとに適用する。
 *
 * 以前は再実装だったが、基準を再実装すればずれていく。5 回のレビューラウンドで、写しが元より弱い分岐が 5 つ見つかった。
 * 現在は部品を `lib/certification.ts` から取る（チャンク単位の「カバー不能」拒否、ブリーフを開いたことの下限、
 * 指摘ポインタの読み取りのそれぞれ唯一の定義）。ここに残るのは、回収処理に必要な組み合わせ方
 * （その中での `returned` フィールドの読み取り）だけである。
 *
 * 【補足】判定順: returned → 自チャンクのカバー不能宣言 → ブリーフを開いたか → 役割別の下限
 * （チャンク役割なら差分を読んだか、それ以外は指摘リストのポインタを読んだか＋差分の読み取り）。
 * 1 つでも欠ければ false（認定しない）。
 */
function meetsBar(
  rec: AgentRecord,
  planPath: string,
  key: string,
  builtPrompt: string,
  plan: { chunks: Array<{ id: number; startLine: number; endLine: number }> },
): boolean {
  // RETURNED first, like every certification consumer: `finalText` keeps the
  // last non-empty assistant text, which includes progress narrated between
  // tool calls, and a mid-flight-dead agent's narration must not be handed
  // to the resumed orchestrator as certified final text.
  // 認定を使う他のすべての処理と同様、まず「返却したか（RETURNED）」を見る。`finalText` は最後の空でない
  // アシスタントテキストを保持し、ツール呼び出しの合間に語られた進捗も含む。途中で死んだエージェントの語りを、
  // 認定済みの最終テキストとして再開後のオーケストレーターに渡してはならない。
  if (!rec.returned) return false;
  // The DUTY chunk — the territory whose diff read the key demands — comes
  // from the key, with the prompt as fallback: recovery is matching a record
  // to a KEY the CLI built, which names the chunk directly.
  // 「責務」チャンク（キーが差分の読み取りを要求する範囲）はキーから求め、プロンプトを予備とする。
  // 回収処理は記録を CLI が作った「キー」に対応付けることであり、キーはチャンクを直接名指しするからである。
  const chunk = chunkOfKey(key) ?? assignedChunk(rec);
  // The VETO chunk is the record's OWN assignment — `assignedChunk(rec)`,
  // exactly as both pipeline authorities key it (coverage's walk and its
  // `certifies()`). A per-chunk audit key names a chunk, but the production
  // per-chunk audit prompt carries no `chunk N of M` line, and keying the
  // veto on the KEY's chunk dropped a certified auditor whose final text
  // QUOTED its own chunk's declaration (the briefs mandate verbatim
  // quoting) — while coverage counted the same record as recovered work:
  // two authorities of one pipeline answering oppositely about one
  // transcript. `latestReverseAuditRound` regressed with the drop and the
  // resumed run restarted a round the dead attempt had completed.
  // 「拒否」判定のチャンクは、記録「自身」の割り当て `assignedChunk(rec)` とする。パイプラインの 2 つの権威
  // （coverage の走査とその `certifies()`）がキーにしているのと全く同じである。チャンク単位の監査キーはチャンクを名指しするが、
  // 本番のチャンク単位監査プロンプトには `chunk N of M` の行が無い。拒否をキーのチャンクで判定していたため、最終テキストで
  // 自分のチャンクの宣言を「引用した」（ブリーフは逐語引用を義務付けている）認定済み監査役を落としてしまい、一方で coverage は
  // 同じ記録を回収済みの作業と数えていた。1 つのパイプラインの 2 つの権威が、1 つのトランスクリプトについて逆の答えを出したのである。
  // その脱落で `latestReverseAuditRound` が後退し、再開した実行は死んだ試行が完了していたラウンドをやり直した。
  if (declaresOwnUncoverable(rec, assignedChunk(rec))) return false;
  // EVERY role opens its brief — the live walk gates `ok` on `unreadBriefs`
  // for chunk agents too: the brief carries the severity bar, the finding
  // format and the project's own rules, and a chunk agent that skipped it
  // reviewed against rules it never saw.
  // 「すべての」役割がブリーフを開く。本番の走査はチャンクエージェントについても `ok` を `unreadBriefs` で判定する。
  // ブリーフには重大度の基準、指摘の書式、プロジェクト独自のルールが書かれており、それを飛ばしたチャンクエージェントは
  // 見てもいないルールでレビューしたことになる。
  if (!openedBrief(rec, planPath, key)) return false;
  if (/^chunk-\d+$/.test(key)) {
    // The chunk ROLE only — its proof of territory is the diff it opened,
    // and its prompt names no findings list. Keyed on the exact bare form:
    // `chunk !== null` also matched per-chunk VERIFY shards
    // (`verify--chunk-N--…`), certifying them on a diff read alone and
    // skipping the findings floor coverage's `deliveryOf` holds every
    // verify key to.
    // チャンク「役割」のみ。担当範囲の証明は開いた差分であり、プロンプトは指摘リストを名指ししない。
    // キーの厳密な素の形で判定する: `chunk !== null` だとチャンク単位の VERIFY シャード（`verify--chunk-N--…`）にも一致し、
    // 差分を読んだだけで認定して、coverage の `deliveryOf` がすべての verify キーに課す指摘の下限を飛ばしてしまった。
    return rec.diffToolCalls > 0;
  }
  // The chunk-less roles (whole-diff auditors) have no chunk floor, but the
  // live walk still holds them to the reads their OWN prompt spelled out —
  // pointed at diff lines and never opened the diff is `unopenedAgents`
  // there. Mirrored here, or a round-level auditor that opened the brief
  // and the findings list but never the diff certifies, its round counts
  // as reviewed, and the territory is never relaunched.
  // チャンクを持たない役割（差分全体の監査役）にはチャンクの下限は無いが、本番の走査では「自分の」プロンプトが
  // 明記した読み取りは要求される。差分行を指されたのに差分を開かなかった場合、そちらでは `unopenedAgents` になる。
  // ここでも同じにする。そうしないと、ブリーフと指摘リストは開いたが差分を開かなかったラウンド単位の監査役が認定され、
  // そのラウンドがレビュー済みと数えられ、その範囲は二度と再起動されない。
  const chunklessFloor =
    pointedAt(builtPrompt, plan).length === 0 || rec.diffToolCalls > 0;
  // The findings floor keys on the POINTER the recorded prompt names — not a
  // path derived from the record key, which never matches for per-chunk
  // reverse-audit keys (their findings file is keyed without the chunk).
  // Deriving from the key made the floor silently vanish for exactly those
  // auditors, and compose-time then ruled the same key `findings-unread`.
  // 指摘の下限は、記録プロンプトが名指しする「ポインタ」で判定する。記録キーから導いたパスではない。後者は
  // チャンク単位の reverse-audit キーでは決して一致しない（その指摘ファイルはチャンクを含まないキーで名付けられる）。
  // キーから導いていたため、まさにその監査役で下限が黙って消え、compose 時には同じキーが `findings-unread` と判定された。
  const pointer = findingsPointerOf(builtPrompt);
  if (!readFindingsPointer(rec, pointer)) return false;
  return chunk !== null ? rec.diffToolCalls > 0 : chunklessFloor;
}

// 【補足】回収処理の本体（テストからも直接呼ばれる）。env は既定で process.env だが、テストでは差し替えられる
// （依存性注入の簡易版）。トランスクリプト基盤が無い場合 readRunTranscripts が TranscriptsUnavailableError を投げる。
export function recoverFindings(
  args: RecoverFindingsArgs,
  env: NodeJS.ProcessEnv = process.env,
): RecoverFindingsResult {
  const planPath = args.plan;
  const outPath = resolve(args.out);
  if (outPath === resolve(planPath)) {
    throw new Error('--out must not overwrite the plan');
  }
  let planRaw: unknown;
  try {
    planRaw = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `could not read the plan report ${planPath}: ${(err as Error).message}`,
    );
  }
  // 【補足】plan は信頼できない JSON なので、必要なフィールドだけを unknown として取り出し、filter の型述語
  // （`(c): c is {...} =>`）で形を確認したチャンクだけを残す。
  const plan = planRaw as { diffPathAbsolute?: unknown; chunks?: unknown };
  const planChunks = {
    chunks: (Array.isArray(plan.chunks) ? plan.chunks : []).filter(
      (c): c is { id: number; startLine: number; endLine: number } =>
        typeof c === 'object' &&
        c !== null &&
        typeof (c as { id?: unknown }).id === 'number' &&
        typeof (c as { startLine?: unknown }).startLine === 'number' &&
        typeof (c as { endLine?: unknown }).endLine === 'number',
    ),
  };
  const diffPath =
    typeof plan.diffPathAbsolute === 'string' && plan.diffPathAbsolute !== ''
      ? plan.diffPathAbsolute
      : undefined;
  const sinceMs = statSync(planPath).mtimeMs;
  // The plan mtime is this run's epoch. Nothing clears the record dir, and a
  // resume re-runs the review at the SAME plan path, so an unfenced read
  // would enumerate keys earlier runs of this PR built — `missingKeys` would
  // name obligations this run does not owe. The trusted writers here (the
  // CLI and the developer) never rewind that mtime, so the fence is a plain
  // staleness cut, not an integrity check.
  // plan の mtime がこの実行の起点（epoch）である。記録ディレクトリを消すものは無く、再開は「同じ」plan パスでレビューを
  // やり直すので、柵の無い読み取りはこの PR の以前の実行が作ったキーまで列挙してしまう。`missingKeys` が、この実行が負っていない
  // 義務を挙げることになる。ここで信頼される書き手（CLI と開発者）はその mtime を巻き戻さないので、この柵は
  // 単なる古さの切り捨てであって、改ざん検査ではない。
  const built = readRecordedPrompts(planPath, sinceMs);
  // The current session has launched nothing yet when this runs — that is
  // the point of running it — so its missing transcript dir is the expected
  // state, not the infrastructure failure it would be for check-coverage.
  // これが実行される時点で、現在のセッションはまだ何も起動していない（それが実行する目的でもある）。
  // そのためトランスクリプトディレクトリが無いのは想定どおりの状態であり、check-coverage の場合のような基盤の失敗ではない。
  const records = readRunTranscripts(planPath, sinceMs, env, diffPath, {
    currentDirOptional: true,
  });

  // Pair each transcript with the built prompts it delivered verbatim. The
  // injectivity rule is retirement's: a transcript that matches MORE THAN ONE
  // built prompt certifies none of them — "one agent taking a stack of
  // chunks" must not resurface on the recovery path.
  // Flatten each launch once and split each built prompt once: the pairing
  // is N×M, and `wasDeliveredVerbatim` would otherwise redo both halves of
  // that work on every pair (the helper family exists for exactly this).
  //
  // 日本語
  // 各トランスクリプトを、それが逐語的に届けた組み立て済みプロンプトと対応付ける。単射性の規則は retirement のものと同じ:
  // 2 つ以上の組み立て済みプロンプトに一致したトランスクリプトは、そのどれも認定しない。
  // 「1 つのエージェントがチャンクの束を引き受ける」形を回収経路で復活させてはならない。
  // 各起動を 1 回だけ平坦化し、各組み立て済みプロンプトを 1 回だけ行分割する。対応付けは N×M なので、
  // そうしないと `wasDeliveredVerbatim` が組ごとに両方の処理をやり直す（ヘルパー群はまさにこのためにある）。
  // 【補足】Map はキーの挿入順を保つ（Java の LinkedHashMap 相当）。matchesOf はオブジェクト（AgentRecord）を
  // キーにしており、参照の同一性で比較される。
  const builtLines = new Map<string, string[]>();
  for (const [key, prompt] of built) {
    if (prompt.trim() === '') continue;
    builtLines.set(key, promptLines(prompt));
  }
  const matchesOf = new Map<AgentRecord, string[]>();
  for (const rec of records) {
    const launch = flattenPrompt(rec.launchPrompt);
    const keys: string[] = [];
    for (const [key, lines] of builtLines) {
      if (deliveredVerbatimLines(launch, lines)) keys.push(key);
    }
    matchesOf.set(rec, keys);
  }

  // Certified transcripts PER KEY. The injectivity rule is retirement's: a
  // transcript that matched MORE THAN ONE built prompt (one agent taking a
  // stack of chunks) certifies none of them. A legitimate relaunch can leave
  // two certified transcripts for one key; the newest by mtime is the
  // interrupted attempt's latest word, so it wins.
  // キーごとの認定済みトランスクリプト。単射性の規則は retirement のもの: 2 つ以上のプロンプトに一致したトランスクリプト
  // （1 エージェントがチャンクの束を引き受けた）はどれも認定しない。正当な再起動では 1 つのキーに 2 つの認定済み
  // トランスクリプトが残りうる。mtime が最新のものが中断された試行の最後の言葉なので、それを採用する。
  const recovered = new Map<string, AgentRecord>();
  const recoveredMtime = new Map<string, number>();
  for (const [rec, keys] of matchesOf) {
    if (keys.length !== 1) continue; // unmatched, or the injectivity refusal （一致なし、または単射性による拒否）
    const key = keys[0];
    if (!meetsBar(rec, planPath, key, built.get(key) ?? '', planChunks)) {
      continue;
    }
    if (rec.finalText.trim() === '') continue;
    const prior = recoveredMtime.get(key);
    if (prior === undefined || rec.mtimeMs > prior) {
      recovered.set(key, rec);
      recoveredMtime.set(key, rec.mtimeMs);
    }
  }

  const recoveredKeys = [...recovered.keys()].sort();
  const missingKeys = [...built.keys()]
    .filter((k) => built.get(k)?.trim() !== '' && !recovered.has(k))
    .sort();

  // The findings lists a CERTIFIED agent was actually pointed at: the
  // pointer each recovered key's recorded prompt carries. The enumeration
  // below admits only these — the record dir is attempt-1-writable, and a
  // planted `.findings.md` the mtime fence admits is exactly the foreign
  // state this corroboration keeps out.
  // 「認定済み」エージェントが実際に指された指摘リスト、つまり回収した各キーの記録プロンプトが持つポインタ。
  // 下の列挙はこれだけを認める。記録ディレクトリは試行 1 から書き込めるため、mtime の柵を通る仕込まれた
  // `.findings.md` こそ、この裏付けが締め出す外来の状態である。
  const corroboratedFindings = new Set<string>();
  for (const key of recoveredKeys) {
    const pointer = findingsPointerOf(built.get(key) ?? '');
    if (pointer !== null) corroboratedFindings.add(resolve(pointer));
  }

  // The findings lists earlier rounds wrote — the on-disk snapshots of the
  // orchestrator's cumulative state. Enumerated from the record dir the CLI
  // owns; names decode back to keys exactly (they were percent-encoded).
  // 前のラウンドが書いた指摘リスト。オーケストレーターの累積状態のディスク上のスナップショットである。
  // CLI が所有する記録ディレクトリから列挙する。ファイル名はパーセントエンコードされているので、正確にキーへ復号できる。
  const recordDir = promptRecordDir(planPath);
  const findingsFiles: FindingsFileEntry[] = [];
  let names: string[] = [];
  let recordDirUnreadable: string | null = null;
  try {
    names = readdirSync(recordDir).sort();
  } catch (err) {
    names = [];
    // "Could not look" and "there was nothing" print identically otherwise:
    // an empty recovery on a run whose records are unreachable would read as
    // an interrupted attempt that had simply achieved nothing.
    // こうしないと「見られなかった」と「何も無かった」が同じ表示になる。記録に到達できない実行の空の回収結果は、
    // 単に何も成し遂げなかった中断試行のように読めてしまう。
    // 【補足】ENOENT（ディレクトリが存在しない）は「記録が無い」の正常ケースとして扱い、それ以外の errno だけを報告する。
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      recordDirUnreadable = code ?? (err as Error).message;
    }
  }
  for (const name of names) {
    if (!name.endsWith('.findings.md')) continue;
    let key: string;
    try {
      key = decodeURIComponent(name.slice(0, -'.findings.md'.length));
    } catch {
      continue;
    }
    // The fix auditor's INPUT rides this same digest-named channel, and a
    // certified fix-audit transcript corroborates its own pointer (its one
    // input read clears the findings floor), so the file would pass every
    // fence below and — newest by mtime at resume time — be handed on as the
    // interrupted run's cumulative state: only the `fixed` subset plus raw
    // hunks, every other finding dropped. It is an input, not a findings
    // list; only verify/reverse-audit lists are cumulative state.
    // fix 監査役の「入力」も同じダイジェスト名の経路を通る。認定済みの fix-audit トランスクリプトは自分のポインタを裏付ける
    // （入力を 1 回読めば指摘の下限を満たす）ので、そのファイルは下のすべての柵を通り、再開時に mtime が最新であるため
    // 中断された実行の累積状態として渡されてしまう。中身は `fixed` の部分集合と生のハンクだけで、他の指摘はすべて落ちている。
    // これは入力であって指摘リストではない。累積状態なのは verify/reverse-audit のリストだけである。
    if (key.startsWith('fix-audit--')) continue;
    const path = join(recordDir, name);
    // lstat, never stat: a symlink is not the file it points at. `statSync`
    // would fence on the TARGET's mtime — attacker-chosen — and the read
    // the resumed orchestrator makes would follow the link out of the
    // record dir entirely, `resolve()` being lexical. Only a regular file
    // of this dir can be a findings list this run may hand on.
    // stat ではなく lstat を使う: シンボリックリンクはリンク先のファイルそのものではない。`statSync` だと攻撃者が選んだ
    // リンク「先」の mtime で柵を判定し、さらに `resolve()` は字句的な処理にすぎないので、再開後のオーケストレーターの
    // 読み取りはリンクをたどって記録ディレクトリの外へ出てしまう。この実行が渡してよい指摘リストは、
    // このディレクトリ内の通常ファイルだけである。
    // 【補足】`ReturnType<typeof lstatSync>` は関数の戻り値型を取り出すユーティリティ型（Java には無い型レベルの演算）。
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(path);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    // The run-epoch fence every reader here applies: nothing clears the
    // record dir, so a PREVIOUS review of the same PR leaves its rounds'
    // findings lists behind, and handing one to a resumed run would restore
    // a foreign attempt's state as this one's.
    // ここのすべての読み取りが適用する実行起点の柵: 記録ディレクトリを消すものは無いので、同じ PR の「以前の」レビューは
    // 各ラウンドの指摘リストを残していく。それを再開した実行に渡すと、別の試行の状態をこの試行のものとして復元してしまう。
    if (st.mtimeMs < sinceMs) continue;
    // The corroborated pointer proves a certified agent was POINTED at this
    // path — the authorship link the enumeration needs. A file no certified
    // prompt names is not this run's cumulative state and is left out.
    // 裏付けのあるポインタは、認定済みエージェントがこのパスを「指された」ことを証明する。列挙に必要な作者性の結び付きである。
    // 認定済みプロンプトのどれも名指ししないファイルはこの実行の累積状態ではないので除外する。
    if (!corroboratedFindings.has(resolve(path))) continue;
    const m = ROUND_IN_KEY_RE.exec(key);
    findingsFiles.push({
      key,
      path,
      round: m ? Number(m[1]) : null,
    });
  }

  // 【補足】回収した reverse-audit キーの最大ラウンド番号を求める。スキルの Step 5 はこの値 k の次（k+1）から再開する。
  let latestReverseAuditRound: number | null = null;
  for (const key of recoveredKeys) {
    if (!key.startsWith('reverse-audit')) continue;
    const m = ROUND_IN_KEY_RE.exec(key);
    if (!m) continue;
    const round = Number(m[1]);
    if (latestReverseAuditRound === null || round > latestReverseAuditRound) {
      latestReverseAuditRound = round;
    }
  }

  // 【補足】--out に書く Markdown を組み立てる。先頭の説明文の後、回収したキーごとに `## <key>` 見出しと最終テキストを並べる。
  const sections: string[] = [
    '# Recovered agent results',
    '',
    'Written by `qwen review recover-findings` from the harness transcripts',
    "of the interrupted attempt. Each section is one certified agent's own",
    'final text, verbatim. Findings in here still owe Step 4 verification',
    'unless a findings list already carries them as verified.',
    '',
  ];
  for (const key of recoveredKeys) {
    // The fix auditor's DISCLOSURES are not findings either: the findings
    // channel filters its input above, and the sections channel must not
    // hand its verdict back under this file's "still owe Step 4
    // verification" header — Step 6B's audit is re-run from a fresh
    // snapshot on the resumed run, so nothing is lost. The key stays in
    // `recoveredKeys` for the accounting: filtered here, at the render.
    // fix 監査役の「開示」も指摘ではない。指摘の経路は上でその入力を除いており、セクションの経路もその判定を、
    // このファイルの「まだ Step 4 の検証が必要」という見出しの下で渡してはならない。Step 6B の監査は再開した実行で
    // 新しいスナップショットから再実行されるので、何も失われない。キーは集計のため `recoveredKeys` に残し、描画時にここで除く。
    if (key.startsWith('fix-audit--')) continue;
    const rec = recovered.get(key) as AgentRecord;
    // Keys embed PR file paths (the invariant agents), and git allows
    // newlines in filenames — a raw key would let a hostile path forge
    // `## ` section boundaries in the one channel this command exists to
    // keep clean. Control characters carry no finding text; a space
    // cannot forge structure.
    // キーには PR のファイルパスが埋め込まれ（不変条件エージェント）、git はファイル名に改行を許す。生のキーのままだと、
    // 悪意あるパスが、このコマンドが清浄に保つために存在する唯一の経路で `## ` のセクション境界を偽造できてしまう。
    // 制御文字は指摘の文章を運ばず、空白では構造を偽造できない（そのため制御文字を空白に置換する）。
    const header =
      // eslint-disable-next-line no-control-regex -- control chars are exactly what must not reach the markdown
      key.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ');
    sections.push(`## ${header}`, '', rec.finalText.trim(), '');
  }
  // The sibling with the identical --plan/--out contract does this too. The
  // recovered list can be the only surviving copy of an interrupted attempt's
  // results, and a missing parent directory turned that into a raw ENOENT
  // crash — in exactly the post-mortem context this command exists for.
  // 同じ --plan/--out 契約を持つ兄弟コマンドもこうしている。回収したリストは中断された試行の結果の唯一の生き残りの
  // 写しでありうるのに、親ディレクトリが無いと生の ENOENT でクラッシュしていた。このコマンドが存在する事後処理の
  // 文脈で、まさにそれが起きていた。
  // 【補足】atomicWriteFileSync は一時ファイルに書いてから rename する原子的書き込み。noFollow: true のときは
  // --out がシンボリックリンクでもリンク先をたどらず、リンク自体を通常ファイルで置き換える。
  mkdirSync(dirname(outPath), { recursive: true });
  atomicWriteFileSync(outPath, sections.join('\n'), { noFollow: true });

  return {
    schemaVersion: 1,
    out: outPath,
    recoveredKeys,
    missingKeys,
    findingsFiles,
    latestReverseAuditRound,
    budgetStop: readBudgetStop(planPath),
    recordDirUnreadable,
    priorSessions: priorSessionIds(planPath, env).length,
  };
}

// 【補足】yargs のサブコマンド定義。packages/cli/src/commands/review.ts に登録される。
// handler は結果 JSON を stdout へ、要約を stderr へ出す。トランスクリプト基盤が無い場合だけ exitCode 1 とし、
// それ以外の例外はそのまま上位へ投げる。`.version(false)` はこのサブコマンドで --version を無効にする。
export const recoverFindingsCommand: CommandModule = {
  command: 'recover-findings',
  describe:
    'Recover the certified agent results of an interrupted review run from the harness transcripts, for a resumed run to read back',
  builder: (yargs) =>
    yargs
      .option('plan', {
        type: 'string',
        demandOption: true,
        describe: 'The plan report from Step 1 (fetch-pr output)',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe:
          'Where to write the recovered final texts (Markdown, one section per certified agent)',
      })
      .version(false),
  handler: (argv) => {
    try {
      const result = recoverFindings(argv as unknown as RecoverFindingsArgs);
      writeStdoutLine(JSON.stringify(result));
      writeStderrLine(
        `recover-findings: ${result.recoveredKeys.length} agent result(s) recovered, ` +
          `${result.missingKeys.length} still owed; wrote ${result.out}`,
      );
      if (result.recordDirUnreadable !== null) {
        writeStderrLine(
          `WARNING: the prompt-record directory could not be read ` +
            `(${result.recordDirUnreadable}); this recovery is a floor, not a ` +
            `complete account of the interrupted attempt.`,
        );
      }
    } catch (err) {
      if (err instanceof TranscriptsUnavailableError) {
        writeStderrLine(`recover-findings: ${err.message}`);
        process.exitCode = 1;
        return;
      }
      throw err;
    }
  },
};
