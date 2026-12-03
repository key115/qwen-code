/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  captureServerName,
  freezePlan,
  isNothingToKill,
  isSocketDirNeverCreated,
  isSocketDirUnusable,
  verdictExaminedBase,
  tmuxPlan,
  tmuxSupportsCaptureN,
  tmuxSupportsCaptureT,
  tmuxPadsWithCaptureN,
  validGeometry,
} from './tui-capture.js';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】このファイルの役割: tui-capture.ts（`qwen review capture-tui` が使う純粋ヘルパー群）の単体テスト。
// 検証対象は大きく 4 つ:
//   1. tmux の kill-server が出す stderr 文言の分類（isNothingToKill / isSocketDirUnusable /
//      verdictExaminedBase / isSocketDirNeverCreated）。分類を誤ると「生きているサーバーのソケットを消す」
//      または「誤った孤児 WARNING を出す」ので、文言ごとに期待値を固定している。
//   2. サーバー名・画面サイズ・tmux バージョン判定（captureServerName / validGeometry / tmuxSupports* など）。
//   3. tmuxPlan() が組み立てる tmux の argv（-L によるサーバー分離、`--`・`;`・`#` のエスケープ、ホルダースクリプト）。
//   4. freezePlan() が組み立てる freeze（ANSI → PNG 変換ツール）の argv。
// 多くのコメントは「この検証が無かったとき、どの変異（mutant）がテストを通過してしまったか」を記録している。
// 実際の tmux は起動せず、文字列・配列の比較だけで検証する（実 tmux での確認は ../capture-tui.test.ts 側）。

describe('kill-server stderr classification', () => {
  // The two predicates answer DIFFERENT questions, and conflating them
  // unlinks live servers: "nothing to kill" authorizes removing the socket,
  // so it may only contain wordings that establish there is no server.
  // 2 つの判定関数は「別の問い」に答えており、混同すると生きているサーバーのソケットを unlink してしまう。
  // 「殺す対象なし（nothing to kill）」はソケット削除を許可するので、サーバーが存在しないと確定できる文言だけを含めてよい。
  // 【補足】以下は「nothing to kill と判定されるべき文言」の一覧。各文言について、isNothingToKill が true、
  // isSocketDirUnusable が false になることを 1 文言 1 テストで検証する（for ループで it を動的生成）。
  const nothingToKill = [
    'no server running on /tmp/tmux-501/qwen-review-capture-1-a',
    // All FOUR alternates of the create-directory branch: only two were
    // pinned, so narrowing the regex to those two shipped green while the
    // other wordings printed a false orphan WARNING.
    // ディレクトリ作成失敗の文言 4 通りすべて。以前は 2 通りしか固定しておらず、正規表現をその 2 通りに狭めても
    // テストは通ったまま、残りの文言で誤った孤児 WARNING が出ていた。
    "can't create directory /tmp/tmux-501: Permission denied",
    "couldn't create directory /tmp/tmux-501 (Permission denied)",
    'cannot create directory /tmp/tmux-501: Permission denied',
    'could not create directory /tmp/tmux-501 (Permission denied)',
    'error connecting to /very/long/... (File name too long)',
  ];
  for (const line of nothingToKill) {
    it(`treats as nothing to kill: ${line.slice(0, 40)}`, () => {
      expect(isNothingToKill(line)).toBe(true);
      expect(isSocketDirUnusable(line)).toBe(false);
    });
  }

  // The ENOENT class proves only that the socket path was absent when the
  // client looked — a LIVE server behind a removed socket file answers
  // exactly these (probed live on tmux), so the class left isNothingToKill
  // for its own predicate the way isSocketDirUnusable did for the same
  // folded-in reason. Both wordings: the `error connecting` shape always
  // carries the bare one, and the bare capital-N fixture pins the /i flag
  // independently of that shape (strerror renders it capital N).
  // ENOENT 系の文言が証明するのは「クライアントが見たときにソケットパスが無かった」ことだけである。
  // ソケットファイルを削除された「生きている」サーバーもまさにこの文言を返す（tmux で実測）。
  // そのためこの種類は、isSocketDirUnusable が同じ理由で外されたのと同様に、isNothingToKill から外された。
  // 両方の文言を固定する: `error connecting` 形式は常に素の文言を含み、素の大文字 N の文言は
  // その形式とは独立に /i フラグ（大文字小文字無視）を固定する（strerror は先頭を大文字 N で出す）。
  // 【補足】ここの各文言は「それ単独ではサーバーの死を確定しない」ことを検証する（両判定とも false）。
  const pathAbsent = [
    'error connecting to /tmp/x (No such file or directory)',
    'No such file or directory',
  ];
  for (const line of pathAbsent) {
    it(`never establishes death on its own: ${line.slice(0, 40)}`, () => {
      expect(isNothingToKill(line)).toBe(false);
      expect(isSocketDirUnusable(line)).toBe(false);
    });
  }

  // Client-side refusals: tmux never looked at the server. An earlier
  // revision of this PR folded these into isNothingToKill on the strength
  // of "they also appear when no server was ever created" — which is true
  // and beside the point: a LIVE server behind such a socket then read as
  // reaped, the WARNING was skipped, and the socket was unlinked under
  // both bases, making that server unreachable forever.
  // クライアント側の拒否: tmux はサーバーを一度も見ていない。この PR の以前の版は「サーバーが一度も作られなかった
  // ときにも出る」ことを根拠にこれらを isNothingToKill に含めていた。それは事実だが論点がずれている。
  // そのようなソケットの背後に「生きている」サーバーがあると回収済みと読まれ、WARNING が省かれ、両方のベースで
  // ソケットが unlink され、そのサーバーには永久に到達できなくなった。
  // 【補足】ここの各文言は isSocketDirUnusable だけが true になり、ソケット削除を許可しないことを検証する。
  const dirUnusable = [
    'directory /tmp/tmux-501 has unsafe permissions',
    '/tmp/tmux-501 is not a directory',
  ];
  for (const line of dirUnusable) {
    it(`never authorizes an unlink: ${line.slice(0, 40)}`, () => {
      expect(isSocketDirUnusable(line)).toBe(true);
      expect(isNothingToKill(line)).toBe(false);
    });
  }

  // 【補足】未知の失敗文言はどちらの分類にも入らない（安全側として「不明」扱いになる）ことを検証する。
  it('answers neither for an unrecognized failure', () => {
    expect(isNothingToKill('server exited unexpectedly')).toBe(false);
    expect(isSocketDirUnusable('server exited unexpectedly')).toBe(false);
  });
});

describe('kill-verdict base attribution', () => {
  // A goal-state wording establishes death only about the base the client
  // EXAMINED: tmux falls back to /tmp when the pinned base is unusable and
  // answers about IT (probe-verified on 3.4 with a mid-window-deleted
  // base), and crediting that verdict to the pinned base read a live
  // server as reaped.
  // 目標状態の文言が死を確定するのは、クライアントが「実際に調べた」ベースについてだけである。tmux は固定した
  // ベースが使用不能だと /tmp にフォールバックしてそちらについて答える（3.4 で、途中で削除したベースにより検証）。
  // その判定を固定したベースの手柄にすると、生きているサーバーが回収済みと読まれた。
  // 【補足】verdictExaminedBase(stderr, base) は「stderr が名指しするパスが base の配下か」を返す。
  // 以下のテストで、配下なら true、別ベース（フォールバック先）なら false、文字列の前方一致だけの偽一致は false、
  // 末尾スラッシュの正規化、パスを含まない文言は true（従来どおり）、シンボリックリンクの正規化を検証する。
  // 【補足】配下のパスを名指しする文言は、そのベースについての判定として認めることを検証する。
  it('credits a wording naming a path under the pinned base', () => {
    expect(
      verdictExaminedBase(
        'error connecting to /tmp/tmux-501/srv (No such file or directory)',
        '/tmp',
      ),
    ).toBe(true);
    expect(
      verdictExaminedBase(
        'no server running on /scratch/base/tmux-501/srv',
        '/scratch/base',
      ),
    ).toBe(true);
  });

  // 【補足】文言のパスがフォールバック先（/tmp）を指し、固定ベースと無関係なら判定を認めないことを検証する。
  it('refuses a wording whose path names the FALLBACK base', () => {
    expect(
      verdictExaminedBase(
        'error connecting to /tmp/tmux-501/srv (No such file or directory)',
        '/scratch/gone',
      ),
    ).toBe(false);
    expect(
      verdictExaminedBase(
        "couldn't create directory /tmp/tmux-501 (Permission denied)",
        '/scratch/gone',
      ),
    ).toBe(false);
  });

  it('refuses a base string-PREFIX pair — the trailing slash is the boundary, not decoration', () => {
    // Every fixture above pairs disjoint bases, so a `startsWith(pinned)`
    // mutant — one character shorter than the real `${pinned}/` — shipped
    // green: '/tmp/tmux-501' starts with '/tmp/t' lexically, and the
    // wrongly-credited verdict names a directory the kill never examined.
    // Both sides canonicalize through realpathSafe here ('/tmp' exists on
    // every POSIX host; neither sibling path does), so the pair survives
    // macOS's /private shift with the same discrimination.
    // 上のフィクスチャはどれも互いに無関係なベースの組なので、`startsWith(pinned)` という変異
    // （本物の `${pinned}/` より 1 文字短い）がテストを通過してしまった。'/tmp/tmux-501' は字句上 '/tmp/t' で
    // 始まるが、誤って帰属された判定は kill が一度も調べていないディレクトリを指している。
    // ここでは両側とも realpathSafe で正規化される（'/tmp' はどの POSIX ホストにもあり、兄弟パスはどちらも無い）ので、
    // macOS の /private へのずれがあっても同じ区別が保たれる。
    expect(
      verdictExaminedBase('no server running on /tmp/tmux-501/srv', '/tmp/t'),
    ).toBe(false);
  });

  // 【補足】ベースの末尾スラッシュ（'/tmp/'）を正規化してから比較することを検証する。
  it('normalizes the base before comparing', () => {
    expect(
      verdictExaminedBase('no server running on /tmp/tmux-501/srv', '/tmp/'),
    ).toBe(true);
    expect(
      verdictExaminedBase(
        'no server running on /scratch/base/tmux-501/srv',
        '/scratch/base/',
      ),
    ).toBe(true);
  });

  // 【補足】パスを含まない文言は、帰属を否定する材料が無いので true（従来の意味）を返すことを検証する。
  it('keeps the old meaning for a wording that names no path', () => {
    expect(verdictExaminedBase('No such file or directory', '/tmp')).toBe(true);
  });

  // win32: realpathSafe resolves with `posix.*` by design (tmux's wordings are
  // POSIX paths), and this is the one fixture in the file that builds REAL
  // paths — `join()` hands it backslashes and `symlinkSync` needs a privilege
  // Windows does not give by default, so it fails red against healthy code.
  // Its POSIX-literal siblings above stay unguarded because they never touch
  // the filesystem.
  // win32: realpathSafe は設計上 `posix.*` で解決する（tmux の文言は POSIX パスなので）。そしてこれはこのファイルで
  // 唯一「実在の」パスを作るフィクスチャである。Windows では `join()` がバックスラッシュを渡し、`symlinkSync` には
  // Windows が既定で与えない特権が要るため、正常なコードに対しても失敗してしまう。上の POSIX リテラルの兄弟テストは
  // ファイルシステムに触れないので、ガードしないままにしている。
  // 【補足】it.skipIf(条件) は条件が真のときそのテストをスキップする vitest の API。
  it.skipIf(process.platform === 'win32')(
    'canonicalizes a symlinked base the way tmux canonicalizes its wordings',
    () => {
      // tmux names the REALPATH of a symlinked socket base in its wordings
      // (probed on 3.4): under a linked TMUX_TMPDIR every honest verdict
      // names the target while the kill was pinned to the link, and the
      // lexical comparison rejected every one of them — a false orphan
      // WARNING for every server that predeceased its reap.
      // tmux はシンボリックリンクのソケットベースについて、文言の中でその実パス（realpath）を名指しする（3.4 で確認）。
      // リンクされた TMUX_TMPDIR の下では、正直な判定はすべてリンク先を名指しする一方で kill はリンク側に固定されており、
      // 字句的な比較はそのすべてを拒否していた。回収前に既に死んでいたサーバーすべてに対し、誤った孤児 WARNING が出た。
      // 【補足】一時ディレクトリに real と、それを指す link を作り、link をベースにしても real 配下を名指しする
      // 文言が認められることを確かめる。finally で必ず後片付けする。
      const root = mkdtempSync(join(tmpdir(), 'tui-cap-verdict-'));
      try {
        const real = join(root, 'real');
        mkdirSync(real);
        const link = join(root, 'link');
        symlinkSync(real, link);
        expect(
          verdictExaminedBase(
            `no server running on ${real}/tmux-501/srv`,
            link,
          ),
        ).toBe(true);
        expect(
          verdictExaminedBase(
            `error connecting to ${real}/tmux-501/srv ` +
              '(No such file or directory)',
            link,
          ),
        ).toBe(true);
        // A wording about an UNRELATED directory stays refused.
        // 無関係なディレクトリについての文言は引き続き拒否される。
        expect(
          verdictExaminedBase(
            `no server running on ${root}/elsewhere/tmux-501/srv`,
            link,
          ),
        ).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】isSocketDirNeverCreated がディレクトリ作成失敗の文言 4 通りすべてを認識し、
  // `no server running` は認識しないことを検証する。
  it('recognizes every create-directory wording', () => {
    for (const line of [
      "couldn't create directory /tmp/tmux-501 (Permission denied)",
      "can't create directory /tmp/tmux-501: Not a directory",
      'could not create directory /tmp/tmux-501 (Permission denied)',
      'cannot create directory /tmp/tmux-501: Permission denied',
    ]) {
      expect(isSocketDirNeverCreated(line)).toBe(true);
    }
    expect(isSocketDirNeverCreated('no server running on /tmp/x')).toBe(false);
  });
});

// 【補足】専用 tmux サーバー名が `qwen-review-capture-<pid>-<nonce>` 形式になり、nonce が違えば別名になる
// （同時に走る複数のレビューで衝突しない）ことを検証する。
describe('captureServerName', () => {
  it('scopes by pid and nonce so concurrent reviews cannot collide', () => {
    expect(captureServerName(123, 'abcd')).toBe('qwen-review-capture-123-abcd');
    expect(captureServerName(123, 'abcd')).not.toBe(
      captureServerName(123, 'efgh'),
    );
  });
});

// 【補足】validGeometry(cols, rows) は --cols/--rows の値を検証し、{ ok: true } か { ok: false, reason } を返す
// （判別可能なユニオン型。Java の sealed interface + record に近い）。許容範囲は cols 20〜500、rows 5〜200 の整数。
describe('validGeometry', () => {
  it('accepts sane terminals and refuses the degenerate ones', () => {
    expect(validGeometry(80, 24).ok).toBe(true);
    expect(validGeometry(500, 200).ok).toBe(true);
    // The exact lower bounds are ACCEPTED — a `v < lo` → `v <= lo` mutation
    // would refuse a legal 20×5 capture with a self-contradictory message.
    // 下限ちょうどの値は「受け入れる」。`v < lo` を `v <= lo` に変える変異があると、正当な 20×5 のキャプチャを
    // 自己矛盾したメッセージで拒否してしまう。
    expect(validGeometry(20, 5).ok).toBe(true);
    for (const [c, r] of [
      [0, 24],
      [80, 0],
      [19, 24],
      [80, 4],
      [501, 24],
      [80, 201],
      [80.5, 24],
      [Number.NaN, 24],
      // The ROWS branch needs its own non-integer and NaN cases: with only
      // the cols ones, an asymmetric mutant that drops `Number.isInteger`
      // from the rows check shipped green — and `new-session -y 24.5`
      // reaches real tmux, which is not a shape this command should send.
      // rows 側にも非整数と NaN のケースが必要。cols 側だけだと、rows の検査から `Number.isInteger` を落とす
      // 非対称な変異がテストを通過してしまった。しかも `new-session -y 24.5` は実際の tmux に届き、
      // このコマンドが送るべき形ではない。
      [80, 24.5],
      [80, Number.NaN],
    ] as const) {
      const v = validGeometry(c, r);
      expect(v.ok, `${c}x${r}`).toBe(false);
    }
  });

  it('names the FLAG that violated, not its sibling', () => {
    // The reason is user-facing: a flag-name swap once produced
    // "--rows must be an integer in [20, 500], got 10" for a --cols
    // violation — the caller then "fixes" the wrong flag.
    // 理由文はユーザーに表示される。以前はフラグ名の取り違えで、--cols の違反に対して
    // "--rows must be an integer in [20, 500], got 10" と出ていた。呼び出し側は間違ったフラグを「直して」しまう。
    // 【補足】`if (!cols.ok)` は型ガード（narrowing）で、ok が false の分岐でだけ reason プロパティにアクセスできる。
    // 末尾の toBe(false) は、if が素通りして何も検証しない事態を防ぐためのもの。
    const cols = validGeometry(10, 24);
    if (!cols.ok) expect(cols.reason).toContain('--cols');
    const rows = validGeometry(80, 1000);
    if (!rows.ok) expect(rows.reason).toContain('--rows');
    expect(cols.ok).toBe(false);
    expect(rows.ok).toBe(false);
  });
});

describe('tmuxSupportsCaptureN', () => {
  it('accepts 3.1 and later, refuses the whole 3.0 line, ignores the unparseable', () => {
    // -N landed in 3.1 (upstream CHANGES lists it under "CHANGES FROM 3.0a
    // TO 3.1"; the 3.0a man page has no -N) — 3.0a/3.0b are TOO OLD, and
    // Ubuntu 20.04 ships 3.0a: accepting them would die mid-capture on the
    // unknown flag after paying for a server start.
    // -N は 3.1 で追加された（上流の CHANGES では "CHANGES FROM 3.0a TO 3.1" に記載、3.0a の man ページに -N は無い）。
    // 3.0a/3.0b は「古すぎる」。Ubuntu 20.04 は 3.0a を同梱しており、これを受け入れるとサーバー起動の手間を払った後で
    // 未知のフラグによりキャプチャ途中で失敗する。
    // 【補足】tmuxSupportsCaptureN(`tmux -V` の出力行) は true/false/undefined の 3 値を返す。
    for (const line of ['tmux 3.1', 'tmux 3.1b', 'tmux 3.3a', 'tmux 4.0']) {
      expect(tmuxSupportsCaptureN(line), `${line}`).toBe(true);
    }
    for (const line of [
      'tmux 1.8',
      'tmux 2.8',
      'tmux 3.0',
      'tmux 3.0a',
      'tmux 3.0b',
    ]) {
      expect(tmuxSupportsCaptureN(line), `${line}`).toBe(false);
    }
    // Unparseable is undefined, not false: a version that cannot be named
    // is not a reason to refuse.
    // 解析できない場合は false ではなく undefined。バージョンを特定できないことは拒否する理由にならない。
    expect(tmuxSupportsCaptureN('')).toBeUndefined();
    expect(tmuxSupportsCaptureN('no digits here')).toBeUndefined();
  });
});

// 【補足】tmuxPlan(opts) は tmux に渡す argv 群（start / capture / captureText / kill と sendKeys(key) 関数）を
// 組み立てる純粋関数。ここでは実行せず、生成された配列の中身と順序を検証する。
// 以下の `plan` は多くのテストが共有する既定の計画（80x24、cwd=/work）。
describe('tmuxPlan — every call is scoped to the private server', () => {
  const plan = tmuxPlan({
    server: 'srv',
    session: 'cap',
    cols: 80,
    rows: 24,
    command: 'node cli.js',
    cwd: '/work',
    readyFile: '/ready',
    sleepBin: '/bin/sleep',
  });

  it('carries -L on every call — start, capture, captureText, kill', () => {
    // One stray unscoped call is the entire isolation property gone: an
    // unscoped kill-server would kill the USER's tmux server.
    // スコープ外の呼び出しが 1 つでも紛れれば分離の性質は丸ごと失われる。-L の無い kill-server は
    // 「ユーザー自身の」tmux サーバーを殺してしまう。
    for (const argv of [
      plan.start,
      plan.capture,
      plan.captureText,
      plan.kill,
    ]) {
      const i = argv.indexOf('-L');
      expect(i).toBeGreaterThan(-1);
      expect(argv[i + 1]).toBe('srv');
    }
    // POSITION is load-bearing in start, not just presence: tmux requires
    // global flags BEFORE the first command name, so a -L displaced past
    // the `;` separator dies "no server running" on real tmux while every
    // indexOf probe above stays green.
    // start では存在だけでなく「位置」が重要。tmux はグローバルフラグを最初のコマンド名より前に要求するので、
    // `;` 区切りの後ろへずれた -L は実際の tmux で "no server running" となって失敗するが、上の indexOf の検査は
    // すべて通ったままになる。
    expect(plan.start.slice(2, 4)).toEqual(['-L', 'srv']);
  });

  it('starts CONFIG-FREE with a POSIX pane shell, in ONE client invocation', () => {
    // -f /dev/null: without it the private server loads ~/.tmux.conf
    // (measured: destroy-unattached killed the detached session). The
    // default-shell pin rides the SAME invocation as new-session, chained
    // with `;`, because a session-less server exits the moment its first
    // client leaves — and it must run BEFORE the pane exists (measured:
    // tcsh as default-shell killed the holder instantly).
    // -f /dev/null: これが無いと専用サーバーは ~/.tmux.conf を読み込む（実測: destroy-unattached が切り離された
    // セッションを殺した）。default-shell の固定は new-session と「同じ」呼び出しに `;` で連結して載せる。
    // セッションの無いサーバーは最初のクライアントが離れた瞬間に終了するからだ。またペインが存在する「前」に
    // 実行されなければならない（実測: default-shell が tcsh だとホルダーが即座に死んだ）。
    expect(plan.start.slice(0, 2)).toEqual(['-f', '/dev/null']);
    const set = plan.start.indexOf('set-option');
    const sep = plan.start.indexOf(';');
    const news = plan.start.indexOf('new-session');
    expect(set).toBeGreaterThan(-1);
    expect(plan.start.slice(set, set + 4)).toEqual([
      'set-option',
      '-g',
      'default-shell',
      '/bin/sh',
    ]);
    expect(sep).toBeGreaterThan(set);
    expect(news).toBeGreaterThan(sep);
  });

  // 【補足】後片付けはセッション単位ではなくサーバー単位（kill-server）で行い、起動したものを全部回収することを検証する。
  it('kills the SERVER, not the session — reaping everything it started', () => {
    expect(plan.kill).toEqual(['-L', 'srv', 'kill-server']);
  });

  it('sends each key as ONE token behind `--` — no joining, no flag-eating', () => {
    // Without `--`, tmux consumes a dash-leading token as a send-keys flag:
    // measured, `send-keys -t cap -l` exits 0 and types NOTHING — silent
    // evidence corruption. `--` makes every token a key, verbatim.
    // `--` が無いと、tmux はダッシュで始まるトークンを send-keys のフラグとして消費する。実測では
    // `send-keys -t cap -l` が終了コード 0 で何も入力しない。証拠が黙って壊れる。`--` があれば全トークンがそのままキーになる。
    // 【補足】`=cap:` の `=` は tmux のターゲット指定で「名前の完全一致」を意味する（前方一致による誤爆を防ぐ）。
    expect(plan.sendKeys('C-c')).toEqual([
      '-L',
      'srv',
      'send-keys',
      '-t',
      '=cap:',
      '--',
      'C-c',
    ]);
    // Full array, not just the last element: the C-c pin above cannot
    // discriminate a mutant that drops `--` for DASH-LEADING tokens only,
    // and leaving the last-element check alone shipped exactly that.
    // 最後の要素だけでなく配列全体を比べる。上の C-c の固定では「ダッシュで始まるトークンのときだけ `--` を落とす」
    // 変異を区別できず、最後の要素だけを見る検査のままにしていたら、まさにその変異が出荷された。
    expect(plan.sendKeys('-l')).toEqual([
      '-L',
      'srv',
      'send-keys',
      '-t',
      '=cap:',
      '--',
      '-l',
    ]);
  });

  it('escapes a TRAILING `;` on the user-derived key and cwd elements', () => {
    // tmux's client splits any argv element ending in `;` into a separate
    // command before dispatch — `--` ends option parsing but never reaches
    // that splitter. Measured on tmux 3.3a: `send-keys -- 'x;'` typed only
    // `x` (exit 0, no warning), and `-c '/tmp/foo;'` turned the cwd element
    // into a command boundary and failed with a misleading socket error;
    // `\;` round-trips (pane_current_path came back `/tmp/foo;`).
    // tmux のクライアントは、末尾が `;` の argv 要素をディスパッチ前に別コマンドとして分割する。`--` はオプション
    // 解析を終わらせるが、その分割処理には届かない。tmux 3.3a での実測: `send-keys -- 'x;'` は `x` だけを入力し
    // （終了コード 0、警告なし）、`-c '/tmp/foo;'` は cwd 要素をコマンド境界に変えて紛らわしいソケットエラーで失敗した。
    // `\;` なら往復で保たれる（pane_current_path は `/tmp/foo;` と返った）。
    // 【補足】`.at(-1)` は配列の末尾要素を返す（負のインデックスは末尾から数える）。
    // TS のソース上の '\\;' は実際の文字列では `\;`（バックスラッシュ 1 個 + セミコロン）。
    expect(plan.sendKeys('x;').at(-1)).toBe('x\\;');
    expect(plan.sendKeys(';').at(-1)).toBe('\\;');
    // Mid-string is literal to tmux already and passes through.
    // 文字列途中の `;` は tmux にとって元々リテラルなので、そのまま通す。
    expect(plan.sendKeys('a;b').at(-1)).toBe('a;b');
    // A token that ALREADY ends in `\;` still gets escaped: tmux consumes
    // that backslash (measured on 3.3a — the token `x\;` types `x;`, and
    // `x\\;` types `x\;`), and nothing escapes these values upstream, so
    // treating it as already-escaped silently typed the wrong keys.
    // 既に `\;` で終わるトークンもエスケープする。tmux はそのバックスラッシュを消費する（3.3a で実測: トークン `x\;` は
    // `x;` を、`x\\;` は `x\;` を入力する）うえ、これらの値は上流のどこでもエスケープされない。だから
    // 「エスケープ済み」とみなすと、黙って間違ったキーを入力していた。
    expect(plan.sendKeys('q\\;').at(-1)).toBe('q\\\\;');
    const withCwd = tmuxPlan({
      server: 'srv',
      session: 'cap',
      cols: 80,
      rows: 24,
      command: 'node cli.js',
      cwd: '/tmp/foo;',
      readyFile: '/tmp/out.holder-ready',
      sleepBin: '/bin/sleep',
    });
    expect(withCwd.start[withCwd.start.indexOf('-c') + 1]).toBe('/tmp/foo\\;');
  });

  it('escapes `#` in the cwd — the start-directory is FORMAT-EXPANDED', () => {
    // Measured on tmux 3.3a and 3.4: a real directory named
    // `/tmp/fmt/#{session_name}` passed the usability gate, and the pane
    // started in `/tmp/fmt` — the PARENT — with exit 0 and the manifest
    // recording the literal path. `##` round-trips to a literal `#`
    // (verified), so a plain `#` in a dirname survives the doubling.
    // tmux 3.3a と 3.4 で実測: `/tmp/fmt/#{session_name}` という実在ディレクトリは使用可否の検査を通ったが、
    // ペインは親の `/tmp/fmt` で起動し、終了コードは 0、マニフェストには字句どおりのパスが記録された。
    // `##` は往復でリテラルの `#` に戻る（確認済み）ので、ディレクトリ名中の普通の `#` も二重化して問題ない。
    // 【補足】tmux は -c の開始ディレクトリを書式展開（`#{...}`）するため、`#` を `##` にしてリテラル扱いにさせる。
    const fmt = tmuxPlan({
      server: 'srv',
      session: 'cap',
      cols: 80,
      rows: 24,
      command: 'node cli.js',
      cwd: '/tmp/fmt/#{session_name}',
      readyFile: '/tmp/out.holder-ready',
      sleepBin: '/bin/sleep',
    });
    expect(fmt.start[fmt.start.indexOf('-c') + 1]).toBe(
      '/tmp/fmt/##{session_name}',
    );
    const plainHash = tmuxPlan({
      server: 'srv',
      session: 'cap',
      cols: 80,
      rows: 24,
      command: 'node cli.js',
      cwd: '/tmp/d/a#b',
      readyFile: '/tmp/out.holder-ready',
      sleepBin: '/bin/sleep',
    });
    expect(plainHash.start[plainHash.start.indexOf('-c') + 1]).toBe(
      '/tmp/d/a##b',
    );
  });

  it('drops -N on the tmux versions that FABRICATE trailing spaces', () => {
    // 3.1-3.2.x pad each line out to the grid's allocated cells and have no
    // -T to undo it: measured on 3.2a (what Ubuntu 22.04 ships), a
    // three-character line came back with 17 phantom spaces. Trimming
    // understates a clipped right edge; padding INVENTS one, and the
    // command records the caveat as a degradation.
    // 3.1〜3.2.x は各行をグリッドに割り当てたセル数まで空白で埋め、それを取り消す -T も無い。3.2a（Ubuntu 22.04 の同梱版）
    // で実測すると、3 文字の行に 17 個の幻の空白が付いて返った。末尾を削る（trim）と右端の切れを過小評価するだけだが、
    // 埋める（pad）と切れを「捏造」する。そのためコマンドはこの注意点を品質低下（degradation）として記録する。
    // 【補足】captureTrailing オプションで -N の有無を切り替え、既定（未指定）は -N 付きであることも検証する。
    // `{ ...opts, captureTrailing: false }` はスプレッド構文で opts を複製し 1 項目だけ上書きしたオブジェクトを作る。
    const opts = {
      server: 'srv',
      session: 'cap',
      cols: 80,
      rows: 24,
      command: 'node cli.js',
      cwd: '/work',
      readyFile: '/ready',
      sleepBin: '/bin/sleep',
    };
    expect(tmuxPlan({ ...opts, captureTrailing: false }).capture).not.toContain(
      '-N',
    );
    expect(tmuxPlan({ ...opts, captureTrailing: true }).capture).toContain(
      '-N',
    );
    // Default stays -N: only the padding versions opt out.
    // 既定は -N のまま。空白で埋めるバージョンだけが外す。
    expect(tmuxPlan(opts).capture).toContain('-N');
    expect(tmuxPadsWithCaptureN('tmux 3.2a')).toBe(true);
    expect(tmuxPadsWithCaptureN('tmux 3.1')).toBe(true);
    // The lettered 3.1 line — Debian 11 ships 3.1c — on the TRUE side,
    // which is the dangerous one: it drops -N and adds the degradation
    // caveat. The false side already pins letters, and this predicate's
    // own history includes a lettered-minor regression.
    // 英字付きの 3.1 系（Debian 11 は 3.1c を同梱）を true 側で固定する。true 側こそ危険な側で、-N を外して
    // 品質低下の注意点を加えるからだ。false 側は既に英字付きを固定しており、この判定関数自体にも英字付きマイナー版での
    // 退行の履歴がある。
    for (const v of ['tmux 3.1a', 'tmux 3.1b', 'tmux 3.1c', 'tmux 3.2']) {
      expect(tmuxPadsWithCaptureN(v)).toBe(true);
    }
    // The documented range is exactly 3.1-3.2.x. 3.0.x answered true,
    // contradicting the sibling predicate (there is no `capture-pane -N`
    // before 3.1) and the version gate that refuses those hosts first.
    // 文書化された範囲は厳密に 3.1〜3.2.x。以前は 3.0.x にも true を返しており、兄弟の判定関数（3.1 より前に
    // `capture-pane -N` は無い）や、そうしたホストを先に拒否するバージョン検査と矛盾していた。
    for (const v of ['tmux 3.0', 'tmux 3.0a', 'tmux 3.0b']) {
      expect(tmuxPadsWithCaptureN(v)).toBe(false);
    }
    expect(tmuxPadsWithCaptureN('tmux 3.3a')).toBe(false);
    expect(tmuxPadsWithCaptureN('tmux 3.4')).toBe(false);
    expect(tmuxPadsWithCaptureN('tmux 4.0')).toBe(false);
    expect(tmuxPadsWithCaptureN('tmux next')).toBeUndefined();
  });

  it('adds capture-pane -T only when the tmux has it (3.4+)', () => {
    // -N alone pads a line out to its grid line's ALLOCATED cells: measured
    // on 3.4, a row that had held 24 characters and was erased and rewritten
    // with `BBB` came back as `BBB` plus four phantom spaces, so a column or
    // clipping verdict would judge allocation history. -T drops exactly
    // those unwritten positions. The same probe on 3.3a shows no padding —
    // and passing -T there fails the call ('unknown flag -T', measured), so
    // the flag must follow the version.
    // -N 単独では、行をそのグリッド行に「割り当て済み」のセル数まで空白で埋める。3.4 で実測すると、24 文字があった行を
    // 消して `BBB` を書き直すと、`BBB` に幻の空白 4 個が付いて返った。これでは列や切れの判定が割り当て履歴を評価する
    // ことになる。-T はまさにその未書き込みの位置を落とす。3.3a で同じ確認をすると空白埋めは無く、しかもそこで -T を
    // 渡すと呼び出しが失敗する（'unknown flag -T'、実測）。だからフラグはバージョンに従わなければならない。
    const opts = {
      server: 'srv',
      session: 'cap',
      cols: 80,
      rows: 24,
      command: 'node cli.js',
      cwd: '/work',
      readyFile: '/ready',
      sleepBin: '/bin/sleep',
    };
    const trimmed = tmuxPlan({ ...opts, captureTrim: true });
    expect(trimmed.capture).toContain('-T');
    expect(trimmed.captureText).toContain('-T');
    // -N stays: the REAL trailing spaces are the evidence.
    // -N は残す。「本物の」末尾空白は証拠だからだ。
    expect(trimmed.capture).toContain('-N');
    const old = tmuxPlan({ ...opts, captureTrim: false });
    expect(old.capture).not.toContain('-T');
    expect(old.captureText).not.toContain('-T');
    expect(tmuxSupportsCaptureT('tmux 3.4')).toBe(true);
    expect(tmuxSupportsCaptureT('tmux 3.5a')).toBe(true);
    expect(tmuxSupportsCaptureT('tmux 4.0')).toBe(true);
    expect(tmuxSupportsCaptureT('tmux 3.3a')).toBe(false);
    expect(tmuxSupportsCaptureT('tmux 3.1')).toBe(false);
    expect(tmuxSupportsCaptureT('tmux next')).toBeUndefined();
  });

  // 【補足】起動するコマンド（ホルダースクリプト）が `--` の直後かつ argv の最後に置かれ、ダッシュで始まっても
  // tmux のオプション解析（getopt）に食われないことを検証する。
  it('starts the command behind `--` so a dash-leading command is not getopt fodder', () => {
    const i = plan.start.indexOf('--');
    expect(i).toBeGreaterThan(-1);
    expect(plan.start[i + 1]).toContain('node cli.js');
    expect(i + 2).toBe(plan.start.length);
  });

  it('PROPAGATES geometry — a hardcoded 80x24 must not pass', () => {
    // Every other plan call in this file uses 80x24, so a plan that
    // ignored opts.cols/opts.rows and hardcoded them passed the whole
    // suite — and the fake-tmux seam tests too, since they drive the same
    // default. Distinct values are the only way to see it.
    // このファイルの他の計画呼び出しはすべて 80x24 を使うので、opts.cols/opts.rows を無視して 80x24 を直書きした計画でも
    // スイート全体が通ってしまう。偽 tmux を使う境界（seam）テストも同じ既定値で動くので同様だ。既定と異なる値を
    // 使うことが、それを見抜く唯一の方法である。
    const p = tmuxPlan({
      server: 'srv',
      session: 'cap',
      cols: 132,
      rows: 43,
      command: 'node cli.js',
      cwd: '/work',
      readyFile: '/ready',
      sleepBin: '/bin/sleep',
    });
    expect(p.start[p.start.indexOf('-x') + 1]).toBe('132');
    expect(p.start[p.start.indexOf('-y') + 1]).toBe('43');
  });

  it('starts detached at the requested geometry and cwd', () => {
    // new-session and its `-s cap` are the join key every later call
    // targets via `-t cap` — dropping them would only fail the tmux-gated
    // integration tests, so they are pinned here too.
    // new-session とその `-s cap` は、以降のすべての呼び出しが `-t cap` で狙う結合キーである。これを落としても
    // 失敗するのは tmux が必要な統合テストだけなので、ここでも固定しておく。
    // 【補足】-d は切り離し（detached）状態での起動、-x/-y は画面サイズ、-c は開始ディレクトリ。
    expect(plan.start).toContain('new-session');
    const s = plan.start.indexOf('-s');
    expect(plan.start[s + 1]).toBe('cap');
    expect(plan.start).toContain('-d');
    const x = plan.start.indexOf('-x');
    expect(plan.start[x + 1]).toBe('80');
    const y = plan.start.indexOf('-y');
    expect(plan.start[y + 1]).toBe('24');
    const c = plan.start.indexOf('-c');
    expect(plan.start[c + 1]).toBe('/work');
  });

  it('holds the pane open past the command in a NESTED shell', () => {
    // tmux's remain-on-exit off destroys the session the moment the command
    // exits (measured: a render-and-exit fixture was uncapturable 0/10).
    // TWO shells, not one: in a single shell a command ending in `exit N`
    // (or `exec`, or its own `set -e`) takes the keep-alive down with it —
    // measured, deterministic "no server running" on `printf ...; exit 0`.
    // The inner sh absorbs the exit; the outer holds the pane, with the
    // hold on its OWN LINE so no command tail (`;`, `#`) can void it — and
    // `trap : INT` so one C-c through the capture's own --keys path kills
    // neither the holder nor the server (measured: untrapped, pane →
    // session → server died before the capture).
    // tmux の remain-on-exit が off だと、コマンドが終了した瞬間にセッションが破棄される（実測: 描画して終了する
    // フィクスチャは 10 回中 0 回しかキャプチャできなかった）。シェルは 1 つではなく 2 つ。単一のシェルでは、
    // `exit N`（あるいは `exec` や独自の `set -e`）で終わるコマンドが延命処理ごと道連れにする。実測では
    // `printf ...; exit 0` で決定的に "no server running" になった。内側の sh が終了を吸収し、外側がペインを保持する。
    // 保持処理は「独立した行」に置くので、コマンドの末尾（`;` や `#`）が無効化することはない。さらに `trap : INT` により、
    // キャプチャ自身の --keys 経路から送られる 1 回の C-c で、ホルダーもサーバーも死なない（実測: trap が無いと
    // ペイン → セッション → サーバーの順にキャプチャ前に死んだ）。
    // 【補足】期待値のホルダースクリプトの各行:
    //   1. `trap : INT QUIT` — 外側シェルが SIGINT/SIGQUIT で死なないようにする。
    //   2. `( ... sleep 10800; kill -9 -$$ ) &` — 3 時間後にプロセスグループごと強制終了する見張り役（watchdog）。
    //   3. `: > '/ready'` — 準備完了を知らせるセンチネルファイルを作る（呼び出し側がこれを待つ）。
    //   4. `/bin/sh -c 'node cli.js'` — 対象コマンドを内側のシェルで実行する。
    //   5. `while ... sleep 60` — コマンド終了後も最大 180 分ペインを保持する。
    expect(plan.start[plan.start.length - 1]).toBe(
      `trap : INT QUIT\n( trap '' INT QUIT; '/bin/sleep' 10800; kill -9 -$$ 2>/dev/null ) &\n: > '/ready'\n/bin/sh -c 'node cli.js'\ni=0; while [ $i -lt 180 ]; do '/bin/sleep' 60; i=$((i+1)); done`,
    );
  });

  it('quote-escapes the command inside the holder script', () => {
    const p = tmuxPlan({
      server: 'srv',
      session: 'cap',
      cols: 80,
      rows: 24,
      command: `printf '%s' "it's"`,
      cwd: '/work',
      readyFile: '/ready',
      sleepBin: '/bin/sleep',
    });
    // ONE layer: the plan hands tmux the holder SCRIPT, whose single
    // `/bin/sh -c '<command>'` line is the only place the command is
    // quoted. A
    // single quote in the command must not close that quoting. The
    // expectation is COMPOSED with the same POSIX escaping rule stated
    // independently ('→'\''): dropping esc() breaks the equality
    // (measured: the mutant produced a holder /bin/sh rejects with an
    // unmatched quote, while the structural assertions all stayed green).
    // クォートは 1 層だけ。計画は tmux にホルダー「スクリプト」を渡し、その中の `/bin/sh -c '<command>'` の 1 行だけが
    // コマンドをクォートする場所である。コマンド中のシングルクォートがそのクォートを閉じてはならない。期待値は、
    // 独立に書いた同じ POSIX エスケープ規則（' → '\''）で「組み立てて」いる。esc() を落とすと等価性が崩れる
    // （実測: その変異は /bin/sh がクォート不一致で拒否するホルダーを生成したが、構造的なアサーションはすべて通っていた）。
    const esc = (v: string): string => v.replaceAll("'", "'\\''");
    const cmd = `printf '%s' "it's"`;
    const inner = `/bin/sh -c '${esc(cmd)}'`;
    const held = p.start[p.start.length - 1];
    expect(held).toBe(
      `trap : INT QUIT\n( trap '' INT QUIT; '/bin/sleep' 10800; kill -9 -$$ 2>/dev/null ) &\n: > '${esc('/ready')}'\n${inner}\ni=0; while [ $i -lt 180 ]; do '/bin/sleep' 60; i=$((i+1)); done`,
    );
  });

  it("runs the holder's sleeps by resolved path, never by bare name", () => {
    // The pane resolves a bare name through its OWN inherited PATH — the
    // hazard the `/bin/sh` pin three lines above it already answers. Under a
    // PATH that finds tmux but not sleep, the watchdog's `sleep 10800` exits
    // 127 in milliseconds and falls straight through to `kill -9 -$$`,
    // SIGKILLing the pane process group: the window collapses to ~0ms and
    // the bounded three-hour hold with it. The caller resolves it once and
    // the plan embeds it, quoted like every other caller-supplied path.
    // ペインは素の名前を自分が「継承した」PATH で解決する。3 行上の `/bin/sh` 固定が既に対処している危険と同じだ。
    // tmux は見つかるが sleep は見つからない PATH の下では、見張り役の `sleep 10800` が数ミリ秒で終了コード 127 で終わり、
    // そのまま `kill -9 -$$` に落ちてペインのプロセスグループを SIGKILL する。保持時間は約 0ms に潰れ、3 時間の上限付き
    // 保持も一緒に失われる。呼び出し側が一度だけ解決し、計画はそれを埋め込む。他の呼び出し側提供のパスと同様にクォートする。
    // 【補足】sleepBin に空白とシングルクォートを含むパスを渡し、エスケープされた形で埋め込まれることを確かめる。
    const p = tmuxPlan({
      server: 'srv',
      session: 'cap',
      cols: 80,
      rows: 24,
      command: 'node cli.js',
      cwd: '/work',
      readyFile: '/ready',
      sleepBin: "/opt/sl eep/sl'eep",
    });
    const held = p.start[p.start.length - 1];
    expect(held).toContain(`'/opt/sl eep/sl'\\''eep' 10800`);
    expect(held).toContain(`'/opt/sl eep/sl'\\''eep' 60`);
    // No bare invocation survives anywhere in the script.
    // スクリプトのどこにも素の名前での呼び出しが残らない。
    expect(held).not.toMatch(/(^|[^'])\bsleep 10800/);
    expect(held).not.toMatch(/(^|[^'])\bsleep 60/);
  });

  it('quote-escapes the readyFile in the holder script', () => {
    // The holder shell re-parses the sentinel line, so the path needs its
    // OWN esc() — an unescaped apostrophe broke the quoting and burned the
    // full sentinel deadline blaming tmux (measured: exit 3 at ~10s, back
    // when the caller built this path from the user's --out). It is minted
    // under the system temp dir now, which is not a reason to drop the
    // escaping: this function takes the path from its caller, mkdtemp-style
    // parents are not guaranteed apostrophe-free, and the plan is pure —
    // it cannot know where the next caller's path comes from.
    // ホルダーシェルはセンチネルの行を再解析するので、パスには「独自の」esc() が必要。エスケープされないアポストロフィが
    // クォートを壊し、センチネル待ちの期限をまるごと使い切って tmux のせいにしていた（実測: 約 10 秒で終了コード 3。
    // 呼び出し側がユーザーの --out からこのパスを作っていた頃）。今はシステムの一時ディレクトリの下に作られるが、それは
    // エスケープをやめる理由にならない。この関数はパスを呼び出し側から受け取り、mkdtemp 風の親ディレクトリにアポストロフィ
    // が無い保証はなく、計画は純粋関数なので次の呼び出し側のパスがどこから来るかを知りえない。
    const readyFile = "/evidence/ca'p/ready";
    const p = tmuxPlan({
      server: 'srv',
      session: 'cap',
      cols: 80,
      rows: 24,
      command: 'node cli.js',
      cwd: '/work',
      readyFile,
      sleepBin: '/bin/sleep',
    });
    const esc = (v: string): string => v.replaceAll("'", "'\\''");
    const inner = `/bin/sh -c '${esc('node cli.js')}'`;
    const held = p.start[p.start.length - 1];
    // Single layer now: the plan hands tmux the SCRIPT itself (default-shell
    // is pinned to /bin/sh in the same invocation), so the trap lives at
    // layer 0 — QUIT included — and only the sentinel path needs escaping.
    // 今は 1 層だけ。計画は tmux にスクリプトそのものを渡す（同じ呼び出しで default-shell を /bin/sh に固定している）ので、
    // trap は第 0 層にあり（QUIT も含む）、エスケープが必要なのはセンチネルのパスだけである。
    expect(held).toBe(
      `trap : INT QUIT\n( trap '' INT QUIT; '/bin/sleep' 10800; kill -9 -$$ 2>/dev/null ) &\n: > '${esc(readyFile)}'\n${inner}\ni=0; while [ $i -lt 180 ]; do '/bin/sleep' 60; i=$((i+1)); done`,
    );
  });

  it('matches --until on a joined, escape-free view while .ans stays physical', () => {
    // -J joins wraps and no -e keeps escapes out: a marker spanning a wrap
    // boundary or an SGR change can never match the physical frame
    // (measured: both miss forever).
    // -J は折り返しを結合し、-e を付けないことでエスケープシーケンスを除く。物理的なフレームのままだと、折り返し境界や
    // SGR（色・装飾）の変化をまたぐマーカーは決して一致しない（実測: どちらも永遠に見逃した）。
    // 【補足】captureText は --until（指定文字列が画面に出るまで待つ）の照合用、capture は保存用の .ans 用。
    expect(plan.captureText).toEqual([
      '-L',
      'srv',
      'capture-pane',
      '-p',
      '-J',
      '-t',
      '=cap:',
    ]);
  });

  it('captures with escapes and trailing spaces, wraps NOT joined', () => {
    // -e escapes (freeze needs them), -N trailing spaces (a clipped right
    // edge is trailing-space significant). Deliberately no -J: joining wraps
    // re-flows the pane, erasing the wrap structure a layout claim is about —
    // measured on the smoke capture, where -J turned a wrapped 100-char line
    // back into one long line.
    // -e はエスケープシーケンス（freeze が必要とする）、-N は末尾空白（右端の切れは末尾空白が意味を持つ）。
    // 意図的に -J は付けない。折り返しを結合するとペインが再流し込みされ、レイアウトに関する主張の対象である折り返し構造が
    // 消える。スモークキャプチャで実測したところ、-J は折り返された 100 文字の行を 1 本の長い行に戻した。
    expect(plan.capture).toEqual([
      '-L',
      'srv',
      'capture-pane',
      '-p',
      '-e',
      '-N',
      '-t',
      '=cap:',
    ]);
  });
});

// 【補足】freezePlan(ans, png) が freeze（ANSI テキストを画像化する外部ツール）の argv を正しい順序で作ることを検証する。
describe('freezePlan', () => {
  it('renders the .ans as ansi to the named output', () => {
    expect(freezePlan('/x/a.ans', '/x/a.png')).toEqual([
      // Generic monospace: freeze v0.2.2 rasterizes PNG with the system
      // default (measured proportional on a real Linux host), so a
      // column claim read off the pixels misdescribes the .ans.
      // 汎用の monospace を指定する。freeze v0.2.2 は PNG をシステム既定フォントでラスタライズする（実際の Linux ホストで
      // プロポーショナルフォントになると実測）ので、画素から読んだ列の主張が .ans の内容を誤って表してしまう。
      '--font.family',
      'monospace',
      '--language',
      'ansi',
      '/x/a.ans',
      '--output',
      '/x/a.png',
    ]);
  });
});
