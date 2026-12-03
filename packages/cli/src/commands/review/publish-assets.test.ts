/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: publish-assets.ts（`qwen review publish-assets`）の単体テスト。
// このコマンドは PR レビューの証拠画像を、利用者が指定したアセット用リポジトリ（QWEN_REVIEW_ASSETS_REPO）に
// GitHub Contents API で push し、コミット SHA 固定の URL を返す。テストの主眼は次の 3 点:
//   1. ゲート: 書き込み先の指定・投稿の認可（--comment / review.comment 設定 / --user-authorized）・
//      PR 番号とホストの紐付けが揃わない限り、exit 3 で何も書かない
//   2. 検証: 拡張子と中身（マジックバイト）が画像でないファイルが 1 つでもあれば一括で拒否（all-or-nothing）
//   3. GitHub API の扱い: ブランチ作成・既存パスの再試行・エラーを握りつぶさない・Enterprise ホストのルーティング
// 実際の gh コマンド（./lib/gh.js）と標準出力/標準エラー（../../utils/stdioHelpers.js）、設定読み込み
// （../../config/settings.js）はすべてモックし、ネットワークにも開発者の環境にも依存しないようにしている。
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// 【補足】vi.hoisted() で作ったモック関数は、vi.mock() のファクトリ（ファイル先頭に巻き上げられて実行される）から
// 参照できる。通常の const だと、巻き上げられた vi.mock の時点ではまだ初期化されておらず参照できない。
// ghMock = 読み取り系の gh 呼び出し、ghWithInputMock = 再試行付きの書き込み（ghWithInputRetried）、
// ghWithInputPlainMock = 再試行なしの書き込み（ghWithInput。submit 用でこのコマンドは使ってはいけない）。
const ghMock = vi.hoisted(() => vi.fn((..._args: string[]) => ''));
const ghWithInputMock = vi.hoisted(() =>
  vi.fn((_input: string, ..._rest: string[]) => ''),
);
const ghWithInputPlainMock = vi.hoisted(() =>
  vi.fn((_input: string, ..._rest: string[]) => ''),
);
vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/gh.js')>();
  return {
    ...actual,
    gh: ghMock,
    // Two DISTINCT mocks: aliasing them hid which function a write actually
    // used, and the retry-vs-not split is the point of having two.
    // 日本語
    // 2 つの「別々の」モックにする: 同じモックを共有すると、書き込みが実際にどちらの関数を使ったか
    // 見分けられなくなる。再試行するか否かの区別こそが 2 つある理由である。
    ghWithInput: ghWithInputPlainMock,
    ghWithInputRetried: ghWithInputMock,
    setGhHost: setGhHostMock,
  };
});

// 【補足】setGhHostMock は上の vi.mock ファクトリより後で定義されているが、ファクトリはモジュールが
// 初めて import されたとき（下の await import）に実行されるので、その時点では初期化済みで問題ない。
// setGhHost は GitHub Enterprise などの接続先ホストを切り替える関数。
const setGhHostMock = vi.hoisted(() => vi.fn((_h: string) => {}));

// 【補足】標準出力・標準エラーへの書き込みを横取りし、コマンドが出す JSON 結果や拒否理由を検査できるようにする。
const stderrSpy = vi.hoisted(() => vi.fn((_line: string) => {}));
const stdoutSpy = vi.hoisted(() => vi.fn((_line: string) => {}));
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: stdoutSpy,
  writeStderrLine: stderrSpy,
}));

// The handler resolves `review.comment` through `operatorReviewSettings` —
// pin the view it reads so the wiring leg below does not depend on the
// running developer's settings.json. The direct refusal assertions call
// runPublishAssets and never touch this mock; the handler-path tests below
// do.
//
// 日本語
// ハンドラーは `review.comment` を `operatorReviewSettings` 経由で解決する。ハンドラー経由の検証が
// 実行中の開発者の settings.json に依存しないよう、読み取る値をここで固定する。直接の拒否アサーションは
// runPublishAssets を呼ぶのでこのモックに触れないが、下のハンドラー経由のテストは触れる。
const reviewSettingsMock = vi.hoisted(() =>
  vi.fn((): Record<string, unknown> => ({})),
);
vi.mock('../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settings.js')>();
  return {
    ...actual,
    // The production call carries `{ skipWorkspaceSettings: true }` — the
    // authorisation default resolves from operator scopes only. A caller that
    // forgets the flag reads the workspace-polluted view instead; the guards
    // that redden are submit.test.ts's handler-level refusal test,
    // review-settings.test.ts's direct assertion, and this file's
    // handler-level refusal test. The direct runPublishAssets refusals
    // bypass the handler.
    //
    // 日本語
    // 本番の呼び出しは `{ skipWorkspaceSettings: true }` を渡す — 認可の既定値はオペレーター（ユーザー/システム）
    // スコープだけから解決する。このフラグを忘れた呼び出し側は、ワークスペースで汚染され得るビューを読んでしまう。
    // それを検出して赤くなる（失敗する）のは submit.test.ts のハンドラー単位の拒否テスト、
    // review-settings.test.ts の直接アサーション、そしてこのファイルのハンドラー単位の拒否テスト。
    // runPublishAssets を直接呼ぶ拒否テストはハンドラーを経由しない。
    // 【補足】フラグ無しで呼ばれると comment:true を返すように仕込んである。PR 側リポジトリの
    // .qwen/settings.json が「投稿してよい」と決められてしまう脆弱性を、テストで検出するための罠。
    loadSettings: vi.fn((...callArgs: unknown[]) => {
      const opts = callArgs[1] as
        | { skipWorkspaceSettings?: boolean }
        | undefined;
      return {
        merged: {
          review: opts?.skipWorkspaceSettings
            ? reviewSettingsMock()
            : { attribution: false, comment: true, effort: 'low' },
        },
      };
    }),
  };
});

// 【補足】モック定義が済んでから対象モジュールを動的 import する（トップレベル await）。
// runPublishAssets はゲート〜アップロードを行う本体関数、publishAssetsCommand は yargs のコマンド定義。
const { runPublishAssets, publishAssetsCommand } = await import(
  './publish-assets.js'
);

// A 1x1 PNG, enough bytes to be a plausible file and stable to hash.
// 日本語: 1x1 ピクセルの PNG。もっともらしいファイルとして十分なバイト数があり、ハッシュも安定する。
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
    '1f15c4890000000d49444154789c626001000000ffff03000006000557' +
    'bfabd40000000049454e44ae426082',
  'hex',
);

describe('publish-assets', () => {
  // 【補足】基本の振る舞いを検証するブロック。各テストの前に「PR 8346 に --comment で認可済み」の
  // 引数ファイルとアセットリポジトリ owner/assets を用意し、環境変数とモックをリセットする。
  let dir: string;
  let argsFile: string;
  let savedSessionId: string | undefined;
  let savedGhHostMain: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'publish-assets-'));
    argsFile = join(dir, 'args.txt');
    writeFileSync(argsFile, '8346 --comment\n');
    process.env['QWEN_REVIEW_ASSETS_REPO'] = 'owner/assets';
    // The skillArgs test seam is honoured only when no session id is present;
    // running this suite from inside an active Qwen Code session would
    // otherwise route the gate at the real session-scoped path and fail eight
    // of these tests for reasons that have nothing to do with the code.
    //
    // 日本語
    // skillArgs というテスト用の差し込み口（seam）は、セッション ID が無いときだけ有効になる。
    // 稼働中の Qwen Code セッション内でこのスイートを実行すると、ゲートが本物のセッション単位のパスを向いてしまい、
    // コードと無関係な理由で 8 つのテストが失敗する。
    savedSessionId = process.env['QWEN_CODE_SESSION_ID'];
    delete process.env['QWEN_CODE_SESSION_ID'];
    // GH_HOST is an input to this command (effectiveHost); a developer's or
    // dogfooding session's exported value must not leak into URL assertions.
    // 日本語
    // GH_HOST はこのコマンドの入力（effectiveHost）である。開発者やドッグフーディング中のセッションが
    // export している値が URL のアサーションに漏れ込んではならない。
    savedGhHostMain = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    reviewSettingsMock.mockReturnValue({});
    ghMock.mockReset();
    ghWithInputMock.mockReset();
    // mockReset, not mockClear: a sibling block's persistent
    // mockImplementation (the malformed-GH_HOST test) survives mockClear.
    // 日本語
    // mockClear ではなく mockReset を使う: 兄弟ブロックが設定した永続的な mockImplementation
    // （不正な GH_HOST のテスト）は mockClear では消えない。
    // 【補足】mockClear は呼び出し履歴だけを消し、mockReset は実装（mockImplementation）まで初期化する。
    setGhHostMock.mockReset();
    stdoutSpy.mockClear();
    stderrSpy.mockClear();
    process.exitCode = undefined;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env['QWEN_REVIEW_ASSETS_REPO'];
    if (savedSessionId !== undefined) {
      process.env['QWEN_CODE_SESSION_ID'] = savedSessionId;
    }
    if (savedGhHostMain !== undefined) {
      process.env['GH_HOST'] = savedGhHostMain;
    } else delete process.env['GH_HOST'];
    process.exitCode = undefined;
  });

  // 【補足】PNG を一時ディレクトリに書いてそのパスを返すヘルパー。
  function pngFile(name: string): string {
    const p = join(dir, name);
    writeFileSync(p, PNG);
    return p;
  }

  // 【補足】GitHub API が全部成功する状況を作るヘルパー。
  function happyGh(): void {
    // Branch exists; PUTs succeed; the post-upload head read answers the sha.
    // 日本語: ブランチは存在し、PUT は成功し、アップロード後の head 読み取りは SHA を返す。
    ghMock.mockImplementation((...args: string[]) =>
      args.includes('.object.sha') ? 'headsha1234567890' : '{}',
    );
    ghWithInputMock.mockImplementation(() => '{}');
  }

  // 【補足】runPublishAssets を既定引数で直接呼ぶヘルパー。overrides で一部だけ差し替える。
  // `as never` は型チェックを黙らせるキャストで、テスト用の不完全な引数でも渡せるようにしている。
  function run(overrides: Record<string, unknown> = {}): void {
    runPublishAssets({
      pr: 8346,
      reviewedRepo: undefined,
      files: undefined,
      findings: undefined,
      findingsOut: undefined,
      out: join(dir, 'manifest.json'),
      host: undefined,
      userAuthorized: false,
      skillArgs: argsFile,
      ...overrides,
    } as never);
  }

  // The handler-path counterpart of run(): every handler-level leg calls
  // this, so the yargs-facing argument shape lives in exactly one place and
  // a one-leg-only edit (a renamed key silenced by the `as never` cast) is
  // structurally impossible.
  //
  // 日本語
  // run() のハンドラー経由版: ハンドラー単位のすべての検証がこれを呼ぶので、yargs に渡る引数の形は
  // ちょうど 1 か所にまとまり、片方だけの修正（`as never` キャストで黙殺されるキー名の変更）は構造的に起こり得ない。
  // 【補足】yargs のキーはケバブケース（'user-authorized' 等）で渡し、ハンドラー内部での変換も含めて検証する。
  async function runHandler(
    overrides: Record<string, unknown> = {},
  ): Promise<void> {
    await publishAssetsCommand.handler?.({
      _: [],
      $0: 'qwen',
      pr: 8346,
      files: [pngFile('a.png')],
      out: join(dir, 'manifest.json'),
      'user-authorized': false,
      'skill-args': argsFile,
      ...overrides,
    } as never);
  }

  it('refuses without a designated repo — exit 3, nothing written', () => {
    // 【補足】書き込み先リポジトリの環境変数が無ければ、何も書かずに exit 3 と {"published":false} を返す。
    delete process.env['QWEN_REVIEW_ASSETS_REPO'];
    run({ files: [pngFile('a.png')] });
    expect(process.exitCode).toBe(3);
    expect(ghWithInputMock).not.toHaveBeenCalled();
    expect(stdoutSpy).toHaveBeenCalledWith(
      JSON.stringify({ published: false }),
    );
  });

  it('refuses an unauthorised run — same gate as submit, exit 3', () => {
    // 【補足】引数ファイルに --comment が無い = レビュー投稿の認可が無い実行。submit と同じゲートで拒否される。
    writeFileSync(argsFile, '8346\n'); // no --comment （--comment なし）
    run({ files: [pngFile('a.png')] });
    expect(process.exitCode).toBe(3);
    expect(ghWithInputMock).not.toHaveBeenCalled();
    const why = (stderrSpy.mock.calls.map((c) => c[0]) as string[]).join(' ');
    expect(why).toContain('not authorised');
  });

  it('refuses an all-whitespace --host — the write must not retarget (exit 3)', () => {
    // The round-6 Critical: a whitespace-only --host resolves to '' (falsy),
    // which would skip the routing setGhHost and silently write to the
    // env/default host while authorisation bound another. The raw-flag
    // validation must refuse it before any gh call. setGhHost's documented
    // TypeError fires for the whitespace value (mocked here as in the
    // malformed-GH_HOST test).
    //
    // 日本語
    // ラウンド 6 の Critical: 空白だけの --host は ''（falsy）に解決され、ホストを切り替える setGhHost の呼び出しを
    // 飛ばしてしまい、認可は別ホストに紐付いているのに env/既定のホストへ黙って書き込む。生フラグの検証で
    // gh を呼ぶ前に拒否しなければならない。空白の値に対しては setGhHost の文書化された TypeError が発生する
    // （ここでは不正な GH_HOST のテストと同様にモックしている）。
    setGhHostMock.mockImplementationOnce(() => {
      throw new TypeError('--host must be a hostname');
    });
    run({ files: [pngFile('a.png')], host: ' ' });
    expect(process.exitCode).toBe(3);
    expect(ghWithInputMock).not.toHaveBeenCalled();
    expect(ghMock).not.toHaveBeenCalled();
    const why = (stderrSpy.mock.calls.map((c) => c[0]) as string[]).join(' ');
    expect(why).toContain('(from --host)');
    expect(stdoutSpy).toHaveBeenCalledWith(
      JSON.stringify({ published: false }),
    );
  });

  it('binds authorisation to the target PR, not to a mood', () => {
    // 【補足】認可は「どの PR か」に紐付く。引数ファイルが PR 999 用なら、PR 8346 への公開は拒否される。
    writeFileSync(argsFile, '999 --comment\n');
    run({ files: [pngFile('a.png')] });
    expect(process.exitCode).toBe(3);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('publishes with --user-authorized when no args file authorises', () => {
    // 【補足】引数ファイルに --comment が無くても、--user-authorized（利用者がその場で明示的に許可）があれば公開する。
    writeFileSync(argsFile, '8346\n');
    happyGh();
    run({ files: [pngFile('a.png')], userAuthorized: true });
    expect(process.exitCode).toBeUndefined();
    expect(ghWithInputMock).toHaveBeenCalled();
  });

  it('the standing review.comment setting authorises publishing without --comment', () => {
    // The two callers of the shared gate must agree on what authorises a
    // run: submit accepts the setting, so publish-assets must too — or a
    // run that posts the review still refuses to publish its evidence.
    //
    // 日本語
    // 共有ゲートの 2 つの呼び出し元（submit と publish-assets）は、何が実行を認可するかで一致しなければならない:
    // submit がこの設定を受け入れるなら publish-assets も受け入れる必要がある。さもないと、レビューを投稿する
    // 実行がその証拠の公開だけを拒否してしまう。
    writeFileSync(argsFile, '8346\n'); // no --comment （--comment なし）
    happyGh();
    run({ files: [pngFile('a.png')], defaultComment: true });
    expect(process.exitCode).toBeUndefined();
    expect(ghWithInputMock).toHaveBeenCalled();
  });

  it('wires the standing review.comment setting through the handler', async () => {
    // Wiring leg: dropping `defaultComment` from the handler call leaves the
    // direct runPublishAssets test green while production refuses. The
    // workspace-polluted mock stands guard on the scope flag at the same
    // time — it answers a flag-less call with comment:true.
    //
    // 日本語
    // 配線（wiring）の検証: ハンドラーの呼び出しから `defaultComment` が抜けると、runPublishAssets を直接呼ぶ
    // テストは緑のまま本番では拒否される。同時に、ワークスペース汚染モックがスコープフラグの番をしている —
    // フラグ無しの呼び出しには comment:true を返す。
    writeFileSync(argsFile, '8346\n'); // no --comment （--comment なし）
    reviewSettingsMock.mockReturnValue({ comment: true });
    happyGh();
    await runHandler({ files: [pngFile('wired.png')] });
    expect(process.exitCode).toBeUndefined();
    expect(ghWithInputMock).toHaveBeenCalled();
  });

  it('the handler refuses when neither flag nor setting authorises — the polluted view must not decide', async () => {
    // The refusal counterpart of the wiring leg above: setting off, no
    // `--comment` in the recorded arguments. If the handler's loadSettings
    // call drops `skipWorkspaceSettings`, the workspace-polluted mock view
    // answers comment:true and this refusal becomes a publish — the exact
    // regression review-settings.ts documents (a repository-controlled
    // .qwen/settings.json deciding to publish for every reviewer).
    //
    // 日本語
    // 上の配線テストの拒否版: 設定はオフ、記録された引数に `--comment` も無い。ハンドラーの loadSettings 呼び出しが
    // `skipWorkspaceSettings` を落とすと、ワークスペース汚染モックのビューが comment:true を返し、この拒否が公開に
    // 変わってしまう — review-settings.ts が文書化しているまさにその退行（リポジトリが管理する
    // .qwen/settings.json が全レビュアーに対して公開を決めてしまう）。
    writeFileSync(argsFile, '8346\n'); // no --comment （--comment なし）
    reviewSettingsMock.mockReturnValue({}); // setting off （設定オフ）
    happyGh();
    await runHandler({ files: [pngFile('refused.png')] });
    expect(process.exitCode).toBe(3);
    expect(ghWithInputMock).not.toHaveBeenCalled();
    expect(ghMock).not.toHaveBeenCalled();
  });

  it('publishes, writes a manifest with commit-pinned URLs', () => {
    // 【補足】正常系: マニフェスト（manifest.json）に、リポジトリ・ブランチ `pr-assets/<PR>-review`・コミット SHA・
    // 各ファイルの URL（raw/<SHA>/<remotePath> 形式）が記録され、remotePath は「内容ハッシュ12桁-元ファイル名」になる。
    happyGh();
    const f = pngFile('evidence.png');
    run({ files: [f] });
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(
      readFileSync(join(dir, 'manifest.json'), 'utf8'),
    );
    expect(manifest.repo).toBe('owner/assets');
    expect(manifest.branch).toBe('pr-assets/8346-review');
    expect(manifest.commitSha).toBe('headsha1234567890');
    expect(manifest.published).toHaveLength(1);
    const p = manifest.published[0];
    expect(p.file).toBe(f);
    expect(p.url).toBe(
      `https://github.com/owner/assets/raw/headsha1234567890/${p.remotePath}`,
    );
    expect(p.remotePath).toMatch(/^8346-review\/[0-9a-f]{12}-evidence\.png$/);
    expect(stdoutSpy).toHaveBeenCalledWith(
      JSON.stringify({ published: true, count: 1 }),
    );
    // Every write in this command is idempotent and must ride the RETRIED
    // variant; the non-retrying ghWithInput is submit's, not ours.
    // 日本語
    // このコマンドの書き込みはすべて冪等（idempotent）なので「再試行付き」の版を使わなければならない。
    // 再試行しない ghWithInput は submit 用で、このコマンド用ではない。
    expect(ghWithInputPlainMock).not.toHaveBeenCalled();
  });

  it('creates the branch when missing, from the default branch head', () => {
    // First ref lookup throws (missing branch); the creation path then asks
    // for the default branch and its head; the post-upload head read follows.
    // 日本語
    // 最初の ref 参照は例外を投げる（ブランチが無い）。作成経路では次に既定ブランチ名とその head を問い合わせ、
    // 最後にアップロード後の head 読み取りが続く。
    // 【補足】mockImplementationOnce を連ねると、呼び出し順に 1 回ずつ異なる応答を返せる。
    ghMock
      .mockImplementationOnce(() => {
        throw new Error('HTTP 404');
      })
      .mockImplementationOnce(() => 'main')
      .mockImplementationOnce(() => 'basesha')
      .mockImplementationOnce(() => 'headsha1234567890');
    ghWithInputMock.mockImplementation(() => '{}');
    run({ files: [pngFile('a.png')] });
    expect(process.exitCode).toBeUndefined();
    const createCall = (ghWithInputMock as Mock).mock.calls[0];
    expect(JSON.parse(createCall[0] as string)).toEqual({
      ref: 'refs/heads/pr-assets/8346-review',
      sha: 'basesha',
    });
    // Ref paths keep their slashes literal — GitHub's documented form; %2F
    // routes inconsistently and a 404 here would 422 the create on re-runs.
    // 日本語
    // ref のパスはスラッシュをそのまま残す — GitHub の文書化された形式。%2F はルーティングが一貫せず、
    // ここで 404 になると再実行時のブランチ作成が 422 になってしまう。
    const refCall = (ghMock as Mock).mock.calls[0];
    expect(refCall[1]).toBe(
      'repos/owner/assets/git/ref/heads/pr-assets/8346-review',
    );
    expect(String(refCall[1])).not.toContain('%2F');
  });

  it('retries an existing path with its blob sha — idempotent re-run', () => {
    // 【補足】同じパスのファイルが既に存在すると PUT は 422（sha が必要）になる。その場合は既存 blob の sha を
    // 調べて付け直し再試行する。これで同じ証拠を再公開しても失敗しない（冪等な再実行）。
    ghMock.mockImplementation((...args: string[]) => {
      // branch ref exists; content sha lookup answers the retry
      // 日本語: ブランチ ref は存在し、内容の sha 参照が再試行に答える。
      if (String(args[1] ?? '').includes('/contents/')) return 'blobsha';
      if (args.includes('.object.sha')) return 'headsha1234567890';
      return '{}';
    });
    ghWithInputMock
      .mockImplementationOnce(() => {
        throw new Error('HTTP 422: sha required');
      })
      .mockImplementationOnce(() => '{}');
    run({ files: [pngFile('a.png')] });
    expect(process.exitCode).toBeUndefined();
    const retry = JSON.parse(
      (ghWithInputMock as Mock).mock.calls[1][0] as string,
    );
    expect(retry.sha).toBe('blobsha');
  });

  it('rethrows a non-exists PUT failure instead of burying it in a sha lookup', () => {
    // A 401 answered by a catch-all retry would surface as a confusing
    // secondary error from the contents GET; the original must be the error.
    // 日本語
    // 何でも拾う catch-all の再試行で 401 に応答すると、contents GET からの紛らわしい二次エラーとして表面化してしまう。
    // 元のエラーこそが報告されるべきである。
    ghMock.mockImplementation((...args: string[]) =>
      args.includes('.object.sha') ? 'headsha1234567890' : '{}',
    );
    ghWithInputMock.mockImplementation(() => {
      throw new Error('HTTP 401: Bad credentials');
    });
    expect(() => run({ files: [pngFile('a.png')] })).toThrow(/401/);
    // Exactly one PUT attempt — no retry, no contents lookup.
    // 日本語: PUT はちょうど 1 回 — 再試行も contents 参照も無い。
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
  });

  it('authorises a URL-shaped --comment without binding it to the assets repo', () => {
    // The reviewed repo (from the URL) differs from the fork-hosted assets
    // repo; the designation itself is the consent for the destination, so the
    // gate binds the PR number, not the assets repo.
    //
    // 日本語
    // （URL から得た）レビュー対象リポジトリは、フォークでホストされるアセットリポジトリとは異なる。
    // 書き込み先の指定そのものが書き込み先への同意なので、ゲートは PR 番号を紐付け、アセットリポジトリは紐付けない。
    writeFileSync(
      argsFile,
      'https://github.com/reviewed/upstream/pull/8346 --comment\n',
    );
    happyGh();
    run({ files: [pngFile('a.png')] });
    expect(process.exitCode).toBeUndefined();
    expect(ghWithInputMock).toHaveBeenCalled();
  });

  it('binds --reviewed-repo against a URL-shaped authorisation when given', () => {
    // 【補足】--reviewed-repo が与えられた場合は、URL 形式の認可に含まれるリポジトリ（reviewed/upstream）と
    // 一致しなければ拒否する。
    writeFileSync(
      argsFile,
      'https://github.com/reviewed/upstream/pull/8346 --comment\n',
    );
    happyGh();
    run({ files: [pngFile('a.png')], reviewedRepo: 'someone/else' });
    expect(process.exitCode).toBe(3);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('refuses the whole batch when one file fails validation — exit 3, not a crash', () => {
    // A validation refusal speaks the same language as every other gate in
    // this command: exit 3 and {"published": false} on stdout, never an
    // uncaught throw (which would surface as yargs exit 1 with a stack trace
    // and an empty stdout).
    //
    // 日本語
    // 検証による拒否は、このコマンドの他のすべてのゲートと同じ作法で応答する: exit 3 と stdout の
    // {"published": false}。捕捉されない例外（yargs の exit 1 とスタックトレース、空の stdout として現れる）にはしない。
    happyGh();
    const good = pngFile('a.png');
    const bad = join(dir, 'evil.svg');
    writeFileSync(bad, '<svg/>');
    run({ files: [good, bad] });
    expect(process.exitCode).toBe(3);
    const why = (stderrSpy.mock.calls.map((c) => c[0]) as string[]).join(' ');
    expect(why).toContain('evil.svg');
    // All-or-nothing: nothing was pushed, not even the good file.
    // 日本語: 全部か無しか（all-or-nothing）: 正常なファイルも含め何も push されていない。
    expect(ghWithInputMock).not.toHaveBeenCalled();
    expect(stdoutSpy).toHaveBeenCalledWith(
      JSON.stringify({ published: false }),
    );
  });

  it('refuses bytes that are not the image their name claims — exit 3, nothing pushed', () => {
    // The extension allowlist is only as strong as the bytes behind it: a
    // shell script named evidence.png must refuse on CONTENT, before any
    // upload happens.
    //
    // 日本語
    // 拡張子の許可リストは、その裏のバイト列と同程度の強さしかない: evidence.png という名前のシェルスクリプトは、
    // アップロードが起きる前に「中身」で拒否されなければならない。
    happyGh();
    const impostor = join(dir, 'evidence.png');
    writeFileSync(impostor, '#!/bin/sh\necho pwned\n');
    run({ files: [impostor] });
    expect(process.exitCode).toBe(3);
    const why = (stderrSpy.mock.calls.map((c) => c[0]) as string[]).join(' ');
    expect(why).toContain('not a recognized image');
    expect(ghWithInputMock).not.toHaveBeenCalled();
    expect(stdoutSpy).toHaveBeenCalledWith(
      JSON.stringify({ published: false }),
    );
  });

  it('refuses the whole batch when one file fails the CONTENT ruling', () => {
    // The extension gate has its two-file twin above; the content gate needs
    // the same shape, or a future edit that ruled content for only the first
    // prepared file would publish an impostor riding behind a good file.
    //
    // 日本語
    // 拡張子ゲートには上に 2 ファイル版の双子がある。中身のゲートにも同じ形が必要で、さもないと将来の修正で
    // 準備済みファイルの先頭だけ中身を判定するようになっても、正常なファイルの後ろに偽物が紛れて公開されてしまう。
    happyGh();
    const good = join(dir, 'a.png');
    writeFileSync(
      good,
      Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const impostor = join(dir, 'impostor.png');
    writeFileSync(impostor, '#!/bin/sh\n');
    run({ files: [good, impostor] });
    expect(process.exitCode).toBe(3);
    const why = (stderrSpy.mock.calls.map((c) => c[0]) as string[]).join(' ');
    // The full path names the file exactly once — the validator's reason
    // carries no basename of its own, so there is no stuttered duplicate,
    // and two same-named files from different directories stay tellable
    // apart.
    //
    // 日本語
    // フルパスがファイルをちょうど 1 回だけ名指しする — 検証器の理由文は自前でベース名を持たないので
    // 重複した表記にならず、別ディレクトリの同名ファイル 2 つも区別できる。
    expect(why).toContain(`${JSON.stringify(impostor)}: content is`);
    expect(ghWithInputMock).not.toHaveBeenCalled();
    expect(stdoutSpy).toHaveBeenCalledWith(
      JSON.stringify({ published: false }),
    );
  });

  it('publishes a webp whose bytes match — the slice covers the WEBP signature', () => {
    // The content ruling sniffs a 16-byte slice, and WEBP's signature runs
    // to its fourcc at bytes 12-15: a slice shorter than 16 would
    // false-refuse every real WEBP at publish time while the unit tests
    // (full headers) stayed green.
    //
    // 日本語
    // 中身の判定は先頭 16 バイトの切り出しを嗅ぎ分ける（sniff）。WEBP のシグネチャは 12〜15 バイト目の fourcc
    // （'WEBP'）まで続くので、16 より短い切り出しだと実際の WEBP をすべて公開時に誤って拒否してしまう。
    // 一方でユニットテスト（完全なヘッダーを使う）は緑のままになる。
    happyGh();
    const shot = join(dir, 'shot.webp');
    writeFileSync(
      shot,
      Uint8Array.from(
        [...'RIFF\u0000\u0000\u0000\u0000WEBPVP8 '].map((c) => c.charCodeAt(0)),
      ),
    );
    run({ files: [shot] });
    expect(process.exitCode).toBeUndefined();
    expect(ghWithInputMock).toHaveBeenCalled();
  });

  it('refuses an unreadable file the same way', () => {
    // 【補足】存在しない（読めない）ファイルも、検証失敗と同じく exit 3 で何も push しない。
    run({ files: [join(dir, 'absent.png')] });
    expect(process.exitCode).toBe(3);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('weaves published URLs into the findings artifact by assetFiles', () => {
    // 【補足】--findings で渡した指摘 JSON のうち assetFiles を持つ指摘にだけ、公開した URL を `assets` として
    // 書き足して --findings-out に出力する。後続の submit がこの URL をレビューコメント本文に埋め込む【推測】。
    happyGh();
    const img = pngFile('shot.png');
    const findingsIn = join(dir, 'findings.json');
    writeFileSync(
      findingsIn,
      JSON.stringify([
        {
          id: 'R1-1',
          severity: 'Critical',
          summary: 'TUI renders the panel off-screen.',
          failureScenario: 'Open the panel at 80 columns; it clips.',
          file: 'src/panel.ts',
          line: 3,
          assetFiles: [img],
        },
        {
          id: 'R1-2',
          severity: 'Suggestion',
          summary: 'No evidence attached here.',
          failureScenario: 'n/a cost: none',
          file: 'src/other.ts',
        },
      ]),
    );
    const findingsOut = join(dir, 'findings-out.json');
    run({ findings: findingsIn, findingsOut });
    const report = JSON.parse(readFileSync(findingsOut, 'utf8'));
    const withAssets = report.findings.find(
      (f: { id: string }) => f.id === 'R1-1',
    );
    expect(withAssets.assets).toHaveLength(1);
    expect(withAssets.assets[0]).toMatch(
      /^https:\/\/github\.com\/owner\/assets\/raw\/headsha1234567890\//,
    );
    // The local paths survive for provenance; the untouched finding is intact.
    // 日本語: ローカルパスは出所（provenance）として残り、手を付けていない指摘はそのまま。
    expect(withAssets.assetFiles).toEqual([img]);
    const without = report.findings.find(
      (f: { id: string }) => f.id === 'R1-2',
    );
    expect(without.assets).toBeUndefined();
  });

  it('routes GitHub Enterprise calls through setGhHost before any API call', () => {
    // 【補足】--host で GitHub Enterprise のホストを指定すると、最初の API 呼び出しより前に setGhHost で
    // 接続先を切り替え、マニフェストの URL もそのホストになることを確認する。
    // invocationCallOrder は vitest が全モック横断で振る呼び出し通し番号で、呼び出し順の比較に使える。
    happyGh();
    run({ files: [pngFile('a.png')], host: 'github.example.com' });
    expect(process.exitCode).toBeUndefined();
    expect(setGhHostMock).toHaveBeenCalledWith('github.example.com');
    // BEFORE any API call — the test name's claim, now asserted: a refactor
    // that moved the setGhHost below the first gh call would route the branch
    // lookup at github.com and only then switch hosts.
    //
    // 日本語
    // 「すべての API 呼び出しより前」— テスト名の主張を実際にアサートする。setGhHost を最初の gh 呼び出しより
    // 後ろに移すリファクタリングをすると、ブランチ参照が github.com へ向かい、その後でホストが切り替わってしまう。
    const firstApiOrder = Math.min(
      ...[...ghMock.mock.invocationCallOrder, Number.POSITIVE_INFINITY],
      ...[
        ...ghWithInputMock.mock.invocationCallOrder,
        Number.POSITIVE_INFINITY,
      ],
    );
    expect(setGhHostMock.mock.invocationCallOrder[0]).toBeLessThan(
      firstApiOrder,
    );
    // And the manifest URLs carry the host.
    // 日本語: さらにマニフェストの URL がそのホストを含む。
    const manifest = JSON.parse(
      readFileSync(join(dir, 'manifest.json'), 'utf8'),
    );
    expect(manifest.published[0].url).toMatch(
      /^https:\/\/github\.example\.com\//,
    );
  });

  it('refuses a non-integer --pr before any gate can be bypassed around it', () => {
    // With --user-authorized the authorization gate never re-parses the
    // target, so a NaN from yargs `type: 'number'` would otherwise reach
    // branch creation as `pr-assets/NaN-review`.
    //
    // 日本語
    // --user-authorized があると認可ゲートは対象を再解析しないので、yargs の `type: 'number'` が出す NaN が
    // そのままブランチ作成まで届き `pr-assets/NaN-review` になってしまう。
    run({ pr: Number.NaN, files: [pngFile('a.png')], userAuthorized: true });
    expect(process.exitCode).toBe(3);
    expect(ghMock).not.toHaveBeenCalled();
  });

  it('refuses an empty run rather than creating an empty branch', () => {
    // 【補足】公開するファイルが 0 件なら空のブランチを作らず、gh も呼ばずに exit 3。
    run({ files: [] });
    expect(process.exitCode).toBe(3);
    expect(ghMock).not.toHaveBeenCalled();
  });
});

describe('publish-assets — round-2 review pins', () => {
  // 【補足】レビュー第 2 ラウンドで見つかった不具合の再発防止（pin）テスト群。beforeEach/afterEach は上のブロックと同じ準備。
  let dir: string;
  let argsFile: string;
  let savedSessionId: string | undefined;
  let savedGhHost: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'publish-assets-r2-'));
    argsFile = join(dir, 'args.txt');
    writeFileSync(argsFile, '8346 --comment\n');
    process.env['QWEN_REVIEW_ASSETS_REPO'] = 'owner/assets';
    savedSessionId = process.env['QWEN_CODE_SESSION_ID'];
    delete process.env['QWEN_CODE_SESSION_ID'];
    savedGhHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    reviewSettingsMock.mockReturnValue({});
    ghMock.mockReset();
    ghWithInputMock.mockReset();
    setGhHostMock.mockClear();
    stdoutSpy.mockClear();
    stderrSpy.mockClear();
    process.exitCode = undefined;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env['QWEN_REVIEW_ASSETS_REPO'];
    if (savedSessionId !== undefined) {
      process.env['QWEN_CODE_SESSION_ID'] = savedSessionId;
    }
    if (savedGhHost !== undefined) process.env['GH_HOST'] = savedGhHost;
    else delete process.env['GH_HOST'];
    process.exitCode = undefined;
  });

  // 【補足】PNG シグネチャを含む最小のバイト列を書くヘルパーと、runPublishAssets に渡す既定引数。
  const png = (name: string): string => {
    const p = join(dir, name);
    writeFileSync(p, Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
    return p;
  };
  const baseArgs = () =>
    ({
      pr: 8346,
      reviewedRepo: undefined,
      files: [png('a.png')],
      findings: undefined,
      findingsOut: undefined,
      out: join(dir, 'm.json'),
      host: undefined,
      userAuthorized: false,
      skillArgs: argsFile,
    }) as never;

  it('an operator-exported GH_HOST routes AND names the URLs — one host, both jobs', () => {
    // With --host absent, gh children inherit the parent env; routing at the
    // operator's Enterprise host while the URLs claimed github.com made every
    // returned URL a 404. The env is part of the input: read once, used for
    // both.
    //
    // 日本語
    // --host が無いと gh の子プロセスは親の環境変数を継承する。オペレーターの Enterprise ホストへルーティング
    // しながら URL は github.com を名乗っていたため、返す URL がすべて 404 になっていた。環境変数も入力の一部:
    // 一度だけ読み、両方（ルーティングと URL）に使う。
    process.env['GH_HOST'] = 'ghe.corp.example';
    ghMock.mockImplementation((...a: string[]) =>
      a.includes('.object.sha') ? 'headsha' : '{}',
    );
    ghWithInputMock.mockImplementation(() => '{}');
    runPublishAssets(baseArgs());
    expect(process.exitCode).toBeUndefined();
    expect(setGhHostMock).toHaveBeenCalledWith('ghe.corp.example');
    const manifest = JSON.parse(readFileSync(join(dir, 'm.json'), 'utf8'));
    expect(manifest.published[0].url).toMatch(
      /^https:\/\/ghe\.corp\.example\//,
    );
  });

  it('a non-404 branch-lookup failure is rethrown, never read as "branch missing"', () => {
    // A 403 rate-limit answered by the create path would bury the real error
    // under the create's 422. The mock 403s ONLY the branch ref lookup —
    // every later call would succeed — so a regression that swallowed the 403
    // would visibly proceed to the default-branch lookup, and the
    // exactly-one-call assertion below would name it. (The first shape threw
    // 403 from every call, which a broadened swallow still passed; measured
    // vacuous by this PR's own review.)
    //
    // 日本語
    // 403 のレート制限に作成経路で応答すると、本当のエラーが作成時の 422 の下に埋もれてしまう。モックはブランチ ref の
    // 参照「だけ」を 403 にする — 以降の呼び出しはすべて成功する — ので、403 を握りつぶす退行があれば
    // 目に見えて既定ブランチの参照へ進み、下の「ちょうど 1 回」のアサーションがそれを指摘する。
    // （最初の形はすべての呼び出しから 403 を投げており、握りつぶしを広げた実装でも通ってしまった。
    // この PR 自身のレビューで「空虚（vacuous）なテスト」と計測された。）
    ghMock.mockImplementation((...a: string[]) => {
      if (String(a[1] ?? '').includes(`git/ref/heads/pr-assets/`)) {
        throw new Error('HTTP 403: rate limit exceeded');
      }
      if (a.includes('.default_branch')) return 'main';
      if (a.includes('.object.sha')) return 'basesha';
      return '{}';
    });
    ghWithInputMock.mockImplementation(() => '{}');
    expect(() => runPublishAssets(baseArgs())).toThrow(/403/);
    expect(ghWithInputMock).not.toHaveBeenCalled();
    // Rethrown AT the lookup: the default-branch query was never reached.
    // 日本語: ref 参照の時点で再スローされる: 既定ブランチの問い合わせには到達していない。
    expect(ghMock).toHaveBeenCalledTimes(1);
  });

  it('an empty assets repo is named as the condition it is', () => {
    // GitHub reports a default_branch even for an empty repo; the base-sha
    // 404 must not read as branch-missing.
    //
    // 日本語
    // GitHub は空のリポジトリにも default_branch を返す。base SHA の 404 を「ブランチが無い」と解釈してはならない。
    // 【補足】ref 参照が 2 回（自ブランチと既定ブランチの head）とも 404 なら「リポジトリが空らしい」と明示して失敗する。
    let refCalls = 0;
    ghMock.mockImplementation((...a: string[]) => {
      const path = String(a[1] ?? '');
      if (path.includes('git/ref/heads/')) {
        refCalls += 1;
        throw new Error('HTTP 404: Not Found');
      }
      if (a.includes('.default_branch') || path === 'repos/owner/assets') {
        return 'main';
      }
      return '{}';
    });
    expect(() => runPublishAssets(baseArgs())).toThrow(/appears to be empty/);
    expect(refCalls).toBe(2);
  });

  it('a PUT failure naming 422 only in the API path is rethrown', () => {
    // execFileSync embeds the command line in err.message, and the remote
    // path bakes in the PR number — evidence for PR #4220 must not read a 401
    // as "already exists".
    //
    // 日本語
    // execFileSync はコマンドラインを err.message に埋め込み、リモートパスには PR 番号が入る —
    // PR #4220 の証拠で、401 を（パス中の "422" という数字のせいで）「既に存在する」と読んではならない。
    writeFileSync(argsFile, '4220 --comment\n');
    ghMock.mockImplementation((...a: string[]) =>
      a.includes('.object.sha') ? 'headsha' : '{}',
    );
    ghWithInputMock.mockImplementation(() => {
      throw new Error(
        'Command failed: gh api -X PUT repos/owner/assets/contents/4220-review/abc-a.png — HTTP 401: Bad credentials',
      );
    });
    expect(() =>
      runPublishAssets({ ...(baseArgs() as object), pr: 4220 } as never),
    ).toThrow(/401/);
    // One attempt per file — no sha-lookup retry was triggered by the "422"
    // digits in the path.
    // 日本語: ファイルごとに 1 回だけ試行 — パス中の "422" という数字では sha 参照の再試行は起きない。
    expect(ghWithInputMock).toHaveBeenCalledTimes(1);
  });
});

describe('publish-assets — round-3 self-review pins', () => {
  // 【補足】第 3 ラウンドのセルフレビューで見つかった不具合の再発防止テスト群。
  let dir: string;
  let argsFile: string;
  let savedSessionId: string | undefined;
  let savedGhHost: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'publish-assets-r3-'));
    argsFile = join(dir, 'args.txt');
    writeFileSync(argsFile, '8346 --comment\n');
    process.env['QWEN_REVIEW_ASSETS_REPO'] = 'owner/assets';
    savedSessionId = process.env['QWEN_CODE_SESSION_ID'];
    delete process.env['QWEN_CODE_SESSION_ID'];
    savedGhHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    reviewSettingsMock.mockReturnValue({});
    ghMock.mockReset();
    ghWithInputMock.mockReset();
    setGhHostMock.mockClear();
    stdoutSpy.mockClear();
    stderrSpy.mockClear();
    process.exitCode = undefined;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env['QWEN_REVIEW_ASSETS_REPO'];
    if (savedSessionId !== undefined) {
      process.env['QWEN_CODE_SESSION_ID'] = savedSessionId;
    }
    if (savedGhHost !== undefined) process.env['GH_HOST'] = savedGhHost;
    else delete process.env['GH_HOST'];
    process.exitCode = undefined;
  });

  const png = (name: string): string => {
    const p = join(dir, name);
    writeFileSync(p, Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
    return p;
  };
  const baseArgs = () =>
    ({
      pr: 8346,
      reviewedRepo: undefined,
      files: [png('a.png')],
      findings: undefined,
      findingsOut: undefined,
      out: join(dir, 'm.json'),
      host: undefined,
      userAuthorized: false,
      skillArgs: argsFile,
    }) as never;

  it('a malformed operator GH_HOST is a refusal naming its source, not a TypeError', () => {
    // 【補足】GH_HOST に不正な値が入っていたら、TypeError で落ちるのではなく、出所（GH_HOST 環境変数）を
    // 名指しした拒否（exit 3）にする。
    process.env['GH_HOST'] = 'not a hostname';
    // Once, not persistent: a lingering implementation leaks into sibling
    // blocks whose beforeEach only mockClear()ed — measured by this PR's own
    // review as a cross-block failure with GH_HOST exported.
    //
    // 日本語
    // 永続ではなく 1 回だけ: 残った実装は、beforeEach で mockClear() しかしない兄弟ブロックに漏れ込む —
    // GH_HOST を export した状態でブロックをまたいだ失敗として、この PR 自身のレビューで計測された。
    setGhHostMock.mockImplementationOnce(() => {
      throw new TypeError('--host must be a hostname');
    });
    runPublishAssets(baseArgs());
    expect(process.exitCode).toBe(3);
    const why = (stderrSpy.mock.calls.map((c) => c[0]) as string[]).join(' ');
    expect(why).toContain('GH_HOST environment variable');
    expect(ghMock).not.toHaveBeenCalled();
  });

  it('an unreadable findings artifact keeps the refusal contract', () => {
    // 【補足】--findings のファイルが読めない・JSON でない場合も、例外で落ちず exit 3 と {"published":false} を返す。
    runPublishAssets({
      ...(baseArgs() as object),
      files: undefined,
      findings: join(dir, 'absent.json'),
    } as never);
    expect(process.exitCode).toBe(3);
    expect(stdoutSpy).toHaveBeenCalledWith(
      JSON.stringify({ published: false }),
    );
  });

  it('a non-JSON findings artifact keeps the refusal contract too', () => {
    const bad = join(dir, 'findings.json');
    writeFileSync(bad, 'not json');
    runPublishAssets({
      ...(baseArgs() as object),
      files: undefined,
      findings: bad,
    } as never);
    expect(process.exitCode).toBe(3);
  });

  it('a branch-create 422 that is NOT already-exists surfaces, never swallowed', () => {
    // "Object does not exist" (a bad base sha) is also a 422; treating it as
    // success would leave every later PUT failing against a branch that was
    // never created, far from the cause. The mock fails ONLY the refs POST —
    // PUTs would succeed — so a regression that swallowed this 422 would
    // sail on to a PUT and the no-PUT assertion below would name it. (The
    // first shape of this test threw the same message from every call, which
    // a broadened swallow still passed; measured vacuous by this PR's own
    // review.)
    //
    // 日本語
    // 「Object does not exist」（不正な base SHA）も 422 である。これを成功扱いすると、以降のすべての PUT が
    // 作られていないブランチに対して失敗し、原因から遠い場所でエラーになる。モックは refs の POST「だけ」を失敗させる
    // — PUT は成功する — ので、この 422 を握りつぶす退行があれば PUT まで進み、下の「PUT なし」のアサーションが
    // それを指摘する。（このテストの最初の形はすべての呼び出しから同じメッセージを投げており、握りつぶしを広げた
    // 実装でも通ってしまった。この PR 自身のレビューで空虚と計測された。）
    ghMock
      .mockImplementationOnce(() => {
        throw new Error('HTTP 404: Not Found');
      })
      .mockImplementationOnce(() => 'main')
      .mockImplementationOnce(() => 'basesha');
    ghWithInputMock.mockImplementation((_input: string, ...rest: string[]) => {
      if (rest.join(' ').includes('git/refs')) {
        throw new Error('HTTP 422: Validation Failed — Object does not exist');
      }
      return '{}';
    });
    expect(() => runPublishAssets(baseArgs())).toThrow(/Object does not exist/);
    // The create failed and nothing may proceed past it: no contents PUT.
    // 日本語: 作成が失敗したら、それより先へは何も進めない: contents の PUT は無い。
    const putCalls = (ghWithInputMock as Mock).mock.calls.filter((c) =>
      String(c.slice(1).join(' ')).includes('/contents/'),
    );
    expect(putCalls).toHaveLength(0);
  });
});

describe('publish-assets — round-4 pins', () => {
  // 【補足】第 4 ラウンドの再発防止テスト群。冪等性（ブランチ作成の二重実行）、自身の出力の再入力、
  // ホストの双方向の紐付けを検証する。
  let dir: string;
  let argsFile: string;
  let savedSessionId: string | undefined;
  let savedGhHost: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'publish-assets-r4-'));
    argsFile = join(dir, 'args.txt');
    writeFileSync(argsFile, '8346 --comment\n');
    process.env['QWEN_REVIEW_ASSETS_REPO'] = 'owner/assets';
    savedSessionId = process.env['QWEN_CODE_SESSION_ID'];
    delete process.env['QWEN_CODE_SESSION_ID'];
    savedGhHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    reviewSettingsMock.mockReturnValue({});
    ghMock.mockReset();
    ghWithInputMock.mockReset();
    setGhHostMock.mockReset();
    stdoutSpy.mockClear();
    stderrSpy.mockClear();
    process.exitCode = undefined;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env['QWEN_REVIEW_ASSETS_REPO'];
    if (savedSessionId !== undefined) {
      process.env['QWEN_CODE_SESSION_ID'] = savedSessionId;
    }
    if (savedGhHost !== undefined) process.env['GH_HOST'] = savedGhHost;
    else delete process.env['GH_HOST'];
    process.exitCode = undefined;
  });

  const png = (name: string): string => {
    const p = join(dir, name);
    writeFileSync(p, Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
    return p;
  };
  const okGh = (): void => {
    ghMock.mockImplementation((...a: string[]) =>
      a.includes('.object.sha') ? 'headsha' : '{}',
    );
    ghWithInputMock.mockImplementation(() => '{}');
  };
  const baseArgs = () =>
    ({
      pr: 8346,
      reviewedRepo: undefined,
      files: [png('a.png')],
      findings: undefined,
      findingsOut: undefined,
      out: join(dir, 'm.json'),
      host: undefined,
      userAuthorized: false,
      skillArgs: argsFile,
    }) as never;

  it('a double-fired branch create ("Reference already exists") is success', () => {
    // The positive half of the idempotency swallow: a proxy 502 that GitHub
    // in fact processed answers the retried POST with already-exists, and the
    // publish must proceed. Inverting the swallow condition would fail here.
    //
    // 日本語
    // 冪等性のための握りつぶしの肯定側: GitHub が実際には処理していたプロキシの 502 の後、再試行した POST には
    // 「既に存在する」が返る。その場合も公開は先へ進まなければならない。握りつぶしの条件を反転させるとここで失敗する。
    ghMock
      .mockImplementationOnce(() => {
        throw new Error('HTTP 404: Not Found');
      })
      .mockImplementationOnce(() => 'main')
      .mockImplementationOnce(() => 'basesha')
      .mockImplementation((...a: string[]) =>
        a.includes('.object.sha') ? 'headsha' : '{}',
      );
    ghWithInputMock.mockImplementation((_i: string, ...rest: string[]) => {
      if (rest.join(' ').includes('git/refs')) {
        throw new Error('HTTP 422: Reference already exists');
      }
      return '{}';
    });
    runPublishAssets(baseArgs());
    expect(process.exitCode).toBeUndefined();
    expect(stdoutSpy).toHaveBeenCalledWith(
      JSON.stringify({ published: true, count: 1 }),
    );
  });

  it('accepts the canonical report shape its own --findings-out writes', () => {
    // An idempotent re-run feeds this command its own output: the
    // { findings: [...] } report, not a bare array. Dropping the fallback
    // must fail here, not in a user's pipeline.
    //
    // 日本語
    // 冪等な再実行では、このコマンドに自分自身の出力が渡される: 素の配列ではなく { findings: [...] } 形式の
    // レポート。このフォールバックを外すと、利用者のパイプラインではなくここで失敗しなければならない。
    okGh();
    const img = png('shot.png');
    const artifact = join(dir, 'report.json');
    writeFileSync(
      artifact,
      JSON.stringify({
        findings: [
          {
            id: 'R1-1',
            severity: 'Critical',
            summary: 'panel clips',
            failureScenario: '80 cols clips',
            file: 'src/p.ts',
            assetFiles: [img],
          },
        ],
        counts: {},
        outcomesRecorded: false,
      }),
    );
    const outArtifact = join(dir, 'report-out.json');
    runPublishAssets({
      ...(baseArgs() as object),
      files: undefined,
      findings: artifact,
      findingsOut: outArtifact,
    } as never);
    expect(process.exitCode).toBeUndefined();
    const updated = JSON.parse(readFileSync(outArtifact, 'utf8'));
    expect(updated.findings[0].assets).toHaveLength(1);
  });

  it('an Enterprise-URL authorisation refuses a host-less (github.com) write', () => {
    // The gate binds the host in BOTH directions: absent --host and GH_HOST
    // means the write routes at github.com, which must not pass an
    // authorisation the user recorded for their Enterprise host.
    //
    // 日本語
    // ゲートはホストを「双方向」に紐付ける: --host も GH_HOST も無ければ書き込みは github.com に向かうので、
    // 利用者が Enterprise ホスト向けに記録した認可を通過してはならない。
    writeFileSync(
      argsFile,
      'https://ghe.corp.example/reviewed/upstream/pull/8346 --comment\n',
    );
    runPublishAssets(baseArgs());
    expect(process.exitCode).toBe(3);
    const why = (stderrSpy.mock.calls.map((c) => c[0]) as string[]).join(' ');
    expect(why).toContain('ghe.corp.example');
    expect(why).toContain('github.com');
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('a github.com-URL authorisation still passes a host-less write', () => {
    // 【補足】上の対になるケース: github.com の URL で記録された認可なら、ホスト指定なし（= github.com）の書き込みは通る。
    writeFileSync(
      argsFile,
      'https://github.com/reviewed/upstream/pull/8346 --comment\n',
    );
    okGh();
    runPublishAssets(baseArgs());
    expect(process.exitCode).toBeUndefined();
  });
});

describe('publish-assets — empty is two different things', () => {
  // 【補足】「空」には 2 種類ある: ファイル 0 件の明示的な実行（上のテストで exit 3）と、画像の無い指摘一覧
  // （ここで検証する正常な no-op、exit 0）。
  let dir: string;
  let argsFile: string;
  let savedSessionId: string | undefined;
  let savedGhHost: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'publish-assets-empty-'));
    argsFile = join(dir, 'args.txt');
    writeFileSync(argsFile, '8346 --comment\n');
    process.env['QWEN_REVIEW_ASSETS_REPO'] = 'owner/assets';
    // Same guards as the sibling blocks: the skillArgs seam is honoured only
    // with no session id; GH_HOST feeds effectiveHost; and mockReset (never
    // mockClear) removes a sibling's persistent throwing implementation.
    //
    // 日本語
    // 兄弟ブロックと同じガード: skillArgs の差し込み口はセッション ID が無いときだけ有効、GH_HOST は effectiveHost に
    // 入力される、そして mockReset（mockClear ではない）で兄弟ブロックの永続的な例外を投げる実装を取り除く。
    savedSessionId = process.env['QWEN_CODE_SESSION_ID'];
    delete process.env['QWEN_CODE_SESSION_ID'];
    savedGhHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    reviewSettingsMock.mockReturnValue({});
    ghMock.mockReset();
    ghWithInputMock.mockReset();
    setGhHostMock.mockReset();
    stdoutSpy.mockClear();
    stderrSpy.mockClear();
    process.exitCode = undefined;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env['QWEN_REVIEW_ASSETS_REPO'];
    if (savedSessionId !== undefined) {
      process.env['QWEN_CODE_SESSION_ID'] = savedSessionId;
    }
    if (savedGhHost !== undefined) process.env['GH_HOST'] = savedGhHost;
    else delete process.env['GH_HOST'];
    process.exitCode = undefined;
  });

  it('a findings artifact with no assetFiles is an ordinary no-op, exit 0', () => {
    // An orchestrator may call publish-assets unconditionally on every posting
    // run; a review whose findings carry no images must not manufacture a
    // failure for the FIX loop to "repair".
    //
    // 日本語
    // オーケストレーターは投稿するすべての実行で無条件に publish-assets を呼ぶことがある。画像を持たない指摘の
    // レビューで失敗を作り出し、FIX ループに「修復」させてはならない。
    const findingsIn = join(dir, 'findings.json');
    writeFileSync(
      findingsIn,
      JSON.stringify([
        {
          id: 'f1',
          severity: 'Suggestion',
          summary: 'text-only finding',
          failureScenario: 'cost: none',
          file: 'a.ts',
        },
      ]),
    );
    runPublishAssets({
      pr: 8346,
      reviewedRepo: undefined,
      files: undefined,
      findings: findingsIn,
      findingsOut: undefined,
      out: join(dir, 'manifest.json'),
      host: undefined,
      userAuthorized: false,
      skillArgs: argsFile,
    } as never);
    expect(process.exitCode).toBeUndefined();
    expect(stdoutSpy).toHaveBeenCalledWith(
      JSON.stringify({ published: false, count: 0 }),
    );
  });
});

describe('publish-assets — host binds even without --reviewed-repo', () => {
  // 【補足】--reviewed-repo が省略されてもホストの紐付けは効くことを確認するブロック。
  let dir: string;
  let argsFile: string;
  let savedSessionId: string | undefined;
  let savedGhHost: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'publish-assets-host-'));
    argsFile = join(dir, 'args.txt');
    process.env['QWEN_REVIEW_ASSETS_REPO'] = 'owner/assets';
    savedSessionId = process.env['QWEN_CODE_SESSION_ID'];
    delete process.env['QWEN_CODE_SESSION_ID'];
    savedGhHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    reviewSettingsMock.mockReturnValue({});
    ghMock.mockReset();
    ghWithInputMock.mockReset();
    setGhHostMock.mockReset();
    stderrSpy.mockClear();
    process.exitCode = undefined;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env['QWEN_REVIEW_ASSETS_REPO'];
    if (savedSessionId !== undefined) {
      process.env['QWEN_CODE_SESSION_ID'] = savedSessionId;
    }
    if (savedGhHost !== undefined) process.env['GH_HOST'] = savedGhHost;
    else delete process.env['GH_HOST'];
    process.exitCode = undefined;
  });

  it('refuses a host mismatch when the repo binding is absent', () => {
    // The host check must stand outside the repo guard: an Enterprise-host
    // authorisation must not publish evidence for a github.com run of the
    // same PR number just because --reviewed-repo was omitted.
    //
    // 日本語
    // ホストのチェックはリポジトリのガードの外に立たなければならない: --reviewed-repo を省略しただけで、
    // Enterprise ホスト向けの認可が同じ PR 番号の github.com 実行の証拠公開を許してはならない。
    writeFileSync(
      argsFile,
      'https://ghe.example.com/reviewed/upstream/pull/8346 --comment\n',
    );
    const img = join(dir, 'a.png');
    writeFileSync(img, Buffer.from('89504e470d0a1a0a', 'hex'));
    runPublishAssets({
      pr: 8346,
      reviewedRepo: undefined,
      files: [img],
      findings: undefined,
      findingsOut: undefined,
      out: join(dir, 'm.json'),
      host: 'github.other.com',
      userAuthorized: false,
      skillArgs: argsFile,
    } as never);
    expect(process.exitCode).toBe(3);
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });
});

describe('publish-assets — minimal topology at the second caller shape', () => {
  // The gate is shape-sensitive: this caller passes an env-resolved host and
  // no absentHostFollowsRecording, so an absent host reads as a github.com
  // claim. The minimal fall-through must order its refusals the SAME way
  // here — the topology names only the sole blocker — or a future reorder
  // regresses one caller's shape while the other caller's suite stays green.
  //
  // 日本語
  // ゲートは呼び出し元の形に敏感: この呼び出し元は env から解決したホストを渡し、absentHostFollowsRecording を
  // 渡さないので、ホストが無いことは github.com の主張として読まれる。minimal へのフォールスルーは、ここでも
  // 拒否の順序を「同じ」にしなければならない — topology は唯一の阻害要因のときだけ名指しされる — さもないと
  // 将来の並べ替えで一方の呼び出し元の形が退行しても、もう一方の呼び出し元のスイートは緑のままになる。
  // 【補足】`--topology minimal` は証拠画像を扱わない最小構成のレビューで、その記録では公開を拒否する。
  // 2 つの呼び出し元 = submit と publish-assets。
  let dir: string;
  let argsFile: string;
  let savedSessionId: string | undefined;
  let savedGhHost: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'publish-assets-min-'));
    argsFile = join(dir, 'args.txt');
    process.env['QWEN_REVIEW_ASSETS_REPO'] = 'owner/assets';
    savedSessionId = process.env['QWEN_CODE_SESSION_ID'];
    delete process.env['QWEN_CODE_SESSION_ID'];
    savedGhHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    reviewSettingsMock.mockReturnValue({});
    ghMock.mockReset();
    ghWithInputMock.mockReset();
    setGhHostMock.mockReset();
    stderrSpy.mockClear();
    process.exitCode = undefined;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env['QWEN_REVIEW_ASSETS_REPO'];
    if (savedSessionId !== undefined) {
      process.env['QWEN_CODE_SESSION_ID'] = savedSessionId;
    }
    if (savedGhHost !== undefined) process.env['GH_HOST'] = savedGhHost;
    else delete process.env['GH_HOST'];
    process.exitCode = undefined;
  });

  const png = (name: string): string => {
    const p = join(dir, name);
    writeFileSync(p, Buffer.from('89504e470d0a1a0a', 'hex'));
    return p;
  };
  const runAt = (): void =>
    runPublishAssets({
      pr: 8346,
      reviewedRepo: undefined,
      files: [png('a.png')],
      findings: undefined,
      findingsOut: undefined,
      out: join(dir, 'm.json'),
      host: undefined,
      userAuthorized: false,
      skillArgs: argsFile,
    } as never);

  it('a fully-bound minimal record names the topology (evidence-images advice)', () => {
    // 【補足】PR 番号もホストも一致している minimal 記録では、拒否理由として topology と証拠画像に関する助言を示す。
    writeFileSync(argsFile, '8346 --topology minimal --comment\n');
    runAt();
    expect(process.exitCode).toBe(3);
    const why = (stderrSpy.mock.calls.map((c) => c[0]) as string[]).join(' ');
    expect(why).toContain('`--topology minimal`');
    expect(why).toContain('Evidence images');
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });

  it('a wrong-host minimal record leads with the host binding, not the topology', () => {
    // Without --reviewed-repo the gate binds number and host alone; the
    // Enterprise-host record fails the host check before the topology
    // refusal, exactly as it does at submit's shape — leading with the
    // topology here would send the operator to re-run without it into the
    // same still-unnamed host refusal.
    //
    // 日本語
    // --reviewed-repo が無いと、ゲートは PR 番号とホストだけを紐付ける。Enterprise ホストの記録は topology の拒否より
    // 先にホストのチェックで失敗する — submit の形の場合とまったく同じ。ここで topology を先に示すと、オペレーターは
    // topology を外して再実行し、まだ名指しされていない同じホスト拒否にぶつかることになる。
    writeFileSync(
      argsFile,
      'https://ghe.corp.example/reviewed/upstream/pull/8346 --topology minimal --comment\n',
    );
    runAt();
    expect(process.exitCode).toBe(3);
    const why = (stderrSpy.mock.calls.map((c) => c[0]) as string[]).join(' ');
    expect(why).toContain('authorise ghe.corp.example');
    expect(why).toContain('targets github.com');
    expect(why).not.toContain('`--topology minimal`');
    expect(ghWithInputMock).not.toHaveBeenCalled();
  });
});
