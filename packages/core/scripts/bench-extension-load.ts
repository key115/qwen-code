/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Micro-benchmark for the extension cold-load path
 * (`ExtensionManager.refreshCacheWithSnapshot`).
 *
 * Builds a throwaway fixture under the system temp dir (100 extensions x 40
 * skills / 10 commands / 5 agents) and refreshes the cache N times against
 * it. Both the extensions dir and the extension store live inside the
 * fixture root, so a run never touches the real `~/.qwen` state; the whole
 * root is removed afterwards.
 *
 * Each sample is validated against the fixture constants before it is
 * accepted — a truncated load (e.g. under a low file-descriptor limit)
 * aborts the run instead of recording a faster median. `--baseline`
 * persists the workload dimensions alongside the timings, and a later run
 * whose fixture no longer matches refuses to compare.
 *
 * `--manifest-only` benchmarks `refreshCatalogSnapshot` against the same
 * fixture: only manifest headers load, no skills / commands / agents scans
 * (the `GET /extensions` catalog path). Baselines record which mode ran, so
 * a manifest-only run never compares against a full-load baseline.
 *
 * Usage:
 *   npx tsx packages/core/scripts/bench-extension-load.ts [--manifest-only] [--baseline] [--runs 10]
 *
 * `--baseline` stores the result in .qwen/bench-baseline.json at the repo
 * root; a later run without the flag loads that file (if present) and
 * prints the delta.
 *
 * 日本語
 * 拡張機能（extension）のコールドロード経路
 * （`ExtensionManager.refreshCacheWithSnapshot`）を測るマイクロベンチマーク。
 *
 * システムの一時ディレクトリに使い捨てのフィクスチャ（拡張 100 個 × スキル 40 / コマンド 10 /
 * エージェント 5）を作り、それに対してキャッシュの再読み込みを N 回行う。拡張ディレクトリと
 * 拡張ストアはどちらもフィクスチャのルート内に置くので、実行が本物の `~/.qwen` の状態に触れることはない。
 * 終了後にルートごと削除する。
 *
 * 各サンプルは採用前にフィクスチャの定数と照合する。読み込みが途中で切れた場合
 * （例: ファイルディスクリプタ上限が低い環境）は、速い中央値を記録してしまう代わりに実行を中断する。
 * `--baseline` はタイミングと一緒にワークロードの規模も保存し、後の実行でフィクスチャが
 * 一致しなければ比較を拒否する。
 *
 * `--manifest-only` は同じフィクスチャに対して `refreshCatalogSnapshot` を測る。読み込むのは
 * マニフェストのヘッダーだけで、スキル / コマンド / エージェントの走査は行わない
 * （`GET /extensions` のカタログ経路）。ベースラインには実行モードも記録されるので、
 * manifest-only の結果がフルロードのベースラインと比較されることはない。
 *
 * 使い方: 上記の Usage を参照（--runs の既定値は 10）。
 *
 * `--baseline` を付けると結果をリポジトリルートの .qwen/bench-baseline.json に保存する。
 * フラグなしの後の実行はそのファイルがあれば読み込み、差分（delta）を表示する。
 *
 * 【補足】処理の流れ（main()）:
 *   1. 引数を解析（--baseline / --manifest-only / --runs N）。
 *   2. createFixture() で一時ディレクトリに大量のダミー拡張を生成。
 *   3. runOnce() を N 回呼び、毎回新しい ExtensionManager で読み込み時間を計測・件数を検証。
 *   4. finally で一時ディレクトリを削除（失敗時も必ず片付ける）。
 *   5. 中央値・p90・最小・最大を表示し、ベースラインの保存または比較を行う。
 * テスト（vitest）ではなく、性能改善の前後比較のために手動で実行するスクリプト。
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  ExtensionManager,
  type Extension,
} from '../src/extension/extensionManager.js';
import { ExtensionStore } from '../src/extension/extension-store.js';

// 【補足】フィクスチャの規模。EXPECTED_* は読み込み結果の検証（途中切れ検出）に使う期待値。
const EXTENSION_COUNT = 100;
const SKILLS_PER_EXTENSION = 40;
const COMMANDS_PER_EXTENSION = 10;
const AGENTS_PER_EXTENSION = 5;
const EXPECTED_EXTENSIONS = EXTENSION_COUNT;
const EXPECTED_SKILLS = EXTENSION_COUNT * SKILLS_PER_EXTENSION;

// import.meta.url is packages/core/scripts/bench-extension-load.ts, so four
// dirname hops land on the repo root (scripts -> core -> packages -> repo).
// import.meta.url は packages/core/scripts/bench-extension-load.ts を指すので、
// 親ディレクトリへ 4 回たどるとリポジトリルートに着く（ファイル→scripts→core→packages→repo）。
const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const BASELINE_PATH = path.join(REPO_ROOT, '.qwen', 'bench-baseline.json');

// 【補足】RunResult は今回の計測結果、BaselineFile は保存するベースライン（RunResult + 日時）。
// mode の型 'full' | 'manifest-only' は文字列リテラルのユニオン型（Java の enum に近い使い方）。
interface RunResult {
  medianMs: number;
  p90Ms: number;
  minMs: number;
  maxMs: number;
  runs: number;
  extensionCount: number;
  skillCount: number;
  mode: 'full' | 'manifest-only';
}

interface BaselineFile {
  date: string;
  medianMs: number;
  p90Ms: number;
  minMs: number;
  maxMs: number;
  runs: number;
  extensionCount: number;
  skillCount: number;
  mode: 'full' | 'manifest-only';
}

// 【補足】一時ディレクトリ（qwen-bench-ext-XXXX）の下に extensions/bench-ext-<e>/ を作り、
// それぞれに qwen-extension.json（マニフェスト）、skills/skill-<s>/SKILL.md、
// commands/command-<c>.md、agents/agent-<a>.md を書き出す。戻り値はフィクスチャのルート。
function createFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-bench-ext-'));
  const extensionsDir = path.join(root, 'extensions');
  fs.mkdirSync(extensionsDir, { recursive: true });

  for (let e = 0; e < EXTENSION_COUNT; e += 1) {
    const extDir = path.join(extensionsDir, `bench-ext-${e}`);
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'qwen-extension.json'),
      JSON.stringify({ name: `bench-ext-${e}`, version: '1.0.0' }),
    );

    const skillsDir = path.join(extDir, 'skills');
    for (let s = 0; s < SKILLS_PER_EXTENSION; s += 1) {
      const skillDir = path.join(skillsDir, `skill-${s}`);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        [
          '---',
          `name: skill-${s}`,
          'description: Benchmark skill with a reasonably detailed description string.',
          '---',
          `# Skill ${s}`,
          '',
          'Body paragraph repeated to give the parser a realistic file size.',
          'Lorem ipsum dolor sit amet, consectetur adipiscing elit.',
        ].join('\n'),
      );
    }

    const commandsDir = path.join(extDir, 'commands');
    fs.mkdirSync(commandsDir, { recursive: true });
    for (let c = 0; c < COMMANDS_PER_EXTENSION; c += 1) {
      fs.writeFileSync(
        path.join(commandsDir, `command-${c}.md`),
        `---\ndescription: Command ${c}\n---\nCommand body`,
      );
    }

    const agentsDir = path.join(extDir, 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    for (let a = 0; a < AGENTS_PER_EXTENSION; a += 1) {
      fs.writeFileSync(
        path.join(agentsDir, `agent-${a}.md`),
        [
          '---',
          `name: agent-${a}`,
          'description: Benchmark agent.',
          '---',
          'Agent prompt body long enough for the validator.',
        ].join('\n'),
      );
    }
  }
  return root;
}

// 【補足】昇順ソート済み配列から p パーセンタイル値を返す（最近傍順位法: nearest-rank）。
// 例: 10 件で p=90 なら ceil(9) - 1 = 8 番目（0 始まり）の値。末尾の `!` は
// 「undefined ではない」と TypeScript に伝える非 null アサーション（実行時チェックはしない）。
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return sorted[Math.max(0, index)]!;
}

// 【補足】1 回分の計測。毎回 ExtensionManager を新規作成するので、内部キャッシュが温まっていない
// 「コールドロード」の時間を測れる。mode によって測る API を切り替え、所要時間と読み込めた
// 拡張数・スキル数を返す（呼び出し側で期待値と照合する）。
async function runOnce(
  extensionsDir: string,
  mode: 'full' | 'manifest-only',
): Promise<{
  elapsedMs: number;
  extensionCount: number;
  skillCount: number;
}> {
  const manager = new ExtensionManager({
    workspaceDir: extensionsDir,
    isWorkspaceTrusted: true,
    extensionStore: new ExtensionStore({
      extensionsDir,
      // Keep the store inside the throwaway fixture root; the default would
      // be the real ~/.qwen/extension-store.
      // ストアも使い捨てのフィクスチャルート内に置く。既定値だと本物の ~/.qwen/extension-store になってしまう。
      storeDir: path.join(extensionsDir, '..', 'extension-store'),
    }),
  });
  const start = performance.now();
  let loaded: Extension[];
  if (mode === 'manifest-only') {
    loaded = (await manager.refreshCatalogSnapshot()).extensions;
  } else {
    await manager.refreshCacheWithSnapshot();
    loaded = manager.getLoadedExtensions();
  }
  const elapsedMs = performance.now() - start;
  return {
    elapsedMs,
    extensionCount: loaded.length,
    skillCount: loaded.reduce(
      (sum, extension) => sum + (extension.skills?.length ?? 0),
      0,
    ),
  };
}

// 【補足】`--runs N` の N を取り出す。指定なしなら 10、正の整数でなければ例外。
function parseRuns(args: string[]): number {
  const runsFlagIndex = args.indexOf('--runs');
  if (runsFlagIndex < 0) return 10;
  const parsed = Number(args[runsFlagIndex + 1]);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(
      `--runs must be a positive integer, got "${args[runsFlagIndex + 1]}"`,
    );
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isBaseline = args.includes('--baseline');
  const runs = parseRuns(args);
  const mode = args.includes('--manifest-only')
    ? ('manifest-only' as const)
    : ('full' as const);

  const fixtureRoot = createFixture();
  const extensionsDir = path.join(fixtureRoot, 'extensions');

  const samples: number[] = [];
  let extensionCount = 0;
  let skillCount = 0;
  try {
    for (let i = 0; i < runs; i += 1) {
      const result = await runOnce(extensionsDir, mode);
      // The manifest-only mode never loads skills, so its skill count is
      // expected to be zero; only the extension count is workload-validated.
      // manifest-only モードはスキルを読み込まないので、スキル数は 0 になるのが正しい。
      // そのモードでは拡張の数だけをワークロードとして検証する。
      if (
        result.extensionCount !== EXPECTED_EXTENSIONS ||
        (mode === 'full' && result.skillCount !== EXPECTED_SKILLS)
      ) {
        throw new Error(
          `run ${i}: loaded ${result.extensionCount}/${EXPECTED_EXTENSIONS} extensions, ` +
            `${result.skillCount}/${mode === 'full' ? EXPECTED_SKILLS : 0} skills — refusing to record a truncated sample`,
        );
      }
      samples.push(result.elapsedMs);
      extensionCount = result.extensionCount;
      skillCount = result.skillCount;
    }
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }

  const sorted = [...samples].sort((a, b) => a - b);
  const result: RunResult = {
    medianMs: percentile(sorted, 50),
    p90Ms: percentile(sorted, 90),
    minMs: sorted[0]!,
    maxMs: sorted[sorted.length - 1]!,
    runs,
    extensionCount,
    skillCount,
    mode,
  };

  console.log(`mode: ${result.mode}`);
  console.log(
    `fixture: ${result.extensionCount} extensions, ${result.skillCount} skills`,
  );
  console.log(`runs: ${result.runs}`);
  console.log(`median: ${result.medianMs.toFixed(1)} ms`);
  console.log(`p90:    ${result.p90Ms.toFixed(1)} ms`);
  console.log(`min:    ${result.minMs.toFixed(1)} ms`);
  console.log(`max:    ${result.maxMs.toFixed(1)} ms`);

  if (isBaseline) {
    fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
    const baseline: BaselineFile = {
      date: new Date().toISOString(),
      medianMs: result.medianMs,
      p90Ms: result.p90Ms,
      minMs: result.minMs,
      maxMs: result.maxMs,
      runs: result.runs,
      extensionCount: result.extensionCount,
      skillCount: result.skillCount,
      mode: result.mode,
    };
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2));
    console.log(
      `\nbaseline saved to ${path.relative(REPO_ROOT, BASELINE_PATH)}`,
    );
    return;
  }

  // 【補足】ベースラインがあれば比較する。モードや規模が違う場合は比較せず終了し、
  // 同じなら中央値の変化率（%）を表示する（正の値 = 遅くなった）。
  if (fs.existsSync(BASELINE_PATH)) {
    const baseline = JSON.parse(
      fs.readFileSync(BASELINE_PATH, 'utf-8'),
    ) as BaselineFile;
    console.log('\n--- vs baseline ---');
    console.log(`baseline date: ${baseline.date}`);
    if (
      baseline.mode !== result.mode ||
      baseline.extensionCount !== result.extensionCount ||
      baseline.skillCount !== result.skillCount
    ) {
      console.log(
        `workload changed (baseline: ${baseline.mode}, ${baseline.extensionCount} extensions / ${baseline.skillCount} skills), baseline not comparable`,
      );
      return;
    }
    const delta =
      ((result.medianMs - baseline.medianMs) / baseline.medianMs) * 100;
    console.log(
      `baseline median: ${baseline.medianMs.toFixed(1)} ms -> now: ${result.medianMs.toFixed(1)} ms (${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%)`,
    );
  } else {
    console.log(
      `\n(no baseline at ${path.relative(REPO_ROOT, BASELINE_PATH)}; run with --baseline to record one)`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
