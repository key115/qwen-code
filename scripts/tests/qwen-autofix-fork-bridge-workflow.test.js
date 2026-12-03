/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// 【補足】このファイルの役割: フォーク PR 向け autofix の「シグナル → ブリッジ」連携を検証するメタテスト。
// 背景: qwen-autofix.yml は PR に自動修正コミットを push する強い権限（PAT シークレット）を持つ。
// しかしフォーク PR のイベントで起動したワークフローにはシークレットが渡されないため、2 段構成にしている:
//   1. qwen-autofix-fork-signal.yml（シグナル）: フォーク PR へのレビュー投稿（pull_request_review）で起動。
//      権限ゼロ・シークレットなし・チェックアウトなしで、条件を満たすときに run-name に PR 番号とレビュアーを書くだけ。
//   2. qwen-autofix-fork-bridge.yml（ブリッジ）: シグナル完了（workflow_run）で起動。ベースリポジトリ側の権限で
//      PR の最新状態とレビュアー権限を再確認し、qwen-autofix.yml を workflow_dispatch で起動する。
// 各ファイル単体では正しく見えても、ファイル間の約束（名前・入力・run-name 形式など）が崩れると連携が
// 「何もエラーを出さずに永久に止まる」ため、それを検出するのがこのテストの目的。
// qwen-fleet-shepherd.yml（定期監視）側の帰属判定も一部確認する。

const signalPath = '.github/workflows/qwen-autofix-fork-signal.yml';
const bridgePath = '.github/workflows/qwen-autofix-fork-bridge.yml';
const autofixPath = '.github/workflows/qwen-autofix.yml';
const shepherdPath = '.github/workflows/qwen-fleet-shepherd.yml';
const signalText = readFileSync(signalPath, 'utf8');
const bridgeText = readFileSync(bridgePath, 'utf8');
const autofixText = readFileSync(autofixPath, 'utf8');
const shepherdText = readFileSync(shepherdPath, 'utf8');
const signal = parse(signalText);
const bridge = parse(bridgeText);
const autofix = parse(autofixText);

// 【補足】ワークフロー YAML を文字列（*Text）と解析済みオブジェクトの両方で保持し、
// 文字列一致の検証と構造（jobs/env/on など）の検証を使い分ける。
const signalJob = signal.jobs.signal;
const bridgeJob = bridge.jobs.dispatch;
const bridgeScript = bridgeJob.steps[0].run;
const routeConcurrency = autofix.jobs.route.concurrency;

// Identity literals live in qwen-autofix.yml's top-level env; the fork bridge
// must mirror them, not fork its own copies (see the pinning test below).
// 日本語
// 識別用の固定値（レビューボット名・信頼する author_association 一覧・ラベル名・ボットのログイン名）は
// qwen-autofix.yml のトップレベル env にある。フォーク用ブリッジはそれを複製せず、同じ値を写さなければならない
// （下の固定テストを参照）。
// 【補足】BOT_FALLBACK は `vars.AUTOFIX_BOT_LOGIN || '<既定ログイン>'` 式から既定ログイン部分を正規表現で取り出したもの。
const REVIEW_BOT = autofix.env.REVIEW_BOT;
const TRUSTED_ASSOC = JSON.parse(autofix.env.TRUSTED_ASSOC);
const TAKEOVER_LABEL = autofix.env.TAKEOVER_LABEL;
const SKIP_LABEL = autofix.env.SKIP_LABEL;
const BOT_FALLBACK = autofix.env.AUTOFIX_BOT.match(
  /vars\.AUTOFIX_BOT_LOGIN \|\| '([^']+)'/,
)?.[1];
const TRUSTED_ASSOC_LITERAL = `["${TRUSTED_ASSOC.join('", "')}"]`;

// The run-name formats are load-bearing cross-file contracts: the signal
// encodes the reviewed PR and reviewer for the bridge, and the bridge
// propagates the signal's title so the scan can verify fork-bridge
// provenance. Keep these in lockstep with the workflow files.
// 日本語
// run-name の書式はファイルをまたぐ重要な約束事。シグナルはレビュー対象の PR 番号とレビュアーを
// run-name に埋め込んでブリッジへ伝え、ブリッジはシグナルのタイトルを引き継ぐことで、後段のスキャンが
// 「フォーク用ブリッジ由来であること（provenance）」を確認できる。ワークフローファイルと常に一致させること。
const SIGNAL_RUN_NAME = `fork-signal: PR \${{ github.event.pull_request.number }} reviewed by \${{ github.event.review.user.login }}`;
const BRIDGE_RUN_NAME =
  'fork-bridge: ${{ github.event.workflow_run.display_title }}';

// Does the file actually READ a secret, as opposed to naming one in prose?
// Both workflows explain themselves by referring to `secrets.CI_DEV_BOT_PAT`,
// so only an expression counts — and the expression scan must survive braces
// INSIDE the expression (`format('{0}', secrets.X)` or a fromJSON object
// literal), which a `[^}]*` body cannot cross. Scan each `${{ … }}`
// expression with a pass that skips single-quoted string literals (with `''`
// escapes) when locating the closing `}}`, then test the body.
// 日本語
// そのファイルは文章中でシークレット名に触れているだけでなく、実際にシークレットを「読んで」いるか？
// どちらのワークフローも説明のために `secrets.CI_DEV_BOT_PAT` と書いているので、式（expression）内の
// 参照だけを数える。さらに式の中に波括弧があっても（`format('{0}', secrets.X)` や fromJSON の
// オブジェクトリテラル）走査が崩れてはならない。`[^}]*` のような正規表現ではそこを越えられない。
// そこで各 `${{ … }}` 式について、単一引用符の文字列リテラル（`''` によるエスケープを含む）を
// 読み飛ばしながら閉じ `}}` を探し、その中身を検査する。
// 【補足】手順: (1) `${{` を探す (2) 1 文字ずつ進め、' で文字列モードを切り替える（'' はエスケープとして 2 文字進む）
// (3) 文字列外で `}}` を見つけたらそこまでを式本体として保存 (4) 次の `${{` を探して繰り返す。
const expressionsIn = (text) => {
  const expressions = [];
  let start = text.indexOf('${{');
  while (start !== -1) {
    let i = start + 3;
    let inString = false;
    let end = -1;
    while (i < text.length) {
      const ch = text[i];
      if (inString) {
        if (ch === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          inString = false;
        }
      } else if (ch === "'") {
        inString = true;
      } else if (ch === '}' && text[i + 1] === '}') {
        end = i;
        break;
      }
      i += 1;
    }
    if (end === -1) break;
    expressions.push(text.slice(start + 3, end));
    start = text.indexOf('${{', end + 2);
  }
  return expressions;
};
const readsASecret = (text) =>
  expressionsIn(text).some((expression) => /\bsecrets\./.test(expression));

// GitHub Actions reaches a property through the documented `[ ]` index
// operator as readily as through `.`, on any segment of the path, so
// `pull_request['maintainer_can_modify']` resolves to the same absent field
// as the dot form and closes the gate just as permanently. Rewriting the
// index form to the dot form first means one matcher covers every
// combination of the two, at any depth, instead of enumerating spellings.
// (A `fromJSON(toJSON(github.event.pull_request))` round-trip still evades
// this — no textual guard catches that one; it needs a live payload.)
// 日本語
// GitHub Actions の式は、パスのどの部分でも `.` と同様に、文書化された `[ ]` 添字演算子でプロパティに
// アクセスできる。そのため `pull_request['maintainer_can_modify']` もドット形式と同じ「存在しないフィールド」に
// 解決され、同じように条件（ゲート）を永久に閉じてしまう。先に添字形式をドット形式に書き換えておけば、
// 書き方を全部列挙しなくても、1 つの照合でどの深さのどんな組み合わせにも対応できる。
// （`fromJSON(toJSON(github.event.pull_request))` を経由する書き方はこれでもすり抜ける。
// これは文字列ベースの検査では捕まえられず、実際のイベントペイロードが必要。）
const asDotAccess = (text) =>
  text.replace(/\[\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1\s*\]/g, '.$2');

// Four of the full-object-only names below are strict PREFIXES of fields the
// simple object does deliver (`merged` ⊂ `merged_at`, `commits` ⊂ `commits_url`,
// `comments` ⊂ `comments_url`, `review_comments` ⊂ `review_comments_url`), so a
// substring test would also reject those legal conjuncts. Anchor on a word
// boundary so only a reference to the field itself matches.
// 日本語
// 下の「完全なオブジェクトにしか無いフィールド」のうち 4 つは、簡易オブジェクトにも存在するフィールド名の
// 厳密な接頭辞になっている（`merged` ⊂ `merged_at` など）。単純な部分文字列検索だとそれら正当な条件まで
// 拒否してしまうので、単語境界（\b）で区切り、そのフィールド自体への参照だけに一致させる。
const fullObjectOnlyReference = (field) =>
  new RegExp(`pull_request\\.${field}\\b`);

describe('qwen autofix fork bridge', () => {
  // 【補足】シグナル → ブリッジ → qwen-autofix.yml の配線（トリガー名・イベント種別・dispatch 入力・
  // run-name による PR の受け渡し・最新状態の再確認）が揃っていることを確認する。
  it('keeps the trigger name and dispatch target wired together', () => {
    // Cross-FILE contracts that no single file can be read to verify. Each
    // one, broken, leaves both files individually valid and the bridge
    // permanently silent — the exact failure this suite exists to catch.
    // 日本語
    // どれか 1 つのファイルを読むだけでは確認できない、ファイル間の約束事。どれが壊れても各ファイルは
    // 単体では正しいままで、ブリッジが永久に沈黙する——まさにこのテスト群が検出するための失敗だ。

    // `workflow_run` matches on the triggering workflow's `name:`, not its
    // path, so renaming the signal workflow decouples the two silently.
    // `workflow_run` は起動元ワークフローのパスではなく `name:` で照合するので、
    // シグナル側の名前を変えると両者の連携が黙って切れる。
    expect(bridge.on.workflow_run.workflows).toEqual([signal.name]);
    expect(bridge.on.workflow_run.types).toEqual(['completed']);

    // The signal side of the trigger contract: `pull_request_review` with
    // type `submitted`. Flipping the type (say to `dismissed`) leaves both
    // files individually valid and silently kills real-time fork-PR pickup.
    // シグナル側のトリガー約束: `pull_request_review` の `submitted`。種別を（例えば `dismissed` に）変えても
    // 各ファイルは単体では正しいままだが、フォーク PR の即時拾い上げが黙って止まる。
    expect(Object.keys(signal.on)).toEqual(['pull_request_review']);
    expect(signal.on.pull_request_review.types).toEqual(['submitted']);

    // The dispatch target must exist and accept the inputs the bridge
    // passes — INCLUDING their types: the bridge sends `-f source=…` as a
    // string field, which GitHub rejects against a boolean input (every
    // dispatch failing after three retries), and shepherd/manual dispatches
    // omit both inputs, so neither may become required.
    // 日本語
    // dispatch 先が存在し、ブリッジが渡す入力を受け付けなければならない——型も含めて。ブリッジは
    // `-f source=…` を文字列として送るので、boolean 型の入力だと GitHub に拒否される（3 回の再試行後も
    // 毎回失敗する）。また shepherd や手動の dispatch は両方の入力を省略するので、どちらも必須にしてはならない。
    expect(bridgeScript).toContain('gh workflow run qwen-autofix.yml');
    expect(bridgeScript).toContain('-f pr_number=');
    expect(bridgeScript).toContain('-f source=fork-bridge');
    expect(Object.keys(autofix.on.workflow_dispatch.inputs)).toEqual(
      expect.arrayContaining(['pr_number', 'source']),
    );
    expect(autofix.on.workflow_dispatch.inputs.source.type).toBe('string');
    expect(autofix.on.workflow_dispatch.inputs.source.required).toBe(false);
    expect(autofix.on.workflow_dispatch.inputs.pr_number.type).toBe('string');
    expect(autofix.on.workflow_dispatch.inputs.pr_number.required).toBe(false);

    // The PR binding rides the signal's run-name (surfaced on the
    // workflow_run event as display_title) — there is NO artifact channel.
    // A resurrected one would reintroduce a binding that read a benign
    // concurrent push as a forgery.
    // 日本語
    // PR の対応付けはシグナルの run-name（workflow_run イベントでは display_title として見える）で運ぶ。
    // アーティファクト経由の受け渡しは存在しない。もし復活させると、無害な同時 push を偽造と誤読する
    // 対応付けが再び持ち込まれてしまう。
    expect(signalText).not.toContain('upload-artifact');
    expect(signalText).not.toContain('pr-number.txt');
    expect(bridgeScript).not.toContain('gh run download');
    expect(signal['run-name']).toBe(SIGNAL_RUN_NAME);
    expect(bridge['run-name']).toBe(BRIDGE_RUN_NAME);
    expect(bridgeJob.env.SIGNAL_TITLE).toBe(
      '${{ github.event.workflow_run.display_title }}',
    );
    // The head SHA binding — the freshness gate the resolved PR is checked
    // against — and its parse format are pinned too: rebinding either to
    // `head_branch` silently resolves nothing forever (SHA-vs-branch
    // comparison), and a format change on either side breaks the parse.
    // 日本語
    // head SHA の対応付け（解決した PR を照合する鮮度チェック）と、その解析書式も固定する。どちらかを
    // `head_branch` に付け替えると永久に何も解決しなくなる（SHA とブランチ名を比べることになる）し、
    // どちら側の書式変更でも解析が壊れる。
    expect(bridgeJob.env.SIGNAL_HEAD_SHA).toBe(
      '${{ github.event.workflow_run.head_sha }}',
    );
    expect(bridgeScript).toContain(
      "TITLE_RE='^fork-signal: PR ([0-9]+) reviewed by (.+)$'",
    );
    // The bound PR is re-read live and re-checked against the reviewed
    // head — never enumerated-and-guessed.
    // 対応付けた PR は最新状態を読み直し、レビュー時の head と再照合する。一覧から推測することはしない。
    expect(bridgeScript).toContain('gh pr view "${SIGNAL_PR}"');
    expect(bridgeScript).toContain(
      '--json number,author,labels,headRefOid,isCrossRepository,maintainerCanModify,state,baseRefName',
    );
    expect(bridgeScript).toContain('headRefOid == $sha');
    expect(bridgeScript).toContain(
      '.state == "OPEN" and .baseRefName == "main"',
    );
  });

  // 【補足】権限分離の確認: フォークから起動しうるシグナル側には盗む価値のあるもの（権限・シークレット・
  // コード実行）を一切持たせず、ブリッジ側は強い権限を持つ代わりに PAT を持たない。
  // あわせて、シークレット参照の検出関数 readsASecret 自体が回避されないことも確認する。
  it('gives the fork-triggered half nothing worth stealing', () => {
    // The signal is the ONLY half a fork PR's event can reach. GitHub already
    // withholds secrets there, but the token is not withheld — so the
    // permissions are emptied explicitly, and nothing in it may read a secret
    // or run repository code.
    // 日本語
    // シグナルはフォーク PR のイベントが届く唯一の側。GitHub は既にそこでシークレットを渡さないが、
    // トークンは渡される。だから権限は明示的に空にし、シークレットの読み取りもリポジトリのコード実行もさせない。
    expect(signal.permissions).toEqual({});
    // Matched as an EXPRESSION, not as a substring: both files discuss
    // `secrets.CI_DEV_BOT_PAT` in prose to explain why they exist, and a
    // grep-shaped assertion would either fail on that prose or be deleted.
    // 部分文字列ではなく「式」として照合する。両ファイルとも存在理由を説明する文章で
    // `secrets.CI_DEV_BOT_PAT` に触れているので、grep 的な検証ではその文章で失敗するか、検証自体が消されてしまう。
    expect(readsASecret(signalText)).toBe(false);
    expect(signalText).not.toContain('actions/checkout');
    // Never the persistent pool: a self-hosted workspace outlives the job,
    // and fork-triggered work must not land in one.
    // Pinned as the resolved value, not as the absence of the word
    // "self-hosted" — the comment above the field explains the rule and
    // would fail a substring check.
    // 日本語
    // 永続的なランナープールは使わない: セルフホストの作業領域はジョブ終了後も残るため、
    // フォーク起点の処理をそこに置いてはならない。
    // 「self-hosted」という単語が無いことではなく、解決後の値として固定する——フィールドの上のコメントが
    // この規則を説明しているので、部分文字列チェックだと失敗してしまう。
    expect(signalJob['runs-on']).toBe('ubuntu-latest');

    // The bridge holds real power (`actions: write` dispatches the lane that
    // pushes commits), so it must not ALSO hold the PAT — that combination in
    // one run is what makes a pwn-request worth attempting. The exact scope
    // set is pinned so future creep trips the test that polices it:
    // `contents: read` is not decorative — the reviewer live-permission
    // re-check reads the collaborators API, exactly as route does under the
    // same scope.
    // 日本語
    // ブリッジは実際の権限を持つ（`actions: write` でコミットを push するレーンを起動できる）ので、
    // それに加えて PAT まで持ってはならない——1 回の実行で両方が揃うことこそ pwn-request を試す価値を生む。
    // 権限の範囲は完全一致で固定し、将来の権限の肥大化をこのテストで検出する。
    // `contents: read` は飾りではない: レビュアー権限の再確認で collaborators API を読むためで、
    // route ジョブも同じ権限で同じことをしている。
    expect(bridge.permissions).toEqual({
      actions: 'write',
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(readsASecret(bridgeText)).toBe(false);
    expect(bridgeText).not.toContain('actions/checkout');

    // The detector itself must not be defeated by braces inside the
    // expression — proven payloads that a `[^}]*`-shaped scan lets through.
    // 検出関数自体が、式中の波括弧で無力化されてはならない。以下は `[^}]*` 型の走査ならすり抜ける実証済みの例。
    expect(
      readsASecret('LEAKED: "${{ format(\'{0}\', secrets.CI_DEV_BOT_PAT) }}"'),
    ).toBe(true);
    expect(
      readsASecret('${{ fromJSON(\'{"a":1}\').a == secrets.CI_DEV_BOT_PAT }}'),
    ).toBe(true);
    // Plain reads are still caught, and prose stays clean.
    // 素直な参照も検出し、文章中の言及は検出しない。
    expect(readsASecret('X: "${{ secrets.CI_DEV_BOT_PAT }}"')).toBe(true);
    expect(readsASecret('prose about secrets.CI_DEV_BOT_PAT here')).toBe(false);
  });

  // 【補足】シグナルを出す条件（ジョブの if 式）を一字一句固定する。条件の意味:
  //   本家リポジトリで、head がフォーク（別リポジトリ）、base が main、PR がオープン、かつ
  //   (PR 作成者が autofix ボット または takeover ラベル付き) で、skip ラベルが無く、
  //   レビュアーが信頼される関係（author_association）またはレビューボットであること。
  // 「直接レーン」（qwen-autofix.yml 自体のトリガー）がシークレット不足で扱えないフォーク PR だけが対象。
  it('signals only the PRs the direct lane cannot serve', () => {
    // The whole gate is pinned VERBATIM: its connectives and branch order
    // are load-bearing (a flipped `||`/`&&` silently degrades fork reviews
    // to the throttled cron backstop or lets arbitrary PRs through), and a
    // substring pin cannot see them. Built from the pinned constants so a
    // change in qwen-autofix.yml fails HERE.
    // 日本語
    // ゲート全体を一字一句（VERBATIM）固定する。論理演算子と分岐の順序が重要で（`||`/`&&` を取り違えると、
    // フォークのレビューが低頻度の cron 補助経路に黙って格下げされるか、任意の PR を通してしまう）、
    // 部分文字列の固定ではそれが見えない。固定済みの定数から組み立てているので、qwen-autofix.yml 側の
    // 変更はここで失敗する。
    expect(signalJob.if).toBe(
      [
        "${{ github.repository == 'QwenLM/qwen-code'",
        '&& github.event.pull_request.head.repo.full_name != github.repository',
        "&& github.event.pull_request.base.ref == 'main'",
        "&& github.event.pull_request.state == 'open'",
        `&& (github.event.pull_request.user.login == (vars.AUTOFIX_BOT_LOGIN || '${BOT_FALLBACK}')`,
        `|| contains(toJSON(github.event.pull_request.labels.*.name), '"${TAKEOVER_LABEL}"'))`,
        `&& !contains(toJSON(github.event.pull_request.labels.*.name), '"${SKIP_LABEL}"')`,
        `&& (contains(fromJSON('${TRUSTED_ASSOC_LITERAL}'), github.event.review.author_association)`,
        `|| github.event.review.user.login == '${REVIEW_BOT}') }}`,
      ].join('\n'),
    );

    // The scope guard keeps the chain inside this repository — pinned for
    // the bridge job as well.
    // 範囲ガードで連携をこのリポジトリ内に留める——ブリッジジョブについても固定する。
    expect(bridgeJob.if).toBe(
      [
        "${{ github.repository == 'QwenLM/qwen-code'",
        "&& github.event.workflow_run.conclusion == 'success' }}",
      ].join('\n'),
    );

    // The bridge re-checks admission against LIVE state — consent can move
    // between the review and the dispatch — and SKIP wins everywhere. The
    // reviewer identity is re-checked LIVE too: association alone does not
    // guarantee write permission.
    // 日本語
    // ブリッジは「最新の状態」に対して許可条件を再確認する——同意（ラベルや編集許可）はレビューから
    // dispatch までの間に変わりうる——そして SKIP ラベルはどこでも最優先。レビュアーの身元も最新状態で
    // 再確認する: author_association だけでは書き込み権限があるとは限らないため。
    expect(bridge.env.TAKEOVER_LABEL).toBe(TAKEOVER_LABEL);
    expect(bridge.env.SKIP_LABEL).toBe(SKIP_LABEL);
    expect(bridge.env.AUTOFIX_BOT).toBe(autofix.env.AUTOFIX_BOT);
    expect(bridge.env.REVIEW_BOT).toBe(REVIEW_BOT);
    expect(bridgeScript).toContain('maintainerCanModify == true');
    expect(bridgeScript).toContain('index($take)');
    expect(bridgeScript).toContain('index($skip)');
    expect(bridgeScript).toContain(
      'gh api "repos/${REPO}/collaborators/${SIGNAL_REVIEWER}/permission"',
    );
    expect(bridgeScript).toContain(
      'if [[ "${SIGNAL_REVIEWER}" != "${REVIEW_BOT}" ]]; then',
    );
  });

  // 【補足】シグナルの if 式が、pull_request_review イベントのペイロードに実在するフィールドだけを参照していることを確認。
  it('gates the signal only on fields the review payload actually delivers', () => {
    // `pull_request_review` delivers the SIMPLE pull-request object. These
    // fields exist only on the FULL object the `pull_request` event sends, so
    // in this gate each one evaluates to null — and `null == true` is false,
    // which closes the gate for every delivery rather than for the case the
    // author meant to exclude. That is not hypothetical: `maintainer_can_modify`
    // sat in this gate from #8676 (2026-08-07) until this test was written, and
    // across 300 signal runs not one reached the signal step.
    //
    // A silent always-false is the worst failure this file can have. The gate
    // has no observable output when it holds — the whole job is one echo — so a
    // gate that never opens is indistinguishable from a repository where no fork
    // review happened to qualify. Fork reviews just quietly fall back to the
    // cron backstop, and when THAT stalls they fall through entirely.
    //
    // Anything on this list that the chain genuinely needs belongs in the
    // bridge, which reads live PR state with credentials this job deliberately
    // does not hold (`permissions: {}`, no secrets, no checkout).
    // 日本語
    // `pull_request_review` イベントは簡易版の pull request オブジェクトを送る。以下のフィールドは
    // `pull_request` イベントが送る完全版オブジェクトにしか無いので、このゲートではどれも null と評価される。
    // そして `null == true` は false なので、作者が除外したかったケースだけでなく、すべての配信でゲートが閉じる。
    // これは仮定の話ではない: `maintainer_can_modify` は #8676（2026-08-07）からこのテストが書かれるまで
    // ゲートに入っており、300 回のシグナル実行で 1 回もシグナルステップに到達しなかった。
    //
    // 黙って常に false になるのは、このファイルで起こりうる最悪の失敗だ。ゲートが通っても目に見える出力は
    // 無く（ジョブ全体が echo 1 つだけ）、決して開かないゲートは「条件を満たすフォークのレビューが
    // たまたま無かったリポジトリ」と区別できない。フォークのレビューは黙って cron の補助経路に回され、
    // それも止まれば完全に取りこぼされる。
    //
    // このリストのうち連携に本当に必要なものは、ブリッジ側に置くべきだ。ブリッジは、このジョブが
    // 意図的に持たない認証情報（`permissions: {}`、シークレットなし、チェックアウトなし）で最新の PR 状態を読む。
    const fullObjectOnlyFields = [
      'maintainer_can_modify',
      'mergeable',
      'mergeable_state',
      'rebaseable',
      'merged',
      'merged_by',
      'additions',
      'deletions',
      'changed_files',
      'commits',
      'comments',
      'review_comments',
    ];
    for (const field of fullObjectOnlyFields) {
      expect(asDotAccess(signalJob.if)).not.toMatch(
        fullObjectOnlyReference(field),
      );
    }
  });

  // Every spelling GitHub Actions accepts for one field reference. The gate
  // is written in the dot form today, but an edit in any of the others reaches
  // the same absent field and closes the gate just as permanently, so the
  // guard has to see through all of them — and through none of them reject a
  // delivered field that a full-object name merely prefixes.
  // 日本語
  // GitHub Actions が 1 つのフィールド参照について受け付けるすべての書き方。現在ゲートはドット形式で
  // 書かれているが、他のどの書き方で編集されても同じ存在しないフィールドに届き、同じくゲートを永久に閉じる。
  // だから検査はそのすべてを見抜かなければならず、かつどの書き方でも、完全版の名前が単に接頭辞になっているだけの
  // 実在フィールドを拒否してはならない。
  const referenceSpellings = (field) => [
    `github.event.pull_request.${field}`,
    `github.event.pull_request['${field}']`,
    `github.event.pull_request["${field}"]`,
    // Actions tolerates whitespace inside the index brackets, and so does
    // `asDotAccess`. Without a spelling that carries it, the helper's two
    // `\s*` are unpinned: deleting them leaves this file green while a gate
    // written in the spaced form reaches the same absent field again.
    // Actions は添字の角括弧内の空白を許容し、`asDotAccess` も同様に許容する。空白入りの書き方を
    // ここに含めないと、ヘルパーの 2 つの `\s*` が固定されず、それを消してもこのファイルは緑のまま、
    // 空白入りで書かれたゲートが再び存在しないフィールドを参照してしまう。
    `github.event.pull_request[ '${field}' ]`,
    `github.event['pull_request'].${field}`,
    `github.event['pull_request']['${field}']`,
  ];

  // 【補足】接頭辞関係にあるフィールド（merged と merged_at など）について、すべての書き方で
  // 実在フィールド側は検出されず、完全版専用フィールド側は検出されることを確認する（単語境界の検証）。
  it('rejects a full-object field without rejecting the fields it prefixes', () => {
    const prefixPairs = [
      ['merged', 'merged_at'],
      ['commits', 'commits_url'],
      ['comments', 'comments_url'],
      ['review_comments', 'review_comments_url'],
    ];
    for (const [fullObjectOnly, delivered] of prefixPairs) {
      for (const spelling of referenceSpellings(delivered)) {
        expect(asDotAccess(`${spelling} == null`)).not.toMatch(
          fullObjectOnlyReference(fullObjectOnly),
        );
      }
      for (const spelling of referenceSpellings(fullObjectOnly)) {
        expect(asDotAccess(`${spelling} == false`)).toMatch(
          fullObjectOnlyReference(fullObjectOnly),
        );
      }
    }
  });

  it('sees a full-object field through the index operator', () => {
    // The incident field, in the five non-dot spellings. Each is a legal
    // expression resolving to the same absent property, so a guard blind to
    // any of them lets the always-false gate return with this file green.
    // 事故の原因となったフィールドを、ドット以外の 5 通りの書き方で確認する。どれも同じ存在しないプロパティに
    // 解決される正当な式なので、どれか 1 つでも見逃すと、常に false のゲートがこのファイルを緑のまま復活してしまう。
    for (const spelling of referenceSpellings('maintainer_can_modify')) {
      expect(asDotAccess(`${spelling} == true`)).toMatch(
        fullObjectOnlyReference('maintainer_can_modify'),
      );
    }
  });

  it('keeps every identity literal pinned to qwen-autofix.yml', () => {
    // The fork bridge cannot import qwen-autofix.yml's env, so the copies it
    // must make are pinned HERE: if the review-bot identity, the trust list,
    // the labels, or the bot login ever change there, this test fails
    // instead of the signal silently stopping to fire.
    // 日本語
    // フォーク用ブリッジは qwen-autofix.yml の env を import できないので、作らざるを得ない複製をここで固定する:
    // レビューボットの身元・信頼リスト・ラベル・ボットのログイン名がそちらで変わったら、シグナルが黙って
    // 発火しなくなるのではなく、このテストが失敗する。

    // The review-bot login appears in BOTH the job gate and the trust-keyed
    // concurrency group; every occurrence must equal REVIEW_BOT.
    // レビューボットのログイン名はジョブのゲートと信頼度別の concurrency グループの両方に現れる。すべて REVIEW_BOT と一致すること。
    const botComparisons =
      signalText.match(/github\.event\.review\.user\.login == '([^']+)'/g) ??
      [];
    expect(botComparisons.length).toBeGreaterThanOrEqual(2);
    for (const comparison of botComparisons) {
      expect(comparison).toBe(
        `github.event.review.user.login == '${REVIEW_BOT}'`,
      );
    }

    // Every fromJSON'd association list (job gate + concurrency group) must
    // equal TRUSTED_ASSOC.
    // fromJSON で読む関係（association）リスト（ジョブのゲート + concurrency グループ）はすべて TRUSTED_ASSOC と一致すること。
    const assocLiterals = [
      ...signalText.matchAll(/fromJSON\('(\[[^\]]*\])'\)/g),
    ].map((m) => JSON.parse(m[1]));
    expect(assocLiterals.length).toBeGreaterThanOrEqual(2);
    for (const list of assocLiterals) {
      expect(list).toEqual(TRUSTED_ASSOC);
    }

    // The takeover and skip labels in the gate are quoted as JSON-array
    // ELEMENTS so a longer label sharing the prefix cannot match.
    // ゲート内の takeover / skip ラベルは JSON 配列の「要素」として引用符付きで照合するので、
    // 同じ接頭辞を持つより長いラベル名には一致しない。
    expect(signalJob.if).toContain(`'"${TAKEOVER_LABEL}"'`);
    expect(signalJob.if).toContain(`'"${SKIP_LABEL}"'`);
  });

  // 【補足】concurrency（同時実行制御）の設定で、条件外の実行が本物の実行をキャンセルしないことを確認する。
  it('isolates gated-out runs so they cannot cancel the real ones', () => {
    // Signal: concurrency is evaluated BEFORE the job `if:`, so an untrusted
    // review would otherwise cancel a queued or in-flight trusted signal and
    // then skip its own job — silently dropping the maintainer's review.
    // Trusted reviews coalesce per PR; everything else gets a run-unique
    // group, mirroring route's pattern. Pinned VERBATIM: the `&&`/`||` glue
    // between the trust clause and the two formats is exactly what routes a
    // review to one group or the other, and substring pins cannot see a
    // flipped connective.
    // 日本語
    // シグナル: concurrency はジョブの `if:` より「前に」評価される。そのため対策しないと、信頼されない
    // レビューが待機中・実行中の信頼されたシグナルをキャンセルし、自分自身のジョブはスキップする——
    // つまりメンテナーのレビューが黙って捨てられる。信頼されたレビューは PR ごとに 1 つにまとめ、
    // それ以外は実行ごとに一意なグループにする（route ジョブと同じパターン）。一字一句固定する:
    // 信頼条件と 2 つの書式をつなぐ `&&`/`||` こそがレビューの振り分け先を決めており、部分文字列の
    // 固定では演算子の取り違えを検出できない。
    // 【補足】`A && X || Y` は GitHub Actions 式での三項演算子の代用（A が真なら X、偽なら Y）。
    expect(signal.concurrency.group).toBe(
      "${{ (contains(fromJSON('" +
        TRUSTED_ASSOC_LITERAL +
        "'), github.event.review.author_association) || github.event.review.user.login == '" +
        REVIEW_BOT +
        "') && format('qwen-autofix-fork-signal-pr-{0}', github.event.pull_request.number) || format('qwen-autofix-fork-signal-{0}', github.run_id) }}",
    );
    expect(signal.concurrency['cancel-in-progress']).toBe(true);

    // Bridge: EVERY signal run fires `workflow_run: completed` — skipped and
    // cancelled ones included. Without the conclusion in the group key, a
    // skipped bridge run would cancel the in-flight real one and then skip
    // its own job; repeating the ungated review could hold the bridge off a
    // fork PR indefinitely.
    // 日本語
    // ブリッジ: シグナルの実行は、スキップやキャンセルされたものも含めて「すべて」`workflow_run: completed` を
    // 発火させる。グループのキーに conclusion（結果）を含めないと、スキップされたブリッジ実行が実行中の
    // 本物をキャンセルして自分はスキップする。条件外のレビューを繰り返せば、フォーク PR へのブリッジを
    // 無期限に妨害できてしまう。
    expect(bridge.concurrency.group).toBe(
      'qwen-autofix-fork-bridge-${{ github.event.workflow_run.conclusion }}-${{ github.event.workflow_run.head_sha }}',
    );
    expect(bridge.concurrency['cancel-in-progress']).toBe(true);
  });

  // 【補足】dispatch された qwen-autofix の route ジョブが source 入力に依存したグループ化をしないこと、
  // および source が DISPATCH_SOURCE として review-scan に渡る配線を確認する。
  it('keeps bridged dispatches run-unique and wires source for provenance', () => {
    // `source` is a public workflow_dispatch input, so no dispatch may earn
    // trusted per-PR coalescing by asserting an origin: route keeps EVERY
    // dispatch in a run-unique never-cancelled group, and fork-review bursts
    // coalesce upstream instead (the signal per PR, the bridge per
    // conclusion+head). The marker's one remaining effect — staying quiet at
    // the round cap — is honored by review-scan only after verifying
    // provenance (pinned behaviorally in qwen-autofix-workflow.test.js).
    // 日本語
    // `source` は誰でも指定できる公開の workflow_dispatch 入力なので、起動元を自称するだけで信頼された
    // PR ごとのまとめ（coalescing）を得られてはならない。route はすべての dispatch を実行ごとに一意で
    // キャンセルされないグループに置き、フォークのレビューの連打は上流でまとめる（シグナルは PR ごと、
    // ブリッジは conclusion+head ごと）。マーカーに残る唯一の効果——ラウンド上限で静かにすること——は、
    // review-scan が由来（provenance）を確認した後でのみ有効になる（qwen-autofix-workflow.test.js で挙動を固定）。
    expect(routeConcurrency.group).not.toContain('inputs.source');
    expect(routeConcurrency.group).not.toContain('forkbridge');
    expect(routeConcurrency['cancel-in-progress']).toBe(
      "${{ github.event_name != 'workflow_dispatch' }}",
    );

    // The wiring the scan's provenance check relies on: the marker reaches
    // review-scan as DISPATCH_SOURCE, and the bridge names the PR in its run
    // title so the scan has something GitHub-owned to match.
    // スキャンの由来確認が依存する配線: マーカーは DISPATCH_SOURCE として review-scan に届き、
    // ブリッジは実行タイトルに PR を記すので、スキャンは GitHub が管理する値と照合できる。
    expect(autofixText).toContain(
      "DISPATCH_SOURCE: \"${{ github.event_name == 'workflow_dispatch' && inputs.source || '' }}\"",
    );
  });

  // 【補足】qwen-fleet-shepherd.yml（定期監視）が、自分の dispatch とブリッジの dispatch を取り違えない仕組みを持つことを確認。
  it('keeps the shepherd attribution honest about foreign dispatches', () => {
    // The shepherd correlates its own liveness dispatch by polling for
    // dispatches created since T0. The bridge dispatches autonomously at
    // arbitrary times, and GitHub may expose a foreign dispatch before the
    // shepherd's own run appears — so an ambiguous window records run=none,
    // and a singleton is accepted only once it survives a second consecutive
    // poll (never on first sight). Behavioral proof lives in the shepherd
    // suite; this pins the mechanism's presence across the file boundary.
    // 日本語
    // shepherd は、時刻 T0 以降に作成された dispatch をポーリングして自分の生存確認用 dispatch を特定する。
    // ブリッジは任意のタイミングで自律的に dispatch し、GitHub は shepherd 自身の実行より先に他者の
    // dispatch を見せることがある。そのため曖昧な時間帯は run=none と記録し、候補が 1 つだけの場合も
    // 2 回連続のポーリングで残ったときだけ採用する（初見では採用しない）。挙動の証明は shepherd のテストにあり、
    // ここではファイル境界をまたいでその仕組みが存在することを固定する。
    expect(shepherdText).toContain('DISPATCH_T0=');
    expect(shepherdText).toContain('--event workflow_dispatch --limit 5');
    expect(shepherdText).toContain('[ .[] | select(.createdAt >= $t0) ]');
    expect(shepherdText).toContain('if [[ "${COUNT}" == "1" ]]; then');
    expect(shepherdText).toContain('attribution ambiguous');
    expect(shepherdText).toContain('two consecutive polls');
  });

  // 【補足】シグナルのファイル冒頭コメントが、#8671 で実際に行われた変更を正しく説明していることを確認する。
  it('documents what #8671 actually changed', () => {
    // The signal header used to cite route's `secretless` output — a
    // mechanism #8671 never shipped (it declined fork reviews inline in
    // route and added the empty-PAT fail-fast instead, recording the
    // route-output design as the rejected alternative). The header must say
    // what actually happened, and nothing may pin the wrong word again.
    // 日本語
    // シグナルの冒頭コメントは以前、route の `secretless` 出力を引用していた——#8671 では実装されなかった
    // 仕組みだ（実際には route 内でフォークのレビューをその場で断り、空の PAT での即時失敗を追加し、
    // route 出力による設計は却下案として記録した）。冒頭コメントは実際の経緯を述べ、誤った語を再び固定してはならない。
    expect(signalText).not.toContain('secretless');
    expect(signalText).not.toContain('REQUIRES #8671');
    expect(signalText).toContain('63a99c2c11');
    expect(signalText).toContain(
      "route's decide script declines\n# fork `pull_request_review` events inline",
    );
    expect(signalText).toContain(
      'review-scan fails fast at the\n# top on an empty PAT',
    );
  });

  // 【補足】ブリッジの bash スクリプトを、偽の gh コマンド（スタブ）の下で実際に実行するシナリオテスト。
  it('resolves the bound PR and dispatches it alone', () => {
    // The review's PR number and reviewer ride the signal's run-name — a
    // base-branch file the fork cannot edit — so a head SHA shared by two
    // open fork PRs dispatches only the reviewed one, and the reviewer's
    // LIVE permission is re-checked before the secret-bearing lane starts.
    // Replayed against a stub API.
    // 日本語
    // レビューの PR 番号とレビュアーはシグナルの run-name——フォークからは編集できないベースブランチの
    // ファイル——に載って運ばれる。そのため 2 つのオープンなフォーク PR が同じ head SHA を共有していても、
    // レビューされた方だけが dispatch される。また、シークレットを持つレーンが始まる前にレビュアーの
    // 最新の権限を再確認する。スタブ API を相手に再現する。
    // 【補足】managedForkPr() は「autofix 管理下のフォーク PR」の gh pr view 応答を作るヘルパーで、
    // over で一部のフィールドだけ上書きできる（スプレッド構文 `...over`）。
    const managedForkPr = (over = {}) => ({
      number: 8436,
      author: { login: BOT_FALLBACK },
      labels: [],
      headRefOid: 'b8ac04ef',
      isCrossRepository: true,
      maintainerCanModify: true,
      state: 'OPEN',
      baseRefName: 'main',
      ...over,
    });
    // 【補足】runBridge() は一時ディレクトリに gh スタブを置いてブリッジスクリプトを実行し、
    // 終了コード・標準出力/エラー・gh 呼び出しログ・ステップサマリーを返す。スタブの挙動:
    //   - gh api ...       → レビュアー権限（reviewerPermission）を返す。permissionLookupFails なら失敗
    //   - gh pr view ...   → viewed の JSON を返す。viewFails なら失敗
    //   - gh workflow run  → 呼び出し回数を数え、dispatchFails 回目までは失敗（再試行の検証用）
    // 引数は printf '%q' でシェル引用形式にしてログに残す。
    const runBridge = ({
      signalTitle = 'fork-signal: PR 8436 reviewed by a-maintainer',
      signalHeadSha = 'b8ac04ef',
      viewed = managedForkPr(),
      viewFails = false,
      reviewerPermission = 'write',
      permissionLookupFails = false,
      dispatchFails = 0,
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'fork-bridge-'));
      try {
        const callsFile = join(dir, 'calls');
        const summaryFile = join(dir, 'summary');
        writeFileSync(callsFile, '');
        writeFileSync(summaryFile, '');
        writeFileSync(
          join(dir, 'gh'),
          `#!/bin/bash
printf '%q ' "$@" >> '${callsFile}'
printf '\\n' >> '${callsFile}'
if [[ "$1" == 'api' ]]; then
  ${permissionLookupFails ? 'exit 1' : ''}
  printf '%s' '${reviewerPermission}'
  exit 0
fi
if [[ "$1" == 'pr' && "$2" == 'view' ]]; then
  ${viewFails ? 'exit 1' : ''}
  printf '%s' '${JSON.stringify(viewed).replace(/'/g, "'\\''")}'
  exit 0
fi
if [[ "$1" == 'workflow' && "$2" == 'run' ]]; then
  n="$(cat '${dir}/dispatches' 2>/dev/null || echo 0)"
  n=$(( n + 1 )); printf '%s' "$n" > '${dir}/dispatches'
  [[ "$n" -le ${dispatchFails} ]] && exit 1
  exit 0
fi
exit 1
`,
        );
        chmodSync(join(dir, 'gh'), 0o755);
        const result = spawnSync(
          'bash',
          [
            '-c',
            // Production shell for a `run:` step under `defaults.run.shell:
            // bash` — errexit and pipefail both live.
            // `defaults.run.shell: bash` の下での `run:` ステップと同じ本番のシェル設定——errexit と pipefail の両方が有効。
            // 【補足】sleep を何もしない関数で上書きし、再試行の待ち時間でテストが遅くならないようにしている。
            ['set -eo pipefail', 'sleep() { :; }', bridgeScript].join('\n'),
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              REPO: 'QwenLM/qwen-code',
              SIGNAL_HEAD_SHA: signalHeadSha,
              SIGNAL_TITLE: signalTitle,
              GITHUB_TOKEN: 'stub',
              GITHUB_SERVER_URL: 'https://github.com',
              GITHUB_STEP_SUMMARY: summaryFile,
              AUTOFIX_BOT: BOT_FALLBACK,
              REVIEW_BOT,
              TAKEOVER_LABEL,
              SKIP_LABEL,
            },
            encoding: 'utf8',
          },
        );
        return {
          status: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
          calls: readFileSync(callsFile, 'utf8'),
          summary: readFileSync(summaryFile, 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // Happy path: a trusted reviewer, and the bound PR still carries the
    // reviewed head and is still managed.
    // 正常系: 信頼されたレビュアーで、対応付けた PR がまだレビュー時の head を持ち、管理対象のまま。
    const ok = runBridge({});
    expect({ status: ok.status, stderr: ok.stderr }).toEqual({
      status: 0,
      stderr: '',
    });
    expect(ok.calls).toContain('collaborators/a-maintainer/permission');
    expect(ok.calls).toContain('pr_number=8436');
    expect(ok.calls).toContain('source=fork-bridge');
    expect(ok.calls.match(/workflow run/g) ?? []).toHaveLength(1);
    expect(ok.stdout).toContain('dispatched the autofix review lane');
    expect(ok.summary).toContain('#8436');

    // The review bot keeps its route-mirrored exception: dispatched without
    // any collaborator-permission lookup.
    // レビューボットは route と同じ例外扱いを保つ: collaborator 権限の確認なしで dispatch される。
    const botReview = runBridge({
      signalTitle: `fork-signal: PR 8436 reviewed by ${REVIEW_BOT}`,
    });
    expect(botReview.status).toBe(0);
    expect(botReview.calls).toContain('pr_number=8436');
    expect(botReview.calls).not.toContain('collaborators/');

    // A bot-suffixed reviewer (org-member app) parses and dispatches too —
    // the capture must not choke on the brackets.
    // `[bot]` 接尾辞付きのレビュアー（組織メンバーの App）も解析・dispatch される——正規表現の取り出しが角括弧で詰まってはならない。
    const botSuffix = runBridge({
      signalTitle: 'fork-signal: PR 8436 reviewed by some-app[bot]',
    });
    expect(botSuffix.status).toBe(0);
    expect(botSuffix.calls).toContain('pr_number=8436');

    // A below-write reviewer is declined LIVE, exactly as the direct lane
    // declines the same review; a failed lookup fails the same way closed.
    // 書き込み未満の権限のレビュアーは、直接レーンが同じレビューを断るのと同様に最新状態で断られる。
    // 権限の取得に失敗した場合も同じく安全側（拒否）に倒れる。
    for (const over of [
      { reviewerPermission: 'triage' },
      { reviewerPermission: 'read' },
      { reviewerPermission: '' },
      { permissionLookupFails: true },
    ]) {
      const declined = runBridge(over);
      expect(declined.status).toBe(0);
      expect(declined.stdout).toContain('below write');
      expect(declined.calls).not.toContain('workflow run');
    }

    // An unparseable run title is a broken signal/bridge contract — red,
    // never a silent no-op or a guessed dispatch.
    // 解析できない実行タイトルはシグナル/ブリッジ間の約束が壊れているということなので失敗（赤）にする。
    // 黙って何もしない、あるいは推測で dispatch することは決してしない。
    const unparseable = runBridge({ signalTitle: 'some unexpected title' });
    expect(unparseable.status).toBe(1);
    expect(unparseable.stdout).toContain('could not parse the PR binding');
    expect(unparseable.calls).not.toContain('workflow run');

    // A benign concurrent push: the head moved between the review and the
    // bridge. Green no-op — NOT a red run reading the race as a forgery —
    // and nothing is dispatched on a stale head.
    // 無害な同時 push: レビューからブリッジまでの間に head が動いた。何もせず成功（緑）とする——競合を
    // 偽造と読んで失敗（赤）にはしない——そして古い head に対しては何も dispatch しない。
    const moved = runBridge({ signalHeadSha: 'deadbeef' });
    expect(moved.status).toBe(0);
    expect(moved.stdout).toContain('no longer carries head');
    expect(moved.calls).not.toContain('workflow run');

    // Admission re-derived from live state: each withdrawn consent is a
    // green no-op, never a dispatched run.
    // 許可条件は最新状態から導き直す: 同意が取り下げられた各ケースは何もせず成功し、決して dispatch しない。
    for (const over of [
      { maintainerCanModify: false }, // edits turned off since the review （レビュー後にメンテナー編集が無効化された）
      { isCrossRepository: false }, // retargeted/converted to in-repo （同一リポジトリ内の PR に変わった）
      {
        author: { login: 'a-contributor' },
      }, // neither bot-authored nor takeover-labeled （ボット作成でも takeover ラベル付きでもない）
      { labels: [{ name: SKIP_LABEL }, { name: TAKEOVER_LABEL }] }, // skip wins （skip ラベルが優先）
      { state: 'CLOSED' }, // closed since the review （レビュー後にクローズされた）
      { baseRefName: 'release' }, // retargeted away from main （ベースが main 以外に変更された）
    ]) {
      const withdrawn = runBridge({ viewed: managedForkPr(over) });
      expect(withdrawn.status).toBe(0);
      expect(withdrawn.calls).not.toContain('workflow run');
    }

    // A takeover-labeled human PR with edits on IS dispatched — to the
    // bound number only, even though the head could be shared.
    // takeover ラベル付きで編集許可のある人間の PR は dispatch される——head が共有されうる場合でも、対応付けた番号だけに。
    const takeover = runBridge({
      signalTitle: 'fork-signal: PR 900 reviewed by a-maintainer',
      viewed: managedForkPr({
        number: 900,
        author: { login: 'a-contributor' },
        labels: [{ name: TAKEOVER_LABEL }],
      }),
    });
    expect(takeover.status).toBe(0);
    expect(takeover.calls).toContain('pr_number=900');
    expect(takeover.calls.match(/pr_number=/g) ?? []).toHaveLength(1);

    // An unreadable bound PR is red: the bridge cannot tell a signal it
    // should have served from one it should not, and staying silent would
    // look exactly like a healthy bridge with nothing to do.
    // 対応付けた PR が読めない場合は失敗（赤）にする: ブリッジは処理すべきシグナルかどうか判断できず、
    // 黙っていると「やることが無い健全なブリッジ」と見分けがつかないから。
    expect(runBridge({ viewFails: true }).status).toBe(1);

    // A transient dispatch failure retries; a persistent one reds the run
    // after three attempts instead of dropping the review on the floor.
    // 一時的な dispatch 失敗は再試行する。失敗が続く場合は、レビューを黙って捨てるのではなく、3 回試行した後に実行を失敗させる。
    const flaky = runBridge({ dispatchFails: 1 });
    expect(flaky.status).toBe(0);
    expect(flaky.stdout).toContain('dispatched the autofix review lane');
    expect(flaky.calls.match(/workflow run/g) ?? []).toHaveLength(2);
    const dead = runBridge({ dispatchFails: 9 });
    expect(dead.status).toBe(1);
    expect(dead.stderr).toContain('(attempt 3/3)');
    expect(dead.calls.match(/workflow run/g) ?? []).toHaveLength(3);
  });
});
