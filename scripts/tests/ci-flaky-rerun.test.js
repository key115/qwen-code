// 【補足】このファイルの役割: .github/scripts/ci-flaky-rerun.mjs（CI 失敗パトロール）の単体テスト。
// このスクリプトは .github/workflows/qwen-ci-flaky-rerun.yml から 10 分ごとに起動され、次の流れで動く:
//   1. scan: CI（'Qwen Code CI' ワークフロー）が失敗したまま放置されているオープン PR を gh CLI で探し、
//      失敗ジョブのログを取得・秘匿情報を伏せ字化（redact）して AI 分類器（classifier）への入力を作る。
//   2. 分類器（LLM）が「不安定（flaky）なので再実行」「確定的な失敗なのでコメント」「判断不能（no_action）」を決める。
//   3. act: その判断（decision）を検証し、失敗ジョブの再実行・PR へのコメント・不安定テスト修正用 Issue 作成を行う。
//   4. reset: CI が成功したら、PR ごとのアクション回数カウンターを 0 に戻すマーカーを残す。
// 重複対応防止のため、PR コメントに HTML コメント形式のマーカー（<!-- qwen-ci-flaky-rerun ... -->）を埋めて状態を記録する。
// ログは信頼できない入力なので、トークン漏洩や Markdown 注入・Unicode 双方向制御文字（bidi）対策のテストが多い。
// GitHub API は client() のフェイク、または GhClient の api.gh をスタブ化して呼び出しを記録・差し替える。
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  actOnDecision,
  actOnDecisions,
  alreadyHandled,
  deflakeIssueBody,
  deflakeKey,
  deflakeMarker,
  argsMap,
  currentActionCount,
  eligibleAttemptJob,
  fileSha256,
  fingerprint,
  GhClient,
  resetSuccessfulFailures,
  selectCandidateTargets,
  skillLog,
} from '../../.github/scripts/ci-flaky-rerun.mjs';

// 【補足】テスト全体で使う「現在時刻」。時刻依存の判定（失敗後 30 分以上放置か、7 日以内か等）を決定的にするため固定する。
const NOW = new Date('2026-07-12T08:00:00.000Z');

// 【補足】以下はテストデータのファクトリ関数。既定値を返し、overrides で一部だけ上書きできる（スプレッド構文 ...overrides）。
// run(): gh の statusCheckRollup に含まれる 1 件のチェック実行（失敗した E2E Tests ジョブ、run=123 / job=1）。
function run(overrides = {}) {
  return {
    databaseId: 11,
    name: 'E2E Tests',
    workflowName: 'Qwen Code CI',
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    startedAt: '2026-07-12T07:10:00.000Z',
    completedAt: '2026-07-12T07:20:00.000Z',
    detailsUrl: 'https://github.com/QwenLM/qwen-code/actions/runs/123/job/1',
    ...overrides,
  };
}

// 【補足】pr(): main 向けの非ドラフト PR #42（head コミット abc123）で、上の失敗チェックを 1 件持つ。
function pr(overrides = {}) {
  return {
    number: 42,
    isDraft: false,
    baseRefName: 'main',
    headRefOid: 'abc123',
    statusCheckRollup: [run()],
    ...overrides,
  };
}

// 【補足】target(): selectCandidateTargets が pr() から選んだ候補に、実行試行回数（runAttempt）・
// 失敗の識別キー（failureKey）・この head でのアクション回数（actionCount）を足したもの。act 系テストの対象になる。
function target(overrides = {}) {
  return {
    ...selectCandidateTargets([pr()], { now: NOW })[0],
    runAttempt: 2,
    failureKey: 'check-0123456789abcdef',
    actionCount: 0,
    ...overrides,
  };
}

// 【補足】decision(): 分類器が返す判断 1 件。prNumber/headSha/runId/runAttempt/failureKey の 5 項目で
// 対象を特定し、action（rerun/comment/no_action）と英語・中国語の理由を持つ。
function decision(overrides = {}) {
  const t = target();
  return {
    prNumber: t.prNumber,
    headSha: t.headSha,
    runId: t.runId,
    runAttempt: t.runAttempt,
    failureKey: t.failureKey,
    action: 'rerun',
    confidence: 'high',
    reason_en: 'runner timeout',
    reason_zh: 'runner 超时',
    ...overrides,
  };
}

// 【補足】markerComment(): パトロールのボット（patrol-bot）が過去に投稿した、状態記録マーカー入りのコメント。
// v=バージョン、attempt=試行回数、count=この head でのアクション累計（ここでは 2）などをキー=値で持つ。
function markerComment(overrides = {}) {
  return {
    body: '<!-- qwen-ci-flaky-rerun v=5 pr=42 head=abc123 run=123 attempt=2 workflow=Qwen%20Code%20CI check=E2E%20Tests action=rerun key=check-0123456789abcdef count=2 -->',
    createdAt: '2026-07-12T07:25:00.000Z',
    author: { login: 'patrol-bot' },
    ...overrides,
  };
}

// 【補足】client(): actOnDecision などが使う GitHub クライアント（本番は GhClient）のフェイク。
// 読み取り系（currentPr/comments/run）は「PR はオープン・run は失敗のまま」を返し、
// 書き込み系（再実行・コメント・Issue 作成）は実際には何もせず calls 配列に呼び出しを記録する。
// テストは calls を見て「何を・どの順で実行したか」を検証する。overrides で個別メソッドを差し替え可能。
function client(overrides = {}) {
  const calls = [];
  return {
    calls,
    trustedMarkerLogin: 'patrol-bot',
    async currentPr() {
      return { ...pr(), state: 'OPEN' };
    },
    async comments() {
      return [];
    },
    async run() {
      return {
        status: 'completed',
        conclusion: 'failure',
        head_sha: 'abc123',
        run_attempt: 2,
      };
    },
    async rerunFailedJobs(...args) {
      calls.push(['rerunFailedJobs', ...args]);
    },
    async comment(...args) {
      calls.push(['comment', ...args]);
    },
    async hasOpenIssueWithMarker(...args) {
      calls.push(['hasOpenIssueWithMarker', ...args]);
      return false;
    },
    async createIssue(...args) {
      calls.push(['createIssue', ...args]);
    },
    ...overrides,
  };
}

describe('ci flaky rerun patrol', () => {
  // 【補足】候補選定の条件をまとめて確認する。PR ごとに対象外となる理由:
  //   #42: 同じチェックの新しい実行が進行中（IN_PROGRESS）→ 最新でない失敗は対象外
  //   #44: 失敗が古すぎる（activeDays=7 日より前）/ #45: ドラフト / #46: main 以外がベース
  //   #47: 'Qwen Code CI' 以外のワークフロー
  // 残る #43（TIMED_OUT も失敗扱い、完了から 30 分以上経過）だけが選ばれる。
  it('selects only recent stale current Qwen Code CI failures', () => {
    const selected = selectCandidateTargets(
      [
        pr({
          statusCheckRollup: [
            run(),
            run({
              databaseId: 12,
              status: 'IN_PROGRESS',
              conclusion: null,
              completedAt: null,
              startedAt: '2026-07-12T07:40:00.000Z',
              detailsUrl:
                'https://github.com/QwenLM/qwen-code/actions/runs/124/job/2',
            }),
          ],
        }),
        pr({
          number: 43,
          headRefOid: 'def456',
          statusCheckRollup: [
            run({
              databaseId: 13,
              conclusion: 'TIMED_OUT',
              detailsUrl:
                'https://github.com/QwenLM/qwen-code/actions/runs/125/job/3',
            }),
          ],
        }),
        pr({
          number: 44,
          statusCheckRollup: [run({ completedAt: '2026-07-01T07:20:00.000Z' })],
        }),
        pr({ number: 45, isDraft: true }),
        pr({ number: 46, baseRefName: 'release' }),
        pr({
          number: 47,
          statusCheckRollup: [run({ workflowName: 'Review PR' })],
        }),
      ],
      { now: NOW, staleMinutes: 30, activeDays: 7 },
    );

    expect(selected).toEqual([
      expect.objectContaining({ prNumber: 43, runId: 125, jobId: 3 }),
    ]);
  });

  // 【補足】1 回の実行で扱う候補数には上限があるため、新しい失敗から順に並ぶことを確認する。
  it('orders the newest eligible failures first', () => {
    const selected = selectCandidateTargets(
      [
        pr({
          number: 41,
          statusCheckRollup: [
            run({
              completedAt: '2026-07-12T06:00:00.000Z',
              detailsUrl:
                'https://github.com/QwenLM/qwen-code/actions/runs/121/job/1',
            }),
          ],
        }),
        pr(),
      ],
      { now: NOW },
    );
    expect(selected.map((item) => item.prNumber)).toEqual([42, 41]);
  });

  // 【補足】同じ PR 内でも別のチェック（Unit Tests と E2E Tests）の失敗は別候補として両方残ること。
  it('keeps distinct failures from the same PR available for scanning', () => {
    const selected = selectCandidateTargets(
      [
        pr({
          statusCheckRollup: [
            run(),
            run({
              databaseId: 12,
              name: 'Unit Tests',
              completedAt: '2026-07-12T07:25:00.000Z',
              detailsUrl:
                'https://github.com/QwenLM/qwen-code/actions/runs/124/job/2',
            }),
          ],
        }),
      ],
      { now: NOW },
    );

    expect(selected.map((item) => item.checkName)).toEqual([
      'Unit Tests',
      'E2E Tests',
    ]);
  });

  // 【補足】ジョブ情報（ログの根拠）が「今まさに対象としている実行試行」のものかを厳密に照合する。
  // 試行回数が違う（古い attempt のジョブ）や、完了時刻が新しすぎて放置時間の条件を満たさないジョブは不適格。
  // 別の試行のログで判断すると、すでに再実行済みの失敗に対して誤ったアクションを取ってしまう。
  it('binds job evidence to the exact live run attempt', () => {
    const t = target();
    const job = {
      id: t.jobId,
      run_id: t.runId,
      run_attempt: t.runAttempt,
      head_sha: t.headSha,
      name: t.checkName,
      status: 'completed',
      conclusion: 'failure',
      completed_at: '2026-07-12T07:20:00.000Z',
    };

    expect(eligibleAttemptJob(job, t, 2, { now: NOW })).toBe(true);
    expect(
      eligibleAttemptJob({ ...job, run_attempt: 1 }, t, 2, { now: NOW }),
    ).toBe(false);
    expect(
      eligibleAttemptJob(
        { ...job, completed_at: '2026-07-12T07:45:00.000Z' },
        t,
        2,
        { now: NOW },
      ),
    ).toBe(false);
  });

  // 【補足】argsMap（--key value 形式の引数解析）が、値の無いフラグをエラーにすること。
  it('rejects a command-line flag without a value', () => {
    expect(() => argsMap(['--repo'])).toThrow('missing value for --repo');
  });

  // 【補足】空白を含むパスにスクリプトをコピーして起動しても、「直接実行されたか」の判定（エントリーポイント判定）が
  // 正しく働き、main が動いて不正コマンドのエラー（終了コード 1）を出すこと。
  // パスの URL エンコード差異で判定が外れると、何もせず正常終了してしまうため。
  it('runs from an entry path containing spaces', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci flaky rerun-'));
    const script = join(dir, 'ci flaky rerun.mjs');
    try {
      copyFileSync(
        join(process.cwd(), '.github/scripts/ci-flaky-rerun.mjs'),
        script,
      );
      const result = spawnSync(process.execPath, [script, 'invalid'], {
        encoding: 'utf8',
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('command must be scan, act, or reset');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  // Windows cannot express this fixture: chmodSync sets no executable bit and
  // execFile cannot run an extensionless #!/bin/sh script (no PATHEXT match),
  // and the PATH join below is the POSIX spelling. Gate the case rather than
  // the file, so the rest of the driver suite still runs on the Windows lane —
  // which downgrades a test:scripts failure to a warning and would otherwise
  // deposit a permanent silent failure in its log.
  //
  // 日本語
  // Windows ではこのフィクスチャを再現できない。chmodSync は実行ビットを設定せず、execFile は拡張子なしの
  // #!/bin/sh スクリプトを実行できない（PATHEXT に一致しない）うえ、下の PATH の連結は POSIX 形式である。
  // ファイル全体ではなくこのケースだけを除外することで、残りのテストは Windows レーンでも実行される。
  // Windows レーンは test:scripts の失敗を警告に格下げするため、除外しないとログに恒常的な
  // 「気づかれない失敗」が残り続けてしまう。
  it.skipIf(process.platform === 'win32')(
    'spawns the pinned gh, never a bare name from PATH',
    async () => {
      // Every other GhClient test stubs api.gh, so none of them exercise the
      // spawn. On the shared pool a bare `gh` resolves through a PATH whose
      // directories the job uid can write, and this client runs with the bot PAT
      // in its environment — a co-tenant's gh would receive it.
      // 他の GhClient テストはすべて api.gh をスタブ化しているので、実際のプロセス起動（spawn）は検証されない。
      // 共有ランナープールでは、素の `gh` はジョブのユーザーが書き込める PATH 上のディレクトリから解決され、
      // このクライアントはボットの PAT（個人アクセストークン）を環境変数に持って動く。
      // つまり同居する他者が仕込んだ gh にトークンが渡ってしまう。
      // 【補足】検証方法: PATH の先頭に GH_TOKEN をファイルへ書き出す偽 gh（planted）を置き、
      // PATROL_GH で信頼できる gh（trusted）を指定する。trusted が実行され LEAKED ファイルが作られなければ合格。
      // finally で書き換えた環境変数を元に戻し、他のテストへ影響を残さない。
      const dir = mkdtempSync(join(tmpdir(), 'patrol-gh-'));
      const planted = join(dir, 'planted');
      const trusted = join(dir, 'trusted');
      mkdirSync(planted);
      mkdirSync(trusted);
      const leaked = join(dir, 'LEAKED');
      writeFileSync(
        join(planted, 'gh'),
        `#!/bin/sh\nprintf '%s' "\${GH_TOKEN:-}" > '${leaked}'\necho planted\n`,
      );
      writeFileSync(join(trusted, 'gh'), '#!/bin/sh\necho trusted\n');
      for (const d of [planted, trusted]) chmodSync(join(d, 'gh'), 0o755);
      const prevPath = process.env.PATH;
      const prevGh = process.env.PATROL_GH;
      const prevToken = process.env.GH_TOKEN;
      try {
        process.env.PATH = `${planted}:${prevPath}`;
        process.env.GH_TOKEN = 'SENTINEL-PAT-VALUE';
        process.env.PATROL_GH = join(trusted, 'gh');
        const api = new GhClient('QwenLM/qwen-code');
        await expect(api.gh(['api', 'user'])).resolves.toBe('trusted\n');
        expect(existsSync(leaked)).toBe(false);
      } finally {
        if (prevGh === undefined) delete process.env.PATROL_GH;
        else process.env.PATROL_GH = prevGh;
        if (prevToken === undefined) delete process.env.GH_TOKEN;
        else process.env.GH_TOKEN = prevToken;
        process.env.PATH = prevPath;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】gh api --paginate の出力（1 行 1 JSON）に空行が混じっても JSON.parse で落ちず、空行を無視すること。
  it('ignores empty lines in paginated comment output', async () => {
    const api = new GhClient('QwenLM/qwen-code');
    api.gh = async () => '{"body":"first"}\n\n{"body":"second"}\n';
    await expect(api.comments(42)).resolves.toEqual([
      { body: 'first' },
      { body: 'second' },
    ]);
  });

  it('keeps the status rollup out of the PR search query', async () => {
    // With statusCheckRollup in the list query, the search is one GraphQL
    // call costing matched PRs times their check runs. It began returning
    // HTTP 504 above ~30 matches and failed 100 consecutive scheduled scans;
    // the same search without the rollup answers in a second. Reading the
    // rollup per PR keeps every call small.
    // 一覧取得クエリに statusCheckRollup を含めると、検索は「該当 PR 数 × 各 PR のチェック数」のコストが
    // かかる 1 回の GraphQL 呼び出しになる。該当が約 30 件を超えると HTTP 504 を返し始め、
    // 定期スキャンが 100 回連続で失敗した。rollup なしの同じ検索なら 1 秒で返る。
    // rollup は PR ごとに個別に読むことで、各呼び出しを小さく保つ。
    // 【補足】スタブでは PR #8 の詳細取得を 502 で失敗させ、その PR だけ結果から落ちて
    // 全体は失敗しない（#7 だけ返る）ことも合わせて確認している。
    const api = new GhClient('QwenLM/qwen-code');
    const calls = [];
    api.gh = async (args) => {
      calls.push(args);
      if (args[1] === 'list') {
        return JSON.stringify([{ number: 7 }, { number: 8 }]);
      }
      if (args[2] === '8') {
        throw new Error('HTTP 502');
      }
      return JSON.stringify({ statusCheckRollup: [run()] });
    };
    await expect(api.prList('status:failure')).resolves.toEqual([
      { number: 7, statusCheckRollup: [run()] },
    ]);
    const listArgs = calls[0];
    expect(listArgs[listArgs.indexOf('--json') + 1].split(',')).not.toContain(
      'statusCheckRollup',
    );
    expect(calls).toHaveLength(3);
  });

  it('bounds how many PR detail reads run at once', async () => {
    // The patrol job has a ten-minute budget and this cost grows with the
    // open-PR count, so the fan-out is capped rather than unbounded.
    // パトロールのジョブには 10 分の時間予算があり、このコストはオープン PR 数に比例して増える。
    // そのため並列の読み取り（fan-out）は無制限にせず上限を設けている。
    // 【補足】スタブ内で同時実行数 inFlight の最大値 peak を計測し、並列化はされている（>1）が
    // PR_DETAIL_CONCURRENCY=5 を超えないことを確認する。
    const api = new GhClient('QwenLM/qwen-code');
    let inFlight = 0;
    let peak = 0;
    api.gh = async (args) => {
      if (args[1] === 'list') {
        return JSON.stringify(
          Array.from({ length: 12 }, (_, i) => ({ number: i + 1 })),
        );
      }
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return JSON.stringify({ statusCheckRollup: [run()] });
    };
    const result = await api.prList('status:failure');
    expect(result).toHaveLength(12);
    // Order survives the fan-out: the caller pairs rollups with PR numbers.
    // 並列化しても順序は保たれる。呼び出し側は rollup と PR 番号を対応付けて使うため。
    expect(result.map((pr) => pr.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(5);
  });

  // 【補足】currentPr（アクション直前の PR 最新状態の再取得）が --json の項目に number を含めること。
  // 番号が無いと、後続で対象 PR と一致するかの照合ができない。
  it('requests the PR number when refreshing current PR state', async () => {
    const api = new GhClient('QwenLM/qwen-code');
    let args = [];
    api.gh = async (nextArgs) => {
      args = nextArgs;
      return JSON.stringify({ ...pr(), state: 'OPEN' });
    };
    await api.currentPr(42);
    expect(args[args.indexOf('--json') + 1].split(',')).toContain('number');
  });

  it('passes --allow-escape-sequences so gh serves the colourised job log', async () => {
    // A current gh refuses the logs endpoint without the flag (exit 1, empty
    // stdout); without this the patrol's distillation is log-blind. Witness:
    // the bare call throws the refusal, the flagged call serves the log.
    // 最近の gh は、このフラグが無いとジョブログのエンドポイントを拒否する（exit 1、標準出力は空）。
    // フラグを付けないと、パトロールのログ要約処理はログを一切見られなくなる。
    // 検証: フラグ無しの呼び出しは拒否エラーを投げ、フラグ付きの呼び出しはログを返すスタブにしている。
    // 【補足】さらに、返ったログから ANSI エスケープシーケンス（\x1b[31m 等の色指定）が除去されていることも確認する。
    const api = new GhClient('QwenLM/qwen-code');
    const calls = [];
    api.gh = async (args) => {
      calls.push(args);
      if (!args.includes('--allow-escape-sequences')) {
        throw Object.assign(new Error('gh refused'), {
          stderr:
            'the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway',
        });
      }
      return '##[error]boom\n\x1b[31mcolored\x1b[0m\n';
    };
    const log = await api.jobLog(7);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      'api',
      '--allow-escape-sequences',
      'repos/QwenLM/qwen-code/actions/jobs/7/logs',
    ]);
    expect(log).toContain('##[error]boom');
    expect(log).toContain('colored');
    expect(log).not.toContain('\x1b');
  });

  // 【補足】逆に、古い gh でフラグが「unknown flag」と拒否された場合は、フラグ無しで呼び直すこと（後方互換）。
  it('falls back to the bare call for a gh without the flag', async () => {
    const api = new GhClient('QwenLM/qwen-code');
    const calls = [];
    api.gh = async (args) => {
      calls.push(args);
      if (args.includes('--allow-escape-sequences')) {
        throw Object.assign(new Error('gh failed'), {
          stderr: 'unknown flag: --allow-escape-sequences',
        });
      }
      return 'boom';
    };
    await expect(api.jobLog(7)).resolves.toBe('boom');
    expect(calls.at(-1)).toEqual([
      'api',
      'repos/QwenLM/qwen-code/actions/jobs/7/logs',
    ]);
  });

  // 【補足】unknown flag 以外のエラー（404 等）はフォールバックで握りつぶさず、そのまま呼び出し元へ投げること。
  it('propagates a log error that is not the unknown-flag refusal', async () => {
    const api = new GhClient('QwenLM/qwen-code');
    api.gh = async () => {
      throw Object.assign(new Error('HTTP 404'), { stderr: 'Not Found' });
    };
    await expect(api.jobLog(7)).rejects.toThrow('HTTP 404');
  });

  // 【補足】alreadyHandled: 同じ実行試行（attempt=2）にはマーカーがあるので「対応済み」。以下は対応済みにならない:
  //   - 新しい試行（attempt=3）、信頼するボット以外が書いたマーカー（なりすまし対策）、形式が壊れたマーカー。
  it('handles an exact run attempt once and allows a new attempt', () => {
    const comments = [markerComment()];
    expect(alreadyHandled(comments, target(), 'patrol-bot')).toBe(true);
    expect(
      alreadyHandled(comments, target({ runAttempt: 3 }), 'patrol-bot'),
    ).toBe(false);
    expect(alreadyHandled(comments, target(), 'someone-else')).toBe(false);
    const malformed = markerComment({
      body: markerComment().body.replace(' count=2', ' malformed count=2'),
    });
    expect(alreadyHandled([malformed], target(), 'patrol-bot')).toBe(false);
  });

  // 【補足】currentActionCount: 同じ head コミットへのアクション回数（上限 3 回の判定に使う）を数える。
  //   - マーカーの count=2 がそのまま返る。
  //   - マーカーが対象とした同じチェック（run 123）がその後成功していれば 0 にリセット。
  //   - 別の run（124）が成功しただけではリセットしない（2 のまま）。
  //   - head が変わった（新しいコミットが push された）なら 0 から数え直す。
  it('counts actions per head and resets after the handled check succeeds', () => {
    const comments = [markerComment()];
    expect(currentActionCount(pr(), comments, 'patrol-bot')).toBe(2);
    expect(
      currentActionCount(
        pr({
          statusCheckRollup: [
            run({
              conclusion: 'SUCCESS',
              completedAt: '2026-07-12T07:30:00.000Z',
            }),
          ],
        }),
        comments,
        'patrol-bot',
      ),
    ).toBe(0);
    expect(
      currentActionCount(
        pr({
          statusCheckRollup: [
            run({
              conclusion: 'SUCCESS',
              completedAt: '2026-07-12T07:30:00.000Z',
              detailsUrl:
                'https://github.com/QwenLM/qwen-code/actions/runs/124/job/2',
            }),
          ],
        }),
        comments,
        'patrol-bot',
      ),
    ).toBe(2);
    expect(
      currentActionCount(
        pr({ headRefOid: 'new-head' }),
        comments,
        'patrol-bot',
      ),
    ).toBe(0);
  });

  // 【補足】分類器が「この失敗は不安定なテストが原因」と特定したときの flakyTest 情報（ファイルとテスト名）のサンプル。
  // これがあると、再実行に加えて「テストを安定化（deflake）する」ための Issue を 1 件作る。
  const flaky = () => ({
    file: 'packages/core/src/utils/shell-ast-parser-lazy.test.ts',
    name: 'shellAstParser lazy runtime › loads web-tree-sitter on first use',
  });

  // 【補足】deflake Issue の重複防止キーが (file, name) の組から決まり、同じ入力なら同じ値、
  // どちらかが違えば別の値になること。マーカー形式と Issue 本文の内容も確認する。
  it('keys deflake dedup on (file, name), stable and collision-free', () => {
    expect(deflakeKey(flaky())).toBe(deflakeKey(flaky()));
    expect(deflakeKey({ ...flaky(), name: 'other test' })).not.toBe(
      deflakeKey(flaky()),
    );
    expect(deflakeKey({ ...flaky(), file: 'other.test.ts' })).not.toBe(
      deflakeKey(flaky()),
    );
    expect(deflakeMarker(flaky())).toBe(
      `<!-- qwen-deflake key=${deflakeKey(flaky())} -->`,
    );
    // The issue body carries the marker, the SKILL pointer, and the collapsed
    // Chinese — everything the autofix issue flow needs to produce the fix.
    // Issue 本文には、マーカー・SKILL（.qwen/skills/deflake/SKILL.md）への案内・折りたたまれた中国語説明が入る。
    // これらは、Issue をもとに自動修正（autofix）フローが修正を作るのに必要な情報のすべてである。
    const body = deflakeIssueBody(
      flaky(),
      { reason_en: 'timed out', reason_zh: '超时' },
      { prNumber: 42, runId: 99, repo: 'QwenLM/qwen-code' },
    );
    expect(body).toContain(deflakeMarker(flaky()));
    expect(body).toContain('.qwen/skills/deflake/SKILL.md');
    expect(body).toContain(flaky().file);
    expect(body).toContain('<summary>中文说明</summary>');
    expect(body).toContain('/actions/runs/99');
  });

  // 【補足】flakyTest 付きの rerun 判断で、deflake Issue がちょうど 1 件だけ作られること。
  // ラベル status/ready-for-agent と autofix/approved により、別の自動修正エージェントが Issue を拾う。
  // 同じテストの Issue が既にオープンなら 2 件目は作らない（冪等性: 何度実行しても結果が同じ）。
  it('opens ONE deflake issue for a confirmed flaky test, deduped', async () => {
    const c = client();
    await actOnDecision(c, target(), decision({ flakyTest: flaky() }));
    // Reran, marked, checked for an existing issue, then created one.
    // 再実行 → マーカー付きコメント → 既存 Issue の確認 → Issue 作成、の順で呼ばれる。
    expect(c.calls.map((call) => call[0])).toEqual([
      'rerunFailedJobs',
      'comment',
      'hasOpenIssueWithMarker',
      'createIssue',
    ]);
    const created = c.calls.find((call) => call[0] === 'createIssue')[1];
    expect(created.title).toBe(
      'deflake: packages/core/src/utils/shell-ast-parser-lazy.test.ts › shellAstParser lazy runtime › loads web-tree-sitter on first use',
    );
    expect(created.labels).toEqual([
      'status/ready-for-agent',
      'autofix/approved',
    ]);
    expect(created.body).toContain(deflakeMarker(flaky()));
    expect(created.body).toContain('.qwen/skills/deflake/SKILL.md');
    expect(created.body).toContain('<details>');
    expect(created.body).toContain('中文说明');
    // Idempotent: an already-open deflake issue for this test → no second issue.
    // 冪等: このテストの deflake Issue が既にオープンなら、2 件目は作らない。
    const seen = client({
      async hasOpenIssueWithMarker() {
        return true;
      },
    });
    await actOnDecision(seen, target(), decision({ flakyTest: flaky() }));
    // Existing open issue → deduped: it reran, but created NO second issue.
    // 既存のオープン Issue あり → 重複排除: 再実行はしたが、2 件目の Issue は作っていない。
    expect(seen.calls.map((call) => call[0])).toEqual([
      'rerunFailedJobs',
      'comment',
    ]);
    expect(seen.calls.map((call) => call[0])).not.toContain('createIssue');
  });

  // 【補足】ランナーのタイムアウト等インフラ起因の再実行（flakyTest なし）では Issue 関連の API を一切呼ばないこと。
  it('never opens a deflake issue for an infra rerun (no flakyTest)', async () => {
    const c = client();
    await actOnDecision(c, target(), decision());
    expect(c.calls.map((call) => call[0])).not.toContain('createIssue');
    expect(c.calls.map((call) => call[0])).not.toContain(
      'hasOpenIssueWithMarker',
    );
  });

  it('never lets a malformed flakyTest drop the valid rerun', async () => {
    // The rerun is valid independently of flakyTest, so a malformed one only
    // skips the deflake issue — it must NEVER gate the primary action.
    // 再実行は flakyTest とは無関係に正当なので、flakyTest が不正なら deflake Issue を作らないだけにする。
    // 主たるアクション（再実行）の実行可否を flakyTest が左右することは絶対にあってはならない。
    for (const bad of [
      null,
      { file: '', name: 'x' },
      { file: 'a.test.ts' }, // missing name （name が無い）
      { file: 'a.test.ts', name: 42 },
      { file: 'a'.repeat(201), name: 'x' }, // over-length file （file が長すぎる）
      { file: 'a.test.ts', name: 'y'.repeat(201) }, // over-length name （name が長すぎる）
    ]) {
      const c = client();
      await actOnDecision(c, target(), decision({ flakyTest: bad }));
      const kinds = c.calls.map((call) => call[0]);
      expect(kinds).toContain('rerunFailedJobs');
      expect(kinds).toContain('comment');
      expect(kinds).not.toContain('createIssue');
    }
  });

  // 【補足】file と name を連結した Issue タイトルが長すぎると GitHub API が拒否するため、240 文字以内に切り詰めること。
  it('truncates a very long deflake title to GitHub-safe length', async () => {
    const c = client();
    const longFlaky = { file: 'x'.repeat(150), name: 'y'.repeat(150) };
    await actOnDecision(c, target(), decision({ flakyTest: longFlaky }));
    const created = c.calls.find((call) => call[0] === 'createIssue')?.[1];
    expect(created).toBeTruthy();
    expect(created.title.length).toBeLessThanOrEqual(240);
  });

  it('neutralizes backticks in the test path/name so the issue body cannot inject markup', async () => {
    // A backtick in a file path (valid on Linux) or name would break out of
    // the inline code span and turn `@user` into a live mention. The body must
    // strip them so file/name stay inert.
    // ファイルパス（Linux では有効）やテスト名にバッククォートがあると、インラインコード（`...`）の外に抜け出し、
    // `@user` が本物のメンション（通知）になってしまう。本文ではバッククォートを取り除き、無害な文字列に保つ。
    const evil = { file: 'x`@ghost`y.test.ts', name: 'boom `@owner` case' };
    const body = deflakeIssueBody(
      evil,
      { reason_en: 'x', reason_zh: 'x' },
      {
        prNumber: 1,
        runId: 2,
      },
    );
    expect(body).not.toContain('`@ghost`');
    expect(body).not.toContain('`@owner`');
    // The whole marker + SKILL pointer survive intact.
    // マーカー全体と SKILL への案内は欠けずに残っている。
    expect(body).toContain(deflakeMarker(evil));
    expect(body).toContain('.qwen/skills/deflake/SKILL.md');
  });

  // 【補足】Issue 本文の実行ログへのリンクが、第 4 引数で渡したリポジトリ（フォーク等）を指すこと。
  // 上流の QwenLM/qwen-code を決め打ちすると、フォークで動かしたときにリンク切れになる。
  it('points the run link at the patrol repo, not a hardcoded upstream', async () => {
    const body = deflakeIssueBody(
      flaky(),
      { reason_en: 'x', reason_zh: 'x' },
      { prNumber: 7, runId: 42 },
      'my-fork/qwen-code',
    );
    expect(body).toContain(
      'https://github.com/my-fork/qwen-code/actions/runs/42',
    );
    expect(body).not.toContain('QwenLM/qwen-code/actions/runs/42');
  });

  it('keeps the rerun when deflake issue creation fails (best-effort)', async () => {
    const c = client({
      async createIssue() {
        throw new Error('502 from GitHub');
      },
    });
    // Must not throw: the rerun + marker already succeeded.
    // 例外を投げてはいけない: 再実行とマーカー投稿はすでに成功している（Issue 作成はベストエフォート）。
    await actOnDecision(c, target(), decision({ flakyTest: flaky() }));
    const kinds = c.calls.map((call) => call[0]);
    expect(kinds).toContain('rerunFailedJobs');
    expect(kinds).toContain('comment');
  });

  // 【補足】再実行を先に行ってからコメントを投稿すること（再実行に失敗したのに「再実行した」と告知しないため）。
  // コメント本文は英語の理由 → 折りたたみ（<details>）内に中国語、末尾にマーカー、という形式であることも確認する。
  // 'No Update Branch' は「ブランチ更新（Update Branch）は不要、同じコミットで再実行した」という案内文。
  it('reruns before posting the visible rerun notice', async () => {
    const c = client();
    await actOnDecision(c, target(), decision());
    expect(c.calls.map((call) => call[0])).toEqual([
      'rerunFailedJobs',
      'comment',
    ]);
    const body = c.calls[1][2];
    expect(body).toContain('runner timeout');
    expect(body).toContain('re-run on the same commit');
    expect(body).toContain('No Update Branch');
    expect(body).toContain('<summary>中文说明</summary>');
    expect(body).toContain('runner 超时');
    expect(body.split('</details>').length - 1).toBe(1);
    expect(body).toMatch(/<!-- .*action=rerun.* -->$/);
  });

  it('keeps markers parseable inside the visible notices', async () => {
    // The visible text must not break dedup or the per-head action count:
    // both read the marker back out of the posted comment body.
    // 人が読む本文がマーカーの解析を壊してはいけない。重複排除（alreadyHandled）も head ごとのアクション回数
    // （currentActionCount）も、投稿したコメント本文からマーカーを読み戻して判断するため。
    // 【補足】実際に投稿された本文を再びコメントとして読み込ませ、往復（round-trip）で整合することを確認する。
    const c = client();
    await actOnDecision(c, target(), decision());
    const posted = {
      body: c.calls.find((call) => call[0] === 'comment')[2],
      createdAt: '2026-07-12T07:25:00.000Z',
      author: { login: 'patrol-bot' },
    };
    expect(alreadyHandled([posted], target(), 'patrol-bot')).toBe(true);
    expect(currentActionCount(pr(), [posted], 'patrol-bot')).toBe(1);
  });

  // 【補足】action=comment（再実行しても直らない確定的な失敗）では、再実行せずコメント 1 件だけを投稿すること。
  it('posts deterministic failures in English with folded Chinese', async () => {
    const c = client();
    await actOnDecision(
      c,
      target(),
      decision({
        action: 'comment',
        reason_en: 'TypeScript cannot resolve the imported module.',
        reason_zh: 'TypeScript 无法解析导入模块。',
      }),
    );
    expect(c.calls).toHaveLength(1);
    const body = c.calls[0][2];
    expect(body).toContain('TypeScript cannot resolve');
    expect(body).toContain('<details>');
    expect(body).toContain('TypeScript 无法解析');
    expect(body).toContain('action=comment');
    // Pin the bilingual placement, not just the presence of both strings:
    // English before the fold, Chinese inside it.
    // 両言語の文字列が「含まれる」だけでなく、配置まで固定する: 英語は折りたたみの前、中国語は折りたたみの中。
    const enIndex = body.indexOf('TypeScript cannot resolve');
    const foldIndex = body.indexOf('<summary>中文说明</summary>');
    const zhIndex = body.indexOf('TypeScript 无法解析');
    expect(enIndex).toBeLessThan(foldIndex);
    expect(foldIndex).toBeLessThan(zhIndex);
    expect(body.split('</details>').length - 1).toBe(1);
  });

  // 【補足】no_action（分類器の確信度が低い）でも「自動分類できなかったので人が確認してほしい」という
  // コメントとマーカーを残すこと。マーカーが無いと、次の巡回で同じ失敗を何度も分類し直してしまう。
  it('records no_action with a visible manual-review notice', async () => {
    const c = client();
    await actOnDecision(
      c,
      target(),
      decision({ action: 'no_action', confidence: 'low' }),
    );
    expect(c.calls).toHaveLength(1);
    const body = c.calls[0][2];
    expect(body).toContain('could not be confidently classified');
    expect(body).toContain('runner timeout');
    expect(body).toContain('<summary>中文说明</summary>');
    expect(body).toContain('未采取自动动作');
    expect(body.split('</details>').length - 1).toBe(1);
    expect(body).toMatch(/<!-- .*action=no_action.* -->$/);
  });

  // 【補足】分類器（LLM）の出力は信頼できないため、次のような判断は何もせず捨てること（calls が空）:
  //   null/空オブジェクト、許可外のアクション（delete_branch, update_branch）、確信度 low の rerun、
  //   対象と一致しない failureKey や runAttempt、長すぎる・空の理由文。
  it('rejects malformed, unsafe, or mismatched decisions', async () => {
    for (const invalid of [
      null,
      {},
      decision({ action: 'delete_branch' }),
      decision({ confidence: 'low' }),
      decision({ failureKey: 'wrong-key' }),
      decision({ runAttempt: 3 }),
      decision({ action: 'update_branch' }),
      decision({ reason_en: 'x'.repeat(201) }),
      decision({ reason_en: '' }),
      decision({ reason_zh: ' ' }),
    ]) {
      const c = client();
      await actOnDecision(c, target(), invalid);
      expect(c.calls).toEqual([]);
    }
  });

  it('neutralizes mentions and markup copied into visible reasons', async () => {
    // All three actions now surface the reason in a visible comment, so the
    // escaping must hold for every action, not just `comment`.
    // 3 種類のアクションすべてが理由文を人の目に見えるコメントに出すようになったので、
    // エスケープは `comment` だけでなく全アクションで効いていなければならない。
    // 【補足】@ の直後にゼロ幅スペース（​）を挟んでメンション通知を無効化し、< > は HTML エンティティに変換する。
    // </details> を注入されると折りたたみ構造が壊れるため、これも無害化されることを確認している。
    for (const action of ['rerun', 'comment', 'no_action']) {
      const c = client();
      await actOnDecision(
        c,
        target(),
        decision({
          action,
          confidence: action === 'no_action' ? 'low' : 'high',
          reason_en: '@qwen-maintainers <script>alert(1)</script>',
          reason_zh: '@全体成员 </details>',
        }),
      );
      const body = c.calls.find((call) => call[0] === 'comment')[2];
      expect(body).toContain('@\u200bqwen-maintainers');
      expect(body).toContain('&lt;script&gt;');
      expect(body).toContain('@\u200b全体成员 &lt;/details&gt;');
    }
  });

  it('strips bidi overrides that could visually rewrite a notice', async () => {
    // The reason is classifier output derived from untrusted logs; a bidi
    // override could make "no Update Branch needed" read as its opposite.
    // Every member of the Unicode Bidi_Control set is also fed individually
    // so narrowing the strip class cannot survive this pin.
    // 理由文は信頼できないログから分類器が生成したものであり、双方向テキスト制御文字（bidi override）を
    // 使われると「Update Branch は不要」が逆の意味に見えるよう表示を書き換えられる恐れがある。
    // Unicode の Bidi_Control 集合の全文字を 1 つずつ個別にも入力するので、除去対象の文字クラスを
    // 狭める変更をするとこのテストで必ず検出される。
    const bidiControls = [
      '\u061C',
      '\u200E',
      '\u200F',
      '\u202A',
      '\u202B',
      '\u202C',
      '\u202D',
      '\u202E',
      '\u2066',
      '\u2067',
      '\u2068',
      '\u2069',
    ];
    for (const action of ['rerun', 'comment', 'no_action']) {
      const confidence = action === 'no_action' ? 'low' : 'high';
      const c = client();
      await actOnDecision(
        c,
        target(),
        decision({
          action,
          confidence,
          reason_en: 'safe \u202Ereversed\u202C text',
          reason_zh: '安全 \u2066隔离\u2069 \u061C文本',
        }),
      );
      const body = c.calls.find((call) => call[0] === 'comment')[2];
      expect(body).not.toMatch(
        /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/,
      );
      expect(body).toContain('safe reversed text');
      expect(body).toContain('安全 隔离 文本');
      for (const ch of bidiControls) {
        const cc = client();
        await actOnDecision(
          cc,
          target(),
          decision({
            action,
            confidence,
            reason_en: `a${ch}b`,
            reason_zh: `a${ch}b`,
          }),
        );
        const single = cc.calls.find((call) => call[0] === 'comment')[2];
        expect(single).not.toContain(ch);
        expect(single).toContain('ab');
      }
    }
  });

  it('collapses newlines so a reason cannot open a block-level fence', async () => {
    // A line-start fence in a reason swallows the folded Chinese block and
    // renders the tracking marker as visible code; keep reasons single-line.
    // 理由文の行頭にコードフェンス（```）があると、折りたたんだ中国語ブロックを飲み込み、
    // 追跡用マーカーまで見えるコードとして表示されてしまう。理由文は改行を空白に置換して 1 行に保つ。
    // 【補足】最後に alreadyHandled で、マーカーが引き続き解析可能であることも確認している。
    for (const action of ['rerun', 'comment', 'no_action']) {
      const c = client();
      await actOnDecision(
        c,
        target(),
        decision({
          action,
          confidence: action === 'no_action' ? 'low' : 'high',
          reason_en: 'npm error:\n```\nnpm error code ETIMEDOUT',
          reason_zh: 'npm 错误：\n```\nnpm error code ETIMEDOUT',
        }),
      );
      const body = c.calls.find((call) => call[0] === 'comment')[2];
      expect(body).not.toMatch(/^```/m);
      expect(body).toContain('npm error: ``` npm error code ETIMEDOUT');
      expect(body.split('</details>').length - 1).toBe(1);
      const posted = {
        body,
        createdAt: '2026-07-12T07:25:00.000Z',
        author: { login: 'patrol-bot' },
      };
      expect(alreadyHandled([posted], target(), 'patrol-bot')).toBe(true);
    }
  });

  // 【補足】同じ head コミットに対して既に 3 回（MAX_ACTIONS）アクションしていれば、それ以上何もしないこと。
  // 本当に壊れている PR で再実行を無限に繰り返し、CI 資源を浪費するのを防ぐ上限。
  it('stops after three actions on the same head', async () => {
    const c = client({
      async comments() {
        return [
          markerComment({
            body: markerComment()
              .body.replace('attempt=2', 'attempt=1')
              .replace('count=2', 'count=3'),
          }),
        ];
      },
    });
    await actOnDecision(c, target(), decision());
    expect(c.calls).toEqual([]);
  });

  // 【補足】scan から act までの間に状況が変わった場合は何もしないこと（アクション直前に最新状態を再確認する）。
  // 対象ケース: PR がクローズ / 新しいコミットが push / ドラフト化 / ベースブランチ変更 /
  // 同じチェックがより新しいジョブ（job/2）に置き換わった / run がすでに成功している。
  it('does nothing when the PR or failure is no longer current', async () => {
    const changedPr = (overrides) =>
      client({
        async currentPr() {
          return { ...pr(), state: 'OPEN', ...overrides };
        },
      });
    const cases = [
      client({
        async currentPr() {
          return { ...pr(), state: 'CLOSED' };
        },
      }),
      changedPr({ headRefOid: 'new-head' }),
      changedPr({ isDraft: true }),
      changedPr({ baseRefName: 'release' }),
      changedPr({
        statusCheckRollup: [
          run({
            detailsUrl:
              'https://github.com/QwenLM/qwen-code/actions/runs/123/job/2',
          }),
        ],
      }),
      client({
        async run() {
          return {
            status: 'completed',
            conclusion: 'success',
            head_sha: 'abc123',
            run_attempt: 2,
          };
        },
      }),
    ];
    for (const c of cases) {
      await actOnDecision(c, target(), decision());
      expect(c.calls).toEqual([]);
    }
  });

  // 【補足】actOnDecisions（複数判断の一括適用）の性質を確認する:
  //   - PR #42 の再実行が API エラーで失敗しても、PR #43 の処理は独立して続行される（1 件の失敗で全体を止めない）。
  //   - 同じ判断 decision() が 2 回来ても重複排除され、#42 の再実行は 1 回だけ。
  //   - #42 は再実行に失敗したのでコメントは出さず、コメントは #43 の 1 件のみ。
  it('applies a bounded batch independently and deduplicates decisions', async () => {
    const c = client({
      async rerunFailedJobs(runId) {
        c.calls.push(['rerunFailedJobs', runId]);
        if (runId === 123) throw new Error('temporary API failure');
      },
      async currentPr(prNumber) {
        return {
          ...pr({
            number: prNumber,
            headRefOid: prNumber === 42 ? 'abc123' : 'def456',
            statusCheckRollup: [
              run({
                detailsUrl: `https://github.com/QwenLM/qwen-code/actions/runs/${prNumber === 42 ? 123 : 124}/job/1`,
              }),
            ],
          }),
          state: 'OPEN',
        };
      },
      async run(runId) {
        return {
          status: 'completed',
          conclusion: 'failure',
          head_sha: runId === 123 ? 'abc123' : 'def456',
          run_attempt: 2,
        };
      },
    });
    const second = target({ prNumber: 43, headSha: 'def456', runId: 124 });
    const secondDecision = decision({
      prNumber: 43,
      headSha: 'def456',
      runId: 124,
    });
    await actOnDecisions(
      c,
      [target(), second],
      [decision(), decision(), secondDecision],
    );
    expect(c.calls.filter((call) => call[0] === 'rerunFailedJobs')).toEqual([
      ['rerunFailedJobs', 123],
      ['rerunFailedJobs', 124],
    ]);
    expect(c.calls.filter((call) => call[0] === 'comment')).toHaveLength(1);
  });

  it('fails the round when a non-empty decision list matches no candidate', async () => {
    // The hollow-green shape the workflow's verdict step cannot catch: validate
    // sees a non-empty array and sets has_decisions=true, so the verdict step is
    // skipped, act prints "no candidate" per entry and exits 0. The consumer has
    // to close the loop. `{"pr":123,"action":"rerun"}` is exactly the shape a
    // model emits when it ignores the five-field key.
    // ワークフローの判定（verdict）ステップでは検出できない「中身の無い成功（hollow green）」の形:
    // validate ステップは空でない配列を見て has_decisions=true にするので verdict ステップはスキップされ、
    // act は各要素について「候補なし」と出力して exit 0 で終わる。だから受け手（act 側）で検出する必要がある。
    // `{"pr":123,"action":"rerun"}` は、モデルが 5 項目のキーを無視したときにまさに出力する形である。
    const c = client();
    await expect(
      actOnDecisions(c, [target()], [{ pr: 123, action: 'rerun' }]),
    ).rejects.toThrow(/addressed no actionable candidate/);
    expect(c.calls).toEqual([]);

    // A mistyped headSha is the same failure, not a per-decision skip.
    // headSha の誤記も同じ失敗として扱う（その判断だけをスキップして成功扱いにはしない）。
    const c2 = client();
    await expect(
      actOnDecisions(c2, [target()], [decision({ headSha: 'f'.repeat(40) })]),
    ).rejects.toThrow(/addressed no actionable candidate/);
    expect(c2.calls).toEqual([]);

    // Keys can all match while the schema rejects every entry. actOnDecision
    // returns silently on that check, so counting key resolution would report
    // success on a round that acted on nothing.
    // キーがすべて一致しても、スキーマ検証で全件が弾かれることはある。actOnDecision はその検証で
    // 黙って return するので、「キーが一致した件数」で数えると、何も実行していない回を成功と報告してしまう。
    // 【補足】例: 確信度 low の rerun、長すぎる理由文、runId が数値でなく文字列。
    for (const invalid of [
      decision({ action: 'rerun', confidence: 'low' }),
      decision({ reason_en: 'x'.repeat(240) }),
      decision({ runId: String(target().runId) }),
    ]) {
      const cx = client();
      await expect(actOnDecisions(cx, [target()], [invalid])).rejects.toThrow(
        /addressed no actionable candidate/,
      );
      expect(cx.calls).toEqual([]);
    }

    // no_action IS an act: it posts the "could not be confidently classified"
    // marker, so it must not be counted as nothing done.
    // no_action も「実行した」に含まれる。「自動分類できなかった」旨のマーカーを投稿するので、何もしなかったとは数えない。
    const cNoAction = client();
    await expect(
      actOnDecisions(
        cNoAction,
        [target()],
        [decision({ action: 'no_action', confidence: 'low' })],
      ),
    ).resolves.toBeUndefined();
    expect(cNoAction.calls.some((call) => call[0] === 'comment')).toBe(true);

    // An empty list is still a legitimate no-op: the workflow's verdict step
    // owns that case, and the consumer must not throw on it.
    // 空のリストは正当な「何もしない」である。そのケースはワークフローの verdict ステップが扱うので、受け手は例外を投げない。
    const c3 = client();
    await expect(actOnDecisions(c3, [target()], [])).resolves.toBeUndefined();
    expect(c3.calls).toEqual([]);
  });

  it('keeps a matched decision that failed per-target from failing the round', async () => {
    // A candidate superseded between scan and act must not fail the round. It
    // still counts as matched, because the decision addressed a real target.
    // scan と act の間に置き換わった候補などで個別処理が失敗しても、その回全体を失敗にしてはいけない。
    // 判断は実在する対象を指していたので「一致した」として数える（上の hollow green とは区別する）。
    const c = client({
      async rerunFailedJobs() {
        throw new Error('temporary API failure');
      },
    });
    await expect(
      actOnDecisions(c, [target()], [decision()]),
    ).resolves.toBeUndefined();
  });

  // 【補足】reset モード: 対応済みのチェックが成功したら、action=reset・count=0 のマーカーだけのコメントを投稿すること。
  // 回数のリセットをコメントとして永続化しておかないと、後で同じ head が再び失敗したとき古い count が使われてしまう。
  it('persists a zero-count reset marker after success', async () => {
    const c = client({
      async comments() {
        return [markerComment()];
      },
    });
    await resetSuccessfulFailures(c, [
      pr({
        statusCheckRollup: [
          run({
            conclusion: 'SUCCESS',
            completedAt: '2026-07-12T07:30:00.000Z',
          }),
        ],
      }),
    ]);
    expect(c.calls).toEqual([
      [
        'comment',
        42,
        expect.stringMatching(/^<!-- .*action=reset.*count=0.* -->$/),
      ],
    ]);
  });

  // 【補足】fileSha256: 分類器への入力ファイルのハッシュ。内容が変われば値も変わる（後述の改ざん検知に使う）。
  // fingerprint: 失敗の指紋（failureKey の元）。数字や 16 進のような実行ごとに変わる部分と大文字小文字を正規化し、
  // 「同じ種類の失敗」は同じ値、別のチェック（Lint）なら別の値になることを確認する。
  it('hashes classifier inputs and fingerprints failures deterministically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-flaky-rerun-'));
    const path = join(dir, 'input.json');
    try {
      writeFileSync(path, '{"candidates":[]}\n');
      const before = fileSha256(path);
      writeFileSync(path, '{"candidates":[1]}\n');
      expect(fileSha256(path)).not.toBe(before);
    } finally {
      rmSync(dir, { recursive: true });
    }
    expect(fingerprint(target(), 'Error 123 at deadbeef')).toBe(
      fingerprint(target(), 'error 456 at cafebabe'),
    );
    expect(fingerprint(target(), 'Error 12345678')).toBe(
      fingerprint(target(), 'Error 456'),
    );
    expect(fingerprint(target(), 'timeout')).not.toBe(
      fingerprint(target({ checkName: 'Lint' }), 'timeout'),
    );
  });

  // 【補足】skillLog: CI ログから分類器（LLM）へ渡す抜粋を作る関数。ここでは次を確認する:
  //   - 量の上限: 120 行以内、1 行 300 文字以内（LLM のコンテキストとコストを抑える）。
  //   - 秘匿情報の伏せ字化（redact）: 秘密鍵、Bearer トークン、JWT、GitHub/AWS/npm/OpenAI 形式のキー、
  //     Cookie、URL のユーザー情報、環境変数・JSON の password/secret 値。外部 LLM へ秘密を送らないため。
  //   - 失敗の本質を示す行（TypeError ...）は残ること。
  it('bounds and redacts untrusted classifier evidence', () => {
    const evidence = skillLog(
      [
        '-----BEGIN PRIVATE KEY-----',
        'private-material',
        '-----END PRIVATE KEY-----',
        'Authorization: Bearer bearer-secret',
        'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturevalue',
        'ghp_abcdef1234567890',
        'TypeError: ensureTool is not a function',
        ...Array.from({ length: 220 }, (_, index) => `line-${index}`),
        'x'.repeat(600),
        'AKIAABCDEFGHIJKLMNOP',
        'npm_abcdefghijklmnopqrst',
        'sk-abcdefghijklmnopqrst',
        'Cookie: session=cookie-secret',
        'https://user:url-secret@example.com/path',
        'API_SECRET=env-secret',
        '"db_password": "quoted-secret"',
      ].join('\n'),
    );
    const lines = evidence.split('\n');
    expect(lines.length).toBeLessThanOrEqual(120);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(
      300,
    );
    expect(evidence).not.toContain('private-material');
    expect(evidence).not.toContain('bearer-secret');
    expect(evidence).not.toContain('eyJhbGci');
    expect(evidence).not.toContain('abcdef1234567890');
    for (const secret of [
      'ABCDEFGHIJKLMNOP',
      'abcdefghijklmnopqrst',
      'cookie-secret',
      'url-secret',
      'env-secret',
      'quoted-secret',
    ]) {
      expect(evidence).not.toContain(secret);
    }
    expect(evidence).toContain('TypeError: ensureTool is not a function');
  });

  // 【補足】ここから先の skillLog テスト群の前提知識。skillLog の処理順は次のとおり:
  //   1. 第 1 パス redactLog: 制御文字が残ったままの生ログに伏せ字化ルール（正規表現）を適用する。
  //   2. 失敗を示す行（##[error], FAIL, AssertionError 等）とその前後、末尾 20 行を選ぶ。
  //   3. 選んだ行の「連続する塊」ごとに、制御文字（\r, \b, \x0b, bidi 等）を除去（strip）する。
  //   4. 第 2 パス redactWeldedTokens: 除去によって分断されていた断片がくっついた（weld された）秘密を再度伏せ字化する。
  // 難しいのは「除去で文字がくっつくこと」。例: 'npm_\rABC...' は第 1 パスでは \r で分断されて検出できないが、
  // 除去後は 'npm_ABC...' になるので第 2 パスで消す必要がある。一方で、第 2 パスの規則が貪欲すぎると
  // 次の行の '##[error]...'（分類器に見せたい失敗本体）まで飲み込んで消してしまう。
  // 以降のテストは「秘密は漏らさない」と「失敗行は消さない」の両立を、多数の境界ケースで固定している。
  it('strips terminal controls after redaction, not before', () => {
    // A bare \r supplies the word boundary \bnpm_ needs: stripping controls
    // before redactLog would concatenate `x` onto the token and leak it. The
    // strip must also cover backspace and friends, not just CR.
    // 単独の \r（キャリッジリターン）が、正規表現 \bnpm_ に必要な単語境界を作っている。
    // redactLog の前に制御文字を除去すると `x` とトークンがくっつき（xnpm_...）、伏せ字化されずに漏れる。
    // また除去対象は CR だけでなく、バックスペース（\b）などの制御文字全般でなければならない。
    // 【補足】ここでの「制御文字の除去（strip）」は、端末の上書き表示で偽の文字列（SPOOFED）を見せる手口への対策でもある。
    const evidence = skillLog(
      '##[error]Downloading pkg 42% x\rnpm_ABCDEFGHIJKLMNOPQRSTUV0123 installed\b\bSPOOFED\x0b\u202E\n',
    );
    expect(evidence).toContain('[redacted]');
    expect(evidence).not.toContain('npm_ABCDEFGHIJKLMNOPQRSTUV0123');
    expect(evidence).toContain('installedSPOOFED');
    expect(evidence).not.toContain('\r');
    expect(evidence).not.toContain('\b');
    expect(evidence).not.toContain('\x0b');
    expect(evidence).not.toContain('\u202E');
  });

  it('redacts a credential split by a control byte once the strip rejoins it', () => {
    // A control INSIDE the token defeats \bnpm_… on the first pass (only the
    // short prefix precedes it); deleting the control welds the fragments into
    // a contiguous token, so a second redaction pass must still scrub it.
    // トークンの「内部」に制御文字があると、第 1 パスの \bnpm_… は一致しない（制御文字の前には短い接頭辞しかない）。
    // 制御文字を削除すると断片がつながって 1 つのトークンになるので、第 2 パスで必ず消さなければならない。
    const evidence = skillLog(
      '##[error]npm_\rABCDEFGHIJKLMNOPQRSTUV0123 done\n',
    );
    expect(evidence).toContain('[redacted]');
    expect(evidence).not.toContain('npm_ABCDEFGHIJKLMNOPQRSTUV0123');
  });

  it('redacts a welded credential whose leading boundary the strip also removed', () => {
    // The strip deletes the CR in front of the token as well as the one inside
    // it, so the second pass sees `xnpm_…`: the first pass had a boundary but
    // no token, and \b has nothing to match once the fragments are welded.
    // 除去処理はトークン内部の CR だけでなく直前の CR も消すので、第 2 パスには `xnpm_…` が見える。
    // 第 1 パスでは境界はあったがトークンが分断されており、くっついた後は \b（単語境界）が一致しない。
    // 【補足】そのため第 2 パスの規則は \b を付けていない（過剰に伏せ字化する方向が安全側）。
    const evidence = skillLog(
      '##[error]Downloading x\rnpm_\rABCDEFGHIJKLMNOPQRSTUV0123 installed\n',
    );
    expect(evidence).toContain('[redacted]');
    expect(evidence).not.toContain('npm_ABCDEFGHIJKLMNOPQRSTUV0123');
  });

  it('keeps the failure line that follows a CR-terminated header', () => {
    // The header rules are bounded by \r as well as \n, which is what keeps
    // them off the next line. Re-running them after the strip deleted every
    // \r would swallow everything up to the next newline — including the
    // ##[error] line the excerpt exists to show, leaving only noise.
    // ヘッダー系の規則（Cookie: など、値を行末まで伏せる）は \n だけでなく \r でも止まるので、次の行に及ばない。
    // 制御文字除去で \r が消えた後にこれらを再適用すると、次の改行までをすべて飲み込み、
    // 抜粋が見せるべき ##[error] 行まで消えてノイズしか残らない。
    // 【補足】そのため Cookie:/Authorization: の規則は第 2 パスに含めていない。
    const noise = Array.from({ length: 30 }, (_, i) => `noise line ${i}`).join(
      '\n',
    );
    const evidence = skillLog(
      `${noise}\nCookie: sid=abc\r##[error]AssertionError: real failure\n${noise}`,
    );
    expect(evidence).toContain('##[error]AssertionError: real failure');
    expect(evidence).toContain('Cookie: [redacted]');
    expect(evidence).not.toContain('sid=abc');
  });

  it('keeps the failure line after a CR-terminated value of a whitespace-bounded rule', () => {
    // Bearer's \S+ and the env rule's [^"',\s}]+ also stop at \r, so the strip
    // welds their value onto the next logical line just like the header rules.
    // The post-strip value is a tempered token that stops before the ##[error]
    // marker, so the weld cannot carry the value over the marker and the
    // excerpt keeps the failure it was fetched for.
    // Bearer の \S+ や環境変数規則の [^"',\s}]+ も \r で止まるので、ヘッダー規則と同様に、除去によって
    // 値が次の論理行とくっつく。第 2 パスの値は ##[error] マーカーの手前で止まる「抑制付きトークン
    // （tempered token: 否定先読み (?!##\[error\]) で特定文字列をまたがないようにした繰り返し）」なので、
    // くっついても値がマーカーを越えて伸びることはなく、抜粋は本来見せたい失敗行を保持する。
    // 【補足】\r だけでなく \x0b（垂直タブ）・\x0c（改ページ）でも同じことを確認している。
    const noise = Array.from({ length: 30 }, (_, i) => `noise line ${i}`).join(
      '\n',
    );
    for (const prefix of [
      'SSH_AUTH_SOCK=/tmp/agent',
      'NPM_TOKEN=abc',
      'API_KEY=abc',
      'GITHUB_TOKEN=abc',
      'Bearer abc123',
    ]) {
      for (const control of ['\r', '\x0b', '\x0c']) {
        const evidence = skillLog(
          `${noise}\n${prefix}${control}##[error]AssertionError: real failure\n${noise}`,
        );
        expect(evidence).toContain('##[error]AssertionError: real failure');
        expect(evidence).toContain('[redacted]');
      }
    }
  });

  it('keeps the failure payload of a control-free quoted JSON object', () => {
    // Regression: the repair pass re-matched the already-redacted value and ran
    // its whitespace-bounded token to the end of the line, eating the rest of
    // the JSON object — the failure identifier the excerpt exists to show. A
    // quoted value must stop at its closing quote; an already-[redacted] value
    // followed by a structural delimiter must not be re-redacted greedily.
    // 回帰テスト: 修復パス（第 2 パス）が、伏せ字化済みの値に再び一致し、空白区切りのトークンとして行末まで伸びて
    // JSON オブジェクトの残り（抜粋が見せるべき失敗の識別子）を食べてしまっていた。
    // 引用符付きの値は閉じ引用符で止まらなければならず、構造上の区切り文字が続く [redacted] 済みの値を
    // 貪欲に再伏せ字化してはならない。
    for (const [line, payload, secret] of [
      [
        '{"authToken":"s3cr3t","err":"TestFailed:suiteA"}',
        '"err":"TestFailed:suiteA"',
        's3cr3t',
      ],
      [
        '{"apiKey":"s3cr3t","msg":"AssertionError: expected 1 to be 2"}',
        '"msg":"AssertionError: expected 1 to be 2"',
        's3cr3t',
      ],
      [
        '{"db_password":"x","msg":"AssertionError: boom"}',
        '"msg":"AssertionError: boom"',
        '"x"',
      ],
      // A control splits the KEY, so pass 1 misses it and the repair's
      // quoted-value branch is load-bearing: it must bound the value at its
      // closing quote, not run into the err payload. Deleting that branch
      // reds this case.
      // 制御文字が「キー名」を分断しているので第 1 パスは見逃し、修復パスの引用符付き値の分岐が肝心になる。
      // 値を閉じ引用符で区切り、err の内容に食い込まないこと。この分岐を消すとこのケースが失敗（赤）になる。
      ['{"auth\rToken":"s3cr3t","err":"boom"}', '"err":"boom"', 's3cr3t'],
    ]) {
      const evidence = skillLog(`${line}\n`);
      expect(evidence, line).toContain(payload);
      expect(evidence, line).not.toContain(secret);
    }
  });

  it('keeps the failure payload when a quoted value is unclosed across lines or carries an escape', () => {
    // Regression: the quoted-value branch must bound its value on the SAME line
    // and handle escapes. skillLog joins each contiguous run of selected lines
    // with \n, so a value class that matches \n lets an unclosed quote swallow
    // every following selected line; a value class that excludes \ lets an
    // escaped value ("C:\temp") never reach its closing quote, and the greedy
    // unquoted rule then eats the rest of the line. Both delete the failure
    // evidence the excerpt is fetched for.
    // 回帰テスト: 引用符付き値の分岐は、値を「同じ行の中」で区切り、エスケープも扱わなければならない。
    // skillLog は選んだ連続行を \n で連結するので、値の文字クラスが \n に一致すると、閉じていない引用符が
    // 後続の選択行をすべて飲み込む。値の文字クラスが \ を除外すると、エスケープを含む値（"C:\temp"）が
    // 閉じ引用符に到達できず、続く貪欲な引用符なし規則が行の残りを食べる。どちらも失敗の証拠を消してしまう。
    const multilineSplitKey =
      'noise0\nnoise1\nNPM_TO\x0bKEN="ab\nFAIL src/a.test.ts > suite > case\nAssertionError: expected 1 to be 2\n    at Object.<anonymous> ("/build/a.ts":12:3)\nnoise8\nnoise9';
    const multilineControlFree =
      'noise0\nAPI_KEY="\nFAIL src/a.test.ts\nAssertionError: expected 1 to be 2\n    at x.ts:1:1\n"end"\nnoise9';
    const escaped = '{"auth\rToken":"C:\\temp","err":"boom"}';
    for (const [line, needles] of [
      [
        multilineSplitKey,
        ['FAIL src/a.test.ts', 'AssertionError: expected 1 to be 2'],
      ],
      [
        multilineControlFree,
        ['FAIL src/a.test.ts', 'AssertionError: expected 1 to be 2'],
      ],
      [escaped, ['"err":"boom"']],
    ]) {
      const evidence = skillLog(line);
      for (const needle of needles) expect(evidence, line).toContain(needle);
    }
    expect(skillLog(multilineSplitKey)).not.toContain('"ab');
    expect(skillLog(escaped)).not.toContain('C:\\temp');
  });

  it('keeps the failure line a welded URL userinfo would otherwise reach', () => {
    // The scheme rule's userinfo is a tempered token per @-segment: it runs to
    // the next whitespace or @ but never across the ##[error] marker. Two
    // shapes: one where the first pass already redacted the userinfo, and one
    // where the only @ sits past the CR so the first pass never reached it — in
    // both, the temper keeps the rule off the ##[error] marker.
    // URL スキーム規則のユーザー情報（https://user:pass@ の user:pass 部分）は、@ 区切りの各区間が抑制付きトークンで、
    // 次の空白か @ まで伸びるが ##[error] マーカーは越えない。2 つの形を試す:
    // 第 1 パスですでにユーザー情報が伏せ字化された形と、唯一の @ が CR の後ろにあり第 1 パスが届かなかった形。
    // どちらでも、抑制によって規則が ##[error] マーカーに及ばない。
    for (const line of [
      'https://u@h\r##[error]AssertionError:real@failure',
      'https://host\r##[error]AssertionError:real@failure',
    ]) {
      const evidence = skillLog(line);
      expect(evidence, line).toContain('##[error]AssertionError:real@failure');
    }
    expect(
      skillLog('https://u@h\r##[error]AssertionError:real@failure'),
    ).toContain('https://[redacted]@');
  });

  it('keeps the marker when a control splits the credential keyword itself', () => {
    // A split keyword is exactly the case the first pass cannot see. Selection
    // runs before the strip so the line is still chosen. For the env / Bearer
    // fixtures the repair pass redacts the welded value (a tempered token that
    // stops before the ##[error] marker); for the private-key fixture the
    // tempered body stops at the marker, so the marker survives rather than the
    // span being redacted. Either way the weld cannot carry a value over the
    // marker.
    // キーワード自体（SSH_AUTH_SOCK, Bearer, BEGIN RSA KEY）が分断されているケースは、第 1 パスには見えない。
    // 行の選択は除去より前に行われるので、その行は選ばれる。環境変数 / Bearer のフィクスチャでは、
    // 修復パスがくっついた値を伏せ字化する（##[error] の手前で止まる抑制付きトークン）。秘密鍵のフィクスチャでは、
    // 抑制付きの本文がマーカーで止まるので、範囲全体を伏せ字化するよりマーカーを残す方が優先される。
    // いずれにせよ、くっついた値がマーカーを越えることはない。
    const noise = Array.from({ length: 30 }, (_, i) => `noise line ${i}`).join(
      '\n',
    );
    const tail = Array.from({ length: 40 }, (_, i) => `tail line ${i}`).join(
      '\n',
    );
    for (const [line, marker] of [
      [
        'SSH_AU\rTH_SOCK=abc\r##[error]AssertionError: real failure',
        '##[error]AssertionError: real failure',
      ],
      ['Bea\rrer abc123\r##[error]Build failed', '##[error]Build failed'],
      [
        '-----BEGIN RSA\rKEY-----\r##[error]AssertionError: boom\r-----END RSA\rKEY-----',
        '##[error]AssertionError: boom',
      ],
    ]) {
      const evidence = skillLog(`${noise}\n${line}\n${tail}`);
      expect(evidence, line).toContain(marker);
    }
    expect(
      skillLog('SSH_AU\rTH_SOCK=abc\r##[error]AssertionError: real failure'),
    ).toContain('SSH_AUTH_SOCK=[redacted]');
    expect(skillLog('Bea\rrer abc123\r##[error]Build failed')).toContain(
      'Bearer [redacted]',
    );
  });

  it('selects a FAIL line whose leading whitespace is a control', () => {
    // \sFAIL\s needs the whitespace a leading \r supplies. Stripping before
    // selection deleted it, so the line was never chosen and the excerpt fell
    // back to noise.
    // \sFAIL\s は、行頭の \r が提供する空白文字を必要とする。行の選択より前に除去していた頃は \r が消えて
    // その行が選ばれず、抜粋はノイズに逆戻りしていた。
    const noise = Array.from({ length: 30 }, (_, i) => `noise line ${i}`).join(
      '\n',
    );
    const evidence = skillLog(`${noise}\n\rFAIL src/a.test.ts\n${noise}`);
    expect(evidence).toContain('FAIL src/a.test.ts');
  });

  it('does not infer redaction completeness from the [redacted] placeholder', () => {
    // Pass 1's value class stops INSIDE a credential at , } quote or a stripped
    // control, so KEY=[redacted]<remainder> comes from both a completed and a
    // truncated redaction. The repair must not re-redact a [redacted]-prefixed
    // value: greedily re-matching it deletes the failure payload, and skipping
    // only on a delimiter ships a truncated secret tail. Such values are left as
    // pass 1 (base) left them. (A fork's [redacted]secret under a split key is
    // likewise left as base leaves it — a recorded base-equivalent limitation.)
    // 第 1 パスの値の文字クラスは、カンマ・}・引用符・（除去される）制御文字で秘密の「途中」で止まる。
    // そのため KEY=[redacted]<残り> という形は、伏せ字化が完了した場合にも途中で切れた場合にも生じる。
    // 修復パスは [redacted] で始まる値を再伏せ字化してはならない: 貪欲に再一致させると失敗内容が消え、
    // 区切り文字のときだけスキップすると切れた秘密の末尾が漏れる。こうした値は第 1 パス（base = 変更前の挙動）が
    // 残したままにする。（キーが分断されたフォーク由来の [redacted]secret も同様に base のまま —
    // base と同等の既知の制限として記録済み。）
    for (const [line, payload] of [
      [
        '{"apiKey":"Ab\'c123","msg":"AssertionError: boom"}',
        '"msg":"AssertionError: boom"',
      ],
      [
        '##[error]{"authToken":"s3\r3cr3t","err":"TestFailed:suiteA"}',
        '"err":"TestFailed:suiteA"',
      ],
      // A backslash directly before the marker must not carry the quoted value
      // across it (the escape unit is tempered too).
      // マーカー直前のバックスラッシュが、引用符付きの値をマーカーの向こうまで運んではならない（エスケープ単位も抑制付き）。
      [
        '{"auth\rToken":"C:\\##[error]AssertionError: boom","err":"k"}',
        '##[error]AssertionError: boom',
      ],
    ]) {
      const evidence = skillLog(line);
      expect(evidence, line).toContain(payload);
    }
    // The truncated unquoted value is left as base leaves it: the tail is not
    // re-redacted, but nothing after it is deleted either.
    // 途中で切れた引用符なしの値は base のまま: 末尾（,ssw0rd）は再伏せ字化されないが、その後ろも消されない。
    expect(skillLog('##[error]API_PASSWORD=p,ssw0rd done')).toBe(
      '##[error]API_PASSWORD=[redacted],ssw0rd done',
    );
  });

  it('repairs every credential family a control byte split', () => {
    // The post-strip rule list is a hand-copy of redactLog's; pin each rule
    // individually so deleting one cannot leave both suites green.
    // 除去後に使う規則一覧（redactWeldedTokens）は redactLog の規則を手でコピーしたものなので、
    // 規則を 1 つずつ個別に固定し、どれかを消したら必ずテストが失敗するようにする。
    // 【補足】各ケースは [入力, 出力に含まれるべき文字列]。入力には \r を入れて秘密やキーワードを分断している。
    const cases = [
      [
        '-----BEGIN RSA\rKEY-----\nbody\n-----END RSA\rKEY-----',
        '[redacted private key]',
      ],
      ['eyJ\rhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij', '[redacted jwt]'],
      ['Bea\rrer abcdefghij', 'Bearer [redacted]'],
      ['ghp_\rABCDEFGHIJKLMNOPQRSTUV0123', '[redacted]'],
      ['sk-\rabcdefghijklmnopqrstuvwx', 'sk-[redacted]'],
      ['AKIA\rABCDEFGHIJKLMNOP', '[redacted]'],
      ['npm_\rABCDEFGHIJKLMNOPQRSTUV0123', '[redacted]'],
      ['https://u\rser:pass@host', 'https://[redacted]@host'],
      ['NPM_TO\rKEN=abcdefghij', 'NPM_TOKEN=[redacted]'],
      // Round-6 entrances: a value carrying a terminator character, a welded
      // scheme prefix, a multi-@ userinfo, and a deleted Bearer separator.
      // 第 6 回レビューで見つかった入口: 終端文字を含む値、前にくっついたスキーム接頭辞、@ を複数含むユーザー情報、
      // 区切りの空白が消えた Bearer。
      ['https:/\r/[redacted]realsecretvalue@host', 'https://[redacted]@'],
      ['42\rhttps://us\rer:pw@host', '42https://[redacted]@'],
      ['NPM_TO\rKEN=abc#realsecret99', 'NPM_TOKEN=[redacted]'],
      ['https://u\rser:p@ss@host', 'https://[redacted]@host'],
      ['Bea\rrer\rrealsecretvalue123', 'Bearer[redacted]'],
      // Adversarial audit: a value carrying a structural terminator (} or a
      // quote) or a URL password carrying # must not ship its tail either.
      // 敵対的な監査: 構造上の終端文字（} や引用符）を含む値や、# を含む URL パスワードも、末尾を漏らしてはならない。
      ['NPM_TO\rKEN=abc}realsecret99', 'NPM_TOKEN=[redacted]'],
      ['NPM_TO\rKEN=abc"realsecret99', 'NPM_TOKEN=[redacted]'],
      ['https://us\rer:p#ss@host', 'https://[redacted]@host'],
    ];
    for (const [input, expected] of cases) {
      const evidence = skillLog(`##[error]${input} done`);
      expect(evidence, input).toContain(expected);
    }
    // The secret tail must be gone, not just the placeholder present.
    // プレースホルダー [redacted] があるだけでは不十分で、秘密の末尾が消えていることまで確認する。
    for (const [input, secret] of [
      ['https:/\r/[redacted]realsecretvalue@host', 'realsecretvalue'],
      ['42\rhttps://us\rer:pw@host', 'user:pw'],
      ['NPM_TO\rKEN=abc#realsecret99', 'realsecret99'],
      ['https://u\rser:p@ss@host', 'p@ss'],
      ['Bea\rrer\rrealsecretvalue123', 'realsecretvalue123'],
      ['NPM_TO\rKEN=abc}realsecret99', 'realsecret99'],
      ['NPM_TO\rKEN=abc"realsecret99', 'realsecret99'],
      ['https://us\rer:p#ss@host', 'p#ss'],
    ]) {
      expect(skillLog(`##[error]${input} done`), input).not.toContain(secret);
    }
  });

  it('keeps a marker inside a BEGIN…END span instead of redacting the span', () => {
    // For a SPLIT-label block (the case the repair pass handles) the tempered
    // private-key body stops before ##[error], so the marker survives instead
    // of the span being redacted. (An intact-label block is redacted whole by
    // the first pass, as in base — that path has no marker temper.) A real PEM
    // (no marker) and a body with a non-marker # are still fully redacted.
    // ラベルが分断されたブロック（修復パスが扱うケース）では、抑制付きの秘密鍵本文が ##[error] の手前で止まるので、
    // 範囲全体を伏せ字化する代わりにマーカーが残る。（ラベルが分断されていないブロックは base と同様に
    // 第 1 パスで丸ごと伏せ字化される。その経路にはマーカーの抑制がない。）マーカーを含まない本物の PEM や、
    // マーカーでない # を含む本文は、引き続き完全に伏せ字化される。
    const withMarker = skillLog(
      '-----BEGIN RSA\rKEY-----\nMIIEow\n##[error]x\n-----END RSA\rKEY-----',
    );
    expect(withMarker).toContain('##[error]x');
    expect(
      skillLog('-----BEGIN RSA\rKEY-----\nMIIEow\n-----END RSA\rKEY-----'),
    ).toContain('[redacted private key]');
    expect(
      skillLog('-----BEGIN RSA\rKEY-----\nMIIE#ow\n-----END RSA\rKEY-----'),
    ).toContain('[redacted private key]');
  });

  it('does not pair a key BEGIN and END across non-adjacent selected windows', () => {
    // The selected windows are joined per contiguous run, so a control-split
    // BEGIN in the primary window cannot pair with a control-split END in the
    // always-selected tail and delete the failure line between them.
    // 選択した区間（window）は連続する塊ごとに連結されるので、主区間にある分断された BEGIN と、
    // 常に選ばれる末尾区間にある分断された END が対になって、その間の失敗行を消すことはない。
    // 【補足】ここでは TypeError の前後 3 行と末尾 20 行が選ばれ、間の b line 群は選ばれない（別の塊になる）。
    const log = [
      'a line 1',
      'a line 2',
      '-----BEGIN RSA\rKEY-----',
      'TypeError: boom',
      ...Array.from({ length: 30 }, (_, i) => `b line ${i}`),
      '-----END RSA\rKEY-----',
      'tail one',
      'tail two',
    ].join('\n');
    const evidence = skillLog(log);
    expect(evidence).toContain('TypeError: boom');
    expect(evidence).not.toContain('[redacted private key]');
  });

  it('strips every control and Bidi_Control code point, keeping tab and newline', () => {
    // Pin the extent of the class, not the points a fixture happens to sample:
    // every member is fed, and the assertion asks Unicode itself, so narrowing
    // the class to a sample cannot stay green. \n and \t must survive.
    // フィクスチャがたまたま含む文字ではなく、文字クラスの範囲そのものを固定する: 全メンバーを入力し、
    // 判定には Unicode 自身の定義（\p{Bidi_Control}）を使うので、クラスを一部に狭めると必ず失敗する。
    // \n（改行）と \t（タブ）は残らなければならない。
    // 【補足】controls は C0 制御文字（0x00〜0x1f、タブと改行を除く）と DEL・C1 制御文字（0x7f〜0x9f）。
    const controls = [
      ...Array.from({ length: 0x20 }, (_, i) => i).filter(
        (i) => i !== 0x09 && i !== 0x0a,
      ),
      ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i),
    ].map((i) => String.fromCharCode(i));
    const bidi = [
      '\u061C',
      '\u200E',
      '\u200F',
      '\u202A',
      '\u202B',
      '\u202C',
      '\u202D',
      '\u202E',
      '\u2066',
      '\u2067',
      '\u2068',
      '\u2069',
    ];
    const evidence = skillLog(
      `##[error]AssertionError: real failure${[...controls, ...bidi].join('')}\ttail\nsecond line`,
    );
    expect(evidence).toContain('real failure');
    expect(evidence).toContain('\ttail');
    expect(evidence).toContain('second line');
    expect(evidence).not.toMatch(/\p{Bidi_Control}/u);
    // eslint-disable-next-line no-control-regex -- the class under test is the control set
    expect(evidence).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u);
  });

  // 【補足】##[error] や FAIL などの主要パターンに一致する行が無いときは、'Error:' や timeout などの
  // 予備パターン（fallback）で行を選ぶこと。これが無いと抜粋が末尾行だけになり、分類の手がかりが無くなる。
  it('keeps fallback errors', () => {
    expect(skillLog('Error: connect ECONNREFUSED')).toContain(
      'Error: connect ECONNREFUSED',
    );
  });

  // 【補足】act モードは、scan が作った入力ファイル（ci-flaky-input.json）の SHA-256 を --input-sha と照合する。
  // 一致しなければ GitHub に一切アクセスせず終了コード 1 で止まること（ワークフローのジョブ間で入力が
  // 改ざん・差し替えされた場合に、それをもとに再実行やコメントをしてしまうのを防ぐ）。
  it('rejects tampered classifier input before GitHub access', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-flaky-rerun-act-'));
    try {
      writeFileSync(join(dir, 'ci-flaky-input.json'), '{"candidates":[]}\n');
      const result = spawnSync(
        process.execPath,
        [
          join(process.cwd(), '.github/scripts/ci-flaky-rerun.mjs'),
          'act',
          '--workdir',
          dir,
          '--input-sha',
          'tampered',
        ],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('integrity check failed');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  // 【補足】成功するテストが意図的に出すエラーログ（TypeError: fetch failed）が大量に続いても、
  // 最初の本当の失敗（AssertionError）が抜粋に残ること。最初に一致した箇所は主区間（primary）として優先保持される。
  it('keeps the failure summary when later tests log expected errors', () => {
    const evidence = skillLog(
      [
        'Failed Tests 1',
        'FAIL toolFormatting.test.ts > translates every tool',
        "AssertionError: expected ['deferred_tool_call'] to deeply equal []",
        ...Array.from(
          { length: 200 },
          () => 'TypeError: fetch failed (expected by this passing test)',
        ),
        'Cleaning up orphan processes',
      ].join('\n'),
    );
    expect(evidence).toContain("expected ['deferred_tool_call']");
  });

  // 【補足】後続の要約行（npm error ...）で 120 行の上限が埋まっても、主区間の失敗は押し出されずに残ること。
  // 上限を超えたときに削られるのは、主区間以外の古い方の行である。
  it('keeps the primary failure when later summary lines fill the limit', () => {
    const evidence = skillLog(
      [
        'Failed Tests 1',
        'FAIL toolFormatting.test.ts > translates every tool',
        "AssertionError: expected ['deferred_tool_call'] to deeply equal []",
        ...Array.from(
          { length: 200 },
          (_, index) => `npm error cleanup noise ${index}`,
        ),
      ].join('\n'),
    );
    expect(evidence.split('\n')).toHaveLength(120);
    expect(evidence).toContain("expected ['deferred_tool_call']");
  });
});
