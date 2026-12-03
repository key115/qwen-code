/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: サンドボックス用 Docker イメージをビルドして GHCR（GitHub Container Registry）へ
// 公開するワークフロー .github/workflows/build-and-publish-image.yml と、ビルド失敗時に Issue を起票/更新する
// .github/scripts/image-build-failure-issue.sh を検証するメタテスト。
// 前半（YAML スイート）は YAML を文字列として読み、正規表現でステップ単位に切り出して、リトライ条件・
// 公開判定・失敗 Issue の起票条件・プロキシ検出などの「壊れると気づきにくい」設定を固定（pin）する。
// 後半（スクリプト挙動スイート）は、偽の gh コマンドを使ってシェルスクリプトを実際に実行し、
// Issue の重複防止や本文の更新ロジックを検証する。
// 過去にイメージが公開されないまま気づかれなかった事故（#9898 など）の再発防止が主な目的。
const workflow = readFileSync(
  '.github/workflows/build-and-publish-image.yml',
  'utf8',
);
// 【補足】以下はワークフロー YAML から各ステップ/ジョブのテキストを切り出したもの。
// 各正規表現は「ステップ名から、次のステップ名（6 スペース + '- name:'）や特定のコメント行の直前まで」を
// 非貪欲マッチ（[\s\S]*?）と先読み（?=...）で取り出す。見つからなければ ?.[0] ?? '' で空文字になり、
// 後続の toContain が失敗してテストが赤くなる。
const processVersionStep =
  workflow.match(
    /- name: 'Process version'[\s\S]*?(?=\n[ ]{6}- name: 'Debug inputs')/,
  )?.[0] ?? '';
const metadataStep =
  workflow.match(
    /- name: 'Extract metadata \(tags, labels\) for Docker'[\s\S]*?(?=\n[ ]{6}- name: 'Log in to the Container registry')/,
  )?.[0] ?? '';
const buildStep =
  workflow.match(
    /- name: 'Build and push Docker image'\n[\s\S]*?(?=\n[ ]{6}# One bounded retry)/,
  )?.[0] ?? '';
const retryStep =
  workflow.match(
    /- name: 'Build and push Docker image \(retry\)'[\s\S]*?(?=\n[ ]{2}# One issue per version)/,
  )?.[0] ?? '';
const proxyDetectStep =
  workflow.match(
    /- name: 'Detect egress proxy for buildkitd'[\s\S]*?(?=\n[ ]{6}- name: 'Set up QEMU')/,
  )?.[0] ?? '';
const buildxStep =
  workflow.match(
    /- name: 'Set up Docker Buildx'[\s\S]*?(?=\n[ ]{6}- name: 'Extract metadata)/,
  )?.[0] ?? '';
const failureIssueJob =
  workflow.match(/file-failure-issue:[\s\S]*$/)?.[0] ?? '';
const buildJob =
  workflow.match(
    /build-and-push-to-ghcr:[\s\S]*?(?=\n[ ]{2}# One issue per version)/,
  )?.[0] ?? '';
const failureIssueScript = readFileSync(
  '.github/scripts/image-build-failure-issue.sh',
  'utf8',
);

describe('build-and-publish-image workflow', () => {
  // 【補足】3 つの数字だけの正式なセマンティックバージョン（例: 1.2.3）だけを安定版とみなし、
  // 1.2.3-preview.0 のようなプレリリースは安定版扱いしないこと。
  it('marks only stable three-part semver versions as stable', () => {
    expect(processVersionStep).toContain(
      'if [[ "$CLEAN_VERSION" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]]; then',
    );
    expect(processVersionStep).toContain('IS_STABLE_SEMVER=true');
    expect(processVersionStep).toContain('IS_STABLE_SEMVER=false');
    expect(processVersionStep.indexOf('IS_STABLE_SEMVER=true')).toBeLessThan(
      processVersionStep.indexOf('IS_STABLE_SEMVER=false'),
    );
  });

  // 【補足】"1.2" や "latest" のような移動するタグ（floating tag）は安定版のときだけ付けること。
  // プレリリースで latest を上書きすると、利用者が意図せず不安定版を取得してしまう。
  it('only enables floating Docker tags for stable semver versions', () => {
    expect(metadataStep).toContain(
      "type=raw,value=${{ steps.version.outputs.major_minor }},enable=${{ steps.version.outputs.is_stable_semver == 'true' }}",
    );
    expect(metadataStep).toContain(
      "type=raw,value=latest,enable=${{ steps.version.outputs.is_stable_semver == 'true' }}",
    );
  });

  // 【補足】1 回目のビルド失敗でジョブ全体を失敗扱いにしないこと（リトライに任せるため）。
  it('keeps a failed first build from pre-failing the job', () => {
    // Without continue-on-error a successful retry would leave the job red
    // (GitHub computes the job conclusion from every step conclusion), which
    // would make file-failure-issue report an image that WAS published.
    //
    // 日本語
    // continue-on-error がないと、リトライが成功してもジョブは赤のままになる（GitHub はすべてのステップの
    // 結果からジョブの結果を計算するため）。そうなると file-failure-issue ジョブが、実際には公開「された」
    // イメージについて失敗を報告してしまう。
    expect(buildStep).toContain('continue-on-error: true');
  });

  // 【補足】リトライは 1 回目のステップの outcome（continue-on-error 適用前の実際の結果）だけで起動すること。
  it('gates the retry on the first attempt outcome only', () => {
    expect(retryStep).toContain(
      'if: "${{ steps.build-and-push.outcome == \'failure\' }}"',
    );
    // failure() would be false once continue-on-error absorbs the first
    // attempt, silently skipping the retry.
    //
    // 日本語
    // continue-on-error が 1 回目の失敗を吸収すると failure() は false になり、リトライが黙ってスキップされてしまう。
    expect(retryStep).not.toContain('failure()');
  });

  // 【補足】リトライ条件が参照しているステップ ID（build-and-push）が 1 回目のビルドステップに存在すること。
  it('pins the first build step id the retry gate references', () => {
    // steps.build-and-push.outcome only resolves when this exact id exists;
    // renaming the step would silently disable the retry.
    //
    // 日本語
    // steps.build-and-push.outcome は、まさにこの ID のステップが存在するときだけ解決される。
    // ステップ ID を変えるとリトライが黙って無効になる。
    expect(buildStep).toContain("id: 'build-and-push'");
  });

  // 【補足】リトライまで失敗したら、今度はジョブを失敗させること。
  it('lets a failed retry fail the job', () => {
    // continue-on-error on the retry would absorb a genuine build failure and
    // leave the job green, so file-failure-issue would never run.
    //
    // 日本語
    // リトライに continue-on-error を付けると本物のビルド失敗まで吸収され、ジョブが緑のままになるので、
    // file-failure-issue が決して実行されなくなる。
    expect(retryStep).not.toContain('continue-on-error');
  });

  // 【補足】公開するかどうか（push）は、両方のビルドステップで共通の環境変数 PUSH_IMAGE から決めること
  // （2 か所に条件を重複して書くとずれる恐れがあるため）。
  it('publishes from both build steps through one shared expression', () => {
    expect(buildStep).toContain("push: '${{ env.PUSH_IMAGE }}'");
    expect(retryStep).toContain("push: '${{ env.PUSH_IMAGE }}'");
    expect(workflow).toContain('PUSH_IMAGE: |-');
  });

  // 【補足】PUSH_IMAGE の条件式そのもの（v タグの push、または publish=true の手動実行）と、
  // レジストリへのログインがその値で制御されていることを、定義箇所で丸ごと固定する。
  it('pins the PUSH_IMAGE value and the login gate at the definition site', () => {
    // Pinning only the key's existence lets `${{ false }}` pass: login is
    // skipped, both builds run with push: false, the job concludes green,
    // and file-failure-issue never fires — a released version would ship
    // with no GHCR image, silently reproducing incident #9898.
    //
    // 日本語
    // キーが存在することだけを固定すると `${{ false }}` でも通ってしまう: その場合ログインはスキップされ、
    // 両方のビルドが push: false で実行され、ジョブは緑で終わり、file-failure-issue も発火しない。
    // リリースされたバージョンに GHCR イメージが無いまま出荷され、事故 #9898 を黙って再現することになる。
    expect(workflow).toContain(
      "PUSH_IMAGE: |-\n        ${{ (github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')) || (github.event_name == 'workflow_dispatch' && github.event.inputs.publish == 'true') }}",
    );
    expect(workflow).toContain(
      "- name: 'Log in to the Container registry'\n        if: \"${{ env.PUSH_IMAGE == 'true' }}\"",
    );
  });

  // 【補足】失敗 Issue ジョブの起動条件は、ビルドジョブが出力した公開判定（push_image）を使うこと。
  it('gates the failure-issue job on the exported publish decision', () => {
    // The publish predicate lives only in PUSH_IMAGE. Job-level `if:` cannot
    // read the env context, so the decision reaches the reporting job through
    // a build-job output; restating the predicate in the gate would let the
    // two drift apart (a widened PUSH_IMAGE whose failed run files no issue,
    // or a narrowed one filing bogus issues).
    //
    // 日本語
    // 公開の判定条件は PUSH_IMAGE の中にだけ書かれている。ジョブレベルの `if:` は env コンテキストを
    // 読めないため、判定結果はビルドジョブの出力（outputs）経由で報告ジョブに渡す。条件式をゲート側に
    // 書き直すと 2 つがずれていく恐れがある（PUSH_IMAGE だけ広げると失敗しても Issue が起票されず、
    // 狭めると誤った Issue が起票される）。
    expect(failureIssueJob).toContain(
      "needs.build-and-push-to-ghcr.outputs.push_image == 'true'",
    );
    expect(failureIssueJob).not.toContain('startsWith(github.ref,');
    expect(failureIssueJob).not.toContain('github.event.inputs.publish');
  });

  // 【補足】バージョン指定なしで公開する手動実行では、失敗 Issue ジョブを実行しないこと。
  it('skips the failure-issue job for publishing dispatches without a version', () => {
    // The dispatch arm of the gate admits an empty version input (required:
    // false), which the build job services with its branch/sha fallback
    // tags. The reporting job files one issue per VERSION and hard-fails on
    // a versionless run, so the gate skips that combination by design. Tag
    // pushes always carry a version through the tag name.
    //
    // 日本語
    // ゲートの手動実行（dispatch）側の条件は、空のバージョン入力（required: false）を許す。ビルドジョブは
    // その場合ブランチ名/SHA によるフォールバックタグで処理する。一方、報告ジョブはバージョンごとに
    // 1 つの Issue を起票し、バージョンのない実行ではハードエラーになるので、ゲートはその組み合わせを
    // 意図的にスキップする。タグの push では、タグ名を通じて常にバージョンが渡される。
    expect(failureIssueJob).toContain(
      "(github.event_name == 'push' || github.event.inputs.version != '')",
    );
  });

  // 【補足】公開判定の出力（push_image）は、失敗しうるどのステップよりも前に書き出すこと。
  it('exports the publish decision before any step that can fail', () => {
    expect(buildJob).toContain(
      "push_image: '${{ steps.publish-decision.outputs.push_image }}'",
    );
    expect(buildJob).toContain("id: 'publish-decision'");
    // The gate output must exist even when checkout or a build step fails,
    // so the exporting step runs first and reads the job-level PUSH_IMAGE.
    //
    // 日本語
    // チェックアウトやビルドのステップが失敗してもゲート用の出力は存在しなければならないので、
    // 出力を書き出すステップを最初に実行し、ジョブレベルの PUSH_IMAGE を読ませる。
    expect(buildJob).toContain(
      'echo "push_image=${PUSH_IMAGE}" >> "$GITHUB_OUTPUT"',
    );
    expect(buildJob.indexOf("'Export the publish decision'")).toBeLessThan(
      buildJob.indexOf("'Checkout repository'"),
    );
  });

  // 【補足】失敗 Issue ジョブは「本家リポジトリでビルドが失敗したとき」だけ実行すること。
  it('only runs the failure-issue job after a failed in-repo build', () => {
    // failure() keeps green builds from filing, the repository guard keeps
    // forks from filing, and needs wires the job to the build it reports on.
    // Deleting any of these must fail the suite.
    //
    // 日本語
    // failure() は成功したビルドで起票しないため、リポジトリ名のガードはフォークで起票しないため、
    // needs は報告対象のビルドジョブとこのジョブを結びつけるために必要。
    // どれか 1 つでも削除されたら、このテストスイートが失敗しなければならない。
    expect(failureIssueJob).toContain(
      "failure() && github.repository == 'QwenLM/qwen-code'",
    );
    expect(failureIssueJob).toContain("needs: ['build-and-push-to-ghcr']");
  });

  // 【補足】失敗 Issue の重複防止は、Issue 本文の HTML コメント形式のマーカー
  // （<!-- image-build-failure:<version> -->）をクライアント側（jq）で完全一致検索して行うこと。
  it('dedups the failure issue by an exact client-side marker match', () => {
    // GitHub search tokenizes the colon out of the marker, so a --search
    // lookup never finds the issues this job files. The lookup itself is
    // shared with the ECS fleet reporter, which files marker-bearing issues
    // into the same `scope/ci-cd` label space: a guard applied to one copy
    // and missed in the other makes the other file duplicates.
    //
    // 日本語
    // GitHub の検索はマーカー中のコロンをトークン分割で落としてしまうため、--search による検索では
    // このジョブが起票した Issue を決して見つけられない。検索処理自体は ECS フリートの報告処理と共有されて
    // おり、そちらも同じ `scope/ci-cd` ラベル空間にマーカー付き Issue を起票する。片方のコピーにだけ
    // ガードを入れてもう片方で漏らすと、漏らした側が重複 Issue を起票することになる。
    expect(failureIssueJob).toContain(
      'bash .github/scripts/image-build-failure-issue.sh',
    );
    expect(failureIssueScript).toContain(
      'bash "$(dirname "${BASH_SOURCE[0]}")/find-marked-issue.sh"',
    );
    expect(failureIssueScript).toContain('MARKER_HTML="${marker_html}"');
    const lookupScript = readFileSync(
      '.github/scripts/find-marked-issue.sh',
      'utf8',
    );
    expect(lookupScript).not.toContain('--search');
    expect(lookupScript).toContain('jq -r --arg marker_html "${MARKER_HTML}"');
    expect(lookupScript).toContain('contains($marker_html)');
  });

  // 【補足】buildx（Docker のビルド拡張）に渡すプロキシ設定は、実行時に検出（probe）した結果を使い、
  // 固定のプロキシアドレスを YAML に書かないこと。
  it('feeds buildx a probed proxy decision, never a pinned proxy', () => {
    // #16039/#16162: the docker-container driver's buildkitd inherits
    // neither the runner's proxy env nor the host network, so on mainland
    // release hosts its registry dial hits poisoned DNS and the image
    // build dies before any application step. The fix must stay a probe:
    // hosted and HK runners have clean direct egress and NO local proxy,
    // so a hardcoded 127.0.0.1:7890 in the YAML would aim their buildkitd
    // at a dead port and break the paths that work today.
    //
    // 日本語
    // #16039/#16162: docker-container ドライバーの buildkitd は、ランナーのプロキシ環境変数もホストの
    // ネットワークも引き継がない。そのため中国本土のリリース用ホストでは、レジストリへの接続が汚染された
    // DNS に当たり、アプリのステップに入る前にイメージビルドが失敗する。修正は「検出」のままでなければ
    // ならない: GitHub ホストや香港（HK）のランナーは直接の外向き通信が正常でローカルプロキシも無いので、
    // YAML に 127.0.0.1:7890 を固定すると、それらの buildkitd が存在しないポートを向き、今動いている経路を壊してしまう。
    expect(proxyDetectStep).toContain("id: 'buildkit_proxy'");
    // One ordered pin instead of four independent substrings: hoisting the
    // probe call out of the `{ ... } >> "$GITHUB_OUTPUT"` group leaves
    // driver_opts empty while each substring pin stays green. The script's
    // stdout must stay inside the group; its probe log goes to stderr and
    // stays in the step log.
    //
    // 日本語
    // 4 つの独立した部分文字列ではなく、順序込みで 1 つの塊として固定する: 検出スクリプトの呼び出しを
    // `{ ... } >> "$GITHUB_OUTPUT"` のグループの外に出すと driver_opts は空になるが、部分文字列ごとの
    // 固定ではすべて緑のままになってしまう。スクリプトの標準出力はグループ内に留め、検出ログは標準エラーに
    // 出してステップのログに残す。
    // 【補足】`echo 'driver_opts<<EOF'` ～ `echo 'EOF'` は、GITHUB_OUTPUT に複数行の値を書き込むための
    // ヒアドキュメント風の書式。
    expect(proxyDetectStep).toContain(
      [
        'run: |',
        '          {',
        "            echo 'driver_opts<<EOF'",
        '            bash .github/scripts/buildkitd-proxy-opts.sh',
        "            echo 'EOF'",
        '          } >> "$GITHUB_OUTPUT"',
      ].join('\n'),
    );
    expect(buildxStep).toContain(
      "driver-opts: '${{ steps.buildkit_proxy.outputs.driver_opts }}'",
    );
    // The decision must exist before the builder that consumes it.
    // 判定結果は、それを使うビルダー（Buildx のセットアップ）より前に存在しなければならない。
    expect(
      workflow.indexOf("'Detect egress proxy for buildkitd'"),
    ).toBeLessThan(workflow.indexOf("'Set up Docker Buildx'"));
    expect(workflow).not.toContain('127.0.0.1:7890');
  });
});

// Replay the script under a recording gh stub instead of pinning only the
// mechanism's text: text pins stayed green when `.body` was mutated to
// `.title` (lookup matches nothing, the script dies, nothing is filed) and
// when the marker lost its `:${version}` suffix (every later version
// rewrites the first issue). jq is preinstalled on ubuntu-latest runners.
// The replay also needs POSIX paths and an extensionless gh stub, which the
// Windows lane cannot express (backslash RUNNER_TEMP, ';'-separated PATH);
// it skips there while the YAML suite above still runs.
//
// 日本語
// 仕組みのテキストを固定するだけでなく、呼び出しを記録する gh スタブの下でスクリプトを実際に再生（replay）する。
// テキストの固定だけでは、`.body` が `.title` に書き換えられた場合（検索が何にも一致せず、スクリプトが
// 異常終了し、何も起票されない）や、マーカーから `:${version}` の接尾辞が消えた場合（以降のすべての
// バージョンが最初の Issue を上書きする）でも緑のままだった。jq は ubuntu-latest ランナーにプリインストール
// されている。再生には POSIX 形式のパスと拡張子なしの gh スタブも必要で、Windows のレーンではそれを
// 表現できない（RUNNER_TEMP がバックスラッシュ区切り、PATH が ';' 区切り）。そのため Windows では
// スキップし、上の YAML スイートだけを実行する。
const replayable =
  process.platform !== 'win32' && spawnSync('jq', ['--version']).status === 0;

describe.skipIf(!replayable)(
  'image-build-failure-issue script behavior',
  () => {
    // 【補足】runScript: 偽の gh（呼び出しを calls.log に記録し、issue list ではフィクスチャの JSON を、
    // issue view では Issue 本文を返し、--body-file で渡された本文を captured-body.md に保存する）を
    // PATH の先頭に置いて image-build-failure-issue.sh を実行し、終了コード・標準出力・gh 呼び出し履歴・
    // 書き込まれた Issue 本文を返す。eventName/tagName/inputVersion でワークフローのイベントを、
    // issues で既存の Open Issue 一覧を模倣する。
    const runScript = ({
      eventName,
      tagName = '',
      inputVersion = '',
      issues,
      env = {},
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'image-failure-issue-'));
      const callsLog = join(dir, 'calls.log');
      const bodyCapture = join(dir, 'captured-body.md');
      // Not open-issues.json: the script redirects `gh issue list` into
      // ${RUNNER_TEMP}/open-issues.json, which would truncate this fixture.
      //
      // 日本語
      // open-issues.json という名前にしない: スクリプトは `gh issue list` の結果を
      // ${RUNNER_TEMP}/open-issues.json にリダイレクトするので、同名だとこのフィクスチャが空に上書きされてしまう。
      const fixture = join(dir, 'fixture-issues.json');
      writeFileSync(fixture, JSON.stringify(issues));
      // The recurrence path fetches the tracked issue's body through
      // `gh issue view <number>`; serve it from a per-issue fixture file.
      //
      // 日本語
      // 再発（recurrence）時の処理では、追跡中の Issue の本文を `gh issue view <number>` で取得する。
      // それに応えるため、Issue ごとのフィクスチャファイルから本文を返す。
      for (const issue of issues) {
        writeFileSync(
          join(dir, `issue-${issue.number}.body`),
          issue.body ?? '',
        );
      }
      writeFileSync(
        join(dir, 'gh'),
        [
          '#!/bin/bash',
          'echo "gh $*" >> "' + callsLog + '"',
          'prev=""',
          'for arg in "$@"; do',
          '  if [[ "$prev" == "--body-file" ]]; then cp "$arg" "' +
            bodyCapture +
            '"; fi',
          '  prev="$arg"',
          'done',
          'case "$1 $2" in',
          '  "issue list")',
          // 【補足】STUB_LIST_FAILS が設定されていれば、issue list を HTTP 502 で失敗させる（API 障害の模倣）。
          '    if [[ -n "${STUB_LIST_FAILS:-}" ]]; then',
          '      echo "gh: HTTP 502 (api.github.com)" >&2',
          '      exit 1',
          '    fi',
          '    cat "' + fixture + '" ;;',
          '  "issue view") cat "' + dir + '/issue-$3.body" ;;',
          'esac',
          'exit 0',
          '',
        ].join('\n'),
      );
      chmodSync(join(dir, 'gh'), 0o755);
      const result = spawnSync(
        'bash',
        ['.github/scripts/image-build-failure-issue.sh'],
        {
          encoding: 'utf8',
          env: {
            PATH: dir + ':' + (process.env.PATH ?? ''),
            REPO: 'QwenLM/qwen-code',
            EVENT_NAME: eventName,
            TAG_NAME: tagName,
            INPUT_VERSION: inputVersion,
            DEDUP_LABEL: 'scope/ci-cd',
            RUN_URL:
              'https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
            RUNNER_TEMP: dir,
            ...env,
          },
        },
      );
      return {
        status: result.status,
        out: result.stdout,
        calls: existsSync(callsLog) ? readFileSync(callsLog, 'utf8') : '',
        body: existsSync(bodyCapture) ? readFileSync(bodyCapture, 'utf8') : '',
      };
    };

    // 【補足】自分が起票した Issue（#42）と、そのマーカーを本文中で引用しているだけの新しい Issue（#99）が
    // あるとき、正しく #42 を選んで編集すること。
    it('picks the tracked issue over a newer one quoting its marker', () => {
      // The shared lookup lists newest-first and matches the marker as a
      // substring, so an issue *about* this reporter would otherwise outrank
      // the one it opened — and this caller REWRITES the selected issue's
      // body, so a hijack mangles an unrelated issue.
      //
      // 日本語
      // 共有の検索処理は新しい順に一覧を取得し、マーカーを部分文字列として照合する。そのため、この報告処理
      // 「について」書かれた Issue が、本来この処理が起票した Issue より上位に来てしまいうる。しかもこの
      // 呼び出し側は選んだ Issue の本文を「書き換える」ので、乗っ取りが起きると無関係な Issue が壊される。
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 99,
            title: 'the image-build reporter files a marker',
            body: 'it writes <!-- image-build-failure:1.2.3 --> into the body',
          },
          {
            number: 42,
            title:
              'Sandbox image for 1.2.3 not published: release build job failed',
            body:
              '<!-- image-build-failure:1.2.3 -->\n' +
              '\n' +
              '## Failed runs\n' +
              '\n' +
              '<!-- image-build-failure-occurrences -->\n',
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.calls).not.toContain('issue edit 99');
    });

    // 【補足】重複チェック用の検索自体が失敗しても、Issue の起票はあきらめないこと。
    it('files anyway when the dedup lookup itself fails', () => {
      // `set -e` aborts on a failing command substitution feeding an
      // assignment, so an unguarded lookup would kill the reporter before it
      // files anything — the silence this job exists to break.
      //
      // 日本語
      // `set -e` は、代入に渡されるコマンド置換が失敗すると処理を中断する。そのため検索をガードしないと、
      // 報告処理が何も起票する前に終了してしまう。これはまさに、このジョブが打ち破るために存在する「沈黙」である。
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [],
        env: { STUB_LIST_FAILS: '1' },
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('issue create');
    });

    // 【補足】同じバージョンの失敗が再発したら、新しい Issue を作らずに既存 Issue の
    // 「Failed runs」一覧に今回の実行 URL を追記すること。
    it('records the recurrence on the existing issue instead of creating', () => {
      const previousRun =
        'https://github.com/QwenLM/qwen-code/actions/runs/32580000000';
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 42,
            title:
              'Sandbox image for 1.2.3 not published: release build job failed',
            body:
              '<!-- image-build-failure:1.2.3 -->\n' +
              '\n' +
              'The release build job for `1.2.3` failed before the image could be published.\n' +
              '\n' +
              '## Failed runs\n' +
              '\n' +
              '<!-- image-build-failure-occurrences -->\n' +
              `- ${previousRun}\n`,
          },
          { number: 43, title: 'unrelated', body: 'no marker here' },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.calls).not.toContain('issue create');
      // The dedup lookup must stay open-only: with `--state all` a closed
      // marker issue (image recovered) matches the next failure and the
      // script edits the CLOSED issue instead of opening a fresh alert —
      // the silent-failure mode this PR exists to prevent. Only the list
      // call carries this substring.
      //
      // 日本語
      // 重複検索は Open の Issue だけを対象にし続けなければならない: `--state all` にすると、Close 済みの
      // マーカー付き Issue（イメージが復旧したもの）が次の失敗に一致し、新しい警告を起票する代わりに
      // Close 済みの Issue を編集してしまう。これはこの PR が防ぐために存在する「黙った失敗」の状態そのもの。
      // この部分文字列を含むのは list の呼び出しだけ。
      expect(result.calls).toContain('--state open');
      // The lookup side of the dedup contract: the list call filters on the
      // same label the create call applies. Without the filter the lookup
      // scans the newest 200 of ALL open issues; an older marker issue can
      // fall out of that window and the script files a duplicate.
      //
      // 日本語
      // 重複防止の契約のうち検索側: list の呼び出しは、create の呼び出しが付けるのと同じラベルで絞り込む。
      // 絞り込みがないと検索は「すべての Open Issue」の新しい 200 件を走査することになり、古いマーカー付き
      // Issue がその範囲から外れて、スクリプトが重複 Issue を起票してしまう。
      expect(result.calls).toContain(
        'issue list --repo QwenLM/qwen-code --state open --label scope/ci-cd',
      );
      expect(result.body).toContain('<!-- image-build-failure:1.2.3 -->');
      // The new run is appended to the recorded list, newest first, instead
      // of replacing it — the previous run URL must survive.
      //
      // 日本語
      // 新しい実行 URL は、記録済み一覧を置き換えるのではなく、新しい順で先頭に追加される。
      // 以前の実行 URL も残っていなければならない。
      expect(result.body).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
      );
      expect(result.body).toContain(`- ${previousRun}`);
      expect(result.body.indexOf('32580293377')).toBeLessThan(
        result.body.indexOf('32580000000'),
      );
    });

    // 【補足】人が Issue 本文に書き足した注記（「再公開しないこと」など）は、再発時の更新でも消さないこと。
    it('keeps hand-written annotations on recurrence instead of wiping them', () => {
      const annotation =
        'Do not republish — the npm package is broken, tracked in #9999.';
      const previousRun =
        'https://github.com/QwenLM/qwen-code/actions/runs/32580000000';
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 42,
            title:
              'Sandbox image for 1.2.3 not published: release build job failed',
            body:
              '<!-- image-build-failure:1.2.3 -->\n' +
              '\n' +
              'The release build job for `1.2.3` failed before the image could be published.\n' +
              '\n' +
              '## Failed runs\n' +
              '\n' +
              '<!-- image-build-failure-occurrences -->\n' +
              `- ${previousRun}\n` +
              '\n' +
              `${annotation}\n`,
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.body).toContain(annotation);
      expect(result.body).toContain(`- ${previousRun}`);
      expect(result.body).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
      );
    });

    // 【補足】実行一覧ブロック（Failed runs）が導入される前の古い形式の本文でも、手書きのメモを残したまま
    // 実行 URL を追加できること。
    it('keeps hand-written notes when the existing body predates the run block', () => {
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 42,
            title:
              'Sandbox image for 1.2.3 not published: release build job failed',
            body: '<!-- image-build-failure:1.2.3 -->\n\nHand-written note.',
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.calls).not.toContain('issue create');
      expect(result.body).toContain('Hand-written note.');
      expect(result.body).toContain('<!-- image-build-failure:1.2.3 -->');
      expect(result.body).toContain(
        'https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
      );
    });

    // 【補足】同じ実行（同じ run URL）が二重に記録されないこと（ジョブの再実行などで同じ URL が来る場合）。
    it('does not record the same run twice on a repeated failure', () => {
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 42,
            title:
              'Sandbox image for 1.2.3 not published: release build job failed',
            body:
              '<!-- image-build-failure:1.2.3 -->\n' +
              '\n' +
              '## Failed runs\n' +
              '\n' +
              '<!-- image-build-failure-occurrences -->\n' +
              '- https://github.com/QwenLM/qwen-code/actions/runs/32580293377\n',
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.body.match(/actions\/runs\/32580293377/g)).toHaveLength(1);
    });

    // 【補足】記録する実行 URL は新しい順に最大 10 件までに制限し、最も古いものから捨てること
    // （Issue 本文が際限なく伸びないようにするため）。
    it('caps the recorded runs at the newest ten', () => {
      // Ten existing runs (newest first, as the script maintains the block)
      // plus this one must drop the oldest and keep exactly ten.
      //
      // 日本語
      // 既存の 10 件の実行（スクリプトが維持しているとおり新しい順）に今回の 1 件を加えると、
      // 最も古いものが捨てられ、ちょうど 10 件が残らなければならない。
      const runs = Array.from(
        { length: 10 },
        (_, i) =>
          `- https://github.com/QwenLM/qwen-code/actions/runs/3258000000${
            9 - i
          }`,
      );
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 42,
            body:
              '<!-- image-build-failure:1.2.3 -->\n' +
              '\n' +
              '## Failed runs\n' +
              '\n' +
              '<!-- image-build-failure-occurrences -->\n' +
              runs.join('\n') +
              '\n',
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      const bullets =
        result.body.match(
          /^- https:\/\/github\.com\/QwenLM\/qwen-code\/actions\/runs\/\d+$/gm,
        ) ?? [];
      expect(bullets).toHaveLength(10);
      expect(result.body).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
      );
      expect(result.body).not.toContain('32580000000');
      expect(result.body.indexOf('32580293377')).toBeLessThan(
        result.body.indexOf('32580000009'),
      );
    });

    // 【補足】人の編集で見出し「## Failed runs」だけが取り残された本文でも、見出しが重複しないこと。
    it('emits the run-block heading exactly once after a stranded one', () => {
      // A human edit deleted the occurrences marker line and every bullet,
      // leaving the head ending on a stranded '## Failed runs' that the
      // rebuilt block must absorb, not duplicate.
      //
      // 日本語
      // 人の編集で occurrences マーカーの行とすべての箇条書きが削除され、先頭部分が取り残された
      // '## Failed runs' で終わっている。再構築したブロックはこの見出しを重複させず、吸収しなければならない。
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 42,
            body:
              '<!-- image-build-failure:1.2.3 -->\n' +
              '\n' +
              'The release build job for `1.2.3` failed before the image could be published.\n' +
              '\n' +
              '## Failed runs\n',
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.body.match(/## Failed runs/g)).toHaveLength(1);
      expect(result.body).toContain('<!-- image-build-failure-occurrences -->');
      expect(result.body).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
      );
    });

    // 【補足】重複防止マーカーが本文の先頭部分ではなく末尾側の行にしか残っていない場合でも、
    // 再構築後の本文にマーカーが残ること。
    it('keeps the dedup marker when it survives only outside the head prose', () => {
      // The marker can sit on a line the split re-emits with the tail; the
      // rebuilt body must still carry it or the next failure files a
      // duplicate and orphans the tracked issue.
      //
      // 日本語
      // マーカーは、分割処理が末尾部分（tail）と一緒に再出力する行に置かれていることがある。再構築した
      // 本文がマーカーを含まないと、次の失敗で重複 Issue が起票され、追跡中の Issue が置き去りになる。
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 42,
            body:
              'The release build job for `1.2.3` failed before the image could be published.\n' +
              '\n' +
              '## Failed runs\n' +
              '\n' +
              '<!-- image-build-failure-occurrences -->\n' +
              '- https://github.com/QwenLM/qwen-code/actions/runs/32580000000 <!-- image-build-failure:1.2.3 -->\n',
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.calls).not.toContain('issue create');
      expect(result.body).toContain('<!-- image-build-failure:1.2.3 -->');
      expect(result.body).toContain('The release build job for `1.2.3` failed');
      expect(result.body).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
      );
    });

    // 【補足】本文が occurrences マーカーから始まる（説明文がない）場合も、説明文を復元すること。
    it('restores the narrative when the body starts at the occurrences marker', () => {
      // Nothing above the marker: the empty head falls back to the generated
      // prose, so the narrative is never lost. The pre-existing marker below
      // the block is re-emitted with the tail, so two copies are expected.
      //
      // 日本語
      // マーカーより上に何もない: 空の先頭部分は生成済みの説明文にフォールバックするので、説明が失われる
      // ことはない。ブロックの下にある既存のマーカーは末尾部分と一緒に再出力されるので、
      // マーカーは 2 つ存在するのが期待どおり。
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 42,
            body:
              '<!-- image-build-failure-occurrences -->\n' +
              '- https://github.com/QwenLM/qwen-code/actions/runs/32580000000\n' +
              '<!-- image-build-failure:1.2.3 -->\n',
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.body).toContain('The release build job for `1.2.3` failed');
      expect(result.body).toContain('<!-- image-build-failure:1.2.3 -->');
      expect(result.body).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580000000',
      );
      expect(result.body).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
      );
    });

    // 【補足】先頭部分が正規化（不要な見出しの除去）の結果として空になる場合も、説明文を復元すること。
    it('restores the narrative when the head normalizes down to nothing', () => {
      // Only a stranded heading above the marker: the normalization strip
      // empties the head AFTER the initial readability check, so the prose
      // fallback must run again after the strip.
      //
      // 日本語
      // マーカーの上に取り残された見出ししかない: 正規化による除去は最初の可読性チェックの「後」で
      // 先頭部分を空にするので、説明文へのフォールバックは除去の後にもう一度実行しなければならない。
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 42,
            body:
              '## Failed runs\n' +
              '\n' +
              '<!-- image-build-failure-occurrences -->\n' +
              '- https://github.com/QwenLM/qwen-code/actions/runs/32580000000\n' +
              '\n' +
              '<!-- image-build-failure:1.2.3 -->\n',
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.body).toContain('The release build job for `1.2.3` failed');
      expect(result.body).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580000000',
      );
      expect(result.body).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
      );
    });

    // 【補足】人が書いた注記が箇条書き（"- " 始まり）の形をしていても、機械が管理する実行一覧と
    // 取り違えないこと。
    it('keeps a bullet-shaped annotation out of the recorded runs', () => {
      const annotation =
        '- do not republish — the npm package is broken, tracked in #9999.';
      const firstRun =
        'https://github.com/QwenLM/qwen-code/actions/runs/32580000000';
      const secondRun =
        'https://github.com/QwenLM/qwen-code/actions/runs/32580000001';
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '1.2.3',
        issues: [
          {
            number: 42,
            body:
              '<!-- image-build-failure:1.2.3 -->\n' +
              '\n' +
              '## Failed runs\n' +
              '\n' +
              '<!-- image-build-failure-occurrences -->\n' +
              `- ${firstRun}\n` +
              `${annotation}\n` +
              `- ${secondRun}\n`,
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.body).toContain(annotation);
      expect(result.body).toContain(`- ${secondRun}`);
      // The annotation is human prose, not a recorded run: it must not be
      // reordered into the machine block or counted against the run cap.
      //
      // 日本語
      // この注記は人が書いた文章であり、記録された実行ではない: 機械管理のブロックに並べ替えられたり、
      // 実行件数の上限にカウントされたりしてはならない。
      const block = result.body.split(
        '<!-- image-build-failure-occurrences -->',
      )[1];
      expect(block).toContain(`- ${firstRun}`);
      expect(block).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
      );
      expect(block).not.toContain('do not republish');
    });

    // 【補足】そのバージョンのマーカーを持つ Open Issue が無ければ、新しい Issue を起票すること
    // （別バージョン 1.2.3 の Issue を誤って更新しない）。
    it('creates a new issue when no open issue carries the version marker', () => {
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '4.5.6',
        issues: [
          {
            number: 42,
            title:
              'Sandbox image for 1.2.3 not published: release build job failed',
            body: '<!-- image-build-failure:1.2.3 -->',
          },
        ],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue create');
      expect(result.calls).not.toContain('issue edit');
      // The dedup lookup filters on DEDUP_LABEL, so the create call must
      // apply it or every later lookup finds nothing and files duplicates.
      // Scoped to the create line: the list call carries the label too.
      //
      // 日本語
      // 重複検索は DEDUP_LABEL で絞り込むので、create の呼び出しでもそのラベルを付けなければならない。
      // そうしないと以降の検索で何も見つからず、重複 Issue が起票され続ける。list の呼び出しにもラベルが
      // 含まれるので、検査は create の行だけに絞っている。
      const createCall = result.calls
        .split('\n')
        .find((call) => call.startsWith('gh issue create'));
      expect(createCall).toContain('--label scope/ci-cd');
      expect(result.calls).toContain(
        'Sandbox image for 4.5.6 not published: release build job failed',
      );
      expect(result.body).toContain('<!-- image-build-failure:4.5.6 -->');
      expect(result.body).toContain('## Failed runs');
      expect(result.body).toContain('<!-- image-build-failure-occurrences -->');
      expect(result.body).toContain(
        '- https://github.com/QwenLM/qwen-code/actions/runs/32580293377',
      );
    });

    // 【補足】タグ push（v1.2.3）と手動実行（1.2.3）のどちらから来ても、同じマーカーに正規化されること。
    it('matches a v-prefixed tag push against the versioned marker', () => {
      // Tag pushes name the version through the tag; dispatches through the
      // input. Both must normalize to the same marker or the second event
      // files a duplicate issue that can never be deduped.
      //
      // 日本語
      // タグ push はタグ名でバージョンを示し、手動実行は入力値で示す。両者が同じマーカーに正規化されないと、
      // 2 回目のイベントが決して重複判定されない別の Issue を起票してしまう。
      const result = runScript({
        eventName: 'push',
        tagName: 'v1.2.3',
        issues: [{ number: 42, body: '<!-- image-build-failure:1.2.3 -->' }],
      });
      expect(result.status).toBe(0);
      expect(result.calls).toContain('gh issue edit 42');
      expect(result.calls).not.toContain('issue create');
    });

    // 【補足】バージョンが決まらない場合は、Issue を起票せずにエラー（exit 1 と ::error:: 注釈）で止めること。
    it('hard-fails instead of filing when no version resolves', () => {
      const result = runScript({
        eventName: 'workflow_dispatch',
        inputVersion: '',
        issues: [],
      });
      expect(result.status).toBe(1);
      expect(result.out).toContain('::error::');
      expect(result.calls).not.toContain('issue create');
      expect(result.calls).not.toContain('issue edit');
    });
  },
);

// Replay the proxy probe under a recording curl stub. The decision is
// fail-closed: anything short of a reachable registry through a usable
// local proxy must emit NOTHING, because an injected-but-dead proxy breaks
// the hosted/HK builds that work today (#16039/#16162). Text pins cannot
// see that contract; the replay can. POSIX paths and an extensionless curl
// stub keep this off the Windows lane, same as the gh-stub replay above.
//
// 日本語
// プロキシ検出スクリプトを、呼び出しを記録する curl スタブの下で再生する。判定はフェイルクローズ:
// 使えるローカルプロキシ経由でレジストリに到達できたと確認できない限り、何も出力してはならない。
// 注入されたプロキシが死んでいると、今動いている GitHub ホスト/香港のビルドを壊してしまうため
// （#16039/#16162）。テキストの固定ではこの契約を確認できないが、再生なら確認できる。POSIX パスと
// 拡張子なしの curl スタブが必要なので、上の gh スタブの再生と同様に Windows レーンでは実行しない。
// 【補足】テスト対象は .github/scripts/buildkitd-proxy-opts.sh。プロキシ設定ファイル（proxy.env）を読み、
// curl でレジストリ（registry-1.docker.io）に到達できたら buildx の driver-opts 行を標準出力に出す。
describe.skipIf(process.platform === 'win32')(
  'buildkitd-proxy-opts script behavior',
  () => {
    // 【補足】runProbe: proxyEnv でプロキシ設定ファイルの中身（undefined ならファイル無し）を、
    // curlCode/curlExit で偽 curl が返す HTTP ステータスと終了コードを、noCurl で curl が存在しない環境を
    // 模倣してスクリプトを実行する。戻り値の argv は偽 curl が受け取った引数を 1 トークンずつ並べた配列。
    const runProbe = ({
      proxyEnv,
      curlCode = '401',
      curlExit = 0,
      noCurl = false,
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'buildkitd-proxy-'));
      const callsLog = join(dir, 'curl-calls.log');
      if (!noCurl) {
        writeFileSync(
          join(dir, 'curl'),
          [
            '#!/bin/bash',
            // One token per NUL: `$*` joins argv with single spaces, which
            // hides a deleted empty argument (`--noproxy ''`) from every
            // assertion written against the joined line.
            //
            // 日本語
            // NUL 区切りで 1 トークンずつ記録する: `$*` は引数を半角スペース 1 つで連結するので、削除された
            // 空の引数（`--noproxy ''`）が、連結後の行に対して書かれたどの検証からも見えなくなってしまう。
            'printf "%s\\0" "$@" >> "' + callsLog + '"',
            `printf '%s' '${curlCode}'`,
            `exit ${curlExit}`,
            '',
          ].join('\n'),
        );
        chmodSync(join(dir, 'curl'), 0o755);
      } else {
        // A PATH carrying the script's other tools but no curl: the
        // curl-absent branch must fail closed, not crash under set -e.
        //
        // 日本語
        // スクリプトが使う他のツールはあるが curl だけが無い PATH: curl が無い場合の分岐は、
        // set -e で異常終了するのではなく、フェイルクローズで（何も出力せずに）終わらなければならない。
        // 【補足】which で見つけた bash/sed/head/cat へのシンボリックリンクだけを置いたディレクトリを PATH にする。
        for (const tool of ['bash', 'sed', 'head', 'cat']) {
          const located = spawnSync('which', [tool], {
            encoding: 'utf8',
          }).stdout.trim();
          symlinkSync(located, join(dir, tool));
        }
      }
      const envFile = join(dir, 'proxy.env');
      if (proxyEnv !== undefined) writeFileSync(envFile, proxyEnv);
      const result = spawnSync(
        'bash',
        ['.github/scripts/buildkitd-proxy-opts.sh'],
        {
          encoding: 'utf8',
          env: {
            PATH: noCurl ? dir : dir + ':' + (process.env.PATH ?? ''),
            QWEN_PROXY_ENV_FILE: envFile,
          },
        },
      );
      const calls = existsSync(callsLog) ? readFileSync(callsLog, 'utf8') : '';
      return {
        status: result.status,
        out: result.stdout,
        err: result.stderr,
        // Raw NUL-separated log, kept as a string so the "no probe ran"
        // cases can still assert ''.
        //
        // 日本語
        // NUL 区切りの生ログ。「検出処理が実行されなかった」ケースでも '' と比較できるよう、文字列のまま保持する。
        calls,
        // One token per entry: an empty argument survives the round trip, so
        // deleting the `''` value of `--noproxy` cannot pass unnoticed.
        //
        // 日本語
        // 1 要素につき 1 トークン: 空の引数も往復で失われないので、`--noproxy` の値 `''` が削除されても見逃さない。
        argv: calls === '' ? [] : calls.split('\0').slice(0, -1),
      };
    };

    // 【補足】正常系: プロキシ経由でレジストリに到達できた（401 = 認証要求の応答が返った = 到達できている）とき、
    // ホストネットワークを使う設定とプロキシの環境変数を driver-opts として出力すること。
    it('emits host-network proxy opts when the probe reaches the registry', () => {
      const result = runProbe({
        proxyEnv:
          'http_proxy=http://127.0.0.1:7890\nhttps_proxy=http://127.0.0.1:7890\n',
      });
      expect(result.status).toBe(0);
      // network=host is load-bearing: on the default bridge the injected
      // 127.0.0.1:7890 would point at the container's own loopback, not the
      // host proxy. Both spellings of each variable ride along because
      // resolvers disagree about which case they read. No NO_PROXY line:
      // buildx CSV-parses driver-opts and rejects comma lists both unquoted
      // and value-quoted (both verified live); buildkitd only dials
      // external registries, so the exclusion list buys nothing.
      //
      // 日本語
      // network=host は重要な役割を担う: デフォルトのブリッジネットワークでは、注入した 127.0.0.1:7890 が
      // ホストのプロキシではなくコンテナ自身のループバックを指してしまう。各変数は大文字・小文字の両方の
      // 表記で渡す（どちらを読むかはリゾルバーによって異なるため）。NO_PROXY の行は出さない: buildx は
      // driver-opts を CSV として解析し、カンマ区切りのリストはクォート無しでも値をクォートしても拒否する
      // （どちらも実環境で確認済み）。buildkitd は外部レジストリにしか接続しないので、除外リストを持っても
      // 得るものがない。
      expect(result.out).toBe(
        [
          'network=host',
          'env.HTTP_PROXY=http://127.0.0.1:7890',
          'env.HTTPS_PROXY=http://127.0.0.1:7890',
          'env.http_proxy=http://127.0.0.1:7890',
          'env.https_proxy=http://127.0.0.1:7890',
          '',
        ].join('\n'),
      );
      // Exact argv, token by token. The probe must aim at the exact endpoint
      // whose poisoned resolution caused the incident, through the exact
      // proxy it will inject, and `--noproxy ''` must stay adjacent to `-x`:
      // an inherited NO_PROXY/no_proxy matching the registry would make curl
      // dial direct while still printing 401, so a dead proxy would pass.
      // `-o /dev/null` and `--max-time 5` are held here for the same reason:
      // deleting either lets a chatty or hung probe report a healthy code.
      // The empty string also proves the log kept argv shape instead of
      // `$*`-joining that value away.
      //
      // 日本語
      // 引数（argv）をトークン単位で完全一致させる。検出処理は、事故の原因になった汚染された名前解決を
      // 起こしたまさにそのエンドポイントに、注入するのと同じプロキシを経由して接続しなければならない。
      // また `--noproxy ''` は `-x` の隣に置き続ける必要がある: 継承された NO_PROXY/no_proxy がレジストリに
      // 一致すると、curl は直接接続しつつ 401 を出力するので、死んだプロキシでも合格してしまう。
      // `-o /dev/null` と `--max-time 5` も同じ理由で固定している: どちらかを消すと、余計な出力をする検出や
      // ハングした検出が正常なステータスコードを報告しうる。空文字列の要素は、ログが `$*` で値を連結して
      // 消してしまわず、argv の形を保っていることの証明にもなる。
      expect(result.argv).toEqual([
        '-s',
        '-o',
        '/dev/null',
        '--max-time',
        '5',
        '--noproxy',
        '',
        '-x',
        'http://127.0.0.1:7890',
        '-w',
        '%{http_code}',
        'https://registry-1.docker.io/v2/',
      ]);
      // The measurement reaches the step log, or the next broken build is
      // another manual SSH investigation (#16218 precedent).
      //
      // 日本語
      // 計測結果はステップのログに残す。そうしないと、次にビルドが壊れたときにまた手作業で SSH して
      // 調査することになる（#16218 の前例）。
      expect(result.err).toContain('buildkitd proxy:');
      expect(result.err).toContain('401');
    });

    // 【補足】上書き用の環境変数 QWEN_PROXY_ENV_FILE が無い場合は、本番のフリート管理ファイル
    // （/etc/qwen-proxy-client/proxy.env）を既定値として使うことを、ソースの文字列で確認する。
    it('keeps the fleet path as the default when the override is absent', () => {
      // Every replay above injects QWEN_PROXY_ENV_FILE, so nothing read the
      // production default. It cannot be replayed: the fleet manages that
      // absolute path and a self-hosted host may legitimately have it, so a
      // replay asserting "missing" would misread such a host as a defect.
      // The literal is therefore the deterministic half — the override stays
      // optional and points at the fleet file when unset.
      //
      // 日本語
      // 上の再生テストはすべて QWEN_PROXY_ENV_FILE を注入しているので、本番の既定値を読んだものは無い。
      // しかし既定値は再生できない: その絶対パスはフリートが管理しており、セルフホストのホストには正当に
      // 存在しうるので、「存在しない」ことを前提とした再生ではそのようなホストを欠陥と誤判定してしまう。
      // そのため文字列リテラルの確認が決定的な半分を担う — 上書きは任意のままで、未設定時はフリートの
      // ファイルを指す。
      const source = readFileSync(
        '.github/scripts/buildkitd-proxy-opts.sh',
        'utf8',
      );
      expect(source).toContain(
        'PROXY_ENV_FILE="${QWEN_PROXY_ENV_FILE:-/etc/qwen-proxy-client/proxy.env}"',
      );
    });

    // 【補足】401 だけでなく 200 の応答でも到達できたとみなすこと。
    it('accepts a 200 probe answer as well', () => {
      const result = runProbe({
        proxyEnv: 'https_proxy=http://127.0.0.1:7890\n',
        curlCode: '200',
      });
      expect(result.status).toBe(0);
      expect(result.out).toContain('network=host');
    });

    // 【補足】以下は「何も出力しない（直接接続のまま）」が正解になるケース群。
    // プロキシ設定ファイルが無ければ curl も呼ばずに何も出力しないこと。
    it('stays silent when the marker file does not exist', () => {
      // Hosted runners and the HK pool: no proxy configured, direct egress
      // is clean. Emitting opts here would break them.
      //
      // 日本語
      // GitHub ホストのランナーと香港プール: プロキシは設定されておらず、直接の外向き通信は正常。
      // ここで設定を出力すると、それらを壊してしまう。
      const result = runProbe({ proxyEnv: undefined });
      expect(result.status).toBe(0);
      expect(result.out).toBe('');
      expect(result.calls).toBe('');
    });

    // 【補足】curl がタイムアウト（exit 28、コード 000）した場合は何も出力しないこと。
    it('stays silent when the proxy cannot reach the registry', () => {
      // A configured-but-broken proxy must not capture buildkitd: fail
      // closed to the default direct route (the pre-fix behavior), not
      // into a dead proxy.
      //
      // 日本語
      // 設定されているが壊れているプロキシが buildkitd を乗っ取ってはならない: 死んだプロキシへではなく、
      // 既定の直接経路（修正前の動作）に倒してフェイルクローズする。
      const result = runProbe({
        proxyEnv: 'https_proxy=http://127.0.0.1:7890\n',
        curlCode: '000',
        curlExit: 28,
      });
      expect(result.status).toBe(0);
      expect(result.out).toBe('');
      expect(result.err).toContain('buildkitd proxy: none');
    });

    // 【補足】5xx（例: 502 Bad Gateway）が返った場合も使えないプロキシとみなすこと。
    it('stays silent on a 5xx probe answer', () => {
      // A proxy that answers but cannot carry registry traffic is no
      // better than a dead one for this decision.
      //
      // 日本語
      // 応答はするがレジストリへの通信を中継できないプロキシは、この判定においては死んだプロキシと変わらない。
      const result = runProbe({
        proxyEnv: 'https_proxy=http://127.0.0.1:7890\n',
        curlCode: '502',
      });
      expect(result.status).toBe(0);
      expect(result.out).toBe('');
      expect(result.err).toContain('502');
    });

    // 【補足】curl が無い環境でも異常終了せず、"curl unavailable" をログに出して何も出力しないこと。
    it('stays silent when curl is unavailable', () => {
      const result = runProbe({
        proxyEnv: 'https_proxy=http://127.0.0.1:7890\n',
        noCurl: true,
      });
      expect(result.status).toBe(0);
      expect(result.out).toBe('');
      expect(result.err).toContain('curl unavailable');
    });

    // 【補足】https_proxy（小文字）の値が無ければ（大文字の HTTP_PROXY だけでは）検出を行わないこと。
    it('stays silent when the file has no usable https_proxy value', () => {
      const result = runProbe({
        proxyEnv: 'HTTP_PROXY=http://127.0.0.1:7890\n',
      });
      expect(result.status).toBe(0);
      expect(result.out).toBe('');
      expect(result.calls).toBe('');
    });

    // 【補足】空白を含む値（"... env.evil=1"）で追加の driver-opts を注入されないこと。
    it('rejects a value that could inject extra driver opts', () => {
      // The value lands verbatim in driver-opts lines; whitespace or a
      // non-URL shape must disqualify it instead of emitting more options.
      //
      // 日本語
      // この値はそのまま driver-opts の行に入る。空白や URL でない形の値は、追加のオプションを出力するの
      // ではなく、不適格として扱わなければならない。
      const result = runProbe({
        proxyEnv: 'https_proxy=http://127.0.0.1:7890 env.evil=1\n',
      });
      expect(result.status).toBe(0);
      expect(result.out).toBe('');
      expect(result.calls).toBe('');
    });

    // 【補足】カンマを含む値で CSV 分割による設定注入をされないこと。
    it('rejects a comma that would CSV-split the emitted opt', () => {
      // buildx parses each driver-opt as CSV. A comma riding in the URL
      // userinfo still probes fine (the host is after the @), but the
      // emitted env line would split into an injected env.EVIL opt plus a
      // truncated proxy value — so the validator must exclude commas.
      //
      // 日本語
      // buildx は各 driver-opt を CSV として解析する。URL のユーザー情報部分に紛れたカンマは、検出としては
      // 問題なく通る（ホストは @ の後ろにあるため）。しかし出力される env 行は、注入された env.EVIL オプションと
      // 切り詰められたプロキシ値に分割されてしまう。そのため検証処理はカンマを除外しなければならない。
      const result = runProbe({
        proxyEnv: 'https_proxy=http://u,env.EVIL=1@127.0.0.1:7890\n',
      });
      expect(result.status).toBe(0);
      expect(result.out).toBe('');
      expect(result.calls).toBe('');
    });

    // 【補足】ダブルクォートを含む値も拒否すること。
    it('rejects a double quote that would break CSV parsing', () => {
      // A bare quote in the value makes buildx's CSV reader error out and
      // fails builder creation; disqualify it at the probe instead.
      //
      // 日本語
      // 値に裸のクォートがあると buildx の CSV リーダーがエラーになり、ビルダーの作成に失敗する。
      // 検出の段階で不適格にしておく。
      const result = runProbe({
        proxyEnv: 'https_proxy=http://127.0.0.1:7890"\n',
      });
      expect(result.status).toBe(0);
      expect(result.out).toBe('');
      expect(result.calls).toBe('');
    });
  },
);
