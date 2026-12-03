// 【補足】このファイルの役割: a1-client.ts（Aone の公式 CLI `a1` を子プロセスで実行して JSON を返す
// クライアント）の単体テスト。setA1ExecForTest() で実際のプロセス起動を偽関数に差し替え、
// (1) 付与される共通引数、(2) a1 独特のエラー契約（終了コード 0 でもエラー JSON ならエラー、
// 終了コード 1 なら stdout のエラー JSON → stderr の順で原因を取る）、(3) タイムアウト・未インストール
// のメッセージ、(4) 書き込みの二重投稿を防ぐため決してリトライしないこと、を検証する。
import { describe, it, expect, afterEach } from 'vitest';
import {
  AoneCliUnavailableError,
  AoneCommandError,
  aoneWhoamiAccount,
  runA1Json,
  setA1ExecForTest,
  type A1Exec,
} from './a1-client.js';

// 【補足】引数なしで呼ぶと既定の実装（本物の execFile）に戻る。テスト間で差し替えが残らないようにする。
afterEach(() => {
  setA1ExecForTest();
});

// 【補足】指定の stdout を返して正常終了する偽 exec。
function execReturning(stdout: string): A1Exec {
  return async () => ({ stdout });
}

// 【補足】execFile が失敗したときと同じ形（code/stdout/stderr/killed）のオブジェクトを投げる偽 exec。
function execFailing(error: Record<string, unknown>): A1Exec {
  return async () => {
    throw error;
  };
}

describe('runA1Json', () => {
  // 【補足】引数の末尾に --no-update-check --format json を付け、stdout を JSON としてパースすること。
  it('appends --format json and parses the body', async () => {
    const calls: string[][] = [];
    setA1ExecForTest(async (args) => {
      calls.push([...args]);
      return { stdout: '{"ok":true}' };
    });
    const out = await runA1Json<{ ok: boolean }>(['auth', 'whoami']);
    expect(out).toEqual({ ok: true });
    expect(calls[0]).toEqual([
      'auth',
      'whoami',
      '--no-update-check',
      '--format',
      'json',
    ]);
  });

  // 【補足】終了コード 0 でも、本体が a1.error/v1 形式ならエラーとして message 付きで reject すること。
  it('treats an a1.error/v1 object at exit 0 as an error', async () => {
    setA1ExecForTest(
      execReturning(
        JSON.stringify({
          schemaVersion: 'a1.error/v1',
          code: 'COMMAND_FAILED',
          message: '没有权限',
        }),
      ),
    );
    await expect(runA1Json(['events', 'repo', 'g/p'])).rejects.toThrow(
      '没有权限',
    );
  });

  // 【補足】終了コード 1 のときは stdout の構造化エラーから原因を読むこと。
  it('reads the structured cause from exit-1 stdout', async () => {
    setA1ExecForTest(
      execFailing({
        code: 1,
        stdout: JSON.stringify({
          schemaVersion: 'a1.error/v1',
          message: 'SYSTEM_FORBIDDEN_ERROR',
        }),
        stderr: '',
      }),
    );
    await expect(runA1Json(['events', 'repo', 'g/p'])).rejects.toThrow(
      'SYSTEM_FORBIDDEN_ERROR',
    );
  });

  // 【補足】stdout がエラー JSON でなければ stderr の内容をメッセージに使うこと。
  it('falls back to stderr when exit-1 stdout is not an error object', async () => {
    setA1ExecForTest(
      execFailing({ code: 1, stdout: 'noise', stderr: 'boom happened' }),
    );
    await expect(runA1Json(['x'])).rejects.toThrow('boom happened');
  });

  // 【補足】タイムアウトで子プロセスが kill された（killed: true）ことを「20s でタイムアウト」と明示すること。
  it('names a timeout from the killed flag', async () => {
    setA1ExecForTest(execFailing({ killed: true, stderr: '' }));
    await expect(runA1Json(['x'])).rejects.toThrow(/timed out after 20s/);
  });

  // 【補足】a1 コマンドが見つからない（ENOENT）場合、AoneCliUnavailableError としてインストール／
  // `a1 auth login` の手順を案内すること。
  it('maps ENOENT to an actionable install error', async () => {
    setA1ExecForTest(execFailing({ code: 'ENOENT' }));
    await expect(runA1Json(['x'])).rejects.toThrow(AoneCliUnavailableError);
    await expect(runA1Json(['x'])).rejects.toThrow(/a1 auth login/);
  });

  // 【補足】JSON でない出力は AoneCommandError として拒否すること。
  it('rejects non-JSON output', async () => {
    setA1ExecForTest(execReturning('not json'));
    await expect(runA1Json(['x'])).rejects.toThrow(AoneCommandError);
    await expect(runA1Json(['x'])).rejects.toThrow(/non-JSON/);
  });

  // 【補足】失敗しても一度しか実行しないこと。コメント投稿などの書き込みをリトライすると二重投稿になり得るため。
  it('never retries a failed call (write-once transport)', async () => {
    let calls = 0;
    setA1ExecForTest(async () => {
      calls++;
      throw { code: 1, stdout: '', stderr: 'transient' };
    });
    await expect(runA1Json(['x'])).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

// 【補足】aoneWhoamiAccount(): `a1 auth whoami` からボット自身のアカウント名を取得する
// （AoneAdapter が自分のコメントを無視するために使う）。前後空白の除去と、取得できない場合の例外を検証する。
describe('aoneWhoamiAccount', () => {
  it('returns the trimmed account', async () => {
    setA1ExecForTest(execReturning('{"account":" shaojin.wensj "}'));
    expect(await aoneWhoamiAccount()).toBe('shaojin.wensj');
  });

  it('throws on a null body', async () => {
    setA1ExecForTest(execReturning('null'));
    await expect(aoneWhoamiAccount()).rejects.toThrow(/no account/);
  });

  it('throws on a missing or blank account', async () => {
    setA1ExecForTest(execReturning('{}'));
    await expect(aoneWhoamiAccount()).rejects.toThrow(/no account/);
    setA1ExecForTest(execReturning('{"account":"  "}'));
    await expect(aoneWhoamiAccount()).rejects.toThrow(/no account/);
  });
});
