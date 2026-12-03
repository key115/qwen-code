import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CronCreateTool } from './cron-create.js';
import { CronScheduler } from '../services/cronScheduler.js';
import { readCronTasks } from '../services/cronTasksFile.js';
import { Storage } from '../config/storage.js';
import { promptIdContext } from '../utils/promptIdContext.js';
import type { CurrentSessionScheduledTaskCreator } from '../config/config.js';

// 【補足】このファイルの役割: cron_create ツール（cron-create.ts）の単体テスト。
// 本物の CronScheduler（packages/core/src/services/cronScheduler.ts）と一時ディレクトリを使い、
// ツール実行でジョブが登録されるか、永続（durable）ジョブがファイルに書かれるか、
// モデルへ返す説明文（期限切れ・保存先）が正しいか、各種入力が拒否されるかを確認する。
// ゲート（gate）付きジョブの権限確認は cron-create.gate.test.ts で別途テストしている。

// 【補足】各テストの一時ディレクトリ。プロジェクトルート兼、永続タスク保存先のベースとして使う。
let tmpDir: string;

// 【補足】CronCreateTool が参照する Config のメソッドだけを持つスタブを作る。
// - maxAgeDays: 定期ジョブの自動期限（日数）。Infinity なら期限なし。
// - currentSessionCreator: デーモン（`qwen serve`）がこの会話に束縛したタスクを作る関数。
//   本番では packages/cli/src/acp-integration/session/Session.ts が登録する。未指定なら current モード不可。
// - sessionSourceType: 'standalone' の場合は永続ジョブ不可。
// `_scheduler` はテストから内部の CronScheduler を直接覗くための追加プロパティ。
// 戻り値の型 `Config & { _scheduler: ... }` は交差型（intersection type）で、両方の型を同時に満たす型を表す。
function makeConfig(
  maxAgeDays = 7,
  currentSessionCreator?: CurrentSessionScheduledTaskCreator,
  sessionSourceType?: string,
) {
  const scheduler = new CronScheduler(tmpDir, maxAgeDays * 24 * 60 * 60 * 1000);
  return {
    getCronScheduler: () => scheduler,
    getCronRecurringMaxAgeDays: () => maxAgeDays,
    getProjectRoot: () => tmpDir,
    getCurrentSessionScheduledTaskCreator: () => currentSessionCreator,
    getSessionSourceType: () => sessionSourceType,
    _scheduler: scheduler,
  } as unknown as import('../config/config.js').Config & {
    _scheduler: CronScheduler;
  };
}

describe('CronCreateTool', () => {
  let config: ReturnType<typeof makeConfig>;
  let tool: CronCreateTool;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cron-create-test-'));
    // Durable tasks persist under the user runtime dir, not the tree.
    // 永続タスクはプロジェクトのツリー内ではなくユーザーのランタイムディレクトリ配下に保存されるため、
    // その基準ディレクトリを一時ディレクトリに差し替えて、本物のホームを汚さないようにする。
    Storage.setRuntimeBaseDir(tmpDir);
    config = makeConfig();
    tool = new CronCreateTool(config);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('has the correct name', () => {
    expect(tool.name).toBe('cron_create');
  });

  // 【補足】recurring/durable を指定しない既定は「定期・セッション内限定」。
  // モデル向け文言に期限（既定 7 日）と Session-only が入り、スケジューラにジョブが 1 件登録されることを確認する。
  it('creates a recurring job by default', async () => {
    const invocation = tool.build({
      cron: '*/5 * * * *',
      prompt: 'check status',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Scheduled recurring job');
    expect(result.llmContent).toContain('Auto-expires after 7 days');
    expect(result.llmContent).toContain('Session-only');
    expect(config._scheduler.list()).toHaveLength(1);
    // The interactive cron E2E gates on this confirmation text appearing on
    // screen, so pin the session-only recurring shape of it here.
    // 対話型 cron の E2E テストはこの確認文が画面に出ることを待ち条件にしているため、
    // セッション内限定・定期ジョブの場合の文言の形（`Scheduled <id> (`）をここで固定しておく。
    expect(result.returnDisplay).toMatch(/^Scheduled \S+ \(/);
  });

  // 【補足】期限日数の設定値が、実行結果の文言とツール説明文（description）の両方に反映されることを確認する。
  // description はモデルに渡るツール定義なので、実際の期限と食い違うとモデルが誤った案内をしてしまう。
  it('reports a configured recurring max age in days', async () => {
    config = makeConfig(30);
    tool = new CronCreateTool(config);
    const invocation = tool.build({
      cron: '*/5 * * * *',
      prompt: 'check status',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Auto-expires after 30 days');
    expect(tool.description).toContain('auto-expire after 30 days');
  });

  // 【補足】期限を無効（Infinity）にした場合、「期限なし」の文言になり、ジョブの expiresAt も Infinity になる。
  it('reports no expiry when the recurring max age is disabled', async () => {
    config = makeConfig(Infinity);
    tool = new CronCreateTool(config);
    const invocation = tool.build({
      cron: '*/5 * * * *',
      prompt: 'check status',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Never auto-expires');
    expect(tool.description).toContain('never auto-expire');
    const job = config._scheduler.list()[0]!;
    expect(job.expiresAt).toBe(Infinity);
  });

  // 【補足】recurring=false で単発ジョブ（1 回発火したら自動削除）になることを確認する。
  it('creates a one-shot job when recurring=false', async () => {
    const invocation = tool.build({
      cron: '*/1 * * * *',
      prompt: 'once',
      recurring: false,
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Scheduled one-shot task');
    expect(result.llmContent).toContain('fire once then auto-delete');
    const jobs = config._scheduler.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.recurring).toBe(false);
  });

  // 【補足】durable=true ならタスクファイル（scheduled_tasks.json）に書き込まれ、Qwen Code 終了後も残る。
  // readCronTasks() で実際にファイルから読み戻して確認している。
  it('creates a durable job and writes to disk', async () => {
    const invocation = tool.build({
      cron: '*/5 * * * *',
      prompt: 'durable check',
      durable: true,
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain(
      'Persisted to ~/.qwen/tmp/<project-hash>/scheduled_tasks.json',
    );
    expect(result.returnDisplay).toContain('[durable]');

    // Verify file was written
    // ファイルに書き込まれたことを確認する
    const tasks = await readCronTasks(tmpDir);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.prompt).toBe('durable check');
  });

  // 【補足】standalone セッションでは永続ジョブを作れない。拒否時にメモリ上のスケジューラにも
  // ファイルにも何も残らない（副作用が無い）ことまで確認している。
  it('rejects durable jobs for standalone sessions without touching storage', async () => {
    config = makeConfig(7, undefined, 'standalone');
    tool = new CronCreateTool(config);
    const invocation = tool.build({
      cron: '*/5 * * * *',
      prompt: 'durable check',
      durable: true,
    });

    const result = await invocation.execute(new AbortController().signal);

    expect(result.error?.message).toContain('not supported');
    expect(config._scheduler.list()).toHaveLength(0);
    await expect(readCronTasks(tmpDir)).resolves.toEqual([]);
  });

  it('does not write to disk when durable=false', async () => {
    const invocation = tool.build({
      cron: '*/5 * * * *',
      prompt: 'session only',
    });
    await invocation.execute(new AbortController().signal);

    const tasks = await readCronTasks(tmpDir);
    expect(tasks).toHaveLength(0);
  });

  // 【補足】sessionMode: 'current' の正常系。ローカルのスケジューラやファイルではなく、
  // デーモン側の作成関数（currentSessionCreator）に依頼が渡ることを確認する。
  // promptIdContext.run('prompt-1', ...) は AsyncLocalStorage に「現在処理中のプロンプト ID」を設定して
  // コールバックを実行する（Java の ThreadLocal に近いが、非同期処理をまたいで値が引き継がれる）。
  // 依頼内容ではプロンプトが trim され、promptId が付くことを検証する。
  it('creates a durable task in the current daemon session', async () => {
    const requests: Array<Parameters<CurrentSessionScheduledTaskCreator>[0]> =
      [];
    config = makeConfig(7, async (request) => {
      requests.push(request);
      return { id: 'cron-current', cron: request.cron };
    });
    tool = new CronCreateTool(config);

    const result = await promptIdContext.run('prompt-1', () =>
      tool
        .build({
          cron: '*/5 * * * *',
          prompt: '  keep working  ',
          durable: true,
          sessionMode: 'current',
        })
        .execute(new AbortController().signal),
    );

    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toContain('cron-current');
    expect(result.returnDisplay).toContain('[current conversation]');
    expect(result.llmContent).toContain('bound to the current conversation');
    expect(requests).toEqual([
      {
        cron: '*/5 * * * *',
        prompt: 'keep working',
        recurring: true,
        promptId: 'prompt-1',
      },
    ]);
    expect(config._scheduler.list()).toHaveLength(0);
    expect(await readCronTasks(tmpDir)).toHaveLength(0);
  });

  // 【補足】デーモンが Error インスタンスではなく JSON-RPC 形式のプレーンオブジェクト（{ code, message }）を
  // throw した場合でも、message が取り出されてモデル・ユーザーに伝わることを確認する。
  // getErrorMessage() がこの形を扱えないと "[object Object]" のような意味のないエラーになってしまう。
  it('surfaces a plain-object daemon error for current-session mode', async () => {
    const message = 'The caller session does not own the active prompt';
    config = makeConfig(7, async () => {
      throw { code: -32602, message };
    });
    tool = new CronCreateTool(config);

    const result = await promptIdContext.run('prompt-1', () =>
      tool
        .build({
          cron: '*/5 * * * *',
          prompt: 'keep working',
          durable: true,
          sessionMode: 'current',
        })
        .execute(new AbortController().signal),
    );

    expect(result.llmContent).toBe(`Error creating cron job: ${message}`);
    expect(result.returnDisplay).toBe(message);
    expect(result.error).toEqual({ message });
  });

  // 【補足】current モードは durable: true が必須。セッション内限定ジョブはデーモンのセッション切り替えで消えるため。
  it('rejects current-session mode for a session-only job', async () => {
    const result = await tool
      .build({
        cron: '*/5 * * * *',
        prompt: 'keep working',
        sessionMode: 'current',
      })
      .execute(new AbortController().signal);

    expect(result.error?.message).toContain('requires durable: true');
    expect(config._scheduler.list()).toHaveLength(0);
  });

  // 【補足】作成関数はあっても promptIdContext の外（処理中のプロンプトが無い）で呼ぶと拒否されることを確認する。
  // どの会話に束縛すべきか判断できないため。
  it('rejects current-session mode without an active daemon prompt', async () => {
    config = makeConfig(7, async () => ({
      id: 'unexpected',
      cron: '*/5 * * * *',
    }));
    tool = new CronCreateTool(config);

    const result = await tool
      .build({
        cron: '*/5 * * * *',
        prompt: 'keep working',
        durable: true,
        sessionMode: 'current',
      })
      .execute(new AbortController().signal);

    expect(result.error?.message).toContain('active daemon prompt');
  });

  // 【補足】it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest に相当）。%j はその値の JSON 表記。
  // 空・空白だけのプロンプトは build() の時点で拒否され、ジョブは作られない。
  it.each(['', '   '])('rejects blank prompt %j', (prompt) => {
    expect(() =>
      tool.build({
        cron: '*/5 * * * *',
        prompt,
      }),
    ).toThrow('Parameter "prompt" must be a non-empty string.');
    expect(config._scheduler.list()).toHaveLength(0);
  });

  it('trims the prompt before scheduling the job', async () => {
    const invocation = tool.build({
      cron: '*/5 * * * *',
      prompt: '  check status  ',
    });

    const result = await invocation.execute(new AbortController().signal);

    expect(result.error).toBeUndefined();
    const jobs = config._scheduler.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.prompt).toBe('check status');
  });

  // 【補足】構文的に不正な cron 式は例外ではなく error 付きの結果として返る（モデルが自分で直せるように）。
  it('returns error for invalid cron expression', async () => {
    const invocation = tool.build({
      cron: 'bad cron',
      prompt: 'fail',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
  });

  it('rejects a cron that never matches a real date', async () => {
    // Parses fine, but Feb 30 never exists — accepting it would
    // schedule a job that silently never fires.
    // 構文としては正しいが、2 月 30 日は存在しない ―― 受け入れると黙って一度も発火しないジョブができてしまう。
    const invocation = tool.build({
      cron: '0 0 30 2 *',
      prompt: 'never fires',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('No matching fire time');
    expect(config._scheduler.list()).toHaveLength(0);
  });

  // 【補足】必須パラメータ（cron / prompt）が欠けると build() がスキーマ検証で例外を投げる。
  // `as never` は型チェックを意図的に通すためのキャスト（不正な引数をわざと渡すため）。
  it('validates required params', () => {
    expect(() => tool.build({ cron: '*/1 * * * *' } as never)).toThrow();
    expect(() => tool.build({ prompt: 'test' } as never)).toThrow();
  });
});
