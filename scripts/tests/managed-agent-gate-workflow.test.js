import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';
import { managedAgentCoverage } from '../../.github/scripts/managed-agent-gate-scope.mjs';

// 【補足】このファイルの役割:
// .github/workflows/managed-agent-gate.yml（必須チェック「Managed Agent gate」を出すワークフロー）と、
// そこから呼ばれる .github/workflows/sdk-java.yml（Java SDK / managed-agent-server のテスト本体）の
// 「メタテスト」。YAML をパースし、次の 4 段階の判定ロジックが壊れていないかを固定する。
//   1. scope  : 変更ファイルから「どのテストが必要か」（coverage: java / daemon / both / background / none）
//               を決める（.github/scripts/managed-agent-gate-scope.mjs）。
//   2. tier   : イベント種別とレビュー状態から実行段階（tier: none / fast / full）を決める
//               （.github/scripts/managed-agent-gate-tier.sh）。fast = PR ごとの軽量チェック、
//               full = メンテナー承認時に走る全 OS・全 Java 版の重いスイート。
//   3. suite  : sdk-java.yml を tier / coverage 付きで呼ぶ（reusable workflow）。
//   4. gate   : 結果をまとめて必須チェック名で報告する。
// GitHub Actions は CI 上でしか動かないため、ここでは式（${{ }}）を自前で評価したり、
// シェルステップを実際に bash で走らせたり、偽の gh コマンドを用意したりして挙動を再現する。
// 設計資料: docs/design/2026-10-16-managed-agent-gate.md

// 【補足】ワークフロー YAML をパースしたオブジェクト。gate.jobs.scope 等でジョブ定義を参照できる。
const gate = parse(
  readFileSync('.github/workflows/managed-agent-gate.yml', 'utf8'),
);
const sdkJava = parse(readFileSync('.github/workflows/sdk-java.yml', 'utf8'));

// Evaluates the &&/||/==/!= subset of a GitHub expression that these
// workflows use; both languages return the winning operand.
//
// 日本語
// これらのワークフローが使う GitHub Actions 式（expression）のうち &&/||/==/!= の部分集合を評価する。
// GitHub の式も JavaScript も、&& / || は true/false ではなく「勝った側のオペランド（値そのもの）」を
// 返すので、JS にほぼそのまま変換して評価できる。
// 【補足】変換の手順:
//   1. `${{ ... }}` の外枠を外す。
//   2. `!=` → `!==`、`==` → `===` に置換（`!=` を先に処理し、`==` 側は直前が ! や = でない場合だけ置換）。
//   3. fromJSON( → JSON.parse( に置換。format() は {0}{1} を引数で埋める簡易実装を渡す。
//   4. new Function で github / needs / inputs などを引数に持つ関数を作り、context の値で呼ぶ。
// always() は常に true、cancelled() は context.cancelled を返すスタブ。
// テスト専用の簡易評価器なので、GitHub の式の全仕様（大文字小文字無視の比較など）は再現しない。
function evaluate(text, context) {
  const body = String(text)
    .trim()
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '')
    .replace(/!=/g, '!==')
    .replace(/([^!=])==/g, '$1===')
    .replace(/\bfromJSON\(/g, 'JSON.parse(')
    .replace(/\bformat\(/g, 'format(');
  const format = (pattern, ...args) =>
    pattern.replace(/\{(\d+)\}/g, (_, i) => String(args[i]));
  return new Function(
    'github',
    'needs',
    'inputs',
    'format',
    'always',
    'cancelled',
    `return (${body});`,
  )(
    context.github ?? {},
    context.needs ?? {},
    context.inputs ?? {},
    format,
    () => true,
    () => context.cancelled ?? false,
  );
}

// 【補足】文字列中に埋め込まれた `${{ ... }}` を全て評価結果に置き換える（concurrency.group のような
// 「文字列 + 式」の値を最終的な文字列にするため）。
const interpolate = (text, context) =>
  String(text).replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr) =>
    String(evaluate(expr, context)),
  );

// 【補足】式評価に渡す `github` コンテキストの最小フィクスチャ。event 引数で review / pull_request を
// 上書きできる（スプレッド構文 `...event` で後勝ちマージ）。デフォルトは PR #7 のマージコミット。
const github = (eventName, event = {}) => ({
  event_name: eventName,
  sha: 'merge-sha',
  ref: 'refs/pull/7/merge',
  event: { review: {}, pull_request: {}, ...event },
});

// 【補足】scope 判定（managedAgentCoverage）の単体テスト。変更パス一覧を渡し、
// 'java'（Java 側のテストだけ）/ 'daemon'（Java SDK とデーモン連携の E2E）/ 'both' /
// 'background'（PR では走らせず、承認時の full でだけ拾う）/ 'none'（nightly 任せ）
// のどれになるかを代表的なパスで確認する。it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
describe('Managed Agent gate scope', () => {
  it.each([
    'packages/managed-agent-server/src/main/java/A.java',
    'packages/sdk-java/qwencode/pom.xml',
    '.github/scripts/maven-cache-seed.sh',
  ])('selects Java checks for %s', (path) => {
    expect(managedAgentCoverage(['README.md', path])).toBe('java');
  });

  it.each([
    'packages/acp-bridge/src/session-control-plane.ts',
    'packages/cli/src/serve/server.ts',
    'packages/cli/src/commands/serve.ts',
    'packages/core/src/managed-runtime/runtime.ts',
    'scripts/run-java-daemon-sdk-e2e.ts',
  ])('selects daemon checks for %s', (path) => {
    expect(managedAgentCoverage([path])).toBe('daemon');
  });

  it.each([
    'packages/sdk-java/qwencode/src/main/java/com/alibaba/qwen/code/daemon/DaemonSessionClient.java',
    '.github/workflows/sdk-java.yml',
    '.github/workflows/managed-agent-gate.yml',
    '.github/scripts/managed-agent-gate-scope.mjs',
    '.github/scripts/managed-agent-gate-tier.sh',
  ])('selects both checks for %s', (path) => {
    expect(managedAgentCoverage([path])).toBe('both');
  });

  it.each([
    'integration-tests/helpers/hosted-harness-process.ts',
    'integration-tests/vitest.hosted.config.ts',
    'scripts/run-managed-agent-server-e2e.ts',
    'scripts/run-managed-pr-watch-e2e.mjs',
    'packages/channels/github/src/managed-github-adapter.ts',
    'packages/cli/src/commands/channel.ts',
    'packages/cli/src/commands/channel/managed-channel-client.ts',
  ])('selects background coverage for %s', (path) => {
    expect(managedAgentCoverage([path])).toBe('background');
  });

  it.each([
    'README.md',
    'packages/sdk-java/README.md',
    'packages/channels/github/src/GithubAdapter.ts',
    'packages/channels/github/src/GithubAdapter.test.ts',
    'packages/channels/base/src/types.ts',
    'packages/cli/src/ui/App.tsx',
    'packages/core/src/tools/shell.ts',
    'packages/web-shell/client/App.tsx',
    'integration-tests/cli/run.test.ts',
    '.github/workflows/ci.yml',
  ])('leaves %s to the nightly run', (path) => {
    expect(managedAgentCoverage([path])).toBe('none');
  });

  // 【補足】ワークフローでは `git diff --name-only -z | node managed-agent-gate-scope.mjs` として
  // NUL 区切りのパスを標準入力で渡すので、スクリプト実行時の入出力形式もここで確認する。
  // 空入力は 'none' になること（変更なしで重いテストを走らせない）。
  it('reads paths from stdin when run as a script', () => {
    const run = (input) =>
      spawnSync('node', ['.github/scripts/managed-agent-gate-scope.mjs'], {
        input,
        encoding: 'utf8',
      }).stdout;
    expect(run('docs/a.md\0packages/sdk-java/x\0')).toBe('java\n');
    expect(run('packages/sdk-java/x\0packages/cli/src/serve/server.ts\0')).toBe(
      'both\n',
    );
    expect(run('docs/a.md\0')).toBe('none\n');
    expect(run('')).toBe('none\n');
  });
});

describe('Managed Agent gate path matching', () => {
  // The step's git pipeline is what produces the matcher's input, and its
  // failure modes (a quoted non-ASCII path, a rename reported as only its
  // destination, a review run diffing the head's parent) all classify a
  // touched change as untouched — so the cases below run the step body
  // against real fixture repositories instead of feeding the matcher
  // literals.
  //
  // 日本語
  // マッチャー（scope 判定）への入力を作っているのはステップ内の git パイプラインであり、その失敗
  // パターン（非 ASCII 文字を含むパスが引用符付きで出力される、リネームが移動先だけで報告される、
  // レビュー実行が head の親コミットと diff してしまう）はどれも「触られた変更」を「無関係」と
  // 誤分類する。そのため以下のケースは、マッチャーに文字列リテラルを渡すのではなく、実際の
  // フィクスチャ用 git リポジトリに対してステップ本体を実行する。
  const step = gate.jobs.scope.steps.find(
    (s) => s.name === 'Match the changed paths',
  );
  const root = mkdtempSync(join(tmpdir(), 'managed-agent-paths-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  // 【補足】以下はフィクスチャ作成用の小さなヘルパー群。
  // git: 指定ディレクトリで git を同期実行し、失敗したら例外。commit: 全変更をコミットして SHA を返す。
  // write: 親ディレクトリを作ってからファイルを書く。
  const git = (cwd, ...args) => {
    const result = spawnSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    }
    return result.stdout.trim();
  };
  const commit = (repo, message) => {
    git(repo, 'add', '-A');
    git(
      repo,
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=test',
      'commit',
      '-qm',
      message,
    );
    return git(repo, 'rev-parse', 'HEAD');
  };
  const write = (repo, path, content) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };

  // build fills an origin repository and returns { base, head }; the
  // workspace fetches its head from that origin, exactly as the step later
  // fetches the base by sha (which a file:// remote allows).
  //
  // 日本語
  // build は origin リポジトリに中身を作り { base, head } を返す。ワークスペース側はその origin から
  // head を取得する。これは、ステップが後で base を SHA 指定で fetch するのと全く同じやり方
  // （file:// リモートなら SHA 指定の fetch が許可される）。
  // 【補足】CI の actions/checkout は浅いクローン（fetch-depth: 2）なので、ここでも --depth=1 で head だけ
  // 取得し、base はステップ自身に fetch させる。uploadpack.allowAnySHA1InWant は SHA 指定 fetch の許可設定。
  // scope スクリプトもワークスペースへコピーし、ステップが相対パスで呼べるようにする。
  const workspace = (name, build) => {
    const origin = join(root, `${name}-origin`);
    mkdirSync(origin, { recursive: true });
    git(origin, 'init', '-q');
    git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const refs = build(origin);
    const ws = join(root, name);
    mkdirSync(join(ws, '.github', 'scripts'), { recursive: true });
    copyFileSync(
      '.github/scripts/managed-agent-gate-scope.mjs',
      join(ws, '.github', 'scripts', 'managed-agent-gate-scope.mjs'),
    );
    git(ws, 'init', '-q');
    git(ws, 'remote', 'add', 'origin', `file://${origin}`);
    git(ws, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', refs.head);
    git(ws, 'checkout', '-q', 'FETCH_HEAD');
    return { ws, ...refs };
  };

  // 【補足】'Match the changed paths' ステップの run: を bash -c で実行し、GITHUB_OUTPUT に
  // 書かれた key=value 行（coverage=… / sha=…）をオブジェクトにして返す。
  // env は最小限（PATH と GitHub が渡す変数）に絞り、ホスト環境の影響を受けないようにしている。
  const runPaths = (ws, env) => {
    const output = join(root, `output-${Math.random()}`);
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-c', step.run], {
      cwd: ws,
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        EVENT_NAME: '',
        PUSH_BEFORE: '',
        MERGE_GROUP_BASE: '',
        ...env,
      },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((line) => line.split('=')),
    );
  };

  // 【補足】Café.java のような非 ASCII 名は、git が既定で "..." 付き・8 進エスケープで出力する。
  // ステップが `-z`（NUL 区切り・無加工）を使っていれば正しく java と判定される。
  it('matches a touched path whose name needs quoting', () => {
    const { ws, base } = workspace('quoted-path', (origin) => {
      write(origin, 'README.md', 'a');
      const base = commit(origin, 'base');
      write(origin, 'packages/managed-agent-server/src/Caf\u00e9.java', 'c');
      return { base, head: commit(origin, 'cafe') };
    });
    expect(
      runPaths(ws, { EVENT_NAME: 'push', PUSH_BEFORE: base }).coverage,
    ).toBe('java');
  });

  // 【補足】managed-agent-server 配下からルートへファイルを移動するケース。リネーム検出が有効だと
  // 移動先（A.java）しか出ず none になってしまう。`--no-renames` で削除＋追加として両方のパスを出させる。
  it("counts a rename's source path, not only its destination", () => {
    const { ws, base } = workspace('rename', (origin) => {
      write(origin, 'packages/managed-agent-server/src/A.java', 'a');
      const base = commit(origin, 'base');
      git(origin, 'mv', 'packages/managed-agent-server/src/A.java', 'A.java');
      return { base, head: commit(origin, 'move out') };
    });
    expect(
      runPaths(ws, { EVENT_NAME: 'push', PUSH_BEFORE: base }).coverage,
    ).toBe('java');
  });

  // 【補足】新規ブランチの最初の push などでは github.event.before が 0000…（40 桁ゼロ）になり、比較元が
  // 存在しない。その場合は fetch せずに安全側（both＝全部走らせる）に倒すことを確認する。
  it('selects both checks for an all-zero before without fetching', () => {
    const { ws } = workspace('zero-base', (origin) => {
      write(origin, 'README.md', 'a');
      const base = commit(origin, 'base');
      return { base, head: base };
    });
    expect(
      runPaths(ws, {
        EVENT_NAME: 'push',
        PUSH_BEFORE: '0000000000000000000000000000000000000000',
      }).coverage,
    ).toBe('both');
  });
});

// 【補足】ワークフローのトリガー（on:）、suite ジョブへの受け渡し、concurrency（同時実行制御）の検証。
describe('Managed Agent gate triggers', () => {
  // 【補足】merge_group: null は YAML の `merge_group:`（値なし）をパースした結果。
  it('runs on every PR, approval, main push and merge group', () => {
    expect(gate.on).toEqual({
      pull_request: { branches: ['main'] },
      pull_request_review: { types: ['submitted'] },
      push: { branches: ['main'] },
      merge_group: null,
    });
  });

  // 【補足】scope ジョブの出力（sha / tier / coverage）がそのまま reusable workflow の入力に渡り、
  // tier が none のときは suite ジョブ自体が起動しないことを固定する。
  it('calls the SDK Java suite with the selected commit and tier', () => {
    expect(gate.jobs.suite).toMatchObject({
      needs: 'scope',
      if: "${{ needs.scope.outputs.tier != 'none' }}",
      uses: './.github/workflows/sdk-java.yml',
      with: {
        ref: '${{ needs.scope.outputs.sha }}',
        tier: '${{ needs.scope.outputs.tier }}',
        coverage: '${{ needs.scope.outputs.coverage }}',
      },
    });
  });

  // 【補足】concurrency.group は「同じグループ名の実行は同時に 1 本＋待機 1 本」という GitHub の仕組み。
  // 新しい実行が来ると待機中の実行はキャンセルされ、cancel-in-progress が true なら実行中のものも止まる。
  // ここではグループ名の式を評価し、どのイベント同士が同じグループになるかを確認する。
  // review / pr / push は各イベントのコンテキストを作る小さなファクトリ関数。
  it('groups every event of one pull request so a push cancels its approval run', () => {
    const group = (ctx) => interpolate(gate.concurrency.group, ctx);
    const review = (state, sha, id = 1) =>
      github('pull_request_review', {
        review: { state, id },
        pull_request: { number: 7, head: { sha } },
      });
    const pr = (number) => github('pull_request', { pull_request: { number } });
    const push = (sha) => ({ github: { ...github('push'), sha } });
    // One group per pull request across pushes and approvals: a push
    // that supersedes an in-flight approval run must be able to cancel it,
    // since that run reports a head branch protection no longer reads.
    //
    // 日本語
    // push と承認をまたいで、プルリクエストごとに 1 つのグループにする。進行中の承認実行を上書きする
    // push は、その実行をキャンセルできなければならない。古い実行は、ブランチ保護（branch protection）が
    // もう参照しない古い head についての結果を報告するだけだから。
    expect(group({ github: pr(7) })).toBe(
      group({ github: review('approved', 'h1') }),
    );
    expect(group({ github: review('approved', 'h1') })).toBe(
      group({ github: review('approved', 'h2', 2) }),
    );
    // A group keeps one pending run and a newcomer cancels it, so a comment
    // or change request must stay out of the pull request's group, or it
    // would cancel an approval run waiting behind the fast tier.
    //
    // 日本語
    // グループは待機中の実行を 1 本しか保持せず、新しく来た実行がそれをキャンセルする。だから
    // コメントや変更要求（changes_requested）のレビューは PR のグループから外しておく必要がある。
    // さもないと、fast tier の後ろで待っている承認実行をキャンセルしてしまう。
    // 【補足】非承認レビューは review.id ごとに別グループ（review-<id>）になることも確認している。
    for (const state of ['commented', 'changes_requested']) {
      expect(group({ github: review(state, 'h1', 3) }), state).not.toBe(
        group({ github: pr(7) }),
      );
    }
    expect(group({ github: review('commented', 'h1', 3) })).not.toBe(
      group({ github: review('commented', 'h1', 4) }),
    );
    expect(group({ github: pr(7) })).not.toBe(group({ github: pr(8) }));
    // A main push carries no pull request, so it stays keyed per commit.
    // main への push には PR が無いので、コミット（SHA）ごとのグループのままにする。
    expect(group(push('s1'))).not.toBe(group(push('s2')));
    // cancel-in-progress belongs to the incoming run: only a pull_request run
    // cancels, so a second approval queues behind the first full run and then
    // finds it through the deduplication instead of displacing it.
    //
    // 日本語
    // cancel-in-progress は「新しく来た側の実行」の設定として効く。pull_request の実行だけが
    // キャンセルを行うので、2 回目の承認は 1 回目の full 実行の後ろで待ち、終わった後に重複排除
    // （deduplication: 既に full が通った head なら再実行しない仕組み）でそれを見つける。
    // 1 回目を押しのけて最初からやり直すことはない。
    const cancel = gate.concurrency['cancel-in-progress'];
    for (const event of ['pull_request_review', 'push', 'merge_group']) {
      expect(evaluate(cancel, { github: github(event) }), event).toBe(false);
    }
    expect(evaluate(cancel, { github: github('pull_request') })).toBe(true);
  });
});

// 【補足】最終の gate ジョブ（必須チェックを出すジョブ）の検証。
// ブランチ保護は「チェック名」で必須チェックを識別するため、ジョブ名（name の式）がどう決まるか、
// いつ起動するか（if）、成功/失敗の終了コード（Report the tier result ステップ）を網羅的に確認する。
// PR 側は 'Managed Agent gate'、承認側は 'Managed Agent full suite' と名前を分け、承認時の結果が
// PR の fast gate を上書きしないようにしている。
describe('Managed Agent gate required check', () => {
  // 【補足】gate ジョブ名の式を評価するヘルパー。承認レビューの場合は「承認済み・PR open」の状態を作る。
  const name = (event, tier, result) =>
    evaluate(gate.jobs.gate.name, {
      github: github(
        event,
        event === 'pull_request_review'
          ? {
              review: { state: 'approved' },
              pull_request: { state: 'open' },
            }
          : {},
      ),
      needs: { scope: { result, outputs: { tier } } },
    });

  it.each([
    ['pull_request', 'none', 'success', 'Managed Agent gate'],
    ['pull_request', 'fast', 'success', 'Managed Agent gate'],
    ['pull_request', '', 'cancelled', 'Managed Agent gate'],
    ['pull_request_review', 'full', 'success', 'Managed Agent full suite'],
    [
      'pull_request_review',
      'none',
      'success',
      'Managed Agent review (no full run)',
    ],
    ['push', 'fast', 'success', 'Managed Agent gate'],
    ['merge_group', 'fast', 'success', 'Managed Agent gate'],
    ['pull_request', '', 'failure', 'Managed Agent gate'],
    ['pull_request_review', '', 'failure', 'Managed Agent full suite'],
  ])(
    '%s with tier %j and scope %j reports as %s',
    (event, tier, result, expected) => {
      expect(name(event, tier, result)).toBe(expected);
    },
  );

  // 【補足】gate ジョブの if（always() 付き）の評価。ワークフローがキャンセルされた場合も含めて
  // 必ず報告すること（＝必須チェックが「未報告」で放置されないこと）を確認する。
  // 各行は [イベント, tier, cancelled() の値, 期待する if の結果]。
  it.each([
    ['pull_request', 'fast', false, true],
    ['pull_request', 'fast', true, true],
    ['pull_request', 'full', true, true],
    ['push', 'fast', true, true],
    ['merge_group', 'fast', true, true],
    ['pull_request', '', false, true],
    ['pull_request', '', true, true],
    ['pull_request', 'none', true, true],
    // A cancelled full run must still report, so the next approval retries
    // the suite under this name.
    // キャンセルされた full 実行も報告は必ず行う。そうすれば次の承認がこの名前でスイートを再実行する。
    ['pull_request_review', 'full', true, true],
  ])(
    '%s %s tier with workflow cancelled=%s reports=%s',
    (event, tier, cancelled, expected) => {
      expect(
        evaluate(gate.jobs.gate.if, {
          // Only an approval on an open pull request reaches this arm.
          // このテストでは「open な PR への承認」だけがこの分岐に来る（それ以外は別テストで扱う）。
          github: github(
            event,
            event === 'pull_request_review'
              ? {
                  review: { state: 'approved' },
                  pull_request: { state: 'open' },
                }
              : {},
          ),
          needs: { scope: { outputs: { tier } } },
          cancelled,
        }),
      ).toBe(expected);
    },
  );

  // A review that is not an approval can never select a tier above `none`
  // (Choose the tier), so starting a run for it buys two runner slots only to
  // repeat a no-suite result. Both jobs must skip instead. Because a skipped
  // job leaves this workflow's computed name unevaluated, it cannot publish a
  // passing check under the required `Managed Agent gate` context.
  //
  // 日本語
  // 承認ではないレビューは tier を `none` より上にできない（`Choose the tier` 参照）。そのため実行を
  // 開始してもランナー 2 台分を消費して「スイート無し」の結果を繰り返すだけになる。両ジョブとも
  // スキップすべき。スキップされたジョブは計算されるジョブ名が評価されないままになるので、
  // 必須の `Managed Agent gate` コンテキストに「成功」チェックを出してしまうこともない。
  it.each(['commented', 'changes_requested'])(
    'a %s review starts no job',
    (state) => {
      const context = {
        github: github('pull_request_review', {
          review: { state },
          pull_request: { state: 'open' },
        }),
        needs: { scope: { outputs: {} } },
      };
      expect(evaluate(gate.jobs.scope.if, context)).toBe(false);
      expect(evaluate(gate.jobs.gate.if, context)).toBe(false);
    },
  );

  // 【補足】上の対照ケース。承認なら tier が none でも scope / gate の両ジョブは起動する
  // （'Managed Agent review (no full run)' として報告される）。
  it('an approval still runs both jobs', () => {
    const context = {
      github: github('pull_request_review', {
        review: { state: 'approved' },
        pull_request: { state: 'open' },
      }),
      needs: { scope: { outputs: { tier: 'none' } } },
    };
    expect(evaluate(gate.jobs.scope.if, context)).toBe(true);
    expect(evaluate(gate.jobs.gate.if, context)).toBe(true);
  });

  // Branch protection no longer reads the check once a PR closes, and an
  // automated reviewer can approve after merge (#14774). Starting the run
  // would take two runners and publish a check nothing reads.
  //
  // 日本語
  // PR がクローズされるとブランチ保護はもうチェックを参照しない。また自動レビュアーはマージ後に
  // 承認することがある（#14774）。その場合に実行を始めても、ランナー 2 台を使って誰も読まない
  // チェックを出すだけになる。
  it('an approval on a closed pull request starts no job', () => {
    const context = {
      github: github('pull_request_review', {
        review: { state: 'approved' },
        pull_request: { state: 'closed' },
      }),
      needs: { scope: { outputs: {} } },
    };
    expect(evaluate(gate.jobs.scope.if, context)).toBe(false);
    expect(evaluate(gate.jobs.gate.if, context)).toBe(false);
  });

  // 【補足】レビュー以外のイベントでは、上記のレビュー状態ガードが効かず常に scope が起動すること。
  it.each(['pull_request', 'push', 'merge_group'])(
    'a %s event ignores the review guard',
    (event) => {
      expect(
        evaluate(gate.jobs.scope.if, { github: github(event), needs: {} }),
      ).toBe(true);
    },
  );

  it('reports after tier selection and the suite on the same runners', () => {
    expect(gate.jobs.gate.needs).toEqual(['scope', 'suite']);
    // Same trust routing as the scope job, which the runner-routing
    // inventory evaluates: a starved hosted queue must not hold the check.
    // scope ジョブと同じ信頼度ベースのランナー振り分け（runner-routing のインベントリが評価するもの）を
    // 使う。GitHub ホストランナーのキューが詰まっていても、必須チェックが待たされないようにするため。
    expect(gate.jobs.gate['runs-on']).toBe(gate.jobs.scope['runs-on']);
  });

  const report = gate.jobs.gate.steps.find(
    (s) => s.name === 'Report the tier result',
  ).run;
  // 【補足】'Report the tier result' ステップのシェルを実際に bash で走らせ、終了コード（0=チェック成功、
  // 1=失敗）を確認する。各行は [scope の結果, tier, coverage, suite の結果, 期待する終了コード]。
  // 要点: scope が失敗/キャンセルなら必ず失敗、tier=none なら成功、それ以外は suite の結果に従う。
  it.each([
    ['failure', '', '', 'skipped', 1],
    ['cancelled', '', '', 'skipped', 1],
    ['success', 'none', 'none', 'skipped', 0],
    ['success', 'none', 'background', 'skipped', 0],
    ['success', 'fast', 'java', 'success', 0],
    ['success', 'fast', 'daemon', 'failure', 1],
    ['success', 'full', 'both', 'success', 0],
    ['success', 'full', 'both', 'failure', 1],
    ['success', 'full', 'both', 'cancelled', 1],
  ])(
    'scope %s, tier %j, coverage %j, suite %s exits %i',
    (scope, tier, coverage, suite, code) => {
      const result = spawnSync('bash', ['-c', report], {
        env: {
          PATH: process.env.PATH,
          SCOPE_RESULT: scope,
          TIER: tier,
          COVERAGE: coverage,
          SUITE_RESULT: suite,
        },
      });
      expect(result.status).toBe(code);
    },
  );

  it.each([
    // A superseding push cancels the in-flight fast tier. The old head no
    // longer matters, but the check stays red so a cancellation without a
    // newer push cannot green the required context.
    // 上書きする push は進行中の fast tier をキャンセルする。古い head はもう関係ないが、チェックは
    // 赤（失敗）のままにする。新しい push を伴わないキャンセルで必須コンテキストが緑にならないように。
    ['pull_request', 'fast', 'cancelled', 1],
    // Every other cancellation stays red: a full run's so the next approval
    // retries the suite instead of deduping against a green check, and a
    // push/merge-group arm's because nothing there cancels in progress — a
    // cancellation is a timeout or an operator stop.
    // それ以外のキャンセルもすべて赤のまま。full 実行の場合は、次の承認が緑のチェックと重複排除されず
    // スイートを再実行するように。push / merge-group の場合は、そこでは進行中キャンセルが起きないので、
    // キャンセル＝タイムアウトか運用者による停止を意味するから。
    ['pull_request', 'full', 'cancelled', 1],
    ['pull_request_review', 'full', 'cancelled', 1],
    ['push', 'fast', 'cancelled', 1],
    ['merge_group', 'fast', 'cancelled', 1],
    // A genuine failure stays red everywhere.
    // 本当の失敗はどのイベントでも赤のまま。
    ['pull_request', 'fast', 'failure', 1],
  ])('%s %s tier %s exits %i', (event, tier, suite, code) => {
    const result = spawnSync('bash', ['-c', report], {
      env: {
        PATH: process.env.PATH,
        SCOPE_RESULT: 'success',
        TIER: tier,
        COVERAGE: 'both',
        SUITE_RESULT: suite,
      },
    });
    expect(result.status).toBe(code);
  });
});

// 【補足】tier 選択スクリプト（.github/scripts/managed-agent-gate-tier.sh）の検証。
// このスクリプトは gh api で GitHub を問い合わせ、「同じ head に対する full 実行が既に通っているか」を
// 調べて重複実行を避ける。テストでは PATH の先頭に偽の gh を置き、API 応答を環境変数で差し替える。
// 注意: describe 直下の処理（ファイル作成など）は it の実行前、テスト収集時に走る。
describe('Managed Agent gate tier selection', () => {
  const step = gate.jobs.scope.steps.find((s) => s.name === 'Choose the tier');
  expect(step.run).toBe('bash .github/scripts/managed-agent-gate-tier.sh');
  const tierScript = readFileSync(
    '.github/scripts/managed-agent-gate-tier.sh',
    'utf8',
  );
  const dir = mkdtempSync(join(tmpdir(), 'managed-agent-gate-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  // A stand-in gh: check-runs prints FAKE_URLS; a run lookup prints event, pull
  // request numbers and head branch from FAKE_EVENTS ("id=event:prs:branch");
  // a direct PR lookup supplies the fork fallback's head sha (HEAD_SHA unless
  // FAKE_PR_HEAD_SHA) and head ref; a jobs lookup reports FAKE_FULL
  // membership.
  //
  // 日本語
  // gh の代役（スタブ）。check-runs の問い合わせには FAKE_URLS を出力し、ワークフロー実行（run）の
  // 問い合わせには FAKE_EVENTS（"id=event:prs:branch" 形式）からイベント名・PR 番号・head ブランチを出力する。
  // PR を直接問い合わせると、フォーク用フォールバックが使う head SHA（FAKE_PR_HEAD_SHA が無ければ
  // HEAD_SHA）と head ref を返す。jobs の問い合わせには、その run が FAKE_FULL に含まれるか
  // （＝full スイートのジョブを持つか）を true/false で返す。
  // 【補足】FAKE_FAIL を設定すると、その文字列を含む API パスの呼び出しが終了コード 22 で失敗する
  // （API 障害時に安全側＝失敗に倒れるかを試すため）。$2 は `gh api <path>` の <path>。
  // 例: FAKE_EVENTS='42=pull_request_review:7' → run 42 は PR #7 の承認レビューで起動した実行。
  //     '42=pull_request_review::feature' → PR 番号が空（フォーク）で head ブランチが feature。
  writeFileSync(
    join(dir, 'gh'),
    [
      '#!/usr/bin/env bash',
      'if [[ -n "${FAKE_FAIL:-}" && "$2" == *"${FAKE_FAIL}"* ]]; then exit 22; fi',
      'case "$2" in',
      '  */check-runs*check_name=Managed%20Agent%20full%20suite*) printf "%s" "${FAKE_URLS}" ;;',
      '  */check-runs*) exit 5 ;;',
      '  */pulls/*) printf \'%s\\t%s\\n\' "${FAKE_PR_HEAD_SHA:-${HEAD_SHA}}" "${FAKE_HEAD_REF:-feature}" ;;',
      '  */actions/runs/*/jobs*) id="${2%/jobs*}"; id="${id##*/}"; [[ " ${FAKE_FULL:-} " == *" ${id} "* ]] && echo true || echo false ;;',
      '  */actions/runs/*) id="${2##*/}"; for p in ${FAKE_EVENTS}; do if [[ "${p%%=*}" == "${id}" ]]; then rec="${p#*=}"; event="${rec%%:*}"; rest="${rec#*:}"; if [[ "${rest}" == *:* ]]; then prs="${rest%%:*}"; branch="${rest#*:}"; else prs="${rest}"; branch=""; fi; [[ -n "${prs}" ]] || prs=-; printf \'%s\\t%s\\t%s\\n\' "${event}" "${prs}" "${branch}"; fi; done ;;',
      'esac',
    ].join('\n'),
  );
  chmodSync(join(dir, 'gh'), 0o755);

  // 【補足】tier スクリプトを実行するヘルパー。既定値は「PR #7、head h1、main 向け、MEMBER のレビュー、
  // coverage both、run ID 100（＝自分自身の実行）」。env で個別に上書きする。
  // runTier は終了コードも見たいケース用、tier は成功前提で GITHUB_OUTPUT の内容（'tier=…'）だけ返す。
  // url は check-run の details_url を模した URL（スクリプトはここから run ID を抜き出す）。
  const runTier = (env) => {
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-c', tierScript], {
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
        REPO: 'QwenLM/qwen-code',
        RUN_ID: '100',
        HEAD_SHA: 'h1',
        BASE_REF: 'main',
        PR_NUMBER: '7',
        REVIEW_AUTHOR_ASSOCIATION: 'MEMBER',
        COVERAGE: 'both',
        FAKE_URLS: '',
        FAKE_EVENTS: '',
        FAKE_FULL: '',
        ...env,
      },
      encoding: 'utf8',
    });
    return { result, output: readFileSync(output, 'utf8').trim() };
  };
  const tier = (env) => {
    const { result, output } = runTier(env);
    expect(result.status, result.stderr).toBe(0);
    return output;
  };
  const url = (run) =>
    `https://github.com/QwenLM/qwen-code/actions/runs/${run}/job/9`;

  it('grants the scope token every API scope the tier script reads', () => {
    // The fork approval fallback reads `pulls/{n}`; without
    // `pull-requests: read` it fails closed and reds the required check on a
    // second approval of an already-verified head.
    //
    // 日本語
    // フォーク PR の承認用フォールバックは `pulls/{n}` を読む。`pull-requests: read` が無いと
    // 安全側に失敗（fail closed）し、検証済みの head への 2 回目の承認で必須チェックが赤になってしまう。
    // 【補足】GITHUB_TOKEN の権限はジョブ単位で明示しないと付与されないため、ここで固定する。
    expect(gate.jobs.scope.permissions).toEqual({
      actions: 'read',
      checks: 'read',
      contents: 'read',
      'pull-requests': 'read',
    });
  });

  // 【補足】レビュー以外のイベントでは、Java/デーモン関連の変更があれば fast、無ければ（none / background）
  // none になる。FAKE_FAIL: 'check-runs' で API を失敗させても fast になる＝このイベントでは
  // GitHub API を呼ばないことも同時に確かめている。
  it.each(['pull_request', 'push', 'merge_group'])(
    'runs only the selected fast tier for %s',
    (event) => {
      for (const coverage of ['java', 'daemon', 'both']) {
        expect(
          tier({
            EVENT_NAME: event,
            COVERAGE: coverage,
            FAKE_FAIL: 'check-runs',
          }),
        ).toBe('tier=fast');
      }
      for (const coverage of ['none', 'background']) {
        expect(tier({ EVENT_NAME: event, COVERAGE: coverage })).toBe(
          'tier=none',
        );
      }
    },
  );

  // 【補足】過去の full 実行の照会（run 42 の情報取得）が API エラーになったら、推測で tier を決めずに
  // スクリプト自体を失敗させる（fail closed）。誤って「既に通っている」と判断して full を飛ばす事故を防ぐ。
  it('fails tier selection when a prior full-run lookup fails', () => {
    const { result } = runTier({
      EVENT_NAME: 'pull_request_review',
      REVIEW_STATE: 'approved',
      FAKE_URLS: url(42),
      FAKE_FAIL: 'actions/runs/42',
    });
    expect(result.status).not.toBe(0);
  });

  // 【補足】関連変更のある head への最初の承認では full を走らせる。background（PR では走らせない領域）も
  // full の対象。coverage none・コメントのみのレビュー・main 以外向けの PR は none。
  it('runs the full suite on the first approval of a touched head', () => {
    const approve = {
      EVENT_NAME: 'pull_request_review',
      REVIEW_STATE: 'approved',
    };
    expect(tier(approve)).toBe('tier=full');
    expect(tier({ ...approve, COVERAGE: 'background' })).toBe('tier=full');
    expect(tier({ ...approve, COVERAGE: 'none' })).toBe('tier=none');
    expect(tier({ ...approve, REVIEW_STATE: 'commented' })).toBe('tier=none');
    expect(tier({ ...approve, BASE_REF: 'feature' })).toBe('tier=none');
  });

  it('starts the full tier only for a maintainer approval', () => {
    const approve = {
      EVENT_NAME: 'pull_request_review',
      REVIEW_STATE: 'approved',
    };
    // qwen-triage-finalize.yml watches this workflow and posts a deferred
    // APPROVE once a PR's checks land green; without this gate the fast tier
    // would buy the full suite with no human involved.
    //
    // 日本語
    // qwen-triage-finalize.yml はこのワークフローを監視し、PR のチェックが緑になると遅延した APPROVE を
    // 投稿する。このゲートが無いと、fast tier が通っただけで人間の関与なしに full スイートが起動してしまう。
    // 【補足】author_association（GitHub がレビュアーとリポジトリの関係を示す値）が
    // OWNER / MEMBER / COLLABORATOR のときだけ full。空文字も含めそれ以外は none（fail closed）。
    for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
      expect(tier({ ...approve, REVIEW_AUTHOR_ASSOCIATION: association })).toBe(
        'tier=full',
      );
    }
    for (const association of ['NONE', 'FIRST_TIME_CONTRIBUTOR', '']) {
      expect(
        tier({ ...approve, REVIEW_AUTHOR_ASSOCIATION: association }),
        JSON.stringify(association),
      ).toBe('tier=none');
    }
  });

  // 【補足】重複排除（dedup）の条件を網羅するテスト。full を省略（none）してよいのは、
  // 「同じ PR・同じ head に対する、自分以外の承認レビュー実行で、full スイートのジョブを含むもの」が
  // 既に成功（または進行中）の場合だけ。条件を 1 つでも満たさないケースは full に戻ることを確認する。
  it('skips an approval only when an earlier approval run covers the head', () => {
    const approve = {
      EVENT_NAME: 'pull_request_review',
      REVIEW_STATE: 'approved',
    };
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review:7',
        FAKE_FULL: '42',
      }),
    ).toBe('tier=none');
    // A fast-tier or unaffected-change pass from the PR push run is no full run.
    // PR への push で起動した実行の成功（fast tier や無関係変更による成功）は full 実行ではない。
    expect(
      tier({ ...approve, FAKE_URLS: url(42), FAKE_EVENTS: '42=pull_request:' }),
    ).toBe('tier=full');
    // A rerun of this run's own jobs is not an earlier approval.
    // この実行自身（RUN_ID=100）のジョブの再実行は「以前の承認」に数えない。
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(100),
        FAKE_EVENTS: '100=pull_request_review:7',
        FAKE_FULL: '100',
      }),
    ).toBe('tier=full');
    // A review run of ANOTHER pull request whose head shares this sha ran no
    // suite for this PR: the dedup is scoped to the pull request.
    // 同じ SHA を head に持つ「別の」PR のレビュー実行は、この PR のためにスイートを走らせたわけではない。
    // 重複排除は PR 単位で行う。
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review:8',
        FAKE_FULL: '42',
      }),
    ).toBe('tier=full');
    // A check with the right name still needs the full callee.
    // チェック名が正しくても、呼び出し先で full のジョブ（SDK Java (full)）が実際に走っていなければ不可。
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review:7',
      }),
    ).toBe('tier=full');
    // Fork review runs omit pull_requests; the fallback also matches the run's
    // head branch to the current PR after confirming its head SHA.
    // フォーク PR のレビュー実行は pull_requests が空になる。そのためフォールバックとして、PR の head SHA が
    // 変わっていないことを確認した上で、実行の head ブランチが現在の PR と一致するかを照合する。
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review::feature',
        FAKE_FULL: '42',
        FAKE_HEAD_REF: 'feature',
      }),
    ).toBe('tier=none');
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review::other-branch',
        FAKE_FULL: '42',
        FAKE_HEAD_REF: 'feature',
      }),
    ).toBe('tier=full');
    // The branch alone is not enough: a PR that has since moved to another
    // head cannot let this candidate run pass for it.
    // ブランチ名だけでは不十分。PR がその後別の head（h2）に進んでいれば、この候補の実行で代用はできない。
    expect(
      tier({
        ...approve,
        FAKE_URLS: url(42),
        FAKE_EVENTS: '42=pull_request_review::feature',
        FAKE_FULL: '42',
        FAKE_HEAD_REF: 'feature',
        FAKE_PR_HEAD_SHA: 'h2',
      }),
    ).toBe('tier=full');
  });
});

// 【補足】呼び出し先 sdk-java.yml 側の tier / coverage の扱いを検証する。
// legs は test ジョブの matrix.include（式で tier に応じて切り替わる）を評価し、実際に走る
// OS × Java バージョンの組（leg）の一覧を返す。fast は Linux + Java 21 の 1 本だけ、
// full（または tier 未指定＝単体で呼ばれた場合）は 5 本すべて。
describe('SDK Java fast tier', () => {
  const legs = (tier) =>
    evaluate(sdkJava.jobs.test.strategy.matrix.include, { inputs: { tier } });

  it('keeps only the Linux Java 21 leg on the fast tier', () => {
    expect(legs('fast')).toEqual([{ os: 'ubuntu-latest', java: '21' }]);
  });

  it.each(['full', undefined])('runs all five legs for tier %j', (tier) => {
    expect(legs(tier)).toEqual([
      { os: 'ubuntu-latest', java: '11' },
      { os: 'ubuntu-latest', java: '17' },
      { os: 'ubuntu-latest', java: '21' },
      { os: 'macos-latest', java: '21' },
      { os: 'windows-latest', java: '21' },
    ]);
  });

  it.each([
    ['java', ['test', 'flyway-migrations']],
    ['daemon', ['daemon-e2e']],
    ['both', ['test', 'flyway-migrations', 'daemon-e2e']],
  ])('runs only the requested fast checks for %s', (coverage, expected) => {
    // 【補足】sdk-java.yml の全ジョブについて if を評価し、fast tier で起動するジョブ ID だけを集める。
    // if が無いジョブは常に起動扱い。
    const selected = Object.entries(sdkJava.jobs)
      .filter(
        ([, job]) =>
          !job.if ||
          evaluate(job.if, {
            inputs: { tier: 'fast', coverage },
          }),
      )
      .map(([id]) => id);
    expect(selected).toEqual(expected);
  });

  // 【補足】full / 未指定では coverage に関係なく全ジョブ（バックグラウンド系含む）が起動すること。
  it.each(['full', undefined])('keeps every background job for %j', (tier) => {
    for (const [id, job] of Object.entries(sdkJava.jobs)) {
      expect(
        !job.if ||
          evaluate(job.if, {
            inputs: { tier, coverage: 'daemon' },
          }),
        id,
      ).toBe(true);
    }
  });

  // 【補足】呼び出し先の concurrency はイベント種別とコミット（inputs.ref）で分け、cancel-in-progress は
  // false。呼び出し元（gate）側のグループ制御と二重にキャンセルし合わないようにするため【推測】。
  it('keys the callee concurrency by event and commit', () => {
    expect(sdkJava.concurrency).toEqual({
      group:
        'sdk-java-${{ github.workflow }}-${{ github.event_name }}-${{ inputs.ref || github.ref }}',
      'cancel-in-progress': false,
    });
  });
});
