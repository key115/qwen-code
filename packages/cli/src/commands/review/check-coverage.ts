/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review check-coverage`: read what the review agents actually returned,
// and say which parts of the diff nobody looked at.
//
// This exists because the review approved a pull request that no agent read.
//
// Dogfooded against its own PR, the orchestrator launched 25 agents over an
// 18-chunk, 4 925-line diff. Twenty-two of them came back in under two seconds
// having made **zero tool calls**, returning about nineteen tokens each — the
// length of the words "No issues found." They had not opened the diff. The three
// that did work were the three whose jobs do not require reading it: the one that
// runs the build, the one that queries the issue tracker, the one that greps for
// tests.
//
// The prompt already had three defences against this, and all three are prose:
// every chunk agent "MUST" end with a `Covered:` receipt; the orchestrator "MUST"
// verify that every chunk carries exactly one; an agent returning "near-instantly
// with almost no output did not do its job". The run performed none of them,
// reported zero findings, wrote "Not reviewed: none", and filed an Approve.
//
// A rule a model is asked to remember is a rule that will eventually not be
// remembered — this file's whole PR is a list of proofs of that. So the check
// moves to where it cannot be forgotten: the agents' returns are handed to a
// subcommand, verbatim, and the subcommand decides what was covered. The
// orchestrator can still lie — it copies the returns — but fabricating eighteen
// receipts is an act, and every failure this skill has actually suffered has been
// an omission.
//
// 日本語
// `qwen review check-coverage`: レビューエージェントが実際に返したものを読み、
// diff のどの部分を誰も見ていないかを示す。
//
// このコマンドは、どのエージェントも読んでいないプルリクエストをレビューが承認してしまった
// 事件をきっかけに作られた。
//
// 自分自身の PR でドッグフーディング（dogfooding）したところ、オーケストレーターは
// 18 チャンク・4,925 行の diff に対して 25 個のエージェントを起動した。そのうち 22 個は
// **ツール呼び出しを 1 回もせず**に 2 秒以内に戻り、それぞれ約 19 トークン —
// 「No issues found.」という文言の長さ — を返しただけだった。diff を開いてすらいなかった。
// 実際に仕事をした 3 個は、diff を読む必要がない役割の 3 個だった。すなわち
// ビルドを実行する役、イシュートラッカーに問い合わせる役、テストを grep する役である。
//
// プロンプトにはこれに対する防御がすでに 3 つあったが、3 つとも文章（prose）だった:
// すべてのチャンクエージェントは `Covered:` レシートで終わら「なければならない」、
// オーケストレーターは各チャンクがちょうど 1 つのレシートを持つことを検証し
// 「なければならない」、「ほぼ即座にほとんど出力せずに戻ったエージェントは仕事をしていない」。
// 実行はそのどれも行わず、指摘 0 件を報告し、「Not reviewed: none」と書いて Approve を提出した。
//
// モデルに覚えておくよう頼んだルールは、いずれ覚えておかれなくなるルールである —
// このファイルを含む PR 全体がその証明の一覧になっている。そこで検査を、忘れようのない場所に
// 移す。エージェントの戻り値を一字一句そのままサブコマンドに渡し、何がカバーされたかは
// サブコマンドが決める。オーケストレーターは依然として嘘をつける（戻り値をコピーするのは
// オーケストレーターだから）が、18 個のレシートを捏造するのは意図的な行為であり、
// このスキルが実際に被った失敗はすべて「やり忘れ（omission）」だった。
//
// 【補足】このファイルの役割: `qwen review check-coverage --plan <plan> --out <json>` の
// yargs コマンド定義。実際の判定ロジックは ./lib/coverage.ts の coverageFromTranscripts() にあり、
// ハーネス自身が記録したエージェントごとのトランスクリプト（呼び出し側が書くファイルではない）を
// 読んで、チャンクのカバレッジや「盲目起動」「アイドル」「プロンプト改変」などの欠陥を集計する。
// このファイルはその結果を JSON に書き出し、標準エラーに人間（とオーケストレーター）向けの
// ERROR/NOTE を出し、問題があれば終了コード 3 を設定する。
// 登録元は packages/cli/src/commands/review.ts（`.command(checkCoverageCommand)`）。
// レビュースキル（オーケストレーター）がエージェント起動後、指摘を集約する前に呼ぶ想定。

import type { CommandModule } from 'yargs';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  ChunkPartitionError,
  coverageFromTranscripts,
  TranscriptsUnavailableError,
} from './lib/coverage.js';
import { promptRecordDir } from './lib/prompt-record.js';
import { shellQuotePath } from './lib/shell-quote.js';

// 【補足】yargs がパースした CLI 引数の形。plan は Step 1（plan-diff）が出したプランレポートの
// パス、out はカバレッジレポート JSON の出力先パス。
interface CheckCoverageArgs {
  plan: string;
  out: string;
}

/**
 * The floor a return has to clear to count as evidence of a walk.
 *
 * The whiffing agents returned ~19 tokens — "No issues found." is sixteen
 * characters. The prompt requires a no-finding return to name what it examined,
 * and its own example (`No issues found — traced all 7 changed exports to their
 * call sites; every caller compiles against the new signature`) runs to 108. So
 * the floor sits well under that: a check strict enough to reject the prompt's
 * model answer is a check that fails closed on good work, and the cost of that
 * is a relaunch of an agent that had already done its job.
 *
 * 日本語
 * 戻り値が「ちゃんと diff を歩いた（読んだ）証拠」と認められるために越えるべき下限。
 *
 * 手抜きをしたエージェントは約 19 トークンを返した — 「No issues found.」は 16 文字である。
 * プロンプトは、指摘なしの戻り値でも何を調べたかを書くよう求めており、プロンプト自身の例
 * （`No issues found — traced all 7 changed exports to their call sites; every caller
 * compiles against the new signature`）は 108 文字ある。したがって下限はそれよりかなり低く置く:
 * プロンプトの模範解答まで弾くほど厳しい検査は、良い仕事に対して fail closed（安全側に倒して失敗）
 * してしまい、その代償は、すでに仕事を終えていたエージェントの再起動になる。
 *
 * 【注意: 実装との差異】この JSDoc は「戻り値の長さの下限」を説明しているが、直下の
 * runCheckCoverage() にはそのような長さの閾値は存在しない。現在の判定はトランスクリプト上の
 * ツール呼び出し有無などで ./lib/coverage.ts 側が行っている。【推測】以前ここにあった
 * 定数の説明が、定数削除後も残ったもの。
 *
 * 【補足】runCheckCoverage の処理の流れ:
 * 1. coverageFromTranscripts() でカバレッジレポートを作る（環境・内部欠陥の例外は exit 3 で拒否）。
 * 2. レポートを --out に JSON で書き出す。
 * 3. 要約行と、各欠陥カテゴリごとの ERROR / NOTE を標準エラーに出す。
 * 4. report.ok が false なら process.exitCode = 3（オーケストレーターはこれで認証不可と判断する）。
 */
function runCheckCoverage(args: CheckCoverageArgs): void {
  // 【補足】`let report;` は型注釈なしの宣言。TypeScript は後続の代入から型を推論する
  // （Java の `var` に近いが、宣言時に初期化しなくてもよい点が異なる）。
  let report;
  try {
    report = coverageFromTranscripts(args.plan, process.env);
  } catch (err) {
    if (err instanceof TranscriptsUnavailableError) {
      // Infrastructure, not a verdict. A read-only HOME or a sandbox leaves no
      // transcripts, and reading that as "every agent idled" would block every
      // review with nothing to act on. Say what is actually wrong, and still
      // refuse — a run that cannot show what it read has not shown it read
      // anything — but refuse for the right reason.
      //
      // 日本語
      // これはインフラの問題であって判定ではない。読み取り専用の HOME やサンドボックスでは
      // トランスクリプトが残らず、それを「全エージェントがアイドルだった」と読むと、
      // 対処しようのない理由ですべてのレビューがブロックされてしまう。実際に何が悪いのかを伝え、
      // それでも拒否はする — 何を読んだか示せない実行は、何かを読んだことを示していない —
      // ただし正しい理由で拒否する。
      // 【補足】`instanceof` によるエラー種別の判定は Java の catch 節の型分岐に相当する
      // （TypeScript の catch は 1 つしか書けず、err は unknown 型なので手動で分岐する）。
      writeStderrLine(
        `ERROR: ${(err as Error).message}\n` +
          'This is an environment problem, not a finding about the agents. ' +
          'Coverage cannot be shown, so the review must not certify the diff.',
      );
      process.exitCode = 3;
      return;
    }
    if (err instanceof ChunkPartitionError) {
      // Neither the plan nor the environment: the coverage walk contradicted
      // itself. Refuse for that reason, in those words — nothing the
      // operator re-captures or relaunches repairs a defect in this CLI.
      //
      // 日本語
      // プランのせいでも環境のせいでもない: カバレッジ走査が自己矛盾した。その理由で、
      // その言葉どおりに拒否する — オペレーターが取り直し（re-capture）や再起動をしても、
      // この CLI 自体の欠陥は直らない。
      writeStderrLine(
        `ERROR: the chunk outcomes do not partition the plan — ` +
          `${err.message}. This is a defect in the coverage check itself, ` +
          `not a finding about the agents or the plan. Coverage cannot be ` +
          `shown, so the review must not certify the diff.`,
      );
      process.exitCode = 3;
      return;
    }
    // 【補足】想定外の例外はそのまま再送出し、yargs / CLI のトップレベルに任せる。
    throw err;
  }

  // 【補足】出力先ディレクトリが無ければ作成してから、整形済み JSON で上書き保存する。
  mkdirSync(dirname(resolve(args.out)), { recursive: true });
  writeFileSync(args.out, JSON.stringify(report, null, 2));
  writeStdoutLine(`Wrote coverage report to ${args.out}`);

  // The plan's count, not the sum of the three outcome lists: a sum agrees
  // with itself whatever the lists do. `assertChunkPartition` is what makes
  // the two the same number.
  //
  // 日本語
  // 3 つの結果リストの合計ではなく、プランのチャンク数を使う: 合計はリストが何をしようと
  // 自分自身と一致してしまう。`assertChunkPartition` が両者を同じ数にする役目を負う。
  const totalChunks = report.plannedChunks.length;
  const worked =
    report.agents - report.blindAgents.length - report.idleAgents.length;
  writeStderrLine(
    `Coverage: ${report.coveredChunks.length}/${totalChunks} chunk(s) reviewed. ` +
      // "did work", not "opened the diff": `worked` includes the whole-diff agents
      // whose job needs no diff (Build & Test, Issue Fidelity), and claiming they
      // opened it would be the same kind of overstatement this report exists to
      // stop. What is asserted is a tool call, which is all the transcript shows.
      // 日本語: 「diff を開いた」ではなく「仕事をした」と書く。`worked` には diff を必要としない
      // 全体対象のエージェント（Build & Test、Issue Fidelity）も含まれるので、「開いた」と主張すると
      // このレポートが防ごうとしている誇張と同種になる。主張しているのはツール呼び出しがあった
      // ことだけで、トランスクリプトが示せるのもそこまでである。
      `${report.agents} agent(s) ran; ${worked} did work` +
      (report.blindAgents.length
        ? `, ${report.blindAgents.length} were launched blind`
        : '') +
      (report.idleAgents.length
        ? `, ${report.idleAgents.length} made no tool call`
        : ''),
  );

  // Before anything the chunk ids are used for below, because it qualifies all
  // of it: a plan that stopped describing its diff still matches every id. A
  // NOTE, not an ERROR, and the exit code does not read it — the check has
  // never fired on a real run, so it reports and nothing more.
  //
  // 日本語
  // 下でチャンク ID を使うどの処理よりも先に出す。これらすべてに但し書きを付けるからだ:
  // 自分の diff を記述しなくなった（ずれた）プランでも、ID はすべて一致してしまう。
  // ERROR ではなく NOTE であり、終了コードはこれを見ない — この検査は実際の実行で一度も
  // 発火したことがないので、報告するだけにとどめる。
  // 【補足】`!== null` は厳密比較。selectionDrift は string | null のユニオン型で、
  // null 以外ならずれの説明文が入っている。
  if (report.selectionDrift !== null) {
    writeStderrLine(
      `NOTE: ${report.selectionDrift}. The chunk coverage in this report — ` +
        `the summary line above and every line below — is against the plan ` +
        `as written.`,
    );
  }

  // The defect that actually happened, named as itself.
  // 日本語: 実際に起きた欠陥を、その名前のまま報告する。
  // 【補足】blindAgents = diff ファイルを一度も名指ししないプロンプトで起動されたエージェント。
  // 再起動しても同じプロンプトなら同じく盲目なので、agent-prompt で作り直すよう案内する。
  if (report.blindAgents.length > 0) {
    writeStderrLine(
      `ERROR: ${report.blindAgents.length} agent(s) were launched with a prompt ` +
        `that never named the diff file — ${report.blindAgents.join(', ')}. They ` +
        `could not have read the diff, whatever they returned. Do NOT relaunch ` +
        `them as they are: a second blind agent reads no more than the first. ` +
        `Build each prompt with \`"\${QWEN_CODE_CLI:-qwen}" review agent-prompt ` +
        `--plan ${shellQuotePath(args.plan)} --chunk <id>\` and pass it verbatim.`,
    );
  }
  // The prompt was built in code and then edited on the way to the agent. Nothing
  // else in the run can see this: a paraphrase keeps the diff path, so every other
  // check passes.
  // 日本語: プロンプトはコードで組み立てられた後、エージェントに届くまでの間に編集された。
  // 実行中の他の何もこれを検出できない: 言い換えでも diff のパスは残るので、他の検査はすべて通る。
  if (report.rewrittenPrompts.length > 0) {
    writeStderrLine(
      `ERROR: ${report.rewrittenPrompts.length} agent(s) were not launched with ` +
        `the prompt this CLI built for them — ${report.rewrittenPrompts.join('; ')}. ` +
        `\`agent-prompt\` prints a prompt to be passed VERBATIM; a summary of it is ` +
        `not it. The last run to paraphrase one dropped the rule against reciting a ` +
        `stock sentence and replaced the project's review rules with three sentences ` +
        `of its own. Re-run \`"\${QWEN_CODE_CLI:-qwen}" review agent-prompt\` and ` +
        `pass its output ` +
        `unedited — copy it, do not retype it.`,
    );
  }
  // Near-verbatim delivery with the payload proven to arrive: the transcript
  // shows the brief opened and, where the role reads the diff, the diff read.
  // A NOTE, not a failure, and no relaunch — the last run to treat this as a
  // failure relaunched twelve agents to redeliver text they had already acted
  // on, the most expensive repair in the pipeline spent repairing nothing.
  //
  // 日本語
  // ほぼ一字一句どおりの配信で、中身が届いたことは証明されている: トランスクリプトに
  // ブリーフ（brief、エージェント向け指示書）を開いた記録があり、diff を読む役割なら diff を
  // 読んだ記録もある。失敗ではなく NOTE で、再起動も不要 — 前回これを失敗扱いした実行は、
  // すでに実行済みのテキストを再配信するために 12 個のエージェントを再起動し、パイプラインで
  // 最も高価な修復を、何も直さないことに費やした。
  if (report.driftedLaunches.length > 0) {
    writeStderrLine(
      `NOTE: ${report.driftedLaunches.length} agent(s) launched with a ` +
        `near-verbatim prompt — ${report.driftedLaunches.join('; ')}. Their ` +
        `briefs were opened and the work is on record, so the delivery ` +
        `stands and NO relaunch is owed. Copy future blocks exactly — one ` +
        `edited word is what turns a clean pass into this note.`,
    );
  }
  // The one failure no other check in this file can see. Every other question is
  // asked of an agent whose transcript exists; a brief that never arrived leaves
  // nothing to ask it of.
  //
  // 日本語
  // このファイルの他のどの検査にも見えない唯一の失敗。他の問いはすべて、トランスクリプトが
  // 存在するエージェントに対して投げられる。届かなかったブリーフには、問いかける相手が残らない。
  // 【補足】missingRoles は「プランが要求する役割（ロースター）のうち、ブリーフが届いた記録が
  // 無いもの」。ロースターはプランから導出されるので、オーケストレーターが自前でプロンプトを
  // 書いても埋められない。
  if (report.missingRoles.length > 0) {
    writeStderrLine(
      // No count: when no role was briefed at all, `missingRoles` collapses to one
      // line covering the whole roster, and a leading "1" would undercount it by the
      // size of the review.
      // 日本語: 件数は出さない。どの役割にもブリーフが渡らなかった場合、`missingRoles` は
      // ロースター全体を覆う 1 行に縮約されるので、先頭に「1」と出すとレビューの規模の分だけ
      // 過少に数えてしまう。
      `ERROR: required briefs never reached their agents — ` +
        `${report.missingRoles.join('; ')}. The roster comes from the ` +
        `plan, not from anything this run wrote. Writing the launch yourself does ` +
        `not substitute: the agent runs and may even find something, but the ` +
        `severity bar, the finding format and this project's rules live in the ` +
        `brief it was never given, and a dimension reviewed without them cannot ` +
        `be certified clean. Build every required prompt in one call — ` +
        `\`"\${QWEN_CODE_CLI:-qwen}" review agent-prompt --plan ${shellQuotePath(args.plan)} --roster\` ` +
        // No "the label above names the role" here: when no role was briefed at
        // all, the report collapses to one line that names none of them.
        // 日本語: ここでは「上のラベルが役割を示す」とは書かない。どの役割にもブリーフが
        // 渡らなかった場合、レポートはどれも名指ししない 1 行に縮約されるため。
        `— and launch one agent per block it prints, verbatim. To rebuild a ` +
        `single one: \`--role <n>\` (a per-file role takes \`--file <path>\`), ` +
        `or \`--chunk <id>\` for a chunk agent. Pass \`--rules <rules file>\` ` +
        `whenever Step 2 found any — a rebuild without it writes a rules-free ` +
        `brief.\n` +
        // The label is for humans; the selector is for the rebuild command. A
        // label like `Test coverage matrix (whole-diff)` does not say
        // `--role test-matrix`, and a wrong guess costs a full-roster rerun.
        // Includes built-but-never-launched roles, whose lighter fix is
        // relaunching the printed prompt — the clause keeps an operator from
        // hesitating over the heavier one: a rebuild is idempotent.
        // 日本語: ラベルは人間向け、セレクタは再構築コマンド向け。
        // `Test coverage matrix (whole-diff)` のようなラベルは `--role test-matrix` とは書いて
        // おらず、推測を誤るとロースター全体の再実行という代償を払う。ここには「組み立て済みだが
        // 一度も起動されなかった役割」も含まれる。その場合の軽い対処は印字済みプロンプトでの
        // 再起動だが、この一文は、オペレーターが重い方の対処（再構築）をためらわないようにする:
        // 再構築は冪等（idempotent）である。
        (report.missingRoleSelectors.length > 0
          ? `Exact selectors: ${report.missingRoleSelectors.join('; ')} ` +
            `(rebuilding an already-built role is safe — the record is ` +
            `overwritten with the same block)\n`
          : '') +
        // Where it looked, because "the builder never ran" and "the builder ran
        // against a different --plan" are indistinguishable from a missing file and
        // are fixed differently. The record dir hangs off the plan path as given, so
        // a relative --plan resolves against the caller's cwd — and Steps 2-6 are
        // run from inside the worktree. Printing the directory turns a silent
        // disagreement about where the records live into one a reader can see.
        // 日本語: どこを探したかを出す。「ビルダーが実行されなかった」と「別の --plan に対して
        // 実行された」は、ファイルが無いという現象からは区別できず、直し方が異なるからだ。
        // 記録ディレクトリは与えられたプランパスを基準にするので、相対パスの --plan は呼び出し側の
        // カレントディレクトリで解決される — そして Step 2〜6 はワークツリー内から実行される。
        // ディレクトリを印字することで、記録の置き場所に関する黙った食い違いを、読み手に見える
        // ものに変える。
        `Looked for them in: ${promptRecordDir(args.plan)}`,
    );
  }
  // 【補足】unreadBriefs: 起動プロンプトはブリーフ本体ではなくその場所を指すだけなので、
  // ブリーフを開いていないエージェントは観点・重大度定義・プロジェクトルール無しでレビューしたことになる。
  if (report.unreadBriefs.length > 0) {
    writeStderrLine(
      `ERROR: ${report.unreadBriefs.length} agent(s) never opened their brief — ` +
        `${report.unreadBriefs.join('; ')}. The launch prompt points at the brief ` +
        `instead of containing it, so an agent that did not read it reviewed with ` +
        `no dimension, no severity definitions and no project rules. Relaunch each ` +
        `once, with the prompt \`agent-prompt\` printed.`,
    );
  }
  // 【補足】unopenedAgents: diff の行範囲を割り当てられ、ツール呼び出しもしたが diff 自体は
  // 開かなかったエージェント。変更後ソースだけを読んでも「削除」は見えないため欠陥扱い。
  if (report.unopenedAgents.length > 0) {
    writeStderrLine(
      `ERROR: ${report.unopenedAgents.length} agent(s) were pointed at diff lines ` +
        `and never opened the diff — ${report.unopenedAgents.join(', ')}. They made ` +
        `tool calls, so they are not idle; they simply worked on something else. ` +
        `Reviewing the post-change source instead of the diff cannot see a deletion ` +
        `at all. Relaunch each once.`,
    );
  }
  // 【補足】未読チャンクがある場合、ERROR（下の方で出す）の前に「何をもって読んだとみなすか」の
  // 定義と再構築コマンドを NOTE として先に説明する。同じ条件の if が 2 回出てくるのはこの出力順のため。
  if (report.missingChunks.length > 0) {
    writeStderrLine(
      'NOTE: a chunk counts as read when an agent was pointed at its lines AND ' +
        'the harness recorded that agent opening the diff. An agent handed the ' +
        "diff with no line ranges covers nothing. Every rostered agent's " +
        'launch block — its diff reads included — comes from ' +
        `\`"\${QWEN_CODE_CLI:-qwen}" review agent-prompt --plan ${shellQuotePath(args.plan)} --roster\` ` +
        '(or `--role <r>` for one, `--chunk <id>` for a chunk agent — the ' +
        'usual reader of a missing chunk, which `--role` cannot rebuild); ' +
        'pass each verbatim. `--whole-diff` builds ' +
        'the reading block for an Agent 8 specialist alone — prepending it to ' +
        'a rostered brief double-budgets the agent.',
    );
  }
  // 【補足】idleAgents: ツール呼び出しが 0 回のエージェント。冒頭の事件の典型パターン。
  if (report.idleAgents.length > 0) {
    writeStderrLine(
      `ERROR: ${report.idleAgents.length} agent(s) made no tool call — ` +
        `${report.idleAgents.join(', ')}. They read nothing. Their prose is not ` +
        `evidence: of 129 real transcripts, every single one of the 80 agents ` +
        `that made no call still returned confident, specific text.`,
    );
  }
  // One failure, whichever list holds it: an agent declared a line no read
  // can reach. A declarer whose chunk id this plan does not carry is named as
  // an agent rather than listed as a chunk — the plan has no such chunk —
  // and owes the same ruling.
  //
  // 日本語
  // どちらのリストに入っていても 1 つの失敗: あるエージェントが「どの読み取りでも到達できない行」を
  // 宣言した。宣言したエージェントのチャンク ID がこのプランに存在しない場合は、チャンクとして
  // 列挙するのではなくエージェントとして名指しする（プランにそのチャンクが無いため）が、
  // 判定は同じく下される。
  if (
    report.uncoverableChunks.length > 0 ||
    report.unplannedDeclarations.length > 0
  ) {
    const declared: string[] = [];
    if (report.uncoverableChunks.length > 0) {
      declared.push(
        `${report.uncoverableChunks.length} chunk(s) were declared ` +
          `uncoverable — ${report.uncoverableChunks.join(', ')}`,
      );
    }
    if (report.unplannedDeclarations.length > 0) {
      declared.push(
        `agents launched for ${report.unplannedDeclarations.length} chunk(s) ` +
          `this plan does not carry declared a line uncoverable — ` +
          report.unplannedDeclarations.join(', '),
      );
    }
    writeStderrLine(
      `ERROR: ${declared.join('; ')}. A diff with a ` +
        `line no read can reach was not reviewed; the verdict may not approve on ` +
        `its strength. Report them to the user as an unreviewed gap.`,
    );
  }
  // 【補足】誰も読まなかったチャンク。指摘の集約自体を止めるよう指示する。
  if (report.missingChunks.length > 0) {
    writeStderrLine(
      `ERROR: ${report.missingChunks.length} chunk(s) were not reviewed — ` +
        `${report.missingChunks.join(', ')}. Nobody read those lines. Do not ` +
        `aggregate findings over a diff that was not read.`,
    );
  }
  // A NOTE, never an error, and never a relaunch: a disclosed gap is the soft
  // tool budget working as designed, and failing the gate on it would teach
  // agents not to disclose. The ruling belongs to the orchestrator — a gap
  // naming an incomplete REQUIRED trace joins unreviewedDimensions; optional
  // depth goes to the report's "Not reviewed" section.
  //
  // 日本語
  // NOTE であってエラーではなく、再起動もしない: 開示されたギャップ（予算不足で調べ切れなかった
  // 部分）はソフトなツール予算が設計どおり働いた結果であり、それでゲートを落とすと
  // エージェントに「開示しない」ことを教えてしまう。判定はオーケストレーターが行う —
  // 必須（REQUIRED）のトレースが未完了だと述べるギャップは unreviewedDimensions に入れ、
  // 任意の深掘りはレポートの「Not reviewed」節に回す。
  if (report.budgetGaps.length > 0) {
    // 【補足】reduce で各エージェントの gaps 配列の長さを合計している（Java の Stream.reduce 相当）。
    const total = report.budgetGaps.reduce((n, g) => n + g.gaps.length, 0);
    // The directives come FIRST: everything after the dash is agent-authored
    // text (parser-sanitized and length-capped, but still the agents'), and
    // instructions that follow quoted material can be impersonated by it.
    //
    // 日本語
    // 指示文を「先に」置く: ダッシュ以降はすべてエージェントが書いたテキスト（パーサで無害化され
    // 長さも制限されているが、エージェントの文であることに変わりはない）であり、引用部分の後に
    // 続く指示は、引用部分によってなりすまされうる。
    // 【補足】プロンプトインジェクション対策としての出力順の工夫。
    writeStderrLine(
      `NOTE: ${total} budget-gap disclosure(s) from ` +
        `${report.budgetGaps.length} agent(s). Do not relaunch over these; ` +
        `rule on each: a gap naming an incomplete required trace goes in ` +
        `unreviewedDimensions, optional depth is disclosed in the report's ` +
        `"Not reviewed" section. The disclosures — ` +
        report.budgetGaps
          .map((g) => `${g.agent}: ${g.gaps.join('; ')}`)
          .join(' | '),
    );
  }

  // 【補足】process.exit() ではなく exitCode を設定するだけにして、標準出力・標準エラーの
  // フラッシュを待ってから自然終了させる（Node.js の定石）。
  if (!report.ok) {
    process.exitCode = 3;
  }
}

// 【補足】yargs の CommandModule。command/describe/builder/handler の 4 点セットで
// サブコマンドを宣言する（Java の picocli の @Command クラスに近い）。
// handler の `argv as unknown as CheckCoverageArgs` は、yargs の汎用的な argv 型から
// 独自インターフェースへの二段キャスト（TypeScript で互換性の無い型へ変換する際の定型）。
export const checkCoverageCommand: CommandModule = {
  command: 'check-coverage',
  describe:
    "Prove the diff was read, from the harness's own per-agent transcripts " +
    '(not from any file the caller writes)',
  builder: (yargs) =>
    yargs
      .option('plan', {
        type: 'string',
        demandOption: true,
        describe: 'Path to the plan report from Step 1',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Output JSON path (will be overwritten)',
      }),
  handler: (argv) => {
    runCheckCoverage(argv as unknown as CheckCoverageArgs);
  },
};
