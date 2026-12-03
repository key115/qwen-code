#!/usr/bin/env npx tsx
/**
 * Browser-free capture of the real SkillReviewDialog render (before/after),
 * using ink-testing-library so it works without Playwright/Chromium. Prints the
 * literal rendered frames — the actual TUI output the component produces.
 *
 * Runs from SOURCE — no build needed. CLI source imports
 * `@qwen-code/qwen-code-core`, which normally resolves through the package's
 * built `dist` (absent on a fresh clone, and stale whenever core src moves
 * ahead of the last build). To avoid both, this registers an ESM loader hook
 * (same idea as scripts/dev.js) that redirects root and subpath specifiers to
 * `packages/core` source, then imports the core-dependent modules
 * DYNAMICALLY so they resolve through the hook. Type-only imports below are
 * erased at runtime and never trigger core resolution.
 *
 * 日本語
 * 実物の SkillReviewDialog の描画（変更前/変更後）を、ブラウザを使わずに取得する。
 * ink-testing-library を使うので Playwright/Chromium なしで動く。描画されたフレームを
 * そのまま出力する — つまり、このコンポーネントが実際に生成する TUI の出力である。
 *
 * ソースから直接実行する — ビルド不要。CLI のソースは `@qwen-code/qwen-code-core` を import するが、
 * これは通常パッケージのビルド済み `dist` を経由して解決される（新しく clone した直後は存在せず、
 * core のソースが最後のビルドより進むと古くなる）。その両方を避けるため、ESM のローダーフック
 * （scripts/dev.js と同じ考え方）を登録して、ルートおよびサブパスの指定子を `packages/core` の
 * ソースへ振り向け、その後 core に依存するモジュールを「動的に」import してフック経由で解決させる。
 * 下の型だけの import（import type）は実行時に消えるので、core の解決を引き起こさない。
 */
// 【補足】このファイルの役割:
// - スキルレビューダイアログ（自動生成されたスキル候補を「残す/破棄/自動生成をオフ」から選ぶ UI。
//   packages/cli/src/ui/components/SkillReviewDialog.tsx）の表示を、テキストのフレームとして標準出力に出す。
// - scenarios/skill-review-dialog.ts がこのスクリプトを PTY 上で起動し、出力されたフレームを
//   terminal-capture で撮影して画像化する。第 1 引数（mode）で出す画面を選ぶ:
//     before: グローバルインストール済みの qwen（公開版）のダイアログ（比較の基準）
//     after-preview / after-turn-off / after-second: 現在のソースのダイアログの各状態
//     all（既定）: すべて
// - Ink は React で端末 UI を描く仕組み。ink-testing-library の render() は実端末の代わりに
//   メモリ上でフレームを保持し、lastFrame() で最新の画面文字列を取れる。
import React from 'react';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { EventEmitter } from 'node:events';
import { register } from 'node:module';
import { promises as fs } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../../packages/cli/src/config/settings.js';
import type { PendingSkillView } from '../../../packages/cli/src/ui/contexts/UIStateContext.js';

// 【補足】テスト用のスキル定義（SKILL.md の内容）2 つ。frontmatter（--- で囲んだ YAML）に名前と説明、
// その下が本文。プレビュー表示の確認では本文にしか無い文字列（OPENAI_BASE_URL, vi.hoisted）を待ち合わせに使う。
const ALPHA = `---
name: run-e2e-headless
description: Run the Qwen CLI headlessly against a mock model and inspect API traffic.
---

# Run E2E headless

1. Build the bundle: npm run build && npm run bundle.
2. Start the fake OpenAI server on a free port.
3. Point OPENAI_BASE_URL at it and run node dist/cli.js -p "<prompt>" --yolo.
4. Assert on the captured request/response JSON.
`;

const BETA = `---
name: vitest-mock-hoisting
description: Hoist vi.mock factories in CLI tests so mocks apply at load time.
---

# Vitest mock hoisting

- Use vi.hoisted() for values referenced inside a vi.mock() factory.
- The factory runs before the test body, so plain const refs are undefined.
`;

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll the current frame until it contains `needle`, so captures are taken only
 * once the (async) preview has actually rendered — a fixed delay races the
 * fs.readFile and can capture a stale "Loading preview…" frame.
 *
 * 日本語
 * 現在のフレームに `needle` が含まれるまでポーリングし、（非同期の）プレビューが実際に描画されてから
 * 撮影するようにする。固定の待ち時間だと fs.readFile と競合し、古い「Loading preview…」の
 * フレームを撮ってしまうことがある。
 */
async function waitForFrame(
  getFrame: () => string | undefined,
  needle: string,
  timeoutMs = 5000,
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if ((getFrame() ?? '').includes(needle)) return;
    await delay(50);
  }
  throw new Error(
    `Timed out (${timeoutMs}ms) waiting for frame to contain ${JSON.stringify(needle)}`,
  );
}

function banner(title: string) {
  const bar = '═'.repeat(74);
  console.log(`\n${bar}\n  ${title}\n${bar}`);
}

// 【補足】ダイアログのコールバック用の何もしない関数。
const noop = () => {};

// 【補足】Ink の render() に渡す偽の stdout。書き込まれた最後のフレームだけを保持する
// （Ink は画面全体を毎回書き直すので、最後の 1 枚が現在の画面になる）。columns/rows は端末サイズの代わり。
class CaptureStdout extends EventEmitter {
  columns = 100;
  rows = 30;
  private last?: string;

  write = (frame: string | Buffer) => {
    this.last = String(frame);
  };

  lastFrame = () => this.last;
}

// 【補足】Ink の render() に渡す偽の stdin。キー入力用のインターフェース（setRawMode など）を空実装で満たし、
// write() されたデータを 'readable' / 'data' イベントで Ink に届ける。
class CaptureStdin extends EventEmitter {
  isTTY = true;
  private data: string | Buffer | null = null;

  write = (data: string | Buffer) => {
    this.data = data;
    this.emit('readable');
    this.emit('data', data);
  };

  setEncoding() {}
  setRawMode() {}
  resume() {}
  pause() {}
  ref() {}
  unref() {}

  read = () => {
    const data = this.data;
    this.data = null;
    return data;
  };
}

// 【補足】グローバルインストール版の qwen はバンドル（chunks/*.js に分割）されているため、
// SkillReviewDialog を含むチャンクファイルを文字列検索で探し出す。
async function findGlobalInteractiveChunk(chunksDir: string) {
  for (const entry of await fs.readdir(chunksDir)) {
    if (!entry.endsWith('.js')) continue;
    const filePath = path.join(chunksDir, entry);
    const content = await fs.readFile(filePath, 'utf-8');
    if (
      content.includes('var SkillReviewDialog') &&
      content.includes('Esc to decide later') &&
      content.includes('startInteractiveUI')
    ) {
      return { filePath, content };
    }
  }
  throw new Error(`Could not find bundled SkillReviewDialog in ${chunksDir}`);
}

// 【補足】「変更前」の画面を、グローバルにインストールされた公開版 qwen のバンドルから描画する。
// 手順:
//   1. `npm root -g` でグローバルの node_modules を探し（QWEN_GLOBAL_PACKAGE_ROOT で上書き可）、
//      SkillReviewDialog を含むチャンクを特定する
//   2. 一時ディレクトリに全チャンクのシンボリックリンクを作る（チャンク間の相対 import を保つため）
//   3. 対象チャンクの export 文を書き換え、内部の SkillReviewDialog・KeypressProvider・
//      Ink の render・JSX ランタイムも外から使えるようにしたコピーを作る
//   4. それを動的 import し、偽の stdin/stdout で描画して、プレビューが出たフレームを返す
// こうすることで、比較の基準が「実際に出荷された版」そのものになる。
async function renderGlobalBefore(skills: PendingSkillView[]) {
  const npmRoot = execFileSync('npm', ['root', '-g'], {
    encoding: 'utf-8',
  }).trim();
  const packageRoot =
    process.env['QWEN_GLOBAL_PACKAGE_ROOT'] ??
    path.join(npmRoot, '@qwen-code', 'qwen-code');
  const packageJson = JSON.parse(
    await fs.readFile(path.join(packageRoot, 'package.json'), 'utf-8'),
  ) as { version?: string };
  const chunksDir = path.join(packageRoot, 'chunks');
  const { content } = await findGlobalInteractiveChunk(chunksDir);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-before-bundle-'));
  try {
    for (const entry of await fs.readdir(chunksDir)) {
      await fs.symlink(path.join(chunksDir, entry), path.join(tmp, entry));
    }

    const exportNeedle = 'export {\n  startInteractiveUI\n};';
    const patched = content.replace(
      exportNeedle,
      [
        'export {',
        '  startInteractiveUI,',
        '  SkillReviewDialog,',
        '  KeypressProvider,',
        '  render_default,',
        '  require_jsx_runtime',
        '};',
      ].join('\n'),
    );
    if (patched === content) {
      throw new Error('Could not patch global qwen bundle exports');
    }

    const patchedPath = path.join(tmp, 'startInteractiveUI-before-export.js');
    await fs.writeFile(patchedPath, patched);
    const mod = (await import(pathToFileURL(patchedPath).href)) as {
      SkillReviewDialog: unknown;
      KeypressProvider: unknown;
      render_default: (
        tree: unknown,
        options: Record<string, unknown>,
      ) => { unmount: () => void; cleanup?: () => void };
      require_jsx_runtime: () => {
        jsx: (type: unknown, props: Record<string, unknown>) => unknown;
      };
    };

    const jsx = mod.require_jsx_runtime();
    const stdout = new CaptureStdout();
    const stderr = new CaptureStdout();
    const stdin = new CaptureStdin();
    // 【補足】バンドル内の JSX ランタイムで要素を組み立てる（ここは .tsx の JSX 構文ではなく関数呼び出し）。
    // バンドル側の React を使わないと、React が 2 重に存在してフックが動かないため【推測】。
    const element = jsx.jsx(mod.KeypressProvider, {
      kittyProtocolEnabled: false,
      children: jsx.jsx(mod.SkillReviewDialog, {
        skills,
        onAccept: noop,
        onReject: noop,
        onClose: noop,
        onDismiss: noop,
      }),
    });

    const instance = mod.render_default(element, {
      stdout,
      stderr,
      stdin,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    await waitForFrame(() => stdout.lastFrame(), 'run-e2e-headless');
    const frame = stdout.lastFrame();
    instance.unmount();
    instance.cleanup?.();
    if (!frame) throw new Error('Global qwen before render produced no frame');
    return { frame, version: packageJson.version ?? 'unknown' };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

async function main() {
  // 【補足】mode は第 1 引数。shouldPrint(name) は「この画面を出力すべきか」の判定。
  const mode = process.argv[2] ?? 'all';
  const shouldPrint = (name: string) => mode === 'all' || mode === name;

  // Redirect @qwen-code/qwen-code-core to its TypeScript source so the harness
  // runs without a build and can never pick up a stale dist. Registered before
  // the dynamic imports below, which is what routes them through the hook.
  //
  // No CI test executes this loader: the harness is exercised manually only,
  // via `npm run test:terminal-bench` (vitest.terminal-bench.config.ts). Keep
  // the `named` map in sync with the named entries in the exports map of
  // packages/core/package.json; scripts/check-core-subpath-exports.mjs gates
  // the real (compiled) resolution path in CI.
  //
  // 日本語
  // @qwen-code/qwen-code-core を TypeScript のソースへ振り向け、ハーネスがビルドなしで動き、
  // 古い dist を決して拾わないようにする。下の動的 import より前に登録するので、それらがフックを通る。
  //
  // このローダーを実行する CI テストは無い: ハーネスは手動でのみ動かす
  // （`npm run test:terminal-bench`、vitest.terminal-bench.config.ts 経由）。`named` のマップは
  // packages/core/package.json の exports マップにある名前付きエントリと同期させること。
  // CI では scripts/check-core-subpath-exports.mjs が実際の（コンパイル済みの）解決経路を検査している。
  // 【補足】実際にこのハーネスを起動しているのは scenarios/skill-review-dialog.ts（run.ts 経由）であり、
  // 上記の test:terminal-bench が本当に経由しているかは未確認【推測】。
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../..',
  );
  const coreSrcUrl = pathToFileURL(
    path.join(repoRoot, 'packages', 'core', 'index.ts'),
  ).href;
  const coreModulesUrl = pathToFileURL(
    path.join(repoRoot, 'packages', 'core', 'src') + '/',
  ).href;
  // 【補足】loader は Node.js のモジュール解決フック（resolve フック）のソースコード文字列。
  // - '@qwen-code/qwen-code-core' そのもの → packages/core/index.ts
  // - '@qwen-code/qwen-code-core/<名前>' → named マップにあればその .ts、無ければ src/<パス>.ts(x) を探す
  // - それ以外 → 通常の解決（nextResolve）に任せる
  // register() に data: URL で渡すことで、別ファイルを作らずにフックを登録している。
  const loader = `
    import { existsSync } from 'node:fs';
    const prefix = '@qwen-code/qwen-code-core/';
    const named = new Map([
      ['omni', 'omni/index.ts'], ['omniPolicyCollection', 'omni/policy/model-call-collection.ts'],
      ['transcriptRecords', 'utils/transcript-records.ts'], ['envVarResolver', 'utils/envVarResolver.ts'],
      ['shellResult', 'utils/shell-result.ts'],
      ['goalWire', 'goals/goal-wire.ts'], ['memoryScopes', 'memory/scopes.ts'],
      ['subSessionConstants', 'tools/sub-session-constants.ts'], ['toolWriteOrigin', 'services/tool-write-origin.ts'],
      ['userPromptSubmitContext', 'hooks/user-prompt-submit-context.ts'], ['noFollowOpen', 'utils/no-follow-open.ts'],
      ['conversationsRuntimeMarker', 'utils/conversations-runtime-marker.ts'],
      ['subagentRuntime', 'subagent-runtime.ts'],
      ['storage', 'config/storage.ts'], ['atomicFileWrite', 'utils/atomicFileWrite.ts'],
      ['debugLogger', 'utils/debugLogger.ts'], ['board', 'board.ts'],
      ['telemetryConstants', 'telemetry/constants.ts'],
    ]);
    export function resolve(specifier, context, nextResolve) {
      if (specifier === '@qwen-code/qwen-code-core') {
        return { shortCircuit: true, url: '${coreSrcUrl}', format: 'module' };
      }
      if (specifier.startsWith(prefix)) {
        const subpath = specifier.slice(prefix.length);
        const namedPath = named.get(subpath);
        if (namedPath) return { shortCircuit: true, url: new URL(namedPath, '${coreModulesUrl}').href, format: 'module' };
        const stem = subpath.replace(/\\.js$/, '');
        for (const ext of ['.ts', '.tsx']) {
          const candidate = new URL(stem + ext, '${coreModulesUrl}');
          if (existsSync(candidate)) return { shortCircuit: true, url: candidate.href, format: 'module' };
        }
      }
      return nextResolve(specifier, context);
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(loader)}`);

  // Import core-dependent modules ONLY after the loader is registered. The
  // dialog under review is deliberately NOT imported here — `before` mode must
  // not depend on (or execute) the implementation being reviewed, so a
  // regression in the new dialog can never break the baseline capture.
  //
  // 日本語
  // core に依存するモジュールは、ローダーを登録した「後」でのみ import する。レビュー対象のダイアログは
  // 意図的にここでは import しない — `before` モードはレビュー中の実装に依存（も実行も）してはならず、
  // 新しいダイアログに回帰があっても基準の撮影が壊れないようにするためだ。
  const [{ KeypressProvider }, { ConfigContext }, { SettingsContext }] =
    await Promise.all([
      import('../../../packages/cli/src/ui/contexts/KeypressContext.js'),
      import('../../../packages/cli/src/ui/contexts/ConfigContext.js'),
      import('../../../packages/cli/src/ui/contexts/SettingsContext.js'),
    ]);

  // 【補足】ダイアログが内部で参照する Config と設定の最小限の偽物。`as unknown as Config` は
  // 型チェックを迂回する二段キャスト（必要なメソッドだけ持つオブジェクトを Config として扱う）。
  const fakeConfig = {
    setAutoSkillEnabled: () => {},
    getBareMode: () => false,
    isSafeMode: () => false,
  } as unknown as Config;

  const fakeSettings = {
    setValue: () => {},
    merged: { general: {}, memory: { enableAutoSkill: true } },
  } as unknown as LoadedSettings;

  // 【補足】ダイアログが必要とする React Context（キー入力・Config・設定）のプロバイダーで包む関数。
  const wrap = (node: React.ReactNode) => (
    <KeypressProvider kittyProtocolEnabled={false}>
      <ConfigContext.Provider value={fakeConfig}>
        <SettingsContext.Provider value={fakeSettings}>
          {node}
        </SettingsContext.Provider>
      </ConfigContext.Provider>
    </KeypressProvider>
  );

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-textcap-'));
  // try/finally so a failed render or frame-wait doesn't leak the temp dir.
  // 日本語: try/finally にして、描画やフレーム待ちが失敗しても一時ディレクトリが残らないようにする。
  try {
    const alphaPath = path.join(dir, 'run-e2e-headless', 'SKILL.md');
    const betaPath = path.join(dir, 'vitest-mock-hoisting', 'SKILL.md');
    await fs.mkdir(path.dirname(alphaPath), { recursive: true });
    await fs.mkdir(path.dirname(betaPath), { recursive: true });
    await fs.writeFile(alphaPath, ALPHA);
    await fs.writeFile(betaPath, BETA);

    // 【補足】レビュー対象のスキル一覧。stagedManifestPath は一時ディレクトリに置いた SKILL.md で、
    // ダイアログはこれを非同期に読んでプレビューを表示する。
    const skills: PendingSkillView[] = [
      {
        name: 'run-e2e-headless',
        description:
          'Run the Qwen CLI headlessly against a mock model and inspect API traffic.',
        stagedManifestPath: alphaPath,
      },
      {
        name: 'vitest-mock-hoisting',
        description:
          'Hoist vi.mock factories in CLI tests so mocks apply at load time.',
        stagedManifestPath: betaPath,
      },
    ];

    // ── BEFORE ──────────────────────────────────────────────────────────────── （変更前の画面）
    if (shouldPrint('before')) {
      try {
        const before = await renderGlobalBefore(skills);
        banner(
          `BEFORE — global qwen ${before.version} dialog (name + description only)`,
        );
        console.log(before.frame);
      } catch (err) {
        // The baseline must come from the globally installed qwen or not at
        // all — a hand-maintained pre-change fixture can silently drift from
        // what actually shipped, so there is deliberately no local fallback.
        // 日本語: 基準はグローバルにインストールされた qwen から取るか、取らないかのどちらかしかない —
        // 手作業で保守する「変更前」のフィクスチャは、実際に出荷されたものから黙ってずれうるので、
        // ローカルの代替手段はあえて用意していない。
        const reason = err instanceof Error ? err.message : String(err);
        banner('BEFORE — unavailable: could not render the global qwen dialog');
        console.log(
          `${reason}\nInstall it first: npm install -g @qwen-code/qwen-code`,
        );
        if (mode === 'before') throw err;
      }
    }

    // ── AFTER: skipped entirely in `before` mode so the baseline capture never
    // executes the implementation under review.
    // 日本語: 変更後（AFTER）: `before` モードではまったく実行しない。基準の撮影がレビュー対象の実装を
    // 決して実行しないようにするため。
    if (mode === 'all' || mode.startsWith('after-')) {
      const { SkillReviewDialog } = await import(
        '../../../packages/cli/src/ui/components/SkillReviewDialog.js'
      );

      // 【補足】ダイアログを閉じたら「自動スキルをオフにした」旨のテキストに切り替える小さなラッパー部品。
      // React.useState は関数コンポーネントで状態を持つフック（Java のフィールドに近い役割）。
      function AfterHarness({
        dialogSkills,
      }: {
        dialogSkills: PendingSkillView[];
      }) {
        const [open, setOpen] = React.useState(true);
        if (!open) {
          return (
            <Text>
              Auto-skill turned off. Re-enable it any time from /memory.
            </Text>
          );
        }
        return (
          <SkillReviewDialog
            skills={dialogSkills}
            onAccept={noop}
            onReject={noop}
            onClose={() => setOpen(false)}
            onDismiss={() => setOpen(false)}
          />
        );
      }

      // The preview and turn-off frames showcase the COMMON single-skill case
      // (1/1, no bulk options); the advance frame needs a two-skill batch. They
      // use separate dialog instances so `all` can show both — a single-skill
      // dialog closes on its first decision and could never reach a second
      // skill (this exact mismatch once made default-mode runs time out).
      //
      // 日本語
      // プレビューとオフ操作のフレームは「よくある 1 件だけ」のケース（1/1、一括操作のオプションなし）を見せ、
      // 次へ進むフレームには 2 件のバッチが必要。`all` で両方見せられるよう別々のダイアログを使う —
      // 1 件だけのダイアログは最初の決定で閉じるので 2 件目には決して進めない
      // （まさにこの食い違いで、以前は既定モードの実行がタイムアウトしていた）。
      if (mode !== 'after-second') {
        const single = render(
          wrap(<AfterHarness dialogSkills={[skills[0]!]} />),
        );
        // Wait for body-only text from the skill's preview (not its name or
        // description, which show before the async read resolves).
        // 日本語: スキルのプレビューにしか無い本文のテキストを待つ（名前や説明は非同期の読み込みが終わる前に表示されるので使えない）。
        await waitForFrame(() => single.lastFrame(), 'OPENAI_BASE_URL');
        if (shouldPrint('after-preview')) {
          banner(
            'AFTER — common 1/1 review with inline preview and visible turn-off option',
          );
          console.log(single.lastFrame());
        }
        if (shouldPrint('after-turn-off')) {
          // Select "Turn off auto-generated skills" — in the single-skill case
          // the options are keep / discard / turn-off, so numeric quick-select
          // "3" picks it.
          // 日本語: 「Turn off auto-generated skills」を選ぶ — 1 件だけのケースでは選択肢が
          // keep / discard / turn-off の 3 つなので、数字のクイック選択 "3" でこれが選ばれる。
          single.stdin.write('3');
          await waitForFrame(() => single.lastFrame(), 'turned off');
          banner(
            'AFTER — after selecting "Turn off auto-generated skills": batch closed',
          );
          console.log(single.lastFrame());
        }
        single.unmount();
      }

      if (shouldPrint('after-second')) {
        const batch = render(wrap(<AfterHarness dialogSkills={skills} />));
        await waitForFrame(() => batch.lastFrame(), 'OPENAI_BASE_URL');
        // Drive Enter (keep skill 1 → advance to skill 2), then wait for body-only
        // text from the SECOND skill's preview so we never capture "Loading preview…".
        // 日本語: Enter を送り（スキル 1 を残す → スキル 2 へ進む）、その後「2 件目」のプレビューにしか無い本文を待つ。
        // こうすれば「Loading preview…」の状態を撮ってしまうことがない。
        batch.stdin.write('\r');
        await waitForFrame(() => batch.lastFrame(), 'vi.hoisted');
        banner('AFTER — 2/2 final batch item hides bulk options');
        console.log(batch.lastFrame());
        batch.unmount();
      }
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// 【補足】`void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告を避ける慣用句）。
// 成功なら終了コード 0、失敗なら 1 で明示的に終了する（Ink や fs の未解放ハンドルでプロセスが残らないように）。
void main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
