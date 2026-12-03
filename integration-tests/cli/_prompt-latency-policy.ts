/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Prompt-latency probe policy for `qwen-serve-baseline.test.ts`: whether the
 * probe runs, and what the snapshot records when it does not. Both halves take
 * `env` explicitly so `_prompt-latency-policy.test.ts` can pin the decision
 * under a controlled environment instead of the ambient one.
 *
 * 日本語
 * `qwen-serve-baseline.test.ts` 用のプロンプト遅延（prompt latency）計測プローブの方針。
 * プローブを実行するかどうか、および実行しない場合にスナップショットへ何を記録するかを決める。
 * どちらの関数も `env` を明示的に受け取るので、`_prompt-latency-policy.test.ts` は
 * 実行環境の環境変数ではなく、制御された環境で判定を固定（検証）できる。
 */

// 【補足】このファイルの役割: integration-tests/cli/qwen-serve-baseline.test.ts（`qwen serve`
// デーモンの性能ベースライン計測）から import され、実モデルへの往復を伴う
// プロンプト遅延プローブを「実行するか／スキップするか」と「スキップ理由の文言」を返す。
// 判定は純粋関数（副作用なし・process.env を直接読まない）にしてあり、
// 単体テスト integration-tests/cli/_prompt-latency-policy.test.ts で網羅的に検証される。
// 【補足】判定に使う主な環境変数:
//   - QWEN_BASELINE_SKIP_PROMPT_LATENCY=1 … 明示的なスキップ（最優先）
//   - QWEN_BASELINE_ENABLE_PROMPT_LATENCY=1 … 強制実行（共有 self-hosted ランナー上でも実行）
//   - RUNNER_ENVIRONMENT=self-hosted … GitHub Actions のランナー種別（共有プール判定）
//   - 各種 *_API_KEY … 実モデルにアクセスできる資格情報（credential）があるか

// 【補足】資格情報として認識する環境変数名の一覧。どれか 1 つでも空でない値があれば
// 「実モデルにアクセス可能」とみなす。
const CREDENTIAL_ENV_KEYS = [
  'DASHSCOPE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'QWEN_API_KEY',
];

// QWEN_BASELINE_ENABLE_PROMPT_LATENCY=1 counts as credential-present: it is
// the force-run switch for auth that does not come from an env var.
// QWEN_BASELINE_ENABLE_PROMPT_LATENCY=1 は「資格情報あり」として数える。これは
// 環境変数以外から来る認証向けの強制実行スイッチだからである。
// 【補足】判定は次の 3 つの OR:
//   1. 強制実行スイッチが '1'
//   2. CREDENTIAL_ENV_KEYS のいずれかが空でない（Boolean('') は false なので空文字は不可）
//   3. QWEN_CUSTOM_API_KEY_ で始まる任意の環境変数が空でない（カスタムプロバイダー用）
// `NodeJS.ProcessEnv` は process.env の型で、値は string | undefined。
function hasCredential(env: NodeJS.ProcessEnv): boolean {
  return (
    env['QWEN_BASELINE_ENABLE_PROMPT_LATENCY'] === '1' ||
    CREDENTIAL_ENV_KEYS.some((key) => Boolean(env[key])) ||
    Object.entries(env).some(
      ([key, value]) =>
        key.startsWith('QWEN_CUSTOM_API_KEY_') && Boolean(value),
    )
  );
}

// 【補足】プロンプト遅延プローブをスキップすべきなら true を返す。
// qwen-serve-baseline.test.ts でプローブの実行可否（it.skipIf 相当）の判定に使われる。
// 判定（いずれかが真ならスキップ）:
//   1. 明示スキップフラグ QWEN_BASELINE_SKIP_PROMPT_LATENCY=1（強制実行より優先）
//   2. 強制実行でない、かつ共有 self-hosted ランナー上
//   3. 資格情報が無い（実モデルにアクセスできない）
export function shouldSkipPromptLatency(env: NodeJS.ProcessEnv): boolean {
  // The pool runners share one ECS host with ~30 concurrent jobs, so the
  // slowest of the probe's real model round-trips measures that contention
  // rather than the daemon: `promptP99MaxMs` becomes a coin flip, and every
  // one of vitest's attempts re-issues all the prompts inside the harness's
  // 10-minute budget. `integration-tests/vitest.config.ts` exempts the same
  // runners from the analogous pressure class. The dedicated macOS legs still
  // record the baseline, and QWEN_BASELINE_ENABLE_PROMPT_LATENCY=1 still
  // force-runs it there.
  //
  // 日本語
  // 共有プールのランナーは 1 台の ECS ホストを約 30 の並行ジョブで共有しているため、
  // プローブが行う実モデル往復のうち最も遅いものは、デーモンではなくその競合（contention）を
  // 測ってしまう。その結果 `promptP99MaxMs`（P99 の上限判定）は運任せになり、vitest の
  // 再試行のたびにハーネスの 10 分の予算内で全プロンプトを再送することになる。
  // `integration-tests/vitest.config.ts` も同じランナーを類似の負荷系テストから除外している。
  // 専用の macOS ジョブでは引き続きベースラインを記録し、そこでも
  // QWEN_BASELINE_ENABLE_PROMPT_LATENCY=1 で強制実行できる。
  return (
    env['QWEN_BASELINE_SKIP_PROMPT_LATENCY'] === '1' ||
    (env['QWEN_BASELINE_ENABLE_PROMPT_LATENCY'] !== '1' &&
      env['RUNNER_ENVIRONMENT'] === 'self-hosted') ||
    !hasCredential(env)
  );
}

// 【補足】スキップした場合に、スナップショット（性能レポート）へ記録する理由文を返す。
// shouldSkipPromptLatency() が true のときにだけ呼ばれる前提で、どの条件が
// 成立したかに応じた文言を返す。promptIterations は本来実行するはずだった
// プロンプト往復回数で、共有プールの理由文に埋め込まれる。
export function promptLatencySkipReason(
  env: NodeJS.ProcessEnv,
  promptIterations: number,
): string {
  // The credential is tested before the pool even though the predicate above
  // tests them the other way round: `hasCredential` counts ENABLE=1 as
  // present, so reaching the pool branch means the skip flag is unset and a
  // real credential exists — leaving the self-hosted disjunct as the only one
  // that can have fired.
  //
  // 日本語
  // 上の述語とは逆順に、共有プールより先に資格情報を判定している。`hasCredential` は
  // ENABLE=1 も「資格情報あり」と数えるため、共有プールの分岐に到達した時点で
  // スキップフラグは未設定かつ実際の資格情報が存在する、つまり成立し得たのは
  // self-hosted の条件だけ、ということになる。
  if (env['QWEN_BASELINE_SKIP_PROMPT_LATENCY'] === '1') {
    return 'Prompt latency skipped via QWEN_BASELINE_SKIP_PROMPT_LATENCY=1.';
  }
  if (!hasCredential(env)) {
    return 'No recognized model credential env var is set; prompt latency requires real model access. Set QWEN_BASELINE_ENABLE_PROMPT_LATENCY=1 to force-run with non-env auth.';
  }
  return `Shared self-hosted pool: ${promptIterations} real model round-trips would measure host contention, not the daemon. Set QWEN_BASELINE_ENABLE_PROMPT_LATENCY=1 to force-run.`;
}
