/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Returns context environment variables to inject into shell subprocesses.
 *
 * Reads dynamic context (session ID, agent ID, prompt ID) from
 * AsyncLocalStorage at call time, falling back to process.env for the
 * session ID (set by Config at session start in the single-session CLI).
 * This enables downstream scripts to identify which session, agent, and
 * prompt triggered their execution — useful for tracing, audit logging,
 * and business context correlation.
 *
 * The ALS-first lookup matters in daemon mode: one process hosts many
 * sessions, but only the first Config ever claims the process-global
 * env slot (`sessionEnvClaimed` in config.ts), so process.env alone
 * would report a stale session ID for every later session.
 *
 * Must be called at spawn time within the executing async context to
 * capture the correct session/agent/prompt frame.
 *
 * 日本語
 * シェルのサブプロセスに注入するコンテキスト環境変数を返す。
 *
 * 動的なコンテキスト（セッション ID、エージェント ID、プロンプト ID）を呼び出し時点の
 * AsyncLocalStorage から読み、セッション ID については process.env にフォールバックする
 * （単一セッションの CLI では Config がセッション開始時に設定する）。これにより下流のスクリプトは、
 * どのセッション・エージェント・プロンプトが自分を起動したかを識別でき、トレース、監査ログ、
 * 業務コンテキストの関連付けに役立つ。
 *
 * ALS を優先して参照することは daemon モードで重要になる。1 つのプロセスが多数のセッションを
 * 抱えるが、プロセス全体の環境変数スロットを確保するのは最初の Config だけ（config.ts の
 * `sessionEnvClaimed`）なので、process.env だけでは後続のセッションすべてに古いセッション ID を
 * 報告してしまう。
 *
 * 正しいセッション/エージェント/プロンプトの文脈を捕捉するため、実行中の非同期コンテキスト内で、
 * プロセス生成（spawn）の時点に呼び出さなければならない。
 */

// 【補足】このファイルの役割: シェルコマンド・フック・Monitor などで子プロセスを起動する際に、
// QWEN_CODE_SESSION_ID / QWEN_CODE_PROJECT_DIR / QWEN_CODE_CLI / QWEN_CODE_MODEL /
// QWEN_CODE_MODEL_IDENTITY / QWEN_CODE_AGENT_ID / QWEN_CODE_PROMPT_ID / TRACEPARENT を組み立てる。
// 主な呼び出し元: packages/core/src/services/shellExecutionService.ts、
// packages/core/src/hooks/hookRunner.ts、packages/core/src/tools/monitor.ts。
// AsyncLocalStorage（ALS）は Java の ThreadLocal に近いが、スレッドではなく非同期処理の
// 呼び出し連鎖（async コンテキスト）ごとに値を保持する仕組み。

import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readSync,
  statSync,
} from 'node:fs';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';
import { promptIdContext } from '../utils/promptIdContext.js';
import {
  sessionIdContext,
  getSessionProjectDir,
  getSessionModel,
  getSessionModelIdentity,
} from '../utils/sessionIdContext.js';
import {
  isShellTracePropagationEnabled,
  getTraceContext,
  formatTraceparent,
} from '../telemetry/trace-context.js';

/**
 * An entry a POSIX shell cannot exec directly. The gate demands POSITIVE
 * evidence of executability rather than enumerating known-bad shapes: an
 * enumeration answered "usable" for everything outside it, and two such
 * shapes reached the stamp in the wild — a tsx dev launch whose argv[1] is a
 * 0644 `index.ts`, and `node <pkg-dir>` whose argv[1] is the DIRECTORY, both
 * of which a shell exec answers with exit 126 while `${QWEN_CODE_CLI:-qwen}`
 * would have fallen back on empty.
 *
 * Usable means: a REGULAR file (a directory passes an X_OK probe — search
 * permission — so executability alone cannot gate it out), with execute
 * permission, that is either a `#!`-headed script (any extension) or a
 * non-script file (a native binary needs no shebang). A known script
 * extension without a shebang is unusable even when executable — the kernel
 * would hand it to a shell as shell script. The desktop tooling's vendored
 * bundle (no shebang) and a shebang-bearing 0644 script both stay filtered,
 * exactly as before. Cached per path: this runs on every shell spawn, and
 * the answer for a given entry does not change in-process.
 *
 * Exported because a producer of the stamp has to apply the same test the
 * consumer here does: `qwen review run` stamps the entry it re-enters, and a
 * stamp this function would blank is worse than no stamp — it names a path the
 * skill's `"${QWEN_CODE_CLI:-qwen}"` cannot exec, instead of falling back.
 *
 * 日本語
 * POSIX シェルが直接 exec できないエントリ（実行パス）かを判定する。この判定は、既知の悪い形を
 * 列挙するのではなく、実行可能であるという「積極的な証拠」を要求する。列挙方式ではそれ以外を
 * すべて「使える」と答えてしまい、実際に 2 つの形がスタンプ（環境変数）に紛れ込んだ。
 * argv[1] が 0644 の `index.ts` である tsx 開発起動と、argv[1] がディレクトリである
 * `node <pkg-dir>` で、どちらもシェルの exec は終了コード 126 を返す。一方
 * `${QWEN_CODE_CLI:-qwen}` は値が空ならフォールバックできていた。
 *
 * 「使える」とは: 通常ファイルであること（ディレクトリは X_OK の検査を通ってしまう——検索権限の
 * ため——ので実行可能性だけでは除外できない）、実行権限があること、そして `#!` で始まる
 * スクリプト（拡張子不問）か、スクリプトでないファイル（ネイティブバイナリには shebang 不要）
 * であること。既知のスクリプト拡張子で shebang が無いものは、実行可能でも使えない。カーネルが
 * それをシェルスクリプトとしてシェルに渡してしまうからである。デスクトップツールが同梱する
 * バンドル（shebang 無し）と、shebang 付きでも 0644 のスクリプトは、従来どおり除外される。
 * 結果はパスごとにキャッシュする。これはシェルを起動するたびに走り、あるエントリに対する答えは
 * プロセス内で変わらないため。
 *
 * export しているのは、スタンプを作る側もここ（消費側）と同じ判定を適用する必要があるため。
 * `qwen review run` は自分が再入するエントリをスタンプするが、この関数が空にしてしまうような
 * スタンプは、スタンプが無いより悪い。スキルの `"${QWEN_CODE_CLI:-qwen}"` がフォールバック
 * せずに、exec できないパスを指してしまうからである。
 * 【補足】このコメントは直下の SCRIPT_ENTRY_RE ではなく isUnusableScriptEntry() の説明。
 * 判定例: shebang 付き 0755 の `qwen` → 使える / 0755 の `cli.js`（shebang 無し）→ 使えない /
 * 存在しないパス → 使えない（例外は catch で unusable=true）。
 */
const SCRIPT_ENTRY_RE = /\.(?:mjs|cjs|js|mts|cts|ts|tsx|jsx)$/i;
const unusableCache = new Map<string, boolean>();
export function isUnusableScriptEntry(path: string): boolean {
  const cached = unusableCache.get(path);
  if (cached !== undefined) return cached;
  let unusable: boolean;
  try {
    if (!statSync(path).isFile()) {
      unusable = true;
    } else {
      accessSync(path, constants.X_OK);
      const fd = openSync(path, 'r');
      try {
        const head = Buffer.alloc(2);
        const read = readSync(fd, head, 0, 2, 0);
        const shebang = read === 2 && head.toString('utf8') === '#!';
        unusable = shebang ? false : SCRIPT_ENTRY_RE.test(path);
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    // Missing, unreadable or non-executable is unusable either way; fall back
    // to `qwen`.
    // 存在しない・読めない・実行できない、のいずれでも使えないので `qwen` にフォールバックさせる。
    unusable = true;
  }
  unusableCache.set(path, unusable);
  return unusable;
}

/**
 * Does `identity` qualify exactly `model`?
 *
 * The qualified form is `<model>@<8 lowercase hex>`; an unqualified one is the
 * bare model id. Anchored on the SUFFIX rather than split on `@`, because a
 * model id may itself contain one (`vendor@2026-01`), and splitting on the
 * first would compare the wrong halves.
 *
 * 日本語
 * `identity` は `model` を正確に修飾したものか？
 *
 * 修飾形式は `<model>@<小文字 16 進 8 桁>`、非修飾形式は素のモデル ID。`@` で分割せず接尾辞で
 * 判定している。モデル ID 自体が `@` を含みうる（`vendor@2026-01`）ため、最初の `@` で分割すると
 * 間違った部分同士を比較してしまう。
 * 【補足】例: identityDescribes('vendor@2026-01@0a1b2c3d', 'vendor@2026-01') → true。
 */
function identityDescribes(identity: string, model: string): boolean {
  const head = /^(.*)@[0-9a-f]{8}$/.exec(identity)?.[1] ?? identity;
  return head === model;
}

// 【補足】子プロセスに渡す環境変数を組み立てる本体（ファイル冒頭の JSDoc 参照）。
// 呼び出し側は `{...process.env, ...getShellContextEnvVars()}` のように合成するため、
// 「キーを省略する」と親の古い値がそのまま継承され、「空文字を書く」と上書きで消せる。
// 以下の各変数で省略か空文字かを使い分けているのはこのためである。
export function getShellContextEnvVars(): Record<string, string> {
  const env: Record<string, string> = {};

  // Prefer the per-async-context session ID (set by multi-session hosts
  // like the daemon) over the process-global env slot, which only ever
  // reflects the first session created in this process.
  // （daemon のような複数セッションのホストが設定する非同期コンテキストごとのセッション ID を、
  // このプロセスで最初に作られたセッションしか反映しないプロセス全体の環境変数スロットより優先する。）
  const sessionId =
    sessionIdContext.getStore() ?? process.env['QWEN_CODE_SESSION_ID'];
  if (sessionId) {
    env['QWEN_CODE_SESSION_ID'] = sessionId;
  }

  // The project dir a subprocess needs to find this session's harness records
  // (subagent transcripts, chats). It is keyed on the session's *launch* cwd, so
  // a subprocess that has `cd`-ed into a worktree cannot recompute it — the
  // /review skill does exactly that, and would look for a directory that never
  // existed. Passed through, never recomputed downstream.
  // Keyed on *this* session, exactly as the session id above is — a process-global
  // slot holds whichever session booted first, and in daemon mode every later one
  // would hand its subprocesses another session's directory.
  //
  // 日本語
  // サブプロセスがこのセッションのハーネス記録（サブエージェントのトランスクリプトやチャット）を
  // 見つけるのに必要なプロジェクトディレクトリ。これはセッションの「起動時」の cwd をキーにしている
  // ため、worktree へ `cd` したサブプロセスは再計算できない。/review スキルはまさにそうしており、
  // 存在しないディレクトリを探してしまう。そのため値をそのまま渡し、下流では決して再計算しない。
  // 上のセッション ID と同様に「このセッション」をキーにする。プロセス全体のスロットは最初に
  // 起動したセッションのものを保持しており、daemon モードでは後続のセッションすべてが自分の
  // サブプロセスに別セッションのディレクトリを渡してしまう。
  const projectDir =
    (sessionId ? getSessionProjectDir(sessionId) : undefined) ??
    process.env['QWEN_CODE_PROJECT_DIR'];
  if (projectDir) {
    env['QWEN_CODE_PROJECT_DIR'] = projectDir;
  }

  // The CLI a subprocess should call to reach *this* build.
  //
  // A skill that shells out to `qwen …` gets whatever `qwen` PATH resolves to,
  // which is not necessarily the code that launched it: run `npm run dev:daemon`
  // on a machine with an older global install and every `qwen review …` the
  // /review skill issues lands in the old binary. Measured: a current-source
  // daemon told its shell to run `qwen review agent-prompt --role 0`, PATH
  // resolved to a v0.19.10 global whose `agent-prompt` predates `--role`, and the
  // run died on `Missing required argument: chunk` — the skill and the CLI running
  // it were different programs.
  //
  // So the entry is passed down instead of rediscovered. The bin wrapper sets it
  // (it is the executable entry, and knows its own path); a subprocess prefers it
  // and falls back to `qwen` when it is absent, which is exactly the old behaviour.
  //
  // Passed down only when a shell could actually exec it. The variable predates
  // this mechanism with a SECOND meaning: the desktop app's tooling sets it to a
  // vendored `dist/cli.js` — a module path for `node <path>`, with no shebang —
  // and a shell handed that would run the bundle as a shell script. The gate
  // asks for positive evidence — a regular file with the execute bit, plus a
  // `#!` header for script extensions; a native binary needs no shebang and
  // still passes.
  //
  // Filtering means writing an EMPTY STRING, not omitting the key — the same
  // rule the agent/prompt IDs below already follow, and for the same reason:
  // every spawn site composes the child env as `{...process.env, ...this}`, so
  // a key omitted here arrives anyway, inherited through the spread. The first
  // cut omitted, and on exactly the hosts the filter was written for the value
  // leaked through and every `"${QWEN_CODE_CLI:-qwen}"` died on exit 126.
  // Empty is safe for the consumer: the `:-` expansion falls back to `qwen` on
  // unset AND on empty.
  //
  // 日本語
  // サブプロセスが「このビルド」に到達するために呼ぶべき CLI。
  //
  // `qwen …` を実行するスキルは PATH が解決した `qwen` を使うが、それが自分を起動したコードとは
  // 限らない。古いグローバルインストールがあるマシンで `npm run dev:daemon` を実行すると、
  // /review スキルが発行する `qwen review …` はすべて古いバイナリに行ってしまう。実測例: 最新ソースの
  // daemon がシェルに `qwen review agent-prompt --role 0` を実行させたところ、PATH は `--role` より
  // 前の `agent-prompt` しか持たない v0.19.10 のグローバルに解決され、実行は
  // `Missing required argument: chunk` で失敗した。スキルとそれを動かす CLI が別のプログラムだった。
  //
  // そこでエントリを再探索させずに受け渡す。bin ラッパーがこれを設定し（実行エントリであり、
  // 自分のパスを知っている）、サブプロセスはこれを優先し、無ければ `qwen` にフォールバックする。
  // これは従来の挙動そのものである。
  //
  // 渡すのはシェルが実際に exec できる場合だけ。この変数はこの仕組みより前から「別の意味」で
  // 使われていた。デスクトップアプリのツールは、同梱の `dist/cli.js`（`node <path>` 用の
  // モジュールパスで shebang 無し）を設定しており、シェルにそれを渡すとバンドルをシェルスクリプト
  // として実行してしまう。判定は積極的な証拠を求める: 実行ビット付きの通常ファイルであり、
  // スクリプト拡張子なら `#!` ヘッダーがあること。ネイティブバイナリは shebang 不要でそのまま通る。
  //
  // 除外とは「キーを省略する」ことではなく「空文字を書く」ことである。下のエージェント/プロンプト
  // ID と同じ規則で、理由も同じ: すべての spawn 箇所は子の環境を `{...process.env, ...this}` で
  // 合成するため、ここで省略したキーはスプレッド経由で結局継承される。最初の実装は省略しており、
  // まさにこのフィルタの対象ホストで値が漏れ、`"${QWEN_CODE_CLI:-qwen}"` がすべて終了コード 126 で
  // 失敗した。空文字は消費側にとって安全で、`:-` 展開は未設定でも空でも `qwen` にフォールバックする。
  const cliEntry = process.env['QWEN_CODE_CLI'];
  if (cliEntry) {
    env['QWEN_CODE_CLI'] = isUnusableScriptEntry(cliEntry) ? '' : cliEntry;
  }

  // The model id that is ACTIVE in this session, for subprocesses that report
  // which model ran (the /review skill stamps its compose report with one).
  // Settings files are not a substitute: they miss /model switches, and under
  // QWEN_HOME isolation they describe a different home entirely. Config
  // publishes it per session and republishes on every model change
  // (publishModelEnv in config.ts). Keyed on this session exactly as the
  // project dir above is — a process-global slot would hold whichever session
  // booted first, and in daemon mode every later one would hand its
  // subprocesses another session's model. Falls back to the global slot for the
  // single-session CLI. Omitted (not blanked) when absent, for the session ID's
  // reason — no value in this process means the spawn-site spread has nothing
  // stale to leak.
  //
  // 日本語
  // このセッションで「現在有効な」モデル ID。どのモデルが実行したかを報告するサブプロセス向け
  // （/review スキルは集約レポートにこれを刻印する）。設定ファイルでは代用できない。/model による
  // 切り替えを反映せず、QWEN_HOME 分離下では別のホームを記述しているからである。Config がセッション
  // ごとに公開し、モデル変更のたびに再公開する（config.ts の publishModelEnv）。上のプロジェクト
  // ディレクトリと同様にこのセッションをキーにする。プロセス全体のスロットは最初に起動したセッションの
  // 値を保持し、daemon モードでは後続のセッションが別セッションのモデルを渡してしまう。単一セッションの
  // CLI 用にはグローバルスロットへフォールバックする。値が無い場合はセッション ID と同じ理由で
  // （空にせず）省略する。このプロセスに値が無ければ、spawn 箇所のスプレッドで漏れる古い値も無い。
  const model =
    (sessionId ? getSessionModel(sessionId) : undefined) ??
    process.env['QWEN_CODE_MODEL'];
  if (model) {
    env['QWEN_CODE_MODEL'] = model;
  }

  // The same model qualified by WHERE it resolves (`<model>@<8-hex of
  // authType+baseUrl>`), for consumers that must not treat one id exposed by
  // two provider configurations as one model — /review's incremental anchor
  // above all. Keyed per session exactly as the model above is, and for a
  // sharper reason: the process-global slot belongs to whichever session
  // claimed it, and handing that to another session is worse than handing it
  // nothing — a confidently WRONG identity passes a gate the bare id would
  // have failed. The global slot stays the single-session CLI's fallback.
  //
  // Written as `''` on a miss rather than omitted, for the reason the agent
  // and prompt ids below are: every spawn site composes the child env as
  // `{...process.env, ...getShellContextEnvVars()}`, so an omitted key is not
  // a withheld value — the parent's stale one rides the spread. Only an
  // explicit empty string overwrites it, and `roundModelIdFrom` reads an
  // empty identity as "unpublished" and falls back to the bare model id.
  //
  // The fallback is guarded too: a global identity that does not describe
  // THIS session's model qualifies the wrong one, so it is dropped rather
  // than passed down.
  //
  // 日本語
  // 同じモデルを「どこで解決されるか」で修飾したもの（`<model>@<authType+baseUrl の 16 進 8 桁>`）。
  // 2 つのプロバイダー設定が公開する同一 ID を 1 つのモデルとして扱ってはならない消費側——何より
  // /review の差分レビュー用アンカー——のためのもの。上のモデルと同様にセッションごとにキーを取るが、
  // 理由はより切実である。プロセス全体のスロットはそれを確保したセッションのもので、それを別の
  // セッションに渡すのは何も渡さないより悪い。自信満々に「間違った」識別子は、素の ID なら通らなかった
  // ゲートを通過してしまう。グローバルスロットは単一セッション CLI のフォールバックとして残す。
  //
  // 取得できない場合は省略せず `''` を書く。理由は下のエージェント/プロンプト ID と同じ:
  // すべての spawn 箇所は子の環境を `{...process.env, ...getShellContextEnvVars()}` で合成するので、
  // 省略したキーは値を伏せたことにならず、親の古い値がスプレッドで乗ってしまう。明示的な空文字だけが
  // それを上書きでき、`roundModelIdFrom` は空の識別子を「未公開」と読んで素のモデル ID にフォールバックする。
  //
  // フォールバックにもガードがある。「このセッションの」モデルを記述しないグローバル識別子は
  // 別のモデルを修飾しているので、渡さずに捨てる。
  const globalIdentity = process.env['QWEN_CODE_MODEL_IDENTITY'];
  const modelIdentity =
    (sessionId ? getSessionModelIdentity(sessionId) : undefined) ??
    (globalIdentity && model && identityDescribes(globalIdentity, model)
      ? globalIdentity
      : undefined);
  env['QWEN_CODE_MODEL_IDENTITY'] = modelIdentity ?? '';

  // For agent/prompt IDs: explicitly set empty string when no ALS context
  // exists, so that stale values inherited from a parent qwen-code process
  // (via process.env spread) are overwritten rather than leaked.
  // （エージェント/プロンプト ID は、ALS コンテキストが無いときは明示的に空文字を設定する。
  // 親の qwen-code プロセスから process.env のスプレッド経由で継承された古い値を、漏らさず上書きするため。）
  const agentId = getCurrentAgentId();
  env['QWEN_CODE_AGENT_ID'] = agentId ?? '';

  const promptId = promptIdContext.getStore();
  env['QWEN_CODE_PROMPT_ID'] = promptId ?? '';

  // 【補足】OpenTelemetry の W3C Trace Context を子プロセスへ伝播する（設定で有効なときのみ）。
  // TRACEPARENT に現在のトレース/スパン ID を入れ、子プロセス側のトレースを親と連結できるようにする。
  // コンテキストが無ければ空文字で親の古い値を上書きする。TRACESTATE は常に空にする。
  if (isShellTracePropagationEnabled()) {
    const ctx = getTraceContext();
    env['TRACEPARENT'] = ctx ? formatTraceparent(ctx) : '';
    env['TRACESTATE'] = '';
  }

  return env;
}
