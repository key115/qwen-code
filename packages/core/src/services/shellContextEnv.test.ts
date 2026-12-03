/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getShellContextEnvVars } from './shellContextEnv.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { promptIdContext } from '../utils/promptIdContext.js';
import {
  sessionIdContext,
  registerSessionProjectDir,
  unregisterSessionProjectDir,
  registerSessionModel,
  unregisterSessionModel,
} from '../utils/sessionIdContext.js';
import {
  isShellTracePropagationEnabled,
  getTraceContext,
  formatTraceparent,
} from '../telemetry/trace-context.js';

// 【補足】このファイルの役割: shellContextEnv.ts の getShellContextEnvVars() のテスト。
// この関数は、シェルコマンド・フック・サンドボックス内シェルなど子プロセスを起動するとき
// （shellExecutionService.ts / hooks/hookRunner.ts / sandbox/runtime-shell.ts）に、
// 子の環境変数へ QWEN_CODE_SESSION_ID / QWEN_CODE_CLI / QWEN_CODE_PROJECT_DIR /
// QWEN_CODE_MODEL / QWEN_CODE_MODEL_IDENTITY / QWEN_CODE_AGENT_ID / QWEN_CODE_PROMPT_ID /
// TRACEPARENT を載せるために使われる。
// テスト全体を貫く重要な前提: 呼び出し側は子の環境を `{...process.env, ...getShellContextEnvVars()}`
// とスプレッド構文で合成する。後ろの値が前の値を上書きするので、「戻り値からキーを省く」と
// 親プロセスの古い値がそのまま子に漏れる。そのため「空文字で上書きする」か「省く」かの区別を
// 多くのテストで確かめている。
// また daemon モードでは 1 プロセスに複数セッションが同居するため、セッションごとの値は
// AsyncLocalStorage（sessionIdContext.run(...)。Java の ThreadLocal の非同期版）から取る点も検証する。

// 【補足】トレース伝播（W3C TRACEPARENT）部分をモック化する。既定では「伝播無効・コンテキスト無し」
// にしておき、他のテストの期待値（toEqual の完全一致）に TRACEPARENT が混ざらないようにする。
// TRACEPARENT を検証するテストだけが vi.mocked(...).mockReturnValue で挙動を差し替える。
vi.mock('../telemetry/trace-context.js', () => ({
  isShellTracePropagationEnabled: vi.fn().mockReturnValue(false),
  getTraceContext: vi.fn().mockReturnValue(null),
  formatTraceparent: vi.fn().mockReturnValue('00-aaaa-bbbb-01'),
}));

describe('getShellContextEnvVars', () => {
  // Cleared before and restored after each test. A test run started from
  // inside a qwen session inherits these: the CLI exports QWEN_CODE_CLI and
  // QWEN_CODE_PROJECT_DIR to every shell it spawns, and Config claims
  // QWEN_CODE_MODEL (and its provider-qualified twin, QWEN_CODE_MODEL_IDENTITY)
  // into process.env. The exact-equality `.toEqual()` assertions below would
  // then fail on a variable the test never set — reproduced for
  // QWEN_CODE_PROJECT_DIR: exactly the two exact-match tests fail. Restoring
  // also cleans up after the per-session tests, which assign
  // QWEN_CODE_PROJECT_DIR and used to leak it into every later test.
  //
  // 日本語
  // 各テストの前に消去し、後に元へ戻す。qwen のセッション内から起動したテスト実行は
  // これらの変数を継承してしまう。CLI は起動するすべてのシェルに QWEN_CODE_CLI と
  // QWEN_CODE_PROJECT_DIR を export し、Config は QWEN_CODE_MODEL（とプロバイダー修飾付きの
  // 双子 QWEN_CODE_MODEL_IDENTITY）を process.env に確保するためである。すると下の
  // 完全一致の `.toEqual()` が、テストが設定していない変数のせいで失敗する
  // ——QWEN_CODE_PROJECT_DIR で再現済みで、ちょうど 2 つの完全一致テストが落ちた。
  // 元に戻す処理は、QWEN_CODE_PROJECT_DIR を代入するセッション別テストの後始末も兼ねる
  // （以前はその値が後続の全テストに漏れていた）。
  const isolatedKeys = [
    'QWEN_CODE_SESSION_ID',
    'QWEN_CODE_CLI',
    'QWEN_CODE_PROJECT_DIR',
    'QWEN_CODE_MODEL',
    'QWEN_CODE_MODEL_IDENTITY',
  ];
  const originals: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of isolatedKeys) {
      originals[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of isolatedKeys) {
      if (originals[key] !== undefined) {
        process.env[key] = originals[key];
      } else {
        delete process.env[key];
      }
    }
  });

  // 【補足】QWEN_CODE_CLI 判定用のファイル内容。SHEBANG_JS は先頭が `#!` の実行可能スクリプト、
  // BUNDLE_JS は shebang の無い JS バンドル（デスクトップアプリ同梱の dist/cli.js に相当し、
  // シェルから直接 exec すると終了コード 126 になる形）。
  const SHEBANG_JS = '#!/usr/bin/env node\nconsole.log("hi");\n';
  const BUNDLE_JS = '"use strict";\nconsole.log("bundle");\n';

  /**
   * Points QWEN_CODE_CLI at a fresh temp dir itself (no `file`) or at `file`
   * written inside it, runs `check` with that path, then removes the dir.
   *
   * 日本語
   * 新しい一時ディレクトリそのもの（`file` 未指定時）か、その中に書き込んだ `file` を
   * QWEN_CODE_CLI に設定し、そのパスで `check` を実行してから、ディレクトリを削除する。
   * 【補足】`mode` を指定すると 0o755（実行可）/0o644（実行不可）などのパーミッションで作れる。
   * try/finally で必ず一時ディレクトリを消すので、アサーション失敗時もゴミが残らない。
   */
  function withCliEntry(
    prefix: string,
    file: { name: string; body: string; mode?: number } | undefined,
    check: (entry: string) => void,
  ): void {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
      let entry = dir;
      if (file) {
        entry = join(dir, file.name);
        const { mode } = file;
        writeFileSync(
          entry,
          file.body,
          mode === undefined ? undefined : { mode },
        );
      }
      process.env['QWEN_CODE_CLI'] = entry;
      check(entry);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** QWEN_CODE_CLI as a child sees it, composed the way spawn sites do. （子プロセスから見える QWEN_CODE_CLI。spawn 箇所と同じ方法で環境を合成して求める） */
  const childCli = () =>
    ({ ...process.env, ...getShellContextEnvVars() })['QWEN_CODE_CLI'];

  // 【補足】sessionIdContext（AsyncLocalStorage）に指定セッション ID を入れた状態で
  // getShellContextEnvVars() を呼ぶヘルパー。daemon モードで「あるセッションの処理中に
  // 子プロセスを起動した」状況を再現する。
  const inSession = (sessionId: string) =>
    sessionIdContext.run(sessionId, () => getShellContextEnvVars());

  it('passes the running CLI down, so a subprocess does not resolve `qwen` off PATH', () => {
    // A skill that shells out to `qwen …` would otherwise reach whatever the machine
    // has installed. Dogfooded: a dev-daemon session ran `qwen review agent-prompt
    // --role 0`, PATH found a v0.19.10 whose agent-prompt predates --role, and the
    // review died on "Missing required argument: chunk".
    //
    // 日本語
    // これが無いと、`qwen …` を呼び出すスキルは、マシンにたまたまインストールされている qwen に
    // 到達してしまう。実体験（dogfooding）: 開発版 daemon のセッションが
    // `qwen review agent-prompt --role 0` を実行したところ、PATH 上で見つかったのが
    // agent-prompt が --role に対応する前の v0.19.10 で、レビューが
    // "Missing required argument: chunk" で落ちた。
    // 【補足】つまり QWEN_CODE_CLI に「今動いている CLI 本体のパス」を渡すことで、子プロセスが
    // 同じバージョンの qwen を再呼び出しできるようにする（スキル側は `"${QWEN_CODE_CLI:-qwen}"` で参照）。
    withCliEntry(
      'cli-entry-',
      { name: 'cli-entry.js', body: SHEBANG_JS, mode: 0o755 },
      (entry) => {
        expect(getShellContextEnvVars()['QWEN_CODE_CLI']).toBe(entry);
      },
    );
  });

  it('overwrites a shebang-less .js with an EMPTY string — omission would leak it through the spread', () => {
    // The variable predates this mechanism with a second meaning: the desktop
    // app's scripts set it to a vendored `dist/cli.js` — a module path meant for
    // `node <path>`, with no shebang. `"${QWEN_CODE_CLI:-qwen}"` executing that
    // runs a JS bundle as a shell script (exit 126). Filtering must WRITE `''`:
    // every spawn site composes the child env as `{...process.env, ...vars}`,
    // so a key merely omitted from the returned record arrives anyway, inherited
    // through the spread — reproduced: exit 126 on exactly the hosts the filter
    // was written for. The `:-` expansion falls back to `qwen` on empty.
    //
    // 日本語
    // この変数はこの仕組みより前から別の意味で使われていた。デスクトップアプリのスクリプトが、
    // 同梱の `dist/cli.js`（`node <path>` で使うためのモジュールパスで shebang 無し）を設定する。
    // `"${QWEN_CODE_CLI:-qwen}"` でそれを実行すると、JS バンドルをシェルスクリプトとして
    // 走らせてしまう（終了コード 126）。フィルタは `''` を「書き込む」必要がある。すべての
    // spawn 箇所は子の環境を `{...process.env, ...vars}` で合成するので、戻り値から単に省いた
    // キーはスプレッド経由で継承されて結局届いてしまう——実際、フィルタの対象だったまさにその
    // ホストで exit 126 が再現した。`:-` 展開は値が空なら `qwen` にフォールバックする。
    withCliEntry('cli-nosb-', { name: 'cli.js', body: BUNDLE_JS }, () => {
      const vars = getShellContextEnvVars();
      expect(vars['QWEN_CODE_CLI']).toBe('');
      // The contract, one spread up — the channel the omission bug lived in:
      // 契約をスプレッド合成後の値でも確認する——省略バグが潜んでいた経路そのもの:
      expect({ ...process.env, ...vars }['QWEN_CODE_CLI']).toBe('');
    });
  });

  it('an unreadable entry is filtered through the same spread-safe channel', () => {
    // The catch branch (`shebangless = true` on read failure) must not leak the
    // inherited value either — a deleted or permission-blocked path is exactly
    // as unusable as a shebang-less one.
    //
    // 日本語
    // catch 分岐（読み取り失敗時に「使えない」とする分岐）でも、継承した値を漏らしてはならない。
    // 削除済み・権限で読めないパスは、shebang 無しのものと同じく使えないからである。
    process.env['QWEN_CODE_CLI'] = '/no/such/dir/cli.js';
    expect(childCli()).toBe('');
  });

  it('an EXECUTABLE shebang-less .js is filtered by the header check itself', () => {
    // The other shebang-less test writes a 0644 file, which the X_OK check
    // rejects before the header is ever read — leaving the shebang-reading
    // branch untested for its primary real-world target: a desktop vendored
    // dist/cli.js that IS executable and still has no shebang. A regression in
    // the header read (wrong byte count, offset, or comparison) would have
    // passed every test.
    //
    // 日本語
    // もう 1 つの shebang 無しテストは 0644 のファイルを書くため、ヘッダーを読む前に X_OK
    // （実行権限）チェックで弾かれてしまう。すると、shebang を読む分岐が本来の主目的である
    // 「実行可能だが shebang の無い、デスクトップ同梱の dist/cli.js」に対して未検証のままになる。
    // ヘッダー読み取りの退行（読むバイト数・オフセット・比較の誤り）があっても全テストが通ってしまっていた。
    withCliEntry(
      'cli-exec-nosb-',
      { name: 'cli.js', body: BUNDLE_JS, mode: 0o755 },
      () => expect(childCli()).toBe(''),
    );
  });

  it.skipIf(process.platform === 'win32')(
    'a shebang-bearing script with no execute bit is filtered too — EACCES is not an entry',
    () => {
      // The header check alone passes a 0644 script, and the shell then dies on
      // EACCES instead of falling back. Execute permission is part of "the shell
      // can exec this".
      //
      // 日本語
      // ヘッダー検査だけだと 0644 のスクリプトを通してしまい、シェルはフォールバックせずに
      // EACCES（権限エラー）で落ちる。実行権限も「シェルがこれを exec できる」ことの一部である。
      // 【補足】Windows には POSIX の実行ビットが無いので it.skipIf で除外している。
      withCliEntry(
        'cli-noexec-',
        { name: 'entry.js', body: SHEBANG_JS, mode: 0o644 },
        () => expect(childCli()).toBe(''),
      );
    },
  );

  // 【補足】正常系: shebang 付き・実行可能なエントリは、フィルタされずにそのままのパスが子に届く。
  it('a shebang-bearing entry still passes through the spread intact', () => {
    withCliEntry(
      'cli-sb-',
      { name: 'entry.js', body: SHEBANG_JS, mode: 0o755 },
      (entry) => expect(childCli()).toBe(entry),
    );
  });

  it('a DIRECTORY entry is filtered — search permission is not executability', () => {
    // `node <pkg-dir>` makes argv[1] the directory itself, and a directory
    // passes an X_OK probe. An extension allowlist answered "usable" for it
    // and every `"${QWEN_CODE_CLI:-qwen}"` died on exit 126; only the
    // regular-file check can refuse this shape.
    //
    // 日本語
    // `node <pkg-dir>` で起動すると argv[1] はディレクトリそのものになり、ディレクトリは X_OK の
    // 検査を通ってしまう（ディレクトリの x ビットは「検索権限」の意味）。拡張子の許可リスト方式は
    // これを「使える」と判定し、`"${QWEN_CODE_CLI:-qwen}"` がすべて exit 126 で落ちた。
    // この形を拒否できるのは「通常ファイルか」のチェックだけである。
    withCliEntry('cli-dir-', undefined, () => expect(childCli()).toBe(''));
  });

  it('an executable script extension without a shebang is filtered beyond the .js family', () => {
    // The tsx dev launch hands argv[1] as the source `.ts`. Even executable,
    // a shebang-less script is exec'd by the kernel as a SHELL script — the
    // same reason the vendored `.js` bundle is filtered. The gate reads the
    // header for every known script extension, not an enumerated subset.
    //
    // 日本語
    // tsx による開発起動では argv[1] がソースの `.ts` になる。実行可能であっても、shebang の無い
    // スクリプトはカーネルにシェルスクリプトとして exec される——同梱の `.js` バンドルを除外するのと
    // 同じ理由である。判定は既知のスクリプト拡張子すべてでヘッダーを読み、一部だけを列挙しない。
    withCliEntry(
      'cli-ts-',
      { name: 'index.ts', body: 'export {};\n', mode: 0o755 },
      () => expect(childCli()).toBe(''),
    );
  });

  it('a native-binary shape — executable, no extension, no shebang — passes', () => {
    // The gate demands positive evidence, not a shebang universally: a native
    // binary has none and must not be filtered. Extensionless-and-executable
    // is that shape's stand-in here.
    //
    // 日本語
    // 判定が求めるのは「実行可能という積極的な証拠」であり、どんな場合も shebang を要求するわけではない。
    // ネイティブバイナリには shebang が無く、除外してはならない。ここでは「拡張子無し・実行可能」を
    // その形の代役として使う（中身は本物の ELF ではない）。
    withCliEntry(
      'cli-bin-',
      { name: 'qwen', body: '\x7fELF-not-really\n', mode: 0o755 },
      (entry) => expect(childCli()).toBe(entry),
    );
  });

  it('omits QWEN_CODE_CLI when the host does not export one', () => {
    // Nothing to override: when the process env has no value, the spread at the
    // spawn sites has nothing to leak either, so absence is correct here. (NOT
    // because an empty string would shadow the fallback — the consumer is the
    // colon form `${QWEN_CODE_CLI:-qwen}`, which falls back on unset AND empty.
    // That mistaken comment is what produced the filter-by-omission bug below.)
    //
    // 日本語
    // 上書きすべきものが無い: process.env に値が無ければ、spawn 箇所のスプレッドにも漏れる値が無いので、
    // ここではキーが無いことが正しい。（空文字だとフォールバックを隠してしまうから、という理由ではない
    // ——利用側はコロン付きの `${QWEN_CODE_CLI:-qwen}` で、未設定でも空でもフォールバックする。
    // その誤ったコメントこそが、上記の「省略によるフィルタ」バグを生んだ。）
    // 【注意: 実装との差異】英語原文は「below（下の）」と書いているが、該当する省略バグのテストは
    // このファイルでは上（'overwrites a shebang-less .js with an EMPTY string' など）にある。
    expect('QWEN_CODE_CLI' in getShellContextEnvVars()).toBe(false);
  });

  // 【補足】どのコンテキストにも入っていない素の状態では、エージェント ID・プロンプト ID・モデル識別子は
  // 「空文字」で返り、セッション ID / モデル / CLI は「キー自体が無い」ことを toEqual の完全一致で確認する。
  it('returns empty strings for agent/prompt when no context is available', () => {
    expect(getShellContextEnvVars()).toEqual({
      QWEN_CODE_AGENT_ID: '',
      QWEN_CODE_PROMPT_ID: '',
      // Blanked, not omitted — see the identity describe block below.
      // 省略ではなく空にしている——下の identity の describe ブロックを参照。
      QWEN_CODE_MODEL_IDENTITY: '',
    });
  });

  it('returns QWEN_CODE_SESSION_ID when set in process.env', () => {
    process.env['QWEN_CODE_SESSION_ID'] = 'test-session-123';
    expect(getShellContextEnvVars()['QWEN_CODE_SESSION_ID']).toBe(
      'test-session-123',
    );
  });

  // 【補足】以下 3 つは、各 ID の取得元を確認する。セッション ID は process.env、エージェント ID は
  // runWithAgentContext（サブエージェント実行中の ALS）、プロンプト ID は promptIdContext（ALS）から読む。
  it('returns QWEN_CODE_AGENT_ID when called within agent context', async () => {
    const env = await runWithAgentContext('my-agent-42', async () =>
      getShellContextEnvVars(),
    );
    expect(env['QWEN_CODE_AGENT_ID']).toBe('my-agent-42');
  });

  it('returns QWEN_CODE_PROMPT_ID when called within prompt context', () => {
    const env = promptIdContext.run('prompt-abc', () =>
      getShellContextEnvVars(),
    );
    expect(env['QWEN_CODE_PROMPT_ID']).toBe('prompt-abc');
  });

  it('returns all vars when all contexts are active', async () => {
    process.env['QWEN_CODE_SESSION_ID'] = 'sess-uuid';
    const env = await runWithAgentContext('agent-xyz', async () =>
      promptIdContext.run('prompt-456', () => getShellContextEnvVars()),
    );
    expect(env).toEqual({
      QWEN_CODE_SESSION_ID: 'sess-uuid',
      QWEN_CODE_AGENT_ID: 'agent-xyz',
      QWEN_CODE_PROMPT_ID: 'prompt-456',
      QWEN_CODE_MODEL_IDENTITY: '',
    });
  });

  describe('project dir is per-session, not per-process', () => {
    it('hands each session its own project dir', () => {
      // One daemon process, two sessions, two workspaces. A single process-global
      // slot holds whichever booted first — and every later session would then
      // hand its subprocesses another session's directory, where it would look
      // for that session's transcripts and find none (or worse, find theirs).
      //
      // 日本語
      // 1 つの daemon プロセスに 2 つのセッション、2 つのワークスペース。プロセス全体で 1 つの
      // スロットだと最初に起動したセッションの値しか持てず、後続のセッションはサブプロセスに他セッションの
      // ディレクトリを渡してしまう。サブプロセスはそこで自分のセッションのトランスクリプトを探しても
      // 見つからない（さらに悪いと、他人のものを見つけてしまう）。
      // 【補足】registerSessionProjectDir() でセッション ID → プロジェクトディレクトリの対応表に登録し、
      // ALS 内のセッション ID でそれを引くのが実装の仕組み。process.env は最初のセッションの値のまま残る。
      registerSessionProjectDir('sess-A', '/proj/A');
      registerSessionProjectDir('sess-B', '/proj/B');
      process.env['QWEN_CODE_PROJECT_DIR'] = '/proj/A'; // the first to boot （最初に起動したセッション）

      const a = inSession('sess-A');
      const b = inSession('sess-B');

      expect(a['QWEN_CODE_PROJECT_DIR']).toBe('/proj/A');
      expect(b['QWEN_CODE_PROJECT_DIR']).toBe('/proj/B'); // NOT A's （A のものではない）
    });

    // 【補足】セッション終了時に unregister すれば対応表から消えることを確認する。消えないと長時間動く
    // daemon でセッションごとのエントリが溜まり続ける（メモリリーク）うえ、古い値が返り続ける。
    it('drops a session entry on unregister — no daemon leak', () => {
      registerSessionProjectDir('sess-X', '/proj/X');
      expect(inSession('sess-X')['QWEN_CODE_PROJECT_DIR']).toBe('/proj/X');
      unregisterSessionProjectDir('sess-X');
      delete process.env['QWEN_CODE_PROJECT_DIR'];
      expect(inSession('sess-X')['QWEN_CODE_PROJECT_DIR']).toBeUndefined();
    });

    // 【補足】通常の CLI（1 プロセス 1 セッション）では ALS にセッションが無いので process.env の値を使う。
    it('falls back to the env var for the single-session CLI', () => {
      process.env['QWEN_CODE_PROJECT_DIR'] = '/proj/only';
      expect(getShellContextEnvVars()['QWEN_CODE_PROJECT_DIR']).toBe(
        '/proj/only',
      );
    });
  });

  describe('session ID from AsyncLocalStorage (daemon multi-session)', () => {
    it('prefers sessionIdContext over process.env', () => {
      // Daemon mode: process.env holds the FIRST session's ID forever
      // (constructor guard `sessionEnvClaimed` in config.ts), so a later
      // session must win via its own async context.
      //
      // 日本語
      // daemon モード: process.env には最初のセッションの ID がずっと残る（config.ts のコンストラクタの
      // ガード `sessionEnvClaimed`）ので、後続のセッションは自分の非同期コンテキストの値で勝たなければならない。
      process.env['QWEN_CODE_SESSION_ID'] = 'stale-first-session';
      const env = inSession('current-session');
      expect(env['QWEN_CODE_SESSION_ID']).toBe('current-session');
    });

    it('falls back to process.env outside any session context (single-session CLI)', () => {
      process.env['QWEN_CODE_SESSION_ID'] = 'cli-session';
      const env = getShellContextEnvVars();
      expect(env['QWEN_CODE_SESSION_ID']).toBe('cli-session');
    });

    it('isolates concurrent sessions in the same process', async () => {
      // Regression: two daemon sessions interleaving must each see their
      // own ID at spawn time, even though process.env is a single slot.
      //
      // 日本語
      // 退行防止: 2 つの daemon セッションの処理が交互に進んでも、process.env が 1 つのスロットしか
      // 無いにもかかわらず、spawn 時点でそれぞれ自分の ID を見なければならない。
      // 【補足】setTimeout で 5ms 待つことで、A と B の非同期処理をイベントループ上で交錯させる。
      // AsyncLocalStorage は await をまたいでも run() 開始時の値を保つので、両方とも自分の ID が返る。
      process.env['QWEN_CODE_SESSION_ID'] = 'stale-first-session';
      const envAfterDelay = (sessionId: string) =>
        sessionIdContext.run(sessionId, async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return getShellContextEnvVars();
        });

      const [envSeenByA, envSeenByB] = await Promise.all([
        envAfterDelay('session-A'),
        envAfterDelay('session-B'),
      ]);

      expect(envSeenByA['QWEN_CODE_SESSION_ID']).toBe('session-A');
      expect(envSeenByB['QWEN_CODE_SESSION_ID']).toBe('session-B');
    });
  });

  describe('active model id (QWEN_CODE_MODEL)', () => {
    it('passes the active model down from the Config-claimed slot', () => {
      // A subprocess that must report which model ran (the /review compose
      // step) has no other authoritative source — settings files miss /model
      // switches and describe the wrong home under QWEN_HOME isolation.
      //
      // 日本語
      // 実際にどのモデルが動いたかを報告する必要のあるサブプロセス（/review の compose ステップ）には、
      // ほかに信頼できる情報源が無い。設定ファイルは /model による切り替えを反映せず、QWEN_HOME で
      // 分離している場合は別のホームを記述してしまう。
      process.env['QWEN_CODE_MODEL'] = 'qwen3-coder-plus';
      expect(getShellContextEnvVars()['QWEN_CODE_MODEL']).toBe(
        'qwen3-coder-plus',
      );
    });

    it('omits the key when no Config has claimed the slot', () => {
      // Same rule as the session ID: nothing in process.env means the
      // spawn-site spread has nothing stale to leak, so absence is correct.
      //
      // 日本語
      // セッション ID と同じ規則: process.env に何も無ければ spawn 箇所のスプレッドに漏れる古い値も
      // 無いので、キーが無いことが正しい。
      expect('QWEN_CODE_MODEL' in getShellContextEnvVars()).toBe(false);
    });

    it('reflects a republished slot after a model switch', () => {
      // publishModelEnv in config.ts rewrites the slot on set/switchModel and
      // refreshAuth; spawn-time reads must see the CURRENT value, not one
      // captured earlier.
      //
      // 日本語
      // config.ts の publishModelEnv は setModel/switchModel と refreshAuth のたびにスロットを書き直す。
      // spawn 時の読み取りは、以前に捕捉した値ではなく「現在の」値を見なければならない。
      // 【補足】1 回目の呼び出しで値がキャッシュされていないことを、2 回呼んで確かめている。
      process.env['QWEN_CODE_MODEL'] = 'model-before-switch';
      getShellContextEnvVars();
      process.env['QWEN_CODE_MODEL'] = 'model-after-switch';
      expect(getShellContextEnvVars()['QWEN_CODE_MODEL']).toBe(
        'model-after-switch',
      );
    });
  });

  // 【補足】QWEN_CODE_MODEL_IDENTITY は「モデル ID@プロバイダー設定のダイジェスト（8 桁 16 進）」の形。
  // 同名モデルでも接続先プロバイダーが違えば区別できるようにするための識別子。実装は、識別子の
  // 末尾 `@xxxxxxxx` を取り除いた先頭部分が現在のモデル ID と一致するときだけ渡し、それ以外は空文字にする。
  describe('provider-qualified identity (QWEN_CODE_MODEL_IDENTITY)', () => {
    it('passes the qualified identity down beside the bare model', () => {
      process.env['QWEN_CODE_MODEL'] = 'qwen3-coder-plus';
      process.env['QWEN_CODE_MODEL_IDENTITY'] = 'qwen3-coder-plus@1a2b3c4d';
      const env = getShellContextEnvVars();
      expect(env['QWEN_CODE_MODEL']).toBe('qwen3-coder-plus');
      expect(env['QWEN_CODE_MODEL_IDENTITY']).toBe('qwen3-coder-plus@1a2b3c4d');
    });

    it('hands each session ITS identity, blanking rather than omitting', () => {
      // Daemon mode. The point is not what the returned record contains but
      // what the CHILD ends up with: every spawn site composes
      // `{...process.env, ...getShellContextEnvVars()}`, so an omitted key
      // leaves the parent's stale global riding the spread — the first cut of
      // this test asserted on the raw record and passed while the leak was
      // live. Compose it the way the spawn sites do.
      //
      // 日本語
      // daemon モード。要点は戻り値のレコードに何が入っているかではなく、子プロセスが最終的に何を
      // 受け取るかである。すべての spawn 箇所は `{...process.env, ...getShellContextEnvVars()}` で
      // 合成するので、省略されたキーは親の古いグローバル値をスプレッドに乗せたまま残す——このテストの
      // 初版は生のレコードに対してアサートしていたため、漏れが起きている間も通ってしまった。
      // spawn 箇所と同じ方法で合成して確かめる。
      registerSessionModel('sess-A', 'model-A', 'model-A@aaaaaaaa');
      registerSessionModel('sess-B', 'model-B', 'model-B@bbbbbbbb');
      process.env['QWEN_CODE_MODEL'] = 'model-A'; // the first to boot （最初に起動したセッション）
      process.env['QWEN_CODE_MODEL_IDENTITY'] = 'model-A@aaaaaaaa';

      const child = (sid: string) => ({ ...process.env, ...inSession(sid) });
      expect(child('sess-B')['QWEN_CODE_MODEL_IDENTITY']).toBe(
        'model-B@bbbbbbbb',
      );
      expect(child('sess-A')['QWEN_CODE_MODEL_IDENTITY']).toBe(
        'model-A@aaaaaaaa',
      );

      // A session with no identity of its own must not inherit A's either —
      // and the global describes a DIFFERENT model, so it is dropped, not
      // passed down as a qualification of the wrong one.
      //
      // 日本語
      // 自分の識別子を持たないセッションも A の識別子を継承してはならない——しかもグローバル値は
      // 「別の」モデルを表しているので、誤ったモデルの修飾として渡すのではなく破棄する（空文字にする）。
      registerSessionModel('sess-C', 'model-C');
      expect(child('sess-C')['QWEN_CODE_MODEL']).toBe('model-C');
      expect(child('sess-C')['QWEN_CODE_MODEL_IDENTITY']).toBe('');

      for (const s of ['sess-A', 'sess-B', 'sess-C']) {
        unregisterSessionModel(s);
      }
    });

    it('drops the identity with the session on unregister', () => {
      registerSessionModel('sess-X', 'model-X', 'model-X@abcdabcd');
      expect(inSession('sess-X')['QWEN_CODE_MODEL_IDENTITY']).toBe(
        'model-X@abcdabcd',
      );
      unregisterSessionModel('sess-X');
      expect(inSession('sess-X')['QWEN_CODE_MODEL_IDENTITY']).toBe('');
    });

    it('matches on the whole model id, `@` in the name included', () => {
      // Split-on-first-`@` would compare `vendor` against `vendor@2026-01`
      // and withhold a correct identity; the suffix is what is anchored.
      //
      // 日本語
      // 最初の `@` で分割すると `vendor` と `vendor@2026-01` を比べてしまい、正しい識別子を渡さなくなる。
      // 判定の基準は末尾（サフィックス `@xxxxxxxx`）の方である。
      process.env['QWEN_CODE_MODEL'] = 'vendor@2026-01';
      process.env['QWEN_CODE_MODEL_IDENTITY'] = 'vendor@2026-01@0f0f0f0f';
      expect(getShellContextEnvVars()['QWEN_CODE_MODEL_IDENTITY']).toBe(
        'vendor@2026-01@0f0f0f0f',
      );
    });

    it('drops \u2014 does not mis-qualify \u2014 a model NAMED like a qualified one', () => {
      // `foo@1a2b3c4d` is a legal model id, and the suffix rule cannot tell it
      // from `foo` qualified by a digest. The head then reads as `foo`, which
      // is not this session's model, so the identity is dropped. That costs
      // the qualification and nothing else: the subprocess falls back to the
      // bare id, which is coarser and true. Mis-qualifying would be the
      // failure; being coarse is the fail-safe direction.
      //
      // 日本語
      // `foo@1a2b3c4d` は正当なモデル ID であり、サフィックス規則ではそれと「ダイジェストで修飾された
      // `foo`」を区別できない。この場合、先頭部分は `foo` と読まれ、それはこのセッションのモデルではないので
      // 識別子は破棄される。失うのは修飾情報だけで、サブプロセスは粗いが正しい素のモデル ID に
      // フォールバックする。誤って修飾してしまうことこそが失敗であり、粗くなるのは安全側（fail-safe）である。
      process.env['QWEN_CODE_MODEL'] = 'foo@1a2b3c4d';
      process.env['QWEN_CODE_MODEL_IDENTITY'] = 'foo@1a2b3c4d';
      const env = getShellContextEnvVars();
      expect(env['QWEN_CODE_MODEL']).toBe('foo@1a2b3c4d');
      expect(env['QWEN_CODE_MODEL_IDENTITY']).toBe('');
    });

    it('blanks the key when nothing published one', () => {
      // `''`, not absent: the spawn-site spread would otherwise leak an
      // inherited value from a parent qwen-code process. `roundModelIdFrom`
      // reads an empty identity as unpublished and falls back to the bare id.
      //
      // 日本語
      // キーを省かず `''` にする。そうしないと spawn 箇所のスプレッドが、親の qwen-code プロセスから
      // 継承した値を漏らしてしまう。`roundModelIdFrom` は空の識別子を「未公開」と読み、素の ID に
      // フォールバックする。
      process.env['QWEN_CODE_MODEL'] = 'qwen3-coder-plus';
      expect(getShellContextEnvVars()['QWEN_CODE_MODEL_IDENTITY']).toBe('');
    });
  });

  describe('model is per-session, not per-process', () => {
    it('hands each session its own active model', () => {
      // One daemon process, two sessions, two /model selections. A single
      // process-global slot holds whichever booted first — and every later
      // session would then stamp a model that never ran the review, the exact
      // bug this PR opens with, relocated to the consumer.
      //
      // 日本語
      // 1 つの daemon プロセスに 2 つのセッション、2 つの /model 選択。プロセス全体で 1 つのスロットだと
      // 最初に起動した方の値しか持てず、後続のセッションはレビューを実行してもいないモデル名を記録して
      // しまう——この PR の発端となったバグが、利用側に場所を移しただけになる。
      registerSessionModel('sess-A', 'model-A');
      registerSessionModel('sess-B', 'model-B');
      process.env['QWEN_CODE_MODEL'] = 'model-A'; // the first to boot （最初に起動したセッション）

      const a = inSession('sess-A');
      const b = inSession('sess-B');

      expect(a['QWEN_CODE_MODEL']).toBe('model-A');
      expect(b['QWEN_CODE_MODEL']).toBe('model-B'); // NOT A's （A のものではない）
    });

    it('drops a session entry on unregister — no daemon leak', () => {
      registerSessionModel('sess-X', 'model-X');
      expect(inSession('sess-X')['QWEN_CODE_MODEL']).toBe('model-X');
      unregisterSessionModel('sess-X');
      delete process.env['QWEN_CODE_MODEL'];
      expect(inSession('sess-X')['QWEN_CODE_MODEL']).toBeUndefined();
    });

    it('falls back to the global slot for the single-session CLI', () => {
      process.env['QWEN_CODE_MODEL'] = 'model-only';
      expect(getShellContextEnvVars()['QWEN_CODE_MODEL']).toBe('model-only');
    });
  });

  it('sets empty string for agent/prompt to override inherited env', () => {
    // Simulates a nested qwen-code process where parent injected these
    // 親が注入したこれらの値を持つ、入れ子の qwen-code プロセスを想定している
    const env = getShellContextEnvVars();
    expect(env['QWEN_CODE_AGENT_ID']).toBe('');
    expect(env['QWEN_CODE_PROMPT_ID']).toBe('');
    // Empty strings will overwrite any stale inherited values in process.env
    // 空文字が process.env 内に継承された古い値を上書きする
  });

  // 【補足】OpenTelemetry の W3C Trace Context を子プロセスへ伝播する機能のテスト。
  // 有効時は現在のトレース/スパン ID から TRACEPARENT を作って渡し、TRACESTATE は親の古い値を
  // 消すため空文字にする。有効だがトレースコンテキストが無い場合は両方空文字にして継承値を打ち消す。
  // afterEach でモックを既定（無効・コンテキスト無し）に戻し、他のテストへの影響を防ぐ。
  describe('TRACEPARENT injection', () => {
    afterEach(() => {
      vi.mocked(isShellTracePropagationEnabled).mockReturnValue(false);
      vi.mocked(getTraceContext).mockReturnValue(null);
    });

    it('does not inject TRACEPARENT when propagation is disabled', () => {
      vi.mocked(isShellTracePropagationEnabled).mockReturnValue(false);
      const env = getShellContextEnvVars();
      expect(env['TRACEPARENT']).toBeUndefined();
    });

    it('injects TRACEPARENT when propagation is enabled and context exists', () => {
      vi.mocked(isShellTracePropagationEnabled).mockReturnValue(true);
      vi.mocked(getTraceContext).mockReturnValue({
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        spanId: 'bbbbbbbbbbbbbbbb',
        traceFlags: 1,
      });
      vi.mocked(formatTraceparent).mockReturnValue(
        '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
      );

      const env = getShellContextEnvVars();
      expect(env['TRACEPARENT']).toBe(
        '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
      );
      expect(env['TRACESTATE']).toBe('');
    });

    it('clears TRACEPARENT and TRACESTATE when propagation is enabled but no context', () => {
      vi.mocked(isShellTracePropagationEnabled).mockReturnValue(true);
      vi.mocked(getTraceContext).mockReturnValue(null);

      const env = getShellContextEnvVars();
      expect(env['TRACEPARENT']).toBe('');
      expect(env['TRACESTATE']).toBe('');
    });
  });
});
