/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { getAutoMemoryFilePath } from './paths.js';
import { resolveRelevantAutoMemoryPromptForQuery } from './recall.js';
import type { AutoMemoryDocumentCache } from './scan.js';
import { selectRelevantAutoMemoryDocumentsByModel } from './relevanceSelector.js';
import { ensureAutoMemoryScaffold } from './store.js';

// 【補足】このファイルの役割: 自動メモリのリコール（recall.ts の resolveRelevantAutoMemoryPromptForQuery）が、
// トピックファイルを列挙・読み込み・パースして「fast 結果」（onFastResult コールバック）を出すまでの
// 実時間（wall-clock）を、実際の一時ディレクトリ上に 200 / 500 / 1000 件のメモリを作って計測する
// ベンチマーク型テスト。初回ターンの待ち予算（client.ts の INITIAL_MEMORY_RECALL_WAIT_MS = 100ms）に
// 収まるかを検証する。
// CI ランナーの種類（共有 ECS プール / GitHub ホスト / 環境変数を剥がされた autofix の子プロセス /
// 開発者マシン）ごとに混雑度が違うため、レーン判定関数と上限値の倍率をファイル内に持ち、
// その判定ロジック自体も describe('coldScanCeilingMs lane arms') でテストしている。

/**
 * Measures cold and steady-state recall scan latency.
 *
 * `recall-delivery-eval.test.ts` times the deterministic *scoring*, which is
 * microseconds. That is not what decides whether the fast path delivers. The
 * fast result is published from `onFastResult`, which fires only after recall
 * has enumerated, read, and parsed every topic file — and the cold first scan
 * is the one the initial-turn budget has to cover, since a session's
 * `documentCache` starts empty.
 *
 * So this file measures wall-clock time from the recall call to the fast
 * callback, against a real temporary memory tree, with the model selector
 * mocked to hang the way a network round trip does — once with no document
 * cache (first session turn) and once reusing a session-like cache.
 *
 * Timings are machine-dependent and CI is shared, so the assertions are
 * deliberately loose; the printed table is the artifact worth reading.
 *
 * 日本語
 * コールド（キャッシュなし）と定常状態のリコール走査の遅延を計測する。
 *
 * `recall-delivery-eval.test.ts` は決定的な *スコアリング* の時間を計るが、それはマイクロ秒単位だ。
 * fast 経路が配信できるかを決めるのはそれではない。fast 結果は `onFastResult` から公開されるが、
 * それはリコールがすべてのトピックファイルを列挙・読み込み・パースし終えた後にしか発火しない
 * — そして初回ターンの予算がカバーしなければならないのはコールドな初回走査である。セッションの
 * `documentCache` は空から始まるからだ。
 *
 * そこでこのファイルは、本物の一時メモリツリーに対して、リコール呼び出しから fast コールバックまでの
 * 実時間を計測する。モデルセレクターはネットワーク往復のように待たされる形でモックする。計測は
 * 文書キャッシュなし（セッションの最初のターン）と、セッション相当のキャッシュを再利用する場合の 2 通り。
 *
 * 時間はマシン依存で CI は共有環境なので、アサーションは意図的に緩くしている。読む価値がある
 * 成果物は出力される表のほうである。
 */

// 【補足】LLM によるメモリ選択（ネットワーク呼び出し）をモックし、走査コストだけを計測できるようにする。
vi.mock('./relevanceSelector.js', () => ({
  selectRelevantAutoMemoryDocumentsByModel: vi.fn(),
}));

/** Mirrors INITIAL_MEMORY_RECALL_WAIT_MS in client.ts. （client.ts の INITIAL_MEMORY_RECALL_WAIT_MS と同じ値） */
// 【補足】TOPIC_COUNTS: 計測するトピック数（コーパス規模）、REPEATS: 各規模での計測回数。
const INITIAL_BUDGET_MS = 100;
const TOPIC_COUNTS = [200, 500, 1000] as const;
const REPEATS = 5;
// A wall-clock median on a shared runner measures how busy the host is, not
// how fast the scan is: three release shards land on one machine, so the
// median inflates with the neighbours' load and the assertion stops being
// about this code. Assert the fastest sample instead — the run least
// contaminated by contention, and the closest thing to the intrinsic cost —
// and be honest about what the shared lane can check: not the budget —
// a host that busy cannot say whether 100ms is met — but an order of
// magnitude. A scan that has blown up still reddens the release; one that
// merely drifted is caught by the strict bound off shared runners, where
// the property this test is named for is actually asserted.
// That contention is the ECS pool's, so it gets its own switch. Both lane
// predicates take `env` so a case can pin every arm under a controlled
// environment instead of the ambient one: exactly one arm runs per CI job, and
// this PR's own `Test (ubuntu-latest)` job lands on the pool, so an arm whose
// whole failure mode is silently not matching would otherwise never execute
// anywhere.
//
// 日本語
// 共有ランナー上の実時間の中央値は、走査の速さではなくホストの混雑度を測ってしまう: 3 つの
// リリース用シャードが 1 台のマシンに載るので、中央値は隣のジョブの負荷で膨らみ、アサーションが
// このコードについてのものではなくなる。代わりに最速のサンプルをアサートする — 競合による汚染が
// 最も少なく、本来のコストに最も近い実行だ — そして共有レーンで何を確認できるかについて正直である
// こと: 予算そのものではなく — そこまで混雑したホストでは 100ms を満たすかどうか判断できない —
// 桁（オーダー）である。走査が爆発的に遅くなればリリースは赤くなる。単にじわじわ遅くなっただけなら、
// 共有でないランナー上の厳格な上限で検出され、このテスト名が示す性質はそこで実際にアサートされる。
// その競合は ECS プール特有のものなので、専用のスイッチを持たせる。両方のレーン判定関数は `env` を
// 受け取るので、テストケースは周囲の環境ではなく制御された環境で各分岐（arm）を固定できる: CI の
// ジョブごとに実行される分岐はちょうど 1 つで、この PR 自身の `Test (ubuntu-latest)` ジョブは
// プールに載るため、「黙って一致しない」ことだけが失敗モードであるような分岐は、そうしなければ
// どこでも一度も実行されないことになる。
// 【補足】isPoolLane: ランナー名が 'ecs-qwen-' で始まれば共有 ECS プール。
// `?.` はオプショナルチェーン（undefined なら呼び出さず undefined を返す）。`=== true` で undefined を false に揃える。
function isPoolLane(env: NodeJS.ProcessEnv): boolean {
  return env['RUNNER_NAME']?.startsWith('ecs-qwen-') === true;
}

// RUNNER_ENVIRONMENT is Actions' documented discriminator for the lane class
// ('github-hosted' | 'self-hosted') and is what this repo's other gates read;
// the RUNNER_NAME display-name prefix stays beside it rather than being
// load-bearing alone, because GitHub calls that string non-unique.
// （RUNNER_ENVIRONMENT はレーン種別（'github-hosted' | 'self-hosted'）を区別するための GitHub Actions の
// 公式な変数であり、このリポジトリの他のゲートも読んでいる。RUNNER_NAME の表示名の接頭辞はその横に
// 併用として残すが、それ単独には依存しない。GitHub はその文字列を一意でないとしているため。）
function isHostedLane(env: NodeJS.ProcessEnv): boolean {
  return (
    env['RUNNER_ENVIRONMENT'] === 'github-hosted' ||
    env['RUNNER_NAME']?.startsWith('GitHub Actions') === true
  );
}

// The autofix verification gate launches vitest through an env -i allowlist
// that keeps CI=true but strips RUNNER_NAME and RUNNER_ENVIRONMENT
// (qwen-autofix.yml), so the child looks identical whether it landed on the
// self-hosted pool host — shared with up to 20 sibling autofix jobs — or on
// the workflow's ubuntu-latest fallback. Read as a developer machine, that
// shared host would face the strict bound it cannot meet: the 1000-topic
// cold best-of-5 measured 140-149ms there against the 125ms ceiling, which
// is contention, not a scan regression. CI set with both markers absent is
// exactly that child, so it takes the hosted lane's shared multiplier; a
// lane whose markers survived takes its own arm: `ecs-qwen-*` the pool's
// 10x, a github-hosted fallback the 3.4x multiplier, and a marked non-pool
// self-hosted lane (`ecs-agent-*`, `ecs-update-hk-*`, `ecs-win`) the
// strict bound.
//
// 日本語
// autofix の検証ゲートは `env -i` の許可リスト経由で vitest を起動する。これは CI=true は残すが
// RUNNER_NAME と RUNNER_ENVIRONMENT を剥がす（qwen-autofix.yml）。そのため子プロセスからは、
// セルフホストのプール（最大 20 の兄弟 autofix ジョブと共有）に載ったのか、ワークフローの
// ubuntu-latest フォールバックに載ったのか、区別がつかない。開発者マシンとして扱うと、その共有ホストは
// 満たせない厳格な上限に直面する: そこで 1000 トピックのコールド 5 回中最速は 125ms の上限に対し
// 140〜149ms と計測されたが、これは競合であって走査の劣化ではない。CI が設定され両方のマーカーが
// 無い状態はまさにその子プロセスなので、ホスト型レーンと同じ共有用の倍率を適用する。マーカーが
// 残っているレーンはそれぞれの分岐に従う: `ecs-qwen-*` はプールの 10 倍、GitHub ホストの
// フォールバックは 3.4 倍、マーカー付きでプール以外のセルフホスト（`ecs-agent-*`、`ecs-update-hk-*`、
// `ecs-win`）は厳格な上限。
function isMarkerlessCiLane(env: NodeJS.ProcessEnv): boolean {
  return (
    env['CI'] === 'true' &&
    env['RUNNER_NAME'] === undefined &&
    env['RUNNER_ENVIRONMENT'] === undefined
  );
}

// 【補足】実行中の環境のレーン判定結果。FAST_RESULT_CEILING_MS はウォームキャッシュ時の上限で、
// プールなら予算の 10 倍（1000ms）、それ以外は予算の半分（50ms）。
const POOL_CI = isPoolLane(process.env);
const HOSTED_CI = isHostedLane(process.env);
const FAST_RESULT_CEILING_MS = POOL_CI
  ? INITIAL_BUDGET_MS * 10
  : INITIAL_BUDGET_MS / 2;
// The cold scan is what the initial-turn budget actually has to cover, so the
// smaller corpi face the budget itself. The 1000-topic row sits just over it
// even at one YAML parse per file (~104ms measured) — the budget was sized for
// the warm path — so its ceiling is the measured cost with ~20% slack, which
// still reddens if the frontmatter rescue's second CST parse returns (~+48%
// at 1000 files). On the pool every row instead faces an order-of-magnitude
// bound, keyed off the same `ecs-qwen-` prefix ci.yml uses for
// QWEN_SKIP_LATENCY_BUDGETS, so routing through expectWithinLatencyBudget's
// poolMultiplier would stack a second 10x.
//
// A GitHub-hosted lane is one lane class, not one slow row. Across hosted
// `Test (ubuntu-latest)` jobs the 1000-topic best-of-5 spans 128-227ms on four
// runners, and the smaller corpi breached the strict 100ms bound at 110-177ms
// on eight jobs — five of those on all three vitest attempts, which `--retry`
// cannot rescue. So every cold row moves off the strict bound here, sized by
// this file's own ~20% slack convention rather than the pool's multiple: the
// multiplier leaves ~1.2x headroom over the worst sample seen on the slowest
// row. The first sizing, 2.2x (275ms vs a 227ms sample), stopped holding:
// 12 of 96 hosted jobs from 15-17 October 2026 failed the 1000-topic row on
// all three vitest attempts, with best-of-5 samples of 276-346ms, while no
// job failed on the 200/500-topic rows at 220ms. 3.4x puts that row at 425ms,
// ~1.2x over the 346ms worst, and the smaller rows at 340ms. The pool's 10x
// would still swallow the reparse regression at 1250ms.
// What a wall-clock ceiling cannot do is promise that regression reddens
// fleet-wide: 425ms only catches the +48% reparse where the 1000-topic
// baseline exceeds 425/1.48 ≈ 287ms, so only the slowest hosted runners see
// it. It stays reliably asserted on the strict lanes — developer machines and
// marked self-hosted runners — which is where this file's header says the
// number means something. The warm-cache gate is
// untouched — hosted jobs measured green under it (run 36640349705:
// `recall-scan-latency.test.ts (2 tests | 1 failed)`).
//
// 日本語
// 初回ターンの予算が実際にカバーしなければならないのはコールド走査なので、小さめのコーパスは
// 予算そのものを上限とする。1000 トピックの行は、ファイルあたり YAML パース 1 回でも予算を少し
// 超える（計測で約 104ms）— 予算はウォーム経路を想定して決めたものだ — ので、その上限は計測コストに
// 約 20% の余裕を足した値とする。それでも、フロントマター救済処理の 2 回目の CST パースが復活すれば
// （1000 ファイルで約 +48%）赤くなる。プール上では代わりに全行が桁レベルの上限に直面する。判定は
// ci.yml が QWEN_SKIP_LATENCY_BUDGETS に使うのと同じ `ecs-qwen-` 接頭辞に基づくので、
// expectWithinLatencyBudget の poolMultiplier を経由すると 10 倍がもう一度重なってしまう。
//
// GitHub ホスト型のレーンは「遅い 1 行」ではなく 1 つのレーン種別である。ホスト型の
// `Test (ubuntu-latest)` ジョブ全体で、1000 トピックの 5 回中最速は 4 台のランナーで 128〜227ms に
// ばらつき、小さめのコーパスも 8 ジョブで厳格な 100ms の上限を 110〜177ms で超えた — うち 5 つは
// vitest の 3 回の試行すべてで失敗しており、`--retry` では救えない。そこでここでは全コールド行を
// 厳格な上限から外し、プールの倍率ではなくこのファイル自身の約 20% 余裕の慣例で大きさを決める:
// 倍率は、最も遅い行で観測された最悪サンプルに対して約 1.2 倍の余裕を残す。最初の設定 2.2 倍
// （275ms 対 227ms のサンプル）は維持できなくなった: 2026 年 10 月 15〜17 日のホスト型ジョブ 96 件中
// 12 件が、1000 トピック行で vitest の 3 回の試行すべてに失敗し、5 回中最速は 276〜346ms だった。
// 一方 220ms の 200/500 トピック行で失敗したジョブは無かった。3.4 倍ならその行は 425ms で最悪の
// 346ms に対し約 1.2 倍、小さい行は 340ms になる。プールの 10 倍では 1250ms となり、再パースによる
// 劣化も飲み込んでしまう。
// 実時間の上限にできないのは、その劣化がフリート全体で赤くなると約束することだ: 425ms で +48% の
// 再パースを捉えられるのは、1000 トピックの基準値が 425/1.48 ≈ 287ms を超える場合だけなので、
// それが見えるのは最も遅いホスト型ランナーだけである。確実にアサートされるのは厳格なレーン —
// 開発者マシンとマーカー付きセルフホストランナー — であり、このファイルの冒頭で述べたとおり、
// 数値が意味を持つのはそこである。ウォームキャッシュのゲートは変更していない — ホスト型ジョブは
// それで緑だった（run 36640349705: `recall-scan-latency.test.ts (2 tests | 1 failed)`）。
const HOSTED_COLD_SCAN_MULTIPLIER = 3.4;

/** Ceiling for one cold-scan row on the lane `env` describes. （`env` が表すレーンにおける、コールド走査 1 行分の上限） */
// 【補足】基準: 1000 件以上は 125ms、それ未満は 100ms。プールは ×10、ホスト型・マーカー無し CI は ×3.4、
// それ以外（開発者マシン・マーカー付きセルフホスト）は基準のまま。判定順はプールが最優先。
function coldScanCeilingMs(
  topicCount: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const bound =
    topicCount >= 1000 ? INITIAL_BUDGET_MS * 1.25 : INITIAL_BUDGET_MS;
  if (isPoolLane(env)) {
    return bound * 10;
  }
  return isHostedLane(env) || isMarkerlessCiLane(env)
    ? bound * HOSTED_COLD_SCAN_MULTIPLIER
    : bound;
}

/**
 * The detected lane class, for assertion messages only.
 *
 * `packages/core/vitest.config.ts` sets `silent: true` and core's test scripts
 * are bare `vitest run`, so both console tables below — which this file's
 * header calls the artifact worth reading — are discarded in CI. The lane has
 * to ride along in the assertion message, or a red gate reports a bare number
 * with no way to tell which classifier arm fired (or failed to).
 *
 * 日本語
 * 判定されたレーン種別。アサーションのメッセージ専用。
 *
 * `packages/core/vitest.config.ts` は `silent: true` を設定しており、core のテストスクリプトは
 * 素の `vitest run` なので、下の 2 つの console の表 — このファイルの冒頭で「読む価値がある成果物」
 * と呼んだもの — は CI では捨てられる。レーンはアサーションのメッセージに同乗させる必要がある。
 * さもないと赤くなったゲートは数値だけを報告し、どの判定分岐が発火した（あるいは発火し損ねた）のか
 * 知る手段がなくなる。
 */
function laneLabel(): string {
  return `env=${process.env['RUNNER_ENVIRONMENT'] ?? 'unset'} runner=${
    process.env['RUNNER_NAME'] ?? 'unset'
  } ci=${process.env['CI'] ?? 'unset'}`;
}

/**
 * Assert a measured duration against its ceiling, naming the lane and both
 * numbers when it fails.
 *
 * The tables above are what a human reads locally; this message is what
 * survives CI, where `silent: true` discards them. `vitest/valid-expect`
 * defaults to one argument, so the message needs a local disable.
 *
 * 日本語
 * 計測した時間を上限と比較してアサートし、失敗時にはレーンと両方の数値を示す。
 *
 * 上の表は人がローカルで読むものであり、このメッセージは `silent: true` が表を捨てる CI でも
 * 残るものである。`vitest/valid-expect` は既定で引数 1 つを想定しているので、メッセージを渡すには
 * その場限りの lint 無効化が必要になる。
 */
function expectWithinCeiling(
  actualMs: number,
  ceilingMs: number,
  context: string,
): void {
  const message = `${context} actual=${actualMs.toFixed(1)}ms ceiling=${ceilingMs}ms`;
  // eslint-disable-next-line vitest/valid-expect -- the message argument is the point
  expect(actualMs, message).toBeLessThan(ceilingMs);
}

// 【補足】テスト全体で共有する状態: 一時ディレクトリ、トピック数ごとのプロジェクトルート、
// プロジェクトごとのセッション相当の文書キャッシュ（Map: パス → 解析済み文書）。
let tempDir: string;
const projectRootByCount = new Map<number, string>();
const documentCacheByProject = new Map<string, AutoMemoryDocumentCache>();

// 【補足】topicCount 件のトピックファイル（reference/topic-NNNN.md）を持つメモリツリーを作る。
// 最後の 1 件だけに検索語 SCANBENCH を含め、Promise.all で並列に書き込む。
async function buildMemoryTree(topicCount: number): Promise<string> {
  const projectRoot = path.join(tempDir, `project-${topicCount}`);
  await fs.mkdir(projectRoot, { recursive: true });
  await ensureAutoMemoryScaffold(
    projectRoot,
    new Date('2026-04-01T00:00:00.000Z'),
  );

  const referenceDir = path.dirname(
    getAutoMemoryFilePath(projectRoot, 'reference/topic-0000.md'),
  );
  await fs.mkdir(referenceDir, { recursive: true });

  // Bodies are sized like real notes rather than one-liners: the scan reads
  // and parses whole files, so a corpus of stubs would understate the cost.
  // （本文は 1 行だけでなく実際のメモ程度の大きさにする: 走査はファイル全体を読んでパースするので、
  // 中身の無いファイルのコーパスではコストを過小評価してしまう。）
  const filler = 'Historical note about an unrelated subsystem. '.repeat(20);
  await Promise.all(
    Array.from({ length: topicCount }, (_, index) =>
      fs.writeFile(
        path.join(referenceDir, `topic-${String(index).padStart(4, '0')}.md`),
        [
          '---',
          'type: reference',
          `name: Topic ${index}`,
          `description: Reference note number ${index} about deployment history`,
          '---',
          '',
          filler,
          index === topicCount - 1 ? 'The saved codeword is SCANBENCH.' : '',
          '',
        ].join('\n'),
        'utf-8',
      ),
    ),
  );

  return projectRoot;
}

/** Wall-clock ms from the recall call until the fast result is published. （リコール呼び出しから fast 結果が公開されるまでの実時間（ms）） */
// 【補足】onFastResult が呼ばれた瞬間の経過時間を記録し、リコール全体の完了を待ってから返す。
// コールバックが呼ばれなければ NaN のまま返り、呼び出し側の Number.isFinite チェックで検出される。
async function measureTimeToFastResultMs(
  projectRoot: string,
  documentCache?: AutoMemoryDocumentCache,
): Promise<number> {
  let elapsed = Number.NaN;
  const startedAt = performance.now();
  const recall = resolveRelevantAutoMemoryPromptForQuery(
    projectRoot,
    'what is the saved scanbench codeword for deployment',
    {
      config: {
        getSessionId: () => 'session-scan-bench',
        getModel: () => 'qwen3-coder-plus',
        // No trust answer now reads as untrusted (empty project universe in
        // local-memory mode); production callers always pass a real Config.
        // （信頼の回答が無いと、現在は「信頼されていない」と解釈される（ローカルメモリモードでは
        // プロジェクトの対象が空になる）。本番の呼び出し元は常に本物の Config を渡す。）
        isTrustedFolder: () => true,
      } as Config,
      documentCache,
      onFastResult: () => {
        elapsed = performance.now() - startedAt;
      },
    },
  );

  // Let the pending recall settle so it does not leak into the next sample.
  // （保留中のリコールを完了させ、次のサンプルに影響が漏れないようにする。）
  await recall;
  return elapsed;
}

/** The per-project session-like cache, created on first use. （プロジェクトごとのセッション相当のキャッシュ。初回使用時に作成） */
function sessionCacheFor(projectRoot: string): AutoMemoryDocumentCache {
  let documentCache = documentCacheByProject.get(projectRoot);
  if (!documentCache) {
    documentCache = new Map();
    documentCacheByProject.set(projectRoot, documentCache);
  }
  return documentCache;
}

describe('coldScanCeilingMs lane arms', () => {
  // One arm runs per CI job, and this PR's own `Test (ubuntu-latest)` job lands
  // on the pool, so without these cases the hosted arm never executes anywhere:
  // dropping a disjunct, or putting `topicCount >= 1000` back, would
  // redden fork PRs again with nothing failing at the edit. `env` is
  // passed rather than stubbed, so no case here can leak a lane into the
  // timing tests below.
  //
  // 日本語
  // CI のジョブごとに実行される分岐は 1 つで、この PR 自身の `Test (ubuntu-latest)` ジョブは
  // プールに載る。そのためこれらのケースが無いと、ホスト型の分岐はどこでも一度も実行されない:
  // 論理和の項を 1 つ落としたり、`topicCount >= 1000` を元に戻したりすると、編集時には何も
  // 失敗しないままフォークからの PR を再び赤くしてしまう。`env` はスタブではなく引数で渡すので、
  // ここのどのケースも下の計測テストにレーンを漏らすことはない。
  // 【補足】各行は「レーン名・環境変数・200/500 件の上限・1000 件の上限」の期待値表。
  const arms: Array<{
    lane: string;
    env: NodeJS.ProcessEnv;
    /** Ceiling for the 200- and 500-topic cold rows. （200 / 500 トピックのコールド行の上限） */
    small: number;
    /** Ceiling for the 1000-topic cold row. （1000 トピックのコールド行の上限） */
    large: number;
  }> = [
    {
      lane: 'ecs pool (parity name)',
      env: { RUNNER_NAME: 'ecs-qwen-parity' },
      small: 1000,
      large: 1250,
    },
    {
      lane: 'ecs pool (numbered name)',
      env: { RUNNER_NAME: 'ecs-qwen-hk1-01' },
      small: 1000,
      large: 1250,
    },
    {
      lane: 'GitHub-hosted (RUNNER_ENVIRONMENT)',
      env: { RUNNER_ENVIRONMENT: 'github-hosted' },
      small: 340,
      large: 425,
    },
    {
      lane: 'GitHub-hosted (RUNNER_NAME prefix)',
      env: { RUNNER_NAME: 'GitHub Actions 1000544680' },
      small: 340,
      large: 425,
    },
    {
      lane: 'markerless CI (autofix gate env -i child)',
      env: { CI: 'true' },
      small: 340,
      large: 425,
    },
    {
      // Exactly one marker present: not the env -i child either. With the
      // next row this pins each marker conjunct of the markerless check —
      // dropping one must relax nothing.
      // （マーカーがちょうど 1 つある: これも env -i の子プロセスではない。次の行と合わせて、
      // マーカー無し判定の各 AND 条件を固定する — どれか 1 つを落としても何も緩んではならない。）
      lane: 'CI with one runner marker',
      env: { CI: 'true', RUNNER_ENVIRONMENT: 'self-hosted' },
      small: 100,
      large: 125,
    },
    {
      lane: 'CI with only a runner name',
      env: { CI: 'true', RUNNER_NAME: 'corp-runner-1' },
      small: 100,
      large: 125,
    },
    {
      // CI=false is not CI: pins the `=== 'true'` comparison against a
      // widening to `!== undefined`.
      // （CI=false は CI ではない: `=== 'true'` の比較が `!== undefined` に広げられないよう固定する。）
      lane: 'CI set to false, no markers',
      env: { CI: 'false' },
      small: 100,
      large: 125,
    },
    {
      // Both runner markers present: not the gate child, so the strict
      // bound. A markerless check broad enough to swallow a marked lane
      // reddens this row — the pool row below stays green there, because
      // the pool arm answers before the markerless check.
      // （ランナーのマーカーが両方ある: ゲートの子プロセスではないので厳格な上限。マーカー付きの
      // レーンまで飲み込むほど広いマーカー無し判定だとこの行が赤くなる — 一方、下のプールの行は
      // そこでも緑のまま。プールの分岐がマーカー無し判定より先に答えるためである。）
      lane: 'marked self-hosted CI',
      env: {
        CI: 'true',
        RUNNER_ENVIRONMENT: 'self-hosted',
        RUNNER_NAME: 'corp-runner-1',
      },
      small: 100,
      large: 125,
    },
    {
      // CI set beside the pool marker: the pool arm answers before the
      // markerless check, so deleting the pool arm reddens this row.
      // （プールのマーカーの横に CI も設定されている: プールの分岐がマーカー無し判定より先に答えるので、
      // プールの分岐を削除するとこの行が赤くなる。）
      lane: 'ecs pool with CI set',
      env: { RUNNER_NAME: 'ecs-qwen-parity', CI: 'true' },
      small: 1000,
      large: 1250,
    },
    {
      lane: 'strict (both unset)',
      env: {},
      small: 100,
      large: 125,
    },
  ];

  // 【補足】it.each にオブジェクト配列を渡すと、テスト名の `$lane` が各要素の lane プロパティで置換される。
  it.each(arms)('pins the $lane ceilings', ({ env, small, large }) => {
    // toBeCloseTo rather than toBe: with a multiplier such as 2.2, 100 * 2.2 is
    // 220.00000000000003 in binary floating point, and what this case pins is
    // the multiplier, not rounding.
    // （toBe ではなく toBeCloseTo を使う: 2.2 のような倍率だと 100 * 2.2 は 2 進浮動小数点で
    // 220.00000000000003 になる。このケースで固定したいのは倍率であって丸めではない。）
    expect(coldScanCeilingMs(200, env)).toBeCloseTo(small, 6);
    expect(coldScanCeilingMs(500, env)).toBeCloseTo(small, 6);
    expect(coldScanCeilingMs(1000, env)).toBeCloseTo(large, 6);
  });
});

describe('auto-memory recall scan latency', () => {
  // 【補足】beforeAll で 3 規模のメモリツリーを 1 回だけ作り（第 2 引数 120_000 はタイムアウト ms）、
  // afterAll でまとめて削除する。ツリー作成は重いので各テストで作り直さない。
  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'recall-scan-bench-'));
    // The selector stands in for the network round trip: it must not settle
    // before the fast callback, or the measurement would race it. Returning
    // an empty selection keeps recall finishing promptly after that.
    // （セレクターはネットワーク往復の代役: fast コールバックより先に確定してはならない。さもないと
    // 計測がそれと競合してしまう。空の選択を返すことで、その後リコールが速やかに終わるようにする。）
    vi.mocked(selectRelevantAutoMemoryDocumentsByModel).mockResolvedValue([]);
    for (const topicCount of TOPIC_COUNTS) {
      projectRootByCount.set(topicCount, await buildMemoryTree(topicCount));
    }
  }, 120_000);

  afterAll(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】ウォームキャッシュ（2 回目以降のターン相当）で fast 結果が予算内に出ることを検証する。
  // 最初に 1 回走査してキャッシュを埋め、その後 REPEATS 回計測して最速・中央値・最悪を表にする。
  // アサートするのは最小規模（200 件）の行のみ。
  it('publishes the warm-cache fast result inside the turn budget', async () => {
    const rows: Array<[number, number, number, number]> = [];

    for (const topicCount of TOPIC_COUNTS) {
      const projectRoot = projectRootByCount.get(topicCount)!;
      // Populate the session-like document cache before steady-state samples.
      // （定常状態のサンプルを取る前に、セッション相当の文書キャッシュを埋める。）
      await measureTimeToFastResultMs(
        projectRoot,
        sessionCacheFor(projectRoot),
      );

      const samples: number[] = [];
      for (let i = 0; i < REPEATS; i += 1) {
        samples.push(
          await measureTimeToFastResultMs(
            projectRoot,
            sessionCacheFor(projectRoot),
          ),
        );
      }
      samples.sort((a, b) => a - b);
      const best = samples[0];
      const median = samples[Math.floor(samples.length / 2)];
      const worst = samples[samples.length - 1];
      rows.push([topicCount, best, median, worst]);

      expect(Number.isFinite(median)).toBe(true);
    }

    const [smallest] = rows;
    // The ordinary case must leave the rest of the budget to spare. On the
    // pool only the best sample survives contention, so the loose bound checks
    // it; everywhere else — including hosted lanes, which measured green here —
    // the median faces the strict ceiling. The table is what carries the
    // detail, and the assertion message carries the lane.
    // （通常のケースでは予算の残りを十分に残さなければならない。プール上では競合を生き残るのは
    // 最速サンプルだけなので、緩い上限でそれを確認する。それ以外 — ここで緑だったホスト型レーンも
    // 含む — では中央値が厳格な上限に直面する。詳細を伝えるのは表で、レーンを伝えるのは
    // アサーションのメッセージである。）
    // 【補足】smallest[POOL_CI ? 1 : 2] は行タプル [件数, 最速, 中央値, 最悪] の添字で、プールなら最速、それ以外は中央値。
    expect(smallest[0]).toBe(TOPIC_COUNTS[0]);
    expectWithinCeiling(
      smallest[POOL_CI ? 1 : 2],
      FAST_RESULT_CEILING_MS,
      `warm scan topics=${TOPIC_COUNTS[0]} ${laneLabel()} pool=${POOL_CI} ` +
        `hosted=${HOSTED_CI} statistic=${POOL_CI ? 'best' : 'median'}`,
    );

    console.log(
      [
        '',
        'Warm-cache scan — time from recall start to fast result (single project scope)',
        `turn wait ceiling: ${INITIAL_BUDGET_MS} ms`,
        '',
        `| topics | best of ${REPEATS} | median | worst of ${REPEATS} | share of budget | fast result inside budget? |`,
        '| --- | --- | --- | --- | --- | --- |',
        ...rows.map(
          ([topicCount, best, median, worst]) =>
            `| ${topicCount} | ${best.toFixed(1)} ms | ${median.toFixed(1)} ms | ${worst.toFixed(1)} ms | ${((median / INITIAL_BUDGET_MS) * 100).toFixed(1)}% | ${worst < INITIAL_BUDGET_MS ? 'yes' : 'no'} |`,
        ),
        '',
        'These samples reuse the in-process document cache and represent later',
        'recalls in the same session. They do not measure the cold first scan.',
        '',
        'Where a row reads "no", the turn spends the whole budget and still',
        'delivers nothing, which is worse than the zero-wait behaviour this',
        'branch replaced. That is why the wait ends on the fast result rather',
        'than always running to the ceiling: it removes the cost for every tree',
        'small enough to scan in time, and bounds it for the rest.',
      ].join('\n'),
    );
  }, 120_000);

  // 【補足】キャッシュ無し（セッション最初のターン相当）で、全規模の fast 結果が
  // レーン別の上限（coldScanCeilingMs）内に出ることを、最速サンプルで検証する。
  it('publishes the cold-scan fast result inside the initial budget', async () => {
    // No documentCache: the first turn of a session scans with an empty one,
    // so this is the sample the initial-turn budget actually has to cover.
    // （documentCache 無し: セッションの最初のターンは空のキャッシュで走査するので、これこそ
    // 初回ターンの予算が実際にカバーしなければならないサンプルである。）
    const rows: Array<[number, number, number, number]> = [];

    for (const topicCount of TOPIC_COUNTS) {
      const projectRoot = projectRootByCount.get(topicCount)!;

      const samples: number[] = [];
      for (let i = 0; i < REPEATS; i += 1) {
        samples.push(await measureTimeToFastResultMs(projectRoot));
      }
      samples.sort((a, b) => a - b);
      const best = samples[0];
      const median = samples[Math.floor(samples.length / 2)];
      const worst = samples[samples.length - 1];
      rows.push([topicCount, best, median, worst]);

      expect(Number.isFinite(median)).toBe(true);
      // If the cold scan alone exceeds the budget, the turn pays the whole
      // wait and still delivers nothing — strictly worse than delivering
      // without waiting. Every documented corpus size must fit. The
      // assertion faces the best sample: the one least contaminated by
      // contention when the suite shares a machine.
      // （コールド走査だけで予算を超えると、そのターンは待ち時間を丸ごと払った上で何も配信しない
      // — 待たずに配信するより明確に悪い。文書化されたすべてのコーパス規模が収まらなければならない。
      // アサーションは最速サンプルに対して行う: テストスイートがマシンを共有するとき、競合による
      // 汚染が最も少ないサンプルだからだ。）
      expectWithinCeiling(
        best,
        coldScanCeilingMs(topicCount),
        `cold scan topics=${topicCount} ${laneLabel()} pool=${POOL_CI} ` +
          `hosted=${HOSTED_CI}`,
      );
    }

    console.log(
      [
        '',
        'Cold-cache scan — time from recall start to fast result (single project scope)',
        `initial budget: ${INITIAL_BUDGET_MS} ms`,
        '',
        `| topics | best of ${REPEATS} | median | worst of ${REPEATS} | share of budget | fast result inside budget? |`,
        '| --- | --- | --- | --- | --- | --- |',
        ...rows.map(
          ([topicCount, best, median, worst]) =>
            `| ${topicCount} | ${best.toFixed(1)} ms | ${median.toFixed(1)} ms | ${worst.toFixed(1)} ms | ${((median / INITIAL_BUDGET_MS) * 100).toFixed(1)}% | ${median < INITIAL_BUDGET_MS ? 'yes' : 'no'} |`,
        ),
        '',
        'These samples pass no document cache: the first turn of a session',
        'reads and parses every topic file. The fast result is only available',
        'once this scan completes, so this is the real precondition for the',
        'fast path delivering anything on the turn that needs it most.',
      ].join('\n'),
    );
  }, 120_000);
});
