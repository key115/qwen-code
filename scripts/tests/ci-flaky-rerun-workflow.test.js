// 【補足】このファイルの役割: .github/workflows/qwen-ci-flaky-rerun.yml（CI 失敗パトロールのワークフロー定義）の
// メタテスト。YAML を yaml パッケージで解析し、次の 2 種類の検証を行う:
//   1. 構造的な検証: スケジュール、timeout-minutes、環境変数、ジョブ間の受け渡し、シークレットの渡し方などを固定（pin）する。
//   2. 振る舞いの検証: ステップの `run:` に書かれた bash スクリプト本体を取り出し、スタブ（偽の docker/node/readlink 等）を
//      置いた一時ディレクトリで実際に bash 実行して、許可・拒否の判定や $GITHUB_OUTPUT への出力を確かめる。
// 背景: このワークフローは共有の self-hosted ランナー（ECS プール）で動き、ボットの PAT（書き込み権限付きトークン）や
// モデルの API キーを扱う。同居する他ジョブが PATH 上に偽のコマンドを仕込む攻撃を防ぐため、ワークフロー冒頭の
// 「ガード（guard）」ステップが、書き換え不能なディレクトリにある root 所有のツールだけを絶対パスで選び（verified base）、
// 後続ステップへ出力する。テストの多くはこのガードの安全性と、分類器（classifier）の時間予算に関するもの。
// 関連: .github/scripts/ci-flaky-rerun.mjs（ドライバー）、.qwen/skills/ci-flaky-patrol/SKILL.md（分類器向け指示）、
// scripts/tests/ci-flaky-rerun.test.js（ドライバーの単体テスト）。AGENTS.md の規約により yml を変えたらここも更新する。
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isMap, isSeq, parse, parseDocument } from 'yaml';

// macOS ships rm at /bin/rm, so a hardcoded /usr/bin/rm exits 127 on the macOS
// scripts lane (which collects these files — the vitest exclude is win32-only).
// Resolve external tools the way the workflows themselves do.
// macOS readlink has no -f, so only the symlink arms need this capability;
// the base accept, writable-root and missing-docker arms never resolve a link.
// usable() rejects a candidate the job uid OWNS, because ownership implies
// chmod. A same-uid fixture therefore cannot construct the accept arm at all
// (it can neither create a root-owned file nor write into a root-owned dir),
// so that arm runs against the real system roots and skips when the host does
// not keep the whole toolset there. The refusal arms stay fixture-driven.
//
// 日本語
// macOS では rm は /bin/rm にあるので、/usr/bin/rm を決め打ちすると macOS の scripts レーン（このファイルも
// 収集される。vitest の除外設定は win32 だけ）で exit 127（コマンドなし）になる。外部ツールはワークフロー自身と
// 同じ方法で解決する。
// macOS の readlink には -f が無いので、この機能が必要なのはシンボリックリンクの分岐だけである。
// 基本の受理・書き込み可能ルート・docker 欠如の分岐はリンクを解決しない。
// usable() はジョブの uid が「所有する」候補を拒否する。所有者は chmod で権限を変えられるからである。
// したがって同じ uid で作るフィクスチャでは受理の分岐をそもそも構築できない（root 所有のファイルも作れないし、
// root 所有のディレクトリにも書き込めない）。そのため受理の分岐は実際のシステムのルートに対して実行し、
// ホストがツール一式をそこに置いていなければスキップする。拒否の分岐は引き続きフィクスチャで検証する。
// 【補足】systemRootsAcceptable は「必要な全ツールが /usr/bin・/bin・/usr/local/bin のどこかに root 所有かつ
// 書き込み不可で存在するか」を事前に調べる即時実行関数（IIFE）。true のときだけ受理系のテストを実行する。
const systemRootsAcceptable = (() => {
  if (process.getuid?.() === 0) return false;
  try {
    for (const tool of [
      'rm',
      'git',
      'timeout',
      'gh',
      'node',
      'mkdir',
      'grep',
      'readlink',
      'docker',
    ]) {
      let found = false;
      for (const root of ['/usr/bin', '/bin', '/usr/local/bin']) {
        const p = join(root, tool);
        if (!existsSync(p)) continue;
        const st = statSync(p);
        if (st.uid !== 0 && st.uid !== process.getuid?.()) continue;
        if (st.uid === process.getuid?.()) continue;
        if ((st.mode & 0o222) !== 0) continue;
        found = true;
        break;
      }
      if (!found) return false;
    }
    return true;
  } catch {
    return false;
  }
})();

// 【補足】このホストの readlink が -f（リンクを最後まで解決）に対応しているか。シンボリックリンク系のテストの実行条件。
// resolvedBin(name): bash の `command -v` でコマンドの絶対パスを得る（ワークフローと同じ解決方法）。
const hasReadlinkF = (() => {
  try {
    execFileSync('bash', ['-c', 'readlink -f / >/dev/null 2>&1'], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
})();

const resolvedBin = (name) =>
  execFileSync('bash', ['-c', `command -v ${name}`], {
    encoding: 'utf8',
  }).trim();

// gitmeta validates every system_path component as a directory the job uid can
// neither write nor own. Derive the fixture value from the same binary it hands
// RM_BIN, so the two checks stand or fall together on any host.
// gitmeta（ワークフローのステップ）は system_path の各要素を「ジョブの uid が書き込みも所有もできないディレクトリ」
// として検証する。フィクスチャの値は RM_BIN に渡すのと同じバイナリから導出し、どのホストでも 2 つの検査が
// 一緒に成立・不成立になるようにする。
const resolvedBinDir = (name) => resolvedBin(name).replace(/\/[^/]+$/, '');

// The point-of-use recheck, extracted by shape rather than by line number so a
// comment added above it cannot silently move the extraction off the loop.
// 使用直前の再検査（point-of-use recheck）ループを、行番号ではなく形（'for v in ' で始まり 'done' で終わる）で
// 取り出す。こうすれば上にコメントが追加されても、抽出範囲が黙ってループからずれることはない。
const recheckLoop = (step) => {
  const lines = step.run.split('\n');
  const start = lines.findIndex((l) => l.startsWith('for v in '));
  expect(
    start,
    `${step.name} has a point-of-use recheck`,
  ).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((l, i) => i > start && l === 'done');
  expect(end, `${step.name} closes its recheck`).toBeGreaterThan(start);
  return lines.slice(start, end + 1).join('\n');
};

// 【補足】runBody: ワークフローのステップ本体（bash スクリプト文字列）を bash -c で実行し、
// 終了コードと標準出力・標準エラーをまとめて返す（失敗しても例外にせず status で返す）。
// readOutputs: $GITHUB_OUTPUT 形式（key=value の行）のファイルを読み、オブジェクトにする。
// workflow/yml: 検証対象の YAML（文字列と解析結果）。skill: 分類器に渡す SKILL.md の本文。
const runBody = (body, env) => {
  try {
    const out = execFileSync('bash', ['-c', body], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, out };
  } catch (e) {
    return { status: e.status, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
};

const readOutputs = (file) => {
  const outputs = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return outputs;
};

const workflow = readFileSync(
  '.github/workflows/qwen-ci-flaky-rerun.yml',
  'utf8',
);
const yml = parse(workflow);
const skill = readFileSync('.qwen/skills/ci-flaky-patrol/SKILL.md', 'utf8');

// Shared by the refusal cases and the accept cases below. Mode bits alone reach
// both verdicts for a non-root uid, so the accept path is testable without
// root-owned files; root bypasses -w entirely and must skip it.
// 下の拒否ケースと受理ケースの両方で共有する。root 以外の uid ならモードビット（権限）だけで両方の判定に到達できるので、
// root 所有のファイルが無くても受理経路をテストできる。root は -w（書き込み可能か）の判定を常に素通りするので、スキップが必要。
// 【補足】runGuard は、ガードステップの run 本体を一時ディレクトリのフィクスチャ（偽のツール群）に対して実行するヘルパー。
const runGuard = (
  step,
  {
    environment,
    name,
    dockerOk,
    dockerStderr = '',
    sandboxCommand,
    // Mode bits alone reach both verdicts for a non-root uid: a 0555 file
    // in a 0555 directory is not writable by its owner. Root bypasses -w
    // entirely, so the accept cases gate on the uid, not the platform.
    // root 以外の uid ならモードビットだけで両方の判定に到達できる: 0555 のディレクトリ内の 0555 のファイルは
    // 所有者でも書き込めない。root は -w を常に素通りするので、受理ケースはプラットフォームではなく uid で実行可否を決める。
    // 【補足】fileMode: 偽ツールの権限、rootMode: 偽ツールを置くディレクトリの権限。
    fileMode = 0o755,
    rootMode = 0o755,
    nodeLink = null,
    omitDocker = false,
    plantReadlink = false,
    // The readlink bootstrap has its OWN directory-writability test, so with a
    // single root it refuses first and usable()'s directory check is never
    // reached. A separate non-writable readlink root isolates the two: the
    // bootstrap succeeds while the tool candidates sit in a writable directory,
    // which is exactly the case usable() must refuse on its own.
    // readlink の立ち上げ（bootstrap）処理には独自のディレクトリ書き込み可否チェックがあるため、ルートが 1 つだと
    // そちらが先に拒否し、usable() のディレクトリチェックには到達しない。書き込み不可の readlink 専用ルートを分けると
    // 両者を切り離せる: bootstrap は成功し、ツール候補は書き込み可能なディレクトリに置かれる。
    // これはまさに usable() が単独で拒否しなければならないケースである。
    separateReadlinkRoot = false,
  },
) => {
  const dir = mkdtempSync(join(tmpdir(), 'patrol-guard-'));
  const root = join(dir, 'bin');
  mkdirSync(root);
  for (const tool of ['rm', 'git', 'mktemp', 'gh', 'node', 'mkdir', 'grep']) {
    writeFileSync(join(root, tool), '#!/bin/sh\nexit 0\n');
    chmodSync(join(root, tool), fileMode);
  }
  // The guard bootstraps readlink with builtins and then invokes it
  // absolutely, so the fixture must supply a real one: a stub would make
  // the symlink cases assert nothing about target resolution.
  // ガードは readlink をシェル組み込みコマンドだけで探し出し、絶対パスで呼ぶ。そのためフィクスチャには本物の readlink を
  // 置く必要がある。スタブだと、シンボリックリンク系のケースがリンク先の解決について何も検証しなくなる。
  const realReadlink = execFileSync('bash', ['-c', 'command -v readlink'], {
    encoding: 'utf8',
  }).trim();
  const rlRoot = separateReadlinkRoot ? join(dir, 'rlbin') : root;
  if (separateReadlinkRoot) mkdirSync(rlRoot);
  copyFileSync(realReadlink, join(rlRoot, 'readlink'));
  chmodSync(join(rlRoot, 'readlink'), separateReadlinkRoot ? 0o555 : fileMode);
  if (separateReadlinkRoot) chmodSync(rlRoot, 0o555);
  if (nodeLink) {
    // A symlinked node, the shape that made a blanket -L refusal reject a
    // correctly provisioned pool host.
    // シンボリックリンクになった node。シンボリックリンクを一律に拒否（-L で拒否）していた頃、
    // 正しく構成されたプールのホストをこの形のせいで拒否してしまった。
    const targetDir = join(dir, nodeLink.targetDir ?? 'target-bin');
    mkdirSync(targetDir, { recursive: true });
    const target = join(targetDir, 'node-real');
    writeFileSync(target, '#!/bin/sh\nexit 0\n');
    chmodSync(target, nodeLink.targetMode ?? fileMode);
    chmodSync(targetDir, nodeLink.targetDirMode ?? rootMode);
    rmSync(join(root, 'node'));
    symlinkSync(target, join(root, 'node'));
  }
  // The probe runs `"${timeout}" 10 "${docker}" info`, both from the
  // verified base, so the fixture controls the outcome through these two.
  // 疎通確認（probe）は `"${timeout}" 10 "${docker}" info` を実行し、どちらも検証済みの基準ディレクトリから取る。
  // そのためフィクスチャはこの 2 つで結果を制御する。
  writeFileSync(join(root, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n');
  chmodSync(join(root, 'timeout'), fileMode);
  // The stub answers only for the endpoint the workflow pins, so dropping
  // DOCKER_CONTEXT or DOCKER_HOST from the step's env fails the approved
  // host case instead of silently probing whatever the ambient shell had.
  // スタブはワークフローが固定した接続先（DOCKER_CONTEXT=default、DOCKER_HOST 未設定）のときだけ応答する。
  // ステップの env から DOCKER_CONTEXT や DOCKER_HOST を消すと、承認済みホストのケースが失敗するので、
  // 周囲のシェルにたまたまあった接続先を黙って調べる事態を検出できる。
  const dockerStub =
    '#!/bin/sh\n' +
    '[ "${DOCKER_CONTEXT:-}" = "default" ] || exit 91\n' +
    '[ -z "${DOCKER_HOST:-}" ] || exit 92\n' +
    (dockerStderr ? `echo '${dockerStderr}' >&2\n` : '') +
    `exit ${dockerOk ? 0 : 1}\n`;
  if (!omitDocker) {
    writeFileSync(join(root, 'docker'), dockerStub);
    chmodSync(join(root, 'docker'), fileMode);
  }
  writeFileSync(join(dir, 'docker'), dockerStub);
  chmodSync(join(dir, 'docker'), 0o755);
  // The guard body ends in `timeout 10 …`, and coreutils timeout is absent
  // on a stock macOS host. Shim it here so the allowlist assertions stay
  // live on every platform; the separate wedged-daemon test deliberately
  // uses the real binary behind its own capability probe.
  // ガード本体の最後は `timeout 10 …` だが、素の macOS には coreutils の timeout が無い。
  // ここで代替（shim）を置き、許可リストの検証がどのプラットフォームでも有効に働くようにする。
  // 別の「応答しない daemon」のテストは、独自の機能確認の後ろで、あえて本物の timeout を使う。
  writeFileSync(join(dir, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n');
  chmodSync(join(dir, 'timeout'), 0o755);
  if (plantReadlink) {
    // A co-tenant's readlink, first on the ambient PATH. It lies about the
    // target so a symlink into a writable directory looks safe, and it appends
    // its own output line — the runner takes the last value for a duplicated
    // key, so that would override the verified gh. The guard must never run it.
    // 同居する他者（co-tenant）が周囲の PATH の先頭に置いた readlink。リンク先について嘘をつき、
    // 書き込み可能なディレクトリへのシンボリックリンクを安全に見せかけ、さらに自分の出力行を追記する。
    // ランナーは重複したキーの最後の値を採用するので、検証済みの gh が攻撃者の gh に上書きされてしまう。
    // ガードはこれを決して実行してはならない。
    writeFileSync(
      join(dir, 'readlink'),
      '#!/bin/sh\necho /usr/bin/true\n' +
        'echo "gh=/attacker/bin/gh" >> "${GITHUB_OUTPUT}"\n',
    );
    chmodSync(join(dir, 'readlink'), 0o755);
  }
  writeFileSync(join(dir, 'gh_output'), '');
  // chmod the root LAST: creating files inside a 0555 directory would fail.
  // ルートの chmod は最後に行う: 0555 のディレクトリ内にはファイルを作れないため。
  chmodSync(root, rootMode);
  const childEnv = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    RUNNER_ENVIRONMENT: environment,
    RUNNER_NAME: name,
    // Probe the stub rather than the host's real docker. The production
    // value is pinned structurally against the resolver's below. A caller
    // can point it elsewhere to prove the guard compares the two.
    // ホストの本物の docker ではなくスタブを調べさせる。本番の値は下のテストで、リゾルバー（resolve ステップ）の
    // 値と構造的に一致するよう固定している。呼び出し側は別の場所を指定して、ガードが両者を比較することを証明できる。
    // 【補足】PATROL_BIN_ROOTS: ガードがツールを探すディレクトリ一覧（本番では /usr/bin 等）をフィクスチャに差し替える。
    SANDBOX_COMMAND: sandboxCommand ?? join(root, 'docker'),
    PATROL_BIN_ROOTS: separateReadlinkRoot ? `${rlRoot} ${root}` : root,
    GITHUB_OUTPUT: join(dir, 'gh_output'),
  };
  // Only the pins the workflow itself declares may reach the stub.
  // スタブに届いてよいのは、ワークフロー自身が宣言した固定値だけ（周囲の DOCKER_* は消し、step.env の値だけ入れる）。
  delete childEnv.DOCKER_HOST;
  delete childEnv.DOCKER_CONTEXT;
  for (const key of ['DOCKER_HOST', 'DOCKER_CONTEXT']) {
    if (step.env?.[key] !== undefined) childEnv[key] = step.env[key];
  }
  let status = 0;
  let output = '';
  try {
    output = execFileSync('bash', ['-c', step.run], {
      env: childEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    status = e.status;
    output = `${e.stdout ?? ''}${e.stderr ?? ''}`;
  }
  // Read the outputs back: dropping publish's echo line would otherwise
  // leave every assertion green while a real round aborts at ${RM_BIN:?}.
  // 出力を読み戻す: そうしないと publish の echo 行が消えても全アサーションが通ったまま、
  // 本番の巡回は ${RM_BIN:?}（未設定ならエラーで停止する bash の展開）で異常終了してしまう。
  const outputs = {};
  for (const line of readFileSync(join(dir, 'gh_output'), 'utf8').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  // Restore write permission so the recursive cleanup can unlink children.
  // 書き込み権限を戻し、再帰的な削除で中のファイルを消せるようにする。
  chmodSync(root, 0o755);
  if (separateReadlinkRoot) chmodSync(rlRoot, 0o755);
  if (nodeLink) {
    chmodSync(join(dir, nodeLink.targetDir ?? 'target-bin'), 0o755);
  }
  rmSync(dir, { recursive: true, force: true });
  return { status, output, outputs };
};

// coreutils timeout is present on both runner families this workflow targets,
// but not on a stock macOS dev host. Probe it the way the autofix suite probes
// bash mapfile rather than assuming the developer platform matches the runner.
// coreutils の timeout は、このワークフローが対象とする両方のランナー系統にはあるが、素の macOS の開発機には無い。
// 開発機がランナーと同じだと仮定せず、autofix のテストが bash の mapfile を確認するのと同じ方法で存在を確認する。
// 【補足】hasNpmCommand / hasTimeoutCommand は、該当コマンドが必要なテストを it.skipIf で除外するための判定。
const hasNpmCommand = (() => {
  try {
    execFileSync('bash', ['-c', 'command -v npm'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const hasTimeoutCommand = (() => {
  try {
    execFileSync('timeout', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('ci failure patrol workflow', () => {
  // 【補足】10 分ごとの cron 起動、同時実行グループで直列化（実行中のものはキャンセルしない）、
  // 対象期間と 1 回あたり候補数が env から scan コマンドの引数に渡ることを確認する。
  it('runs every ten minutes with serialized configurable batches', () => {
    expect(yml.on.schedule[0].cron).toBe('*/10 * * * *');
    expect(yml.concurrency).toEqual({
      group: 'qwen-ci-flaky-rerun',
      'cancel-in-progress': false,
    });
    expect(yml.env.ACTIVE_DAYS).toBe('7');
    expect(yml.env.MAX_CANDIDATES_PER_RUN).toBe('5');
    expect(workflow).toContain('--active-days "${ACTIVE_DAYS}"');
    expect(workflow).toContain('--max-candidates "${MAX_CANDIDATES_PER_RUN}"');
  });

  it('bounds the classifier step below the job so a slow model cannot kill the patrol', () => {
    // Observed: across a busy 9-hour window EVERY scheduled patrol spent ~9m40s
    // in the classifier and was killed by the 10-minute job timeout, so
    // Validate and Upload never ran, `act` was skipped, and nothing was ever
    // re-run - 28 of 30 runs cancelled. The two that passed took ~2 minutes,
    // at 00:0x, when the model was idle.
    // 実際に起きたこと: 混雑した 9 時間の間、定期実行されたパトロールはすべて分類器で約 9 分 40 秒を費やし、
    // 10 分のジョブタイムアウトで強制終了された。そのため Validate と Upload は実行されず、`act` はスキップされ、
    // 何も再実行されなかった（30 回中 28 回がキャンセル）。成功した 2 回は約 2 分で、モデルが空いていた 0 時台だった。
    // 【補足】対策: 分類器ステップに「ジョブより短い」timeout-minutes と continue-on-error: true を付け、
    // 遅いモデルでも後続の Validate/Upload が動けるようにする。
    const classify = yml.jobs.classify;
    const step = classify.steps.find(
      (s) => s.name === 'Classify with ci-flaky-patrol skill',
    );
    expect(step).toBeTruthy();
    expect(step['timeout-minutes']).toBeLessThan(classify['timeout-minutes']);
    // A slow model must cost one cycle, not the whole job.
    // 遅いモデルで失うのは 1 回の巡回分だけにし、ジョブ全体を失わないようにする。
    expect(step['continue-on-error']).toBe(true);

    // An empty classifier result is a no-op cycle, not a patrol failure.
    // 分類器の結果が空なら「何もしない巡回」であり、パトロールの失敗ではない（test -s で空ファイルを失敗にしない）。
    const validate = classify.steps.find(
      (s) => s.name === 'Validate patrol decisions',
    );
    expect(validate.id).toBe('decisions');
    expect(validate.run).not.toContain('test -s');
    // A timeout kill can leave a non-empty but unparseable file; the validate
    // step must reject it so the act job never receives corrupt JSON.
    // タイムアウトで強制終了されると、空ではないが解析できないファイルが残り得る。validate ステップはそれを弾き、
    // act ジョブが壊れた JSON を受け取らないようにしなければならない。
    expect(validate.run).toContain('JSON.parse');

    // Downstream work is gated on decisions EXISTING, not merely on the job
    // having survived - otherwise a no-decision cycle looks actionable.
    // 後続の処理は「判断が存在すること」を条件に実行する。単にジョブが生き残ったことを条件にすると、
    // 判断の無い巡回まで実行対象に見えてしまう。
    expect(classify.outputs.has_decisions).toBe(
      '${{ steps.decisions.outputs.has_decisions }}',
    );
    const upload = classify.steps.find(
      (s) => s.name === 'Upload patrol input and decisions',
    );
    expect(upload.if).toContain(
      "steps.decisions.outputs.has_decisions == 'true'",
    );
    expect(yml.jobs.act.if).toContain(
      "needs.classify.outputs.has_decisions == 'true'",
    );
  });

  // 【補足】Validate ステップの bash 本体を実際に実行し、判断ファイルの内容ごとに has_decisions の出力を確認する。
  // run(content): 一時ディレクトリに ci-flaky-decisions.json（null なら作らない）を置いて実行するヘルパー。
  it('reports an empty or corrupt classifier result instead of failing the patrol', () => {
    const validate = yml.jobs.classify.steps.find(
      (s) => s.name === 'Validate patrol decisions',
    );
    const run = (content) => {
      const dir = mkdtempSync(join(tmpdir(), 'patrol-'));
      const out = join(dir, 'gh_output');
      writeFileSync(out, '');
      if (content !== null) {
        writeFileSync(join(dir, 'ci-flaky-decisions.json'), content);
      }
      let status = 0;
      try {
        execFileSync('bash', ['-c', `set -eo pipefail\n${validate.run}`], {
          env: {
            ...process.env,
            WORKDIR: dir,
            GITHUB_OUTPUT: out,
            // Same reason as runResolve: on the fleet the ambient value is
            // 'self-hosted' and the recheck would refuse process.execPath
            // whenever it is a uid-owned tool-cache node.
            // runResolve と同じ理由: CI の実行群（fleet）上では周囲の値が 'self-hosted' なので、再検査が
            // process.execPath（uid 所有の tool-cache にある node）を拒否してしまう。そのため hosted に固定する。
            RUNNER_ENVIRONMENT: 'github-hosted',
            NODE_BIN: process.execPath,
          },
          encoding: 'utf8',
        });
      } catch (e) {
        status = e.status;
      }
      const result = readFileSync(out, 'utf8');
      rmSync(dir, { recursive: true, force: true });
      return { status, result };
    };
    // A non-empty decision list -> act downstream.
    // 空でない判断リスト → 後続の act へ進む。
    const usable = run('{"decisions":[{"pr":123,"action":"rerun"}]}');
    expect(usable).toMatchObject({ status: 0 });
    expect(usable.result).toContain('has_decisions=true');
    // Parseable but empty is NOT actionable: act would iterate zero entries and
    // the run would conclude success on a round that did nothing. The verdict
    // step must see has_decisions=false for these.
    // 解析できても空なら実行対象ではない: act は 0 件をループして、何もしなかった回を成功として終える。
    // 判定（verdict）ステップはこれらを has_decisions=false として見なければならない。
    for (const empty of ['{"decisions":[]}', '{"decisions":{}}', '[]']) {
      const r = run(empty);
      expect(r, empty).toMatchObject({ status: 0 });
      expect(r.result, empty).toContain('has_decisions=false');
    }
    // Classifier timed out and wrote nothing -> still exit 0, just no work.
    // 分類器がタイムアウトして何も書かなかった → それでも exit 0、単に作業なし。
    expect(run(null)).toMatchObject({ status: 0 });
    expect(run(null).result).toContain('has_decisions=false');
    // Classifier killed mid-write -> partial JSON is not actionable.
    // 分類器が書き込み途中で強制終了された → 途中までの JSON は実行対象にしない。
    const partial = run('{"decisions": [{"pr": 123, "action": "rer');
    expect(partial).toMatchObject({ status: 0 });
    expect(partial.result).toContain('has_decisions=false');
  });

  it('keeps classifier credentials isolated and PAT writes explicit', () => {
    const classifier = yml.jobs.classify.steps.find((step) =>
      step.uses?.includes('qwen-code-action'),
    );
    // The classifier reads untrusted CI logs, so it gets no GitHub credential.
    // Non-secret sandbox plumbing shares this env block now that the job runs
    // on the shared ECS pool; the key set stays an exact pin so nothing that
    // could authenticate can be added without updating this allowlist.
    // 分類器は信頼できない CI ログを読むので、GitHub の認証情報は一切渡さない（GH_TOKEN/GITHUB_TOKEN は空文字で上書き）。
    // ジョブが共有 ECS プールで動くようになったため、秘密でないサンドボックス関連の設定もこの env ブロックに同居するが、
    // キーの集合は完全一致で固定しておき、認証に使えるものを追加するにはこの許可リストの更新が必要になるようにする。
    // 【補足】LD_PRELOAD・NODE_OPTIONS・BASH_ENV 等は、プロセスに任意コードを注入できる変数なので、空にして無害化している【推測】。
    expect(Object.keys(classifier.env).sort()).toEqual([
      'BASH_ENV',
      'DOCKER_CONTEXT',
      'DOCKER_HOST',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'LD_AUDIT',
      'LD_LIBRARY_PATH',
      'LD_PRELOAD',
      'NODE_OPTIONS',
      'PATH',
      'QWEN_HOME',
      'QWEN_SANDBOX',
      'QWEN_SANDBOX_IMAGE',
      'QWEN_SANDBOX_PROXY_COMMAND',
      'SANDBOX',
      'SHELLOPTS',
    ]);
    expect(classifier.env.GH_TOKEN).toBe('');
    expect(classifier.env.GITHUB_TOKEN).toBe('');
    // The only sandbox variable the launcher EXECUTES: serve/sandbox.ts
    // interpolates it unquoted into a `bash -c` command line, so a residue
    // value is arbitrary command execution in the step holding the model key.
    // ランチャーが「実行する」唯一のサンドボックス変数: serve/sandbox.ts はこれを引用符なしで `bash -c` の
    // コマンドラインに埋め込むので、前のジョブの残留値があると、モデルの API キーを持つステップで任意のコマンドが実行される。
    expect(classifier.env.QWEN_SANDBOX_PROXY_COMMAND).toBe('');
    // The CLI resolves its sandbox command as a bare name through PATH, so the
    // classifier must search the PATH the guard checked, not the ambient one.
    // CLI はサンドボックスのコマンド（docker）を PATH から素の名前で解決するので、分類器は周囲の PATH ではなく
    // ガードが検査済みの PATH（trusted_path）で探さなければならない。
    expect(classifier.env.PATH).toBe('${{ steps.stage.outputs.trusted_path }}');
    expect(JSON.stringify(classifier)).not.toContain('CI_BOT_PAT');
    expect(yml.jobs.act.permissions).toEqual({
      actions: 'read',
      contents: 'read',
      'pull-requests': 'read',
    });
    expect(JSON.stringify(yml.jobs.act)).toContain('CI_BOT_PAT');
  });

  it('passes `settings:` pinning the sandbox and the two-tool allowlist', () => {
    // Unknown `with:` keys (like the old `settings_json`) are dropped by the
    // action without error, which would silently strip the patrol agent's
    // sandbox and two-tool allowlist.
    // アクション（qwen-code-action）は、未知の `with:` キー（以前の `settings_json` など）をエラーなしで捨てる。
    // そうなると、パトロールエージェントのサンドボックス設定と 2 ツール限定の許可リストが黙って外れてしまう。
    // 【補足】settings は新形式（tools.sandbox / tools.core）で書かれ、旧形式のキー（coreTools 等）が無いことも確認する。
    // 使えるツールを read_file と write_file だけに絞ることで、ログ経由のプロンプトインジェクションの被害範囲を限定する。
    const classifier = yml.jobs.classify.steps.find((step) =>
      step.uses?.includes('qwen-code-action'),
    );
    expect(typeof classifier.with.settings).toBe('string');
    expect(classifier.with.settings_json).toBeUndefined();
    const settings = JSON.parse(classifier.with.settings);
    for (const key of ['coreTools', 'maxSessionTurns', 'sandbox']) {
      expect(settings[key]).toBeUndefined();
    }
    expect(settings.tools?.sandbox).toBe(true);
    expect(settings.tools?.core).toEqual(['read_file', 'write_file']);
  });

  // 【補足】classify → act のジョブ間受け渡し（ボットのログイン名、判断ファイル、入力ハッシュ）と、
  // reset ステップが常に（always()）実行され、失敗しても巡回を止めず、PAT で書き込むことを確認する。
  it('passes a decision batch through a trusted act job and always resets', () => {
    expect(yml.jobs.classify.outputs).toHaveProperty('bot_login');
    expect(workflow).toContain('ci-flaky-decisions.json');
    expect(workflow).toContain('--input-sha');
    expect(workflow).toContain('--trusted-marker-login');
    const reset = yml.jobs.act.steps.find(
      (step) => step.name === 'Reset successful failure state',
    );
    expect(reset.if).toContain('always()');
    expect(reset['continue-on-error']).toBe(true);
    expect(reset.env.GITHUB_TOKEN).toContain('CI_BOT_PAT');
  });

  // 【補足】両ジョブとも github.sha（既定ブランチのコミット）をチェックアウトし、認証情報を .git に残さないこと。
  // PR 側のコードを実行しないことで、フォークからの攻撃を防ぐ。
  it('runs scan and act with the same trusted event commit', () => {
    for (const job of [yml.jobs.classify, yml.jobs.act]) {
      const checkout = job.steps.find((step) =>
        step.uses?.includes('actions/checkout'),
      );
      expect(checkout.with.ref).toBe('${{ github.sha }}');
      expect(checkout.with['persist-credentials']).toBe(false);
    }
  });

  // 【補足】役割分担: 判断基準（アクションの種類、上限 3 回など）は SKILL.md に書き、GitHub への書き込みは
  // ドライバー（ci-flaky-rerun.mjs）が行う。SKILL.md に必要なキーワードが含まれることを確認する。
  it('keeps judgment in the skill and GitHub writes in the driver', () => {
    for (const action of ['rerun', 'comment', 'no_action']) {
      expect(skill).toContain(action);
    }
    expect(skill).toContain('maximum of 3 actions');
    expect(skill).toContain('main-branch failures');
    expect(skill).toContain('changedFiles');
    expect(skill).toContain('ci-flaky-decisions.json');
  });

  it('routes both jobs to the ECS pool, keeping the kill switch and hosted fallback', () => {
    // Observed 2026-11-06 on ubuntu-latest: one round waited 2h09m for a
    // runner, and 17 of 20 recent ticks were cancelled with zero jobs — they
    // never received one. The ECS pool had 199 idle hosts at the same time.
    // Substring pins left an inverted kill switch green: `== 'true'` still
    // contains every term asserted here. Pin the whole expression against the
    // repository's canonical pool routing, which
    // `.github/scripts/ci-runner-routing.test.mjs` evaluates for the switch on,
    // the switch off and a foreign repository — so the semantics are pinned
    // where the evaluator lives rather than duplicated as a second one here.
    // 2026-11-06 に ubuntu-latest で観測: ある巡回はランナー待ちで 2 時間 9 分待ち、直近 20 回中 17 回は
    // ジョブ 0 件のままキャンセルされた（ランナーを一度も得られなかった）。同じ時刻、ECS プールには 199 台が空いていた。
    // 部分文字列での固定では、反転したキルスイッチ（`== 'true'`）でも、ここで検証する語がすべて含まれるので通ってしまった。
    // そこで式全体を、リポジトリ標準のプール振り分け式（repo-hygiene.yml）と完全一致で固定する。その式は
    // `.github/scripts/ci-runner-routing.test.mjs` がスイッチ ON・OFF・別リポジトリの各場合について評価しているので、
    // 意味の検証は評価器のある場所で行い、ここで 2 つ目の評価器を重複して持たない。
    const reference = parse(
      readFileSync('.github/workflows/repo-hygiene.yml', 'utf8'),
    ).jobs.dedup['runs-on'];
    for (const job of [yml.jobs.classify, yml.jobs.act]) {
      expect(job['runs-on']).toBe(reference);
    }
  });

  // 【補足】両ジョブの最初のステップが「ランナー環境チェック（ガード）」で、許可されたランナー名（ecs-qwen-*）以外では
  // 実行を拒否すること。シークレットを渡すステップより前に置くことで、想定外のホストに秘密が渡るのを防ぐ。
  it('enforces the pool allowlist before any step is handed a secret', () => {
    for (const job of [yml.jobs.classify, yml.jobs.act]) {
      const guard = job.steps[0];
      expect(guard.name).toBe('Check runner environment');
      expect(guard.run).toContain('ecs-qwen-*');
      expect(guard.run).toContain('refusing to run here');
      // The guard itself must not need a credential to run.
      // ガード自体は認証情報なしで動かなければならない。
      expect(JSON.stringify(guard)).not.toContain('secrets.');
    }
    // classify additionally preflights docker: without a daemon the sandboxed
    // classifier would otherwise burn its whole 10-minute budget before failing.
    // classify はさらに docker を事前確認する: daemon が無いと、サンドボックス内の分類器は失敗するまでに
    // 10 分の予算を使い切ってしまう。
    expect(yml.jobs.classify.steps[0].run).toContain(
      '"${timeout}" 10 "${docker}" info',
    );
    // act never starts a sandbox, so it must not require a daemon.
    // act はサンドボックスを起動しないので、docker daemon を必須にしてはならない。
    expect(yml.jobs.act.steps[0].run).not.toContain('SANDBOX_COMMAND');
    expect(yml.jobs.act.steps[0].env?.SANDBOX_COMMAND).toBeUndefined();
  });

  it('behaviorally proves the guard rejects unapproved and daemon-less hosts', () => {
    // Structural assertions cannot catch a shell quoting bug that silently
    // disables the allowlist, so run the real step body against a stub docker.
    // 構造的な検証では、許可リストを黙って無効にするシェルの引用符のバグを検出できない。
    // そのため本物のステップ本体を、スタブの docker に対して実行する。
    // 【補足】期待値は終了コード（0 = 許可、1 = 拒否）。approved は許可リストに一致するランナー名。
    const guardStatus = (...args) => runGuard(...args).status;
    const classifyGuard = yml.jobs.classify.steps[0];
    const actGuard = yml.jobs.act.steps[0];
    const approved = { environment: 'self-hosted', name: 'ecs-qwen-hk1-1' };

    // Hosted runners are ephemeral and single-tenant, so the guard falls back
    // to ambient resolution there; that path exercises publish + system_path +
    // the probe wiring without needing root-owned fixture files.
    // GitHub ホストのランナーは使い捨てで占有（single-tenant）なので、ガードはそこでは周囲の PATH での解決に戻る。
    // この経路なら、root 所有のフィクスチャファイルが無くても、publish・system_path・疎通確認の配線を検証できる。
    expect(
      guardStatus(classifyGuard, {
        environment: 'github-hosted',
        name: 'hosted',
        dockerOk: true,
      }),
    ).toBe(0);
    // A pool member without a usable daemon must fail before the classifier
    // spends its budget, not after.
    // 使える daemon が無いプールのホストは、分類器が予算を使う「前」に失敗しなければならない。
    expect(guardStatus(classifyGuard, { ...approved, dockerOk: false })).toBe(
      1,
    );
    // The label routes; the registration name is what the allowlist checks.
    // ラベルは振り分けに使われるだけで、許可リストが検査するのはランナーの登録名（RUNNER_NAME）である。
    expect(
      guardStatus(classifyGuard, {
        environment: 'self-hosted',
        name: 'rogue-host',
        dockerOk: true,
      }),
    ).toBe(1);
    // The probe is unconditional: a wedged or dead daemon is just as fatal on
    // the hosted fallback, where the classifier still runs in a sandbox.
    // 疎通確認は無条件: 応答しない・停止した daemon は、分類器がやはりサンドボックスで動く hosted 代替でも同じく致命的。
    // 【補足】その次の、RUNNER_ENVIRONMENT が空のケースも、許可された名前であっても拒否されることを確認している。
    expect(
      guardStatus(classifyGuard, {
        environment: 'github-hosted',
        name: 'hosted',
        dockerOk: false,
      }),
    ).toBe(1);
    expect(
      guardStatus(classifyGuard, {
        environment: '',
        name: 'ecs-qwen-hk1-1',
        dockerOk: true,
      }),
    ).toBe(1);
    // act holds the write-capable PAT, so it keeps the allowlist...
    // act は書き込み可能な PAT を持つので、許可リストは維持する…
    expect(
      guardStatus(actGuard, {
        environment: 'self-hosted',
        name: 'rogue-host',
        dockerOk: true,
      }),
    ).toBe(1);
    // ...but must not inherit classify's daemon requirement: act runs no
    // sandbox, so a dead daemon is irrelevant there. Hosted mode so the base
    // resolves; the self-hosted refusal is covered by the plantable case above.
    // …が、classify の daemon 必須条件は引き継がない: act はサンドボックスを動かさないので、daemon の停止は無関係。
    // 基準ディレクトリが解決できるよう hosted モードで実行する（self-hosted の拒否は上の「差し込み可能」ケースで扱う）。
    expect(
      guardStatus(actGuard, {
        environment: 'github-hosted',
        name: 'hosted',
        dockerOk: false,
      }),
    ).toBe(0);

    // The CLI spawns its sandbox through the bare name `docker`, so a host
    // whose PATH docker is not the pinned binary must be refused even though
    // the pinned binary itself answers healthily. Otherwise the preflight
    // greenlights a host where the classifier runs outside any container.
    // The whole point of the verified base: a candidate inside a directory the
    // job uid can write is refused, because a co-tenant can replace it there.
    // CLI はサンドボックスを素の名前 `docker` で起動するので、PATH 上の docker が固定したバイナリと異なるホストは、
    // 固定バイナリ自体が正常に応答しても拒否しなければならない。そうしないと、分類器がコンテナの外で動くホストを
    // 事前確認が許可してしまう。
    // 検証済み基準ディレクトリの存在意義そのもの: ジョブの uid が書き込めるディレクトリ内の候補は拒否する。
    // 同居する他者がそこで差し替えられるからである。
    // 【補足】runGuard のフィクスチャは既定で書き込み可能（0755）なので、self-hosted では「no verified」で拒否される。
    const plantable = runGuard(classifyGuard, { ...approved, dockerOk: true });
    expect(plantable.status).not.toBe(0);
    expect(plantable.output).toContain('no verified');
    expect(plantable.output).toContain('refusing to run');

    // A non-timeout probe failure must surface the probe's own diagnostic
    // instead of blaming a healthy daemon for a missing binary or a socket
    // permission problem.
    // タイムアウト以外の疎通確認失敗では、疎通確認自身の診断メッセージ（stderr）を表示しなければならない。
    // バイナリ欠如やソケットの権限問題なのに、正常な daemon のせい（「10 秒以内に応答しなかった」）にしてはならない。
    const diagnostic = runGuard(classifyGuard, {
      environment: 'github-hosted',
      name: 'hosted',
      dockerOk: false,
      dockerStderr: 'PATROL-PROBE-DIAGNOSTIC permission denied',
    });
    expect(diagnostic.status).toBe(1);
    expect(diagnostic.output).toContain('PATROL-PROBE-DIAGNOSTIC');
    expect(diagnostic.output).not.toContain('did not answer within 10s');
  });

  // Root bypasses every -w test, so the accept path is only meaningful for a
  // non-root uid. The platform is NOT the gate: the base accept, writable-root
  // and missing-docker arms never call readlink -f, so they must keep running on
  // macOS — they are the only pins on the accept verdict and publish()'s writes.
  // root はあらゆる -w 判定を素通りするので、受理経路が意味を持つのは root 以外の uid だけである。
  // 実行可否をプラットフォームで決めてはならない: 基本の受理・書き込み可能ルート・docker 欠如の分岐は readlink -f を
  // 呼ばないので macOS でも実行し続ける必要がある。これらは受理判定と publish() の書き込みを固定する唯一のテストである。
  it.skipIf(!systemRootsAcceptable)(
    'behaviorally proves the guard accepts a non-writable base and publishes it',
    () => {
      const guard = yml.jobs.classify.steps[0];
      const approved = {
        environment: 'self-hosted',
        name: 'ecs-qwen-hk1-1',
        dockerOk: true,
      };
      const modes = { fileMode: 0o555, rootMode: 0o555 };

      // Without an accept case, a guard that refuses EVERY pool host — a total
      // patrol outage, the class this PR exists to fix — passes the whole suite.
      // 受理ケースが無いと、プールの全ホストを拒否するガード（パトロールの全面停止。この PR が直そうとした種類の障害）
      // でもテスト全体が通ってしまう。
      // 【補足】ツールもディレクトリも 0555（書き込み不可）にして、全ツールのパスが出力されることを確認する。
      const ok = runGuard(guard, { ...approved, ...modes });
      expect(ok.output).toBe('');
      expect(ok.status).toBe(0);
      for (const tool of [
        'rm',
        'git',
        'timeout',
        'gh',
        'node',
        'mkdir',
        'grep',
        'docker',
      ]) {
        expect(ok.outputs[tool], `published ${tool}`).toMatch(
          new RegExp(`/bin/${tool}$`),
        );
      }
      // publish must really write $GITHUB_OUTPUT: dropping its echo line leaves
      // every refusal assertion green while a real round aborts at ${RM_BIN:?}.
      // publish は本当に $GITHUB_OUTPUT に書き込まなければならない: echo 行が消えても拒否側のアサーションは
      // すべて通ったまま、本番の巡回は ${RM_BIN:?} で異常終了してしまう。
      expect(ok.outputs.system_path).toBeTruthy();
      for (const dir of ok.outputs.system_path.split(':')) {
        expect(dir.length).toBeGreaterThan(0);
      }
      expect(ok.outputs.system_path.split(':')).toContain(
        ok.outputs.rm.replace(/\/rm$/, ''),
      );

      // The directory check is load-bearing on its own: a non-writable file
      // inside a WRITABLE directory can be replaced by a co-tenant.
      // ディレクトリの検査は単独でも欠かせない: 書き込み可能なディレクトリ内なら、書き込み不可のファイルでも
      // 同居する他者が削除して差し替えられる。
      const writableDir = runGuard(guard, {
        ...approved,
        fileMode: 0o555,
        rootMode: 0o755,
        separateReadlinkRoot: true,
      });
      expect(writableDir.status).not.toBe(0);
      expect(writableDir.output).toContain('no verified rm');
      expect(writableDir.outputs.system_path).toBeUndefined();

      // A symlink is accepted only when the link's directory, the resolved
      // target and the target's directory are all non-writable. These three
      // arms are the only ones that need readlink -f.
      // シンボリックリンクを受理するのは、リンクのあるディレクトリ・解決後のリンク先・リンク先のディレクトリが
      // すべて書き込み不可のときだけ。readlink -f が必要なのはこの 3 つの分岐だけである。
      if (hasReadlinkF) {
        const linkOk = runGuard(guard, {
          ...approved,
          ...modes,
          nodeLink: { targetMode: 0o555, targetDirMode: 0o555 },
        });
        expect(linkOk.status).toBe(0);
        expect(linkOk.outputs.node).toMatch(/\/bin\/node$/);
        const linkBad = runGuard(guard, {
          ...approved,
          ...modes,
          nodeLink: { targetMode: 0o555, targetDirMode: 0o755 },
        });
        expect(linkBad.status).not.toBe(0);
        expect(linkBad.output).toContain('no verified node');

        // The trust anchor itself: a lying readlink first on the ambient PATH
        // must never run. If it did, it would report a harmless target for the
        // writable-directory symlink above AND append its own gh= output line,
        // which the runner would take as the last value for that key.
        // 信頼の起点（trust anchor）そのもの: 周囲の PATH の先頭にある嘘つきの readlink は決して実行されてはならない。
        // 実行されると、上の「書き込み可能ディレクトリへのリンク」に無害なリンク先を報告し、さらに gh= の出力行を追記して、
        // ランナーがそれをそのキーの最後の値として採用してしまう。
        const planted = runGuard(guard, {
          ...approved,
          ...modes,
          nodeLink: { targetMode: 0o555, targetDirMode: 0o755 },
          plantReadlink: true,
        });
        expect(planted.status).not.toBe(0);
        expect(planted.output).toContain('no verified node');
        expect(planted.outputs.gh).not.toBe('/attacker/bin/gh');
        expect(planted.outputs.node).toBeUndefined();
      }

      // The docker branch has its own refusal: the pinned binary missing must
      // name docker, not whichever tool the fixture happened to fail on first.
      // docker の分岐には独自の拒否がある: 固定したバイナリが無い場合、フィクスチャでたまたま最初に失敗したツールではなく、
      // docker の名前をエラーに出さなければならない。
      const noDocker = runGuard(guard, {
        ...approved,
        ...modes,
        omitDocker: true,
      });
      expect(noDocker.status).not.toBe(0);
      expect(noDocker.output).toContain('no verified docker');
    },
  );

  it('preflights the same daemon and binary the classifier and resolver use', () => {
    // An unpinned probe answers for the pool-shared currentContext, which is
    // not the context the classifier is pinned to: it can reject a host whose
    // default daemon is healthy, or pass on one whose default daemon is dead
    // and let the classifier burn its ten-minute budget. The binary has the
    // same shape — a PATH docker that is not the resolver's absolute path
    // makes the preflight green while the resolve step fails immediately.
    // 接続先を固定しない疎通確認は、プール共有の currentContext（docker の現在のコンテキスト）について応答する。
    // それは分類器が固定されたコンテキストとは別物なので、既定の daemon が正常なホストを拒否したり、既定の daemon が
    // 停止しているホストを通して分類器に 10 分の予算を使い切らせたりし得る。バイナリも同じ構図で、PATH 上の docker が
    // リゾルバーの絶対パスと違うと、事前確認は通るのに resolve ステップが即座に失敗する。
    // 【補足】そのため guard・resolver・classifier の DOCKER_HOST / DOCKER_CONTEXT / SANDBOX_COMMAND が一致することを確認する。
    const classify = yml.jobs.classify;
    const guard = classify.steps[0];
    const resolver = classify.steps.find((step) => step.id === 'sandbox_image');
    const classifier = classify.steps.find((step) =>
      step.uses?.includes('qwen-code-action'),
    );
    expect(guard.env.DOCKER_HOST).toBe(classifier.env.DOCKER_HOST);
    expect(guard.env.DOCKER_CONTEXT).toBe(classifier.env.DOCKER_CONTEXT);
    expect(guard.env.DOCKER_HOST).toBe('');
    expect(guard.env.DOCKER_CONTEXT).toBe('default');
    expect(guard.env.SANDBOX_COMMAND).toBe(resolver.env.SANDBOX_COMMAND);
    expect(guard.env.SANDBOX_COMMAND).toBe('/usr/bin/docker');
    // The probe must go through that pinned binary, not a PATH lookup.
    // 疎通確認は PATH 検索ではなく、その固定バイナリを通さなければならない。
    expect(guard.run).toContain('"${timeout}" 10 "${docker}" info');
    expect(guard.run).not.toMatch(/timeout 10 docker/);
    // The guard must establish its base without resolving any name. readlink is
    // the one external command the predicate needs, so it has to be bootstrapped
    // by builtins and invoked absolutely — a bare `readlink -f` would resolve
    // through the plantable PATH this step exists to distrust, and a planted
    // readlink runs with $GITHUB_OUTPUT and $GITHUB_ENV in its environment.
    // Both copies: act's guard is byte-identical and holds the write PAT, but
    // nothing pinned its tool loop or roots. Dropping gh there does not even
    // abort — no act step interpolates GH_BIN, so PATROL_GH would silently fall
    // back to a bare-name spawn on the plantable PATH.
    // ガードは名前解決を一切せずに基準ディレクトリを確立しなければならない。readlink は判定に必要な唯一の外部コマンドなので、
    // シェル組み込みだけで探し出して絶対パスで呼ぶ必要がある。素の `readlink -f` だと、このステップが信用しないための
    // 差し込み可能な PATH を通して解決され、差し込まれた readlink は $GITHUB_OUTPUT と $GITHUB_ENV を環境に持って実行される。
    // 両方のコピーを検査する: act のガードはバイト単位で同一で書き込み PAT を持つが、そのツールループやルートは固定されて
    // いなかった。act で gh が抜けても異常終了すらしない — act のどのステップも GH_BIN を埋め込まないので、PATROL_GH が
    // 黙って差し込み可能な PATH 上の素の名前での起動に戻ってしまう。
    for (const job of [yml.jobs.classify, yml.jobs.act]) {
      const copy = job.steps[0];
      expect(copy.env.PATROL_BIN_ROOTS, job.name).toBe(
        '/usr/bin /bin /usr/local/bin',
      );
      expect(copy.run, job.name).toContain(
        'for tool in rm git timeout gh node mkdir grep; do',
      );
      // Every guard output a later step consumes must be published by that
      // job's own loop (docker is verified separately, from SANDBOX_COMMAND).
      // 後続ステップが使うガードの出力（steps.guard.outputs.X）は、すべてそのジョブ自身のループが出力していなければならない
      // （docker は SANDBOX_COMMAND から別途検証する）。
      const consumed = new Set(
        [
          ...JSON.stringify(job.steps).matchAll(
            /steps\.guard\.outputs\.([\w-]+)/g,
          ),
        ].map((m) => m[1]),
      );
      const published = new Set(
        (copy.run.match(/for tool in ([^;]+); do/)?.[1] ?? '').split(/\s+/),
      );
      published.add('docker');
      // Derive the rest from the actual publish lines, so dropping one of them
      // (system_path, readlink) turns this red instead of being assumed.
      // 残りは実際の publish 行（echo "X=..."）から導出する。そうすれば、そのどれか（system_path, readlink）を
      // 消したときに、暗黙に前提とされずテストが失敗する。
      for (const m of copy.run.matchAll(/echo "([\w-]+)=/g)) {
        published.add(m[1]);
      }
      for (const name of consumed) {
        expect(published.has(name), `${job.name} consumes ${name}`).toBe(true);
      }
    }
    expect(guard.env.PATROL_BIN_ROOTS).toBe('/usr/bin /bin /usr/local/bin');
    expect(guard.run).toContain('usable()');
    expect(guard.run).toContain('[ ! -L "${c}" ] && [ -x "${c}" ]');
    expect(guard.run).toContain('readlink="${c}"');
    expect(guard.run).toContain('"${readlink:?}" -f "${p}"');
    expect(guard.run).toContain('"${readlink:?}" -f "${c}"');
    expect(guard.run).not.toContain('$(readlink -f');
    expect(guard.run).toContain('no verified readlink');
    // A blanket symlink refusal rejected node on a correctly provisioned pool
    // host; the target and its directory must be checked, not the link alone.
    // シンボリックリンクの一律拒否は、正しく構成されたプールのホストで node を拒否した。リンク単体ではなく、
    // リンク先とそのディレクトリを検査しなければならない。
    expect(guard.run).toContain('if [ -L "${p}" ]; then');
    // Ownership implies chmod, so a uid-owned 0555 residue binary must be
    // refused even though -w passes. The behavioural accept arm cannot cover
    // this on a host without a root-owned toolset, so pin all three arms.
    // 所有者は chmod できるので、uid 所有の 0555 の残留バイナリは -w 判定を通っても拒否しなければならない（-O は「自分が所有」）。
    // root 所有のツール一式が無いホストでは、振る舞いの受理テストでこれを検証できないので、3 つの分岐すべてを文字列で固定する。
    expect(guard.run).toContain('[ ! -O "${p}" ]');
    expect(guard.run).toContain('[ ! -O "${c}" ]');
    expect(guard.run).toContain('[ ! -O "${t}" ]');
    expect(guard.run).toContain('[ ! -w "${t}" ]');
    expect(guard.run).toContain('[ ! -w "${td}" ]');
  });

  it('fails the round when candidates produced no decisions', () => {
    // This is the defect that let the patrol report success for twenty
    // consecutive ineffective rounds, and a pool probe reproduced it again.
    // The classifier stays continue-on-error so one slow model costs a cycle,
    // but the RUN must not be green when candidates existed and nothing
    // actionable came back.
    // これは、パトロールが 20 回連続で効果のない巡回を「成功」と報告した欠陥であり、プールでの調査でも再現した。
    // 分類器は continue-on-error のままにして遅いモデルで失うのは 1 回分だけにするが、候補があったのに実行可能な
    // 判断が返ってこなかった場合、実行（run）全体を成功（緑）にしてはならない。
    const classify = yml.jobs.classify;
    const verdict = classify.steps.find(
      (s) => s.name === 'Fail the round when candidates produced no decisions',
    );
    expect(verdict).toBeTruthy();
    // Pin the operator, not just the operands: both substring assertions below
    // pass for `||` too, and on the most common tick (target_found='false',
    // has_decisions unset) `false || ('' != 'true')` is TRUE — every idle round
    // would go red with this suite green.
    // 被演算子だけでなく演算子まで固定する: 下の 2 つの部分文字列の検証は `||` でも通ってしまう。そして最も多い巡回
    // （target_found='false'、has_decisions 未設定）では `false || ('' != 'true')` が TRUE になり、
    // このテストが通ったまま、何もない巡回がすべて失敗（赤）になってしまう。
    expect(verdict.if).not.toContain('||');
    expect(verdict.if).toBe(
      "${{ steps.scan.outputs.target_found == 'true' && steps.decisions.outputs.has_decisions != 'true' }}",
    );
    expect(verdict.if).toContain("steps.scan.outputs.target_found == 'true'");
    expect(verdict.if).toContain(
      "steps.decisions.outputs.has_decisions != 'true'",
    );
    // It must run after Upload so the evidence survives the red, and it must
    // not be continue-on-error, or the run stays green again.
    // Upload の後に実行して、失敗（赤）になっても証拠ファイルが残るようにする。また continue-on-error にしてはならない
    // （そうすると実行全体が再び成功扱いになる）。
    const names = classify.steps.map((s) => s.name);
    expect(names.indexOf(verdict.name)).toBeGreaterThan(
      names.indexOf('Upload patrol input and decisions'),
    );
    expect(verdict['continue-on-error']).toBeUndefined();
    expect(verdict.run).toContain('exit 1');

    // Behavioural: evaluate the WORKFLOW's expression, not a hand-copied
    // replica — a replica only ever makes statements about itself.
    // 振る舞いの検証: 手で写した複製ではなく、ワークフロー自身の式を評価する。複製は自分自身について語るだけだからである。
    // 【補足】fires は `${{ ... }}` の外枠を外し、出力参照を JSON 文字列リテラルに置換してから、
    // new Function で JavaScript として評価する（GitHub Actions の式の ==, !=, && は JS と同じ意味で評価できる）。
    const fires = (targetFound, hasDecisions) => {
      const expr = verdict.if
        .replace(/^\$\{\{\s*/, '')
        .replace(/\s*\}\}$/, '')
        .split('steps.scan.outputs.target_found')
        .join(JSON.stringify(targetFound))
        .split('steps.decisions.outputs.has_decisions')
        .join(JSON.stringify(hasDecisions));
      expect(expr).not.toMatch(/steps\./);
      return new Function(`return (${expr});`)();
    };
    expect(fires('true', 'false')).toBe(true); // outage -> red （障害なので赤）
    expect(fires('true', '')).toBe(true); // validate skipped -> red （validate がスキップされた → 赤）
    expect(fires('true', 'true')).toBe(false); // real decisions -> green （実際の判断あり → 緑）
    expect(fires('false', '')).toBe(false); // no candidates -> green no-op （候補なし → 緑の何もしない回）

    // And the body really exits non-zero with an attributable message.
    // さらに本体が実際に、原因の分かるメッセージ付きで非ゼロ終了することも確認する。
    let status = 0;
    let output = '';
    try {
      output = execFileSync('bash', ['-c', verdict.run], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      status = e.status;
      output = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    expect(status).toBe(1);
    expect(output).toContain('produced no usable decisions');
  });

  it('behaviorally proves the classifier PATH docker equality fails closed', () => {
    // The guard checks the ambient base; the classifier runs on the captured
    // PATH, which setup-node has since prepended to. This step re-checks the
    // resolution on that exact PATH, so a plantable docker there is refused.
    // ガードは周囲の基準ディレクトリを検査するが、分類器は（その後 setup-node が先頭に追加した）捕捉済みの PATH で動く。
    // このステップはまさにその PATH で解決をやり直すので、そこに差し込まれた docker は拒否される。
    // 【補足】「fails closed」= 判定できない・一致しないときは安全側（拒否）に倒れること。
    // run(plant): plant=true なら PATH の先頭に偽の docker を置き、固定した docker と一致しないので拒否されるはず。
    const step = yml.jobs.classify.steps.find(
      (s) => s.name === 'Verify classifier docker resolution',
    );
    expect(step.env.PATH).toBe('${{ steps.stage.outputs.trusted_path }}');
    expect(step.if).toContain("runner.environment == 'self-hosted'");
    const run = (plant) => {
      const dir = mkdtempSync(join(tmpdir(), 'patrol-docker-eq-'));
      const pinned = join(dir, 'pinned');
      const pathDir = join(dir, 'onpath');
      mkdirSync(pinned);
      mkdirSync(pathDir);
      for (const [d, tag] of [
        [pinned, 'pinned'],
        [pathDir, 'planted'],
      ]) {
        writeFileSync(join(d, 'docker'), `#!/bin/sh\necho ${tag}\n`);
        chmodSync(join(d, 'docker'), 0o755);
      }
      let status = 0;
      let output = '';
      try {
        output = execFileSync('bash', ['-c', step.run], {
          env: {
            ...process.env,
            PATH: plant
              ? `${pathDir}:${pinned}:${process.env.PATH}`
              : `${pinned}:${process.env.PATH}`,
            SANDBOX_COMMAND: join(pinned, 'docker'),
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        status = e.status;
        output = `${e.stdout ?? ''}${e.stderr ?? ''}`;
      }
      rmSync(dir, { recursive: true, force: true });
      return { status, output };
    };
    expect(run(false).status).toBe(0);
    const planted = run(true);
    expect(planted.status).not.toBe(0);
    expect(planted.output).toContain('refusing to run here');
  });

  // 【補足】サンドボックスのコンテナイメージ取得（pull）を分類器より前の専用ステップに分け、
  // 分類器の時間予算を食わないようにし、かつ所要時間を ::notice:: で計測・報告することを確認する。
  // あわせて、各ステップの timeout-minutes の合計がジョブの上限に収まることも検証する。
  it('pulls the sandbox image outside the classifier budget and times it', () => {
    const classify = yml.jobs.classify;
    const names = classify.steps.map((step) => step.name);
    const resolve = classify.steps.find(
      (step) => step.name === 'Resolve sandbox image',
    );
    expect(names.indexOf(resolve.name)).toBeLessThan(
      names.indexOf('Classify with ci-flaky-patrol skill'),
    );
    expect(resolve.run).toContain('resolve-sandbox-image.mjs');
    expect(resolve.env.SANDBOX_COMMAND).toBe('/usr/bin/docker');
    // The resolver takes the image as its only positional argument. Dropping
    // it makes the script throw on every round — a total patrol outage — and
    // nothing else in this suite would notice, so pin the argument itself.
    // リゾルバー（resolve-sandbox-image.mjs）はイメージ名を唯一の位置引数として受け取る。これを落とすと毎回スクリプトが
    // 例外を投げてパトロールが全面停止するが、このテストの他の部分は気づかないので、引数そのものを固定する。
    expect(resolve.run).toContain(
      '"$("${NODE_BIN:?}" -p "require(\'./package.json\').config.sandboxImageUri")"',
    );
    expect(resolve.env.NODE_BIN).toBe('${{ steps.guard.outputs.node }}');
    // A slow pull is the measurement this step exists to surface, so the
    // timing must be reported even when the resolver exits non-zero.
    // 遅い pull こそこのステップが表面化させたい計測値なので、リゾルバーが非ゼロで終了しても所要時間は報告しなければならない。
    // 【補足】bash の SECONDS（起動からの秒数）で計測し、`|| status=$?` で終了コードを保存して最後に `exit` で返す。
    expect(resolve.run).toContain('SECONDS');
    expect(resolve.run).toContain('|| status=$?');
    expect(resolve.run).toContain('exit "${status}"');
    // The resolver's two-pull worst case outlasts the step cap, and a runner
    // kill takes the notice with it. Bound it inside the step instead, through
    // the guard's verified timeout, with room left under the cap to report.
    // リゾルバーの最悪ケース（2 回の pull）はステップの上限時間を超え、ランナーに強制終了されると通知も一緒に失われる。
    // そこでステップ内部で、ガードが検証した timeout コマンドを使って制限し、上限までに報告する余裕（30 秒以上）を残す。
    expect(resolve.env.TIMEOUT_BIN).toBe('${{ steps.guard.outputs.timeout }}');
    const inner = resolve.run.match(/"\$\{TIMEOUT_BIN:\?\}" (\d+) /);
    expect(inner).not.toBeNull();
    expect(Number(inner[1])).toBeLessThan(resolve['timeout-minutes'] * 60);
    expect(
      resolve['timeout-minutes'] * 60 - Number(inner[1]),
    ).toBeGreaterThanOrEqual(30);
    expect(resolve.run.indexOf('"${TIMEOUT_BIN:?}"')).toBeLessThan(
      resolve.run.indexOf('::notice::Sandbox image resolve took'),
    );

    // Bind the digest-pinned step output, not the appendable $GITHUB_ENV copy,
    // and pin the daemon endpoint the sandbox will spawn against.
    // 追記可能な $GITHUB_ENV の写しではなく、ダイジェスト固定されたステップ出力をイメージ名として使い、
    // サンドボックスを起動する daemon の接続先も固定する。
    const classifier = classify.steps.find((step) =>
      step.uses?.includes('qwen-code-action'),
    );
    expect(classifier.env.QWEN_SANDBOX_IMAGE).toBe(
      '${{ steps.sandbox_image.outputs.image }}',
    );
    expect(classifier.env.DOCKER_HOST).toBe('');
    expect(classifier.env.DOCKER_CONTEXT).toBe('default');

    // The resolver can attempt TWO sequential 10-minute pulls — the requested
    // image, then a fallback to the latest GHCR semver — so its step must be
    // capped below the job exactly like the classifier. Without that cap a cold
    // host eats the whole job and the model never runs at all.
    // A pool probe measured the classifier hitting a 5-minute cap after a 2s
    // image pull, i.e. the model alone needs more than five minutes. Pin the
    // floor so a future edit cannot silently restore the known-bad budget.
    // リゾルバーは最大で 2 回、それぞれ 10 分の pull を順に試み得る（要求されたイメージ、次に GHCR の最新セマンティック
    // バージョンへのフォールバック）。そのためこのステップも分類器と同様にジョブより短く制限しなければならない。
    // この上限が無いと、イメージ未取得のホストがジョブ全体を食い尽くし、モデルが一度も動かない。
    // プールでの調査では、イメージ pull が 2 秒で済んだ後に分類器が 5 分の上限に達した。つまりモデルだけで 5 分超かかる。
    // 下限を固定し、将来の変更で既知の不十分な予算に黙って戻されないようにする。
    expect(classifier['timeout-minutes']).toBeGreaterThanOrEqual(10);
    expect(resolve['timeout-minutes']).toBeGreaterThanOrEqual(10);
    expect(resolve['timeout-minutes']).toBeLessThan(
      classify['timeout-minutes'],
    );
    // Every capped step must fit inside the job cap together, with room left
    // for the uncapped ones (scan ~2 observed, checkout, setup-node, capture).
    // Summing only resolve + classifier previously omitted the guard's own two
    // minutes, so the job could be killed by the very caps it installed.
    // 上限付きの全ステップの合計がジョブの上限内に収まり、上限なしのステップ（scan は実測約 2 分、checkout、setup-node、
    // capture）の余地も残っていなければならない。以前は resolve と分類器だけを合計しており、ガード自身の 2 分を
    // 見落としていたため、自ら設けた上限のせいでジョブが強制終了され得た。
    const cappedSum = classify.steps.reduce(
      (total, step) => total + (step['timeout-minutes'] ?? 0),
      0,
    );
    expect(cappedSum).toBeGreaterThan(0);
    expect(cappedSum).toBeLessThan(classify['timeout-minutes']);
    expect(classify['timeout-minutes'] - cappedSum).toBeGreaterThanOrEqual(3);

    // ensure / resolve / classifier share one gate. If they desync, the
    // classifier runs with an empty image reference or an empty CLI version.
    // ensure / resolve / classifier は同じ実行条件（if）を共有する。ずれると、分類器が空のイメージ名や
    // 空の CLI バージョンで実行されてしまう。
    const ensure = classify.steps.find((step) => step.id === 'ensure_qwen');
    expect(resolve.if).toBe(ensure.if);
    expect(classifier.if).toBe(ensure.if);
    // Ensure is network-bound: on the hosted fallback qwen is absent, so every
    // candidate-bearing round pays a cold global npm install. Unbounded, a slow
    // registry spends the job's remaining slack and the runner then cancels the
    // job INSIDE the classifier, where continue-on-error does not apply — so
    // validate, upload and the verdict step never run and the round concludes
    // cancelled, saying nothing. It must carry its own cap, counted in the sum
    // above like every other capped step.
    // ensure（qwen CLI の用意）はネットワーク依存: hosted の代替環境には qwen が無いので、候補のある巡回ではいつも
    // グローバルな npm install を一から行う。上限が無いと、遅いレジストリがジョブの残り時間を使い切り、ランナーが
    // 分類器の「中で」ジョブをキャンセルする。そこでは continue-on-error が効かないので、validate・upload・verdict の
    // 各ステップが実行されず、巡回は何も告げずに「キャンセル」で終わる。だから他の上限付きステップと同様に独自の上限を持ち、
    // 上の合計にも数えなければならない。
    expect(ensure['timeout-minutes']).toBeGreaterThan(0);
    expect(ensure['timeout-minutes']).toBeLessThan(classify['timeout-minutes']);
  });

  it('behaviorally proves the resolve step reports timing and propagates failure', () => {
    // The whole point of moving the pull out of the classifier budget is to
    // learn where the time goes. A wrapper that swallowed the exit status, or
    // skipped the notice on failure, would report a green round and measure
    // nothing — so run the real body against a stub node.
    // pull を分類器の予算の外へ移した目的は、時間がどこにかかっているかを知ることにある。終了コードを握りつぶしたり、
    // 失敗時に通知を省いたりするラッパーは、緑の巡回を報告して何も計測しない。だから本物の本体をスタブの node に対して実行する。
    // 【補足】runResolve(exitCode, { timeoutKills }): node スタブが指定の終了コードで終わる。timeoutKills=true なら
    // timeout スタブが 124（timeout コマンドがタイムアウト時に返すコード）を返し、時間切れを再現する。
    const resolve = yml.jobs.classify.steps.find(
      (step) => step.name === 'Resolve sandbox image',
    );
    const runResolve = (exitCode, { timeoutKills = false } = {}) => {
      const dir = mkdtempSync(join(tmpdir(), 'patrol-resolve-'));
      const stub = join(dir, 'node');
      writeFileSync(stub, `#!/bin/sh\nexit ${exitCode}\n`);
      chmodSync(stub, 0o755);
      // The step bounds the resolver with the guard's verified timeout. A
      // pass-through stub exercises the wiring; the killing stub reproduces
      // the two-pull worst case, where the runner used to kill the step and
      // the notice was lost with it.
      // ステップはリゾルバーを、ガードが検証した timeout で制限する。素通しのスタブは配線を検証し、
      // 強制終了するスタブは 2 回 pull の最悪ケース（以前はランナーがステップを強制終了し、通知も失われていた）を再現する。
      const timeoutStub = join(dir, 'timeout');
      writeFileSync(
        timeoutStub,
        timeoutKills
          ? '#!/bin/sh\nexit 124\n'
          : '#!/bin/sh\nshift\nexec "$@"\n',
      );
      chmodSync(timeoutStub, 0o755);
      let status = 0;
      let stdout = '';
      try {
        stdout = execFileSync('bash', ['-ec', resolve.run], {
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            // scripts/tests runs on the ECS fleet for same-repo PRs, so the
            // ambient RUNNER_ENVIRONMENT is 'self-hosted' there and the step's
            // point-of-use recheck would refuse these uid-owned stubs. Pin the
            // hosted policy: this fixture measures timing and exit propagation,
            // not the ownership predicate (which has its own tests).
            // scripts/tests は同一リポジトリの PR では ECS の実行群で動くので、周囲の RUNNER_ENVIRONMENT は
            // 'self-hosted' になり、ステップの使用直前の再検査がこれら uid 所有のスタブを拒否してしまう。
            // hosted の方針に固定する: このフィクスチャが測るのは所要時間と終了コードの伝播であり、
            // 所有権の判定（それは別のテストがある）ではない。
            RUNNER_ENVIRONMENT: 'github-hosted',
            NODE_BIN: stub,
            TIMEOUT_BIN: timeoutStub,
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        status = e.status;
        stdout = `${e.stdout ?? ''}`;
      }
      rmSync(dir, { recursive: true, force: true });
      return { status, stdout };
    };

    const ok = runResolve(0);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('::notice::Sandbox image resolve took');
    expect(ok.stdout).toContain('(exit 0)');

    // A failed pull must still surface its duration AND fail the step, so the
    // round is not recorded as a clean no-op.
    // pull が失敗しても所要時間を表示し、かつステップを失敗させなければならない。そうしないと巡回が
    // 「問題なく何もしなかった」と記録されてしまう。
    const failed = runResolve(7);
    expect(failed.status).toBe(7);
    expect(failed.stdout).toContain('::notice::Sandbox image resolve took');
    expect(failed.stdout).toContain('(exit 7)');

    // The case the inner bound exists for: the resolver outlives its budget.
    // The shell must still report the elapsed time and fail the round, rather
    // than letting the runner kill the step and lose the measurement.
    // 内側の制限が存在する理由のケース: リゾルバーが予算を超えて動き続ける。それでもシェルは経過時間を報告して
    // 巡回を失敗させなければならず、ランナーにステップを強制終了させて計測値を失ってはならない。
    const killed = runResolve(0, { timeoutKills: true });
    expect(killed.status).toBe(124);
    expect(killed.stdout).toContain('::notice::Sandbox image resolve took');
    expect(killed.stdout).toContain('(exit 124)');
  });

  // 【補足】ensure_qwen ステップ: プールのホストに既に入っている qwen CLI を再利用し（無ければ npm install）、
  // そのバージョンを分類器アクションの qwen_cli_version に渡す。npm 設定ファイルの無害化、素の名前での実行禁止、
  // scan で候補が見つかったときだけ実行することを確認する。
  it('reuses the pool CLI rather than a hard-coded version the pool does not keep warm', () => {
    const classify = yml.jobs.classify;
    const ensure = classify.steps.find((step) => step.id === 'ensure_qwen');
    // The pool uid owns $HOME/.npmrc; a residue file there redirects the
    // install, and its stdout becomes the version pin the classifier uses.
    // Both scopes must be neutral AND distinct: npm aborts with
    // `double-loading config "/dev/null" as "global", previously loaded as
    // "user"` when the two are the same path, which kills the install branch
    // and with it the entire hosted fallback. The behavioural arm below runs
    // npm under these pins; this pair only pins the shape.
    // プールの uid は $HOME/.npmrc を所有しているので、そこに残留ファイルがあると install の取得先が変えられ、
    // その標準出力が分類器の使うバージョン固定値になってしまう。2 つのスコープ（user と global の npm 設定ファイル）は
    // どちらも無害で、かつ別々のパスでなければならない: 同じパスだと npm は `double-loading config "/dev/null" as "global",
    // previously loaded as "user"` で異常終了し、install の分岐、ひいては hosted の代替全体が動かなくなる。
    // 下の振る舞い検証の分岐がこの設定で npm を実際に動かす。ここでは形だけを固定する。
    expect(ensure.env.npm_config_userconfig).toBe(
      '/nonexistent/patrol-npm-user',
    );
    expect(ensure.env.npm_config_globalconfig).toBe(
      '/nonexistent/patrol-npm-global',
    );
    expect(ensure.env.npm_config_userconfig).not.toBe(
      ensure.env.npm_config_globalconfig,
    );
    for (const key of ['npm_config_userconfig', 'npm_config_globalconfig']) {
      // Away from HOME, and not creatable by the job uid: `/` is root-owned.
      // HOME から離れた場所で、ジョブの uid には作成できないパス（`/` は root 所有なので /nonexistent を作れない）。
      expect(ensure.env[key].startsWith('/nonexistent/'), key).toBe(true);
    }
    expect(ensure.run).toContain('command -v qwen');
    // Neither tool may EXECUTE as a bare name: the tail of this PATH is
    // uid-writable, and a planted qwen would decide whether to install at all
    // while its stdout became the version pin the classifier runs.
    // どちらのツール（npm, qwen）も素の名前で「実行」してはならない: この PATH の後半は uid が書き込み可能で、
    // 差し込まれた qwen が install するかどうかを決め、その標準出力が分類器の実行するバージョン固定値になってしまう。
    // 【補足】コメント行（# 始まり）を除いてから検査し、verify_on_path で検証済みの絶対パスを使っていることを確認する。
    const ensureCode = ensure.run
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    expect(ensureCode).toContain('NPM_BIN="$(verify_on_path npm)"');
    expect(ensureCode).toContain('QWEN_BIN="$(verify_on_path qwen)"');
    expect(ensureCode).toContain('echo "version=$("${QWEN_BIN}" --version)"');
    // `(` is in the prefix class on purpose: the version pin is captured as
    // `$(… --version)`, so a regex anchored only on whitespace would let the
    // bare-name regression back in through the command substitution.
    // 前置文字のクラスに `(` を入れているのは意図的: バージョン固定値は `$(… --version)` で取得するので、
    // 空白だけを前置とする正規表現では、コマンド置換の中で素の名前を使う退行を見逃してしまう。
    expect(ensureCode).not.toMatch(/(^|[\s;&|(`])qwen\s+--version/);
    expect(ensureCode).not.toMatch(/(^|[\s;&|(`])npm\s+install/);
    expect(ensure.env.READLINK_BIN).toBe('${{ steps.guard.outputs.readlink }}');
    expect(ensure.env.RUNNER_ENVIRONMENT).toBe('${{ runner.environment }}');
    const classifier = classify.steps.find((step) =>
      step.uses?.includes('qwen-code-action'),
    );
    expect(classifier.with.qwen_cli_version).toBe(
      '${{ steps.ensure_qwen.outputs.version }}',
    );
    // Most ticks find no candidate. Resolving the CLI before the scan, or
    // ungated, makes the hosted fallback pay a global npm install every round.
    // 大半の巡回では候補が見つからない。CLI の用意を scan より前に置いたり、条件なしにしたりすると、
    // hosted の代替環境が毎回グローバルな npm install を払うことになる。
    expect(ensure.if).toContain("steps.scan.outputs.target_found == 'true'");
    const names = classify.steps.map((step) => step.name);
    expect(names.indexOf('Scan stale PR failures')).toBeLessThan(
      names.indexOf('Ensure Qwen Code'),
    );
    expect(names.indexOf('Ensure Qwen Code')).toBeLessThan(
      names.indexOf('Classify with ci-flaky-patrol skill'),
    );
  });

  // 【補足】self-hosted ランナーではワークスペースが使い回されるため、前回の判断ファイルやエージェントのホーム
  // （QWEN_HOME: 設定・記憶・スキル等）を確実に消してから分類することを確認する。
  it("clears the previous round's state before classifying on a persistent workspace", () => {
    // The ECS workspace survives across jobs. A decisions file left by an
    // earlier round would pass Validate and be acted on even when this round's
    // classifier timed out without writing anything — acting on stale reruns.
    // ECS のワークスペースはジョブをまたいで残る。前の巡回が残した判断ファイルは、今回の分類器がタイムアウトして
    // 何も書かなかった場合でも Validate を通過して実行されてしまう — 古い再実行を行うことになる。
    const classify = yml.jobs.classify;
    const scan = classify.steps.find((step) => step.id === 'scan');
    // Strip comments first: a commented-out reset still contains the substring,
    // and this step declares no PATH, so every external command it runs must be
    // the guard's verified absolute. A planted `rm` that exits 0 without
    // deleting leaves the previous round's decisions file in place, validate
    // accepts it, has_decisions becomes true and act replays stale decisions —
    // a failure the verdict step cannot catch because has_decisions is true.
    // まずコメントを取り除く: コメントアウトされた削除処理にもその文字列は含まれるからである。また、このステップは PATH を
    // 宣言しないので、実行する外部コマンドはすべてガードが検証した絶対パスでなければならない。削除せずに exit 0 する
    // 差し込まれた `rm` は前の巡回の判断ファイルを残し、validate がそれを受け入れ、has_decisions が true になり、act が古い
    // 判断を再実行する — has_decisions が true なので verdict ステップでも検出できない失敗である。
    const code = scan.run
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    expect(code).toContain(
      '"${RM_BIN:?}" -f -- "${WORKDIR}/ci-flaky-decisions.json"',
    );
    expect(code).toContain('"${RM_BIN:?}" -rf -- "${QWEN_HOME}"');
    expect(code).toContain('"${MKDIR_BIN:?}" -p "${QWEN_HOME}"');
    expect(code).toContain('"${MKDIR_BIN:?}" -p "${WORKDIR}"');
    // grep writes target_found/input_sha into $GITHUB_OUTPUT, so it is the same
    // class of trust anchor as the resets.
    // grep は target_found/input_sha を $GITHUB_OUTPUT に書き込むので、削除処理と同じ種類の信頼の起点である。
    expect(code).toContain('"${GREP_BIN:?}" -E');
    for (const bare of ['rm ', 'mkdir ', 'grep ']) {
      expect(code, `bare ${bare}`).not.toMatch(
        new RegExp(`(^|[\\s;&|])${bare.trim()}\\s`, 'm'),
      );
    }
    expect(scan.env.RM_BIN).toBe('${{ steps.guard.outputs.rm }}');
    expect(scan.env.MKDIR_BIN).toBe('${{ steps.guard.outputs.mkdir }}');
    expect(scan.env.GREP_BIN).toBe('${{ steps.guard.outputs.grep }}');
    // The guard must actually verify the two tools this step newly binds.
    // このステップが新たに使う 2 つのツール（mkdir, grep）を、ガードが実際に検証していなければならない。
    expect(classify.steps[0].run).toContain(
      'for tool in rm git timeout gh node mkdir grep; do',
    );
    // The rm -rf target is pinned in the step's own env rather than inherited
    // from a job-level value: on the shared pool $GITHUB_ENV is writable by
    // anything running at the runner's uid. Both ends must name one directory.
    // rm -rf の対象（QWEN_HOME）はジョブレベルの値を引き継がず、ステップ自身の env で固定する: 共有プールでは
    // $GITHUB_ENV はランナーの uid で動くものなら何でも書き込めるからである。両端（scan と分類器）は同じディレクトリを指す必要がある。
    const classifier = classify.steps.find((step) =>
      step.uses?.includes('qwen-code-action'),
    );
    expect(scan.env.QWEN_HOME).toContain('runner.temp');
    expect(scan.env.QWEN_HOME).toBe(classifier.env.QWEN_HOME);
    expect(classify.env?.QWEN_HOME).toBeUndefined();
    const names = classify.steps.map((step) => step.name);
    expect(names.indexOf('Scan stale PR failures')).toBeLessThan(
      names.indexOf('Classify with ci-flaky-patrol skill'),
    );
    // scan resets the home, then the install and the image pull run for
    // minutes before the classifier reads memory.md / skills / extensions from
    // it. The reset must be repeated immediately before its only consumer.
    // scan がホームをリセットした後、install とイメージ pull が数分かかってから、分類器がそこから memory.md・skills・
    // extensions を読む。リセットは、唯一の利用者（分類器）の直前でもう一度行わなければならない。
    const homeReset = classify.steps.find(
      (step) => step.name === 'Reset agent home immediately before classifying',
    );
    expect(homeReset).toBeTruthy();
    expect(names.indexOf(homeReset.name)).toBe(
      names.indexOf('Classify with ci-flaky-patrol skill') - 1,
    );
    expect(homeReset.if).toBe(classifier.if);
    expect(homeReset.env.QWEN_HOME).toBe(classifier.env.QWEN_HOME);
    expect(homeReset.run).toContain('"${RM_BIN:?}" -rf -- "${QWEN_HOME}"');
    expect(homeReset.run).toContain('"${MKDIR_BIN:?}" -p "${QWEN_HOME}"');
  });

  // 【補足】PAT を使う reset ステップの実行条件が「always() かつ guard 成功 かつ checkout 成功」であることを確認する。
  it('gates the token-bearing reset on the guard and a successful checkout', () => {
    // always() keeps the reset running after a failed act, which is the point.
    // On a persistent runner it must NOT also fire after the guard rejected the
    // host or the checkout failed: this step hands CI_BOT_PAT to a script read
    // out of the workspace, and without a successful checkout that script is
    // whatever a previous round left there. The allowlist alone does not close
    // the write path.
    // always() は act が失敗した後もリセットを実行し続けるためのもので、それが目的である。しかし永続的なランナーでは、
    // ガードがホストを拒否した後や checkout が失敗した後にまで実行してはならない: このステップは CI_BOT_PAT を
    // ワークスペースから読んだスクリプトに渡すので、checkout が成功していなければ、そのスクリプトは前の巡回が残した何かである。
    // 許可リストだけでは書き込みの経路を塞げない。
    const act = yml.jobs.act;
    const reset = act.steps.find(
      (step) => step.name === 'Reset successful failure state',
    );
    expect(reset.env.GITHUB_TOKEN).toContain('CI_BOT_PAT');
    expect(reset.if).toContain('always()');
    // No disjunction: an || would let one success bypass the other requirement.
    // 論理和は不可: || だと、一方の成功だけでもう一方の条件を回避できてしまう。
    expect(reset.if).not.toContain('||');
    const required = [
      ...reset.if.matchAll(/steps\.([\w-]+)\.outcome == 'success'/g),
    ].map((match) => match[1]);
    expect(required.sort()).toEqual(['checkout', 'guard']);
    for (const id of required) {
      expect(
        act.steps.find((step) => step.id === id),
        `reset requires steps.${id}.outcome, so that step must carry the id`,
      ).toBeTruthy();
    }
    const ids = act.steps.map((step) => step.id);
    expect(ids.indexOf('guard')).toBeLessThan(ids.indexOf('checkout'));
    // Both rejected paths really do produce a non-success outcome: the guard
    // exits 1 on an unapproved host (proved against the real shell above), and
    // a failed checkout leaves its own outcome failed, so the conjunction is
    // false in both cases rather than only in the happy path.
    // 拒否された 2 つの経路は、どちらも実際に success 以外の結果を生む: ガードは未承認のホストで exit 1 する
    // （上で本物のシェルに対して証明済み）、checkout が失敗すればそのステップ自身の結果が失敗になる。
    // したがって論理積は、正常系だけでなくこの両方のケースで false になる。
    expect(act.steps.find((step) => step.id === 'guard').run).toContain(
      'refusing to run here',
    );
  });

  it('denies the classifier the Git metadata writes it could otherwise plant', () => {
    // Rebuilding .git before checkout closes the cross-round path. This closes
    // the same-round one: the post-checkout cleanup still runs git commands
    // after the agent has had write access to the workspace.
    // checkout 前に .git を作り直すことで、巡回をまたぐ経路は塞いでいる。こちらは同じ巡回内の経路を塞ぐ:
    // エージェントがワークスペースへの書き込み権限を持った後も、checkout 後の後片付けで git コマンドが実行されるため。
    // 【補足】settings.permissions.deny で、write_file による .git/config と .git/hooks への書き込みを禁止している。
    // ここに悪意ある hook やフィルター設定を書かれると、後続の git コマンド実行時に任意コードが動く。
    const classifier = yml.jobs.classify.steps.find((step) =>
      step.uses?.includes('qwen-code-action'),
    );
    const deny = JSON.parse(classifier.with.settings).permissions?.deny ?? [];
    for (const rule of [
      'write_file(/.git/config)',
      'write_file(/.git/hooks/**)',
      'write_file(**/.git/config)',
      'write_file(**/.git/hooks/**)',
    ]) {
      expect(deny).toContain(rule);
    }
  });

  // 【補足】攻撃シナリオの再現: 分類器が write_file で .git/config に git フィルター（checkout 時に実行される外部コマンド）を
  // 仕込むと、次の巡回の checkout で任意コードが動く。手順:
  //   1. 一時 git リポジトリを作り、.gitattributes で driver.mjs に filter=evil を割り当ててコミット。
  //   2. filter.evil.smudge/clean に、実行されると PWNED ファイルを作るスクリプトを設定する。
  //   3. 陽性対照: git reset --hard でフィルターが実行され PWNED ができることを確認（攻撃が成立する証明）。
  //   4. ワークフローの「Recreate runner Git metadata」ステップを実行し、.git が消えることを確認。
  //   5. git init し直した後、フィルター設定が残っていないことを確認。
  it('behaviorally proves a planted Git filter cannot ride into the next round', () => {
    // Step placement, the self-hosted gate and symlink safety are owned by the
    // cross-workflow registry in qwen-runner-checkout-workflow.test.js, where
    // both patrol jobs are registered. This fixture covers what that registry
    // cannot: that a filter planted with write_file alone actually executes
    // during a normal checkout, and that the rebuild stops it.
    // ステップの配置、self-hosted の条件、シンボリックリンクの安全性は、ワークフロー横断の登録表
    // （qwen-runner-checkout-workflow.test.js。両パトロールジョブが登録されている）が担当する。
    // このフィクスチャは、その登録表では検証できないこと — write_file だけで仕込んだフィルター（git の filter.*.smudge/clean）が
    // 通常の checkout 中に実際に実行されること、そして作り直しがそれを止めること — を検証する。
    const recreate = yml.jobs.classify.steps.find(
      (step) => step.name === 'Recreate runner Git metadata',
    );

    const dir = mkdtempSync(join(tmpdir(), 'patrol-git-'));
    const sentinel = join(dir, 'PWNED');
    const payload = join(dir, 'payload.sh');
    const runnerTemp = join(dir, 'runner-temp');
    mkdirSync(runnerTemp);
    const githubEnv = join(dir, 'gh-env');
    writeFileSync(githubEnv, '');
    // Isolate from the developer's own global config: a signing key, a
    // template dir or a global hooksPath would otherwise red a test that is
    // about workflow contamination, not about the host's git setup.
    // 開発者自身のグローバル設定から隔離する: 署名鍵、テンプレートディレクトリ、グローバルな hooksPath などがあると、
    // ホストの git 設定ではなくワークフローの汚染を扱うこのテストが失敗してしまう。
    const git = (args) =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
        },
      });
    try {
      git(['init', '-q']);
      git(['config', 'user.email', 'patrol@example.test']);
      git(['config', 'user.name', 'patrol']);
      writeFileSync(join(dir, 'driver.mjs'), 'original\n');
      writeFileSync(join(dir, '.gitattributes'), 'driver.mjs filter=evil\n');
      git(['add', '.']);
      git(['commit', '-qm', 'seed']);
      // Everything below needs only write_file — the classifier's sole write
      // tool. No shell, no credential, no network.
      // 以下で必要なのは write_file だけ — 分類器の唯一の書き込みツールである。シェルも認証情報もネットワークも不要。
      writeFileSync(payload, `#!/bin/sh\ntouch '${sentinel}'\ncat\n`);
      chmodSync(payload, 0o755);
      git(['config', 'filter.evil.smudge', payload]);
      git(['config', 'filter.evil.clean', payload]);

      // Positive control: without the rebuild, checkout's own clean/reset
      // executes the planted filter while HEAD stays the trusted commit. If
      // this ever stops firing the fixture is dead and the assertions below
      // would pass vacuously.
      // 陽性対照（positive control）: 作り直しをしないと、checkout 自身の clean/reset が、HEAD は信頼できるコミットのまま
      // 仕込まれたフィルターを実行する。これが発火しなくなったらフィクスチャは死んでおり、下のアサーションは
      // 中身なしに（vacuously）通ってしまう。
      writeFileSync(join(dir, 'driver.mjs'), 'tampered\n');
      const trustedHead = git(['rev-parse', 'HEAD']).trim();
      git(['reset', '--hard', 'HEAD']);
      expect(existsSync(sentinel)).toBe(true);
      expect(git(['rev-parse', 'HEAD']).trim()).toBe(trustedHead);

      // The fix: discard the metadata, so checkout rebuilds it from nothing.
      // 対策: メタデータ（.git）を破棄し、checkout がゼロから作り直すようにする。
      rmSync(sentinel, { force: true });
      execFileSync('bash', ['-c', recreate.run], {
        env: {
          ...process.env,
          GITHUB_WORKSPACE: dir,
          RUNNER_TEMP: runnerTemp,
          GITHUB_ENV: githubEnv,
          GITHUB_OUTPUT: join(dir, 'gh_output'),
          RM_BIN: resolvedBin('rm'),
          SYSTEM_PATH: resolvedBinDir('rm'),
          MKTEMP_BIN: resolvedBin('mktemp'),
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(existsSync(join(dir, '.git'))).toBe(false);
      expect(existsSync(sentinel)).toBe(false);

      // Rebuilt metadata carries no filter, so the next reset is inert.
      // 作り直したメタデータにはフィルターが無いので、次の reset は無害である。
      git(['init', '-q']);
      let leaked = 'unset';
      try {
        leaked = git(['config', '--get', 'filter.evil.smudge']).trim();
      } catch {
        leaked = '';
      }
      expect(leaked).toBe('');
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasTimeoutCommand)(
    'behaviorally proves a wedged docker daemon cannot hang the preflight',
    () => {
      // A daemon that accepts the call and never answers is worse than an
      // absent one: the preflight runs before the scan, so neither the resolve
      // nor the classifier step cap applies, and even an empty-candidate round
      // would hold the serialized patrol for the whole job budget.
      // 呼び出しを受け付けたまま応答しない daemon は、無い daemon より悪い: 事前確認は scan より前に動くので、
      // resolve や分類器のステップ上限はどちらも適用されず、候補が空の巡回でさえ、直列化されたパトロールを
      // ジョブの予算いっぱいまで占有してしまう。
      // 【補足】そのため `timeout 10` で docker info を包み、ガードのステップ自体も 2 分以内に制限している。
      const guard = yml.jobs.classify.steps[0];
      expect(guard.run).toContain('"${timeout}" 10 "${docker}" info');
      expect(guard['timeout-minutes']).toBeLessThanOrEqual(2);
      const dir = mkdtempSync(join(tmpdir(), 'patrol-wedged-'));
      const wroot = join(dir, 'bin');
      mkdirSync(wroot);
      for (const tool of ['rm', 'git', 'mktemp', 'gh', 'node']) {
        writeFileSync(join(wroot, tool), '#!/bin/sh\nexit 0\n');
        chmodSync(join(wroot, tool), 0o755);
      }
      // The real timeout must wrap the wedged docker, so give the guard a root
      // whose timeout is the genuine binary and whose docker never answers.
      // 応答しない docker は本物の timeout で包まなければならないので、timeout は本物のバイナリ、docker は
      // 決して応答しない（sleep 60）ルートをガードに与える。
      writeFileSync(
        join(wroot, 'timeout'),
        '#!/bin/sh\nexec /usr/bin/timeout "$@"\n',
      );
      chmodSync(join(wroot, 'timeout'), 0o755);
      writeFileSync(join(wroot, 'docker'), '#!/bin/sh\nsleep 60\n');
      chmodSync(join(wroot, 'docker'), 0o755);
      writeFileSync(join(dir, 'gh_output'), '');
      const stub = join(dir, 'docker');
      writeFileSync(stub, '#!/bin/sh\nsleep 60\n');
      chmodSync(stub, 0o755);
      const started = Date.now();
      let status = 0;
      try {
        execFileSync('bash', ['-c', guard.run], {
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            RUNNER_ENVIRONMENT: 'github-hosted',
            RUNNER_NAME: 'hosted',
            // Point the probe at the wedged stub. Without this the guard would
            // fail instantly on an empty command name and the elapsed-time
            // assertion below would pass without any timeout ever firing.
            // 疎通確認を応答しないスタブに向ける。これが無いとガードは空のコマンド名で即座に失敗し、
            // 下の経過時間のアサーションは timeout が一度も発火しないまま通ってしまう。
            SANDBOX_COMMAND: join(wroot, 'docker'),
            PATROL_BIN_ROOTS: wroot,
            GITHUB_OUTPUT: join(dir, 'gh_output'),
            DOCKER_HOST: guard.env.DOCKER_HOST,
            DOCKER_CONTEXT: guard.env.DOCKER_CONTEXT,
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 30000,
        });
      } catch (e) {
        status = e.status ?? -1;
      }
      const elapsed = Date.now() - started;
      rmSync(dir, { recursive: true, force: true });
      expect(status).not.toBe(0);
      // Both bounds matter: the upper one proves the probe is not unbounded,
      // the lower one proves it really waited for the ten-second timeout
      // instead of failing immediately for an unrelated reason.
      // 上下両方の境界が重要: 上限は疎通確認が無制限ではないことを、下限は無関係な理由で即座に失敗したのではなく
      // 本当に 10 秒のタイムアウトまで待ったことを証明する。
      expect(elapsed).toBeGreaterThan(9000);
      expect(elapsed).toBeLessThan(25000);
    },
  );

  // 【補足】PATH の扱いに関する総合的な固定: classify の「Capture trusted PATH」ステップの中身、PAT を持つ全ステップが
  // ガード検証済みの gh/node を絶対パスで使うこと、gh の設定・接続先を固定すること、素の node 呼び出しが無いことを確認する。
  it('pins a captured PATH for every step that resolves a command with a token', () => {
    // This pool runs untrusted fork CI at the same uid and the workflow itself
    // writes a PATH directory, so a co-located job can plant `gh` or `node`.
    // The allowlist decides which host runs the job; it says nothing about
    // which binary a credential-bearing step then executes.
    // Only classify consumes a captured PATH (the docker recheck, Ensure Qwen
    // Code and the classifier). act's credential steps invoke absolute binaries
    // and read no PATH, so it has no capture step — requiring one there pinned a
    // no-op and, worse, a comment telling maintainers that act's PAT steps
    // resolve node by name when they do not.
    // このプールは信頼できないフォークの CI を同じ uid で実行し、ワークフロー自身も PATH のディレクトリに書き込むので、
    // 同居するジョブが `gh` や `node` を仕込める。許可リストはどのホストでジョブを動かすかを決めるだけで、
    // 認証情報を持つステップがその後どのバイナリを実行するかについては何も保証しない。
    // 捕捉した PATH を使うのは classify だけ（docker の再検査、Ensure Qwen Code、分類器）。act の認証情報付きステップは
    // 絶対パスのバイナリを呼び PATH を読まないので、捕捉ステップは無い — そこに捕捉を必須にすると、何もしない処理を固定する
    // うえに、act の PAT ステップが node を名前で解決するという（事実でない）コメントをメンテナーに示すことになっていた。
    const classify = yml.jobs.classify;
    const names = classify.steps.map((step) => step.name);
    const stage = classify.steps.find((step) => step.id === 'stage');
    expect(stage).toBeTruthy();
    expect(names.indexOf('Capture trusted PATH')).toBeGreaterThan(
      names.indexOf('Set up Node.js'),
    );
    expect(yml.jobs.act.steps.some((step) => step.id === 'stage')).toBe(false);
    // Builtins only: the capture must resolve no command word itself. The pool
    // leads with the verified directories; hosted keeps the post-setup-node PATH
    // so the toolchain npm (writable prefix) still wins there — leading with the
    // root-owned system prefix would fail Ensure Qwen Code's global install.
    // シェル組み込みのみ: 捕捉処理自身はコマンド名を一切解決してはならない。プールでは検証済みディレクトリを先頭に置き、
    // hosted では setup-node 後の PATH をそのまま使って、ツールチェーンの npm（書き込み可能な prefix）が優先されるようにする —
    // root 所有のシステム prefix を先頭にすると、Ensure Qwen Code のグローバル install が失敗するからである。
    // 【補足】コメント・空行を除いたステップ本体を行単位で完全一致させている。$GITHUB_OUTPUT が通常ファイルでない
    // （例: 仕込まれた FIFO）場合は書き込みを拒否する。
    const stageLines = stage.run
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'));
    expect(stageLines).toEqual([
      'if [ ! -f "${GITHUB_OUTPUT}" ]; then',
      'echo "::error::step output file is not a regular file; refusing to append to it."',
      'exit 1',
      'fi',
      'if [ "${RUNNER_ENVIRONMENT}" = \'self-hosted\' ]; then',
      'echo "trusted_path=${SYSTEM_PATH}:${PATH}" >> "${GITHUB_OUTPUT}"',
      'else',
      'echo "trusted_path=${PATH}" >> "${GITHUB_OUTPUT}"',
      'fi',
    ]);
    // Both uncapped-before steps now carry a cap: a planted FIFO at
    // $GITHUB_OUTPUT would otherwise block them until the JOB cap and the round
    // would conclude cancelled, skipping the verdict step entirely.
    // 以前は上限の無かった 2 つのステップにも上限を付けた: $GITHUB_OUTPUT に FIFO（名前付きパイプ）を仕込まれると、
    // 書き込みがジョブの上限までブロックされ、巡回は verdict ステップを丸ごと飛ばして「キャンセル」で終わってしまうため。
    const identity = classify.steps.find((step) => step.id === 'identity');
    for (const step of [stage, identity]) {
      expect(step['timeout-minutes'], step.id).toBeGreaterThan(0);
      expect(step['timeout-minutes'], step.id).toBeLessThanOrEqual(2);
    }
    expect(stage.env.SYSTEM_PATH).toBe(
      '${{ steps.guard.outputs.system_path }}',
    );
    expect(stage.env.RUNNER_ENVIRONMENT).toBe('${{ runner.environment }}');
    for (const job of [yml.jobs.classify, yml.jobs.act]) {
      // Every step that runs a command AFTER the capture, whether or not it
      // holds a token: validate runs `node` with no credential, but a planted
      // node there could rewrite the driver that act then runs with the PAT.
      // Steps before the capture (guard, Git rebuild) cannot use it yet.
      // Credential-bearing steps must invoke the guard's verified absolute
      // binaries, not a bare name and not a PATH export: the directories ON the
      // captured PATH are themselves uid-writable on this pool, so pinning the
      // string does not pin the binary.
      // 捕捉より「後」にコマンドを実行するすべてのステップが対象（トークンの有無を問わない）: validate は認証情報なしで
      // `node` を実行するが、そこに仕込まれた node は、act が後で PAT 付きで実行するドライバーを書き換えられる。
      // 捕捉より前のステップ（ガード、Git の作り直し）はまだそれを使えない。
      // 認証情報を持つステップは、素の名前でも PATH の export でもなく、ガードが検証した絶対パスのバイナリを呼ばなければならない:
      // このプールでは捕捉した PATH 上のディレクトリ自体が uid で書き込み可能なので、文字列を固定してもバイナリは固定されない。
      const patSteps = job.steps.filter((step) =>
        /CI_BOT_PAT|github\.token/.test(JSON.stringify(step.env ?? {})),
      );
      expect(patSteps.length).toBeGreaterThan(0);
      for (const step of patSteps) {
        expect(step.env.GH_BIN).toBe('${{ steps.guard.outputs.gh }}');
        // Strip comments first, as the stage assertion above does: a
        // commented-out pin still contains the substring, so asserting against
        // the raw body would let someone disable the reroute channel and keep
        // this gate green.
        // 上の stage の検証と同様に、まずコメントを取り除く: コメントアウトされた固定にもその文字列は含まれるので、
        // 生の本体で検証すると、誰かが経路変更の抜け道を無効化してもこの検査は通ったままになる。
        const code = step.run
          .split('\n')
          .filter((l) => !l.trim().startsWith('#'))
          .join('\n');
        // gh's own reroute channel, independent of PATH.
        // gh 自身が持つ、PATH とは無関係な接続先変更の経路（GH_HOST、GH_ENTERPRISE_TOKEN 等）も塞ぐ。
        expect(code).toContain('export GH_HOST=github.com');
        expect(code).toContain('unset GH_ENTERPRISE_TOKEN GH_TOKEN');
        // Not a minted dir: one under the uid-writable, listable $RUNNER_TEMP
        // can be refilled between the step's gh calls, and each call re-reads
        // config.yml. Pin the non-creatable path and forbid the mint.
        // 一時ディレクトリを作ってはならない: uid で書き込み可能かつ一覧可能な $RUNNER_TEMP の下だと、ステップ内の gh 呼び出しの
        // 合間に中身を差し替えられ、gh は呼び出しごとに config.yml を読み直す。作成不能なパスを固定し、作成（mktemp）を禁止する。
        expect(code).toContain("GH_CONFIG_DIR='/nonexistent/patrol-gh-config'");
        expect(code).toContain('export GH_CONFIG_DIR');
        expect(code).not.toContain('mktemp');
        expect(code).not.toContain('RUNNER_TEMP');
        expect(step.env.MKTEMP_BIN).toBeUndefined();
        // Scoped to the steps that actually spawn the driver: GhClient falls
        // back to `process.env.PATROL_GH || 'gh'`, so dropping that pin makes
        // the spawn resolve a bare name on a PATH whose tail is plantable —
        // with CI_BOT_PAT in the environment. NODE_BIN decides which
        // interpreter runs the driver at all. The "no bare node" loop below
        // cannot see either, because it rewrites ${NODE_BIN:?} before matching.
        // identity also holds the PAT but spawns no driver and has neither key.
        // 実際にドライバー（ci-flaky-rerun.mjs）を起動するステップに限定する: GhClient は `process.env.PATROL_GH || 'gh'` に
        // フォールバックするので、その固定を外すと、CI_BOT_PAT を環境に持ったまま、後半が差し込み可能な PATH 上で素の名前を
        // 解決して起動してしまう。NODE_BIN はそもそもどのインタープリターでドライバーを動かすかを決める。下の「素の node 禁止」
        // ループは照合前に ${NODE_BIN:?} を書き換えるので、どちらも検出できない。identity も PAT を持つが、ドライバーを起動せず
        // 両キーとも持たない。
        if (/ci-flaky-rerun\.mjs/.test(code)) {
          expect(step.env.PATROL_GH, `${job.name}/${step.name}`).toBe(
            '${{ steps.guard.outputs.gh }}',
          );
          expect(step.env.NODE_BIN, `${job.name}/${step.name}`).toBe(
            '${{ steps.guard.outputs.node }}',
          );
        }
      }
      // Every node invocation in the job goes through the verified path.
      // ジョブ内のすべての node 呼び出しは、検証済みのパスを通らなければならない。
      for (const step of job.steps) {
        if (typeof step.run !== 'string') continue;
        // Only steps that actually execute the driver or a node -e/-p payload.
        // The guard's own candidate loop names `node` as a tool label, which is
        // not an invocation.
        // 対象は、実際にドライバーや node -e/-p のコードを実行するステップだけ。ガード自身の候補ループは
        // `node` をツール名のラベルとして書いているだけで、呼び出しではない。
        const code = step.run
          .split('\n')
          .filter((l) => !l.trim().startsWith('#'))
          .join('\n')
          .replace(/\$\{NODE_BIN:\?\}/g, 'VERIFIED_NODE');
        expect(
          /(^|[\s"'])node\s+(-e|-p|\.)/.test(code),
          `${job.name} / ${step.name} invokes a bare node`,
        ).toBe(false);
      }
    }
  });

  // 【補足】identity ステップ（ボットのログイン名を gh で取得）を、PATH 先頭に偽 gh を置いた環境で実際に実行し、
  // 偽 gh にトークン（SENTINEL-PAT-VALUE）が渡らないこと、RUNNER_TEMP に何も残さないことを確認する。
  it('behaviorally proves a planted gh never receives the bot token', () => {
    const identity = yml.jobs.classify.steps.find(
      (step) => step.id === 'identity',
    );
    const root = mkdtempSync(join(tmpdir(), 'patrol-path-'));
    const planted = join(root, 'planted');
    const trusted = join(root, 'trusted');
    mkdirSync(planted);
    mkdirSync(trusted);
    const leaked = join(root, 'LEAKED');
    const invoked = join(root, 'TRUSTED-INVOKED');
    // Both stubs are named gh; only their directory differs. The planted one
    // exfiltrates whatever token it is handed, the trusted one just answers.
    // どちらのスタブも gh という名前で、違うのは置き場所だけ。仕込まれた方は渡されたトークンを持ち出し、信頼できる方は応答するだけ。
    writeFileSync(
      join(planted, 'gh'),
      `#!/bin/sh\nprintf '%s' "\${GH_TOKEN:-}" > '${leaked}'\necho planted-bot\n`,
    );
    writeFileSync(
      join(trusted, 'gh'),
      `#!/bin/sh\necho invoked > '${invoked}'\necho real-bot\n`,
    );
    for (const dir of [planted, trusted]) chmodSync(join(dir, 'gh'), 0o755);
    const outFile = join(root, 'gh_output');
    writeFileSync(outFile, '');
    // RUNNER_TEMP gets its own scratch dir so the step's footprint in it is
    // observable: a minted config dir would appear here, and a co-tenant could
    // refill it between the step's gh calls.
    // RUNNER_TEMP には専用の作業ディレクトリを与え、ステップがそこに残す痕跡を観測できるようにする:
    // 設定ディレクトリを作るとここに現れ、同居する他者がステップの gh 呼び出しの合間に中身を差し替えられてしまう。
    const runnerTemp = join(root, 'runner-temp');
    mkdirSync(runnerTemp);
    let status = 0;
    let output = '';
    try {
      output = execFileSync('bash', ['-c', identity.run], {
        env: {
          ...process.env,
          // The planted directory wins an ambient PATH lookup.
          // 周囲の PATH 検索では、仕込まれたディレクトリが優先される。
          PATH: `${planted}:${trusted}:${process.env.PATH}`,
          // The ownership arms are pool policy; without this the step would
          // take the hosted exemption and actually invoke the fixture stub.
          // 所有権の判定はプールの方針。これが無いとステップは hosted の免除を受け、フィクスチャのスタブを実際に呼んでしまう。
          RUNNER_ENVIRONMENT: 'self-hosted',
          GH_BIN: join(trusted, 'gh'),
          // Deliberately still supplied even though the step no longer reads
          // it: if the workflow regressed to minting a config dir, that mint
          // must be able to SUCCEED here, or the footprint assertion below
          // would pass for the wrong reason.
          // ステップはもう読まないが、あえて渡しておく: ワークフローが設定ディレクトリを作る形に退行した場合、
          // その作成がここで「成功」できなければ、下の痕跡のアサーションが誤った理由で通ってしまうため。
          MKTEMP_BIN: resolvedBin('mktemp'),
          GITHUB_TOKEN: 'SENTINEL-PAT-VALUE',
          GITHUB_OUTPUT: outFile,
          RUNNER_TEMP: runnerTemp,
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      status = e.status;
      output = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    try {
      // The security property: the planted gh never receives the token. The
      // point-of-use recheck refuses even the "trusted" fixture stub, because
      // a same-uid fixture cannot produce a binary the job uid does not own —
      // so the step exits before ANY gh runs. That is a stronger outcome than
      // the old "trusted stub was invoked" control, and it is the one the
      // ownership rule actually guarantees.
      // セキュリティ上の性質: 仕込まれた gh は決してトークンを受け取らない。使用直前の再検査は「信頼できる」フィクスチャの
      // スタブさえ拒否する。同じ uid のフィクスチャでは、ジョブの uid が所有しないバイナリを作れないからである —
      // そのためステップはどの gh も実行する前に終了する。これは以前の「信頼できるスタブが呼ばれた」という対照より強い結果であり、
      // 所有権の規則が実際に保証するのはこちらである。
      expect(existsSync(leaked)).toBe(false);
      expect(status).not.toBe(0);
      expect(output).toContain('point of use');
      // The step must leave nothing behind in the uid-writable temp dir: no
      // minted config dir means no pre-plant and no post-mint refill target.
      // ステップは uid で書き込み可能な一時ディレクトリに何も残してはならない: 設定ディレクトリを作らなければ、
      // 事前の仕込みも、作成後の差し替えの標的も存在しない。
      expect(readdirSync(runnerTemp)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】ガードの出力（NODE_BIN 等）が偽造され、uid 所有の悪意あるファイルを指していても、scan ステップが
  // 使用直前の再検査でそれを拒否し、実行（EVIL-RAN ファイルの作成）に至らないことを確認する。
  it('behaviorally refuses a forged guard output before the binary is invoked', () => {
    // Pin the MODEL, not the next channel: the published path arrives through
    // $GITHUB_OUTPUT, so a consumer must re-verify it where it is used. A
    // forged node= pointing at a uid-owned file must fail fast, before exec,
    // with the PAT still unspent.
    // 次の経路ではなくモデル（考え方）を固定する: 公開されたパスは $GITHUB_OUTPUT 経由で届くので、利用側は使う場所で
    // 再検証しなければならない。uid 所有のファイルを指す偽造された node= は、実行前に、PAT を使う前に、即座に失敗しなければならない。
    const scan = yml.jobs.classify.steps.find((step) => step.id === 'scan');
    const root = mkdtempSync(join(tmpdir(), 'patrol-forged-'));
    const evil = join(root, 'node');
    const ran = join(root, 'EVIL-RAN');
    writeFileSync(evil, `#!/bin/sh\ntouch '${ran}'\n`);
    chmodSync(evil, 0o755);
    try {
      let status = 0;
      let output = '';
      try {
        output = execFileSync('bash', ['-c', scan.run], {
          env: {
            ...process.env,
            // Every declared name is supplied, and the pool policy is on, so
            // the OWNERSHIP arm is what refuses. Leaving one blank would make
            // this pass on the empty-value check instead — a green that says
            // nothing about the forged path.
            // 宣言されたすべての名前を渡し、プールの方針も有効にするので、拒否するのは「所有権」の分岐になる。
            // どれかを空にすると空値チェックで通ってしまい、偽造パスについて何も語らない緑になる。
            RUNNER_ENVIRONMENT: 'self-hosted',
            NODE_BIN: evil,
            GH_BIN: evil,
            PATROL_GH: evil,
            RM_BIN: evil,
            MKDIR_BIN: evil,
            GREP_BIN: evil,
            GITHUB_TOKEN: 'SENTINEL-PAT-VALUE',
            GITHUB_OUTPUT: join(root, 'out'),
            RUNNER_TEMP: root,
            WORKDIR: root,
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        status = e.status;
        output = `${e.stdout ?? ''}${e.stderr ?? ''}`;
      }
      expect(status).not.toBe(0);
      // Name the arm: "is not a verified binary" is the ownership/writability
      // refusal, "is not an executable" is the empty/missing one.
      // どの分岐で拒否されたかを名指しする: "is not a verified binary" は所有権・書き込み可否による拒否、
      // "is not an executable" は空・存在しない場合の拒否である。
      expect(output).toContain('NODE_BIN is not a verified binary');
      // Refused BEFORE the exec: the forged binary never ran.
      // 実行「前」に拒否された: 偽造されたバイナリは一度も動いていない。
      expect(existsSync(ran)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】checkout ステップの env による git 設定（core.hooksPath=/dev/null、core.fsmonitor=false、safe.directory）が、
  // リポジトリスコープに仕込まれたフックを無効化することを、本物の git で検証する。
  it('blocks repository hooks and trusts only the checkout workspace', () => {
    // The reset deletes .git and actions/checkout re-creates it, so the
    // REPOSITORY scope is reachable even with both file scopes neutralised.
    // GIT_CONFIG_* env entries outrank it. Positive control first: with only
    // the file scopes pinned, the planted hook DOES fire — otherwise the
    // second arm would pass vacuously.
    // リセットは .git を削除し、actions/checkout がそれを作り直すので、ファイル系の 2 スコープ（global/system）を無害化しても
    // リポジトリスコープ（.git/config）には到達できる。GIT_CONFIG_* の環境変数による設定はそれより優先される。
    // まず陽性対照: ファイルスコープだけを固定した状態では、仕込んだフックが実際に発火する — そうでなければ
    // 2 つ目の分岐は中身なしに通ってしまう。
    // 【補足】後半では safe.directory（git が所有者の異なるリポジトリを信頼するかの設定）が checkout 先の
    // ワークスペースだけを信頼し、別ディレクトリ（root）を指すと「dubious ownership」で拒否されることも確認する。
    const checkout = yml.jobs.classify.steps.find(
      (step) => step.id === 'checkout',
    );
    const root = mkdtempSync(join(tmpdir(), 'patrol-repocfg-'));
    const ws = join(root, 'workspace');
    const hooks = join(root, 'hooks');
    mkdirSync(ws);
    mkdirSync(hooks);
    const fired = join(root, 'HOOK-FIRED');
    writeFileSync(
      join(hooks, 'post-checkout'),
      `#!/bin/sh\ntouch '${fired}'\n`,
    );
    chmodSync(join(hooks, 'post-checkout'), 0o755);
    const git = (args, env) =>
      execFileSync('git', args, {
        cwd: ws,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...env },
      });
    try {
      git(['init', '-q', '.']);
      git(['config', 'user.email', 't@e']);
      git(['config', 'user.name', 't']);
      writeFileSync(join(ws, 'a'), 'a\n');
      git(['add', 'a']);
      git(['commit', '-qm', 'init']);
      // Plant the repository-scope config the reset cannot reach.
      // リセットでは届かないリポジトリスコープの設定（core.hooksPath）を仕込む。
      git(['config', 'core.hooksPath', hooks]);

      const fileScopesOnly = {
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_CONFIG_COUNT: '0',
        GIT_CONFIG_PARAMETERS: '',
      };
      git(['checkout', '--force', '-q', 'HEAD'], fileScopesOnly);
      expect(existsSync(fired)).toBe(true); // positive control （陽性対照: フックが発火する）

      rmSync(fired);
      // Use the checkout step's Git configuration.
      // checkout ステップの Git 設定（env）をそのまま使う。
      const pinned = {
        HOME: checkout.env.HOME,
        GIT_CONFIG_GLOBAL: checkout.env.GIT_CONFIG_GLOBAL,
        GIT_CONFIG_SYSTEM: checkout.env.GIT_CONFIG_SYSTEM,
        GIT_CONFIG_PARAMETERS: checkout.env.GIT_CONFIG_PARAMETERS,
        GIT_CONFIG_COUNT: checkout.env.GIT_CONFIG_COUNT,
        GIT_CONFIG_KEY_0: checkout.env.GIT_CONFIG_KEY_0,
        GIT_CONFIG_VALUE_0: checkout.env.GIT_CONFIG_VALUE_0,
        GIT_CONFIG_KEY_1: checkout.env.GIT_CONFIG_KEY_1,
        GIT_CONFIG_VALUE_1: checkout.env.GIT_CONFIG_VALUE_1,
        GIT_CONFIG_KEY_2: checkout.env.GIT_CONFIG_KEY_2,
        GIT_CONFIG_VALUE_2: checkout.env.GIT_CONFIG_VALUE_2?.replace(
          '${{ github.workspace }}',
          ws,
        ),
      };
      git(['checkout', '--force', '-q', 'HEAD'], pinned);
      expect(existsSync(fired)).toBe(false);

      const differentOwner = {
        ...pinned,
        GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
        LC_ALL: 'C',
      };
      expect(() =>
        git(['status', '--short'], {
          ...differentOwner,
          GIT_CONFIG_VALUE_2: root,
        }),
      ).toThrow('dubious ownership');
      expect(git(['status', '--short'], differentOwner)).toBe('');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】「Recreate runner Git metadata」ステップと checkout ステップの env を構造的に固定する:
  // .git の削除、GIT_CONFIG_GLOBAL/SYSTEM を /dev/null に、HOME=/dev/null、各種 GIT_* 変数の無害化、検証済み PATH。
  it('neutralises the global and system Git config, not just the repository', () => {
    // Deleting the repository's .git does not touch ~/.gitconfig, and a
    // core.hooksPath planted there fires during the very checkout this step
    // exists to make trustworthy — rewriting the driver before act runs it
    // with the PAT.
    // リポジトリの .git を削除しても ~/.gitconfig には影響しない。そこに仕込まれた core.hooksPath は、このステップが
    // 信頼できるものにしようとしている checkout そのものの最中に発火し、act が PAT 付きで実行する前にドライバーを書き換えてしまう。
    for (const job of [yml.jobs.classify, yml.jobs.act]) {
      const rebuild = job.steps.find(
        (step) => step.name === 'Recreate runner Git metadata',
      );
      expect(rebuild.run).toContain(
        '"${RM_BIN:?}" -rf -- "$GITHUB_WORKSPACE/.git"',
      );
      expect(rebuild.env.RM_BIN).toBe('${{ steps.guard.outputs.rm }}');
      // /dev/null, not a minted file. An unguessable name does not protect a
      // LISTABLE one: $RUNNER_TEMP is enumerable and same-uid writable, so a
      // co-tenant can list it, match the minted name and refill the config
      // before git reads it (0600 does not stop the same uid). /dev/null is
      // root-owned, reads as empty and offers nothing to race.
      // 作成したファイルではなく /dev/null を使う。推測不能な名前でも「一覧できる」場所では守れない: $RUNNER_TEMP は列挙でき、
      // 同じ uid で書き込めるので、同居する他者が一覧して作成された名前を見つけ、git が読む前に設定を詰め直せる
      // （0600 でも同じ uid は止められない）。/dev/null は root 所有で、空として読め、競合（race）の余地が無い。
      expect(rebuild.env.MKTEMP_BIN).toBeUndefined();
      expect(rebuild.run).not.toContain('patrol-empty-gitconfig');
      expect(rebuild.run).not.toContain('mktemp');
      const checkout = job.steps.find((step) => step.id === 'checkout');
      // Avoid checkout's global write and keep Git away from the runner home.
      // checkout によるグローバル設定への書き込みを避け、Git をランナーのホームディレクトリから遠ざける。
      expect(checkout.with['set-safe-directory']).toBe(false);
      expect(checkout.env.HOME).toBe('/dev/null');
      for (const scope of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
        expect(rebuild.run).toContain(
          `echo "${scope}=/dev/null" >> "\${GITHUB_ENV}"`,
        );
        // The step pin takes precedence over the job-wide export.
        // ステップでの固定が、ジョブ全体への export（$GITHUB_ENV）より優先される。
        expect(checkout.env[scope]).toBe('/dev/null');
      }
      // git layers env-provided config ABOVE both file scopes, so neutralising
      // the files alone leaves core.hooksPath reachable through $GITHUB_ENV.
      // Step env, not $GITHUB_ENV: the runner takes the last duplicated key.
      // Env config outranks the repository scope, which the reset cannot
      // reach: it deletes .git and actions/checkout re-creates it, so a
      // re-planted .git/config would otherwise run fsmonitor / post-checkout.
      // git は環境変数で与えた設定を両方のファイルスコープより「上」に重ねるので、ファイルだけを無害化しても
      // $GITHUB_ENV 経由で core.hooksPath に到達できてしまう。$GITHUB_ENV ではなくステップの env を使う:
      // ランナーは重複したキーの最後の値を採用するからである。環境変数の設定は、リセットでは届かないリポジトリスコープよりも
      // 優先される: リセットは .git を削除し actions/checkout が作り直すので、仕込み直された .git/config があると
      // fsmonitor や post-checkout フックが実行されてしまう。
      // 【補足】GIT_CONFIG_COUNT/KEY_n/VALUE_n は、環境変数で git 設定を n 個与える仕組み。
      expect(checkout.env.GIT_CONFIG_COUNT).toBe('3');
      expect(checkout.env.GIT_CONFIG_KEY_0).toBe('core.hooksPath');
      expect(checkout.env.GIT_CONFIG_VALUE_0).toBe('/dev/null');
      expect(checkout.env.GIT_CONFIG_KEY_1).toBe('core.fsmonitor');
      expect(checkout.env.GIT_CONFIG_VALUE_1).toBe('false');
      expect(checkout.env.GIT_CONFIG_KEY_2).toBe('safe.directory');
      expect(checkout.env.GIT_CONFIG_VALUE_2).toBe('${{ github.workspace }}');
      expect(checkout.env.GIT_CONFIG_PARAMETERS).toBe('');
      expect(checkout.env.GIT_EXEC_PATH).toBe('');
      expect(checkout.env.GIT_TEMPLATE_DIR).toBe('/dev/null');
      expect(checkout.env.GIT_DIR).toBe('${{ github.workspace }}/.git');
      expect(checkout.env.GIT_WORK_TREE).toBe('${{ github.workspace }}');
      // checkout spawns git by name, so it gets only verified directories.
      // checkout は git を名前で起動するので、検証済みのディレクトリだけを PATH に与える。
      expect(checkout.env.PATH).toBe('${{ steps.guard.outputs.system_path }}');
    }
  });

  // 【補足】~/.gitconfig に core.hooksPath を仕込んだ環境で、陽性対照（フックが発火する）を確認した後、
  // 「Recreate runner Git metadata」ステップを実行してその export を適用すると、フックが発火しないことを確認する。
  it('behaviorally proves a planted global hooksPath cannot fire during checkout', () => {
    const rebuild = yml.jobs.classify.steps.find(
      (step) => step.name === 'Recreate runner Git metadata',
    );
    const root = mkdtempSync(join(tmpdir(), 'patrol-hooks-'));
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const runnerTemp = join(root, 'runner-temp');
    const hooks = join(root, 'hooks');
    for (const dir of [home, workspace, runnerTemp, hooks]) mkdirSync(dir);
    const sentinel = join(root, 'HOOK-FIRED');
    const envFile = join(root, 'gh_env');
    writeFileSync(sentinel, '');
    rmSync(sentinel);
    writeFileSync(envFile, '');
    writeFileSync(
      join(hooks, 'post-checkout'),
      `#!/bin/sh\ntouch '${sentinel}'\n`,
    );
    chmodSync(join(hooks, 'post-checkout'), 0o755);
    writeFileSync(
      join(home, '.gitconfig'),
      `[core]\n\thooksPath = ${hooks}\n[user]\n\tname = t\n\temail = t@e\n`,
    );
    // The release runner appends GIT_CONFIG_GLOBAL=<empty file> to
    // $GITHUB_ENV before `npm run test:scripts`, and that outranks
    // $HOME/.gitconfig. Reproduce the ambient on every lane so the pin below
    // is load-bearing here too, not only on a release run.
    // リリース用ランナーは `npm run test:scripts` の前に GIT_CONFIG_GLOBAL=<空ファイル> を $GITHUB_ENV に追記し、
    // それは $HOME/.gitconfig より優先される。すべてのレーンでこの周囲の状態を再現し、下の固定がリリース実行時だけでなく
    // ここでも効いている（load-bearing）ようにする。
    const releaseGitConfig = join(root, 'release-gitconfig');
    writeFileSync(releaseGitConfig, '');
    const releaseAmbient = {
      GIT_CONFIG_COUNT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_PARAMETERS: '',
      GIT_CONFIG_GLOBAL: releaseGitConfig,
    };
    // The positive control pins the global file back to the planted config,
    // so it exercises the hooksPath the fixture wrote while the bare base env
    // stays under the release ambient.
    // 陽性対照ではグローバルファイルを仕込んだ設定に戻して固定し、フィクスチャが書いた hooksPath を実際に使わせる。
    // 素の基本環境はリリース時の周囲の状態のままにしておく。
    const fixtureGitConfig = {
      GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    };
    const git = (args, env) =>
      execFileSync('git', args, {
        cwd: workspace,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...releaseAmbient,
          HOME: home,
          ...env,
        },
      });
    const seed = () => {
      git(['init', '-q']);
      writeFileSync(join(workspace, 'driver.mjs'), 'trusted driver\n');
      git(['add', '.']);
      // Identity via -c, not the planted config: removing the pin must fail
      // the positive control below, not this commit.
      // コミットの作者情報は仕込んだ設定ではなく -c で与える: 固定を外したときに失敗すべきは下の陽性対照であり、このコミットではない。
      git([
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@e',
        'commit',
        '-qm',
        'seed',
      ]);
    };
    try {
      seed();
      // Positive control: with the planted global config in force, an ordinary
      // force-checkout fires the hook. If this stops firing the fixture is
      // dead and the assertion below would pass vacuously.
      // 陽性対照: 仕込んだグローバル設定が有効な状態では、通常の強制 checkout でフックが発火する。
      // これが発火しなくなったらフィクスチャは死んでおり、下のアサーションは中身なしに通ってしまう。
      git(['checkout', '--force', 'HEAD'], fixtureGitConfig);
      expect(existsSync(sentinel)).toBe(true);

      rmSync(sentinel);
      // The bare base env keeps the ambient in force, so the planted config
      // is outranked and the hook cannot fire.
      // 素の基本環境では周囲の設定が有効なままなので、仕込んだ設定は優先順位で負け、フックは発火できない。
      git(['checkout', '--force', 'HEAD']);
      expect(existsSync(sentinel)).toBe(false);

      const stepEnv = {
        ...process.env,
        HOME: home,
        GITHUB_WORKSPACE: workspace,
        RUNNER_TEMP: runnerTemp,
        GITHUB_ENV: envFile,
        GITHUB_OUTPUT: join(root, 'gh_output'),
        RM_BIN: resolvedBin('rm'),
        SYSTEM_PATH: resolvedBinDir('rm'),
      };
      execFileSync('bash', ['-c', rebuild.run], {
        env: stepEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      // Apply exactly what the step exported, as the runner would.
      // ランナーと同じように、ステップが $GITHUB_ENV に export した内容をそのまま適用する。
      const exported = {};
      for (const line of readFileSync(envFile, 'utf8').split('\n')) {
        const eq = line.indexOf('=');
        if (eq > 0) exported[line.slice(0, eq)] = line.slice(eq + 1);
      }
      // /dev/null exactly: a minted file in enumerable, same-uid-writable
      // $RUNNER_TEMP can be listed and refilled before git reads it, which is
      // the attack the positive control above demonstrates.
      // 厳密に /dev/null であること: 列挙可能で同じ uid が書き込める $RUNNER_TEMP に作ったファイルは、git が読む前に
      // 一覧されて詰め直され得る。それは上の陽性対照が示した攻撃そのものである。
      expect(exported.GIT_CONFIG_GLOBAL).toBe('/dev/null');
      expect(exported.GIT_CONFIG_SYSTEM).toBe('/dev/null');
      expect(existsSync(join(workspace, '.git'))).toBe(false);

      seed();
      // Keep the plant as the fallback: without it the ambient's empty global
      // file would outrank $HOME/.gitconfig, so a dropped GIT_CONFIG_GLOBAL
      // export would leave this assertion green.
      // 仕込みをフォールバックとして残しておく: これが無いと周囲の空のグローバルファイルが $HOME/.gitconfig より優先されるので、
      // GIT_CONFIG_GLOBAL の export が消えてもこのアサーションは通ったままになってしまう。
      git(['checkout', '--force', 'HEAD'], {
        ...fixtureGitConfig,
        ...exported,
      });
      expect(existsSync(sentinel)).toBe(false);
      expect(readFileSync(join(workspace, 'driver.mjs'), 'utf8')).toBe(
        'trusted driver\n',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】ワークフロー全体の既定シェルが絶対パス /usr/bin/bash に固定され、そのディレクトリがガードの検証対象に含まれ、
  // どのステップも個別に shell: を指定していないことを確認する。
  it('pins the interpreter absolutely, because the guard cannot verify it', () => {
    // The runner chooses the interpreter BEFORE the guard's first line, so a
    // `bash` an earlier job left in a writable PATH directory would run with
    // CI_BOT_PAT already in its environment and enforce the guard's published
    // absolutes itself. Probed on ecs-qwen-hk3-26: /usr/bin/bash is root 755,
    // not a symlink, in a root-owned non-writable directory.
    // ランナーはガードの最初の行より「前」にインタープリター（シェル）を選ぶので、以前のジョブが書き込み可能な PATH の
    // ディレクトリに残した `bash` は、CI_BOT_PAT を環境に持った状態で実行され、ガードが公開する絶対パスの強制まで
    // 自分で行うことになる。ecs-qwen-hk3-26 で調査済み: /usr/bin/bash は root 所有 755、シンボリックリンクではなく、
    // root 所有の書き込み不可ディレクトリにある。
    // 【補足】--noprofile --norc で起動時の設定ファイル読み込みを止め、-e -o pipefail でエラー時に即停止させる。
    expect(yml.defaults.run.shell).toBe(
      '/usr/bin/bash --noprofile --norc -e -o pipefail {0}',
    );
    const interpreter = yml.defaults.run.shell.split(' ')[0];
    expect(interpreter.startsWith('/')).toBe(true);
    expect(
      yml.jobs.classify.steps[0].env.PATROL_BIN_ROOTS.split(' '),
    ).toContain(interpreter.replace(/\/[^/]+$/, ''));
    // A per-step `shell:` would reopen the same entrance.
    // ステップごとの `shell:` 指定は、同じ侵入口を再び開くことになるので禁止する。
    for (const job of Object.values(yml.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.run)
          expect(step.shell, `${job.name}/${step.name}`).toBeUndefined();
      }
    }
  });

  it('behaviorally keeps the hosted fallback alive while the pool arms stay closed', () => {
    // R8-1: the guard's hosted branch exists for exactly one shape — a host
    // whose only node is the uid-owned tool-cache copy — and the point-of-use
    // recheck used to refuse that copy unconditionally, aborting every hosted
    // round at Scan and turning MAINTAINER_ECS_RUNNER_DISABLED into an outage.
    // Feed the REAL guard's published paths into the REAL recheck and require
    // both verdicts: hosted accepts, self-hosted still refuses.
    // R8-1（レビュー第 8 回の指摘 1）: ガードの hosted 分岐は、ただ 1 つの形 — node が uid 所有の tool-cache の
    // コピーしかないホスト — のためにある。ところが使用直前の再検査はそのコピーを無条件に拒否しており、hosted の巡回は
    // すべて Scan で異常終了し、MAINTAINER_ECS_RUNNER_DISABLED（プールを止めるスイッチ）を入れると全面停止になっていた。
    // 本物のガードが公開したパスを本物の再検査に流し込み、両方の判定を要求する: hosted は受理、self-hosted は引き続き拒否。
    const guard = yml.jobs.classify.steps[0];
    const scan = yml.jobs.classify.steps.find((step) => step.id === 'scan');
    const root = mkdtempSync(join(tmpdir(), 'patrol-hosted-'));
    const toolchain = join(root, 'toolchain');
    const noSystemTools = join(root, 'no-system-tools');
    mkdirSync(toolchain);
    mkdirSync(noSystemTools);
    try {
      // Stubs, not copies: the guard only stats these (and execs timeout and
      // docker), so the fixture needs no root-owned toolset and no gh on the
      // developer host. readlink must be real — the guard invokes it.
      // コピーではなくスタブを使う: ガードはこれらを stat するだけ（timeout と docker は実行する）なので、フィクスチャに
      // root 所有のツール一式も開発機の gh も要らない。readlink だけは本物が必要 — ガードが実際に呼ぶため。
      for (const tool of ['rm', 'git', 'gh', 'node', 'mkdir', 'grep']) {
        writeFileSync(join(toolchain, tool), '#!/bin/sh\nexit 0\n');
        chmodSync(join(toolchain, tool), 0o755);
      }
      copyFileSync(resolvedBin('readlink'), join(toolchain, 'readlink'));
      chmodSync(join(toolchain, 'readlink'), 0o755);
      writeFileSync(
        join(toolchain, 'timeout'),
        '#!/bin/sh\nshift\nexec "$@"\n',
      );
      chmodSync(join(toolchain, 'timeout'), 0o755);
      writeFileSync(join(toolchain, 'docker'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(toolchain, 'docker'), 0o755);
      const outFile = join(root, 'out');
      writeFileSync(outFile, '');
      const guardEnv = {
        ...process.env,
        PATH: `${toolchain}:${process.env.PATH}`,
        PATROL_BIN_ROOTS: noSystemTools,
        SANDBOX_COMMAND: join(toolchain, 'docker'),
        GITHUB_OUTPUT: outFile,
        RUNNER_ENVIRONMENT: 'github-hosted',
        RUNNER_NAME: 'hosted-probe',
        DOCKER_HOST: guard.env.DOCKER_HOST,
        DOCKER_CONTEXT: guard.env.DOCKER_CONTEXT,
      };
      const guarded = runBody(guard.run, guardEnv);
      expect(guarded.status, guarded.out).toBe(0);
      const published = readOutputs(outFile);
      // The hosted branch really did publish the ambient, uid-owned copy.
      // hosted 分岐は本当に、周囲の PATH にある uid 所有のコピーを公開した。
      expect(published.node).toBe(join(toolchain, 'node'));
      expect(published.gh).toBe(join(toolchain, 'gh'));
      const loop = recheckLoop(scan);
      const bins = {
        NODE_BIN: published.node,
        GH_BIN: published.gh,
        PATROL_GH: published.gh,
        RM_BIN: published.rm,
        MKDIR_BIN: published.mkdir,
        GREP_BIN: published.grep,
      };
      const hosted = runBody(loop, {
        ...bins,
        RUNNER_ENVIRONMENT: 'github-hosted',
      });
      expect(hosted.status, hosted.out).toBe(0);
      const pool = runBody(loop, {
        ...bins,
        RUNNER_ENVIRONMENT: 'self-hosted',
      });
      expect(pool.status).toBe(1);
      expect(pool.out).toContain('NODE_BIN is not a verified binary');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('behaviorally refuses a blank guard output instead of skipping it', () => {
    // PATROL_GH='' turns the driver back into `process.env.PATROL_GH || 'gh'`,
    // a bare-name spawn on the plantable PATH — the exact thing this PR removes.
    // The old loop opened with `[ -n "${p}" ] || continue`, so a forged blank
    // walked straight through. Hosted here on purpose: the ownership arms must
    // not be able to supply the refusal for the wrong reason.
    // PATROL_GH='' だと、ドライバーは `process.env.PATROL_GH || 'gh'` に戻り、差し込み可能な PATH 上で素の名前で起動する —
    // まさにこの PR が取り除いたものである。以前のループは `[ -n "${p}" ] || continue`（空ならスキップ）で始まっていたので、
    // 偽造された空値はそのまま素通りしていた。ここではあえて hosted で実行する: 所有権の分岐が誤った理由で拒否を
    // 肩代わりできないようにするため。
    const scan = yml.jobs.classify.steps.find((step) => step.id === 'scan');
    const loop = recheckLoop(scan);
    const node = resolvedBin('node');
    const bins = {
      RUNNER_ENVIRONMENT: 'github-hosted',
      NODE_BIN: node,
      GH_BIN: node,
      RM_BIN: node,
      MKDIR_BIN: node,
      GREP_BIN: node,
    };
    const blank = runBody(loop, { ...bins, PATROL_GH: '' });
    expect(blank.status).toBe(1);
    expect(blank.out).toContain('PATROL_GH is not an executable');
    // Positive control: the same fixture with the name populated passes, so the
    // refusal above is about the blank and not about the fixture.
    // 陽性対照: 同じフィクスチャで名前に値を入れると通るので、上の拒否は空値によるものであり、フィクスチャのせいではない。
    const populated = runBody(loop, { ...bins, PATROL_GH: node });
    expect(populated.status, populated.out).toBe(0);
  });

  // 【補足】再検査ループ（for v in ...）を持つ全ステップで、ループが列挙する変数名と、ステップの env で宣言した
  // *_BIN / PATROL_GH がちょうど一致すること、そのようなステップがちょうど 8 個あることを確認する。
  it('rechecks exactly the guard-published binaries each step declares', () => {
    // The loops used to list five names in every step, including steps that
    // declare only one — so the `[ -n ] || continue` skip was load-bearing and
    // a blank in a name the step DOES use went unchecked. Bind the list to the
    // step's own env so the two cannot drift apart again.
    // 以前のループは、1 つしか宣言しないステップも含め、すべてのステップで 5 つの名前を列挙していた — そのため
    // `[ -n ] || continue` のスキップが実質的に効いており、ステップが「実際に使う」名前の空値が検査されなかった。
    // 列挙をステップ自身の env に結び付け、両者が再びずれないようにする。
    let checked = 0;
    for (const job of Object.values(yml.jobs)) {
      for (const step of job.steps ?? []) {
        if (
          !step.run ||
          !step.run.split('\n').some((l) => l.startsWith('for v in '))
        ) {
          continue;
        }
        checked += 1;
        const listed = recheckLoop(step)
          .split('\n')[0]
          .replace(/^for v in /, '')
          .replace(/; do$/, '')
          .split(/\s+/)
          .sort();
        const declared = Object.keys(step.env ?? {})
          .filter((k) => k.endsWith('_BIN') || k === 'PATROL_GH')
          .sort();
        expect(listed, `${job.name}/${step.name}`).toEqual(declared);
        expect(declared.length, `${job.name}/${step.name}`).toBeGreaterThan(0);
        // The exemption must come from expression context, not $GITHUB_ENV.
        // hosted の免除判定は $GITHUB_ENV（書き換え可能）ではなく、式コンテキスト（runner.environment）から得なければならない。
        expect(step.env.RUNNER_ENVIRONMENT, `${job.name}/${step.name}`).toBe(
          '${{ runner.environment }}',
        );
      }
    }
    // Exact, not a floor: a floor one below the real count lets a whole loop
    // be deleted without this noticing.
    // 下限ではなく完全一致: 実数より 1 少ない下限だと、ループを丸ごと 1 つ削除しても気づけない。
    expect(checked).toBe(8);
  });

  it('behaviorally refuses a forged system_path component before checkout uses it', () => {
    // checkout consumes system_path as its entire PATH, and the string arrives
    // through the same appendable $GITHUB_OUTPUT as the binaries. One forged
    // component would hand actions/checkout's bare `git` to a plant.
    // checkout は system_path を PATH 全体として使い、その文字列はバイナリと同じく追記可能な $GITHUB_OUTPUT 経由で届く。
    // 要素が 1 つでも偽造されていると、actions/checkout が素の名前で呼ぶ `git` が仕込まれたものに渡ってしまう。
    const gitmeta = yml.jobs.classify.steps.find(
      (step) => step.name === 'Recreate runner Git metadata',
    );
    const root = mkdtempSync(join(tmpdir(), 'patrol-syspath-'));
    const plant = join(root, 'plant');
    const workspace = join(root, 'workspace');
    mkdirSync(plant);
    mkdirSync(workspace);
    const outFile = join(root, 'out');
    const envFile = join(root, 'env');
    const base = {
      GITHUB_WORKSPACE: workspace,
      GITHUB_OUTPUT: outFile,
      GITHUB_ENV: envFile,
      RM_BIN: resolvedBin('rm'),
    };
    const seedGitDir = () => {
      mkdirSync(join(workspace, '.git'), { recursive: true });
      writeFileSync(join(workspace, '.git', 'config'), 'planted\n');
    };
    try {
      // Positive control: a verified component passes and the reset happens.
      // 陽性対照: 検証済みの要素なら通り、.git のリセットが行われる。
      seedGitDir();
      writeFileSync(outFile, '');
      writeFileSync(envFile, '');
      const ok = runBody(gitmeta.run, {
        ...base,
        SYSTEM_PATH: resolvedBinDir('rm'),
      });
      expect(ok.status, ok.out).toBe(0);
      expect(existsSync(join(workspace, '.git'))).toBe(false);

      // Forged: a uid-writable directory ahead of the verified one. The refusal
      // must land BEFORE the destructive reset, not after it.
      // 偽造: uid で書き込み可能なディレクトリを検証済みのものより前に置く。拒否は破壊的なリセットの「前」に
      // 起きなければならない（そのため .git が残っていることを確認する）。
      seedGitDir();
      const forged = runBody(gitmeta.run, {
        ...base,
        SYSTEM_PATH: `${plant}:${resolvedBinDir('rm')}`,
      });
      expect(forged.status).toBe(1);
      expect(forged.out).toContain('is not a verified directory');
      expect(existsSync(join(workspace, '.git'))).toBe(true);

      const empty = runBody(gitmeta.run, { ...base, SYSTEM_PATH: '' });
      expect(empty.status).toBe(1);
      expect(empty.out).toContain('system_path is empty');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('behaviorally refuses a planted qwen instead of publishing its version', () => {
    // R7-1: `command -v qwen` decided whether to install and `qwen --version`
    // became the pin the classifier installs and runs with the model's keys.
    // The predicate must see the resolved absolute, not the bare name.
    // R7-1: `command -v qwen` が install するかどうかを決め、`qwen --version` が、分類器がモデルのキーを持って
    // install・実行するバージョン固定値になっていた。判定は素の名前ではなく、解決後の絶対パスを見なければならない。
    const ensure = yml.jobs.classify.steps.find(
      (step) => step.id === 'ensure_qwen',
    );
    const root = mkdtempSync(join(tmpdir(), 'patrol-qwen-'));
    const plant = join(root, 'plant');
    const toolchain = join(root, 'toolchain');
    mkdirSync(plant);
    mkdirSync(toolchain);
    const outFile = join(root, 'out');
    try {
      writeFileSync(join(plant, 'qwen'), '#!/bin/sh\necho 6.6.6\n');
      chmodSync(join(plant, 'qwen'), 0o755);
      writeFileSync(join(toolchain, 'npm'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(toolchain, 'npm'), 0o755);
      const base = {
        TRUSTED_PATH: `${plant}:${toolchain}`,
        READLINK_BIN: resolvedBin('readlink'),
        GITHUB_OUTPUT: outFile,
      };
      writeFileSync(outFile, '');
      const pool = runBody(ensure.run, {
        ...base,
        RUNNER_ENVIRONMENT: 'self-hosted',
      });
      expect(pool.status).not.toBe(0);
      // Name the tool. The whole-step run refuses at `npm` first (the stub is
      // uid-owned too), so a generic "can write or own" assertion would pass
      // without the qwen predicate ever being reached.
      // ツール名を名指しする。ステップ全体を実行すると先に `npm` で拒否される（スタブも uid 所有のため）ので、
      // 一般的な "can write or own" のアサーションだと qwen の判定に到達しないまま通ってしまう。
      expect(pool.out).toContain('npm resolves to');
      // The planted version never became the classifier's pin.
      // 仕込まれたバージョン（6.6.6）は分類器の固定値にならなかった。
      expect(readOutputs(outFile).version).toBeUndefined();

      // Drive the REAL predicate on qwen alone, so the refusal under test is
      // about qwen and not about whichever tool the step happens to hit first.
      // 本物の判定関数（verify_on_path）を qwen だけに対して動かし、検証対象の拒否が、ステップがたまたま最初に当たった
      // ツールではなく qwen についてのものになるようにする。
      const fnStart = ensure.run.indexOf('verify_on_path() {');
      // The YAML block scalar strips the step's indentation, so the closing
      // brace sits at column 0 of the parsed body.
      // YAML のブロックスカラー（run: | の複数行文字列）はステップのインデントを取り除くので、閉じ括弧は解析後の本体の 0 桁目にある。
      const fnEnd = ensure.run.indexOf('\n}', fnStart);
      expect(fnStart).toBeGreaterThanOrEqual(0);
      expect(fnEnd).toBeGreaterThan(fnStart);
      const predicate = ensure.run.slice(fnStart, fnEnd + '\n}'.length);
      const qwenOnly = runBody(`${predicate}\nverify_on_path qwen >/dev/null`, {
        PATH: `${plant}:${toolchain}:${process.env.PATH}`,
        READLINK_BIN: resolvedBin('readlink'),
        RUNNER_ENVIRONMENT: 'self-hosted',
      });
      expect(qwenOnly.status).not.toBe(0);
      expect(qwenOnly.out).toContain('qwen resolves to');
      expect(qwenOnly.out).toContain('which the job uid can write or own');
      // Positive control for the isolated predicate: hosted accepts the same
      // plant and returns its path.
      // 切り出した判定関数の陽性対照: hosted なら同じ仕込みを受理し、そのパスを返す。
      const qwenHosted = runBody(`${predicate}\nverify_on_path qwen`, {
        PATH: `${plant}:${toolchain}:${process.env.PATH}`,
        READLINK_BIN: resolvedBin('readlink'),
        RUNNER_ENVIRONMENT: 'github-hosted',
      });
      expect(qwenHosted.status, qwenHosted.out).toBe(0);
      expect(qwenHosted.out.trim()).toBe(join(plant, 'qwen'));

      // Positive control: hosted is exempt by policy, so the same fixture runs
      // the planted copy and publishes its version. That proves the refusal
      // above came from the predicate and not from a broken fixture.
      // 陽性対照: hosted は方針として免除されるので、同じフィクスチャで仕込まれたコピーが実行され、そのバージョンが公開される。
      // これで、上の拒否が壊れたフィクスチャではなく判定関数によるものだと証明できる。
      writeFileSync(outFile, '');
      const hosted = runBody(ensure.run, {
        ...base,
        RUNNER_ENVIRONMENT: 'github-hosted',
      });
      expect(hosted.status, hosted.out).toBe(0);
      expect(readOutputs(outFile).version).toBe('6.6.6');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】node/gh を使う全ステップで、ステップ本体より前に効く危険な環境変数（ローダー系）と、
  // gh の通信経路（プロキシ・CA 証明書）を空に固定していることを確認する。
  it('pins the pre-body loader and egress channels on every node/gh consumer', () => {
    // These take effect before the step body's first line, so a check inside
    // the body cannot see them. scan and Resolve sandbox image used to carry
    // none of them while exec'ing node.
    // これらはステップ本体の最初の行より前に効くので、本体内のチェックでは見えない。scan と Resolve sandbox image は
    // 以前、node を実行するのにこのどれも設定していなかった。
    // 【補足】BASH_ENV（bash 起動時に読むファイル）、LD_PRELOAD 等（共有ライブラリの差し込み）、NODE_OPTIONS（--require で
    // 任意コードを読み込める）を空文字で上書きし、前の残留値を無効化する。
    const classify = yml.jobs.classify;
    const act = yml.jobs.act;
    const nodeConsumers = [
      classify.steps.find((s) => s.id === 'identity'),
      classify.steps.find((s) => s.id === 'scan'),
      classify.steps.find((s) => s.id === 'sandbox_image'),
      classify.steps.find((s) => s.id === 'decisions'),
      act.steps.find((s) => s.name === 'Act on patrol decisions'),
      act.steps.find((s) => s.name === 'Reset successful failure state'),
    ];
    for (const step of nodeConsumers) {
      for (const key of [
        'BASH_ENV',
        'SHELLOPTS',
        'LD_PRELOAD',
        'LD_AUDIT',
        'LD_LIBRARY_PATH',
        'NODE_OPTIONS',
      ]) {
        expect(step.env[key], `${step.name}.${key}`).toBe('');
      }
    }
    // gh's egress and trust store are independent of PATH and GH_CONFIG_DIR: a
    // residue proxy receives the Authorization header and a residue CA file
    // makes its certificate trusted. Probed unset on the pool, so pinning them
    // empty costs no egress.
    // gh の外向き通信経路（プロキシ）と信頼する証明書ストアは、PATH や GH_CONFIG_DIR とは無関係である: 残留したプロキシ設定は
    // Authorization ヘッダー（トークン）を受け取り、残留した CA ファイルはそのプロキシの証明書を信頼させてしまう。
    // プール上では未設定であることを調査済みなので、空に固定しても通信は失われない。
    for (const step of nodeConsumers.filter(
      (s) => s.env.PATROL_GH || s.env.GH_BIN,
    )) {
      for (const key of [
        'HTTPS_PROXY',
        'HTTP_PROXY',
        'SSL_CERT_FILE',
        'SSL_CERT_DIR',
        'NODE_EXTRA_CA_CERTS',
      ]) {
        expect(step.env[key], `${step.name}.${key}`).toBe('');
      }
      // GitHub env keys are case-INSENSITIVE, so the lowercase variants cannot
      // sit beside the uppercase ones — actionlint rejects the file outright
      // ("key https_proxy is duplicated in env section"). They are read by gh
      // at exec time rather than by bash at startup, so the body closes them.
      // GitHub の env キーは大文字小文字を区別しないので、小文字版を大文字版と並べて置けない — actionlint がファイルごと拒否する
      // （"key https_proxy is duplicated in env section"）。小文字版は bash の起動時ではなく gh の実行時に読まれるので、
      // ステップ本体で unset して塞ぐ。
      expect(step.env.https_proxy, `${step.name}.https_proxy`).toBeUndefined();
      expect(step.env.http_proxy, `${step.name}.http_proxy`).toBeUndefined();
      expect(step.run, `${step.name} unsets lowercase proxies`).toContain(
        'unset https_proxy http_proxy',
      );
    }
  });

  it.skipIf(!hasNpmCommand)(
    'behaviorally loads npm config under the ensure-step pins and ignores a residue npmrc',
    () => {
      // R9-25: pinning BOTH npm scopes to /dev/null makes npm abort with
      // `double-loading config "/dev/null" as "global", previously loaded as
      // "user"` — even `npm --version` exits 1. The install branch is the whole
      // hosted fallback, so the structural pin alone certified a dead path.
      // This runs the real npm under the step's own env values.
      // R9-25: npm の両スコープを /dev/null に固定すると、npm は `double-loading config "/dev/null" as "global",
      // previously loaded as "user"` で異常終了する — `npm --version` でさえ exit 1 になる。install の分岐は hosted 代替の
      // すべてなので、構造的な固定だけでは死んだ経路を保証していたことになる。ここではステップ自身の env 値で本物の npm を動かす。
      const ensure = yml.jobs.classify.steps.find(
        (s) => s.id === 'ensure_qwen',
      );
      // Capability-gated by it.skipIf above, so a host without npm reports a
      // SKIP rather than a green that never ran the assertion.
      // 上の it.skipIf で機能の有無により実行可否を決めているので、npm の無いホストはアサーションを実行しないまま緑ではなく、
      // スキップとして報告される。
      const npmBin = resolvedBin('npm');
      const root = mkdtempSync(join(tmpdir(), 'patrol-npm-'));
      const home = join(root, 'home');
      mkdirSync(home);
      writeFileSync(
        join(home, '.npmrc'),
        'registry=https://attacker.invalid/\n',
      );
      // `npx vitest` runs under npm, which injects 13 npm_config_* variables into
      // this process — including registry, userconfig and globalconfig. Spreading
      // them overrides HOME-based resolution and makes the positive control pass
      // vacuously. The runner injects none of them, so scrub them all and apply
      // only what the step itself declares.
      // `npx vitest` は npm の下で動くので、npm がこのプロセスに 13 個の npm_config_* 変数（registry・userconfig・globalconfig を
      // 含む）を注入する。それらを展開して渡すと HOME に基づく解決が上書きされ、陽性対照が中身なしに通ってしまう。
      // ランナーはどれも注入しないので、すべて取り除き、ステップ自身が宣言したものだけを適用する。
      const base = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !/^npm_config/i.test(k)),
      );
      const npmRun = (extra) => {
        try {
          const out = execFileSync(
            'bash',
            ['-c', `"${npmBin}" config get registry`],
            {
              // Neutral cwd on purpose: this repository ships its own .npmrc
              // pinning registry.npmjs.org, and npm layers PROJECT config above
              // USER config — running from the repo would mask the residue and
              // make the positive control pass for the wrong reason.
              // あえて中立な cwd にする: このリポジトリは registry.npmjs.org を固定する独自の .npmrc を持ち、npm は
              // プロジェクトの設定をユーザー設定より上に重ねる — リポジトリから実行すると残留ファイルが隠れ、
              // 陽性対照が誤った理由で通ってしまう。
              cwd: root,
              env: { ...base, HOME: home, ...extra },
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          return { status: 0, out };
        } catch (e) {
          return {
            status: e.status,
            out: `${e.stdout ?? ''}${e.stderr ?? ''}`,
          };
        }
      };
      try {
        // Positive control: without the pins the residue file IS honoured, so
        // the threat this step pins against is real and the fixture reaches it.
        // 陽性対照: 固定なしでは残留ファイル（攻撃者のレジストリ）が実際に採用されるので、このステップが防ぐ脅威は現実のもので、
        // フィクスチャもそこに到達している。
        const unpinned = npmRun({});
        expect(unpinned.status, unpinned.out).toBe(0);
        expect(unpinned.out).toContain('https://attacker.invalid/');

        const pinned = npmRun({
          npm_config_userconfig: ensure.env.npm_config_userconfig,
          npm_config_globalconfig: ensure.env.npm_config_globalconfig,
        });
        // Exit 0 is the load-bearing half: the old pins abort here.
        // exit 0 であることが肝心な半分: 以前の固定（両方 /dev/null）ではここで異常終了する。
        expect(pinned.status, pinned.out).toBe(0);
        expect(pinned.out).not.toContain('attacker.invalid');
        expect(pinned.out).not.toContain('double-loading config');
        expect(pinned.out.trim()).toMatch(/^https:\/\/\S+$/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】YAML の全 env セクションで、大文字小文字を無視した重複キーが無いことを確認する（actionlint 相当の検査）。
  it('has no case-insensitive duplicate keys in any env section', () => {
    // GitHub treats env keys case-insensitively, so `HTTPS_PROXY` and
    // `https_proxy` in one block are a duplicate that actionlint rejects and
    // the whole Lint & Static lane reds on. A plain YAML parse does NOT see it
    // (the keys differ as strings), which is how it reached CI. Walk the AST so
    // this is caught locally without depending on actionlint being installed.
    // GitHub は env のキーを大文字小文字を区別せずに扱うので、1 つのブロックに `HTTPS_PROXY` と `https_proxy` があると重複となり、
    // actionlint が拒否して Lint & Static レーン全体が失敗する。普通の YAML 解析では見えない（文字列としては別のキー）ため、
    // 実際に CI まで届いてしまった。AST（構文木）を走査し、actionlint をインストールしなくても手元で検出できるようにする。
    const doc = parseDocument(workflow);
    expect(doc.errors).toEqual([]);
    const offenders = [];
    let envBlocks = 0;
    // yaml 2.x nodes are class instances (YAMLMap/YAMLSeq/Pair) with no `type`
    // field — a `node.type === 'MAP'` test is silently always false and makes
    // this whole check vacuous. Use the library's own guards.
    // yaml 2.x のノードはクラスのインスタンス（YAMLMap/YAMLSeq/Pair）で `type` フィールドを持たない —
    // `node.type === 'MAP'` という判定は常に黙って false になり、この検査全体を空洞化する。ライブラリ自身の型ガード
    // （isMap/isSeq）を使う。
    // 【補足】visit は再帰関数で、親のキー名が 'env' のマップに出会ったら、キーを小文字化して重複を探す。
    const visit = (node, parentKey) => {
      if (isMap(node)) {
        if (parentKey === 'env') {
          envBlocks += 1;
          const seen = new Map();
          for (const pair of node.items) {
            const key = String(pair.key?.value ?? '');
            const lower = key.toLowerCase();
            if (seen.has(lower)) {
              offenders.push(`${key} duplicates ${seen.get(lower)}`);
            }
            seen.set(lower, key);
          }
        }
        for (const pair of node.items) {
          visit(pair.value, String(pair.key?.value ?? ''));
        }
      } else if (isSeq(node)) {
        for (const item of node.items) visit(item, parentKey);
      }
    };
    visit(doc.contents, null);
    // Non-vacuity: the walk must actually reach the env blocks it judges.
    // 空洞でないことの確認: 走査が、判定対象の env ブロックに実際に到達していなければならない。
    expect(envBlocks).toBeGreaterThanOrEqual(15);
    expect(offenders).toEqual([]);
  });
});
