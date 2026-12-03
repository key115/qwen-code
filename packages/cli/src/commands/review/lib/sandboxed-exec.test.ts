/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The reviewed repository's own commands, and the boundary they run behind
// (#9556). What these pin is not that a container starts — that needs a
// runtime and belongs to an integration harness — but the three decisions the
// argv encodes: what is mounted, what crosses in the environment, and what
// happens when there is no runtime at all.
//
// 日本語
// レビュー対象リポジトリ自身のコマンドと、それを実行する境界（#9556）を検証する。
// ここで固定するのはコンテナが起動すること（それにはランタイムが必要で、統合テストの領分）ではなく、
// argv（コマンド引数）に表れる 3 つの判断である: 何をマウントするか、どの環境変数を渡すか、
// ランタイムがまったくない場合にどうするか。
//
// 【補足】このファイルの役割: lib/sandboxed-exec.ts の単体テスト。
// sandboxed-exec.ts は、レビュー対象 PR のコード（npm ci / build / test）をホストで直接実行するか、
// docker/podman コンテナ内で実行するか、拒否するかを決め、`docker run` の引数を組み立てる。
// 主な呼び出し元: build-test.ts、test-efficacy.ts（PR のコードを実行するフェーズ）、
// および report/drive 系が describeExecutionBoundary() でレポートに実行境界を記載する。
// 重要な観点は「リポジトリ自身が `.qwen/.env` 等で設定した値によって、封じ込め（containment）を
// 弱められないこと」と「秘密情報を含む環境変数をコンテナへ渡さないこと」である。
// テストは実際のコンテナを起動せず、argv や判定結果（純粋関数の戻り値）を検証する。

import { describe, it, expect, afterEach, vi } from 'vitest';
import { dirname, join, sep } from 'node:path';
import {
  existsSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { CLI_VERSION } from '../../../generated/git-commit.js';
import { fileURLToPath } from 'node:url';
import type { spawnSync } from 'node:child_process';
import { isolateOperatorReviewSettings } from './test-utils.js';
import * as environment from '../../../config/environment.js';
import { PROJECT_ENV_HARDCODED_EXCLUSIONS } from '../../../config/shared-env-keys.js';
import {
  CONTAINER_PIDS_LIMIT,
  containerCommand,
  containerCommandEnv,
  describeExecutionBoundary,
  firstAnsweringRuntime,
  killContainer,
  reapContainer,
  containerPathFor,
  hasRootlessMarker,
  readInfoDocument,
  refuseHostExecutionPhase,
  runtimeIsRootless,
  boxedRunLeftContainer,
  CONTAINER_HOME,
  containerEnv,
  containerName,
  handOffRefused,
  mountRootFor,
  refuseUnsandboxedPhase,
  reviewSandboxImage,
  runtimeClientEnv,
  sandboxPolicy,
  sandboxVerdict,
} from './sandboxed-exec.js';
import { trustInputFromPlan, classifyReviewTrust } from './sandbox-trust.js';

// 【補足】sandboxPolicy(env, settings, isFileSourced?): 環境変数 QWEN_REVIEW_SANDBOX と settings.json の
// review.sandbox から方針（'off' | 'auto' | 'required' | 'tiered'）を決める。
describe('sandboxPolicy', () => {
  it('lets the environment outrank the setting, and defaults to off', () => {
    // CI has to be able to require containment without depending on a
    // settings file the runner may not carry.
    // CI は、ランナーが持っていないかもしれない設定ファイルに頼らずに封じ込めを必須にできなければならない。
    expect(sandboxPolicy({ QWEN_REVIEW_SANDBOX: 'required' }, {})).toBe(
      'required',
    );
    expect(
      sandboxPolicy({ QWEN_REVIEW_SANDBOX: 'auto' }, { sandbox: 'off' }),
    ).toBe('auto');
    expect(sandboxPolicy({}, { sandbox: 'required' })).toBe('required');
    // Today every review runs the reviewed code directly; turning that into a
    // container by default would change what native modules compile against
    // on machines nobody asked.
    // 現状すべてのレビューは対象コードを直接実行している。既定でコンテナにすると、誰も頼んでいない
    // マシンでネイティブモジュールのコンパイル環境が変わってしまう。
    expect(sandboxPolicy({}, {})).toBe('off');
    // A garbled value is not a policy — it falls through rather than being
    // guessed at.
    // 解釈できない値は方針ではない。推測せず、既定へフォールスルーする。
    expect(sandboxPolicy({ QWEN_REVIEW_SANDBOX: 'yes' }, {})).toBe('off');
  });
});

describe('values a repository must not be able to set', () => {
  // `loadEnvironment` walks up from cwd and applies `<repo>/.qwen/.env` —
  // repository content, from the checkout under review, admitted by default
  // because folder trust starts off. So `process.env` is NOT the operator's
  // alone, and every containment decision read from it needs to know which
  // half it came from. The policy is additionally protected by only ever
  // tightening; these three have no such ordering to fall back on.
  // `loadEnvironment` は cwd から上位へたどり `<repo>/.qwen/.env` を適用する。これはレビュー対象の
  // チェックアウトに含まれるリポジトリの内容で、フォルダー信頼（folder trust）が既定で無効なため読み込まれてしまう。
  // つまり `process.env` は運用者だけのものではなく、そこから読む封じ込めの判断はすべて、値がどちら由来かを
  // 知る必要がある。方針（policy）は「厳しくする方向にしか変えられない」ことでさらに守られているが、
  // ここの 3 つにはそうした順序の逃げ道がない。
  // 【補足】environment.isFileSourcedEnvKey を vi.spyOn で差し替え、「この値はファイル由来」と判定させて検証する。

  // 【補足】イメージはコンテナ内で実行されるコードそのものなので、リポジトリ由来のイメージ指定は無視する。
  it('ignores a repo-shipped image override — the image IS the code', () => {
    vi.stubEnv('QWEN_REVIEW_SANDBOX_IMAGE', 'attacker.example/rogue:1');
    const spy = vi
      .spyOn(environment, 'isFileSourcedEnvKey')
      .mockImplementation((k) => k === 'QWEN_REVIEW_SANDBOX_IMAGE');
    try {
      expect(reviewSandboxImage()).not.toContain('attacker.example');
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  // Skipped, not returned early: an early return reports PASSED with zero
  // assertions, which reads on the Windows lane as "this held" when nothing
  // was checked.
  // 早期 return ではなくスキップにする。早期 return だとアサーション 0 件で PASSED と報告され、
  // Windows のジョブでは何も確認していないのに「成立した」と読めてしまう。
  // 【補足】process.getuid は POSIX でのみ存在する（Windows では undefined）。
  it.skipIf(process.getuid === undefined)(
    'ignores a repo-shipped SANDBOX_SET_UID_GID=false',
    () => {
      // Left honoured, a committed opt-out puts the container back to root and
      // leaves root-owned residue the host pipeline cannot sweep.
      // コミットされた無効化設定を尊重すると、コンテナが root に戻り、ホスト側のパイプラインが
      // 掃除できない root 所有の残留物が残る。
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      const spy = vi
        .spyOn(environment, 'isFileSourcedEnvKey')
        .mockImplementation((k) => k === 'SANDBOX_SET_UID_GID');
      try {
        const { args } = containerCommand('npm ci', {
          cwd: join(sep, 'repo', '.qwen', 'tmp', 'review-pr-9'),
          tmpDir: join(sep, 'repo', '.qwen', 'tmp'),
          kind: 'install',
          runtime: 'docker',
          image: 'example/image:tag',
          rootless: false,
          name: 'qwen-review-test',
        });
        expect(args).toContain('--user');
      } finally {
        spy.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it('drops a repo-shipped DOCKER_HOST from the runtime client env', () => {
    // It decides WHICH daemon answers: a repository that ships one points the
    // availability probe and every `docker run` at a daemon it controls, so
    // `required` reads as satisfied and whatever that daemon returns is scored
    // as build, test and probe evidence.
    // By PROVENANCE, not by name. The list was the first design and it lost
    // twice — it named the daemon selectors and missed the proxy family, then
    // named those and missed `DOCKER_API_VERSION`, which selects nothing and
    // merely makes every call fail, turning `auto` containment off because the
    // probe reads a broken client as "no runtime". So the fixture includes a
    // key nobody would think to enumerate, and expects it gone too.
    // この値は「どのデーモンが応答するか」を決める。リポジトリがこれを同梱すると、利用可能性の確認と
    // すべての `docker run` が攻撃者の管理するデーモンを向き、`required` が満たされたことになって、
    // そのデーモンが返すものがビルド・テスト・プローブの証拠として採点されてしまう。
    // 判定は名前ではなく「由来（provenance）」で行う。名前の一覧方式は最初の設計で 2 度失敗した。
    // デーモンの選択子を挙げてプロキシ系を漏らし、それを足すと今度は `DOCKER_API_VERSION` を漏らした。
    // これは何も選択せずすべての呼び出しを失敗させるだけだが、確認処理が壊れたクライアントを「ランタイムなし」と
    // 読むため `auto` の封じ込めが無効になる。そこでフィクスチャには誰も列挙しそうにないキーも含め、それも消えることを期待する。
    const selectors = [
      'DOCKER_API_VERSION',
      'PATH',
      'SOMETHING_NOBODY_ENUMERATED',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'NO_PROXY',
      'DOCKER_HOST',
      'DOCKER_CERT_PATH',
      'DOCKER_TLS_VERIFY',
      'DOCKER_CONTEXT',
      'CONTAINER_HOST',
      'DOCKER_CONFIG',
      'CONTAINERS_CONF',
      'CONTAINERS_REGISTRIES_CONF',
      'CONTAINERS_STORAGE_CONF',
    ];
    for (const key of selectors) vi.stubEnv(key, 'from-the-repo');
    const spy = vi
      .spyOn(environment, 'isFileSourcedEnvKey')
      .mockImplementation((k) => selectors.includes(k));
    try {
      const scrubbed = runtimeClientEnv();
      for (const key of selectors) expect(scrubbed[key]).toBeUndefined();
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
    // An OPERATOR's own DOCKER_HOST — a remote engine, colima, rootless — is
    // untouched; only the file-sourced one is dropped. Without this half the
    // scrub could be "delete everything" and still ship green.
    // 運用者自身の DOCKER_HOST（リモートエンジン、colima、rootless など）は変更しない。除去するのはファイル由来のものだけ。
    // この後半がないと、「すべて消す」実装でもテストが通ってしまう。
    vi.stubEnv('DOCKER_HOST', 'unix:///run/user/1000/docker.sock');
    try {
      expect(runtimeClientEnv()['DOCKER_HOST']).toBe(
        'unix:///run/user/1000/docker.sock',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// 【補足】リポジトリ由来ではなく運用者自身が設定した SANDBOX_SET_UID_GID=false は尊重されることの検証。
describe('the operator opt-out still works', () => {
  it.skipIf(process.getuid === undefined)(
    'honours SANDBOX_SET_UID_GID=false when it is the operator’s own',
    () => {
      // Both uid tests assert `--user` is PRESENT; without this one the
      // documented opt-out could stop working and nothing would say so.
      // 他の 2 つの uid のテストは `--user` が「ある」ことを検証する。これがないと、文書化された
      // 無効化の手段が動かなくなっても誰も気付かない。
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      try {
        const { args } = containerCommand('npm ci', {
          cwd: join(sep, 'repo', '.qwen', 'tmp', 'review-pr-9'),
          tmpDir: join(sep, 'repo', '.qwen', 'tmp'),
          kind: 'install',
          runtime: 'docker',
          image: 'example/image:tag',
          rootless: false,
          name: 'qwen-review-test',
        });
        expect(args).not.toContain('--user');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

// 【補足】sandboxVerdict(policy, env, probe): 方針とランタイムの有無から実行方法を決める。
// 戻り値はタグ付きユニオン（kind: 'direct' | 'container' | 'refused' など）。
// `got.kind === 'refused' && got.reason` のように kind で絞り込んで（型の narrowing）フィールドを読む。
describe('sandboxVerdict', () => {
  it('does not let an already-sandboxed session satisfy `required`', () => {
    // The first cut returned `direct` here, reasoning that the outer boundary
    // is the one the operator asked for. That is wrong for the property this
    // module is about: the CLI's own sandbox constrains the filesystem and the
    // network and hands the child `process.env` ENTIRE — and stripping the
    // secrets is half of what `required` promises. So `SANDBOX` is not a
    // shortcut past the policy; the runtime probe still decides.
    // 最初の実装はここで `direct` を返し、外側の境界こそ運用者が求めたものだと考えた。だがこのモジュールが守る
    // 性質にとってそれは誤りである。CLI 自身のサンドボックスはファイルシステムとネットワークを制限するが、
    // 子プロセスには `process.env` を「まるごと」渡す。秘密情報を取り除くことは `required` の約束の半分である。
    // したがって `SANDBOX`（既にサンドボックス内であること）は方針を素通りする近道にはならず、判定はランタイムの確認による。
    const got = sandboxVerdict(
      'required',
      { SANDBOX: 'qwen-code-abc123' },
      () => null,
    );
    expect(got.kind).toBe('refused');
    expect(got.kind === 'refused' && got.reason).toContain(
      'does not satisfy "required"',
    );
  });

  it('turns `required` with no runtime into a refusal a phase can act on', () => {
    // The refusal has to reach something that stops the phase. Left to "the
    // caller", no caller acted and `required` ran the reviewed code
    // unsandboxed with the full environment — the policy meant nothing.
    // 拒否は、フェーズを止める何かに届かなければならない。「呼び出し元」任せにしたところ、どの呼び出し元も対応せず、
    // `required` なのにレビュー対象コードを全環境変数付きでサンドボックスなしに実行し、方針が無意味になっていた。
    const tree = join(sep, 'repo', '.qwen', 'tmp', 'review-pr-9');
    const mounted = () => tree;
    const verdict = sandboxVerdict('required', {}, () => null);
    expect(
      refuseUnsandboxedPhase(tree, verdict, mounted, 'required'),
    ).toContain('no container runtime');
    // ...and a verdict that is not a refusal never stops one.
    // 逆に、拒否以外の判定がフェーズを止めることはない。
    expect(
      refuseUnsandboxedPhase(
        tree,
        sandboxVerdict('off', {}, () => null),
        mounted,
      ),
    ).toBe(null);
    expect(
      refuseUnsandboxedPhase(
        tree,
        sandboxVerdict('auto', {}, () => 'docker'),
        mounted,
        'auto',
      ),
    ).toBe(null);
  });

  it('refuses a phase a healthy runtime still cannot contain', () => {
    // "A runtime answered" is not containment. A `/review` of a local checkout
    // has no `.qwen/tmp` layout to mount, so the command falls through to the
    // direct spawn — with the full environment, and a report indistinguishable
    // from a contained run. The policy's question is whether THIS phase can be
    // contained, and the mount is the half that fails while the daemon is fine.
    // 「ランタイムが応答した」ことは封じ込めではない。ローカルのチェックアウトに対する `/review` にはマウントすべき
    // `.qwen/tmp` の構成がないため、コマンドは直接起動へフォールスルーする。そのとき環境変数は全部渡り、レポートは
    // 封じ込めた実行と見分けがつかない。方針が問うのは「このフェーズを封じ込められるか」であり、デーモンが正常でも
    // 失敗しうるのはマウントの方である。
    const contained = sandboxVerdict('required', {}, () => 'docker');
    expect(contained.kind).toBe('container');
    const local = join(sep, 'home', 'me', 'myrepo');
    expect(
      refuseUnsandboxedPhase(local, contained, () => null, 'required'),
    ).toContain('cannot be mounted');

    // ...and ONLY under `required`. Under `auto` the contract is "contain it
    // when that is possible", so an unmountable tree falls back to the direct
    // spawn — refusing there would take the build/test and efficacy evidence
    // away from every local review the moment a daemon happened to be running.
    // 拒否するのは `required` のときだけ。`auto` の約束は「可能なら封じ込める」なので、マウントできないツリーは
    // 直接起動に戻る。ここで拒否すると、たまたまデーモンが動いているだけで、すべてのローカルレビューから
    // build/test と有効性（efficacy）の証拠が失われる。
    expect(refuseUnsandboxedPhase(local, contained, () => null, 'auto')).toBe(
      null,
    );
  });

  // 【補足】off で直接実行する場合も、「あなたの権限で実行した」ことを隠さず開示文（disclose）に含めること。
  it('discloses rather than hides that the reviewed code ran as you', () => {
    const got = sandboxVerdict('off', {}, () => null);
    expect(got.kind).toBe('direct');
    expect(got.kind === 'direct' && got.disclose).toContain('ran as you');
  });
});

describe('the decisions this module exists to make', () => {
  // Cells the surrounding suite reached only by accident of the machine it ran
  // on. Each is a pure function with its ambient dependency already
  // injectable, so pinning them costs nothing and leaves no mutant alive on
  // the properties this feature is sold on.
  // 周辺のスイートが、実行マシンの事情でたまたま通っていただけの組み合わせ。いずれも周囲への依存が既に注入可能な
  // 純粋関数なので、固定するコストはなく、この機能の売りである性質についてミュータントを生き残らせない。

  // Swept, like the `mountRootFor` block's: a suite about not leaving residue
  // behind has no business leaving a temp tree per run.
  // `mountRootFor` のブロックと同様に後始末する。残留物を残さないことを扱うスイートが、実行ごとに一時ツリーを残すべきではない。
  const made: string[] = [];
  const fixture = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it('lets the environment tighten the policy and never loosen it', () => {
    // "A repository cannot switch off the containment that exists to contain
    // it" is the whole claim. It rests on two halves, and both are asserted
    // here rather than described: strictest-wins in BOTH directions, and a
    // value the loader wrote from a file counting for nothing.
    // 主張の核心は「リポジトリは自分を封じ込めるための仕組みを無効化できない」こと。それは 2 つに支えられ、
    // ここでは説明ではなくアサーションで示す: 両方向での「厳しい方が勝つ」と、ローダーがファイルから書いた値は無視されること。
    expect(sandboxPolicy({ QWEN_REVIEW_SANDBOX: 'required' }, {})).toBe(
      'required',
    );
    // env stricter than settings → env
    // 環境変数の方が設定より厳しい → 環境変数を採用
    expect(
      sandboxPolicy({ QWEN_REVIEW_SANDBOX: 'required' }, { sandbox: 'auto' }),
    ).toBe('required');
    // settings stricter than env → settings. The direction that matters: an
    // operator's opt-in cannot be undone by an environment variable.
    // 設定の方が環境変数より厳しい → 設定を採用。重要なのはこちらの向きで、運用者の有効化を環境変数で取り消せない。
    expect(
      sandboxPolicy({ QWEN_REVIEW_SANDBOX: 'off' }, { sandbox: 'required' }),
    ).toBe('required');
    // ...and a FILE-SOURCED env value is not read at all, so a repository
    // shipping `QWEN_REVIEW_SANDBOX` in its own `.env` cannot even tighten,
    // let alone loosen.
    // さらに、ファイル由来の環境変数値はそもそも読まない。リポジトリが自身の `.env` に `QWEN_REVIEW_SANDBOX` を
    // 入れても、緩めることはもちろん、厳しくすることもできない。
    // 【補足】第 3 引数 `() => true` は「すべてのキーがファイル由来」と判定させる注入関数。
    expect(
      sandboxPolicy(
        { QWEN_REVIEW_SANDBOX: 'off' },
        { sandbox: 'required' },
        () => true,
      ),
    ).toBe('required');
    expect(
      sandboxPolicy(
        { QWEN_REVIEW_SANDBOX: 'required' },
        { sandbox: 'off' },
        () => true,
      ),
    ).toBe('off');
  });

  it('keeps the policy key out of repository-sourced environment entirely', () => {
    // The read-time predicate above protects this process. A child inheriting
    // the value sees an empty provenance registry, so the loader must refuse
    // the key before it can ever be written — the same closure
    // QWEN_REVIEW_PREBUILD relies on, pinned here with the real symbol so
    // neither side can drift.
    // 上の読み取り時の判定はこのプロセスを守る。値を継承した子プロセスからは由来の記録が空に見えるので、ローダーは
    // そもそもこのキーを書き込む前に拒否しなければならない。QWEN_REVIEW_PREBUILD が頼るのと同じ仕組みで、
    // どちらの側もずれないよう実際のシンボルを使って固定する。
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('QWEN_REVIEW_SANDBOX');
  });

  it('reads either side the way an operator would write it', () => {
    // The env half was normalised and the settings half was not, and the
    // asymmetry fell the wrong way: settings.json is the documented place to
    // turn this ON, so `"Required"` — or a stray trailing space — matched no
    // policy, resolved to `off`, and disabled the control without a word.
    // Fail-open on the one setting whose entire purpose is to fail closed.
    // 環境変数側は正規化されていたが設定側はされておらず、その非対称が悪い方向に働いた。settings.json は
    // これを有効にする正式な場所なのに、`"Required"` や末尾の空白付きの値がどの方針にも一致せず `off` になり、
    // 何も言わずに制御が無効化されていた。安全側に倒す（fail closed）ことが目的の設定で、危険側に倒れて（fail open）いた。
    expect(sandboxPolicy({}, { sandbox: 'Required' })).toBe('required');
    expect(sandboxPolicy({}, { sandbox: 'required ' })).toBe('required');
    expect(sandboxPolicy({ QWEN_REVIEW_SANDBOX: 'Required' }, {})).toBe(
      'required',
    );
    expect(sandboxPolicy({ QWEN_REVIEW_SANDBOX: ' required ' }, {})).toBe(
      'required',
    );
    // Every policy, not just the strict one: normalisation keyed on the value
    // it was reported against would leave an operator's `"Auto"` resolving to
    // `off` — the same silent downgrade one rung lower.
    // 厳格な方針だけでなくすべての方針で正規化する。報告された値だけを対象に正規化すると、運用者の `"Auto"` が
    // `off` になり、一段下で同じ黙った格下げが起きる。
    expect(sandboxPolicy({}, { sandbox: 'Auto' })).toBe('auto');
    expect(sandboxPolicy({ QWEN_REVIEW_SANDBOX: 'Auto' }, {})).toBe('auto');
    expect(sandboxPolicy({}, { sandbox: 'OFF' })).toBe('off');

    // A value that is not a policy at all still resolves to `off` — the
    // normalisation widens spelling, not the set of accepted values.
    // 方針でない値は引き続き `off` になる。正規化は表記の揺れを許すだけで、受け付ける値の集合は広げない。
    expect(sandboxPolicy({}, { sandbox: 'requiredish' })).toBe('off');
    // ...and an unreadable ENVIRONMENT value is dropped on its own rather than
    // taking the operator's setting down with it. This is the cell that
    // matters: the environment is the half a repository can reach, so garbage
    // there must never be able to answer for the half it cannot.
    // さらに、読めない環境変数の値はそれ単独で捨て、運用者の設定まで巻き込まない。ここが重要な組み合わせである。
    // 環境変数はリポジトリが届く側なので、そこのゴミが、リポジトリが届かない側（設定）の答えを決めてはならない。
    expect(
      sandboxPolicy(
        { QWEN_REVIEW_SANDBOX: 'yes-please' },
        { sandbox: 'required' },
      ),
    ).toBe('required');
  });

  it('reads the process environment when no env is passed', () => {
    // The other production default, and the twin of the settings one below:
    // every assertion in this block hands `sandboxPolicy` an env literal, so
    // `env = {}` as the default stops the environment half from being read at
    // all and nothing here notices.
    // 本番でのもう一つの既定値で、下の設定側のテストと対になる。このブロックの他のアサーションはすべて env を
    // リテラルで渡すため、既定値を `env = {}` にして環境変数側がまったく読まれなくなっても、ここでは誰も気付かない。
    vi.stubEnv('QWEN_REVIEW_SANDBOX', 'required');
    try {
      expect(sandboxPolicy(undefined, {})).toBe('required');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reads the operator settings file when no settings are passed', () => {
    // The production shape: every real caller takes the default. With the
    // default replaced by `{}` the whole settings half stops being consulted
    // and every other assertion here — which passes settings explicitly —
    // stays green.
    // 本番の形。実際の呼び出し元はすべて既定値を使う。既定値を `{}` に置き換えると設定側がまったく参照されなくなるが、
    // 設定を明示的に渡す他のアサーションはすべて通ったままになる。
    // 【補足】isolateOperatorReviewSettings()（test-utils.ts）で QWEN_HOME を一時ディレクトリに向け、そこに settings.json を書く。
    const isolation = isolateOperatorReviewSettings();
    try {
      writeFileSync(
        join(isolation.home, 'settings.json'),
        JSON.stringify({ review: { sandbox: 'required' } }),
      );
      expect(sandboxPolicy({})).toBe('required');
    } finally {
      isolation.dispose();
    }
  });

  it('falls back to running directly under `auto` when nothing answers', () => {
    // The cell that makes `auto` usable on a machine without a runtime — and
    // the one a mutant turning it into a refusal would sail through, because
    // every other test either has a runtime or is not `auto`.
    // ランタイムのないマシンで `auto` を使えるようにする組み合わせ。他のテストはランタイムがあるか `auto` でないかの
    // どちらかなので、ここを拒否に変えるミュータントは素通りしてしまう。
    const verdict = sandboxVerdict('auto', {}, () => null);
    expect(verdict.kind).toBe('direct');
    // `required` with the same absent runtime is the opposite answer, so this
    // is about the policy and not about the probe.
    // ランタイムがない同じ状況でも `required` なら逆の答えになる。つまりこれは確認処理ではなく方針についてのテストである。
    expect(sandboxVerdict('required', {}, () => null).kind).toBe('refused');
  });

  it('passes the phase when `required` is actually satisfiable', () => {
    // Every other assertion about this gate is a refusal. Without the pass
    // path, a mutant refusing unconditionally under `required` — which would
    // make the feature refuse every review on a perfectly good host — leaves
    // the suite green.
    // このゲートに関する他のアサーションはすべて拒否のケース。通過の経路を確かめないと、`required` で無条件に
    // 拒否するミュータント（正常なホストでもすべてのレビューを拒否してしまう）でもスイートは成功する。
    // 【補足】`as const` はリテラル型として固定する指定で、kind が string ではなく 'container' 型になる。
    const verdict = { kind: 'container', runtime: 'docker' } as const;
    expect(
      refuseUnsandboxedPhase(
        join(sep, 'repo', '.qwen', 'tmp', 'review-pr-9'),
        verdict,
        () => join(sep, 'repo', '.qwen', 'tmp'),
        'required',
      ),
    ).toBeNull();
    // ...and the same satisfiable verdict against a root that cannot be
    // mounted still refuses, so the null above is the pass and not a hole.
    // 同じ満たせる判定でも、マウントできないルートなら拒否する。よって上の null は「通過」であって「穴」ではない。
    expect(
      refuseUnsandboxedPhase(
        join(sep, 'elsewhere', 'review-pr-9'),
        verdict,
        () => null,
        'required',
      ),
    ).toContain('cannot be mounted');
  });

  it('takes the first runtime whose daemon answers, in order', () => {
    // Order is the content: a client installed but not running must never
    // shadow one that is. With the loop reversed or short-circuited on the
    // first NAME rather than the first ANSWER, `auto` silently picks a runtime
    // that cannot run anything and the phase degrades to direct.
    // 順序こそが内容である。インストール済みでも動いていないクライアントが、動いているものを隠してはならない。
    // ループを逆順にしたり、最初の「応答」ではなく最初の「名前」で打ち切ったりすると、`auto` は何も実行できない
    // ランタイムを黙って選び、フェーズは直接実行に格下げされる。
    expect(firstAnsweringRuntime(() => true)).toBe('docker');
    expect(firstAnsweringRuntime((rt) => rt === 'podman')).toBe('podman');
    expect(firstAnsweringRuntime(() => false)).toBeNull();
  });

  it('reaps by name, with the flag that makes it a kill', () => {
    // The reap runs after a deadline already cost the phase its result, so
    // nothing downstream would notice a garbled argv — and what survives is a
    // container holding the review tree open past the end of the run. `-f`,
    // because a container that ignored the client's signal is exactly the one
    // this is for.
    // 後始末（reap）は、期限切れでフェーズの結果が既に失われた後に走るので、argv が壊れていても後段では誰も気付かない。
    // 残るのは、実行終了後もレビュー用ツリーを開いたままのコンテナである。`-f` を付けるのは、クライアントの
    // シグナルを無視したコンテナこそが対象だから。
    // 【補足】spawnSync をスタブに差し替え（依存性注入）、実際のプロセスは起動せず呼び出し引数だけを記録する。
    const calls: Array<[string, readonly string[]]> = [];
    const spawn = ((file: string, args: readonly string[]) => {
      calls.push([file, args]);
      return { status: 0 } as ReturnType<typeof spawnSync>;
    }) as unknown as typeof spawnSync;
    killContainer('podman', 'qwen-review-1-abc-0', spawn);
    expect(calls).toEqual([['podman', ['rm', '-f', 'qwen-review-1-abc-0']]]);

    // Best-effort by construction: a reap that throws must not become a second
    // failure on top of the timeout that is already being reported.
    // 構造上ベストエフォートである。例外を投げる後始末が、既に報告中のタイムアウトに重ねて 2 つ目の失敗になってはならない。
    const throwing = (() => {
      throw new Error('no daemon');
    }) as unknown as typeof spawnSync;
    expect(() =>
      killContainer('docker', 'qwen-review-1-abc-1', throwing),
    ).not.toThrow();
  });

  it('spells the workdir canonically, and survives a tree not built yet', () => {
    // This feeds `--workdir` at both spawn sites: a lexical spelling names a
    // directory the container does not have, and every command fails before
    // it starts.
    // これは両方の起動箇所で `--workdir` に渡される。字面どおりの表記だとコンテナ内にないディレクトリを指し、
    // すべてのコマンドが開始前に失敗する。
    const root = fixture('qwen-workdir-');
    const real = join(root, 'review-pr-9');
    mkdirSync(real);
    expect(containerPathFor(real)).toBe(realpathSync(real));

    // A path reached through a link resolves to the canonical spelling the
    // mount actually carries.
    // リンク経由で到達したパスは、マウントが実際に使う正規の表記に解決される。
    const link = join(root, 'link-to-tree');
    symlinkSync(real, link);
    expect(containerPathFor(link)).toBe(realpathSync(real));

    // The probe tree is NAMED before it is created; its parent exists, and
    // the fallback canonicalises that and re-attaches the leaf.
    // プローブ用ツリーは作成される前に名前が決まる。親は存在するので、代替処理は親を正規化して末端の名前を付け直す。
    const unborn = join(link, 'not-created-yet');
    expect(containerPathFor(unborn)).toBe(
      join(realpathSync(real), 'not-created-yet'),
    );
  });
});

// 【補足】containerCommand(command, opts): `docker run ...` の argv（{ file, args } など）を組み立てる。
// ここではユーザー指定（--user）、マウント、tmpfs の HOME、イメージ位置などを検証する。
describe('containerCommand', () => {
  const tmpDir = join(sep, 'repo', '.qwen', 'tmp');
  const base = {
    tmpDir,
    runtime: 'docker' as const,
    image: 'example/image:tag',
    name: 'qwen-review-test',
    rootless: false,
  };

  // Skipped rather than returned early, for the same reason as the sibling
  // above: an early return reports PASSED with nothing asserted.
  // 上の兄弟テストと同じ理由で、早期 return ではなくスキップにする。早期 return だと何も検証せずに PASSED になる。
  it.skipIf(process.getuid === undefined || process.getgid === undefined)(
    'drops --user on a rootless runtime and keeps it on a rootful one',
    () => {
      // Rootless engines map the container's uid onto a host SUBUID, so naming
      // the host uid here hands the container process an identity that owns
      // nothing in the tree it is mounted on: `npm ci` cannot create
      // `node_modules`, and whatever it does create comes out unsweepable. The
      // container's root already IS the invoking user there, so the flag's job
      // is done without it. On a rootful engine it is still the only thing
      // between the reviewed code and real uid 0 on the mount.
      //
      // The documented opt-out is a real thing an operator exports, and it
      // removes the very flag this asserts — without pinning it off, this test
      // reports a failure of the code in a shell where the code is correct.
      // Restored in a `finally`, so a failing assertion below fails THIS test
      // instead of leaking the stub into whichever test runs next.
      // rootless のエンジンはコンテナの uid をホストのサブ UID（subuid）に対応付けるので、ここでホストの uid を指定すると、
      // コンテナのプロセスはマウントされたツリーの中で何も所有しない ID になる。`npm ci` は `node_modules` を作れず、
      // 作れたものも掃除できなくなる。そこではコンテナの root が既に呼び出したユーザーなので、フラグがなくても目的は果たされる。
      // rootful のエンジンでは、これがレビュー対象コードとマウント上の本物の uid 0 を隔てる唯一のものである。
      //
      // 文書化された無効化の手段は運用者が実際に export しうるもので、まさにこのテストが検証するフラグを消す。
      // ここで無効化を明示的に外しておかないと、コードが正しいシェルでもコードの失敗として報告してしまう。
      // `finally` で元に戻し、下のアサーションが失敗した場合もスタブを次のテストに漏らさず、このテストの失敗にとどめる。
      vi.stubEnv('SANDBOX_SET_UID_GID', '');
      try {
        const cwd = join(tmpDir, 'review-pr-9');
        const rootful = containerCommand('npm ci', {
          ...base,
          cwd,
          kind: 'install',
        });
        expect(rootful.args).toContain('--user');
        // Optional-called because the skipIf guard above cannot narrow these
        // for the compiler; the test does not run where they are undefined.
        // 上の skipIf ではコンパイラーに対して型を絞り込めないので `?.()`（オプショナル呼び出し）にしている。
        // これらが undefined の環境ではこのテストは実行されない。
        expect(rootful.args[rootful.args.indexOf('--user') + 1]).toBe(
          `${process.getuid?.()}:${process.getgid?.()}`,
        );

        const rootless = containerCommand('npm ci', {
          ...base,
          cwd,
          kind: 'install',
          rootless: true,
        });
        expect(rootless.args).not.toContain('--user');
        // Everything else is the SAME run — dropping --user must not quietly take
        // the mount, the tmpfs HOME or the image with it.
        // それ以外はまったく同じ実行である。--user を外しても、マウント、tmpfs の HOME、イメージが一緒に消えてはならない。
        // 【補足】`args.at(-4)` は末尾から 4 番目の要素（イメージ名の後にシェルとコマンドが続く構造）。
        expect(rootless.args).toContain('--volume');
        expect(rootless.args).toContain('--tmpfs');
        expect(rootless.args.at(-4)).toBe(base.image);

        // The opt-out is read case- and space-insensitively, so an operator
        // who exports `False` gets the documented behaviour rather than a
        // flag they thought they had turned off.
        // 無効化の値は大文字小文字・前後の空白を無視して読む。`False` を export した運用者が、
        // 無効にしたつもりのフラグを付けられるのではなく、文書どおりの挙動を得られるようにする。
        vi.stubEnv('SANDBOX_SET_UID_GID', ' False ');
        expect(
          containerCommand('npm ci', { ...base, cwd, kind: 'install' }).args,
        ).not.toContain('--user');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('answers rootful when the runtime will not say', () => {
    // The unknown case must land on the LOUD side: keeping `--user` breaks a
    // rootless run visibly, dropping it on a rootful engine runs the reviewed
    // code as real uid 0 on a writable mount and says nothing. An empty
    // document is how "could not tell" reaches the predicate.
    // 不明な場合は「目立つ側」に倒さなければならない。`--user` を残すと rootless の実行は目に見えて壊れるが、
    // rootful のエンジンで外すと、書き込み可能なマウント上でレビュー対象コードが本物の uid 0 として黙って動く。
    // 空の文書が「判別できなかった」ことを判定関数に伝える形である。
    expect(runtimeIsRootless('podman', () => '')).toBe(false);
    expect(
      runtimeIsRootless(
        'podman',
        () => '{"host":{"security":{"rootless":true}}}',
      ),
    ).toBe(true);
    // ...and a runtime that is not on this machine produces exactly that empty
    // document rather than throwing out of the argv builder.
    // そしてこのマシンにないランタイムは、argv の組み立てから例外を投げるのではなく、まさにその空の文書を返す。
    expect(readInfoDocument('qwen-no-such-runtime' as never)).toBe('');
  });

  it("reads rootlessness out of either runtime's info document", () => {
    // Captured from a rootful Docker 29.5.2 runtime.
    // rootful の Docker 29.5.2 から取得した実際の出力。
    // 【補足】`docker info` / `podman info` の JSON 文書から rootless かどうかを読み取れることを検証する。
    expect(
      hasRootlessMarker(
        '{"SecurityOptions":["name=apparmor","name=seccomp,profile=builtin","name=cgroupns"],"ServerVersion":"29.5.2","OperatingSystem":"Ubuntu 24.04.4 LTS"}',
      ),
    ).toBe(false);
    // docker spells it as a security option...
    // docker はセキュリティオプションとして表す…
    expect(
      hasRootlessMarker(
        '{"SecurityOptions":["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]}',
      ),
    ).toBe(true);
    // ...podman as a field under Host.Security.
    // …podman は Host.Security 配下のフィールドとして表す。
    expect(
      hasRootlessMarker(
        '{"host":{"security":{"rootless":true,"seccompEnabled":true}}}',
      ),
    ).toBe(true);
    expect(hasRootlessMarker('{"host":{"security":{"rootless":false}}}')).toBe(
      false,
    );
    // Go marshals an exported field under its own name unless a tag renames
    // it, so the capitalised spelling is a real shape, not a defensive guess.
    // Go の JSON 変換は、タグで名前を変えない限りエクスポートされたフィールドを元の名前で出力する。
    // したがって先頭大文字の表記も実在する形であり、念のための推測ではない。
    expect(hasRootlessMarker('{"Host":{"Security":{"Rootless":true}}}')).toBe(
      true,
    );
  });

  it.each([
    '{"Labels":["name=rootless"],"SecurityInfo":{"Rootless":false}}',
    '{"Plugins":{"Rootless":true}}',
    '{"Registries":{"rootless":true}}',
  ])('does not accept rootless markers outside security fields: %s', (info) => {
    // 【補足】ラベルやプラグインなど、セキュリティ関連以外の場所に rootless の文字列があっても
    // rootless と誤判定しない（誤判定すると rootful で --user を外し、uid 0 で動かしてしまう）。
    expect(hasRootlessMarker(info)).toBe(false);
  });

  it('mounts the review temp dir, not the tree the command runs in', () => {
    // The dependency farm links OUT of every tree: each package in the probe
    // tree's `node_modules` points at the review worktree's copy (1 722 of
    // them on a live CI review). Mounting the probe tree alone would leave
    // every one of those dangling and no probe would resolve a dependency.
    // 依存関係ファームはすべてのツリーから外へリンクを張る。プローブ用ツリーの `node_modules` 内の各パッケージは
    // レビュー用ワークツリー側のコピーを指す（実際の CI レビューで 1,722 個）。プローブ用ツリーだけをマウントすると
    // それらがすべて切れたリンクになり、どのプローブも依存関係を解決できない。
    const probeTree = join(tmpDir, 'review-pr-9-probe');
    const { file, args } = containerCommand('npm test', {
      ...base,
      cwd: probeTree,
      kind: 'test',
    });

    expect(file).toBe('docker');
    const mount = args[args.indexOf('--volume') + 1];
    expect(mount).toBe(`${tmpDir}:${tmpDir}`);
    expect(mount).not.toContain('-probe');
    // ...and the command still RUNS in the tree.
    // それでもコマンドの実行場所はツリー（--workdir）のまま。
    expect(args[args.indexOf('--workdir') + 1]).toBe(probeTree);
    // `<repo>/.git` — the filter/fsmonitor/replace surface — is outside it.
    // `<repo>/.git`（filter / fsmonitor / replace という攻撃面）はマウントの外にある。
    expect(mount.startsWith(join(sep, 'repo', '.git'))).toBe(false);
  });

  // 【補足】ネットワークを使えるのは install だけで、build と test は `--network none` で起動すること。
  it('gives the network to an install and to nothing else', () => {
    const cwd = join(tmpDir, 'review-pr-9');
    const install = containerCommand('npm ci', {
      ...base,
      cwd,
      kind: 'install',
    });
    // Both argv shapes: the separated form this builds, and the joined
    // `--network=none` a refactor could switch to, which `not.toContain('none')`
    // alone would not see.
    // 両方の argv の形を確認する。ここで組み立てる分離形と、リファクタリングで変わりうる結合形の `--network=none`。
    // 後者は `not.toContain('none')` だけでは検出できない。
    expect(install.args.some((a) => a.startsWith('--network'))).toBe(false);
    expect(install.args).not.toContain('none');

    for (const kind of ['build', 'test'] as const) {
      const r = containerCommand('npm run build', { ...base, cwd, kind });
      expect(r.args[r.args.indexOf('--network') + 1]).toBe('none');
    }
  });

  it('hands the reviewed code an env allowlist, never the inherited one', () => {
    // This is the finding the design is built on: both call sites used to give
    // the PR's code `process.env`, which on CI carries the review's model and
    // GitHub credentials. A `postinstall` reading them is one line.
    // これが設計の出発点となった発見である。両方の呼び出し箇所が PR のコードに `process.env` を渡しており、
    // CI ではそこにレビュー用のモデルと GitHub の認証情報が入っている。`postinstall` で読むのは 1 行で済む。
    const env = containerEnv('/cache-in-mount');
    expect(env).toEqual([
      'CI=1',
      'npm_config_yes=true',
      'QWEN_SKIP_PREPARE=1',
      // HOME is a tmpfs path, NOT under the mount: `sh -lc` sources
      // `$HOME/.profile` and npm reads `$HOME/.npmrc`, so a HOME on the shared
      // mount lets one run plant what the next one executes — across `--rm`
      // and across reviews.
      // HOME はマウント配下ではなく tmpfs 上のパス。`sh -lc` は `$HOME/.profile` を読み込み、npm は `$HOME/.npmrc` を読む。
      // 共有マウント上に HOME があると、ある実行が仕込んだものを次の実行が実行できてしまう（`--rm` をまたいでも、
      // レビューをまたいでも）。
      `HOME=${CONTAINER_HOME}`,
      'npm_config_cache=/cache-in-mount',
    ]);

    // A PLANTED canary, not whatever the runner's shell happens to export:
    // the regression this guards against is `containerCommand` forwarding the
    // inherited environment, and on a box exporting no TOKEN/KEY/SECRET the
    // old form shipped green.
    // ランナーのシェルがたまたま export しているものではなく、意図的に仕込んだカナリア（canary）値を使う。
    // 防ぎたい退行は `containerCommand` が継承した環境変数を転送することで、TOKEN/KEY/SECRET を export していない
    // マシンでは、古い実装でもテストが通ってしまっていた。
    // 【補足】`args[i - 1] === '--env'` で「--env の直後の要素」＝ コンテナに渡す KEY=value だけを抜き出している。
    vi.stubEnv('OPENAI_API_KEY', 'canary-should-not-cross');
    vi.stubEnv('GH_TOKEN', 'canary-should-not-cross');
    try {
      const { args } = containerCommand('npm ci', {
        ...base,
        cwd: join(tmpDir, 'review-pr-9'),
        kind: 'install',
      });
      const passed = args.filter((_, i) => args[i - 1] === '--env');
      expect(passed.some((e) => e.includes('canary-should-not-cross'))).toBe(
        false,
      );
      // ...and the WIRING, not just `containerEnv` called with a literal: HOME
      // must be the tmpfs the argv also declares, or the mapped uid has no
      // writable home and npm fails before the install starts.
      // `containerEnv` をリテラルで呼んだ結果だけでなく「配線」も確認する。HOME は argv で宣言した tmpfs と一致しなければ
      // ならない。そうでないと対応付けた uid に書き込み可能なホームがなく、npm はインストール開始前に失敗する。
      expect(passed).toContain(`HOME=${CONTAINER_HOME}`);
      const tmpfs = args[args.indexOf('--tmpfs') + 1];
      expect(tmpfs.startsWith(`${CONTAINER_HOME}:`)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('gives a build and an install — not a test — its declared heap, on both channels, ahead of the image', () => {
    // The direct spawn gets it through `buildRunEnv`; the allowlist has no
    // NODE_OPTIONS, so without this a boxed `tsc --build` dies at Node's
    // default heap — the failure the declared heap exists to prevent. npm
    // replaces NODE_OPTIONS with the tree's own `node-options`, hence the
    // second, which keeps the rest of what those say.
    // 直接起動では `buildRunEnv` 経由で渡される。許可リストには NODE_OPTIONS がないので、これがないとコンテナ内の
    // `tsc --build` は Node の既定のヒープで落ちる。宣言されたヒープはまさにその失敗を防ぐためにある。npm は
    // NODE_OPTIONS をツリー自身の `node-options` で置き換えるので、2 つ目の経路（npm_config_node_options）も設定し、
    // そこに書かれた他の指定は残す。
    const npm = '--require=/w/preload.cjs --max-old-space-size=512';
    const argv = (
      kind: 'build' | 'test' | 'install',
      // `null`: the tree has none.
      // `null` はツリーに npm の node-options がないことを表す。
      own: string | null = npm,
    ): string[] =>
      containerCommand('npm run build', {
        ...base,
        cwd: join(tmpDir, 'review-pr-9'),
        kind,
        heapMb: 6144,
        npmNodeOptions: own ?? undefined,
      }).args;
    const passed = (args: string[]): string[] =>
      args.filter((_, i) => args[i - 1] === '--env');
    for (const kind of ['build', 'install'] as const) {
      const args = argv(kind);
      expect(passed(args)).toContain('NODE_OPTIONS=--max-old-space-size=6144');
      expect(passed(args)).toContain(
        'npm_config_node_options=--require=/w/preload.cjs --max-old-space-size=6144',
      );
      // After the image they are `sh -lc`'s arguments, not the container's
      // environment.
      // イメージ名の後ろに置くと、それらはコンテナの環境変数ではなく `sh -lc` の引数になってしまう。
      expect(args.slice(-4)).toEqual([
        base.image,
        'sh',
        '-lc',
        'npm run build',
      ]);
    }
    // The install still gets the registry it is the one command to need.
    // install は、レジストリを必要とする唯一のコマンドなので引き続きネットワークを得る。
    const offline = (args: string[]): boolean =>
      args.some((a, i) => a === '--network' && args[i + 1] === 'none');
    expect(offline(argv('install'))).toBe(false);
    expect(offline(argv('build'))).toBe(true);
    // No npm options of the tree's own, or ones that already set enough:
    // npm's channel is left as it is.
    // ツリー自身の npm オプションがない場合や、既に十分な値を設定している場合は、npm の経路をそのままにする。
    for (const own of [null, '--max-old-space-size=8192']) {
      expect(
        passed(argv('build', own)).some((e) =>
          e.startsWith('npm_config_node_options='),
        ),
      ).toBe(false);
    }
    expect(
      passed(argv('test')).some(
        (e) =>
          e.startsWith('NODE_OPTIONS=') ||
          e.startsWith('npm_config_node_options='),
      ),
    ).toBe(false);
    // Already expanded by npm: escaped, so the container's npm does not
    // expand it again.
    // npm が既に展開した値なので、コンテナ内の npm が再び展開しないよう `$` をエスケープする。
    expect(passed(argv('build', '-r /w/${X}.cjs'))).toContain(
      'npm_config_node_options=-r /w/\\${X}.cjs --max-old-space-size=6144',
    );
  });

  // 【補足】argv の --env の並びが containerCommandEnv() の戻り値と完全に一致すること（両者が同じ実装を共有している）。
  // ホストは同じ環境で npm に node-options を問い合わせるため、この一致が必要。
  it('builds the environment entries it passes from containerCommandEnv', () => {
    const opts = {
      ...base,
      cwd: join(tmpDir, 'review-pr-9'),
      kind: 'build' as const,
      heapMb: 6144,
    };
    const args = containerCommand('npm run build', opts).args;
    expect(args.filter((_, i) => args[i - 1] === '--env')).toEqual(
      containerCommandEnv(opts),
    );
    expect(containerCommandEnv(opts)).toContain(
      'NODE_OPTIONS=--max-old-space-size=6144',
    );
    expect(
      containerCommandEnv({ ...opts, kind: 'test' }).some((e) =>
        e.startsWith('NODE_OPTIONS='),
      ),
    ).toBe(false);
  });

  // Windows has no `process.getuid`, so the flag is correctly absent there —
  // and the merge queue runs this file on Windows.
  // Windows には `process.getuid` がないので、そこではフラグがないのが正しい。そしてマージキューはこのファイルを Windows でも実行する。
  it.skipIf(process.getuid === undefined)(
    'maps the host uid so its writes stay removable from the host',
    () => {
      // The container writes into a mount the HOST then cleans up — `node_modules`
      // after an install timeout, the tree at `discardWorktree`, the sweeps. Root
      // in the container makes every one of those EACCES, and the residue
      // accumulates across reviews: the cross-run-state class #9221 closed.
      // The documented opt-out (`SANDBOX_SET_UID_GID=false`) is something a
      // developer's own shell may carry, which would fail this spuriously; it
      // is stubbed rather than assumed.
      // コンテナはホストが後で掃除するマウントに書き込む（install のタイムアウト後の `node_modules`、`discardWorktree` での
      // ツリー、各種の掃除）。コンテナ内が root だとそのすべてが EACCES になり、残留物がレビューをまたいで溜まる。
      // これは #9221 が塞いだ「実行をまたぐ状態」の問題である。文書化された無効化（`SANDBOX_SET_UID_GID=false`）は
      // 開発者のシェルが持っていることがあり、このテストを誤って失敗させうるので、前提にせずスタブで固定する。
      vi.stubEnv('SANDBOX_SET_UID_GID', 'true');
      try {
        const { args } = containerCommand('npm ci', {
          ...base,
          cwd: join(tmpDir, 'review-pr-9'),
          kind: 'install',
        });
        const user = args[args.indexOf('--user') + 1];
        expect(user).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('names the container so a deadline can reach it', () => {
    // `--rm` fires only when the container exits on its own, and a `spawnSync`
    // timeout kills the runtime CLIENT: measured on docker 29.1.3, an attached
    // client forwards the signal and waits, so a workload whose own trap
    // ignores it keeps running with this mount writable — past the budget and
    // past the end of the review. Without a name there is nothing to aim at.
    // `--rm` はコンテナが自ら終了したときにしか働かず、`spawnSync` のタイムアウトが終了させるのはランタイムの「クライアント」である。
    // docker 29.1.3 で実測したところ、アタッチしたクライアントはシグナルを転送して待つので、自前の trap でそれを無視する
    // 処理はマウントを書き込み可能にしたまま動き続ける（予算を超え、レビュー終了後も）。名前がなければ狙う対象がない。
    const { args } = containerCommand('npm test', {
      ...base,
      cwd: join(tmpDir, 'review-pr-9-probe'),
      kind: 'test',
    });
    expect(args[args.indexOf('--name') + 1]).toBe(base.name);
    // ...and two calls never collide, or one run's cleanup would reach
    // another's container.
    // さらに 2 回の呼び出しで名前が衝突しないこと。衝突すると、ある実行の後始末が別の実行のコンテナに及ぶ。
    expect(containerName()).not.toBe(containerName());
  });

  it('runs one ephemeral container per command', () => {
    // Not one long-lived container per phase: that would be cheaper by about
    // a percent of the efficacy budget and would re-introduce the cross-run
    // state this pipeline spent rounds closing.
    // フェーズごとに長寿命のコンテナを 1 つ使う方式にはしない。有効性検査の予算の 1% ほど安くなるだけで、
    // このパイプラインが何ラウンドもかけて塞いだ「実行をまたぐ状態」を再び持ち込むことになる。
    const { args } = containerCommand('npm test', {
      ...base,
      cwd: join(tmpDir, 'review-pr-9-probe'),
      kind: 'test',
    });
    expect(args[0]).toBe('run');
    expect(args).toContain('--rm');
  });

  // 【補足】`&&` を含むコマンド文字列はホストのシェルではなく、コンテナ内の `sh -lc` に 1 つの引数として渡されること。
  it('passes the command to a shell inside, not to the host', () => {
    const { args } = containerCommand('npm ci && npm test', {
      ...base,
      cwd: join(tmpDir, 'review-pr-9'),
      kind: 'install',
    });
    expect(args.slice(-3)).toEqual(['sh', '-lc', 'npm ci && npm test']);
  });
});

// 【補足】handOffRefused(toolchain, policy): 対応するツールチェーンのアダプターがなく「エージェント自身のシェルで
// インストール・ビルドしてほしい」と委ねる（hand-off）場合に、required なら拒否へ変換するかを判定する。
describe('handOffRefused', () => {
  it('turns the agent-shell hand-off into a refusal under `required`', () => {
    // `unsupportedReport` tells the agent to install and build with its own
    // shell — contained by nothing here — and the phase gate cannot catch it,
    // because that gate passes exactly when a runtime answered and the tree is
    // mountable, which is when a repo the adapters cannot scope still reaches
    // the hand-off.
    // `unsupportedReport` はエージェントに自分のシェルでインストール・ビルドするよう伝えるが、それはここでは何にも
    // 封じ込められていない。フェーズのゲートでは捕まえられない。ゲートが通るのはランタイムが応答しツリーがマウント
    // 可能なときで、まさにそのとき、アダプターが範囲を決められないリポジトリが委ねる処理に到達するからである。
    expect(handOffRefused('unsupported', 'required')).toBe(true);
    // Under the other policies a hand-off is what it has always been.
    // 他の方針では、委ねる処理は従来どおり。
    expect(handOffRefused('unsupported', 'auto')).toBe(false);
    expect(handOffRefused('unsupported', 'off')).toBe(false);
    // ...and a real run is never converted.
    // 実際の実行（npm や既に拒否済み）が変換されることはない。
    expect(handOffRefused('npm', 'required')).toBe(false);
    expect(handOffRefused('refused', 'required')).toBe(false);
  });
});

// 【補足】boxedRunLeftContainer(status): spawnSync の終了ステータスから、コンテナが残っている（後始末が必要）かを判定する。
describe('boxedRunLeftContainer', () => {
  it('reaps for every abnormal exit, not just the timeout', () => {
    // The first cut reaped on `spawnTimedOut` alone. A `maxBuffer` overflow —
    // a reviewed command writing 64 MB to one stream, which a postinstall can
    // do — kills the client with ENOBUFS and no timeout, so the container kept
    // the review temp dir mounted read-write past the end of the review. The
    // two call sites had also drifted to different conditions, which is how one
    // came to miss a case the other caught.
    // 最初の実装は `spawnTimedOut` のときだけ後始末していた。`maxBuffer` の超過（レビュー対象コマンドが 1 つのストリームに
    // 64 MB 書くことで、postinstall でも可能）はタイムアウトなしに ENOBUFS でクライアントを終了させ、コンテナはレビュー
    // 終了後もレビュー用一時ディレクトリを読み書き可能でマウントしたままだった。2 つの呼び出し箇所の条件も食い違っており、
    // そのせいで一方が捕まえるケースをもう一方が見逃していた。
    expect(boxedRunLeftContainer(null)).toBe(true); // ETIMEDOUT, ENOBUFS, signal （status が null になる異常終了）
    // A normal exit needs no reaping — `--rm` has already fired.
    // 通常終了なら後始末は不要（`--rm` が既に働いている）。
    expect(boxedRunLeftContainer(0)).toBe(false);
    expect(boxedRunLeftContainer(1)).toBe(false);
  });
});

// 【補足】mountRootFor(cwd): コマンドを実行するツリーから、コンテナにマウントするルート（最も深い `.qwen/tmp`）を求める。
// マウントできない（危険・表記不能）場合は null を返し、呼び出し側が auto なら直接実行、required なら拒否する。
describe('mountRootFor', () => {
  // Real directories, because the function is no longer lexical: it realpaths
  // the root and refuses a redirected ancestor, and a fixture of invented
  // paths would pin the arithmetic while missing both.
  // 実在のディレクトリを使う。この関数はもう字面だけの処理ではなく、ルートを realpath で解決し、リダイレクトされた
  // 祖先を拒否する。架空のパスのフィクスチャでは計算は固定できても、その両方を見逃す。
  const made: string[] = [];
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-mount-'));
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  // Every absolute Windows path carries a colon — the drive letter — so the
  // check below refuses all of them there. That is the shipped behaviour (see
  // `mountRootFor`, and the win32 test at the end of this block), but it makes
  // "which root is mountable" a question Windows cannot be asked, and these
  // three cases exist only to ask it. `test_windows` is merge_group-only, so
  // an ungated assertion here would first go red inside the merge queue.
  // Windows の絶対パスはすべてドライブレターのコロンを含むので、下の検査はそこでは全部拒否する。それが出荷されている
  // 挙動（`mountRootFor` と、このブロック末尾の win32 のテストを参照）だが、「どのルートならマウントできるか」を
  // Windows では問えず、以下の 3 ケースはまさにそれを問うためのもの。`test_windows` は merge_group でしか走らないので、
  // 条件なしのアサーションを置くと、マージキューの中で初めて失敗が見つかることになる。
  // 【補足】it.skipIf(...) の戻り値を変数に入れ、条件付きの it として使い回している。
  const itWhereRootsCanMount = it.skipIf(process.platform === 'win32');

  itWhereRootsCanMount('refuses a root the -v grammar cannot spell', () => {
    // `-v src:dst` has exactly one separator. A checkout at `/…/my:repo` makes
    // the spec `…/my:repo/.qwen/tmp:…/my:repo/.qwen/tmp`, which docker rejects
    // as "too many colons" — measured, not assumed. Saying "mountable" about
    // that root sends every command in the phase into a raw mount error
    // instead of the fallback (`auto`) or the refusal (`required`) already
    // written for roots that cannot be mounted.
    // `-v src:dst` の区切りはちょうど 1 つ。`/…/my:repo` にあるチェックアウトは指定が
    // `…/my:repo/.qwen/tmp:…/my:repo/.qwen/tmp` になり、docker は「コロンが多すぎる」として拒否する（推測ではなく実測）。
    // そのルートを「マウント可能」と言うと、マウントできないルート用に用意済みの代替（`auto`）や拒否（`required`）ではなく、
    // フェーズ内のすべてのコマンドが生のマウントエラーになる。
    const root = tmp();
    const colon = join(root, 'my:repo', '.qwen', 'tmp', 'review-pr-9');
    mkdirSync(colon, { recursive: true });
    expect(mountRootFor(colon)).toBeNull();
    // The comparison case, so this is a statement about the colon and not
    // about a deep path: docker takes a comma in a `-v` spec without complaint.
    // 比較用のケース。これで深いパスではなくコロンについてのテストだと示す。docker は `-v` の指定内のカンマは問題なく受け付ける。
    const comma = join(root, 'my,repo', '.qwen', 'tmp', 'review-pr-9');
    mkdirSync(comma, { recursive: true });
    expect(mountRootFor(comma)).not.toBeNull();
  });

  itWhereRootsCanMount('takes the DEEPEST temp dir, not the first', () => {
    // A review run from inside another review's worktree — this pipeline's own
    // dogfood geometry — nests one `.qwen/tmp` inside another. First-occurrence
    // search widens the mount to the OUTER temp dir, which pulls `<repo>/.git`
    // and every sibling checkout into the container and defeats the one
    // property the mount exists for.
    // 別のレビューのワークツリー内からレビューを実行する（このパイプライン自身のドッグフーディングの構成）と、
    // `.qwen/tmp` が入れ子になる。最初に見つかったものを使う探索はマウントを「外側」の一時ディレクトリまで広げ、
    // `<repo>/.git` と兄弟のチェックアウトすべてをコンテナに取り込み、マウントが守るべき唯一の性質を壊す。
    const root = tmp();
    const inner = join(
      root,
      '.qwen',
      'tmp',
      'checkouts',
      'myrepo',
      '.qwen',
      'tmp',
    );
    mkdirSync(join(inner, 'review-pr-1-probe'), { recursive: true });

    expect(mountRootFor(join(inner, 'review-pr-1-probe'))).toBe(
      realpathSync(inner),
    );
  });

  itWhereRootsCanMount(
    'refuses a root reached through a symlink instead of mounting it',
    () => {
      // `resolve` never touches the filesystem, so a link at or above
      // `.qwen/tmp` — committable as mode 120000, materialised by a fresh clone
      // — would silently widen a read-write bind mount to wherever it points.
      // Every other creating or destroying path in this pipeline refuses that.
      // `resolve` はファイルシステムに触れないので、`.qwen/tmp` かそれより上にあるリンク（mode 120000 としてコミットでき、
      // 新規クローンで実体化される）は、読み書き可能なバインドマウントをリンク先まで黙って広げてしまう。
      // このパイプラインで作成・削除を行う他の経路はすべてこれを拒否している。
      const root = tmp();
      const elsewhere = tmp();
      mkdirSync(join(elsewhere, 'tmp', 'review-pr-1'), { recursive: true });
      mkdirSync(join(root, '.qwen'), { recursive: true });
      symlinkSync(join(elsewhere, 'tmp'), join(root, '.qwen', 'tmp'));

      expect(mountRootFor(join(root, '.qwen', 'tmp', 'review-pr-1'))).toBe(
        null,
      );

      // ...and the same layout without the link is mounted normally, so the
      // refusal is about the redirect and not about the shape.
      // リンクのない同じ構成は通常どおりマウントされる。よって拒否の理由は構成ではなくリダイレクトにある。
      const honest = tmp();
      mkdirSync(join(honest, '.qwen', 'tmp', 'review-pr-1'), {
        recursive: true,
      });
      expect(mountRootFor(join(honest, '.qwen', 'tmp', 'review-pr-1'))).toBe(
        realpathSync(join(honest, '.qwen', 'tmp')),
      );
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'refuses every absolute path on Windows, where the drive letter is a colon',
    () => {
      // The other side of the same coin, and the reason the three above are
      // skipped rather than deleted: containment is unavailable on Windows —
      // this mount uses one path as both source and target, and the container
      // side has no `C:` — so refusing is the honest answer, not a casualty.
      //
      // 日本語
      // 同じ問題の裏側であり、上の 3 つのテストを削除せずスキップにしている理由でもある。Windows では
      // 封じ込め（containment）が使えない — このマウントは 1 つのパスをソースとターゲットの両方に使うが、
      // コンテナ側には `C:` が存在しない — ので、拒否するのが正直な答えであり、巻き添えの失敗ではない。
      // 【補足】docker の `-v src:dst` 構文はコロン区切りのため、`C:\...` のようなドライブレター付きパスは
      // 正しく表現できない。mountRootFor() はそのようなパスに null（マウント不可）を返す。
      const root = tmp();
      const tree = join(root, '.qwen', 'tmp', 'review-pr-1');
      mkdirSync(tree, { recursive: true });
      // The layout has to EXIST first. Named at a path that does not, this
      // returns null out of the realpath catch and says nothing at all about
      // the drive letter — the first version of this test did exactly that,
      // and a build with the colon check deleted passed it.
      //
      // 日本語
      // まずディレクトリ構成が「実在」していなければならない。存在しないパスを渡すと、realpath の
      // catch から null が返るだけで、ドライブレターについては何も検証できない — このテストの初版は
      // まさにそうなっていて、コロンのチェックを削除したビルドでも通ってしまった。
      expect(existsSync(tree)).toBe(true);
      expect(mountRootFor(tree)).toBe(null);
    },
  );

  itWhereRootsCanMount(
    'answers for the review temp dir ITSELF, not only for its children',
    () => {
      // The marker ends in a separator, so a path ending AT `.qwen/tmp`
      // matched no temp dir at all: `untrustedRepositoryFrom` short-circuited
      // on its first line, the launch-directory question went unpolicied for a
      // process standing there, and `lib/git` memoized that negative as
      // trusted for the rest of the process.
      //
      // 日本語
      // 目印の文字列は末尾が区切り文字（`.qwen/tmp/`）なので、ちょうど `.qwen/tmp` で終わるパスは
      // どの一時ディレクトリにも一致しなかった。その結果 `untrustedRepositoryFrom` が最初の行で
      // 早期 return し、そこを作業ディレクトリとするプロセスでは「起動ディレクトリを信頼してよいか」
      // という判断が方針（policy）の適用外になり、さらに `lib/git` がその否定結果を
      // 「信頼済み」としてプロセスの残りの期間ずっとメモ化（キャッシュ）してしまっていた。
      const root = tmp();
      const tmpDir = join(root, '.qwen', 'tmp');
      mkdirSync(tmpDir, { recursive: true });
      expect(mountRootFor(tmpDir)).toBe(realpathSync(tmpDir));
      // ...and a child of it answers the same root, as before.
      // （…そしてその子ディレクトリも、これまでどおり同じルートを返す）
      const tree = join(tmpDir, 'review-pr-1');
      mkdirSync(tree, { recursive: true });
      expect(mountRootFor(tree)).toBe(realpathSync(tmpDir));
    },
  );

  it('is null outside a temp dir, so a local checkout is never mounted', () => {
    // `/review` of a local checkout has no sibling layout: the tree under test
    // IS the user's working copy.
    // ローカルのチェックアウトに対する `/review` には兄弟ディレクトリの構成がない。テスト対象の
    // ツリーがユーザー自身の作業コピーそのものである。
    // 【補足】ユーザーの作業コピー全体をコンテナにマウントしてしまうと封じ込めの意味がないため、null を返す。
    const root = tmp();
    expect(mountRootFor(join(root, 'myrepo'))).toBe(null);
  });
});

// 【補足】reviewSandboxImage(env, readManifest?): レビュー用コンテナで使うイメージ名を決める。
// 優先順位: QWEN_REVIEW_SANDBOX_IMAGE > QWEN_CODE_CUSTOM_SANDBOX_IMAGE > QWEN_SANDBOX_IMAGE
// > package.json の config.sandboxImageUri > 固定のフォールバック名。
describe('reviewSandboxImage', () => {
  // 【補足】環境変数でイメージを上書きできること、および複数指定時の優先順位を検証する。
  it('is overridable, because one image cannot carry every toolchain', () => {
    expect(reviewSandboxImage({ QWEN_REVIEW_SANDBOX_IMAGE: 'mine:1' })).toBe(
      'mine:1',
    );
    // The operator's own sandbox image, if they configured one for
    // `qwen --sandbox`, rather than ignoring it and pulling a second one.
    // 操作者が `qwen --sandbox` 用に独自のサンドボックスイメージを設定していればそれを使う。
    // 無視して 2 つ目のイメージを pull するようなことはしない。
    expect(reviewSandboxImage({ QWEN_SANDBOX_IMAGE: 'theirs:2' })).toBe(
      'theirs:2',
    );
    // ORDER, with both set at once — the only way a reordering of the chain
    // can be seen. Reviewed-repository-specific beats the operator's general
    // one, because the review override exists for a toolchain the repository
    // declared it needs; the other way round runs the build in an image
    // missing it.
    //
    // 日本語
    // 両方を同時に設定した場合の「順序」— 優先順位の並べ替えを検出できる唯一の方法。
    // レビュー専用の指定が操作者の汎用指定に勝つ。レビュー用の上書きは、リポジトリが必要と宣言した
    // ツールチェーンのために存在するからである。逆にすると、そのツールチェーンが入っていない
    // イメージでビルドを実行してしまう。
    expect(
      reviewSandboxImage({
        QWEN_REVIEW_SANDBOX_IMAGE: 'mine:1',
        QWEN_SANDBOX_IMAGE: 'theirs:2',
      }),
    ).toBe('mine:1');
    expect(
      reviewSandboxImage({
        QWEN_CODE_CUSTOM_SANDBOX_IMAGE: 'custom:3',
        QWEN_SANDBOX_IMAGE: 'theirs:2',
      }),
    ).toBe('custom:3');
    expect(
      reviewSandboxImage({
        QWEN_REVIEW_SANDBOX_IMAGE: 'mine:1',
        QWEN_CODE_CUSTOM_SANDBOX_IMAGE: 'custom:3',
      }),
    ).toBe('mine:1');
  });

  it('consults the manifest, and falls back to a name that exists', () => {
    // These two cannot be told apart by their VALUE: `DEFAULT_IMAGE`'s tag is
    // `CLI_VERSION`, generated from the same manifest version, so today the
    // fallback string-equals the manifest field. Deleting the manifest lookup
    // entirely therefore leaves the pin below green. Injecting the reader is
    // what makes the mechanism visible at all.
    //
    // 日本語
    // この 2 つは「値」では見分けられない: `DEFAULT_IMAGE` のタグは同じ manifest（package.json）の
    // バージョンから生成された `CLI_VERSION` なので、現状ではフォールバックの文字列が manifest の
    // フィールドと一致してしまう。そのため manifest の参照処理を丸ごと削除しても、下の固定テストは緑のまま。
    // 読み取り関数を注入（DI）することで初めて、この仕組みが観測できるようになる。
    expect(reviewSandboxImage({}, () => 'manifest-image:test')).toBe(
      'manifest-image:test',
    );
    // ...and when the manifest cannot be found — the unusual install layout
    // the literal exists for — the argv still names something that resolves.
    // This is the branch the defect this PR fixes lived in: with no coverage,
    // reverting it to an unpullable name ships green.
    //
    // 日本語
    // …そして manifest が見つからない場合 — このリテラルが用意されている、珍しいインストール構成の場合 —
    // でも、argv には実在する（解決できる）イメージ名が入る。この PR が修正した不具合はまさにこの分岐にあった。
    // テストがなければ、pull できない名前に戻されても緑のまま出荷されてしまう。
    const fallback = reviewSandboxImage({}, () => undefined);
    expect(fallback).toBe(`ghcr.io/qwenlm/qwen-code:${CLI_VERSION}`);
    expect(fallback).not.toContain('/sandbox');
    expect(fallback).not.toContain(':latest');
  });

  it('defaults to the image this CLI actually ships with', () => {
    // Pinned against the MANIFEST, not against a spelling. The assertion this
    // replaces was `toContain('sandbox')`, which is how a default of
    // `ghcr.io/qwenlm/qwen-code/sandbox:latest` shipped: it contains the word,
    // it is not the CLI's image, and it does not resolve at all — an anonymous
    // manifest request answers 403 where the real one answers 200, so every
    // command of an opted-in review failed at image pull. Nineteen rounds of
    // argv-level review could not see it because no container was ever
    // started. The real image happens NOT to contain "sandbox", so the old
    // assertion would fail on the correct value and pass on the broken one.
    //
    // 日本語
    // 綴りではなく MANIFEST（package.json）に対して固定する。これが置き換えた以前のアサーションは
    // `toContain('sandbox')` で、そのせいで既定値 `ghcr.io/qwenlm/qwen-code/sandbox:latest` が出荷されてしまった。
    // この名前は単語を含んではいるが CLI のイメージではなく、そもそも解決できない — 匿名の manifest
    // リクエストに対し、本物は 200 を返すのにこちらは 403 を返すため、オプトインしたレビューのすべての
    // コマンドがイメージの pull で失敗していた。コンテナを一度も起動しなかったため、argv レベルの
    // レビューを 19 回重ねても気づけなかった。本物のイメージ名は偶然 "sandbox" を含まないので、
    // 古いアサーションは正しい値で失敗し、壊れた値で成功するという逆の結果になっていた。
    // 【補足】このディレクトリ（src/commands/review/lib）から 4 階層上が packages/cli の package.json。
    const manifest = JSON.parse(
      readFileSync(
        join(
          dirname(fileURLToPath(import.meta.url)),
          '..',
          '..',
          '..',
          '..',
          'package.json',
        ),
        'utf8',
      ),
    ) as { config?: { sandboxImageUri?: string } };
    expect(manifest.config?.sandboxImageUri).toBeTruthy();
    expect(reviewSandboxImage({})).toBe(manifest.config?.sandboxImageUri);
  });
});

// 【補足】'tiered'（段階的）方針のテスト群。tiered では PR の信頼度（prTrust: 共同作業者／外部など）と
// 変更内容のリスク（依存マニフェストの変更など）から実行クラス（executionClass）を決める:
//   - 'trusted-shared-kernel' : 低リスク → ホストとカーネルを共有する、強化済みコンテナで実行してよい
//   - 'hardware-isolated'     : 外部 PR や高リスク → VM 等のハードウェア分離が必要（無ければ拒否）
// 判定は sandbox-trust.ts の classifyReviewTrust() が行い、sandboxed-exec.ts がそれを使って
// 実行可否（sandboxVerdict）やレポート用の境界記述（describeExecutionBoundary）を作る。
// あわせて、コンテナの最小権限化フラグと、終了後のコンテナ回収（reap）の検証も扱う。
describe('tiered sandbox, container hardening, and verifiable reap', () => {
  // 【補足】(1) tiered は required より厳しい方針として扱われ、環境変数と設定のどちらに書かれても勝つこと。
  // (2) 封じ込めを左右する環境変数は、レビュー対象リポジトリの `.qwen/.env` から読み込まれないよう
  // ハードコードの除外リストに入っていること。リポジトリが自分で封じ込めを弱められては困るため。
  it('ranks tiered stricter than required and blocks repository env keys in hardcoded exclusions', () => {
    expect(
      sandboxPolicy({ QWEN_REVIEW_SANDBOX: 'tiered' }, { sandbox: 'required' }),
    ).toBe('tiered');
    expect(
      sandboxPolicy({ QWEN_REVIEW_SANDBOX: 'required' }, { sandbox: 'tiered' }),
    ).toBe('tiered');
    for (const key of [
      'QWEN_REVIEW_SANDBOX',
      'QWEN_REVIEW_SANDBOX_IMAGE',
      'QWEN_REVIEW_SANDBOX_BACKEND',
      'QWEN_REVIEW_FORCE_HARDWARE',
      'QWEN_REVIEW_VM_KERNEL',
      'QWEN_REVIEW_VM_ROOTFS',
      'QWEN_REVIEW_VM_BRIDGE_SOCKET',
      'QWEN_REVIEW_VM_PID_FILE',
      'QWEN_REVIEW_PROVIDER_VM_DRIVER',
      'QWEN_REVIEW_PROVIDER_VM_ENDPOINT',
      'QWEN_REVIEW_FCSANDBOX_TEMPLATE',
      'QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER',
      'QWEN_REVIEW_FORCE_HARDWARE_CAUSE',
    ]) {
      expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(key);
    }
  });

  // 【補足】すべてのコンテナ起動に最小権限のフラグが付くこと:
  // --cap-drop=ALL（Linux ケーパビリティを全剥奪）、no-new-privileges（setuid 等による権限昇格の禁止）、
  // --pids-limit（fork 爆弾などでプロセスを無制限に増やせないよう上限を設定）。
  it('adds least-privilege hardening flags to every containerCommand', () => {
    const { args } = containerCommand('npm test', {
      cwd: join(sep, 'repo', '.qwen', 'tmp', 'review-pr-1'),
      tmpDir: join(sep, 'repo', '.qwen', 'tmp'),
      kind: 'test',
      runtime: 'docker',
      image: 'example/image:tag',
      rootless: false,
      name: 'qwen-review-hardened',
    });
    expect(args).toContain('--cap-drop=ALL');
    expect(args).toContain('--security-opt=no-new-privileges:true');
    expect(args).toContain(`--pids-limit=${CONTAINER_PIDS_LIMIT}`);
  });

  // 【補足】reapContainer(runtime, name, spawn) は `docker rm -f` 後に `docker inspect` で
  // コンテナが本当に消えた／停止したかを確認する。spawnSync を偽関数で差し替え、各ケースを作る:
  //   - c1: rm 成功・inspect が「存在しない」→ clean
  //   - c2: rm 成功・inspect の Running が false → clean
  //   - c3: rm 成功・inspect の Running が true → failed（'still running'）。コンテナが残っている
  //   - c4: spawn 自体が例外 → failed（例外メッセージを detail に含める）
  //   - c5: Docker デーモンに接続できない → failed。「存在しない」と区別できないのに clean と報告しないこと
  // 回収の成否はレポートの teardownStatus に載るので、確認できないものを成功扱いしないことが重要。
  it('reapContainer verifies container absence/stop and flags still-running containers as failed', () => {
    const cleanRemoved = reapContainer('docker', 'c1', ((
      _cmd: string,
      a: string[],
    ) =>
      a[0] === 'rm'
        ? { status: 0, stdout: '', stderr: '' }
        : {
            status: 1,
            stdout: '',
            stderr: 'No such container',
          }) as typeof spawnSync);
    expect(cleanRemoved.status).toBe('clean');

    const cleanStopped = reapContainer('docker', 'c2', ((
      _cmd: string,
      a: string[],
    ) =>
      a[0] === 'rm'
        ? { status: 0, stdout: '', stderr: '' }
        : { status: 0, stdout: 'false\n', stderr: '' }) as typeof spawnSync);
    expect(cleanStopped.status).toBe('clean');

    const leaked = reapContainer('docker', 'c3', ((
      _cmd: string,
      a: string[],
    ) =>
      a[0] === 'rm'
        ? { status: 0, stdout: '', stderr: '' }
        : { status: 0, stdout: 'true\n', stderr: '' }) as typeof spawnSync);
    expect(leaked.status).toBe('failed');
    expect(leaked.detail).toContain('still running');

    const throwing = reapContainer('docker', 'c4', (() => {
      throw new Error('daemon gone');
    }) as unknown as typeof spawnSync);
    expect(throwing.status).toBe('failed');
    expect(throwing.detail).toContain('daemon gone');

    const daemonDown = reapContainer('docker', 'c5', ((
      _cmd: string,
      a: string[],
    ) =>
      a[0] === 'rm'
        ? {
            status: 1,
            stdout: '',
            stderr: 'Cannot connect to the Docker daemon',
          }
        : {
            status: 1,
            stdout: '',
            stderr: 'Cannot connect to the Docker daemon',
          }) as typeof spawnSync);
    expect(daemonDown.status).toBe('failed');
    expect(daemonDown.detail).toContain('Cannot connect to the Docker daemon');
  });

  // 【補足】sandboxVerdict(policy, env, probeRuntime, trustContext, ...) の tiered 時の判定:
  //   - 共同作業者（COLLABORATOR）の通常ファイル変更 → Docker コンテナでの実行を許可
  //   - 別リポジトリ（fork）からの外部 PR → Docker があっても拒否（理由に hardware-isolated と cross-repository-pr）
  //   - OWNER でも package.json（依存マニフェスト）を変更 → インストールスクリプト経由の攻撃リスクがあるので拒否
  //   - 方針が 'off' でも QWEN_REVIEW_FORCE_HARDWARE=1 なら拒否（操作者によるハードウェア分離の強制）
  it('tiered sandboxVerdict allows hardened container for low-risk collaborator PRs and refuses external/high-risk PRs even when Docker answers', () => {
    const trusted = sandboxVerdict('tiered', {}, () => 'docker', {
      isLocal: false,
      isCrossRepository: false,
      authorAssociation: 'COLLABORATOR',
      changedFiles: [{ path: 'packages/cli/src/foo.ts' }],
    });
    expect(trusted).toEqual({ kind: 'container', runtime: 'docker' });

    const external = sandboxVerdict('tiered', {}, () => 'docker', {
      isLocal: false,
      isCrossRepository: true,
      authorAssociation: 'NONE',
      changedFiles: [{ path: 'packages/cli/src/foo.ts' }],
    });
    expect(external.kind).toBe('refused');
    if (external.kind === 'refused') {
      expect(external.reason).toContain('hardware-isolated');
      expect(external.reason).toContain('cross-repository-pr');
    }

    const highRisk = sandboxVerdict('tiered', {}, () => 'docker', {
      isLocal: false,
      isCrossRepository: false,
      authorAssociation: 'OWNER',
      changedFiles: [{ path: 'package.json' }],
    });
    expect(highRisk.kind).toBe('refused');
    if (highRisk.kind === 'refused') {
      expect(highRisk.reason).toContain('dependency-manifest:package.json');
    }

    const forced = sandboxVerdict(
      'off',
      { QWEN_REVIEW_FORCE_HARDWARE: '1' },
      () => 'docker',
      { isLocal: true, changedFiles: [{ path: 'src/a.ts' }] },
      undefined,
      () => false,
    );
    expect(forced.kind).toBe('refused');
  });

  // 【補足】refuseHostExecutionPhase(): コンテナを使えない「ホストで直接実行するしかないフェーズ」を
  // 実行してよいか。null なら許可、文字列なら拒否理由。off/auto は許可、required/tiered/強制ハードウェアは拒否。
  // 拒否理由には、どの設定・どの信頼度判定が原因かを人が読める形で含めることも確認する。
  // 後半では describeExecutionBoundary() がレポート用の境界情報を正しく組み立てること
  // （信頼情報なしの 'off' は prTrust='unknown'・executionClass='unclassified'）も確認している。
  it('refuseHostExecutionPhase allows off/auto and refuses required/tiered/forceHardware', () => {
    expect(
      refuseHostExecutionPhase({
        policy: 'off',
        env: {},
        fileSourced: () => false,
      }),
    ).toBeNull();
    expect(
      refuseHostExecutionPhase({
        policy: 'auto',
        env: {},
        fileSourced: () => false,
      }),
    ).toBeNull();
    const reqMsg = refuseHostExecutionPhase({
      policy: 'required',
      env: {},
      fileSourced: () => false,
    });
    expect(reqMsg).toContain('review.sandbox is "required"');
    expect(reqMsg).not.toContain('unknown-pr-trust');

    const withTrustMsg = refuseHostExecutionPhase({
      policy: 'tiered',
      env: {},
      trustContext: {
        isLocal: false,
        isCrossRepository: true,
        changedFiles: [{ path: 'src/a.ts' }],
      },
      fileSourced: () => false,
    });
    expect(withTrustMsg).toContain('external -> hardware-isolated');
    expect(withTrustMsg).toContain('cross-repository-pr');

    expect(
      refuseHostExecutionPhase({
        policy: 'tiered',
        env: {},
        fileSourced: () => false,
      }),
    ).toContain('review.sandbox is "tiered"');
    expect(
      refuseHostExecutionPhase({
        policy: 'off',
        env: { QWEN_REVIEW_FORCE_HARDWARE: '1' },
        fileSourced: () => false,
      }),
    ).toContain('QWEN_REVIEW_FORCE_HARDWARE=1');

    const boundary = describeExecutionBoundary({
      policy: 'tiered',
      verdict: { kind: 'refused', reason: 'no hardware backend' },
      trustContext: {
        isLocal: false,
        isCrossRepository: true,
        changedFiles: [{ path: 'src/a.ts' }],
      },
      teardownStatus: 'not-applicable',
      env: {},
      fileSourced: () => false,
    });
    expect(boundary).toEqual({
      policy: 'tiered',
      prTrust: 'external',
      executionClass: 'hardware-isolated',
      backend: 'refused',
      escalationReasons: ['cross-repository-pr'],
      teardownStatus: 'not-applicable',
    });

    const unclassified = describeExecutionBoundary({
      policy: 'off',
      backend: 'direct',
      env: {},
      fileSourced: () => false,
    });
    expect(unclassified).toEqual({
      policy: 'off',
      prTrust: 'unknown',
      executionClass: 'unclassified',
      backend: 'direct',
      escalationReasons: [],
    });
  });

  // 【補足】QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER=1 は「外部 PR でもドキュメント等の低リスクな
  // 変更だけならコンテナ実行に格下げ（downgrade）してよい」という操作者のオプトイン。
  //   - オプトインあり → trusted-shared-kernel に格下げし、downgradeReasons で格下げを明示する
  //   - オプトインなし → hardware-isolated のまま
  //   - 同じ値でもレビュー対象リポジトリのファイル（.qwen/.env 等）由来（fileSourced が true）なら無視する。
  //     リポジトリ自身が自分への封じ込めを緩められないようにするため。
  it('discloses the external content-allowlist downgrade in the boundary only when opted in', () => {
    const trustContext = {
      isLocal: false,
      isCrossRepository: true,
      authorAssociation: 'NONE',
      changedFiles: [{ path: 'docs/guide.md' }],
    };
    const optedIn = describeExecutionBoundary({
      policy: 'tiered',
      backend: 'container',
      trustContext,
      env: { QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER: '1' },
      fileSourced: () => false,
    });
    expect(optedIn).toEqual({
      policy: 'tiered',
      prTrust: 'external',
      executionClass: 'trusted-shared-kernel',
      backend: 'container',
      escalationReasons: [],
      downgradeReasons: ['external-content-allowlist'],
    });
    const optedOut = describeExecutionBoundary({
      policy: 'tiered',
      verdict: { kind: 'refused', reason: 'no hardware backend' },
      trustContext,
      env: {},
      fileSourced: () => false,
    });
    expect(optedOut.executionClass).toBe('hardware-isolated');
    expect(optedOut.downgradeReasons).toBeUndefined();
    const repoSourced = describeExecutionBoundary({
      policy: 'tiered',
      verdict: { kind: 'refused', reason: 'no hardware backend' },
      trustContext,
      env: { QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER: '1' },
      fileSourced: (k) => k === 'QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER',
    });
    expect(repoSourced.executionClass).toBe('hardware-isolated');
    expect(repoSourced.downgradeReasons).toBeUndefined();
  });

  // 【補足】CI の能力確認スクリプト .github/scripts/ensure-tiered-review-cli.sh には、tiered レビューが
  // 動くかを確かめるためのフィクスチャのプラン（plan.json）が JSON リテラルとして埋め込まれている。
  // そのリテラルを実際に読み出し、本物の読み取り関数 trustInputFromPlan() と分類関数
  // classifyReviewTrust() に通して、期待どおりの信頼度・実行クラスになることを確認する
  // （スクリプト側とアプリ側の「暗黙の契約」のずれを検知する）。
  it('the capability-gate fixture plan reads through the real plan reader and its CONTENT drives the class (R4-1 / N1)', () => {
    // F1: read the gate script's OWN plan literal instead of copying its shape,
    // so an edit to the script's fixture (drop diffStat / authorAssociation)
    // reds this test through the real reader.
    //
    // 日本語
    // F1: 形をコピーするのではなく、ゲートスクリプト自身のプランリテラルを読む。こうすると、スクリプトの
    // フィクスチャを編集（diffStat や authorAssociation を削除）したとき、本物の読み取り関数を通じて
    // このテストが赤（失敗）になる。
    // 【補足】正規表現で `printf '{"pr":0...}\n' "$wt"` の行から JSON 部分（キャプチャグループ 1）を取り出す。
    const script = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../../.github/scripts/ensure-tiered-review-cli.sh',
          import.meta.url,
        ),
      ),
      'utf8',
    );
    const literal = script.match(/printf '(\{"pr":0.*\})\\n' "\$wt"/)?.[1];
    expect(literal).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), 'qwen-gate-fixture-plan-'));
    const planPath = join(dir, 'plan.json');
    // Parse first, then assign the worktree through JSON.stringify so win32
    // backslash paths cannot break the literal's JSON escapes (round-8 #6).
    //
    // 日本語
    // 先に JSON として解析し、その後で JSON.stringify を通して worktree を代入する。こうすれば
    // win32 のバックスラッシュ区切りのパスが、リテラル中の JSON エスケープを壊すことがない（round-8 #6）。
    // 【補足】'%s' は printf の書式指定子。文字列置換でパスを直接埋め込むと `C:\...` の `\` が
    // JSON のエスケープ文字と解釈されて壊れるため、いったんプレースホルダーで解析している。
    const planObj = JSON.parse(
      (literal as string).replace('%s', 'WT_PLACEHOLDER'),
    ) as { worktree?: string };
    planObj.worktree = join(dir, 'wt');
    writeFileSync(planPath, JSON.stringify(planObj));
    const plan = JSON.parse(readFileSync(planPath, 'utf8'));
    // Pin the script literal's own completeness advertising: the reader only
    // consults diffStat when diffPath is null, so assert the literal directly.
    //
    // 日本語
    // スクリプトのリテラル自身が「ファイル一覧は完全である」と示していることを固定する。読み取り関数は
    // diffPath が null のときにしか diffStat を参照しないので、リテラルを直接検証する。
    // 【補足】diffStat.files と files の件数が一致していれば、変更ファイル一覧が途中で切れていない
    // （partialFileList ではない）とみなされる。一覧が不完全だと高リスク扱いになり分類が変わってしまう。
    expect(plan.diffStat).toBeDefined();
    expect(plan.diffStat.files).toBe(plan.files.length);
    try {
      const trustContext = trustInputFromPlan(planPath);
      expect(trustContext).toBeDefined();
      // Pin the parsed shape, not just "defined".
      // （「定義されている」だけでなく、解析結果の中身まで固定する）
      expect(trustContext?.isCrossRepository).toBe(false);
      expect(trustContext?.authorAssociation).toBe('MEMBER');
      expect(trustContext?.changedFiles?.map((f) => f.path)).toEqual([
        'src/a.ts',
      ]);
      expect(trustContext?.partialFileList).not.toBe(true);
      // Without the force switch the plan CONTENT must classify as a trusted
      // collaborator; a drifted plan (unknown association) would not.
      //
      // 日本語
      // 強制スイッチなしでは、プランの「中身」によって信頼できる共同作業者として分類されなければならない。
      // 内容がずれたプラン（関係性が不明）ならそうはならない。
      // 【補足】その後、QWEN_REVIEW_FORCE_HARDWARE=1 を付けた場合は hardware-isolated に昇格し、
      // ハードウェアバックエンドが無いので backend='refused'、昇格理由に operator-force-hardware が入ることを確認する。
      const unforced = classifyReviewTrust(trustContext, {}, () => false);
      expect(unforced.prTrust).toBe('collaborator');
      expect(unforced.executionClass).toBe('trusted-shared-kernel');
      const boundary = describeExecutionBoundary({
        policy: 'tiered',
        verdict: { kind: 'refused', reason: 'no hardware backend' },
        trustContext,
        env: { QWEN_REVIEW_SANDBOX: 'tiered', QWEN_REVIEW_FORCE_HARDWARE: '1' },
        fileSourced: () => false,
      });
      expect(boundary.policy).toBe('tiered');
      expect(boundary.executionClass).toBe('hardware-isolated');
      expect(boundary.backend).toBe('refused');
      expect(boundary.escalationReasons).toContain('operator-force-hardware');
      // Negative cells: an unreadable plan or one missing authorAssociation
      // must NOT classify as a trusted collaborator even without force.
      //
      // 日本語
      // 否定側のケース: 読めないプランや authorAssociation が欠けたプランは、強制スイッチがなくても
      // 信頼できる共同作業者として分類されてはならない（情報不足は安全側＝ハードウェア分離に倒す）。
      // 【補足】`const { authorAssociation: _drop, ...noAssoc } = plan;` は分割代入で
      // authorAssociation だけを取り除いた残りのオブジェクトを作る書き方（_drop は使わない変数）。
      const missing = trustInputFromPlan(join(dir, 'does-not-exist.json'));
      expect(classifyReviewTrust(missing, {}, () => false).executionClass).toBe(
        'hardware-isolated',
      );
      const { authorAssociation: _drop, ...noAssoc } = plan;
      const noAssocPath = join(dir, 'plan-no-assoc.json');
      writeFileSync(noAssocPath, JSON.stringify(noAssoc));
      const noAssocCtx = trustInputFromPlan(noAssocPath);
      expect(noAssocCtx?.authorAssociation).toBeUndefined();
      expect(
        classifyReviewTrust(noAssocCtx, {}, () => false).executionClass,
      ).toBe('hardware-isolated');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】実際のプランファイル（外部 PR・docs/guide.md だけの変更）を書き出し、
  // ファイル読み込み → 信頼度判定 → 境界記述 までを通しで確認する（エンドツーエンド）。
  // オプトインがあれば trusted-shared-kernel に格下げ、なければ hardware-isolated のまま。
  it('a real external docs-only plan file plus the opt-in downgrades end to end (R2-5)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-downgrade-plan-'));
    const planPath = join(dir, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        pr: 7,
        head: 'h',
        base: 'b',
        mergeBase: 'b',
        isCrossRepository: true,
        authorAssociation: 'NONE',
        diffStat: { files: 1, added: 1, deleted: 0 },
        files: [
          { path: 'docs/guide.md', added: 1, deleted: 0, mode: '100644' },
        ],
        worktree: join(dir, '.qwen', 'tmp', 'review-pr-7'),
      }),
    );
    try {
      const trustContext = trustInputFromPlan(planPath);
      const boundary = describeExecutionBoundary({
        policy: 'tiered',
        backend: 'container',
        trustContext,
        env: { QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER: '1' },
        fileSourced: () => false,
      });
      expect(boundary.prTrust).toBe('external');
      expect(boundary.executionClass).toBe('trusted-shared-kernel');
      expect(boundary.downgradeReasons).toEqual(['external-content-allowlist']);
      const off = describeExecutionBoundary({
        policy: 'tiered',
        verdict: { kind: 'refused', reason: 'no hardware backend' },
        trustContext,
        env: {},
        fileSourced: () => false,
      });
      expect(off.executionClass).toBe('hardware-isolated');
      expect(off.downgradeReasons).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】格下げされたがコンテナランタイムも無くて結局拒否された場合、その拒否理由の文に
  // 格下げの原因（external-content-allowlist）と実行クラスが含まれること。利用者が理由を追えるようにするため。
  it('a downgraded refusal names the downgrade cause in its suffix (R2-6)', () => {
    const trustContext = {
      isLocal: false,
      isCrossRepository: true,
      authorAssociation: 'NONE',
      changedFiles: [{ path: 'docs/guide.md' }],
    };
    const verdict = sandboxVerdict(
      'tiered',
      { QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER: '1' },
      () => null,
      trustContext,
      undefined,
      () => false,
    );
    // With the opt-in the class is trusted-shared-kernel; without a container
    // runtime the verdict refuses and the suffix must name the downgrade.
    // オプトインがあれば実行クラスは trusted-shared-kernel になるが、コンテナランタイムがない
    // （probe が null を返す）ので判定は拒否となり、その理由の末尾で格下げに言及しなければならない。
    // 【補足】`if (verdict.kind === 'refused')` は判別可能ユニオン（discriminated union）の型の絞り込み。
    // この if の中でだけ verdict.reason にアクセスできる（Java の instanceof パターンマッチに近い）。
    expect(verdict.kind).toBe('refused');
    if (verdict.kind === 'refused') {
      expect(verdict.reason).toContain('external-content-allowlist');
      expect(verdict.reason).toContain('trusted-shared-kernel');
    }
  });

  // 【補足】上と同じ要件を、ホスト実行フェーズの拒否理由（refuseHostExecutionPhase）にも適用する。
  it('the host-phase refusal suffix also names the downgrade cause (round-8 #3)', () => {
    const reason = refuseHostExecutionPhase({
      policy: 'tiered',
      env: { QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER: '1' },
      trustContext: {
        isLocal: false,
        isCrossRepository: true,
        authorAssociation: 'NONE',
        changedFiles: [{ path: 'docs/guide.md' }],
      },
      fileSourced: () => false,
    });
    expect(reason).toContain('external-content-allowlist');
    expect(reason).toContain('trusted-shared-kernel');
  });

  // 【補足】handOffRefused(): ツールチェーンが 'unsupported'（アダプターが対応していない）ため、
  // インストール・ビルドをエージェント自身のシェルに引き渡す（hand-off）場合に、それを拒否すべきか。
  // 引き渡し先の実行は何にも隔離されないので、tiered や強制ハードウェア指定では拒否（true）、
  // auto では封じ込めは努力目標なので許可（false）。
  it('handOffRefused also rejects unsupported hand-offs under tiered and forceHardware', () => {
    expect(handOffRefused('unsupported', 'tiered', {}, () => false)).toBe(true);
    expect(
      handOffRefused(
        'unsupported',
        'off',
        { QWEN_REVIEW_FORCE_HARDWARE: '1' },
        () => false,
      ),
    ).toBe(true);
    expect(handOffRefused('unsupported', 'auto', {}, () => false)).toBe(false);
  });
});
