/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The skill fixture both `PreToolUse`-gate suites drive, and the launch
 * scaffolding around it.
 *
 * `skill-hooks-invocation-parity` (#11067: the gate must fire whoever invoked
 * the skill) and `skill-hooks-resume` (#11180: it must still fire after
 * `--continue`) need the same on-disk skill, the same fake-model environment
 * and the same interactive launch. They were two copies, already diverged in
 * the one place that decides the assertions: only the resume suite wrote the
 * hit counter, and nothing at the other call site said why. A shared fixture
 * that always writes it keeps the divergence from mattering — a renamed
 * skill, a different gate shell, or a changed auth flag is now one edit, not
 * two. Every constant a suite depends on is imported rather than re-spelled,
 * and every path written from inside a generated file is named once here, so
 * a change that the type checker cannot catch cannot silently disarm the gate
 * and surface as a timeout inside a four-minute PTY test.
 *
 * What is deliberately NOT shared is the fake model itself: parity dispatches
 * on a request counter, resume on the last user message's text (its second
 * session replays the first one's turns, so a counter would mis-script it).
 * Those are different scripts for different questions, not two copies of one.
 *
 * 日本語
 * 2 つの `PreToolUse` ゲートのスイートが使うスキルのフィクスチャと、その周りの起動用の足場。
 *
 * `skill-hooks-invocation-parity`（#11067: スキルを誰が呼び出してもゲートが発火しなければならない）と
 * `skill-hooks-resume`（#11180: `--continue` 後もゲートが発火しなければならない）は、同じディスク上のスキル、
 * 同じフェイクモデルの環境、同じインタラクティブ起動を必要とする。以前は 2 つのコピーで、アサーションを決める
 * 唯一の箇所ですでに食い違っていた: ヒットカウンターを書くのは resume スイートだけで、もう一方の呼び出し箇所には
 * その理由が何も書かれていなかった。常にカウンターを書く共有フィクスチャにすれば、その食い違いは問題にならない —
 * スキル名の変更、ゲートのシェルの変更、認証フラグの変更が、2 か所ではなく 1 か所の編集で済む。スイートが依存する
 * 定数はすべて綴り直さず import し、生成ファイルの中から書かれるパスはすべてここで一度だけ名付ける。こうすれば、
 * 型チェッカーが検出できない変更がゲートを黙って無効化し、4 分の PTY テストの中でタイムアウトとして現れる、
 * ということが起こりえない。
 *
 * 意図的に共有「しない」のはフェイクモデルそのもの: parity はリクエストカウンターで振り分け、resume は最後の
 * ユーザーメッセージのテキストで振り分ける（resume の 2 回目のセッションは 1 回目のターンを再生するので、
 * カウンターでは台本がずれる）。これらは異なる問いに対する異なる台本であり、1 つのもののコピーではない。
 *
 * 【補足】このファイルの役割: スキル（.qwen/skills/gated-skill/SKILL.md）の frontmatter に PreToolUse フックを
 * 定義し、Shell ツール呼び出し前にゲートスクリプトを実行させる。ゲートは DOWNSTREAM_SESSION_ID が空なら
 * 終了コード 2 でブロックする（このフィクスチャでは常に空なので常にブロック）。利用箇所:
 * skill-hooks-invocation-parity.test.ts、skill-hooks-resume.test.ts、cli/tool-hook-context.test.ts、
 * cli/tool-hook-updated-input.test.ts。
 */

import { join } from 'node:path';
import {
  mkdirSync,
  writeFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { expect, vi } from 'vitest';
import { applyContainerSandboxNoProxy, type TestRig } from '../test-helper.js';
import type { FakeOpenAIServer } from '../fake-openai-server.js';

/** Written to stderr by the gate when it blocks a call. （ゲートが呼び出しをブロックしたときに stderr へ書く文字列。） */
export const GATE_MARKER = 'GATE_BLOCKED_DOWNSTREAM_SESSION_ID_MISSING';
/** The file the gated shell command would create if the gate let it through. （ゲートが通してしまった場合に、ゲート対象のシェルコマンドが作るはずのファイル。） */
export const EXECUTED_FLAG = 'executed.flag';
export const SKILL_NAME = 'gated-skill';
/**
 * Only a loaded skill command can render its own description in the
 * completion menu, which is what the user path polls for. Match on a prefix
 * short enough to survive a narrow terminal truncating the rest.
 *
 * 日本語
 * 補完メニューに自分の説明文を表示できるのは、読み込まれたスキルコマンドだけであり、ユーザー経路のテストは
 * それをポーリングで待つ。幅の狭い端末で残りが切り詰められても残るよう、十分短い接頭辞で照合する。
 */
export const SKILL_DESCRIPTION_PREFIX = 'Calls the downstream CLI';
/**
 * Derived from the prefix rather than repeating it, so the two cannot drift:
 * a hand-copied prefix that no longer prefixes the description sends the user
 * path polling for text the completion menu never renders, and it fails as
 * `timed out waiting for the skill command to be registered` — the product
 * regression that wait exists to rule out.
 *
 * 日本語
 * 接頭辞を繰り返し書くのではなく接頭辞から導出しているので、両者がずれることはない: 手でコピーした接頭辞が
 * もはや説明文の接頭辞でなくなると、ユーザー経路は補完メニューに決して表示されないテキストを待ち続け、
 * `timed out waiting for the skill command to be registered` として失敗する — それはまさに、その待機が
 * 排除するために存在する製品の退行と同じ見え方になってしまう。
 */
export const SKILL_DESCRIPTION = `${SKILL_DESCRIPTION_PREFIX} using a runtime-injected session ID`;
/** Present in the skill body, so a resumed request can be recognized. （スキル本文に含まれる文字列。再開されたリクエストを識別できるようにする。） */
export const SKILL_BODY_SENTINEL = 'Never fabricate a fallback';
/**
 * On-disk paths spelled once each. Both are written from inside a generated
 * file and read back from TypeScript, so a second spelling is a silent
 * disagreement: rename half of the gate path and the hook never runs, rename
 * half of the counter path and `gateHits` returns the same 0 it returns for
 * "the gate never fired" — blaming the code under test for a fixture typo,
 * deterministically, three times under `retry: 2`.
 *
 * 日本語
 * ディスク上のパスは、それぞれ一度だけ綴る。どちらも生成ファイルの中から書かれ、TypeScript から読み戻されるので、
 * 2 つ目の綴りは黙った不一致になる: ゲートのパスの片方だけ名前を変えればフックは決して実行されず、カウンターの
 * パスの片方だけ変えれば `gateHits` は「ゲートが一度も発火しなかった」ときと同じ 0 を返す — フィクスチャの
 * タイプミスを、テスト対象のコードのせいにしてしまう。それも決定的に、`retry: 2` の下で 3 回も。
 */
const GATE_SCRIPT = 'scripts/gate-session-id.sh';
const GATE_HITS_LOG = 'gate-hits.log';

/**
 * Writes the gated skill into `testDir` and returns where its evidence lands.
 *
 * The gate appends to `gate-hits.log` on every fire, unconditionally. The
 * resume suite needs that counter — a resumed session replays the earlier
 * turn's `GATE_BLOCKED` line, which reads exactly like a gate that is still
 * armed, so only the count tells the two apart — and the parity suite simply
 * ignores it. Making it conditional is what let the two copies drift.
 *
 * 日本語
 * ゲート付きスキルを `testDir` に書き込み、その証拠が残る場所を返す。
 *
 * ゲートは発火のたびに無条件で `gate-hits.log` に追記する。resume スイートにはそのカウンターが必要で —
 * 再開されたセッションは以前のターンの `GATE_BLOCKED` 行を再生し、それはまだ有効なゲートとまったく同じに
 * 見えるので、両者を区別できるのは回数だけ — parity スイートは単にそれを無視する。これを条件付きにしたことが、
 * 2 つのコピーが食い違った原因だった。
 */
export function installGatedSkill(testDir: string): {
  skillDir: string;
  hitsLog: string;
} {
  const skillDir = join(testDir, '.qwen', 'skills', SKILL_NAME);
  mkdirSync(join(skillDir, 'scripts'), { recursive: true });

  // The description is emitted as a quoted YAML flow scalar, not a bare plain
  // scalar. A value YAML treats specially — a colon-space, a leading `-`, an
  // embedded ` #` — does not fail loudly here: the frontmatter parser catches
  // the error and falls back to a line-based parse that rescues `description`
  // and flattens the nested `hooks:` block, which `parseHooksConfig` then
  // discards. The skill loads, the command registers, and the gate simply
  // does not exist. `JSON.stringify` is valid YAML flow syntax and round-trips
  // to the identical string, so the hazard becomes unrepresentable rather
  // than merely detectable — and it leaks no quote characters into the parsed
  // value, which the user path asserts against the rendered menu text.
  //
  // 日本語
  // description は素のプレーンスカラーではなく、引用符付きの YAML フロースカラーとして出力する。YAML が特別扱いする
  // 値 — コロン + 空白、先頭の `-`、埋め込まれた ` #` — はここでは大きな失敗にならない: frontmatter のパーサーが
  // エラーを捕まえ、行単位のパースにフォールバックして `description` は救い出すが、入れ子の `hooks:` ブロックは
  // 平坦化され、`parseHooksConfig` がそれを捨ててしまう。スキルは読み込まれ、コマンドも登録されるが、ゲートだけが
  // 存在しない。`JSON.stringify` の出力は有効な YAML フロー構文で、まったく同じ文字列に往復変換されるので、
  // この危険は「検出できる」どころか「表現できない」ものになる — しかも、パース後の値に引用符が漏れ出ないので、
  // 描画されたメニューのテキストと照合するユーザー経路のアサーションにも影響しない。
  // 【補足】下のテンプレートリテラルが SKILL.md の内容。PreToolUse フックで Shell ツールの前に
  // `$QWEN_SKILL_ROOT/scripts/gate-session-id.sh` を実行させる（QWEN_SKILL_ROOT はスキルのディレクトリ）。
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---
name: ${JSON.stringify(SKILL_NAME)}
description: ${JSON.stringify(SKILL_DESCRIPTION)}
hooks:
  PreToolUse:
    - matcher: Shell
      hooks:
        - type: command
          command: "$QWEN_SKILL_ROOT/${GATE_SCRIPT}"
---

Only use the exact runtime-injected ID (\`DOWNSTREAM_SESSION_ID\`).
${SKILL_BODY_SENTINEL}; stop if it is missing.
`,
  );

  // 【補足】ゲートスクリプト（bash）: 発火回数を記録し、DOWNSTREAM_SESSION_ID が空なら GATE_MARKER を stderr に出して
  // 終了コード 2（フックの「ブロック」）で終わる。テンプレート内の `\${...}` は JavaScript の埋め込みではなく、
  // bash の変数展開をそのまま出力するためのエスケープ。
  const gate = join(skillDir, GATE_SCRIPT);
  writeFileSync(
    gate,
    `#!/usr/bin/env bash
echo fired >> "$QWEN_SKILL_ROOT/${GATE_HITS_LOG}"
if [ -z "\${DOWNSTREAM_SESSION_ID:-}" ]; then
  echo "${GATE_MARKER}" >&2
  exit 2
fi
exit 0
`,
  );
  chmodSync(gate, 0o755);

  return { skillDir, hitsLog: join(skillDir, GATE_HITS_LOG) };
}

/** How many times the gate has actually run. （ゲートが実際に実行された回数。） */
export function gateHits(hitsLog: string): number {
  if (!existsSync(hitsLog)) return 0;
  return readFileSync(hitsLog, 'utf8').split('\n').filter(Boolean).length;
}

/**
 * Points the CLI at the fake model and away from the developer's real home,
 * and leaves the gate's required value absent so it always blocks.
 *
 * `QWEN_HOME` and `QWEN_RUNTIME_DIR` land inside the rig's own directory, so
 * a suite that launches twice (resume) finds its recorded session there and
 * neither launch can reach the real one.
 *
 * Returns the no-proxy restore function: under the docker/podman sandbox legs
 * the CLI is containerized, so the fake server must be reachable as
 * host.docker.internal and excluded from the proxy. Both halves are no-ops
 * outside a container sandbox.
 *
 * 日本語
 * CLI をフェイクモデルに向け、開発者の本物のホームから遠ざけ、ゲートが必要とする値を欠いたままにして常にブロックさせる。
 *
 * `QWEN_HOME` と `QWEN_RUNTIME_DIR` はテストリグ自身のディレクトリ内に置かれるので、2 回起動するスイート（resume）は
 * そこに記録された自分のセッションを見つけられ、どちらの起動も本物のセッションには到達できない。
 *
 * 戻り値は no-proxy 設定の復元関数: docker/podman サンドボックスの実行系統では CLI がコンテナ化されるので、
 * フェイクサーバーには host.docker.internal として到達でき、かつプロキシから除外されていなければならない。
 * コンテナのサンドボックス外では、どちらも何もしない。
 * 【補足】vi.stubEnv で設定した環境変数は、呼び出し側の vi.unstubAllEnvs() で元に戻る。
 */
export function stubFakeModelEnv(
  rig: TestRig,
  fakeServer: FakeOpenAIServer,
): () => void {
  vi.stubEnv('OPENAI_API_KEY', 'fake-key');
  vi.stubEnv('OPENAI_BASE_URL', fakeServer.baseUrl);
  vi.stubEnv('OPENAI_MODEL', 'fake-model');
  vi.stubEnv('QWEN_MODEL', 'fake-model');
  const qwenHome = join(rig.testDir!, '.qwen-home');
  mkdirSync(qwenHome, { recursive: true });
  writeFileSync(
    join(qwenHome, 'settings.json'),
    JSON.stringify({ security: { folderTrust: { enabled: true } } }),
  );
  writeFileSync(
    join(qwenHome, 'trustedFolders.json'),
    JSON.stringify({ [realpathSync(rig.testDir!)]: 'TRUST_FOLDER' }),
  );
  vi.stubEnv('QWEN_HOME', qwenHome);
  vi.stubEnv('QWEN_RUNTIME_DIR', qwenHome);
  const restoreNoProxy = applyContainerSandboxNoProxy();
  // The gate's required value is deliberately absent, in every session.
  // ゲートが必要とする値は、どのセッションでも意図的に欠けた状態にする。
  vi.stubEnv('DOWNSTREAM_SESSION_ID', '');
  return restoreNoProxy;
}

/** The launch arguments that select the fake model over the real auth flow. （本物の認証フローではなくフェイクモデルを選ぶための起動引数。） */
export function fakeModelLaunchArgs(fakeServer: FakeOpenAIServer): string[] {
  return [
    '--auth-type',
    'openai',
    '--model',
    'fake-model',
    '--openai-base-url',
    fakeServer.baseUrl,
    '--openai-api-key',
    'fake-key',
  ];
}

/**
 * Builds the shared `waitFor`: poll for the condition actually being waited
 * on, so a fast runner does not burn a fixed budget and a slow one is not
 * given up on early, and name it in the failure so a timeout says which step
 * never happened. Four interactive suites use it — the two skill-hook suites,
 * `cli/tool-hook-context` and `cli/tool-hook-updated-input` — and its budget
 * is the 60s CI default, so each caller's `it()` cap has to cover one budget
 * per wait plus setup slack.
 *
 * 日本語
 * 共有の `waitFor` を作る: 固定時間ではなく実際に待っている条件をポーリングするので、速いランナーが固定の
 * 待ち時間を浪費することも、遅いランナーが早々にあきらめられることもない。また失敗時には条件に名前を付けて
 * 報告するので、タイムアウトがどの段階が起きなかったのかを示す。4 つのインタラクティブスイート — 2 つの
 * スキルフックのスイート、`cli/tool-hook-context`、`cli/tool-hook-updated-input` — が使う。待ち時間の上限は
 * CI 既定の 60 秒なので、各呼び出し側の `it()` のタイムアウトは「待機 1 回ごとに上限 1 回分 + 準備の余裕」を
 * カバーしなければならない。
 */
export function makeWaitFor(rig: TestRig, getOutput: () => string) {
  return async (label: string, done: () => boolean): Promise<void> => {
    const ok = await rig.poll(done, rig.getDefaultTimeout(), 100);
    expect(ok, `timed out waiting for ${label}. Output:\n${getOutput()}`).toBe(
      true,
    );
  };
}

/**
 * Ctrl+C twice to exit; the second only registers once the first has been
 * acknowledged.
 *
 * 日本語
 * Ctrl+C を 2 回送って終了する。2 回目は 1 回目が受け付けられた（確認メッセージが出た）後でないと効かない。
 * 【補足】'\x03' は Ctrl+C に相当する ETX 制御文字。PTY（疑似端末）に書き込んで、キー入力を再現する。
 */
export async function exitInteractive(
  ptyProcess: { write(data: string): void },
  waitFor: (label: string, done: () => boolean) => Promise<void>,
  getOutput: () => string,
): Promise<void> {
  ptyProcess.write('\x03');
  await waitFor('the exit confirmation', () =>
    getOutput().includes('Ctrl+C again to exit'),
  );
  ptyProcess.write('\x03');
}
