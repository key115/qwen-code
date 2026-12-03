/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `review run` pins the artifacts it captures by exact filename, and those
// names are the bundled skill's to choose: the skill writes
// `--out .qwen/tmp/qwen-review-{target}-composed.json` in Step 6 and the
// report stems in Step 8. `composedNameFor`/`reportPatternFor` are therefore
// a SECOND copy of a template that lives in prose — and when the two drift,
// every affected `review run` completes (and, with --comment, posts) while
// the parent reports "no composed verdict was produced" and exits 1: the
// exact live defect the pinning exists to end.
//
// So the skill is the oracle here, not a hand-typed literal: this reads the
// templates out of SKILL.md and renders them for each target class. A skill
// edit that changes a template fails HERE, next to the code that must follow
// it, instead of silently in a review months later.
//
// 日本語
// `review run` は捕捉する成果物（artifact）を厳密なファイル名で固定（pin）するが、その名前を
// 決めるのは同梱スキル（bundled skill）側である。スキルは Step 6 で
// `--out .qwen/tmp/qwen-review-{target}-composed.json` を、Step 8 でレポートの語幹（stem）を
// 書き出す。つまり `composedNameFor`/`reportPatternFor` は「文章（プロンプト）の中にある
// テンプレート」の 2 つ目のコピーである。両者がずれると、影響を受けた `review run` は完了し
// （--comment 付きなら PR へ投稿まで行い）ながら、親は「no composed verdict was produced」と
// 報告して終了コード 1 で終わる。pin の仕組みが撲滅しようとした不具合そのものである。
//
// そこで、ここでは手書きのリテラルではなくスキル自体を判定基準（oracle）にする。SKILL.md から
// テンプレートを読み出し、ターゲット種別ごとに展開して比較する。スキルの編集でテンプレートが
// 変われば、従うべきコードのすぐ隣（このテスト）で失敗し、何か月も後のレビューで黙って壊れる
// ことを防ぐ。
//
// 【補足】このファイルの役割: packages/core/src/skills/bundled/review/ の SKILL.md と
// references/persistence.md（LLM に渡すプロンプト文書）と、run.ts のファイル名生成関数の
// 契約テスト（contract test）。プロンプト文書が「仕様書」で、コード側がそれに追従しているかを
// 機械的にチェックする。

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { composedNameFor, reportPatternFor } from './run.js';

// 【補足】import.meta.url は ESM で「このモジュール自身のファイル URL」を返す
// （CommonJS の __filename 相当）。そこから 5 階層上がってリポジトリルートを求める。
const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
);

const SKILL_DIR = join(repoRoot, 'packages/core/src/skills/bundled/review');

// 【補足】TARGETS は種別（PR・ファイル・ローカル差分）ごとに、run.ts が受け取る分類値 cls と、
// スキル文中の {target} に入るべきトークン token の組を並べたもの。
// `as const` を付けると kind が string ではなく 'pr' などのリテラル型になり、
// RunTargetClass（判別共用体 discriminated union）に代入できる。
/** The `{target}` token, rendered per class exactly as the skill defines it. （スキルの定義どおりに種別ごとに展開した `{target}` トークン） */
const TARGETS = {
  pr: { cls: { kind: 'pr', number: '9014' } as const, token: 'pr-9014' },
  file: { cls: { kind: 'file', base: 'foo.ts' } as const, token: 'foo.ts' },
  // A nested target: the token is the flattened repo-relative path, and this
  // is the shape where the pre-PR `<filename>` stem and the pin disagreed.
  // 日本語: ネストしたターゲット。トークンはリポジトリ相対パスを平坦化したもので、
  // この PR 以前は `<filename>` 語幹と pin が食い違っていた形。
  fileNested: {
    cls: { kind: 'file', base: 'src_foo.ts' } as const,
    token: 'src_foo.ts',
  },
  // A markdown target: the pin deliberately does NOT double the `.md`, and
  // the Step 8 template carries the matching no-doubling rule — the shape
  // where every file review of a `.md` path used to lose its `Report:` line.
  // 日本語: Markdown ターゲット。pin は意図的に `.md` を二重にしない。Step 8 のテンプレートにも
  // 対応する「二重にしない」規則がある。以前は `.md` ファイルのレビューすべてで
  // `Report:` 行が失われていた形。
  fileMd: {
    cls: { kind: 'file', base: 'docs_guide.md' } as const,
    token: 'docs_guide.md',
  },
  local: { cls: { kind: 'local' } as const, token: 'local' },
};

describe('run pins match the bundled skill templates', () => {
  // The skill is a corpus since #9787, and each oracle reads only the
  // files the owning step is GUARANTEED to see: the composed-name template
  // lives in the core SKILL.md (injected on every run), the report stems in
  // references/persistence.md (the one reference loaded before Step 8 on
  // every run that has a Step 8). Accepting a template from ANY corpus file
  // would stay green on a move into a verdict-gated file that many runs
  // never load, while those runs improvise artifact names.
  // 日本語: スキルは #9787 以降、複数ファイルの集合（corpus）になった。各 oracle は、担当する
  // Step が「必ず見る」ファイルだけを読む: composed 名のテンプレートはコアの SKILL.md
  // （毎回注入される）に、レポート語幹は references/persistence.md（Step 8 がある実行では
  // 必ず Step 8 の前に読み込まれる唯一の参照）にある。corpus のどのファイルからでも
  // テンプレートを受け入れると、多くの実行で読み込まれない判定依存のファイルへテンプレートが
  // 移されてもテストは緑のままで、その間 LLM は成果物名を即興で作ってしまう。
  // 【補足】.replace(/\r\n/g, '\n') は Windows 改行（CRLF）の checkout でも正規表現が
  // 一致するように改行を LF に揃えている。即時実行関数 (() => {...})() で
  // step8Corpus = SKILL.md + persistence.md の連結文字列を作る（どちらか欠ければ null）。
  const coreSkill = existsSync(join(SKILL_DIR, 'SKILL.md'))
    ? readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n')
    : null;
  const step8Corpus = (() => {
    if (coreSkill === null) return null;
    const persistence = join(SKILL_DIR, 'references', 'persistence.md');
    return existsSync(persistence)
      ? `${coreSkill}\n${readFileSync(persistence, 'utf8').replace(/\r\n/g, '\n')}`
      : null;
  })();

  // A sparse or partial checkout has no skill to read; the pins are still
  // covered by run.test.ts's own cases. Failing here would report a checkout
  // shape as a contract drift.
  // 日本語: スパース（sparse）や部分的な checkout にはスキル文書が無い。その場合でも pin 自体は
  // run.test.ts のケースでカバーされている。ここで失敗させると、checkout の形を契約のずれ
  // として誤報告してしまう。
  // 【補足】そのため文書が無いときは it.skip に差し替える（条件付きでテスト関数を選ぶ書き方）。
  const itWithSkill = coreSkill === null ? it.skip : it;
  // The stems oracle additionally reads references/persistence.md, so a
  // checkout that has SKILL.md but not that file must skip it too.
  // 日本語: 語幹の oracle は references/persistence.md も読むので、SKILL.md はあるが
  // そのファイルが無い checkout でもスキップする必要がある。
  const itWithStep8 = step8Corpus === null ? it.skip : it;

  itWithSkill('composedNameFor renders Step 6’s --out template', () => {
    // The template as the skill writes it, e.g.
    //   --out .qwen/tmp/qwen-review-{target}-composed.json
    // The filename must END the token: an unanchored capture matches a skill
    // edit that APPENDS to the artifact name (`…composed.json.tmp` for an
    // atomic write-then-rename, `…json-v2` for a rename) as a prefix,
    // leaving this oracle green while the pin drifts — one direction of the
    // drift it exists to catch. Whitespace-or-end, not a rejected character
    // class, so no future suffix character has to be foreseen.
    //
    // 日本語
    // スキルに書かれているテンプレート、例:
    //   --out .qwen/tmp/qwen-review-{target}-composed.json
    // ファイル名はトークンの「末尾」でなければならない: 末尾を固定しない捕捉だと、成果物名に
    // 「追記する」スキル編集（アトミックな write-then-rename 用の `…composed.json.tmp` や、
    // 改名の `…json-v2`）も接頭辞として一致し、pin がずれたのに oracle は緑のまま、という
    // 検出すべきずれの一方向を見逃す。禁止文字クラスではなく「空白または行末」で区切るのは、
    // 将来どんな接尾文字が来ても予見不要にするため。
    // 【補足】(?=\s|$) は先読み（lookahead）で、直後が空白か末尾であることだけを確認する。
    const m =
      /--out\s+\.qwen\/tmp\/(qwen-review-\{target\}-composed\.json)(?=\s|$)/.exec(
        coreSkill as string,
      );
    // A null here means SKILL.md no longer writes that `--out` line: update
    // composedNameFor and this oracle together to the new template.
    // 日本語: ここが null なら SKILL.md がもうその `--out` 行を書いていない。
    // composedNameFor とこの oracle を新しいテンプレートに合わせて一緒に更新すること。
    expect(m).not.toBeNull();

    const template = (m as RegExpExecArray)[1];
    // 【補足】すべてのターゲット種別で、テンプレートの {target} をトークンに置換した名前と
    // composedNameFor(cls) の結果が一致することを確認する。
    for (const { cls, token } of Object.values(TARGETS)) {
      expect(composedNameFor(cls)).toBe(template.replace('{target}', token));
    }
  });

  itWithStep8('reportPatternFor accepts Step 8’s report stems', () => {
    // The stems as the skill lists them, e.g.
    //   `.qwen/reviews/<YYYY-MM-DD>-<HHMMSS>-pr-<number>.md`
    // 日本語: スキルに列挙されている語幹、例:
    //   `.qwen/reviews/<YYYY-MM-DD>-<HHMMSS>-pr-<number>.md`
    // 【補足】matchAll で全一致を取り、捕捉グループ 1（語幹部分）だけを配列にする。
    const stems = [
      ...(step8Corpus as string).matchAll(
        /`\.qwen\/reviews\/<YYYY-MM-DD>-<HHMMSS>-([^`]+)\.md`/g,
      ),
    ].map((s) => s[1]);
    // A miss here means Step 8 no longer lists those stems: update
    // reportPatternFor and this oracle together to the new template.
    // 日本語: ここで一致しなければ Step 8 がもうその語幹を列挙していない。
    // reportPatternFor とこの oracle を新しいテンプレートに合わせて一緒に更新すること。
    expect(stems).toEqual(
      expect.arrayContaining(['local', 'pr-<number>', '<target>']),
    );

    // 【補足】render は語幹テンプレートを具体的なファイル名（固定の日時 + 語幹 + .md）に
    // 展開する小さなヘルパー。
    const render = (stem: string, token: string): string =>
      `2026-08-13-101010-${stem}.md`
        .replace('pr-<number>', 'pr-9014')
        .replace('<target>', token);

    expect(
      reportPatternFor(TARGETS.pr.cls).test(render('pr-<number>', '')),
    ).toBe(true);
    // The file stem renders from the capture's token — for a root file and
    // for a nested one alike, since the pin builds from the same derivation.
    // 日本語: ファイルの語幹は捕捉トークンから展開される。pin は同じ導出から作られるので、
    // ルート直下のファイルでもネストしたファイルでも同様に一致するはず。
    for (const { cls, token } of [TARGETS.file, TARGETS.fileNested]) {
      expect(reportPatternFor(cls).test(render('<target>', token))).toBe(true);
    }
    // A token that already ends in `.md`: the template ends the name at the
    // token — the prose rule beside it, pinned here so a template edit that
    // drops the rule fails next to the pin it must agree with.
    // 日本語: トークンが既に `.md` で終わる場合、テンプレートは名前をトークンで終える。
    // これは隣にある文章の規則（do not double the extension）で、テンプレート編集でその規則が
    // 消えたら、整合すべき pin の隣で失敗するようここで固定している。
    expect(step8Corpus as string).toContain('do not double the extension');
    const mdName = `2026-08-13-101010-${TARGETS.fileMd.token}`;
    expect(reportPatternFor(TARGETS.fileMd.cls).test(mdName)).toBe(true);
    // …and the DOUBLED rendering — what a template without the rule writes —
    // must not match, or the run's `Report:` line is silently lost again.
    // 日本語: …そして「二重にした」名前（規則のないテンプレートが書く名前）は一致しては
    // ならない。一致すると実行結果の `Report:` 行がまた黙って失われる。
    expect(reportPatternFor(TARGETS.fileMd.cls).test(`${mdName}.md`)).toBe(
      false,
    );
    expect(reportPatternFor(TARGETS.local.cls).test(render('local', ''))).toBe(
      true,
    );
    // And each class refuses the neighbouring classes' rendered stems — the
    // cross-capture this pinning exists to prevent.
    // 日本語: さらに、各種別は隣の種別の語幹を拒否すること。この pin が防ぐべき
    // 「別ターゲットの成果物を取り違えて捕捉する（cross-capture）」の検証。
    expect(reportPatternFor(TARGETS.pr.cls).test(render('local', ''))).toBe(
      false,
    );
    expect(
      reportPatternFor(TARGETS.local.cls).test(render('pr-<number>', '')),
    ).toBe(false);
    expect(reportPatternFor(TARGETS.file.cls).test(render('local', ''))).toBe(
      false,
    );
  });
});
