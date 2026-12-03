/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The gap these close, and the noise they must not make.
//
// `/review` runs on other people's repositories. A built-in checklist that fires on
// every one of them, saying things their maintainers already decided against, is not
// a feature — it is the thing that teaches an author to stop reading the review. So
// two properties are tested here with equal weight: that the rule ARRIVES when the
// diff touches a workflow, and that it is ABSENT, and silent, when it does not.
//
// 日本語
// これらのルールが埋める穴と、出してはならないノイズ。
//
// `/review` は他人のリポジトリで実行される。どのリポジトリでも発火し、メンテナーがすでに不採用と決めたことを
// 言い立てる組み込みチェックリストは機能ではない — 作者にレビューを読まなくさせる原因そのものである。そこでここでは
// 2 つの性質を同じ重みで検証する: 差分がワークフローに触れたときにルールが「届く」こと、そして触れないときには
// 「現れず」、何も言わないこと。
//
// 【補足】このファイルの役割: path-rules.ts の pathRulesFor() と PATH_RULES の単体テスト。
// pathRulesFor() は変更ファイルのパス一覧から該当する「パス別チェックリスト」（GitHub Actions ワークフロー、
// シェル/CI スクリプトと実行レーン、Java/JVM 性能、利用者向け契約ドキュメント）を Markdown で組み立て、
// ../agent-prompt.ts がレビューエージェントへの指示（brief）に追記する。
// テストは大きく 4 種類: (1) 各ルールの matches() がどのパスに一致するかの表（境界値を網羅し、正規表現の
// 狭め・広げの退行を検出）、(2) 出力に必須の文言が含まれるか（チェックリストの要点が消えていないか）、
// (3) 見出しに列挙するパス数の上限と並び順、(4) 攻撃者が作れる長いパスでも照合が線形時間で終わるか（ReDoS 対策）。

import { describe, it, expect } from 'vitest';
import { pathRulesFor, PATH_RULES } from './path-rules.js';

describe('pathRulesFor — scoped, or it is noise', () => {
  it('is empty for a diff that touches no rule-governed file', () => {
    // The common case, and the one that has to cost nothing. A TypeScript PR must
    // not be handed a GitHub Actions syllabus.
    // よくあるケースであり、コストがゼロでなければならないケース。TypeScript の PR に GitHub Actions の教本を渡してはならない。
    expect(pathRulesFor(['src/pay.ts', 'src/pay.test.ts', 'README.md'])).toBe(
      '',
    );
  });

  // 【補足】ファイルが 1 つもない差分でも空文字列を返す（例外にならない）。
  it('is empty for a diff with no files at all', () => {
    expect(pathRulesFor([])).toBe('');
  });

  it('attaches the workflow checklist when a workflow changes', () => {
    const out = pathRulesFor(['.github/workflows/ci.yml', 'src/pay.ts']);
    expect(out).toContain('GitHub Actions workflows');
    // And it names which file triggered it — an agent that cannot see why a rule
    // arrived applies it to the wrong file.
    // そしてどのファイルが発火させたかを名指す — ルールが届いた理由が見えないエージェントは、それを誤ったファイルに適用してしまう。
    expect(out).toContain('.github/workflows/ci.yml');
    expect(out).not.toContain('src/pay.ts');
  });

  // 【補足】パス → 「いずれかのルールが一致するか」の対応表によるパラメータ化テスト。
  // 各行は正規表現を 1 箇所だけ変えた退行（狭める/広げる）で結果が反転するよう選ばれており、行を消すと
  // その退行が検出できなくなる。行ごとのコメントは、その行が何の境界を固定しているかを説明する。
  it.each([
    ['.github/workflows/ci.yml', true],
    ['.github/workflows/nested/ci.yaml', true],
    ['.github/actions/setup/action.yml', true],
    ['.github/dependabot.yml', false],
    ['.github/ISSUE_TEMPLATE/bug.yml', false],
    ['deploy/workflows/ci.yml', false],
    ['src/github/workflows/ci.yml', false],
    ['src/main/java/com/x/Main.java', true],
    ['Main.java', true],
    ['src/main/kotlin/Main.kt', false],
    ['docs/notes.java.md', false],
    ['scripts/build.sh', true],
    ['tools/release.bash', true],
    // pathTool routes .ksh/.dash to shellcheck, so the lane syllabus is owed
    // to the same files; the rest pin every remaining extension alternative.
    // pathTool は .ksh/.dash を shellcheck に回すので、同じファイルにはレーンの教本も必要。残りは拡張子の選択肢をすべて固定する。
    ['scripts/deploy.ksh', true],
    ['tools/setup.dash', true],
    ['scripts/win/setup.ps1', true],
    ['ci/cleanup.zsh', true],
    ['tools/win/build.bat', true],
    ['tools/win/setup.cmd', true],
    ['.github/scripts/label-pr.mjs', true],
    // py/rb/pl are matched by no lane branch of their own — they reach the
    // lane syllabus only through the rule's composition with the
    // GITHUB_ACTIONS arm; these rows pin each spelling of the filter.
    // py/rb/pl はレーンルール自身のどの分岐にも一致しない — GITHUB_ACTIONS の分岐との組み合わせを通じてのみ
    // レーンの教本に届く。これらの行はフィルターの各綴りを固定する。
    ['.github/scripts/triage.py', true],
    ['.github/scripts/hook.rb', true],
    ['.github/scripts/tool.pl', true],
    // The node spellings the script arm admits that no lane arm rescues:
    // js pins the bare [cm]? form, cjs the c-branch, tsx the x-suffix.
    // スクリプト分岐が受け入れ、レーン分岐では救われない node 系の綴り: js は [cm]? なしの形、cjs は c の分岐、tsx は x 接尾辞を固定する。
    ['.github/scripts/helper.js', true],
    ['.github/scripts/helper.cjs', true],
    ['.github/scripts/helper.tsx', true],
    ['.github/actions/setup/entrypoint.sh', true],
    ['.github/actions/setup/README.md', false],
    // A document under .github/scripts has no lanes and no shell.
    // .github/scripts 配下の文書には、実行レーンもシェルもない。
    ['.github/scripts/README.md', false],
    ['scripts/tests/install-script.test.js', true],
    ['scripts/tests/install-script.test.mts', true],
    ['packages/cli/scripts/tests/pack.spec.ts', true],
    // The suite config decides which lanes collect the script tests, and it
    // carries a live platform gate — the lane-inventory question applies.
    // テストスイートの設定は、どのレーンがスクリプトのテストを集めるかを決め、実際にプラットフォームの条件分岐を持つ —
    // 「どのレーンで実行されるか」の問いが当てはまる。
    ['scripts/tests/vitest.config.ts', true],
    ['scripts/tests/vitest.config.mts', true],
    // Mid-path form: the anchor is a scripts/tests directory wherever it
    // sits, not the repo root.
    // パス途中の形: 基準はリポジトリルートではなく、どこにあっても scripts/tests ディレクトリである。
    ['packages/cli/scripts/tests/vitest.config.ts', true],
    // The scripts-test branch is anchored to a scripts/ directory, not to a
    // directory that merely ends in the word.
    // スクリプトテストの分岐は scripts/ ディレクトリに固定されており、名前がその単語で終わるだけのディレクトリには一致しない。
    ['myscripts/install.test.ts', false],
    ['prescripts/tests/vitest.config.ts', false],
    // A Dockerfile's RUN lines are shell in the image's userland; every
    // spelling pathTool's hadolint branch recognises is governed.
    // Dockerfile の RUN 行はイメージのユーザーランドで動くシェルである。pathTool の hadolint 分岐が認識する綴りはすべて対象。
    ['Dockerfile', true],
    ['docker/build.dockerfile', true],
    ['ci/Dockerfile.alpine', true],
    ['src/mydockerfile', false],
    // The lane rule composes pathTool's basename-based hadolint branch: a
    // file UNDER a directory merely named Dockerfile.* is not a Dockerfile.
    // レーンルールは pathTool のベース名に基づく hadolint 分岐を組み合わせている: Dockerfile.* という名前の
    // ディレクトリの「配下」にあるファイルは Dockerfile ではない。
    ['Dockerfile.d/README.md', false],
    ['docker/Dockerfile.prod/app.conf', false],
    // The hadolint arm narrows pathTool's basename-prefix branch for the
    // brief: a document about Dockerfiles is prose, not a build recipe —
    // every extension the guard names is pinned, or a narrowing of the
    // list ships green.
    // hadolint 分岐は brief のために pathTool のベース名接頭辞の分岐を狭めている: Dockerfile についての文書は散文であって
    // ビルド手順ではない — ガードが挙げる拡張子はすべて固定する。そうしないと一覧を狭めてもテストが通ってしまう。
    ['docs/dockerfile.md', false],
    ['docs/dockerfile.best-practices.md', false],
    ['docs/dockerfile.txt', false],
    ['docs/dockerfile.rst', false],
    ['docs/dockerfile.adoc', false],
    ['docs/dockerfile.html', false],
    ['docs/dockerfile.org', false],
    ['docs/dockerfile.yaml', false],
    ['docs/dockerfile.json', false],
    ['Dockerfile.swp', false],
    ['docker/Dockerfile.lock', false],
    // A test outside the script layer is not handed a shell syllabus, and a
    // document that merely talks about one is not code.
    // スクリプト層の外にあるテストにはシェルの教本を渡さず、シェルについて書いているだけの文書はコードではない。
    ['src/pay.test.ts', false],
    ['scripts/build.js', false],
    ['docs/how-to-run.sh.md', false],
    // The security checklist's script arm stops at the two workflow-helper
    // conventions under .github: which scripts a workflow calls beyond them
    // is content-defined, and a path matcher that cannot see run: lines
    // must not pretend otherwise.
    // セキュリティチェックリストのスクリプト分岐は、.github 配下の 2 つのワークフロー補助スクリプトの慣習で止める:
    // ワークフローがそれ以外にどのスクリプトを呼ぶかは内容で決まり、run: 行を見られないパス照合器が分かるふりをしてはならない。
    ['scripts/triage.py', false],
    // Extensionless hooks are shellchecked by toolFor's shebang branch,
    // which reads content; matches() sees the path alone and cannot tell a
    // hook from a README, so it declines to guess — a visible decision.
    // 拡張子のないフックは toolFor の shebang 分岐（内容を読む）で shellcheck される。matches() はパスしか見ないので
    // フックと README を区別できず、推測しないことにしている — 明示的な決定である。
    ['.husky/pre-commit', false],
    ['hooks/prepush', false],
    // Consumer-facing contract documentation. Governance comes from LOCATION —
    // a reference section or an SDK package — and never from a keyword in a
    // filename; every alternative of both the location branches and the
    // genre exclusion is pinned here, or narrowing one ships green.
    // 利用者向けの契約ドキュメント。対象かどうかは「場所」で決まる — リファレンスの節か SDK パッケージか — ファイル名の
    // キーワードでは決して決まらない。場所の分岐とジャンル除外の両方の選択肢をすべてここで固定する。そうしないと
    // どれかを狭めてもテストが通ってしまう。
    ['docs/developers/qwen-serve-protocol.md', true],
    ['docs/developer/api.md', true],
    ['docs/api/sessions.mdx', true],
    ['docs/reference/routes.md', true],
    ['docs/protocol/frames.md', true],
    ['docs/protocols/session.md', true],
    ['packages/sdk-typescript/README.md', true],
    ['packages/sdk-java/docs/usage.md', true],
    ['sdks/go/README.md', true],
    ['docs/developers/schema.json', false],
    // A keyword in the name buys nothing outside a governed location: this is
    // the branch that was withdrawn, and these rows are what keep it withdrawn.
    // 対象の場所の外では、名前のキーワードは何の意味も持たない: これは撤回された分岐であり、これらの行が撤回を保つ。
    ['integrations/wire-format.md', false],
    ['integrations/openapi.md', false],
    ['PROTOCOL.md', false],
    ['docs/users/features/live-state-protocol.md', false],
    ['docs/users/features/code-review.md', false],
    ['src/sdkstuff/notes.md', false],
    // The genre exclusion, in BOTH forms, for every member of its list. The
    // directory rows sit outside a governed location on purpose only where the
    // genre is the whole point; the rest are inside one, so the exclusion is
    // the deciding clause and a deleted member flips the row.
    // ジャンル除外を、両方の形（ディレクトリとファイル名）で、一覧の全メンバーについて固定する。ディレクトリの行が
    // 対象の場所の外にあるのは、ジャンルこそが要点である場合だけ。それ以外は対象の場所の中にあるので、除外が決め手となり、
    // メンバーを 1 つ消すとその行の結果が反転する。
    ['docs/api/design/overview.md', false],
    ['docs/api/designs/overview.md', false],
    ['docs/api/plan/rollout.md', false],
    ['docs/api/plans/rollout.md', false],
    ['docs/api/rfc/0001.md', false],
    ['docs/api/rfcs/0001.md', false],
    ['docs/api/proposal/idea.md', false],
    ['docs/api/proposals/idea.md', false],
    ['docs/api/adr/0003.md', false],
    ['docs/api/adrs/0003.md', false],
    ['docs/api/changelog/2026-08.md', false],
    ['docs/api/changelogs/2026-08.md', false],
    ['docs/developers/changelog/entries.md', false],
    ['docs/api/design.md', false],
    ['docs/api/plan-b.md', false],
    ['docs/api/rfc-0001.md', false],
    ['docs/api/proposal.md', false],
    ['docs/api/adr-0003.md', false],
    ['docs/api/CHANGELOG.md', false],
    ['packages/sdk-typescript/CHANGELOG.md', false],
    ['docs/design/2026-08-18-live-state-protocol.md', false],
    ['docs/plans/rollout-protocol.md', false],
    ['docs/rfcs/0001-protocol.md', false],
    ['proposals/wire-protocol.md', false],
    ['adrs/0001-protocol.md', false],
    // A stem that merely STARTS with the letters of a genre is not that genre.
    // ジャンル名の文字で「始まる」だけのファイル名幹（stem）は、そのジャンルではない。
    ['docs/api/designer-notes.md', true],
    ['docs/api/planning-board.md', true],
    // …but a genre as a whole trailing token IS that genre: the exclusion is
    // separator-anchored, not start-anchored, so a numbered or dated genre
    // filename inside a governed section stays out.
    // …しかし末尾の独立したトークンとしてのジャンル名は、そのジャンルである: 除外は先頭ではなく区切り文字を基準にしているので、
    // 対象の節の中にある番号付き・日付付きのジャンルのファイル名は対象外のまま。
    ['docs/api/0003-adr.md', false],
    ['docs/api/2026-changelog.md', false],
    ['docs/api/the-plan.md', false],
    ['docs/api/plan_b.md', false],
    ['docs/api/rfc.0001.md', false],
    ['docs/api/designs.md', false],
    // Per-version history is the same genre as a changelog, and this repository
    // ships one inside a governed location.
    // バージョンごとの履歴は変更履歴（changelog）と同じジャンルであり、このリポジトリは対象の場所の中にそれを置いている。
    ['packages/sdk-java/qwencode/RELEASE.md', false],
    ['docs/api/RELEASE-NOTES.md', false],
    ['docs/api/release/2026-08.md', false],
    // Repository-meta and agent-context files, matched whole — the exact match
    // is what lets `qwen` exclude an agent-context file without touching
    // `qwen-serve-protocol.md` two rows up.
    // リポジトリのメタ情報とエージェント用コンテキストのファイル。名前全体で一致させる — 完全一致だからこそ、
    // 2 行上の `qwen-serve-protocol.md` に影響せずに `qwen` でエージェント用コンテキストファイルを除外できる。
    ['docs/developers/contributing.md', false],
    ['docs/developers/roadmap.md', false],
    ['packages/sdk-java/client/QWEN.md', false],
    ['docs/api/AGENTS.md', false],
    // Accepted residue, pinned so the decision is visible rather than assumed:
    // non-contract prose inside a reference tree that no closed set describes.
    // 受け入れた残り（residue）。前提とせず決定として見えるように固定する: どの閉じた集合でも表せない、
    // リファレンスツリー内の契約でない散文。
    ['docs/developers/architecture.md', true],
    // Both section names are plural-tolerant, like every genre member.
    // どちらの節名も、ジャンルの各メンバーと同じく複数形を許容する。
    ['docs/references/routes.md', true],
    ['docs/apis/routes.md', true],
    // The markdown extension family, all spellings — governance is by location,
    // so which spelling the file uses cannot decide it.
    // Markdown 拡張子の系統の全綴り — 対象は場所で決まるので、ファイルがどの綴りを使うかで決まってはならない。
    ['docs/api/routes.markdown', true],
    ['docs/developers/protocol.mdown', true],
    ['docs/api/ROUTES.MD', true],
    ['docs/API/routes.md', true],
    ['docs/api/Design/overview.md', false],
    // A reference section nested inside a package is still a reference section.
    // パッケージの中に入れ子になったリファレンスの節も、リファレンスの節である。
    ['packages/foo/docs/api/routes.md', true],
    // The SDK branch is anchored to a package root. Digits and multiple
    // hyphenated suffixes are part of real package names; an `sdk*` segment
    // deeper in the tree is the tree-wide entrance the keyword branch was
    // withdrawn for.
    // SDK の分岐はパッケージのルートに固定されている。数字や複数のハイフン区切りの接尾辞は実在のパッケージ名の一部である。
    // ツリーの深い位置にある `sdk*` セグメントは、キーワード分岐が撤回された理由である「ツリー全体からの入口」になる。
    ['packages/sdk-core-v2/README.md', true],
    ['packages/sdk-v2/README.md', true],
    ['lib/sdk-go/README.md', true],
    ['libs/sdk-go/README.md', true],
    ['docs/users/features/sdk-notes/overview.md', false],
    ['docs/users/sdk/quickstart.md', false],
    ['examples/sdk/README.md', false],
    ['test/fixtures/sdk-python/README.md', false],
    ['vendor/sdk-go/notes.md', false],
    // R3: the members and boundaries a narrowing or a widening would flip.
    // Genre plurals, both the directory and the stem form.
    // R3: 狭めたり広げたりすると結果が反転するメンバーと境界。
    // ジャンルの複数形を、ディレクトリと stem の両方の形で。
    ['docs/api/releases/2026-08.md', false],
    ['docs/api/releases-notes.md', false],
    // Every remaining member of the closed meta/agent-context set.
    // メタ情報・エージェント用コンテキストの閉じた集合の残り全メンバー。
    ['docs/api/LICENSE.md', false],
    ['docs/api/LICENCE.md', false],
    ['docs/developers/CODE_OF_CONDUCT.md', false],
    ['docs/api/code-of-conduct.md', false],
    ['packages/sdk-typescript/SUPPORT.md', false],
    ['docs/api/AUTHORS.md', false],
    ['docs/api/GOVERNANCE.md', false],
    ['docs/developers/CLAUDE.md', false],
    // The section TERMINATOR: both location branches match a directory, so a
    // dropped `/` would revive governance-by-filename — the withdrawn branch.
    // 節の「終端」: どちらの場所の分岐もディレクトリに一致するので、`/` を落とすとファイル名による判定 —
    // 撤回された分岐 — が復活してしまう。
    ['docs/api.md', false],
    ['docs/protocol.md', false],
    ['docs/developers.md', false],
    ['sdk-notes.md', false],
    ['packages/sdk-go.md', false],
    // Case-insensitivity of the SDK branch, and the space member of the stem
    // separator class — both flip nothing without a row of their own.
    // SDK 分岐の大文字小文字の無視と、stem 区切り文字クラスの空白 — どちらも専用の行がなければ何も反転しない。
    ['SDK-GO/README.md', true],
    ['docs/api/release notes.md', false],
    // Trees whose prose the diff's author does not own, even when they carry a
    // whole reference section.
    // 差分の作者が文章を所有していないツリー。リファレンスの節を丸ごと含んでいても対象外。
    ['vendor/some-lib/docs/api/reference.md', false],
    ['third_party/docs/protocols/frames.md', false],
    ['test/fixtures/docs/reference/sample.md', false],
    ['node_modules/pkg/docs/api/x.md', false],
    // The members, boundary anchors and /i flag the rows above leave unpinned:
    // each survives a one-edit mutation of the closed set without a row.
    // 上の行では固定されていないメンバー、境界の基準、/i フラグ: どれも行がなければ閉じた集合への 1 箇所の変更をすり抜ける。
    ['vendors/lib/docs/api/x.md', false],
    ['third-party/lib/docs/protocols/frames.md', false],
    ['src/__fixtures__/docs/api/x.md', false],
    ['Vendor/some-lib/docs/api/reference.md', false],
    ['Third_Party/lib/docs/api/x.md', false],
    // The separator-less spelling is a conventional vendor directory name in
    // its own right, so the separator is optional.
    // 区切り文字のない綴りもそれ自体が慣習的な vendor ディレクトリ名なので、区切り文字は省略可能。
    ['thirdparty/some-lib/docs/api/reference.md', false],
    // A segment that merely contains or adjoins a member is not the member:
    // dropping either boundary anchor flips nothing without these rows.
    // メンバーを含む・隣接するだけのセグメントはメンバーではない: これらの行がなければ、どちらの境界の基準を落としても何も反転しない。
    ['docs/api/myvendor/x.md', true],
    ['docs/api/vendor-notes.md', true],
  ])('%s → governed by a rule: %s', (path, governed) => {
    expect(PATH_RULES.some((r) => r.matches(path))).toBe(governed);
  });

  it('names the attack classes no dimension agent would think to ask about', () => {
    const out = pathRulesFor(['.github/workflows/x.yml']);
    // The one that matters most: a privileged trigger that runs the contributor's
    // code with the base repository's write token.
    // 最も重要なもの: 特権のあるトリガーが、ベースリポジトリの書き込みトークンでコントリビューターのコードを実行すること。
    expect(out).toContain('pull_request_target');
    expect(out).toContain('head.sha');
    // Expression injection into `run:`.
    // `run:` への式インジェクション（expression injection）。
    expect(out).toMatch(/interpolated into a `run:`/);
    // And the two that shade into taste, which is why they are Suggestions.
    // そして好みの領域にかかる 2 つ。だからこれらは Suggestion である。
    expect(out).toContain('mutable tag');
    expect(out).toContain('permissions:');
  });

  it('does not turn a foreign project into a lint sweep', () => {
    // Three self-restraints, because /review runs on repositories whose maintainers
    // never asked for this: it reviews the DIFF, it exempts the conventions almost
    // everyone keeps, and it says out loud that a false alarm costs more than a
    // missed nit.
    // 3 つの自制。/review はメンテナーが頼んでもいないリポジトリで実行されるため: レビューするのは「差分」であること、
    // ほぼ誰もが守っている慣習は例外とすること、誤報は細かい指摘の見逃しより高くつくと明言すること。
    const out = pathRulesFor(['.github/workflows/x.yml']);
    expect(out).toContain('reviewing this diff, not auditing this file');
    expect(out).toMatch(/actions\/\*.*common exception/s);
    expect(out).toContain('Favour precision over recall');
    // The two taste-adjacent items are Suggestions, and say so.
    // 好みに近い 2 項目は Suggestion であり、そう明記している。
    expect(out).toMatch(/\*\*Recommendations \(Suggestion\)/);
  });

  it('does not make the blast radius of a blocker into a separate Suggestion', () => {
    // Dogfooded against a planted vulnerability, the security agent read the flat
    // rule ("`permissions:` is a Suggestion") and escalated anyway — "grants maximum
    // token scope to a job that processes untrusted contributor code, amplifying the
    // RCE above". It was right and the rule was too coarse. A broad token on a job
    // that runs the contributor's code is not a recommendation; it is how far the
    // blocker reaches.
    // 意図的に仕込んだ脆弱性で実際に試すと、セキュリティエージェントは単純なルール（「`permissions:` は Suggestion」）を読んだうえで
    // それでも重大度を上げた — 「信頼できないコントリビューターのコードを処理するジョブに最大のトークン範囲を与え、上の RCE を増幅する」。
    // エージェントが正しく、ルールが粗すぎた。コントリビューターのコードを実行するジョブの広いトークンは推奨事項ではなく、
    // ブロッカーの影響範囲そのものである。
    const out = pathRulesFor(['.github/workflows/x.yml']);
    expect(out).toContain('blast radius of the blocker above');
  });

  it('asks whether a cache mechanism can fire at all, not only whether it is safe', () => {
    // The checklist already covered a cache a fork can *poison*. It said nothing
    // about one that can never *hit*, and on a real PR that gap held: the producer
    // and the consumer shared a key and shared the `path:` line, so every
    // YAML-shape assertion went green while `actions/cache` hashed two different
    // `version`s — host path vs container path, zstd vs gzip — and no restore
    // could ever match. Shape parity between the two sides is not identity parity,
    // and no dimension agent asks which runner each side actually runs on.
    // チェックリストはフォークが*汚染*できるキャッシュは扱っていたが、決して*ヒット*しないキャッシュについては何も言っていなかった。
    // 実際の PR でその穴が問題になった: 生成側と利用側がキーも `path:` 行も共有していたので YAML の形の検証はすべて通ったが、
    // `actions/cache` は 2 つの異なる `version`（ホストのパスとコンテナのパス、zstd と gzip）をハッシュしており、
    // 復元は決して一致し得なかった。両側の形の一致は同一性の一致ではなく、各側が実際にどのランナーで動くかを問う観点エージェントはいない。
    const out = pathRulesFor(['.github/workflows/x.yml']);
    expect(out).toContain('never agree on identity');
    // What settles it is a comparison of environments, not of YAML strings.
    // 決め手は YAML の文字列ではなく、実行環境の比較である。
    expect(out).toMatch(/Compare the \*\*environments\*\*/);
    expect(out).toContain('runs-on');
    // And a miss nobody can observe is part of the finding, not a separate nit.
    // そして誰も観測できないキャッシュミスは指摘の一部であり、別の細かい指摘ではない。
    expect(out).toContain('$GITHUB_STEP_SUMMARY');
  });

  it('caps the path list for workflow files too', () => {
    // The cap is rule-agnostic: a diff touching 15 workflows gets the same
    // truncation as a large Java PR.
    // 上限はルールに依存しない: 15 個のワークフローに触れる差分も、大きな Java の PR と同じように切り詰められる。
    const many = Array.from(
      { length: 15 },
      (_, i) => `.github/workflows/ci${i}.yml`,
    );
    const out = pathRulesFor(many);
    expect(out).toContain('…and 5 more');
    expect(out).toContain('.github/workflows/ci9.yml');
    expect(out).not.toContain('.github/workflows/ci10.yml');
  });
});

describe('pathRulesFor — the shell/CI-lane rule', () => {
  // The gap it closes, measured on a real PR (#9220): eight review rounds on
  // Linux runners hardened a workflow's wipe script, added `realpath -m` to
  // canonicalize its path guard, and added a test pinning that line. `-m` is a
  // GNU coreutils extension — Darwin's realpath(1) exits 1 on it — so the
  // script's `|| printf` fallback silently keeps the raw path and the new test
  // is red on the `test_macos` lane. Nothing caught it: every agent ran on a
  // GNU host, and no dimension asks which lanes execute a file. A human
  // reviewer running the suite on a Mac found it in one round.
  //
  // 日本語
  // このルールが埋める穴は実際の PR（#9220）で測定された: Linux ランナーでの 8 回のレビューラウンドで、ワークフローの
  // 削除スクリプトを堅牢化し、パスのガードを正規化するため `realpath -m` を追加し、その行を固定するテストも追加した。
  // `-m` は GNU coreutils の拡張で — Darwin の realpath(1) はそれで終了コード 1 を返す — スクリプトの `|| printf` の
  // フォールバックが黙って生のパスを使い続け、新しいテストは `test_macos` レーンで赤になる。誰も気付かなかった:
  // すべてのエージェントが GNU のホストで動き、どの観点もファイルを実行するレーンを問わない。Mac でテストを実行した
  // 人間のレビュアーは 1 ラウンドで見つけた。
  it('attaches to shell, CI scripts, and the tests that drive them', () => {
    const out = pathRulesFor([
      'scripts/tests/qwen-pr-review-workflow.test.js',
      'src/pay.ts',
    ]);
    expect(out).toContain('Shell and CI scripts — the lanes that run them');
    expect(out).toContain('scripts/tests/qwen-pr-review-workflow.test.js');
    expect(out).not.toContain('src/pay.ts');
  });

  it('stacks with the workflow rule on a diff that changes embedded shell', () => {
    // The security checklist owns what the workflow does with its token; this
    // one owns whether its `run:` block works on the hosts it runs on. A
    // workflow diff needs both, and neither subsumes the other.
    // セキュリティのチェックリストはワークフローがトークンで何をするかを担当し、こちらは `run:` ブロックが実行される
    // ホストで動くかを担当する。ワークフローの差分には両方が必要で、どちらも他方を包含しない。
    const out = pathRulesFor(['.github/workflows/ci.yml']);
    expect(out).toContain('GitHub Actions workflows');
    expect(out).toContain('Shell and CI scripts — the lanes that run them');
  });

  it('pins the composite-action branch of the shell rule itself', () => {
    // A table row only proves SOME rule matched; this pins that the lane
    // syllabus itself reaches a diff touching only a composite action, whose
    // `run:` blocks are the miss this rule exists to catch — per rule, and
    // in both metadata spellings GitHub accepts: nothing else rescues an
    // actions/ path, so a narrowing to one spelling fails here.
    // 表の行は「いずれかの」ルールが一致したことしか証明しない。ここでは、複合アクション（composite action）だけに触れる
    // 差分にレーンの教本そのものが届くことを固定する。その `run:` ブロックこそがこのルールが捕まえるべき見逃しである —
    // ルールごとに、GitHub が受け付けるメタデータの両方の綴りで確認する: actions/ のパスを救うものは他にないので、
    // 一方の綴りに狭めるとここで失敗する。
    for (const name of ['action.yml', 'action.yaml']) {
      const out = pathRulesFor([`.github/actions/setup/${name}`]);
      expect(out).toContain('Shell and CI scripts — the lanes that run them');
      expect(out).toContain('GitHub Actions workflows');
    }
  });

  it.each([
    '.github/scripts/pr-safety-precheck.mjs',
    '.github/scripts/cleanup.sh',
    '.github/scripts/deploy.ps1',
    '.github/scripts/release.ts',
    '.github/actions/setup/helper.py',
    // Spellings the lane rule rescues through its own arms — only these
    // per-rule assertions can pin them for the workflow arm.
    // レーンルールが自分の分岐で救う綴り — ワークフロー分岐についてそれを固定できるのは、このルールごとの検証だけ。
    '.github/scripts/provision.bash',
    '.github/scripts/ci/lint.zsh',
    '.github/scripts/provision.ksh',
    '.github/scripts/provision.dash',
    '.github/scripts/win/build.bat',
    '.github/scripts/win/setup.cmd',
    // The node spellings the arm admits beyond mjs/ts.
    // この分岐が mjs/ts 以外に受け入れる node 系の綴り。
    '.github/scripts/helper.js',
    '.github/scripts/helper.cjs',
    '.github/scripts/helper.tsx',
  ])('pairs both checklists on a script-only diff (%s)', (path) => {
    // The security checklist says the scripts a workflow calls are part of
    // the workflow, so a diff touching only such a script needs the
    // expression-injection eyes and the lane eyes together — asserted per
    // rule, because the lane rule rescues bash/ksh/dash through pathTool's
    // shellcheck branch and zsh/ps1/bat/cmd through its own suffix arm: a
    // `.some()` row then stays green when the workflow arm alone drops a
    // spelling, and only these assertions can see the deletion.
    // セキュリティのチェックリストは、ワークフローが呼ぶスクリプトもワークフローの一部だとしているので、そのスクリプトだけに
    // 触れる差分には式インジェクションの観点とレーンの観点の両方が必要 — ルールごとに検証するのは、レーンルールが
    // bash/ksh/dash を pathTool の shellcheck 分岐で、zsh/ps1/bat/cmd を自分の接尾辞分岐で救うため:
    // `.some()` の行ではワークフロー分岐だけが綴りを落としても通ったままで、その削除を見抜けるのはこれらの検証だけ。
    const out = pathRulesFor([path]);
    expect(out).toContain('GitHub Actions workflows');
    expect(out).toContain('Shell and CI scripts — the lanes that run them');
  });

  it('pairs both checklists on a composite-action script', () => {
    // A script under a composite action is as much "a script the workflow
    // calls" as one under .github/scripts — the action's shell invokes it
    // with the same interpolated arguments — so it draws the same pairing.
    // 複合アクション配下のスクリプトも、.github/scripts 配下のものと同じく「ワークフローが呼ぶスクリプト」である —
    // アクションのシェルが同じように埋め込まれた引数で呼び出す — ので、同じ組み合わせを受ける。
    const out = pathRulesFor(['.github/actions/setup/entrypoint.sh']);
    expect(out).toContain('GitHub Actions workflows');
    expect(out).toContain('Shell and CI scripts — the lanes that run them');
  });

  it('does not govern non-script files under .github/scripts', () => {
    // The scripts arm filters on script extensions: a README or JSON fixture
    // there has no lanes and no shell, so it draws neither checklist.
    // scripts 分岐はスクリプトの拡張子で絞り込む: そこにある README や JSON のフィクスチャには実行レーンもシェルもないので、
    // どちらのチェックリストも付かない。
    expect(pathRulesFor(['.github/scripts/README.md'])).toBe('');
  });

  it('attaches to Dockerfiles, and only to the lane checklist', () => {
    // A RUN line is shell executing in the image's userland — the
    // Alpine/busybox lane the GNU-ism bullet is written about — but a
    // Dockerfile is not a workflow, so the security checklist stays absent.
    // RUN 行はイメージのユーザーランドで実行されるシェル — GNU 固有機能の項目が想定する Alpine/busybox のレーン —
    // だが、Dockerfile はワークフローではないので、セキュリティのチェックリストは付かない。
    const out = pathRulesFor(['Dockerfile']);
    expect(out).toContain('Shell and CI scripts — the lanes that run them');
    expect(out).not.toContain('GitHub Actions workflows');
  });

  it('attaches to the suite config that decides which lanes collect the tests', () => {
    // scripts/tests/vitest.config.ts carries the suite's platform gate; a
    // diff editing that gate is exactly what the lane-inventory question is
    // for.
    // scripts/tests/vitest.config.ts はテストスイートのプラットフォーム条件を持つ。その条件を編集する差分こそ、
    // 「どのレーンで実行されるか」の問いが必要な場面である。
    const out = pathRulesFor(['scripts/tests/vitest.config.ts']);
    expect(out).toContain('Shell and CI scripts — the lanes that run them');
  });

  it('makes the lane inventory the first question, including the skipped ones', () => {
    // The trap is structural, not linguistic: a merge_group-only job reports as
    // "skipped" on the PR page, so a fully green PR is not evidence about it,
    // and the first red lands in the queue where it ejects the whole batch.
    // 罠は言葉ではなく構造にある: merge_group でしか動かないジョブは PR のページで「skipped」と表示されるので、
    // PR がすべて緑でもそのジョブについては何の証拠にもならず、最初の赤はマージキューで出て、バッチ全体を追い出す。
    const out = pathRulesFor(['scripts/build.sh']);
    expect(out).toContain('which lanes execute this file');
    expect(out).toContain('merge_group');
    expect(out).toMatch(/reports as \*\*skipped\*\*|reports as \*\*skipped/);
    expect(out).toContain('merge-queue failure');
    // A suite excluded on one platform is not excluded on the others — the
    // exact shape of the miss on #9220 (vitest.config.ts gated win32 only).
    // あるプラットフォームで除外されたテストスイートは、他のプラットフォームでは除外されていない — #9220 での見逃しの
    // 形そのもの（vitest.config.ts は win32 だけを除外していた）。
    expect(out).toMatch(/gated off Windows is \*\*not\*\* gated off macOS/);
  });

  it('names the non-GNU userlands and the flags that differ', () => {
    const out = pathRulesFor(['scripts/build.sh']);
    expect(out).toContain('realpath -m');
    expect(out).toContain('busybox');
    expect(out).toContain('sed -i');
    // The silent-degradation shape: the fallback means nothing fails, the
    // guard just stops happening.
    // 黙った劣化の形: フォールバックがあるので何も失敗せず、ガードが働かなくなるだけ。
    expect(out).toContain('silently skips the canonicalization');
  });

  it('separates the two findings a GNU-ism produces, at different severities', () => {
    // A Linux-only production script with a GNU-ism is not a bug; the test that
    // asserts the GNU behaviour on a macOS lane is. Collapsing the two produces
    // either a false alarm on the script or a missed red lane.
    // GNU 固有機能を使う Linux 専用の本番スクリプトはバグではない。macOS のレーンで GNU の振る舞いを検証するテストがバグである。
    // 2 つを混同すると、スクリプトへの誤報か、赤いレーンの見逃しのどちらかになる。
    const out = pathRulesFor(['scripts/build.sh']);
    expect(out).toMatch(/not the same severity/);
    expect(out).toMatch(/gate the \*\*test\*\*, not to weaken the script/);
  });

  it('pins the path-identity and privilege traps', () => {
    const out = pathRulesFor(['scripts/build.sh']);
    expect(out).toContain('/private/var/folders');
    expect(out).toContain('realpathSync');
    expect(out).toContain('CAP_DAC_OVERRIDE');
    // A vacuously-passing test is the failure mode root hides behind.
    // 中身のないまま通るテストは、root 実行が隠してしまう故障モードである。
    expect(out).toMatch(/assertion vacuous/);
  });

  it('prescribes a capability probe rather than a platform check', () => {
    // `skipIf(platform === 'darwin')` is wrong in both directions, so the fix
    // shape has to be named — it is the part the model does not supply itself.
    // `skipIf(platform === 'darwin')` はどちらの方向にも誤りなので、修正の形を名指す必要がある — モデルが自分では補わない部分である。
    const out = pathRulesFor(['scripts/build.sh']);
    expect(out).toContain('probe the capability, not the platform');
    expect(out).toContain("spawnSync('realpath'");
    expect(out).toContain('busybox lane');
  });

  it('keeps the severity and scoping discipline of the skill', () => {
    const out = pathRulesFor(['scripts/build.sh']);
    expect(out).toContain('reviewing this diff, not auditing this file');
    expect(out).toContain('Favour precision over recall');
    // The receipt: a lane and a mechanism, or it is a worry, not a finding.
    // 証拠の条件: レーンと仕組みを示せなければ、それは指摘ではなく懸念にすぎない。
    expect(out).toMatch(/If you cannot name the lane, you do not have one/);
  });

  it('keeps the lane heading in diff order — no JVM-layout demotion', () => {
    // The demotion that pushes src/test paths past the heading cap belongs
    // to the JAVA rule's own scoping. The lane rule's first blocker bullet
    // is written ABOUT the test scripts, so its heading must keep showing
    // them — under the cap they are the first files owed the inventory
    // question, not the first elided.
    // src/test のパスを見出しの上限の後ろへ押しやる降格は、JAVA ルール自身の範囲の決め方に属する。レーンルールの最初の
    // ブロッカー項目はまさにテストスクリプトについて書かれているので、その見出しはテストスクリプトを表示し続けなければならない —
    // 上限のもとでは、それらは「どのレーンか」の問いを最初に受けるべきファイルであって、最初に省略されるファイルではない。
    const fixtures = [
      'src/test/resources/scripts/deploy.sh',
      'src/test/resources/scripts/provision.sh',
      'src/test/resources/scripts/teardown.sh',
    ];
    const prod = Array.from({ length: 10 }, (_, i) => `scripts/s${i}.sh`);
    const out = pathRulesFor([...fixtures, ...prod]);
    const heading =
      out.split('\n').find((l) => l.startsWith('### Shell and CI scripts')) ??
      '';
    for (const f of fixtures) {
      expect(heading).toContain(f);
    }
  });
});

describe('pathRulesFor — matcher cost stays linear on attacker-shaped paths', () => {
  // A pull request's file paths are attacker-controlled and flow uncapped
  // into matches() — git accepts a 96,481-character path — so a matcher
  // that backtracks quadratically stalls every agent-brief build of the
  // review synchronously: the JAVA checklist in this file grades exactly
  // that shape Critical. The bound is generous to slow runners; linear
  // matchers finish these inputs in microseconds.
  //
  // 日本語
  // プルリクエストのファイルパスは攻撃者が制御でき、上限なしで matches() に流れ込む — Git は 96,481 文字のパスも受け付ける —
  // ので、二乗時間でバックトラックする照合器はレビューのエージェント brief の構築をすべて同期的に止めてしまう:
  // このファイルの JAVA チェックリストはまさにその形を Critical と判定している。上限時間は遅いランナーにも余裕を持たせてあり、
  // 線形の照合器ならこれらの入力をマイクロ秒で処理する。
  // 【補足】ReDoS（正規表現によるサービス拒否）の回帰テスト。msOf() で pathRulesFor() の実行時間を測り、BOUND_MS 未満を求める。
  const BOUND_MS = 250;

  const msOf = (fn: () => unknown): number => {
    const t0 = performance.now();
    fn();
    return performance.now() - t0;
  };

  it("the workflow rule's script arm pays no nested-quantifier cost", () => {
    // Many segments and no dot anywhere: the arm never matches, and a
    // nested pair of unbounded quantifiers pays that failed match once per
    // split point — quadratic in the path length.
    // セグメントが多くドットがどこにもない: 分岐は決して一致せず、上限のない量指定子が入れ子になっていると、
    // 失敗する照合を分割点ごとに 1 回ずつ払う — パス長の二乗になる。
    const path = `.github/actions/${'a/'.repeat(48_000)}a`;
    expect(msOf(() => pathRulesFor([path]))).toBeLessThan(BOUND_MS);
  }, 60_000);

  it("the workflow rule's scripts sub-alternative stays linear too", () => {
    // The symmetric `.github/scripts/` side of the same arm, on the same
    // many-segments-no-dot shape: a future edit that re-anchors it with an
    // unbounded suffix must not ship with every timing test green.
    // 同じ分岐の対称側である `.github/scripts/` を、同じ「セグメントが多くドットなし」の形で。将来の編集で上限のない接尾辞を
    // 付けて基準を付け直しても、時間計測のテストがすべて通ったまま出荷されてはならない。
    const path = `.github/scripts/${'a/'.repeat(48_000)}a`;
    expect(msOf(() => pathRulesFor([path]))).toBeLessThan(BOUND_MS);
  }, 60_000);

  it("the lane rule's scripts-test arm pays no per-anchor cost", () => {
    // A scripts/ directory at every level: a leading anchor followed by a
    // backtracking suffix pays the failed suffix once per anchor.
    // すべての階層に scripts/ ディレクトリがある: 先頭の基準の後にバックトラックする接尾辞が続くと、失敗する接尾辞の照合を
    // 基準ごとに 1 回ずつ払う。
    const path = `scripts/${'scripts/'.repeat(40_000)}x`;
    expect(msOf(() => pathRulesFor([path]))).toBeLessThan(BOUND_MS);
  }, 60_000);

  it('pathTool pays no per-anchor cost on a repeated workflows prefix', () => {
    // The lane rule routes every path through pathTool, whose workflow
    // regex pays its failed suffix once per anchor whose prefix matches.
    // レーンルールはすべてのパスを pathTool に通し、そのワークフロー用の正規表現は、接頭辞が一致する基準ごとに
    // 失敗する接尾辞の照合を 1 回ずつ払う。
    const path = `.github/workflows/${'.github/workflows/'.repeat(16_000)}x`;
    expect(msOf(() => pathRulesFor([path]))).toBeLessThan(BOUND_MS);
  }, 60_000);

  // Every arm above ends without a documentation extension, so the contract-doc
  // rule short-circuits on all of them and its own bound went unpinned — which
  // is how a quadratic keyword matcher shipped: `[^/]*(protocol)[^/]*\.mdx?$`
  // paid a failing tail scan once per keyword occurrence, 403 ms on a 96 kB
  // path git accepts, synchronously inside every agent-brief build. These arms
  // end in `.md` so the gate lets them through to the matcher underneath.
  //
  // 日本語
  // 上の分岐はどれもドキュメントの拡張子で終わらないので、契約ドキュメントのルールはそのすべてで早期に打ち切られ、
  // そのルール自身の時間上限は固定されていなかった — それが二乗時間のキーワード照合器が出荷された経緯である:
  // `[^/]*(protocol)[^/]*\.mdx?$` はキーワードの出現ごとに失敗する末尾の走査を払い、Git が受け付ける 96 kB のパスで 403 ms、
  // しかもエージェント brief の構築のたびに同期的に発生した。以下の分岐は `.md` で終わるので、ゲートを通って下の照合器まで届く。

  // A timing arm only measures what it makes FAIL. An input that matches its
  // target regex at the first anchor never reaches the scan the arm is named
  // for: two language-identical quadratic mutants — one in the genre exclusion,
  // one in the location branch — shipped with the whole suite green because
  // both arms below used to match at anchor 0. Every arm here is a NEAR MISS:
  // it matches the regex's prefix at every anchor and fails on the last
  // character, so the full failing scan is what gets timed.
  //
  // 日本語
  // 時間計測の分岐は、それが「失敗させる」ものしか測れない。最初の基準で対象の正規表現に一致してしまう入力は、
  // その分岐の名前が示す走査に到達しない: 言語的に同一の二乗時間の変異体が 2 つ — ジャンル除外に 1 つ、場所の分岐に 1 つ —
  // テストがすべて通ったまま出荷された。下の 2 つの分岐が以前は基準 0 で一致していたためである。ここの分岐はすべて
  // 「ニアミス」: すべての基準で正規表現の接頭辞に一致し、最後の文字で失敗するので、失敗する走査全体が計測される。

  it('the contract-doc rule pays no per-keyword cost on a repeated-keyword path', () => {
    // The withdrawn branch's exact hostile shape. Governance is location-only
    // now, so this input is silent — and it must be silent CHEAPLY, or a future
    // keyword branch reintroduces the blowup with every other timing test green.
    // 撤回された分岐に対する、まさにその敵対的な形。現在の判定は場所だけなので、この入力に対しては何も出力しない —
    // そしてそれを「安く」済ませなければならない。さもないと将来のキーワード分岐が、他の時間計測テストがすべて通ったまま爆発を再導入する。
    const path = `${'protocol'.repeat(12_000)}/notes.md`;
    expect(msOf(() => pathRulesFor([path]))).toBeLessThan(BOUND_MS);
  }, 60_000);

  it('the location branch pays no per-anchor cost on a near-miss section', () => {
    // `docs/apix/` matches `docs/api` at every anchor and then fails on `x`, so
    // the branch pays its whole failing scan once per anchor. The earlier form
    // (`docs/api/` repeated) matched immediately and measured nothing.
    // `docs/apix/` はすべての基準で `docs/api` に一致してから `x` で失敗するので、この分岐は失敗する走査全体を基準ごとに払う。
    // 以前の形（`docs/api/` の繰り返し）はすぐに一致してしまい、何も測っていなかった。
    const path = `docs/apix/${'docs/apix/'.repeat(40_000)}notes.md`;
    expect(msOf(() => pathRulesFor([path]))).toBeLessThan(BOUND_MS);
  }, 60_000);

  it("the contract-doc rule's SDK arm pays no nested-quantifier cost", () => {
    // `sdks?(-[a-z0-9]+)*` is the one nested quantifier in the matcher. Its
    // iterations are separated by `-`, which the inner class cannot match, so
    // the split points are forced — pin that, because widening the inner class
    // to include `-` would make it catastrophic and nothing else would say so.
    // `sdks?(-[a-z0-9]+)*` は照合器で唯一の入れ子の量指定子。各反復は `-` で区切られ、内側の文字クラスは `-` に一致しないので
    // 分割点が一意に決まる — それを固定する。内側の文字クラスを `-` を含むように広げると破滅的になり、それを教えてくれるものは他にないからだ。
    const path = `sdk${'-a'.repeat(48_000)}x.md`;
    expect(msOf(() => pathRulesFor([path]))).toBeLessThan(BOUND_MS);
  }, 60_000);

  it('the genre exclusion pays no per-anchor cost on a near-miss genre', () => {
    // `design-x/` matches `design` at every anchor and fails on `-`, which is
    // the failing scan; `design/` repeated matched at once and measured nothing.
    // `design-x/` はすべての基準で `design` に一致してから `-` で失敗する。それが失敗する走査である。
    // `design/` の繰り返しはすぐに一致してしまい、何も測っていなかった。
    const path = `${'design-x/'.repeat(40_000)}notes.md`;
    expect(msOf(() => pathRulesFor([path]))).toBeLessThan(BOUND_MS);
  }, 60_000);
});

describe('pathRulesFor — the Java/JVM rule', () => {
  // 【補足】.java ファイルが変更されたときだけ Java/JVM ルールが付き、見出しにはそのファイルだけが列挙されることを確認する。
  it('attaches when a .java file changes, and names only that file', () => {
    const out = pathRulesFor(['src/main/java/com/x/Main.java', 'src/pay.ts']);
    expect(out).toContain('Java / JVM performance');
    expect(out).toContain('src/main/java/com/x/Main.java');
    expect(out).not.toContain('src/pay.ts');
  });

  // 【補足】ワークフローと Java の両方に触れる差分では、2 つのチェックリストが両方とも付く（排他ではない）。
  it('stacks with the workflow rule when a diff touches both', () => {
    const out = pathRulesFor(['.github/workflows/ci.yml', 'src/Main.java']);
    expect(out).toContain('GitHub Actions workflows');
    expect(out).toContain('Java / JVM performance');
  });

  it('names the inline thresholds and both verification tiers', () => {
    const out = pathRulesFor(['src/Main.java']);
    // The table the whole JIT section hangs on: 325 is the user's case — a hot
    // method that outgrows FreqInlineSize stops being inlined.
    // JIT の節全体の土台となる表: 325 は利用者の事例 — FreqInlineSize を超えて大きくなったホットなメソッドはインライン化されなくなる。
    expect(out).toContain('FreqInlineSize');
    expect(out).toContain('325');
    expect(out).toContain('MaxInlineSize');
    // Static tier: compile and measure with javap; dynamic tier: PrintInlining.
    // 静的な検証段階: コンパイルして javap で測る。動的な検証段階: PrintInlining。
    expect(out).toContain('javap');
    expect(out).toContain('PrintInlining');
  });

  it('cites the thresholds a maintainer will check, correctly', () => {
    // A checklist whose thesis is "don't guess the numbers" loses all trust the
    // moment it cites a wrong one. These three were wrong in the first draft
    // (InlineSmallCode quoted as the pre-JDK-17 value, HugeMethodLimit called a
    // product flag with a ≥ boundary, megamorphic stated as unconditional) and a
    // review measured them against a live JVM. Pin the corrected forms.
    // 「数値を推測するな」が主張のチェックリストは、間違った数値を 1 つ挙げた瞬間に信用をすべて失う。この 3 つは初稿で
    // 間違っていた（InlineSmallCode を JDK 17 より前の値で引用、HugeMethodLimit を ≥ 境界の製品フラグと記述、megamorphic を
    // 無条件と記述）ので、レビューで実際の JVM に対して測定した。修正後の形を固定する。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('2500 on JDK 17+');
    expect(out).toContain('2000 on JDK 8');
    expect(out).toContain('DontCompileHugeMethods');
    expect(out).toMatch(/> 8000/);
    expect(out).toContain('TypeProfileMajorReceiverPercent');
  });

  it('describes the inline table as size caps, not inlining outcomes', () => {
    // A review reproduced C2 declining a 10-byte callee for `low call site
    // frequency`: size is one gate among several, so the table reads as size
    // caps and a "can no longer be inlined" claim needs the dynamic tier — a
    // javap size diff alone proves only a threshold crossing, not an inlining
    // change. The outcome words that contradicted that behaviour are gone.
    // レビューで、C2 が 10 バイトの呼び出し先を `low call site frequency` を理由にインライン化しないことを再現した:
    // サイズは複数の条件の 1 つにすぎないので、表はサイズの上限として読むべきであり、「もうインライン化できない」という主張には
    // 動的な検証段階が必要 — javap のサイズ差だけでは閾値をまたいだことしか証明できず、インライン化の変化は証明できない。
    // その振る舞いと矛盾する結果の言い回しは削除済み。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('size caps');
    expect(out).toMatch(/necessary but not sufficient/);
    expect(out).toContain('low call site frequency');
    expect(out).toContain('needs the **dynamic** tier');
    expect(out).not.toContain('even when cold');
  });

  it('refuses to estimate bytecode from source', () => {
    // The one failure this checklist exists to prevent: an agent eyeballing a
    // method and declaring it un-inlinable. The honest form is the mechanism,
    // at low confidence, with the measurement named.
    // このチェックリストが防ぐべき唯一の失敗: エージェントがメソッドを目測してインライン化不可と宣言すること。
    // 誠実な形は、仕組みを低い確信度で述べ、必要な測定を名指すことである。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toMatch(/do not estimate bytecode from source/);
    expect(out).toContain('Confidence: low');
  });

  it('names hot/cold splitting as the fix, and rules out @ForceInline', () => {
    // A/B-measured: without the checklist the performance agent missed an
    // 80→338-byte threshold crossing entirely; with it, the agent proposed
    // extracting a named bytecode range into a helper. The fix shape is the
    // part the model does not supply on its own — pin it, and pin the
    // anti-pattern it must not suggest (@ForceInline bloats every caller).
    // A/B 測定の結果: チェックリストがないと性能エージェントは 80→338 バイトの閾値またぎを完全に見逃し、あると名前付きの
    // バイトコード範囲をヘルパーに切り出す提案をした。修正の形はモデルが自分では補わない部分 — それを固定し、提案しては
    // ならないアンチパターン（@ForceInline はすべての呼び出し元を肥大させる）も固定する。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('hot/cold splitting');
    expect(out).toContain('@ForceInline');
    expect(out).toMatch(/bytecode range to extract/);
  });

  it('keeps the severity and scoping discipline of the skill', () => {
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('reviewing this diff, not auditing this file');
    expect(out).toContain('Favour precision over recall');
    // Inlining only matters where the call is hot; otherwise the rule is a
    // lint sweep over every method in the file.
    // インライン化が問題になるのは呼び出しがホットな場合だけ。そうでなければこのルールはファイル内の全メソッドへの lint 掃討になってしまう。
    expect(out).toMatch(/cold method over 325 bytes is \*\*not\*\* a finding/);
    // Slow is a cost, not a wrongness — perf findings are Suggestions, and the
    // Criticals are reserved for the correctness traps.
    // 遅いことはコストであって誤りではない — 性能の指摘は Suggestion であり、Critical は正しさの罠のために取っておく。
    expect(out).toMatch(/Performance findings are \*\*Suggestions\*\*/);
  });

  it('prescribes a measurement that cannot mutate the tree or run contributor code', () => {
    // The roster runs nine agents in ONE worktree concurrently, and a local
    // review stands in the user's own checkout. Four distinct hazards the
    // procedure must close, each found by review:
    //  - a fixed scratch path (/tmp/scratch) collides between concurrent agents
    //    compiling different revisions of the same class → mktemp -d;
    //  - plain javac runs classpath annotation processors with the agent's
    //    privileges → -proc:none, and mvn/gradle (the branch's build logic) is a
    //    prohibition, not a discouraged preference;
    //  - -proc:none is also a fidelity hazard: on a Lombok/Dagger project the
    //    compiled class is missing generated members, so the static tier is void;
    //  - "extract and javac" fails on any class with imports, so the tier names
    //    a classpath path (-sourcepath / target/classes) and a graceful fall-back
    //    to the mechanism tier instead of escalating to a project build.
    // ロスター（roster）は 9 つのエージェントを「1 つの」worktree で並行に動かし、ローカルレビューは利用者自身のチェックアウトで行う。
    // 手順が塞ぐべき 4 つの異なる危険（それぞれレビューで発見された）:
    //  - 固定の作業パス（/tmp/scratch）は、同じクラスの異なるリビジョンをコンパイルする並行エージェント間で衝突する → mktemp -d。
    //  - 素の javac はクラスパス上のアノテーションプロセッサをエージェントの権限で実行する → -proc:none。そして mvn/gradle
    //    （ブランチのビルドロジック）は「推奨しない」ではなく「禁止」である。
    //  - -proc:none は忠実さの危険でもある: Lombok/Dagger のプロジェクトではコンパイルしたクラスに生成メンバーが欠けるので、
    //    静的な検証段階は無効になる。
    //  - 「切り出して javac」は import のあるクラスでは失敗するので、検証段階はクラスパスの指定（-sourcepath / target/classes）と、
    //    プロジェクトのビルドに格上げせず仕組みの段階へ穏当に退く方法を名指す。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('mktemp -d');
    expect(out).toContain('-proc:none');
    expect(out).toContain('static tier is **void**');
    expect(out).toContain('git show');
    expect(out).toMatch(
      /never `git checkout`, `git stash`, build in place, or run `mvn`\/`gradle`/,
    );
  });

  it('pins the correctness traps that make this section Critical, not Suggestion', () => {
    // Probe-confirmed in review: deleting the entire correctness-traps block left
    // every test green, so a future edit could silently drop the only instruction
    // that grades a shared SimpleDateFormat or a get-then-put race as *wrong*.
    // レビューの調査で確認済み: 正しさの罠の節を丸ごと削除してもすべてのテストが通ったので、将来の編集で、共有された
    // SimpleDateFormat や get してから put する競合を「誤り」と判定する唯一の指示を、黙って落とせてしまう状態だった。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('SimpleDateFormat');
    expect(out).toContain('ConcurrentHashMap');
    expect(out).toContain('computeIfAbsent');
    expect(out).toContain('volatile');
  });

  it('pins the JVM-cost defect patterns an agent would otherwise skim past', () => {
    // Same probe, Suggestion side: the nine source-provable patterns (regex,
    // string +=, boxing, capturing lambda, log guard, presizing, legacy
    // synchronized types, exceptions as control flow, per-call reflection) had
    // zero coverage. Spot-pin the load-bearing ones so a mangled section fails.
    // 同じ調査の Suggestion 側: ソースから証明できる 9 つのパターン（正規表現、文字列の +=、ボクシング、キャプチャするラムダ、
    // ログのガード、事前のサイズ指定、古い同期化型、制御フローとしての例外、呼び出しごとのリフレクション）はまったく
    // 検証されていなかった。要となるものを抜き取りで固定し、節が壊れたら失敗するようにする。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('Pattern.compile');
    expect(out).toContain('StringBuilder');
    expect(out).toContain('Boxing on a hot path');
    expect(out).toContain('newHashMap');
  });

  it('steers the fix away from JVM tuning flags and internal annotations', () => {
    // For a grown hot method the actionable fix is hot/cold splitting. The wrong
    // suggestions an agent reaches for are runtime knobs the PR author cannot
    // ship in a code change (-XX:FreqInlineSize, -XX:CompileCommand=inline) and
    // the JDK-internal @ForceInline, which application code cannot use at all —
    // none of these is general, so the checklist names them only to rule them out.
    // 大きくなったホットなメソッドに対する実行可能な修正は、ホット/コールド分割である。エージェントが手を伸ばしがちな誤った提案は、
    // PR の作者がコード変更として出荷できない実行時の調整つまみ（-XX:FreqInlineSize、-XX:CompileCommand=inline）と、
    // アプリケーションコードからはそもそも使えない JDK 内部の @ForceInline — どれも一般的ではないので、チェックリストは
    // それらを除外するためだけに名指す。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('hot/cold splitting');
    expect(out).toContain('CompileCommand=inline');
    expect(out).toMatch(/runtime knobs the PR's author cannot ship/);
    expect(out).toContain('@ForceInline` is not available to application code');
  });

  it('names production paths before test paths in the heading', () => {
    // The hot-path items the heading introduces do not apply under src/test, so a
    // PR that is mostly test classes must not fill the ten named slots with files
    // the rule scopes out. Production first, then tests.
    // 見出しが導入するホットパスの項目は src/test 配下には当てはまらないので、ほとんどがテストクラスの PR で、ルールが
    // 対象外とするファイルで 10 個の名前枠を埋めてはならない。本番コードを先に、テストを後に。
    const tests = Array.from(
      { length: 30 },
      (_, i) => `src/test/java/com/x/T${i}Test.java`,
    );
    const prod = ['src/main/java/com/x/A.java', 'src/main/java/com/x/B.java'];
    const out = pathRulesFor([...tests, ...prod]);
    expect(out).toContain('src/main/java/com/x/A.java');
    expect(out).toContain('src/main/java/com/x/B.java');
    // The first named slot is production, not a test file.
    // 最初の名前枠は、テストファイルではなく本番コードである。
    const heading = out.split('\n').find((l) => l.startsWith('### ')) ?? '';
    const prodIdx = heading.indexOf('A.java');
    const testIdx = heading.indexOf('T0Test');
    expect(prodIdx).toBeGreaterThanOrEqual(0);
    expect(testIdx).toBeGreaterThanOrEqual(0);
    expect(prodIdx).toBeLessThan(testIdx);
  });

  it.each([
    [
      'generated build output',
      Array.from(
        { length: 11 },
        (_, i) => `target/generated-sources/com/x/S${i}.java`,
      ),
    ],
    [
      'Maven generated test output',
      Array.from(
        { length: 11 },
        (_, i) =>
          `target/generated-test-sources/test-annotations/com/x/S${i}.java`,
      ),
    ],
    [
      'Gradle generated output',
      Array.from({ length: 11 }, (_, i) => `build/generated/com/x/S${i}.java`),
    ],
    [
      'non-Maven test roots',
      Array.from({ length: 11 }, (_, i) => {
        const root = ['integTest', 'androidTest', 'testFixtures'][i % 3];
        return `src/${root}/java/com/x/N${i}.java`;
      }),
    ],
    [
      'info-only sources',
      Array.from({ length: 11 }, (_, i) =>
        i < 6
          ? `src/main/java/com/x/p${i}/package-info.java`
          : `src/main/java/com/x/m${i}/module-info.java`,
      ),
    ],
  ])('deprioritizes %s past the cap, not just src/test', (_label, noise) => {
    // The checklist scopes out more than src/test. Each family below, once it
    // outnumbers the cap, must still not fill the named slots: the noise is
    // pushed past CAP so truncation bites, and the production path is asserted
    // to survive it. Drop the matching branch from isOutOfScope and the family
    // is reclassified as production, fills the ten slots, and truncates Hot.java
    // away — so the regression fails instead of shipping green. (integrationTest
    // is pinned by the dedicated test below.)
    // チェックリストが対象外とするのは src/test だけではない。以下の各系統は、上限を超える数になっても名前枠を埋めてはならない:
    // ノイズを CAP の後ろへ押し出して切り詰めが効くようにし、本番パスがそれを生き延びることを検証する。isOutOfScope から
    // 該当する分岐を落とすと、その系統は本番コードに分類し直されて 10 枠を埋め、Hot.java を切り詰めて消してしまう —
    // だから退行は通過せず失敗する。（integrationTest は下の専用テストで固定している。）
    const out = pathRulesFor([...noise, 'src/main/java/com/x/Hot.java']);
    const heading = out.split('\n').find((l) => l.startsWith('### ')) ?? '';
    expect(heading).toContain('Hot.java');
    expect(heading).toContain('…and 2 more');
    expect(heading).not.toContain(noise[noise.length - 1]);
  });

  it('treats a source package merely named generated as production', () => {
    // `src/main/java/com/x/generated/` is a source package that happens to be
    // named `generated`; only build OUTPUT dirs (target/generated-sources,
    // build/generated) are scoped out. Even with the cap full of real generated
    // sources, the production path must keep its named slot — if the generated
    // pattern over-matched, Proto.java would be scoped out and truncated away.
    // `src/main/java/com/x/generated/` はたまたま `generated` という名前のソースパッケージである。対象外となるのは
    // ビルドの「出力」ディレクトリ（target/generated-sources、build/generated）だけ。上限が本物の生成ソースで埋まっていても、
    // 本番パスは名前枠を保たなければならない — 生成ディレクトリのパターンが一致しすぎると、Proto.java が対象外にされ切り詰められてしまう。
    const noise = Array.from(
      { length: 11 },
      (_, i) => `target/generated-sources/com/x/S${i}.java`,
    );
    const out = pathRulesFor([
      ...noise,
      'src/main/java/com/x/generated/Proto.java',
    ]);
    const heading = out.split('\n').find((l) => l.startsWith('### ')) ?? '';
    expect(heading).toContain('Proto.java');
    expect(heading).toContain('…and 2 more');
  });

  it('treats Gradle src/integrationTest as out of scope even past the cap', () => {
    // Gradle's conventional directory for an `integrationTest` suite is
    // src/integrationTest/java. With more than ten such paths plus one
    // production path, the production path must still be named first — not
    // truncated away by a heading full of test files.
    // Gradle で `integrationTest` スイートを置く慣習のディレクトリは src/integrationTest/java。そのようなパスが 10 個を超え、
    // さらに本番パスが 1 つある場合でも、本番パスが最初に名指されなければならない — テストファイルで埋まった見出しに切り詰められてはならない。
    const tests = Array.from(
      { length: 12 },
      (_, i) => `src/integrationTest/java/com/x/T${i}.java`,
    );
    const out = pathRulesFor([...tests, 'src/main/java/com/x/Hot.java']);
    const heading = out.split('\n').find((l) => l.startsWith('### ')) ?? '';
    expect(heading).toContain('…and 3 more');
    expect(heading.indexOf('Hot.java')).toBeGreaterThanOrEqual(0);
    expect(heading.indexOf('Hot.java')).toBeLessThan(
      heading.indexOf('T0.java'),
    );
  });

  it('keeps the DoS escape hatch the workflow rule already needed', () => {
    // The flat "perf is a Suggestion" rule misfires on unbounded cost reachable
    // by an attacker — that is a security hole, not a nit. GITHUB_ACTIONS walked
    // back its own flat rule with a blast-radius carve-out; this one carries the
    // matching escape hatch from the start.
    // 「性能は Suggestion」という単純なルールは、攻撃者が到達できる際限のないコストに対しては誤作動する — それは細かい指摘ではなく
    // セキュリティホールである。GITHUB_ACTIONS は影響範囲の例外を設けて自身の単純なルールを修正したが、こちらは最初から対応する逃げ道を持つ。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('cost is itself the wrongness');
    expect(out).toContain('denial-of-service');
  });

  it('names the split fast-path exception precisely', () => {
    // `split(".")` is single-character but "." is a regex metacharacter, so it
    // does NOT take the fast path. The parenthetical must say so, or the rule
    // teaches an agent to wave away a real per-call compile.
    // `split(".")` は 1 文字だが "." は正規表現のメタ文字なので、高速経路を通らない。括弧書きでそう明記しなければ、
    // ルールはエージェントに、呼び出しごとの実際のコンパイルを見過ごすよう教えてしまう。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('metacharacter');
  });

  it('caps the triggering-path list in the heading', () => {
    // A workflow matches one or two files; a large Java PR matches hundreds, and
    // listing them all in the heading of every agent's brief is ~11 KB of a list
    // the agent already has. Name the first ten and a count.
    // ワークフローは 1〜2 ファイルに一致するだけだが、大きな Java の PR は数百に一致し、すべてのエージェントの brief の見出しに
    // それを全部並べると、エージェントがすでに持っている一覧に約 11 KB を費やす。最初の 10 個と残りの件数を示す。
    const many = Array.from(
      { length: 12 },
      (_, i) => `src/main/java/com/x/F${i}.java`,
    );
    const out = pathRulesFor(many);
    expect(out).toContain('…and 2 more');
    expect(out).toContain('src/main/java/com/x/F9.java');
    expect(out).not.toContain('src/main/java/com/x/F10.java');
    // At or under the cap, every path is still named.
    // 上限以下なら、すべてのパスが名指される。
    const few = many.slice(0, 10);
    const outFew = pathRulesFor(few);
    expect(outFew).not.toContain('…and');
    expect(outFew).toContain('src/main/java/com/x/F9.java');
  });

  it('names --release and the new-file clause in the static tier', () => {
    // The same source compiles to different bytecode at different --release
    // levels (37 vs 14 bytes for a five-+ concatenation), so measuring without
    // the project's target level produces a verdict on bytecode the artifact
    // does not contain. And a file the PR adds has no base side to compare.
    // 同じソースでも --release のレベルが違えば異なるバイトコードにコンパイルされる（5 つの + による連結で 37 バイトと 14 バイト）ので、
    // プロジェクトの対象レベルなしで測ると、成果物に含まれないバイトコードについて判定することになる。そして PR が追加するファイルには
    // 比較するベース側がない。
    const out = pathRulesFor(['src/Main.java']);
    expect(out).toContain('--release');
    expect(out).toContain('maven.compiler.release');
    expect(out).toContain('no base side');
  });
});

describe('pathRulesFor — the consumer-facing contract documentation rule', () => {
  // 【補足】プロトコルのリファレンス文書が変更されたときだけ契約ドキュメントのルールが付き、そのファイルだけが列挙される。
  it('attaches when a protocol reference changes, and names only that file', () => {
    const out = pathRulesFor([
      'docs/developers/qwen-serve-protocol.md',
      'src/pay.ts',
    ]);
    expect(out).toContain('Consumer-facing contract documentation');
    expect(out).toContain('docs/developers/qwen-serve-protocol.md');
    expect(out).not.toContain('src/pay.ts');
  });

  it('stays silent on the documentation genres that are not contracts', () => {
    // The whole cost control. /review runs on repositories whose maintainers did
    // not ask for a documentation lens, and a rule that fires on every docs PR is
    // a rule that gets skimmed. A design doc describes behaviour the tree does
    // not have yet — that is the genre, not a defect — and a user guide belongs
    // to the sibling-parity lens, not to this one.
    // コスト管理の要。/review はメンテナーがドキュメントの観点を頼んでいないリポジトリで実行され、すべてのドキュメント PR で
    // 発火するルールは読み飛ばされる。設計文書はツリーにまだない振る舞いを記述する — それはジャンルであって欠陥ではない —
    // そして利用者ガイドはこのルールではなく、兄弟の一致（sibling-parity）の観点に属する。
    for (const quiet of [
      // Inside a governed section, so ONLY the genre exclusion keeps them out —
      // without these the test passed by location alone and stayed green with
      // the whole exclusion deleted.
      // 対象の節の中にあるので、それらを除外しているのはジャンル除外「だけ」— これらがないとテストは場所だけで通ってしまい、
      // 除外を丸ごと削除しても通ったままだった。
      'docs/api/design/overview.md',
      'docs/api/CHANGELOG.md',
      'docs/api/rfc-0001.md',
      // Outside one, silent for the simpler reason.
      // 対象の節の外にあり、もっと単純な理由で何も出力しない。
      'docs/design/2026-08-18-live-state-protocol.md',
      'docs/plans/rollout-protocol.md',
      'docs/rfcs/0001-protocol.md',
      'docs/users/features/code-review.md',
      'CHANGELOG.md',
    ]) {
      expect(pathRulesFor([quiet])).not.toContain(
        'Consumer-facing contract documentation',
      );
    }
  });

  it('takes governance from location, never from a keyword in the name', () => {
    // The withdrawn branch, and why. A keyword-in-filename test fires anywhere in
    // the tree: it put a user guide, a changelog entry and a flat-layout RFC under
    // a checklist whose blockers are graded Critical, and closing that entrance by
    // entrance did not converge — every audit round found another form. Location
    // is the signal that enumerates: two shapes, and everything else is silent.
    // 撤回された分岐と、その理由。ファイル名のキーワードによる判定はツリーのどこでも発火する: 利用者ガイド、変更履歴の項目、
    // 平坦な配置の RFC を、ブロッカーが Critical と判定されるチェックリストの下に置いてしまい、入口を 1 つずつ塞いでも
    // 収束しなかった — 監査のたびに別の形が見つかった。場所なら列挙できる: 2 つの形だけで、それ以外は何も出力しない。
    const governed = 'Consumer-facing contract documentation';
    // Same filename. Inside a reference section, governed; outside one, silent.
    // 同じファイル名でも、リファレンスの節の中なら対象、外なら何も出力しない。
    expect(pathRulesFor(['docs/reference/wire-protocol.md'])).toContain(
      governed,
    );
    expect(pathRulesFor(['integrations/wire-protocol.md'])).not.toContain(
      governed,
    );
    // And the recall this costs, stated as a test rather than left to be
    // rediscovered: a wire reference outside a docs or SDK tree is NOT governed.
    // そしてこれが払う再現率のコストを、再発見に任せずテストとして明記する: docs や SDK ツリーの外にある通信仕様のリファレンスは対象外。
    expect(pathRulesFor(['PROTOCOL.md'])).toBe('');
    expect(pathRulesFor(['spec/wire.md'])).toBe('');
  });

  it('applies the genre exclusion in both its directory and filename forms', () => {
    // The two forms come from one shared list so they cannot drift; before that
    // they had, and a changelog DIRECTORY under a governed section and a
    // flat-layout `rfc-0001.md` both reached the checklist. Every member is
    // pinned in the matcher table; this pins that both spellings are enforced.
    // 2 つの形は 1 つの共有リストから作られるので食い違えない。それ以前は食い違っており、対象の節の下の changelog「ディレクトリ」と
    // 平坦な配置の `rfc-0001.md` がどちらもチェックリストに届いていた。全メンバーは照合表で固定済みで、ここでは両方の綴りが
    // 効いていることを固定する。
    const governed = 'Consumer-facing contract documentation';
    expect(pathRulesFor(['docs/api/changelog/2026-08.md'])).not.toContain(
      governed,
    );
    expect(pathRulesFor(['docs/api/rfc-0001.md'])).not.toContain(governed);
    // The control that makes those two meaningful: the same governed section,
    // with a name that is not a genre, is still governed.
    // 上の 2 つを意味あるものにする対照: 同じ対象の節で、ジャンルでない名前なら引き続き対象である。
    expect(pathRulesFor(['docs/api/sessions.md'])).toContain(governed);
  });

  // 【補足】コード用のルール（ワークフロー）と契約ドキュメントのルールは、両方に触れる差分では両方とも付く。
  it('stacks with the code rules when a diff touches both', () => {
    const out = pathRulesFor([
      '.github/workflows/ci.yml',
      'docs/developers/protocol.md',
    ]);
    expect(out).toContain('GitHub Actions workflows');
    expect(out).toContain('Consumer-facing contract documentation');
  });

  it('asks the question no other lens asks: is the prose TRUE', () => {
    // Every dimension reads the code and asks whether the code is right; the
    // documentation-parity item asks whether a doc EXISTS. Nobody checks the
    // document the PR ships against the behaviour the PR ships — and for a wire
    // contract that document is what an integrator builds on.
    // どの観点もコードを読んでコードが正しいかを問い、ドキュメントの一致の項目はドキュメントが「存在するか」を問う。PR が出荷する
    // ドキュメントを PR が出荷する振る舞いと照らし合わせる者はいない — そして通信の契約では、その文書こそ統合する側が拠り所にするものである。
    const out = pathRulesFor(['docs/developers/protocol.md']);
    expect(out).toContain('cannot read your code');
    expect(out).toMatch(/whether the code makes it true/);
    // A paragraph is not one claim: rule on the smallest falsifiable statements.
    // 1 つの段落は 1 つの主張ではない: 反証可能な最小の文に分けて判定する。
    expect(out).toContain('split, then rule');
    // And resolve each against the code, never against the document itself.
    // そして各主張はコードに照らして判定し、決してドキュメント自身に照らして判定しない。
    expect(out).toMatch(/Never resolve a doc claim by re-reading the doc/);
  });

  it('requires a positive control before a documented negative is confirmed', () => {
    // Reference prose is mostly negatives — "X never advances it", "the field is
    // absent before Y". A negative is only as good as an instrument that would
    // have seen the positive, the same control the mutation harness owes its
    // survivors. Without it, "the invariant holds" and "my probe never looked"
    // are the same observation.
    // リファレンスの文章はほとんどが否定文 —「X はそれを決して進めない」「Y より前にはそのフィールドはない」。否定文の確かさは、
    // 肯定側を見ることができたはずの手段の確かさで決まる — 変異テスト（mutation harness）が生き残りに対して負うのと同じ対照である。
    // それがなければ「不変条件が成り立つ」と「自分の調査が見ていなかった」は同じ観測になってしまう。
    const out = pathRulesFor(['docs/developers/protocol.md']);
    expect(out).toContain('A negative claim needs a positive control');
    expect(out).toMatch(/my probe never looked/);
  });

  it('names the three blocker shapes, including the one a diff-scoped read cannot see', () => {
    const out = pathRulesFor(['docs/developers/protocol.md']);
    expect(out).toContain('A statement the code cannot satisfy');
    // The important one: the wrong lines are the ones the diff did NOT touch.
    // 重要なもの: 誤った行は、差分が触れて「いない」行である。
    expect(out).toContain('Prose this change silently falsified');
    expect(out).toContain(
      'the wrong lines are the ones the diff did **not** touch',
    );
    expect(out).toContain('A guarantee wider than the code');
  });

  it('refuses to become a copy edit', () => {
    // The failure mode that would make this rule net-negative: an agent handed a
    // prose document files comma findings, and the author stops reading the whole
    // review. Pin every exclusion that keeps it off that path.
    // このルールを差し引きマイナスにする故障モード: 散文の文書を渡されたエージェントが読点の指摘を出し、作者がレビュー全体を
    // 読まなくなること。それを避けるための除外をすべて固定する。
    const out = pathRulesFor(['docs/developers/protocol.md']);
    expect(out).toContain('Not a finding, ever');
    expect(out).toMatch(/Wording, tone, grammar/);
    expect(out).toContain('not a copy edit');
    // Silence belongs to the sibling-parity lens; this rule owns wrongness only.
    // 記述がないことは兄弟の一致の観点に属する。このルールが扱うのは誤りだけ。
    expect(out).toContain('not statements that are missing');
    // Roadmap text the document itself marks as such is exempt.
    // 文書自身がロードマップだと明示している文章は対象外。
    expect(out).toContain('not yet implemented');
    // And the last two bullets, which had no pin: unfalsifiable adjectives, and
    // a claim about a system this repository does not contain.
    // そして固定されていなかった最後の 2 項目: 反証不能な形容詞と、このリポジトリに含まれないシステムについての主張。
    expect(out).toContain('are not falsifiable and are not defects');
    expect(out).toContain('outside this repository');
  });

  it('keeps the scoping and precision discipline of the other rules', () => {
    const out = pathRulesFor(['docs/developers/protocol.md']);
    expect(out).toContain('reviewing this diff, not auditing this file');
    expect(out).toContain('Favour precision over recall');
    // And says which side of a mismatch is usually wrong — a finding that only
    // reports "these two disagree" is not actionable.
    // そして不一致のどちら側が通常誤っているかを述べる — 「この 2 つが食い違う」と報告するだけの指摘では対処できない。
    expect(out).toContain('is right and the sentence is what has to change');
  });

  it('strips the extension before matching a whole-stem meta filename', () => {
    // `NON_CONTRACT_FILE` matches a stem exactly, which is what lets `qwen`
    // exclude an agent-context file without touching `qwen-serve-protocol`.
    // Exact matching only works on a stripped stem, so the strip decides these
    // — a review found the clause decision-dead before this exclusion existed,
    // and it is load-bearing now, so it gets a pin rather than a comment.
    // `NON_CONTRACT_FILE` は stem に完全一致する。だからこそ `qwen-serve-protocol` に影響せずに `qwen` でエージェント用
    // コンテキストファイルを除外できる。完全一致は拡張子を取り除いた stem でしか働かないので、取り除き処理がこれらの結果を決める —
    // この除外ができる前、レビューはこの節が判定に効いていない（decision-dead）と指摘したが、今は要となっているので、
    // コメントではなくテストで固定する。
    const governed = 'Consumer-facing contract documentation';
    expect(pathRulesFor(['docs/api/CONTRIBUTING.md'])).not.toContain(governed);
    expect(pathRulesFor(['packages/sdk-java/client/QWEN.md'])).not.toContain(
      governed,
    );
    // The control that makes the exactness meaningful: a longer name that
    // merely begins with a meta word is still governed.
    // 完全一致であることを意味あるものにする対照: メタ情報の単語で始まるだけの長い名前は、引き続き対象である。
    expect(pathRulesFor(['docs/developers/qwen-serve-protocol.md'])).toContain(
      governed,
    );
    expect(pathRulesFor(['docs/api/supported-frames.md'])).toContain(governed);
  });

  // 【補足】契約ドキュメントのルールも、他のルールと同じく見出しに列挙するパスを 10 個に制限する。
  it('caps the path list like every other rule', () => {
    const many = Array.from(
      { length: 13 },
      (_, i) => `docs/developers/route-${i}.md`,
    );
    const out = pathRulesFor(many);
    expect(out).toContain('…and 3 more');
    expect(out).toContain('docs/developers/route-9.md');
    expect(out).not.toContain('docs/developers/route-10.md');
  });
});
