/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-loop-skill.ts（同梱のローカル SKILL.md から、Managed 実行環境向けの
// `/loop` スキル本文を 3 つのプロファイル union / cron / wakeup ごとに導出する生成器）の「パリティ（一致）」テスト。
// 生成結果は managed-runtime/contracts/ に JSON（sidecar）としてコミットされ、Java 製の managed-agent-server が
// それを読んで配信する。ここでは次を検証する:
// 1. コミット済み sidecar が生成器の出力とバイト単位で一致する（SKILL.md を編集したら再生成が必要）
// 2. 各プロファイルの本文が、そのプロファイルで使えるツールだけを案内し、展開されないセンチネルを含まない
// 3. SKILL.md の文言がずれたら生成器が例外を投げる（fail-closed）こと
// 4. Java 側のプロファイル→本文の対応表（ManagedLoopSkill.java）や Javadoc とも食い違っていないこと
// 5. cron の `*/N`（N 日ごと）が月境界でどう動くかの注意書きが、実際の cron コンパイラーの計算と一致すること
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildManagedLoopSkill,
  assertSentinelsExpanded,
  MANAGED_LOOP_PROFILES,
  type ManagedLoopProfile,
} from './managed-loop-skill.js';
import { parseSkillContent } from '../../skill-load.js';
import { compileCron } from '../../../managed-runtime/managed-automation-slots.js';
import { parseCron } from '../../../utils/cronParser.js';

const here = dirname(fileURLToPath(import.meta.url));
const contractsDir = join(here, '../../../managed-runtime/contracts');

/** The raw bundled body + frontmatter description, as the variant generator
 * consumes them (it normalizes internally). The daemon publishes the body
 * trimmed; the bundled-body reference sidecar pins that trimmed wire value
 * against parseSkillContent in its own test below.
 *
 * 日本語
 * 生の同梱本文とフロントマターの description。バリアント生成器が受け取るのと同じ形（正規化は生成器内部で行う）。
 * デーモンは本文をトリムして公開する。同梱本文のリファレンス sidecar は、そのトリム済みの送信値を
 * 下の専用テストで parseSkillContent と突き合わせて固定している。
 */
function bundled(): { body: string; description: string } {
  const raw = readFileSync(join(here, 'SKILL.md'), 'utf8');
  const normalized = raw
    .replace(/^/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!match) throw new Error('SKILL.md frontmatter not found');
  const descLine = match[1]
    .split('\n')
    .find((line) => line.startsWith('description:'));
  if (!descLine) throw new Error('SKILL.md frontmatter has no description');
  return {
    body: match[2],
    description: descLine.slice('description:'.length).trim(),
  };
}

// 【補足】プロファイル名 → コミット済み sidecar JSON のファイル名。Record<K, V> は K の全キーを必須にするので、プロファイルが増えたらここもコンパイルエラーで更新を促される。
const ASSETS: Record<ManagedLoopProfile, string> = {
  union: 'managed-loop-skill-union.json',
  cron: 'managed-loop-skill-cron.json',
  wakeup: 'managed-loop-skill-wakeup.json',
};

function asset(profile: ManagedLoopProfile): {
  description: string;
  body: string;
} {
  return JSON.parse(readFileSync(join(contractsDir, ASSETS[profile]), 'utf8'));
}

/** The profiles that declare the fixed-interval creator, derived from the
 * shipped bodies rather than a hand-kept pair: the Nd caveat and substitution
 * reach exactly the bodies that teach CronCreate, so a profile added or removed
 * upstream cannot leave these pins iterating a stale list.
 *
 * 日本語
 * 固定間隔の作成ツール（CronCreate）を宣言するプロファイル。手で保守する組ではなく、出荷される本文から導出する:
 * Nd の注意書きと置換はちょうど CronCreate を教える本文に届くので、上流でプロファイルが追加・削除されても、
 * これらの固定テストが古い一覧を回し続けることはない。
 */
const FIXED_INTERVAL_PROFILES = MANAGED_LOOP_PROFILES.filter((profile) =>
  asset(profile).body.includes('CronCreate'),
);

/** Scrape forProfile()'s routing chain and resolve it the way Java does.
 * Each branch contributes its profile constants paired with the key it
 * assigns (a branch may serve several profiles, so the mapping is
 * many-to-one). forProfile is an if / else-if chain: the FIRST matching
 * branch wins and a later branch naming the same profile is dead code, so
 * Object.fromEntries would certify a mapping Java never produces. Kept a
 * top-level pure declaration so a synthetic chain can witness the resolution
 * rather than only a local mutation of the real Java file.
 *
 * 日本語
 * forProfile() のルーティングの連鎖をスクレイピングし、Java と同じ方法で解決する。各分岐は、自分が代入するキーと
 * 組になったプロファイル定数を提供する（1 つの分岐が複数のプロファイルを担当しうるので、対応は多対一）。
 * forProfile は if / else-if の連鎖: 最初に一致した分岐が勝ち、同じプロファイルを名指しする後の分岐は
 * 到達不能なコードになる。そのため Object.fromEntries だと、Java が決して生まない対応を認めてしまう。
 * トップレベルの純粋な宣言にしているのは、本物の Java ファイルを局所的に書き換えるだけでなく、
 * 合成した連鎖でも解決方法を検証できるようにするため。
 * 【補足】TypeScript のテストから Java ソースを正規表現で読み、TS 側の定義と Java 側の配信設定のずれを検出している。
 */
function resolveJavaRouting(javaCode: string): Map<string, string> {
  const code = javaCode
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const routing = [
    ...code.matchAll(
      /((?:WorkspaceToolProfiles\.\w+\.equals\(profile\)[\s|)]*)+)\{\s*key = "(\w+)";/g,
    ),
  ].flatMap((match) =>
    [...match[1]!.matchAll(/WorkspaceToolProfiles\.(\w+)\.equals/g)].map(
      (profile) => [profile[1]!, match[2]!] as const,
    ),
  );
  const routed = new Map<string, string>();
  for (const [profile, key] of routing) {
    if (!routed.has(profile)) routed.set(profile, key);
  }
  return routed;
}

/** The profile constants whose own Javadoc declares a /loop creator. Java
 * carries no machine-readable creator declaration — the fact lives only in
 * the doc comment above each constant — so that prose is the only available
 * oracle, and this is a drift guard rather than a mechanism pin. Both of its
 * failure directions are measured, not assumed: a docs-only reword that
 * drops the keywords reddens this suite although routing is unchanged, and
 * an unrouted loop-bearing constant whose doc lacks them stays green. A
 * creator-less profile stays unconstrained. Comments are deliberately NOT
 * stripped here: they are the signal. The shape-independent routing
 * assertion in #17673 is the durable fix.
 *
 * 日本語
 * 自身の Javadoc で /loop の作成ツールを宣言しているプロファイル定数。Java には作成ツールの機械可読な宣言が無く、
 * その事実は各定数の上の doc コメントにしか存在しないので、その文章が唯一の判定材料（オラクル）であり、これは
 * 仕組みの固定ではなくずれの検知である。失敗の両方向は想定ではなく実測済み: キーワードを落とすだけの文書の
 * 言い換えは、ルーティングが変わらなくてもこのスイートを赤にし、ルーティングされていない loop 対応の定数で
 * doc にキーワードが無いものは緑のままになる。作成ツールの無いプロファイルは制約されない。ここではコメントを
 * 意図的に除去しない: コメントこそが信号だから。形に依存しないルーティング検証（#17673）が恒久的な対策。
 */
function loopBearingProfiles(javaCode: string): string[] {
  return [
    ...javaCode.matchAll(
      // The doc body is tempered so it cannot run past its own `*/`: a lazy
      // `[\s\S]*?` expanded across an intervening comment and attached the
      // PREVIOUS declaration's loop doc to a creator-less constant. The gap
      // admits line comments, which Java allows between a doc and its
      // declaration, but no other comment form.
      // doc 本体は自分の `*/` を越えないよう制限（tempered）している: 遅延マッチの `[\s\S]*?` だと間のコメントを
      // 越えて広がり、前の宣言の loop の doc を作成ツールの無い定数に結び付けてしまった。間には行コメントだけを許す
      // （Java は doc と宣言の間に行コメントを置ける）が、他の形式のコメントは許さない。
      /(?:\/\*\*((?:[^*]|\*(?!\/))*)\*\/(?:\s|\/\/[^\n]*)*)?public static final String (\w+)\s*=/g,
    ),
  ]
    .filter((match) => /loop|cron/i.test(match[1] ?? ''))
    .map((match) => match[2]!);
}

/** The loop.md section of a body, up to the next top-level heading. （本文のうち loop.md の節。次のトップレベル見出しまで） */
function loopMdSection(body: string): string {
  const start = body.indexOf('## loop.md task-file mode');
  if (start < 0) return '';
  const next = body.indexOf('\n## ', start + 1);
  return body.slice(start, next < 0 ? undefined : next);
}

describe('managed loop skill parity', () => {
  const { body, description } = bundled();

  it.each(MANAGED_LOOP_PROFILES)(
    'the committed %s sidecar equals the generator output byte-for-byte',
    (profile) => {
      // Regenerate after editing SKILL.md:
      //   npx tsx packages/core/src/skills/bundled/loop/regenerate-managed-loop-assets.ts
      // A drift in the bundled source or the committed sidecar reddens this.
      // SKILL.md を編集したら再生成する:
      //   npx tsx packages/core/src/skills/bundled/loop/regenerate-managed-loop-assets.ts
      // 同梱ソースかコミット済み sidecar のどちらかがずれると、このテストが赤になる。
      const expected = buildManagedLoopSkill(profile, body, description);
      const committed = asset(profile);
      expect(committed.description).toBe(expected.description);
      expect(committed.body).toBe(expected.body);
    },
  );

  // 【補足】ここから数件は、各プロファイルの説明文・本文が「そのプロファイルで使えるツールだけ」を案内していることを確認する（拒否されるツールへモデルを誘導しないため）。
  it('the union description is the bundled frontmatter description', () => {
    expect(asset('union').description).toBe(description);
    expect(asset('cron').description).toContain('fixed schedule');
    expect(asset('cron').description).not.toContain('self-paced wakeups');
    expect(asset('wakeup').description).toContain('self-paced wakeups');
    expect(asset('wakeup').description).not.toContain('fixed schedule');
  });

  it('the union body keeps both creators with Managed wording', () => {
    const union = asset('union').body;
    expect(union).toContain('CronCreate');
    expect(union).toContain('LoopWakeup');
    expect(union).toContain('a Managed schedule is always durable');
    expect(union).toContain('runs until cancelled');
    expect(union).not.toContain('defaults to session-only');
    expect(union).not.toContain('7 days after creation');
  });

  it('the cron body names cron creators and never the wakeup creator', () => {
    const cron = asset('cron').body;
    expect(cron).toContain('CronCreate');
    expect(cron).toContain('CronList');
    expect(cron).toContain('CronDelete');
    expect(cron).not.toMatch(/loop_wakeup|LoopWakeup/);
    expect(cron).not.toContain('## Prompt-only self-paced path');
  });

  it('the wakeup body names the wakeup creator and never cron_create', () => {
    const wakeup = asset('wakeup').body;
    expect(wakeup).toContain('LoopWakeup');
    expect(wakeup).toContain('CronList');
    expect(wakeup).toContain('CronDelete');
    expect(wakeup).not.toMatch(/cron_create|CronCreate/);
    expect(wakeup).not.toContain('## Fixed-interval recurring path');
  });

  it('no body claims the workspace project loop.md file', () => {
    for (const profile of MANAGED_LOOP_PROFILES) {
      const b = asset(profile).body;
      expect(b).not.toContain('`.qwen/loop.md` (project)');
      expect(b).not.toContain('project wins');
      // The project-path trigger phrase must not be advertised either.
      // プロジェクトパス用のトリガーフレーズも案内してはならない。
      expect(b).not.toContain('the tasks in .qwen/loop.md');
    }
    // The wakeup fire resolves <QWEN_HOME>/loop.md (every managed deployment
    // sets QWEN_HOME), so the bodies must name that spelling, not ~/.qwen.
    // wakeup の発火は <QWEN_HOME>/loop.md を解決する（すべての Managed 環境は QWEN_HOME を設定する）ので、本文は ~/.qwen ではなくその表記で示さなければならない。
    expect(asset('union').body).toContain('$QWEN_HOME/loop.md');
    expect(asset('wakeup').body).toContain('$QWEN_HOME/loop.md');
    expect(asset('union').body).not.toContain('~/.qwen/loop.md');
    expect(asset('wakeup').body).not.toContain('~/.qwen/loop.md');
  });

  it('the bundled-body reference sidecar equals the body the daemon publishes', () => {
    const reference = JSON.parse(
      readFileSync(
        join(contractsDir, 'managed-loop-skill-bundled-body.json'),
        'utf8',
      ),
    );
    // Pin the reference to the producer that actually publishes the wire value
    // (parseSkillContent trims), not to the raw frontmatter remainder: an
    // untrimmed reference never matches a real creation's trimmed body.
    // リファレンスは、実際に送信値を公開する生成元（parseSkillContent はトリムする）に対して固定し、生の
    // フロントマター以降の残りには固定しない: トリムしていないリファレンスは、実際に作られるトリム済み本文と決して一致しない。
    const published = parseSkillContent(
      readFileSync(join(here, 'SKILL.md'), 'utf8'),
      join(here, 'SKILL.md'),
    );
    expect(reference.body).toBe(published.body);
  });

  it('the cron body carries no loop.md task-file mode and no sentinel at all', () => {
    // A cron fire expands no sentinel and the model cannot open the home file,
    // so the cron body must not teach the file mode or any sentinel.
    // cron の発火はセンチネルを一切展開せず、モデルはホームのファイルも開けないので、cron の本文はファイルモードもセンチネルも教えてはならない。
    const cron = asset('cron').body;
    expect(cron).not.toContain('## loop.md task-file mode');
    expect(cron).not.toMatch(/<<[^>]+>>/);
  });

  it('the union loop.md mode is self-paced only (no cron file bullet)', () => {
    const section = loopMdSection(asset('union').body);
    expect(section).toContain('<<loop.md-dynamic>>');
    expect(section).not.toContain('CronCreate');
  });

  it('the cron and union bodies teach no non-expanding cron sentinel', () => {
    for (const profile of ['union', 'cron'] as const) {
      expect(asset(profile).body).not.toMatch(
        /<<loop\.md>>|<<autonomous-loop>>/,
      );
    }
    expect(asset('wakeup').body).toContain('<<loop.md-dynamic>>');
    expect(asset('wakeup').body).toContain('<<autonomous-loop-dynamic>>');
  });

  it('the loop.md fallback/confirmation passage ships exactly once', () => {
    const count = (b: string) => (b.match(/absent at fire time/g) ?? []).length;
    expect(count(asset('union').body)).toBe(1);
    expect(count(asset('wakeup').body)).toBe(1);
    expect(count(asset('cron').body)).toBe(0);
  });

  it('the cron body drops the sentinel-era short-reminder sentence', () => {
    expect(asset('cron').body).not.toContain(
      'later fires send a short reminder',
    );
    expect(asset('union').body).toContain('later fires send a short reminder');
    expect(asset('wakeup').body).toContain('later fires send a short reminder');
  });

  it('no body says midnight local (Managed defaults to UTC)', () => {
    for (const profile of MANAGED_LOOP_PROFILES) {
      expect(asset(profile).body).not.toContain('midnight local');
    }
    expect(asset('cron').body).toContain('midnight UTC');
    expect(asset('union').body).toContain('midnight UTC');
  });

  it('the wakeup parsing strips a requested interval and routes interval-only input', () => {
    const wakeup = asset('wakeup').body;
    expect(wakeup).toContain('strip the interval token');
    expect(wakeup).toContain('self-paced follow-ups only');
    // Both the compact and the unit-word "every" forms are honoured.
    // 短縮形と単位語の "every" 形式の両方を受け付ける。
    expect(wakeup).toContain('every <N> <unit-word>');
    // An interval with no prompt routes to the self-paced autonomous sentinel.
    // プロンプト無しの間隔指定は、自己ペースの自律ループ用センチネルへ振り分ける。
    expect(wakeup).toContain('Interval with no prompt');
    expect(wakeup).toContain('`5m` → self-paced autonomous loop');
  });

  // 【補足】「steward（管理人）として振る舞う」共通の文章が、同梱ソースから各プロファイルにそのまま運ばれていることを確認する。
  it('pins the shared steward prose to the bundled source per profile', () => {
    const marker =
      'The first immediate check, and each scheduled fire, advance work';
    const idx = body.indexOf(marker);
    expect(idx).toBeGreaterThanOrEqual(0);
    const cut = body.indexOf(' In self-paced mode re-arm', idx);
    const steward = body.slice(idx, cut < 0 ? undefined : cut).trimEnd();
    expect(asset('union').body).toContain(steward);
    expect(asset('wakeup').body).toContain(steward);
    // Cron additionally drops the short-reminder sentence.
    // cron はさらに短いリマインダーの文を落とす。
    const rem = steward.indexOf(
      ' The first fire (and the first after a compaction) delivers fuller guidance',
    );
    const cronSteward = (rem < 0 ? steward : steward.slice(0, rem)).trimEnd();
    expect(asset('cron').body).toContain(cronSteward);
  });

  // 【補足】ここから下の「rejects / throws」系は、SKILL.md を書き換えた（mutated）本文を生成器に渡し、
  // 黙って誤った本文を作るのではなく例外で止まる（fail-closed）ことを確認する。
  it('rejects an unclassified bundled section instead of silently dropping it', () => {
    const withNewSection = `${body}\n## What to do on failure\n\nNew guidance.\n`;
    for (const profile of MANAGED_LOOP_PROFILES) {
      expect(() =>
        buildManagedLoopSkill(profile, withNewSection, description),
      ).toThrow(/Unclassified bundled loop section: What to do on failure/);
    }
  });

  it('rejects any sentinel smuggled into the cron body, including -dynamic', () => {
    const mutated = body.replace(
      '# /loop — run a prompt repeatedly',
      '# /loop — run a prompt repeatedly\n\n<<loop.md-dynamic>>',
    );
    expect(() => buildManagedLoopSkill('cron', mutated, description)).toThrow(
      /cron fires expand none: <<loop\.md-dynamic>>/,
    );
  });

  it('rejects an unlisted sentinel in every profile, including wakeup', () => {
    const mutated = body.replace(
      '# /loop — run a prompt repeatedly',
      '# /loop — run a prompt repeatedly\n\n<<autonomous-loop>>',
    );
    expect(mutated).not.toBe(body);
    for (const profile of MANAGED_LOOP_PROFILES) {
      // Each profile is rejected for its own reason: cron expands nothing,
      // the others require allow-list membership.
      // 各プロファイルはそれぞれの理由で拒否される: cron は何も展開しない、他は許可リストに含まれることを要求する。
      expect(() =>
        buildManagedLoopSkill(profile, mutated, description),
      ).toThrow(
        profile === 'cron'
          ? /cron fires expand none: <<autonomous-loop>>/
          : /outside the expanding allow-list: <<autonomous-loop>>/,
      );
    }
  });

  it('throws when the loop.md fallback sentence drifts (fail-closed cut)', () => {
    const mutated = body.replace(
      'is absent at fire time',
      'is missing at fire time',
    );
    expect(mutated).not.toBe(body);
    expect(() => buildManagedLoopSkill('union', mutated, description)).toThrow(
      /absent-file fallback marker/,
    );
  });

  it('throws when the steward re-arm sentence drifts (fail-closed cut)', () => {
    const mutated = body.replace(
      'In self-paced mode re-arm',
      'In self-paced mode rearm',
    );
    expect(mutated).not.toBe(body);
    expect(() => buildManagedLoopSkill('union', mutated, description)).toThrow(
      /self-paced re-arm marker/,
    );
  });

  it('throws when a Parsing rule is added that a profile shell does not carry', () => {
    const mutated = body.replace(
      'Examples:',
      '5. **Stop keyword**: a new rule.\n\nExamples:',
    );
    expect(mutated).not.toBe(body);
    for (const profile of MANAGED_LOOP_PROFILES) {
      expect(() =>
        buildManagedLoopSkill(profile, mutated, description),
      ).toThrow(
        new RegExp(
          `Parsing rule not carried into the ${profile} body: Stop keyword`,
        ),
      );
    }
  });

  it('throws when a carried Parsing rule sentence is reworded', () => {
    const mutated = body.replace(
      'Only match when what follows "every" is a time expression',
      'Only match when "every" is followed by a duration',
    );
    expect(mutated).not.toBe(body);
    expect(() => buildManagedLoopSkill('union', mutated, description)).toThrow(
      /Parsing rule not carried into the union body: Trailing "every" clause/,
    );
  });

  it('throws when the short-reminder marker drifts (fail-closed cut, cron)', () => {
    const mutated = body.replace(
      'The first fire (and the first after a compaction) delivers fuller guidance',
      'The first fire (and the first after a compaction) delivers full guidance',
    );
    expect(mutated).not.toBe(body);
    expect(() => buildManagedLoopSkill('cron', mutated, description)).toThrow(
      /short-reminder marker/,
    );
  });

  it('the bundled Parsing section keeps the full rule inventory', () => {
    // The drift guard checks source→body coverage, so a rule DELETED from the
    // bundled source is invisible to it (fewer rules to carry). Pin the rule
    // inventory itself so deleting a rule reddens here instead of silently
    // shrinking the contract.
    // ずれ検知はソース→本文の網羅を見るので、同梱ソースから「削除」されたルールは見えない（運ぶルールが減るだけ）。
    // ルールの一覧そのものを固定し、ルールを削除したら契約が黙って縮むのではなくここで赤になるようにする。
    const start = body.indexOf('## Parsing');
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = body.slice(start);
    const next = rest.indexOf('\n## ', 1);
    const section = next < 0 ? rest : rest.slice(0, next);
    const rules = [...section.matchAll(/^\d+\. \*\*([^*]+)\*\*/gm)].map(
      (match) => match[1],
    );
    expect(rules).toEqual([
      'Empty input',
      'Leading interval token',
      'Trailing "every" clause',
      'Prompt-only input',
    ]);
  });

  it('each profile shell keeps its own Parsing rule inventory', () => {
    // The bundled inventory above cannot see the managed-only rules the cron
    // and wakeup shells write themselves: deleting the cron shell's "No
    // interval" rule, or renaming wakeup's "Interval requested", would
    // regenerate green. Pin each shell's rule names. The Record is keyed by
    // ManagedLoopProfile, so a new profile cannot skip this pin.
    // 上の同梱側の一覧では、cron と wakeup のシェルが自分で書く Managed 専用のルールが見えない: cron シェルの
    // "No interval" ルールを削除したり wakeup の "Interval requested" を改名したりしても、再生成は緑になってしまう。
    // 各シェルのルール名を固定する。Record のキーは ManagedLoopProfile なので、新しいプロファイルがこの固定を飛ばすことはできない。
    const expected: Record<ManagedLoopProfile, readonly string[]> = {
      union: [
        'Empty input',
        'Leading interval token',
        'Trailing "every" clause',
        'Prompt-only input',
      ],
      cron: [
        'Leading interval token',
        'Trailing "every" clause',
        'No interval',
      ],
      wakeup: [
        'Empty input',
        'Interval requested',
        'Interval with no prompt',
        'Prompt-only input',
      ],
    };
    for (const profile of MANAGED_LOOP_PROFILES) {
      const text = asset(profile).body;
      const start = text.indexOf('## Parsing');
      expect(start).toBeGreaterThanOrEqual(0);
      const rest = text.slice(start);
      const next = rest.indexOf('\n## ', 1);
      const section = next < 0 ? rest : rest.slice(0, next);
      const rules = [...section.matchAll(/^\d+\. \*\*([^*]+)\*\*/gm)].map(
        (match) => match[1],
      );
      expect({ profile, rules }).toEqual({
        profile,
        rules: [...expected[profile]],
      });
    }
  });

  it('the committed sidecar set equals the declared profile set', () => {
    // The producer derives its targets from MANAGED_LOOP_PROFILES; this pins
    // the other direction — a profile removed without deleting its sidecar
    // (still copied to the Java classpath and served) reddens here. The
    // bundled-body reference is not a profile and is excluded.
    // 生成側は MANAGED_LOOP_PROFILES から出力対象を導出する。こちらは逆方向を固定する — sidecar を削除せずに
    // プロファイルだけ削除する（まだ Java のクラスパスにコピーされて配信される）とここで赤になる。同梱本文の
    // リファレンスはプロファイルではないので除外する。
    const committed = readdirSync(contractsDir)
      .filter(
        (name) =>
          name.startsWith('managed-loop-skill-') &&
          name.endsWith('.json') &&
          name !== 'managed-loop-skill-bundled-body.json',
      )
      .sort();
    const declared = MANAGED_LOOP_PROFILES.map(
      (profile) => `managed-loop-skill-${profile}.json`,
    ).sort();
    expect(committed).toEqual(declared);
  });

  it('the Java sidecar map and routing serve exactly the declared profile set', () => {
    // Two hand-kept Java sites decide whether a profile gets a /loop skill,
    // and neither is bound to the TypeScript tuple: sidecars() only SUPPLIES
    // bodies, while forProfile()'s routing chain decides which workspace
    // profile reaches one. Pin the supply key set AND the profile→key mapping
    // — a target set alone cannot see two profiles swapping bodies, which
    // would hand a workspace the wrong creators. The provenance-only
    // "bundled" key is allowed in sidecars() (it backs the bundled-import
    // comparison, not a tool profile); a creator-less profile routes to null
    // and never assigns a key, so it is absent from the mapping.
    // プロファイルが /loop スキルを得るかどうかは Java 側の 2 箇所の手書きの場所が決めており、どちらも TypeScript の
    // タプルに結び付いていない: sidecars() は本文を「供給」するだけで、どのワークスペースプロファイルがそこに届くかは
    // forProfile() のルーティング連鎖が決める。供給側のキー集合と、プロファイル→キーの対応の両方を固定する —
    // 対象集合だけでは 2 つのプロファイルの本文が入れ替わったことを検知できず、ワークスペースに誤った作成ツールを
    // 渡すことになる。由来記録用の "bundled" キーは sidecars() に許される（ツールプロファイルではなく、同梱
    // インポートとの比較を支えるもの）。作成ツールの無いプロファイルは null に振り分けられキーを代入しないので、対応表には現れない。
    const javaSource = readFileSync(
      join(
        here,
        '../../../../../managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/ManagedLoopSkill.java',
      ),
      'utf8',
    );
    // Scrape code, not prose: a comment that happens to spell an assignment
    // must not redden this suite. The file carries no string literal
    // containing a comment marker, so the two comment forms strip cleanly.
    // 散文ではなくコードをスクレイピングする: たまたま代入を綴っているコメントでこのスイートを赤にしてはならない。
    // このファイルにはコメント記号を含む文字列リテラルが無いので、2 種類のコメント形式はきれいに除去できる。
    const javaCode = javaSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    const javaKeys = [...javaCode.matchAll(/"(\w+)",\s*readSidecar\(/g)]
      .map((match) => match[1])
      .filter((key) => key !== 'bundled')
      .sort();
    expect(javaKeys).toEqual([...MANAGED_LOOP_PROFILES].sort());
    const routed = resolveJavaRouting(javaCode);
    expect(Object.fromEntries(routed)).toEqual({
      SHELL_V4: 'union',
      FILES_V4: 'cron',
      INTERNAL_TEAM_LEAD_V2: 'cron',
      SHELL_V3: 'wakeup',
    });
    expect([...new Set(routed.values())].sort()).toEqual(
      [...MANAGED_LOOP_PROFILES].sort(),
    );
    // The mapping alone cannot see a loop-bearing profile that the chain never
    // mentions: it would simply be absent, like a creator-less one. Classify
    // every declared constant by its own Javadoc and require the loop-bearing
    // ones to be exactly the routed ones.
    // 対応表だけでは、連鎖が一度も触れていない loop 対応のプロファイルが見えない: それは作成ツールの無いものと同様に
    // 単に存在しないことになる。宣言されたすべての定数を自身の Javadoc で分類し、loop 対応のものがルーティング済みのものと
    // ちょうど一致することを要求する。
    const profilesSource = readFileSync(
      join(
        here,
        '../../../../../managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/managedagent/contracts/workspace/WorkspaceToolProfiles.java',
      ),
      'utf8',
    );
    expect(loopBearingProfiles(profilesSource).sort()).toEqual(
      [...routed.keys()].sort(),
    );
  });

  // 【補足】loopBearingProfiles() 自体の正しさを、合成した Java 宣言の断片で検証する（本物の Java ファイルを書き換えずに済むように）。
  it('the loop-bearing classification reads the doc above each constant, witnessed synthetically', () => {
    const declarations = [
      'public static final String FILES = "hosted-workspace-files/1";',
      '/** Fixed-interval /loop: `files/3` plus the cron trio. */',
      'public static final String FILES_V4 = "hosted-workspace-files/4";',
      '/** #15076: `files/3` adds `todo_write`. */',
      'public static final String FILES_V3 = "hosted-workspace-files/3";',
      '/** Self-paced /loop revision: plus loop_wakeup. */',
      'public static final String SHELL_V3 = "hosted-workspace-shell/3";',
    ].join('\n');
    expect(loopBearingProfiles(declarations).sort()).toEqual([
      'FILES_V4',
      'SHELL_V3',
    ]);
    // A constant with no doc at all is creator-less, not loop-bearing.
    // doc がまったく無い定数は作成ツール無しであり、loop 対応ではない。
    expect(
      loopBearingProfiles('public static final String MCP = "x/1";'),
    ).toEqual([]);
    // The doc capture must not run past its own terminator. Each of these
    // misclassified before the body was tempered: the first two attached the
    // PREVIOUS loop doc to a creator-less constant, the third dropped a
    // loop-bearing constant whose doc is separated by a line comment.
    // doc の捕捉は自分の終端を越えてはならない。本体を制限する前は、これらはそれぞれ誤分類されていた: 最初の 2 つは
    // 前の loop の doc を作成ツールの無い定数に結び付け、3 つ目は行コメントで doc と隔てられた loop 対応の定数を落としていた。
    expect(
      loopBearingProfiles(
        [
          '/** Self-paced /loop revision. */',
          '/** #15076: adds `todo_write`, no creator. */',
          'public static final String B = "b/1";',
        ].join('\n'),
      ),
    ).toEqual([]);
    expect(
      loopBearingProfiles(
        [
          '/** Fixed-interval /loop: plus cron. */',
          '/* not a doc */',
          'public static final String B = "b/1";',
        ].join('\n'),
      ),
    ).toEqual([]);
    expect(
      loopBearingProfiles(
        [
          '/** Fixed-interval /loop: plus cron. */',
          '// rollout note',
          'public static final String A = "a/1";',
        ].join('\n'),
      ),
    ).toEqual(['A']);
  });

  it('the routing resolution is first-match and comment-blind, witnessed on a synthetic chain', () => {
    // A committed witness for the resolution itself: the real Java file has no
    // duplicate branch, so only a synthetic chain can exercise the dead-branch
    // direction without mutating production source.
    // 解決処理そのもののためのコミット済みの検証: 本物の Java ファイルには重複した分岐が無いので、本番のソースを
    // 書き換えずに到達不能分岐の方向を試せるのは合成した連鎖だけ。
    const chain = [
      'if (WorkspaceToolProfiles.SHELL_V4.equals(profile)) {',
      '    key = "union";',
      '} else if (WorkspaceToolProfiles.FILES_V4.equals(profile)',
      '        || WorkspaceToolProfiles.INTERNAL_TEAM_LEAD_V2.equals(profile)) {',
      '    key = "cron";',
      '} else if (WorkspaceToolProfiles.SHELL_V3.equals(profile)) {',
      '    key = "wakeup";',
      '} else if (WorkspaceToolProfiles.SHELL_V4.equals(profile)) {',
      '    key = "cron";',
      '} else {',
      '    return null;',
      '}',
    ].join('\n');
    const expected = {
      SHELL_V4: 'union',
      FILES_V4: 'cron',
      INTERNAL_TEAM_LEAD_V2: 'cron',
      SHELL_V3: 'wakeup',
    };
    // The trailing duplicate names an already-matched profile: first-match
    // keeps union, where last-wins would hand SHELL_V4 the cron body.
    // 末尾の重複分岐は既に一致済みのプロファイルを名指ししている: 最初の一致を採用すれば union が残り、最後の一致を採用すると SHELL_V4 に cron の本文を渡してしまう。
    expect(Object.fromEntries(resolveJavaRouting(chain))).toEqual(expected);
    // A comment spelling a WHOLE branch is what witnesses the stripping: a
    // bare `// key = "cron";` has no profile condition, so the branch regex
    // never matches it whether or not comments are removed, and such a variant
    // proves nothing. These prepend a complete branch that would win
    // first-match if it were scraped, so dropping either comment form reddens.
    // コメント除去を検証するのは、分岐「全体」を綴ったコメント: 単なる `// key = "cron";` にはプロファイル条件が無いので、
    // コメントを除去するかどうかに関係なく分岐の正規表現は一致せず、そのような変形は何も証明しない。ここでは
    // スクレイピングされたら最初の一致として勝つ完全な分岐を先頭に付けるので、どちらのコメント形式の除去を外しても赤になる。
    expect(
      Object.fromEntries(
        resolveJavaRouting(
          `// if (WorkspaceToolProfiles.SHELL_V4.equals(profile)) { key = "cron"; }\n${chain}`,
        ),
      ),
    ).toEqual(expected);
    expect(
      Object.fromEntries(
        resolveJavaRouting(
          `/* if (WorkspaceToolProfiles.SHELL_V3.equals(profile)) { key = "union"; } */\n${chain}`,
        ),
      ),
    ).toEqual(expected);
  });

  it('the Nd month-boundary caveat matches the Managed slot compiler', () => {
    // The caveat flows verbatim from SKILL.md (no substitution), so deleting
    // or rewording it would otherwise regenerate green. Its arithmetic is
    // DERIVED from compileCron — the TypeScript twin of the Java CronSlots
    // scanner that actually fires a Managed schedule — instead of restated as
    // prose, so a wrong bound or a wrong example gap reddens even when the pin
    // text is updated to match it. The N ≤ 31 off-by-one survived two review
    // rounds precisely because nothing computed the bound. utils/cronParser
    // serves the local CLI scheduler, not this one: a Managed slot-semantics
    // change would leave that parser (and a pin derived from it) untouched.
    // この注意書きは SKILL.md からそのまま流れてくる（置換なし）ので、削除や言い換えをしても再生成は緑になってしまう。
    // その算術は文章として書き直すのではなく compileCron — Managed のスケジュールを実際に発火させる Java の CronSlots
    // スキャナーの TypeScript 版 — から「導出」する。そのため、上限や例の間隔が誤っていれば、固定テキストをそれに
    // 合わせて更新しても赤になる。N ≤ 31 の off-by-one がレビュー 2 回をすり抜けたのは、まさに誰も上限を計算して
    // いなかったから。utils/cronParser はローカル CLI のスケジューラー用でこちらではない: Managed のスロットの意味が
    // 変わっても、そのパーサー（とそこから導出した固定）は影響を受けない。
    // 【補足】`*/N` は「N 日ごと」ではなく「1 日, 1+N 日, … 」の日付指定なので、月末から翌月 1 日への間隔が短くなる。
    // 例: `*/2` は 30 日の月では 29 日 → 翌 1 日（2 日間隔）、31 日の月では 31 日 → 翌 1 日（1 日間隔）。
    const daySet = (step: number): ReadonlySet<number> =>
      compileCron(`0 0 */${step} * *`).dayOfMonth;
    // The day-of-month field is [1, 31] and a step past 31 collects day 1
    // alone, so scanning 1..31 covers every distinct day set.
    // 日付フィールドは [1, 31] で、31 を超えるステップは 1 日だけを集めるので、1..31 を走査すればすべての異なる日付集合を網羅できる。
    let maxStep = 1;
    for (let step = 1; step <= 31; step += 1) {
      if (daySet(step).size > 1) maxStep = step;
    }
    const exampleDays = [...daySet(2)];
    const lastFire = (monthLength: number): number =>
      Math.max(...exampleDays.filter((day) => day <= monthLength));
    // The boundary gap runs from the month's last fire to the next month's
    // day 1, which the step always collects.
    // 境界の間隔は、その月の最後の発火日から翌月の 1 日（ステップは常に 1 日を含む）まで。
    const boundaryGap = (monthLength: number): number =>
      monthLength - lastFire(monthLength) + 1;
    const ordinal = (day: number): string => {
      const teen = day % 100 >= 11 && day % 100 <= 13;
      return `${day}${teen ? 'th' : (['th', 'st', 'nd', 'rd'][day % 10] ?? 'th')}`;
    };
    // The caveat also reaches the local CLI scheduler, whose CronCreate
    // validates with utils/cronParser. Bind the two evaluators: they expand
    // */N identically today, and a divergence must redden here rather than
    // leave one scheduler teaching a cadence the other does not honour.
    // この注意書きはローカル CLI のスケジューラーにも届き、そちらの CronCreate は utils/cronParser で検証する。
    // 2 つの評価器を結び付ける: 現在は */N を同じように展開しており、食い違いが生じたら、片方のスケジューラーが
    // もう片方の守らない間隔を教えたままにするのではなく、ここで赤になる。
    for (let step = 1; step <= 31; step += 1) {
      expect([...parseCron(`0 0 */${step} * *`).dayOfMonth].sort()).toEqual(
        [...daySet(step)].sort(),
      );
    }
    for (const profile of FIXED_INTERVAL_PROFILES) {
      const text = asset(profile).body;
      expect(text).toContain('day-of-month step, not a rolling N-day cadence');
      expect(text).toContain('at most N days');
      expect(text).toContain(`Keep N ≤ ${maxStep}`);
      // Each worked example is asserted as ONE clause, so a gap cannot be
      // swapped between the two month lengths: separate presence checks
      // would both still pass while the pairing taught the wrong arithmetic.
      // 各具体例は 1 つの節として検証するので、2 つの月の長さの間で間隔が入れ替わることはない: 別々の存在確認だと、
      // 組み合わせが誤った算術を教えていても両方とも通ってしまう。
      expect(text).toContain(
        `in a 30-day month \`*/2\` fires on the ${ordinal(lastFire(30))} then the 1st — a ${boundaryGap(30)}-day gap`,
      );
      expect(text).toContain(
        `in a 31-day month on the ${ordinal(lastFire(31))} then the 1st — a ${boundaryGap(31)}-day gap`,
      );
    }
  });

  it('the managed Nd table cell keeps the corrected substitution', () => {
    // The managed-side half of the Nd fix is the sub() that rewrites the
    // table row; reverting its replacement string and regenerating would
    // otherwise teach "every N days" again with every gate green. Pin the
    // substituted cell and forbid the pre-fix wording.
    // Nd 修正の Managed 側の半分は、表の行を書き換える sub()。その置換文字列を元に戻して再生成すると、すべての検査が
    // 緑のまま再び「every N days」を教えてしまう。置換後のセルを固定し、修正前の文言を禁止する。
    // The derivation itself is pinned: a body that stopped teaching CronCreate
    // would silently shrink the set and leave these pins iterating fewer
    // profiles, so the expected membership is asserted, not assumed.
    // 導出そのものも固定する: CronCreate を教えなくなった本文があると集合が黙って縮み、これらの固定テストが
    // 回るプロファイルが減ってしまうので、期待するメンバーは想定せずに検証する。
    expect([...FIXED_INTERVAL_PROFILES].sort()).toEqual(['cron', 'union']);
    for (const profile of FIXED_INTERVAL_PROFILES) {
      const text = asset(profile).body;
      expect(text).toContain('midnight UTC on days 1, 1+N, … of each month');
      // The carried-over timezone clause is model-facing content in its own
      // right: it is the only text telling the model that UTC midnight is not
      // the user's local midnight, and no other assertion reads it.
      // 引き継がれたタイムゾーンの節は、それ自体がモデル向けの内容: UTC の深夜 0 時がユーザーのローカルの深夜 0 時では
      // ないことをモデルに伝える唯一の文であり、他にこれを読む検証は無い。
      expect(text).toContain(
        "(pass the user's IANA `timezone` for local midnight)",
      );
      expect(text).not.toContain('every N days');
    }
    // The bundled source row is pinned directly too. sub() is fail-closed on
    // its exact text, so a reworded row already reddens the parity build — but
    // a coordinated edit of the row AND sub()'s source string would agree and
    // slip through, so the source semantics are asserted here as well.
    // 同梱ソースの行も直接固定する。sub() は正確なテキストに対して fail-closed なので、言い換えた行は既にパリティの
    // ビルドを赤にする — しかし行と sub() のソース文字列を揃えて編集すると両者が一致してすり抜けるので、ソースの意味もここで検証する。
    expect(body).toContain('midnight local on days 1, 1+N, … of each month');
    expect(body).not.toContain('every N days');
  });

  it('the sentinel guard is an allow-list, so a new sentinel ships red', () => {
    // Only the two wakeup-expanded -dynamic forms may appear in a union or
    // wakeup body; cron may carry none. A deny-list of known non-expanding
    // forms would let a newly added sentinel slip through.
    // union と wakeup の本文に現れてよいのは、wakeup が展開する 2 つの -dynamic 形式だけ。cron は何も持てない。
    // 既知の非展開形式を並べる拒否リストだと、新たに追加されたセンチネルをすり抜けさせてしまう。
    expect(() =>
      assertSentinelsExpanded(
        'uses <<loop.md-dynamic>> and <<autonomous-loop-dynamic>>',
        'union',
      ),
    ).not.toThrow();
    expect(() =>
      assertSentinelsExpanded('uses <<loop.md-dynamic>>', 'wakeup'),
    ).not.toThrow();
    expect(() =>
      assertSentinelsExpanded('no sentinels here', 'cron'),
    ).not.toThrow();
    // An unknown sentinel is reported as unlisted, not as "non-expanding":
    // the allow-list establishes membership, and nothing here checks whether
    // an unknown token expands somewhere else.
    // 未知のセンチネルは「展開されない」ではなく「リストに無い」として報告される: 許可リストはメンバーかどうかを
    // 定めるだけで、未知のトークンが別の場所で展開されるかどうかはここでは調べない。
    expect(() =>
      assertSentinelsExpanded('teaches <<brand-new-sentinel>>', 'union'),
    ).toThrow(/outside the expanding allow-list: <<brand-new-sentinel>>/);
    expect(() =>
      assertSentinelsExpanded('teaches <<brand-new-sentinel>>', 'wakeup'),
    ).toThrow(/outside the expanding allow-list/);
    expect(() =>
      assertSentinelsExpanded('teaches <<loop.md>>', 'union'),
    ).toThrow(/outside the expanding allow-list: <<loop\.md>>/);
    expect(() =>
      assertSentinelsExpanded('teaches <<loop.md-dynamic>>', 'cron'),
    ).toThrow(/cron fires expand none: <<loop\.md-dynamic>>/);
  });

  it('the sentinel guard runs on the assembled body at its call site', () => {
    // The isolated-helper test above would still pass if a later edit inlined
    // a deny-list back into buildManagedLoopSkill and left the export unused.
    // Inject a brand-new sentinel into the Input section (carried verbatim
    // into every profile body) and require the real build to reject it, so the
    // call site itself is load-bearing.
    // 上の単独ヘルパーのテストは、後の編集で buildManagedLoopSkill に拒否リストを直書きし直し、export が使われなく
    // なっても通ってしまう。Input 節（すべてのプロファイル本文にそのまま運ばれる）に新しいセンチネルを注入し、
    // 本物のビルドがそれを拒否することを要求して、呼び出し箇所そのものが効いていることを確かめる。
    const mutated = body.replace(
      '## Input',
      '## Input\n\nArm <<brand-new-sentinel>>.',
    );
    expect(mutated).not.toBe(body);
    for (const profile of MANAGED_LOOP_PROFILES) {
      expect(() =>
        buildManagedLoopSkill(profile, mutated, description),
      ).toThrow(
        profile === 'cron'
          ? /cron fires expand none: <<brand-new-sentinel>>/
          : /outside the expanding allow-list: <<brand-new-sentinel>>/,
      );
    }
  });
});
