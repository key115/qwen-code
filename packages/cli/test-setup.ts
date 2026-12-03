/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli の vitest 共通セットアップファイル。
// packages/cli/vitest.config.ts の setupFiles に指定され、各テストファイルの実行前に
// ワーカーごとに 1 回読み込まれる（JUnit でいう全テスト共通の @BeforeAll / @BeforeEach 基盤に近い）。
// 主な仕事は次のとおり:
//   1. 開発者のシェルや CI に設定された環境変数（NO_COLOR, QWEN_HOME など）がテスト結果を
//      左右しないよう、削除または固定値で上書きする。
//   2. QWEN_HOME を一時ディレクトリに固定し、本物の ~/.qwen を読み書きしないようにする。
//   3. テストごとの autofix アンカーディレクトリ、タイマー、testing-library の待ち時間などを整える。
//   4. 構文ハイライト用ライブラリ lowlight を事前ロードし、スナップショットを安定させる。
// 【補足】ESM では import 文はファイル内のどこに書いても実行前に巻き上げ（hoist）られて先に評価される。
// 途中に import が混ざっていても、環境変数の操作より先にそのモジュールが読み込まれる点に注意。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Unset NO_COLOR environment variable to ensure consistent theme behavior between local and CI test runs
// ローカルと CI でテーマ（配色）の挙動を揃えるため、NO_COLOR 環境変数を未設定にする。
// 【補足】NO_COLOR があると色なし出力になり、色付き前提のスナップショットが一致しなくなる。
if (process.env['NO_COLOR'] !== undefined) {
  delete process.env['NO_COLOR'];
}

// Avoid writing per-session debug log files during CLI tests.
// Individual tests can still opt in by overriding this env var explicitly.
//
// 日本語
// CLI テスト中にセッションごとのデバッグログファイルを書き出さないようにする。
// 個別のテストは、この環境変数を明示的に上書きすればログ出力を有効にできる。
if (process.env['QWEN_DEBUG_LOG_FILE'] === undefined) {
  process.env['QWEN_DEBUG_LOG_FILE'] = '0';
}

// 【補足】`qwen serve`（デーモン）が自分の登録情報をディスクに永続化しないようにする。
// 未設定時だけ '1' にするので、明示的に値を入れたテストの指定は尊重される。
if (process.env['QWEN_SERVE_NO_PERSISTENT_REGISTRATION'] === undefined) {
  process.env['QWEN_SERVE_NO_PERSISTENT_REGISTRATION'] = '1';
}

// Model limits and modalities come from the regex tables unless a test opts
// into the models.dev catalog.
// モデルのトークン上限や対応モダリティ（画像入力可否など）は、テストが models.dev カタログを
// 明示的に有効化しない限り、組み込みの正規表現テーブルから決める。
// 【補足】models.dev は外部のモデル情報カタログ。有効だとネットワークやキャッシュ内容で結果が
// 変わりうるため、テストでは常に 'off' に固定して決定的（deterministic）にしている。
process.env['QWEN_CODE_MODELS_DEV'] = 'off';

// The review sandbox policy is the OPERATOR's setting for their own reviews,
// and this suite must not inherit it. A maintainer who turns the feature on
// and then runs `npm test` would otherwise watch the review tests refuse to
// run — 101 of them, measured — because the phase gates correctly do what the
// setting says. Deleting rather than pinning to a value, so `sandboxPolicy`'s
// "strictest of environment and settings" rule is left alone and a test that
// wants a policy still stubs one.
//
// 日本語
// レビュー用サンドボックスポリシーは、運用者（OPERATOR）が自分のレビューのために設定するものであり、
// このテストスイートが引き継いではならない。機能を有効にした保守担当者が `npm test` を実行すると、
// フェーズゲートが設定どおり正しく動く結果、レビュー系テストが実行を拒否してしまう（実測で 101 件）。
// 固定値で上書きせず削除するのは、`sandboxPolicy` の「環境変数と設定のうち厳しい方を採る」ルールに
// 手を加えないため。ポリシーが必要なテストは自分でスタブ（stub）する。
// 【補足】SANDBOX_SET_UID_GID もサンドボックス起動時の UID/GID 指定で、ホスト依存なので同様に消す。
delete process.env['QWEN_REVIEW_SANDBOX'];
delete process.env['SANDBOX_SET_UID_GID'];

// QWEN_RUNTIME_DIR is the OPERATOR's runtime root, and it outranks
// Storage.setRuntimeBaseDir (config/storage.ts:169). Exported on a developer
// run, any test relying on that static override alone reads and writes the
// ambient runtime root instead of its own temp dir. Deleting rather than
// pinning: tests that want the variable set it in-body.
//
// 日本語
// QWEN_RUNTIME_DIR は運用者のランタイムルートであり、Storage.setRuntimeBaseDir
// （config/storage.ts:169）による指定より優先される。開発者の環境でこれが export されていると、
// その静的な上書きだけに頼っているテストは、自分の一時ディレクトリではなく実環境のランタイムルートを
// 読み書きしてしまう。固定せず削除する理由: 値が必要なテストはテスト本体の中で自分で設定するため。
// 【補足】QWEN_CONVERSATIONS_DIR（会話履歴の保存先）も同じ理由で削除している。
delete process.env['QWEN_RUNTIME_DIR'];
delete process.env['QWEN_CONVERSATIONS_DIR'];

import { EXTRACT_NOOP_SKIP_TURNS_ENV } from '@qwen-code/qwen-code-core/memory/extract-cadence.js';

// The extraction-cadence experiment is default-off and its gate reads
// process.env on every call, so an ambient export would switch it on for every
// suite whose session schedules an extraction. Deleting rather than pinning:
// tests that exercise the experiment stub the variable in-body.
//
// 日本語
// 抽出頻度（extraction-cadence）の実験機能はデフォルト無効で、そのゲートは呼ばれるたびに
// process.env を読む。そのため環境に export されていると、抽出をスケジュールする
// セッションを使うすべてのスイートで機能が有効になってしまう。固定せず削除する理由:
// この実験を検証するテストは本体内で変数をスタブするため。
// 【補足】「抽出」は会話からメモリ（記憶）を抽出する処理（packages/core/src/memory/）のこと。
delete process.env[EXTRACT_NOOP_SKIP_TURNS_ENV];

// Registration capacity is an OPERATOR daemon setting, and `createServeApp` /
// `runQwenServe` read it straight from the ambient environment when no explicit
// option or `daemonEnv` is supplied. A maintainer who exports the documented
// downgrade value would otherwise turn the capacity assertions red, and an
// invalid value would throw at app construction, failing every test that builds
// one. Deleting rather than pinning, so tests that want a capacity still pass
// one explicitly.
//
// 日本語
// 登録上限（registration capacity）は運用者が設定するデーモンの設定値で、`createServeApp` /
// `runQwenServe` は明示的なオプションや `daemonEnv` が渡されない場合、実行環境の環境変数を
// 直接読む。保守担当者がドキュメント記載の引き下げ値を export していると上限に関するアサーションが
// 失敗し、不正な値ならアプリ構築時に例外が投げられ、アプリを構築する全テストが落ちる。
// 固定せず削除するので、上限値が必要なテストは引き続き明示的に渡す。
delete process.env['QWEN_SERVE_MAX_WORKSPACES'];

// QWEN_HOME is the OPERATOR's settings home, and this suite must not read it:
// the verification gate runs with the host's real HOME on a machine shared
// with other jobs, and a malformed $HOME/.qwen/settings.json there fails
// every operator-settings reader at once — readOperatorSettingsScopes fails
// closed by design (one polluted file failed 408 tests across 15 files in a
// measured gate run). The pin is unconditional: this repo's own agent gates
// export QWEN_HOME on steps that allowlist vitest, and honoring an ambient
// home reopens the mass-failure mode above and lets settings-writing tests
// write into the agent's live home (both measured on this suite). Tests that
// exercise QWEN_HOME set, stub, or delete it themselves.
//
// 日本語
// QWEN_HOME は運用者の設定ホーム（settings.json などの置き場所）であり、このスイートが読んでは
// ならない。検証ゲートは他のジョブと共有するマシン上でホストの本物の HOME のまま実行されるため、
// そこの $HOME/.qwen/settings.json が壊れていると、運用者設定を読むすべての処理が一斉に失敗する
// （readOperatorSettingsScopes は設計上フェイルクローズ（fail closed: 異常時は安全側に倒して失敗）する。
// 実測では汚れたファイル 1 つで 15 ファイル・408 件のテストが落ちた）。
// 固定は無条件に行う: このリポジトリ自身のエージェント用ゲートは vitest を許可するステップで
// QWEN_HOME を export しており、外から来たホームを尊重すると上記の大量失敗が再発し、
// 設定を書き込むテストがエージェントの稼働中ホームに書き込んでしまう（どちらも実測済み）。
// QWEN_HOME 自体を検証するテストは、自分で設定・スタブ・削除する。
// 【補足】「pin（固定）」= テスト用の使い捨て一時ディレクトリを作り、QWEN_HOME をそこに向けること。
const QWEN_HOME_PIN_PREFIX = 'qwen-cli-test-';
// A live pin is seconds old — one per test-file worker — so anything older
// than an hour is a leak from a terminated run, never a directory a live
// suite is using.
// 稼働中の pin は作成から数秒しか経っていない（テストファイルのワーカーごとに 1 つ）ので、
// 1 時間より古いものは強制終了した過去の実行の残骸であり、実行中のスイートが使っているものではない。
const QWEN_HOME_PIN_MAX_AGE_MS = 60 * 60 * 1000;

// 【補足】一時ディレクトリ（例: /tmp/qwen-cli-test-AbC123）を作成し、渡された env の QWEN_HOME に
// 設定してそのパスを返す。下の `pinQwenHome(process.env)` で呼ばれるほか、export されているので
// このセットアップ自体を検証するテストからも呼べる。
export function pinQwenHome(env: NodeJS.ProcessEnv): string {
  // The pinned value must stay non-empty: every production reader gates on
  // truthiness (Storage.getGlobalQwenDir does `if (envDir)`), so an ambient
  // empty string must be pinned over rather than falling through to
  // $HOME/.qwen.
  // 固定値は空文字であってはならない。本番コードはすべて真偽値判定（truthiness）で分岐する
  // （Storage.getGlobalQwenDir は `if (envDir)`）ため、環境の空文字は上書きしておかないと
  // $HOME/.qwen にフォールバックしてしまう。
  // 【補足】JS では空文字 '' は false 扱い（falsy）。Java の null チェックとは異なる点に注意。
  const qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), QWEN_HOME_PIN_PREFIX));
  env['QWEN_HOME'] = qwenHome;
  return qwenHome;
}

// Reclaim pins leaked by earlier runs. Vitest workers are terminated, not
// exited, so a `process.on('exit')` cleanup never runs; and the pin must NOT
// be deleted at teardown either — an afterAll sweep of the live pin raced
// un-awaited extension-store work still reading it (the required ubuntu check
// went red on ENOENT in extension-store/transactions). So the pin stays alive
// for the process lifetime and reaping happens here, by age, before the new
// pin is created. Best-effort: a reaper failure must never fail setup.
//
// 日本語
// 過去の実行で取り残された pin を回収する。Vitest のワーカーは正常終了（exit）ではなく
// 強制終了（terminate）されるので、`process.on('exit')` での後片付けは実行されない。
// かといって teardown 時に pin を削除してもいけない — afterAll で稼働中の pin を消したところ、
// await されていない extension-store の処理がまだ読んでいて競合し、必須の ubuntu チェックが
// extension-store/transactions で ENOENT になった。そのため pin はプロセス存続中は残し、
// 新しい pin を作る前にここで経過時間を基準に回収する。ベストエフォート:
// 回収処理の失敗でセットアップを失敗させてはならない。
// 【補足】処理手順:
//   1. os.tmpdir() 直下のディレクトリ名を列挙する（失敗したら何もせず終了）。
//   2. 'qwen-cli-test-' で始まるものだけを対象にする。
//   3. 更新時刻（mtime）が `now` から 1 時間以上前なら再帰削除する。
// 引数 now は既定値 Date.now()。テストから時刻を差し替えられるよう引数にしている【推測】。
export function reapStaleQwenHomePins(now: number = Date.now()): void {
  let names: string[];
  try {
    names = fs
      .readdirSync(os.tmpdir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(QWEN_HOME_PIN_PREFIX)) continue;
    try {
      const pin = path.join(os.tmpdir(), name);
      if (now - fs.statSync(pin).mtimeMs < QWEN_HOME_PIN_MAX_AGE_MS) continue;
      fs.rmSync(pin, { recursive: true, force: true });
    } catch {
      // A sibling run may hold or have just removed the directory; reaping
      // leaked pins is hygiene and must not fail the suite's setup.
      // 並行する別の実行がそのディレクトリを使用中、または削除した直後かもしれない。
      // 残骸の回収は衛生上の処理にすぎず、スイートのセットアップを失敗させてはならない。
    }
  }
}

// 【補足】モジュール読み込み時に即実行: 古い pin を掃除してから、このワーカー用の pin を作る。
// suiteQwenHome は下の afterAll で「最後まで消されていないか」を確認するために保持する。
reapStaleQwenHomePins();
const suiteQwenHome: string = pinQwenHome(process.env);

import { configure } from '@testing-library/react';
import { afterAll, afterEach, beforeEach } from 'vitest';

// 【補足】副作用だけを目的とした import。expect に独自マッチャー（custom matchers）を登録する。
import './src/test-utils/customMatchers.js';

// Teardown witness: the pin must outlive every test file's hooks. Vitest
// runs root-level afterAll hooks in reverse registration order (measured on
// this repo's vitest), and this hook is the first root afterAll this file
// registers, so it runs LAST — a teardown sweep of the live pin reintroduced
// anywhere below runs before it and turns every file red here. A test-file
// afterAll cannot witness this: it runs BEFORE the setup file's root
// afterAll. Tests that reassign process.env['QWEN_HOME'] do not move the
// closure variable this checks.
//
// 日本語
// teardown の見張り役（witness）: pin はすべてのテストファイルのフックより長く生き残らねばならない。
// Vitest はルートレベルの afterAll を登録の逆順で実行する（このリポジトリの vitest で実測）。
// このフックはこのファイルが最初に登録するルート afterAll なので最後に実行される。つまり、
// どこかに稼働中 pin を消す teardown が再び入り込むと、それが先に実行され、ここで全ファイルが失敗する。
// テストファイル側の afterAll ではこの検証はできない（セットアップファイルのルート afterAll より先に
// 実行されるため）。process.env['QWEN_HOME'] を再代入するテストがあっても、ここで確認する
// クロージャ変数（suiteQwenHome）は変わらない。
afterAll(() => {
  if (!fs.existsSync(suiteQwenHome)) {
    throw new Error(
      `QWEN_HOME pin ${suiteQwenHome} was deleted during the test file run; ` +
        'the pin must stay alive for the process lifetime (see the pin ' +
        'comment above).',
    );
  }
});

// Give every test its own autofix anchor dir so anchors never leak between
// tests or onto the host's real ~/.qwen; a test confirms an anchor for its
// clone via writeAnchor in its own beforeEach. Capture the base root at module
// load, BEFORE any suite repoints TMPDIR/TEMP/TMP (script-lint-isolation does,
// to exercise a fail-closed path): os.tmpdir() inside a beforeEach would then
// throw ENOENT before the test body runs.
//
// 日本語
// テストごとに専用の autofix アンカーディレクトリを用意し、アンカーがテスト間で漏れたり
// ホストの本物の ~/.qwen に書かれたりしないようにする。テストは自分の beforeEach の中で
// writeAnchor を呼び、自分の clone 用のアンカーを確定させる。ベースのルートはモジュール読み込み時、
// つまりどこかのスイートが TMPDIR/TEMP/TMP を差し替える前に取得しておく
// （script-lint-isolation はフェイルクローズ経路を試すために差し替える）。そうしないと
// beforeEach 内の os.tmpdir() が、テスト本体の実行前に ENOENT を投げてしまう。
// 【補足】beforeEach で case-XXXX を作って QWEN_AUTOFIX_ANCHOR_DIR に設定し、
// afterEach で削除して環境変数も消す、という 1 テスト単位のライフサイクル。
const autofixAnchorBase = fs.mkdtempSync(
  path.join(os.tmpdir(), 'autofix-anchor-base-'),
);
let autofixAnchorDir: string | undefined;
beforeEach(() => {
  autofixAnchorDir = fs.mkdtempSync(path.join(autofixAnchorBase, 'case-'));
  process.env['QWEN_AUTOFIX_ANCHOR_DIR'] = autofixAnchorDir;
});
afterEach(() => {
  if (autofixAnchorDir) {
    fs.rmSync(autofixAnchorDir, { recursive: true, force: true });
  }
  autofixAnchorDir = undefined;
  delete process.env['QWEN_AUTOFIX_ANCHOR_DIR'];
});

// Capture the real timer so sync-heavy suites can drain worker RPC replies.
// 本物のタイマー関数を退避しておき、同期処理の多いスイートでもワーカー RPC の応答を処理しきれるようにする。
// 【補足】テストが vi.useFakeTimers() で setTimeout を偽物に差し替えても、ここで保持した参照は
// 本物のまま。各テスト前に setTimeout(0) を 1 回待つことでイベントループを 1 周させ、
// 溜まっているメッセージ（ワーカーからの返信など）を先に処理させる。
const realSetTimeout = setTimeout;
beforeEach(() => new Promise<void>((resolve) => realSetTimeout(resolve, 0)));

// CI and the autofix verification gate run this suite on a shared,
// oversubscribed host, where the testing-library default 1s async budget is
// spent on neighbour load rather than on the code under test (the gate's
// 60s testTimeout cannot help: waitFor has its own default). Give async
// queries room there only — locally the 1s default keeps failures fast.
// Assertions are untouched: a condition that never holds still fails.
//
// 日本語
// CI と autofix の検証ゲートは、共有されて過負荷気味のホストでこのスイートを実行するため、
// testing-library のデフォルトの非同期待機（1 秒）が、テスト対象ではなく隣のジョブの負荷で
// 使い果たされてしまう（ゲートの testTimeout 60 秒は効かない: waitFor は独自の既定値を持つため）。
// そこでその環境でだけ非同期クエリに余裕を持たせる。ローカルでは 1 秒のままにして失敗を早く返す。
// アサーション自体は変えていないので、決して成立しない条件は依然として失敗する。
if (process.env['CI']) {
  configure({ asyncUtilTimeout: 10_000 });
}

// Lowlight is loaded asynchronously in production to keep it out of the
// startup-critical bundle chunk. Snapshot tests render synchronously via
// `lastFrame()` and would otherwise capture the plain-text fallback before
// the dynamic import resolves. Prime the cache once here so every test sees
// the fully-highlighted output. The loader is intentionally a tiny standalone
// module (no transitive imports of themeManager / settings / core) so this
// prime does not perturb any other test's module graph.
//
// 日本語
// Lowlight（コードブロックの構文ハイライト用ライブラリ）は、起動時に必須のバンドルチャンクから
// 外すため、本番では非同期に読み込まれる。スナップショットテストは `lastFrame()` で同期的に描画するので、
// 動的 import が解決する前のプレーンテキスト版を撮ってしまう。ここで一度キャッシュを温めておき、
// すべてのテストが完全にハイライトされた出力を見られるようにする。ローダーは意図的に小さな独立モジュール
// （themeManager / settings / core を推移的に import しない）にしてあるので、この事前ロードが
// 他のテストのモジュールグラフを乱すことはない。
// 【補足】ここではトップレベル await（ESM モジュール直下での await）を使い、読み込み完了まで
// セットアップの評価を待たせている。
import { loadLowlight } from './src/ui/utils/lowlightLoader.js';
try {
  await loadLowlight();
} catch (err) {
  // Don't crash the entire test run if lowlight fails to import; snapshot
  // tests that hit a code block will then render the plain-text fallback.
  // lowlight の import に失敗してもテスト全体は落とさない。その場合、コードブロックを含む
  // スナップショットテストはプレーンテキスト版で描画される。
  console.warn(
    '[test-setup] Failed to prime lowlight cache, snapshot tests may ' +
      'show plain-text fallback:',
    String(err),
  );
}
