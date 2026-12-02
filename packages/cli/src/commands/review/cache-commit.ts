/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review cache-commit`: promote a capture's cache candidate into
// `.qwen/review-cache/`, merged with the round's model-written ledger.
//
// The cache used to be hand-written by the model from a JSON template, which
// was fine while it held six scalar fields and a findings list. The content
// anchors changed that: a candidate now carries a per-file map — a hundred
// blob pairs on a real PR — and routing that through model output is a copy
// job models get wrong in ways nobody sees (a dropped entry reads exactly
// like a file that was never captured, and the next round silently
// full-reviews or — worse — trusts a pair that was mangled in transit).
//
// So the merge is mechanical. The candidate (deterministic, written by
// `fetch-pr` or `capture-local` at capture time) provides the anchor fields;
// the ledger file (small, model-written under Step 8's prose rules) provides
// the round's verdict and findings; this command validates both and writes
// the union atomically. Precedence is the security posture: the candidate's
// fields WIN on any key collision, so a ledger cannot overwrite the anchor it
// rides beside — a mis-copied `lastCommitSha` was exactly the class of defect
// the hand-written template invited.
//
// WHETHER to promote stays the model's call, exactly as before: Step 8's
// fail-closed and effort gates decide whether this command runs at all. What
// stops being the model's call is the bytes.
//
// 日本語
// `qwen review cache-commit`: キャプチャ（capture）が作ったキャッシュ候補（cache candidate）を、
// そのラウンドでモデルが書いた台帳（ledger）とマージして `.qwen/review-cache/` に昇格（promote）する。
//
// かつてキャッシュは JSON テンプレートからモデルが手書きしていた。6 個のスカラー項目と
// 指摘（findings）一覧だけを持っていた頃はそれで問題なかった。しかしコンテンツアンカー
// （content anchors）の導入で状況が変わった。候補はファイルごとのマップ（実際の PR では
// blob ペアが 100 個ほど）を持つようになり、それをモデル出力経由で運ぶのは、モデルが
// 誰にも気づかれない形で間違えるコピー作業になる（欠落したエントリは「一度もキャプチャ
// されなかったファイル」とまったく同じに見え、次のラウンドは黙ってフルレビューするか、
// もっと悪いことに転送中に壊れたペアを信用してしまう）。
//
// そこでマージは機械的に行う。候補（決定的で、キャプチャ時に `fetch-pr` または
// `capture-local` が書く）がアンカー項目を提供し、台帳ファイル（小さく、Step 8 の
// 記述ルールに従ってモデルが書く）がそのラウンドの判定（verdict）と指摘を提供する。
// このコマンドは両方を検証し、和集合をアトミックに書き込む。優先順位はセキュリティ上の
// 姿勢そのもので、キーが衝突した場合は候補側の項目が勝つ。これにより台帳は、自分と並んで
// 運ばれるアンカーを上書きできない — `lastCommitSha` の書き写しミスこそ、手書き
// テンプレートが招いていた欠陥の典型だった。
//
// 「昇格するかどうか」は従来どおりモデルの判断である。Step 8 のフェイルクローズ
// （fail-closed）と effort のゲートが、そもそもこのコマンドを実行するかを決める。
// モデルの判断でなくなるのは「書き込まれるバイト列」のほうである。
//
// 【補足】このファイルの役割: `qwen review` のサブコマンド `cache-commit` の実装。
// packages/cli/src/commands/review.ts で `.command(cacheCommitCommand)` として登録される。
// 入力は (1) capture（fetch-pr / capture-local）が出力した候補 JSON、(2) モデルが書いた
// 台帳 JSON、(3) 出力先パス。処理の流れは: 読み込み → lastModelId 検証 → 出力先と
// target の束縛検証 → stateId による「このラウンド」への束縛検証 → マージ → 制御文字検査
// → シンボリックリンクを辿らないアトミック書き込み。テストは cache-commit.test.ts、
// capture-local.incremental.test.ts、capture-local.toctou.test.ts から handler を直接呼ぶ。

import { createHash } from 'node:crypto';
import type { CommandModule } from 'yargs';
import { readFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { CONTROL, inertText } from './lib/inert-text.js';
import { assertUnredirectedParent } from './lib/paths.js';

// 【補足】yargs が解析したコマンドライン引数の形。`stateId?` の `?` はオプショナル
// プロパティ（Java でいえば null 許容フィールド。未指定時は undefined）を表す。
interface CacheCommitArgs {
  candidate: string;
  ledger: string;
  out: string;
  stateId?: string;
}

// 【補足】JSON ファイルを読み、「配列でも null でもないオブジェクト」であることを保証して返す。
// 読み込み失敗・パース失敗・型不一致はすべて Error を投げ、CLI 側で終了理由として表示される。
// `what` はエラーメッセージ用の説明文（例: 'the cache candidate'）。
function readJsonObject(path: string, what: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(
      `cache-commit: cannot read ${what} at ${inertText(path)}: ` +
        // A JSON.parse failure embeds a snippet of the offending bytes,
        // control characters included, and this error reaches the terminal
        // through the CLI's raw stderr write.
        // JSON.parse の失敗メッセージには問題のバイト列の断片が制御文字ごと埋め込まれ、
        // このエラーは CLI の生の stderr 書き込みを通じて端末に届く。
        // 【補足】そのため inertText() で制御文字を無害化してから表示する（端末エスケープ
        // シーケンスによる表示偽装の防止）。
        inertText((err as Error).message),
    );
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(
      `cache-commit: ${what} at ${inertText(path)} is not a JSON object`,
    );
  }
  return raw as Record<string, unknown>;
}

/**
 * The names the LEDGER owns. Everything else the candidate carries is anchor
 * state and travels with it.
 *
 * This was an allowlist of candidate fields, and it was forgotten three times
 * in three rounds — `lastModelId`, then `source`, then `untracked` — each
 * time silently: the promoted cache simply lacked the field, the gate that
 * read it evaluated `undefined` and fell open, and nothing failed loudly. The
 * capture is the only writer of anchor state, so anchor state is whatever the
 * capture wrote; enumerating it here duplicates a fact that lives there and
 * drifts from it. A DENY list cannot drift the same way: a new candidate
 * field travels by default, and the thing that must not travel — a ledger key
 * the candidate tries to smuggle — is the short, stable set.
 *
 * 日本語
 * 台帳（LEDGER）が所有する項目名。候補が持つそれ以外の項目はすべてアンカー状態であり、
 * 候補と一緒に運ばれる。
 *
 * 以前は候補項目の許可リスト（allowlist）だったが、3 ラウンドで 3 回追加漏れが起きた
 * （`lastModelId`、次に `source`、次に `untracked`）。いずれも黙って起きた: 昇格された
 * キャッシュにその項目が欠けるだけで、それを読むゲートは `undefined` を評価してフェイル
 * オープンし、何も大きな音を立てて失敗しなかった。アンカー状態を書くのはキャプチャだけ
 * なので、アンカー状態とは「キャプチャが書いたもの」そのものである。ここで列挙すると
 * 別の場所にある事実を重複させ、ずれていく。拒否リスト（DENY list）は同じようには
 * ずれない: 新しい候補項目はデフォルトで運ばれ、運ばれてはならないもの — 候補が紛れ
 * 込ませようとする台帳キー — は短く安定した集合で済む。
 * 【補足】`as const` は配列をリテラル型の読み取り専用タプルとして固定する TypeScript の
 * 構文（Java の `List.of(...)` に近いが、型レベルで要素値まで固定される）。
 */
const LEDGER_FIELDS = [
  'round',
  'findings',
  'findingsCount',
  'verdict',
  'lastReviewDate',
] as const;

/** Every key the candidate carries that the ledger does not own. （候補が持つキーのうち、台帳が所有しないものすべて。） */
function candidateFieldsOf(candidate: Record<string, unknown>): string[] {
  // 【補足】`as readonly string[]` は、リテラル型タプルの includes() に任意の string を
  // 渡せるよう型を広げるためのキャスト（実行時の動作には影響しない）。
  return Object.keys(candidate).filter(
    (k) => !(LEDGER_FIELDS as readonly string[]).includes(k),
  );
}

/**
 * What an UNCERTIFIED candidate — one that carries no `lastModelId`,
 * because its capture ran under a runtime that published no identity or
 * recorded no anchor at all (`ledgerOnly`) — may carry into the cache: the
 * names of the subject the ledger is about, and nothing that anchors. An allowlist on purpose,
 * where the certified merge is a deny list: there a forgotten field is anchor
 * state lost (a full round), here it would be anchor state written with no
 * certifier, which a reader that does not re-check the identity would honour.
 *
 * 日本語
 * 未認証（UNCERTIFIED）の候補 — `lastModelId` を持たない候補。キャプチャが識別情報を
 * 公開しないランタイムで動いたか、アンカーをまったく記録しなかった（`ledgerOnly`）もの —
 * がキャッシュに持ち込んでよい項目: 台帳が対象とする主題（subject）の名前だけで、
 * アンカーとなるものは一切含めない。認証済みマージが拒否リストなのに対し、ここは意図的に
 * 許可リストにしている: 向こうで項目を忘れても失うのはアンカー状態（＝1 ラウンド分の
 * フルレビュー）だが、こちらで忘れると「認証者のいないアンカー状態」が書かれ、識別情報を
 * 再確認しない読み手はそれを信用してしまうからである。
 */
const SUBJECT_FIELDS = ['v', 'target', 'source'] as const;

/**
 * Where, if anywhere, `value` carries a control character: every string at
 * any depth, map KEYS included — a verdicts map is keyed by file paths, and
 * git permits almost any byte in one. Null when clean; otherwise the dotted
 * location, for the refusal to name.
 *
 * 日本語
 * `value` のどこかに制御文字が含まれているなら、その場所を返す。対象はあらゆる深さの
 * すべての文字列で、マップのキーも含む — verdicts マップはファイルパスをキーにしており、
 * git はパスにほぼ任意のバイトを許すからである。問題がなければ null、あれば拒否メッセージで
 * 示すためのドット区切りの位置（例: `cache.fileVerdicts.src/a.ts`）を返す。
 * 【補足】再帰関数。文字列 → 配列（要素ごと）→ オブジェクト（キーと値）の順に判定する。
 */
function controlledAt(value: unknown, at: string): string | null {
  if (typeof value === 'string') return CONTROL.test(value) ? at : null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = controlledAt(value[i], `${at}[${i}]`);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, inner] of Object.entries(value)) {
      const here = `${at}.${key}`;
      if (CONTROL.test(key)) return here;
      const hit = controlledAt(inner, here);
      if (hit !== null) return hit;
    }
  }
  return null;
}

function runCacheCommit(args: CacheCommitArgs): void {
  const candidate = readJsonObject(args.candidate, 'the cache candidate');
  const ledger = readJsonObject(args.ledger, 'the round ledger');

  // The two fields every incremental check reads are non-negotiable: a cache
  // without a model has no same-model contract to enforce, and Step 1 would
  // fail-open it into a full review forever; better to refuse loudly now.
  //
  // Read off the CANDIDATE, which is where both captures record it, and never
  // off the ledger. A ledger value is one the orchestrator typed, and the only
  // token it can type is `{{model}}` — the BARE model id, which two provider
  // configurations exposing one model name share. The captures record what the
  // runtime published instead, provider-qualified, so the string that gets
  // compared is the one that tells those two apart.
  //
  // ABSENT is a different state from empty, and it is not refused: a capture
  // under a runtime that published no identity writes its candidate without
  // the key, and the round's findings ledger still has to persist — a local
  // or file round has no posted marker to carry it, so refusing here lost
  // round N's open Criticals and round N+1 re-filed them under fresh ids.
  // Such a candidate promotes the LEDGER only (`SUBJECT_FIELDS`): no
  // certifier, no anchor. The same one rule covers a local capture that
  // could not anchor its round at all (#12657) — it writes no identity, and
  // names why in `ledgerOnly`, which only the success line reads. Empty or
  // non-string stays a refusal, because no capture writes it — it is a
  // malformed or hand-edited candidate.
  //
  // 日本語
  // 増分（incremental）チェックが必ず読む 2 項目は譲れない: モデルを持たないキャッシュには
  // 守らせるべき「同一モデル契約」がなく、Step 1 はそれを永遠にフェイルオープンでフル
  // レビューにしてしまう。それなら今ここで大きな音を立てて拒否したほうがよい。
  //
  // 値は候補（CANDIDATE）から読む。両方のキャプチャがそこに記録するからで、台帳からは
  // 決して読まない。台帳の値はオーケストレーターが打ち込んだもので、打ち込めるトークンは
  // `{{model}}` — 素のモデル ID — だけであり、同じモデル名を公開する 2 つのプロバイダー
  // 設定はこれを共有してしまう。キャプチャは代わりにランタイムが公開した、プロバイダーで
  // 修飾された値を記録するので、比較される文字列は両者を区別できるものになる。
  //
  // 「無い（ABSENT）」は「空」とは別の状態で、拒否しない: 識別情報を公開しないランタイム
  // 下のキャプチャは、キー無しで候補を書く。それでもそのラウンドの指摘台帳は永続化しなければ
  // ならない — ローカルやファイルのラウンドには台帳を運ぶ投稿済みマーカーが無いので、
  // ここで拒否するとラウンド N の未解決 Critical が失われ、ラウンド N+1 が新しい ID で
  // 再登録していた。そうした候補は台帳だけ（`SUBJECT_FIELDS`）を昇格する: 認証者も
  // アンカーも無し。同じ 1 つのルールが、そのラウンドのアンカーを作れなかったローカル
  // キャプチャ（#12657）もカバーする — 識別情報を書かず、理由を `ledgerOnly` に書く
  // （それを読むのは成功時の出力行だけ）。空文字や文字列以外は引き続き拒否する。どの
  // キャプチャもそれを書かないので、壊れているか手で編集された候補だからである。
  // 【補足】Object.hasOwn() はプロトタイプを辿らず「自身のプロパティとしてキーが存在するか」
  // を調べる。値が undefined かどうかではなく、キーの有無で certified を判定している点が要点。
  const certified = Object.hasOwn(candidate, 'lastModelId');
  const candidateModel = candidate['lastModelId'];
  if (
    certified &&
    (typeof candidateModel !== 'string' || candidateModel === '')
  ) {
    throw new Error(
      'cache-commit: the candidate carries an empty or non-string ' +
        '`lastModelId` — the incremental anchor is a same-model contract, and ' +
        'the capture is what records who certified it (a capture with no ' +
        'identity omits the key).',
    );
  }
  // Bind the promotion to its target: `pr-7`'s candidate committed to
  // `pr-8.json` erases pr-8's ledger under pr-7's anchor. The out path's
  // basename IS the target by the cache's naming contract — except for a FILE
  // review, whose cache is `file-<token>-<digest of the source path>.json`
  // because the flattened token alone does not discriminate the subject
  // (`src/foo.ts` and `src_foo.ts` share one). Both halves are checked there:
  // the token against the candidate's `target`, and the digest against its
  // `source`, so promoting one file's candidate into another file's cache is
  // refused even when their tokens collide.
  //
  // 日本語
  // 昇格を対象（target）に束縛する: `pr-7` の候補が `pr-8.json` にコミットされると、
  // pr-7 のアンカーで pr-8 の台帳を消してしまう。キャッシュの命名契約により、出力パスの
  // basename がそのまま target である — ただしファイル（FILE）レビューは例外で、その
  // キャッシュは `file-<token>-<ソースパスのダイジェスト>.json` となる。平坦化した
  // トークンだけでは対象を区別できない（`src/foo.ts` と `src_foo.ts` は同じトークンになる）
  // ためである。そこでは両方を検査する: トークンは候補の `target` と、ダイジェストは候補の
  // `source` と照合する。これにより、トークンが衝突する場合でも、あるファイルの候補を別の
  // ファイルのキャッシュへ昇格することは拒否される。
  // 【補足】ダイジェストは source の SHA-256 の先頭 8 桁（16 進）。正規表現
  // `/^file-(.*)-([0-9a-f]{8})$/` の 1 番目のグループがトークン、2 番目がダイジェスト。
  const stem = basename(args.out).replace(/\.json$/, '');
  const fileForm = /^file-(.*)-([0-9a-f]{8})$/.exec(stem);
  const outTarget = fileForm ? fileForm[1] : stem;
  if (fileForm) {
    const source = candidate['source'];
    const expected =
      typeof source === 'string'
        ? createHash('sha256').update(source).digest('hex').slice(0, 8)
        : null;
    if (expected !== fileForm[2]) {
      throw new Error(
        `cache-commit: --out names the cache of a different source path ` +
          `than the candidate's (${inertText(String(source ?? 'none'), 96)}) ` +
          '— refusing to promote across file targets.',
      );
    }
  }
  if (candidate['target'] !== outTarget) {
    const hint =
      typeof candidate['target'] === 'string' &&
      candidate['target'].includes('/')
        ? ' The target contains "/": file-path reviews must pass the ' +
          'FLATTENED repo-relative path (src/foo.ts -> src_foo.ts) as ' +
          '--target and name the cache file the same way.'
        : '';
    throw new Error(
      `cache-commit: the candidate belongs to target ` +
        `${inertText(String(candidate['target']), 80)}, but --out names ` +
        `${inertText(outTarget, 80)} — refusing to promote across targets.` +
        hint,
    );
  }

  // …and bind it to THIS round, not to a check the orchestrator made
  // earlier against the same stable path: a local or file round takes no
  // lease, so a concurrent same-target round overwrites the candidate file
  // mid-round — and a CHECK that read the file minutes before this command
  // read it again promoted the other round's anchor under this round's
  // ledger.
  //
  // Which flow this is comes from `--out`, whose spelling the naming
  // contract above has just been checked against, and NOT from the
  // candidate: that file is the tamperable one this command's header
  // names, so a stripped `stateId` would otherwise read as "a PR round"
  // and promote unbound — the defect wearing the fix's clothes. A PR round
  // has no such check by design: `fetch-pr` holds the worktree lease,
  // which already excludes the concurrent round this binds against, so its
  // candidate carries no `stateId` and its plan publishes none.
  // What this proves is a NAME, not a flow: `--out` is the cache the round
  // was told to write, and `pr-<n>.json` is the PR cache by the naming
  // contract checked just above. A plain round could be given
  // `--target pr-7` by hand and land on that name — it would already
  // collide with PR 7's every side file, and nothing in the skill passes
  // `--target` to a capture — but the flag would then be rejected for a
  // round that holds no lease.
  //
  // `stem`, not `outTarget`: the file form's token is a FLATTENED source
  // path and the token space reserves nothing, so a repo-root file named
  // `pr-7` unwraps to exactly the PR spelling — the conflation the
  // `file-<token>-<digest>` namespace exists to prevent, read back out of
  // that namespace. A file-form stem starts with `file-` and can never
  // match, so the whole file flow stays where it belongs.
  //
  // 日本語
  // …さらに、昇格を「このラウンド」に束縛する。オーケストレーターが以前に同じ固定パスに
  // 対して行った確認に束縛するのではない: ローカルやファイルのラウンドはリース（lease）を
  // 取らないので、同じ target の並行ラウンドがラウンド途中で候補ファイルを上書きしうる —
  // 数分前にファイルを読んだ「確認」の後でこのコマンドが読み直すと、別ラウンドのアンカーを
  // このラウンドの台帳の下に昇格してしまっていた。
  //
  // どのフローかは `--out` から判断する（その綴りは直前で命名契約と照合済み）。候補からは
  // 判断しない: 候補ファイルこそこのコマンドのヘッダーが名指しする改ざん可能なファイルであり、
  // そうしないと `stateId` を取り除くだけで「PR ラウンド」と読まれ、束縛なしで昇格されて
  // しまう — 修正の服を着た欠陥である。PR ラウンドには設計上この確認が無い: `fetch-pr` が
  // worktree のリースを保持しており、それがこの束縛が防ごうとする並行ラウンドをすでに
  // 排除しているので、その候補は `stateId` を持たず、プランも公開しない。
  // これが証明するのはフローではなく「名前」である: `--out` はラウンドが書くよう指示された
  // キャッシュで、直前で確認した命名契約により `pr-<n>.json` は PR キャッシュである。
  // 通常のラウンドに手で `--target pr-7` を与えてその名前に着地させることもできる — その
  // 場合すでに PR 7 のあらゆる付随ファイルと衝突するし、スキルの中でキャプチャに
  // `--target` を渡すものは無い — が、そのときはリースを持たないラウンドに対してフラグが
  // 拒否されることになる。
  //
  // `outTarget` ではなく `stem` を使う: ファイル形式のトークンは平坦化されたソースパスで、
  // トークン空間は何も予約していないので、リポジトリ直下の `pr-7` という名前のファイルは
  // ちょうど PR の綴りに展開されてしまう — `file-<token>-<digest>` 名前空間が防ぐために
  // 存在する混同を、その名前空間から読み戻すことになる。ファイル形式の stem は `file-` で
  // 始まるので決して一致せず、ファイルフロー全体が本来の場所にとどまる。
  // 【補足】以下の分岐の整理:
  //   1. PR キャッシュ（pr-<n>）で --state-id あり → 拒否（PR ラウンドでは不要）
  //   2. それ以外で --state-id なし → 拒否（ローカル/ファイルラウンドでは必須）
  //   3. 候補の stateId と --state-id が不一致 → 拒否（並行ラウンドによる上書きを検出）
  if (/^pr-\d+$/.test(stem)) {
    if (args.stateId !== undefined) {
      throw new Error(
        `cache-commit: --out names the PR cache ${inertText(stem, 80)}, ` +
          'whose rounds hold the worktree lease and publish no ' +
          '`cacheCandidateStateId` — drop `--state-id`, which belongs to ' +
          'local and file rounds.',
      );
    }
  } else if (args.stateId === undefined) {
    throw new Error(
      `cache-commit: --out names the ${inertText(stem, 80)} cache, a local ` +
        "or file round — pass `--state-id <the plan's " +
        'cacheCandidateStateId>`. Without it a concurrent same-target round ' +
        'could have overwritten the candidate since the plan named it, and ' +
        'nothing here would know.',
    );
  } else if (candidate['stateId'] !== args.stateId) {
    throw new Error(
      `cache-commit: the candidate's stateId ` +
        `(${inertText(String(candidate['stateId'] ?? 'none'), 80)}) is not ` +
        `the one the plan published (${inertText(args.stateId, 80)}) — a ` +
        `concurrent same-target round overwrote it; refusing to promote a ` +
        `tree this round never reviewed.`,
    );
  }

  // The ledger contributes ONLY the names it owns. Spreading it whole and
  // then overwriting the anchor names left a hole the deny list cannot see:
  // an anchor name THIS candidate happens not to carry (`fileVerdicts` on a
  // local candidate) is not a ledger field and not a candidate key, so a
  // ledger carrying it would have written anchor state. Building from the
  // owned set instead makes that unrepresentable — and a ledger key outside
  // the contract SKILL.md states is dropped, which is the safe direction: it
  // can be a typo or an attempt to write anchor state, and it is never
  // something a reader needs.
  //
  // 日本語
  // 台帳が寄与するのは自分が所有する名前だけである。台帳を丸ごと展開（spread）してから
  // アンカー名を上書きする方式には、拒否リストからは見えない穴があった: この候補がたまたま
  // 持っていないアンカー名（ローカル候補における `fileVerdicts`）は、台帳項目でも候補の
  // キーでもないので、それを持つ台帳がアンカー状態を書き込めてしまっていた。所有集合から
  // 組み立てればそれは表現不能になる — そして SKILL.md が示す契約外の台帳キーは捨てられる。
  // これは安全側の挙動である: そうしたキーは誤字かアンカー状態を書こうとする試みであり、
  // 読み手が必要とするものでは決してない。
  // 【補足】マージ順序: (1) 台帳の所有項目 → (2) 候補の項目（認証済みなら台帳項目以外の
  // 全キー、未認証なら SUBJECT_FIELDS のみ）→ (3) lastReviewDate を現在時刻で上書き。
  // 後から書いたものが勝つので、優先度は (3) > (2) > (1) となる。
  const merged: Record<string, unknown> = {};
  for (const key of LEDGER_FIELDS) {
    if (key in ledger) merged[key] = ledger[key];
  }
  const carried = certified
    ? candidateFieldsOf(candidate)
    : SUBJECT_FIELDS.filter((key) => Object.hasOwn(candidate, key));
  for (const key of carried) {
    // Candidate fields LAST: the anchor must win any collision (see header).
    // 候補の項目を最後に書く: どんな衝突でもアンカーが勝たねばならない（ヘッダー参照）。
    merged[key] = candidate[key];
  }
  // Command-owned, stamped at promotion: spread FIRST it was silently
  // overridable by a ledger key — the precedence inversion this command
  // exists to prevent, in its own output.
  // コマンドが所有し、昇格時に刻印する値: 最初に展開していた頃は台帳キーで黙って上書き
  // 可能だった — このコマンドが防ぐために存在する優先順位の逆転が、自身の出力で起きていた。
  merged['lastReviewDate'] = new Date().toISOString();

  // The promoted cache is read back by commands that print these values on a
  // refusal, and the next round hands `lastCommitSha` to git as an argument;
  // a control-charactered value would make the cache the intake for a forged
  // terminal line. Refuse at the writing end, where a human is present,
  // rather than escaping it at every reader. Swept over what is about to be
  // PERSISTED — the merged object, keys and values, at every depth — rather
  // than over a list of fields: the list drifted twice (top-level candidate
  // scalars only, while the verdicts map is keyed by file paths and the
  // ledger's findings are model prose), and a sweep of the output cannot.
  // ONE class, imported rather than re-derived: this sweep and `inertText`'s
  // classifier drifted apart twice as well, and a value that passes here is
  // persisted raw at a deterministic in-repo path and printed back through
  // `inertText` on a refusal, so a gap in either is a forged terminal line.
  //
  // 日本語
  // 昇格されたキャッシュは、拒否時にこれらの値を表示するコマンドに読み戻され、次の
  // ラウンドは `lastCommitSha` を引数として git に渡す。制御文字を含む値があると、
  // キャッシュが偽造された端末行の入口になってしまう。人間がいる「書き込み側」で拒否し、
  // すべての読み手でエスケープするやり方は取らない。検査対象は項目のリストではなく、
  // これから永続化（PERSISTED）するもの — マージ後のオブジェクトのキーと値、あらゆる深さ —
  // である: リスト方式は 2 回ずれた（候補のトップレベルのスカラーだけを見ていたが、
  // verdicts マップはファイルパスをキーにし、台帳の findings はモデルの文章である）。出力を
  // 総なめにする方式はずれようがない。
  // 文字クラスは 1 つだけで、再定義せず import する: この検査と `inertText` の分類器も
  // 2 回ずれた。ここを通過した値は、リポジトリ内の決定的なパスに生のまま保存され、拒否時に
  // `inertText` を通して表示されるので、どちらに隙間があっても偽造された端末行になる。
  const hit = controlledAt(merged, 'cache');
  if (hit !== null) {
    throw new Error(
      `cache-commit: \`${inertText(hit)}\` carries control characters — ` +
        'refusing to persist a value that forges terminal output (or a git ' +
        'argument) when read back.',
    );
  }

  mkdirSync(dirname(resolve(args.out)), { recursive: true });
  assertUnredirectedParent(args.out, 'cache', 'cache-commit');
  // `noFollow`: the target path is deterministic and lives in the repo, so a
  // contributor branch can commit a SYMLINK there and a maintainer's review
  // would write merged-cache JSON onto the link's target — an arbitrary-file
  // clobber inside the reviewer's permissions, invisible in the reviewed
  // diff. The default resolves the chain and renames onto the resolved file;
  // this replaces the link itself.
  //
  // 日本語
  // `noFollow`: 出力先パスは決定的でリポジトリ内にあるので、コントリビューターのブランチが
  // そこにシンボリックリンク（SYMLINK）をコミットすると、メンテナーのレビューがマージ済み
  // キャッシュ JSON をリンク先に書き込んでしまう — レビュアーの権限内での任意ファイル
  // 上書きであり、レビュー対象の diff には現れない。デフォルトではリンクの連鎖を解決し、
  // 解決後のファイルへ rename するが、このオプションはリンクそのものを置き換える。
  // 【補足】直前の assertUnredirectedParent() は親ディレクトリ側がリダイレクト
  // （シンボリックリンク等）されていないことを確認する（lib/paths.ts）。atomicWriteFileSync は
  // 一時ファイルに書いてから rename することで、途中で落ちても壊れたファイルを残さない。
  atomicWriteFileSync(args.out, `${JSON.stringify(merged, null, 2)}\n`, {
    noFollow: true,
  });
  writeStdoutLine(
    `Committed review cache to ${inertText(args.out)}` +
      (certified
        ? ''
        : ' — the findings ledger only: ' +
          (typeof candidate['ledgerOnly'] === 'string'
            ? inertText(candidate['ledgerOnly'], 160)
            : 'the capture recorded no model identity') +
          ', so no anchor was written and the next round reviews in full'),
  );
}

// 【補足】yargs の CommandModule 定義。builder でオプションを宣言し（demandOption: true は
// 必須引数、.strict() は未知のオプションをエラーにする）、handler で runCacheCommit() を
// 呼ぶ。yargs はケバブケースの `--state-id` を camelCase の `stateId` にも展開するので、
// CacheCommitArgs へのキャスト（`as unknown as`）で型付きの引数として扱える。
export const cacheCommitCommand: CommandModule = {
  command: 'cache-commit',
  describe:
    "Promote a capture's cache candidate into .qwen/review-cache/, merged " +
    "with the round's ledger",
  builder: (y) =>
    y
      .option('candidate', {
        type: 'string',
        demandOption: true,
        describe:
          "The capture's cache candidate (the plan's `cacheCandidatePath`)",
      })
      .option('ledger', {
        type: 'string',
        demandOption: true,
        describe:
          'A small JSON file with the round ledger: round, verdict, ' +
          'findingsCount, findings[]',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'The cache file to write (.qwen/review-cache/<target>.json)',
      })
      .option('state-id', {
        type: 'string',
        describe:
          "The plan's `cacheCandidateStateId` — required for local and file " +
          'rounds (any --out but `pr-<n>.json`), rejected for PR rounds: ' +
          'refuse a candidate whose stateId is not this one',
      })
      .strict(),
  handler: (argv) => runCacheCommit(argv as unknown as CacheCommitArgs),
};
