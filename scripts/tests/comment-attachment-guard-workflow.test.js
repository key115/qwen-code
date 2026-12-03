/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: .github/workflows/comment-attachment-guard.yml を検証するテスト。
// このワークフローは Issue/PR のコメントやレビューに、危険な拡張子（.exe, .zip など）の
// ファイルへのリンクが貼られたら自動で削除（またはレビュー本文を折りたたみ = minimize）する
// セキュリティ対策（マルウェア配布の踏み台にされるのを防ぐ）。
// 検証方法は 2 種類:
//   1. YAML の文字列に特定の記述（条件式・正規表現など）が含まれるかを確認する
//   2. YAML 内の `script: |`（actions/github-script で実行される JS）を取り出して実際に実行し、
//      github / context / core をモックに差し替えて、削除 API の呼び出し有無を確認する

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

describe('comment attachment guard workflow', () => {
  const workflow = readFileSync(
    path.join(repoRoot, '.github/workflows/comment-attachment-guard.yml'),
    'utf8',
  );
  // 【補足】YAML から `script: |` 以降の、12 スペースでインデントされた行（= スクリプト本体）だけを
  // 取り出し、インデントを外して JS ソース文字列にする。
  const script = workflow
    .split('\n')
    .slice(
      workflow.split('\n').findIndex((line) => line.trim() === 'script: |') + 1,
    )
    .filter((line) => line.startsWith('            ') || line.trim() === '')
    .map((line) => (line.startsWith('            ') ? line.slice(12) : ''))
    .join('\n');
  // 【補足】AsyncFunction は async 関数のコンストラクタ（グローバルには公開されていないので
  // async 関数のプロトタイプから取り出す）。new AsyncFunction(引数名..., 本体) で、文字列から
  // `async (github, context, core) => { <script> }` 相当の関数を動的に作る。
  // actions/github-script が script を実行するときと同じ引数名を与えている。
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runScript = new AsyncFunction('github', 'context', 'core', script);

  // 【補足】ガードスクリプトを 1 回実行するヘルパー。
  // - body: コメント本文
  // - options: イベント種別（issue_comment / pull_request_review_comment / pull_request_review）、
  //   action（created/edited/submitted）、送信者、削除 API を失敗させるか等を切り替える
  // github（REST/GraphQL クライアント）と core（ログ・失敗通知・ジョブサマリー）はモックで、
  // 呼び出し内容を calls / failures / warnings / summaries 配列に記録して返す。
  // GraphQL 呼び出しはレビュー本文の minimize（折りたたみ）に使われる。
  async function runGuard(body, options = {}) {
    const calls = [];
    const failures = [];
    const warnings = [];
    const summaries = [];
    const github = {
      rest: {
        issues: {
          deleteComment: async (args) => {
            calls.push(['issue', args.comment_id]);
            if (options.deleteThrows) {
              throw Object.assign(new Error(options.deleteMessage ?? 'gone'), {
                status: options.deleteStatus ?? 404,
              });
            }
          },
        },
        pulls: {
          deleteReviewComment: async (args) => {
            calls.push(['review', args.comment_id]);
          },
        },
      },
      graphql: async (_query, variables) => {
        calls.push(['review-summary', variables.id]);
      },
    };
    const core = {
      info() {},
      setFailed: (message) => failures.push(message),
      warning: (message) => warnings.push(message),
      summary: {
        addHeading(value) {
          summaries.push(['heading', value]);
          return this;
        },
        addTable(value) {
          summaries.push(['table', value]);
          return this;
        },
        async write() {},
      },
    };
    const comment = {
      id: 123,
      node_id: options.nodeId ?? 'PRR_123',
      body,
      author_association: options.association ?? 'NONE',
      user: options.commentUser ?? { login: 'attacker' },
    };
    const context = {
      eventName: options.eventName ?? 'issue_comment',
      repo: { owner: 'QwenLM', repo: 'qwen-code' },
      payload: {
        action: options.action ?? 'created',
        sender: options.sender ?? { type: 'User', login: 'attacker' },
        ...(options.eventName === 'pull_request_review'
          ? { review: comment }
          : { comment }),
      },
    };

    await runScript(github, context, core);

    return { calls, failures, summaries, warnings };
  }

  // The trust check used to run only INSIDE the script, so a runner was
  // queued, allocated and started before the job could decide it had nothing
  // to do. Measured over the 200 most recent comments on this repo: 184
  // trusted associations + 9 bots = 96.5% of runs existed to print "Trusted
  // author; skipping", each waiting up to 629s on a saturated hosted pool.
  //
  // The hoisted `if:` is an OPTIMISATION, not the control — the script keeps
  // its own checks. So the only unsafe direction is skipping a scan that
  // should have run, and every ambiguity must resolve toward running.
  //
  // 日本語
  // 以前は信頼判定がスクリプトの「中」でしか行われず、ジョブが「やることは無い」と判断できる前に
  // ランナーがキューに積まれ、割り当てられ、起動されていた。このリポジトリの直近 200 件のコメントで
  // 計測すると、信頼済みの関係（association）184 件 + ボット 9 件 = 実行の 96.5% が
  // "Trusted author; skipping" と出力するためだけに存在し、それぞれが混雑したホステッドランナー上で
  // 最大 629 秒待っていた。
  //
  // ジョブ先頭へ引き上げた `if:` はあくまで最適化であって制御の本体ではない — スクリプトは
  // 自前のチェックを維持している。したがって唯一危険な方向は「本来実行すべきスキャンを飛ばすこと」
  // であり、曖昧な場合はすべて「実行する」側に倒さなければならない。
  describe('job-level gate', () => {
    const startIdx = workflow.indexOf('  remove-suspicious-attachments:');
    // Search from the job start: a file-global indexOf would silently change
    // the slice's meaning if a job were ever added above this one.
    // ジョブの開始位置から検索する: ファイル全体での indexOf だと、将来このジョブより上に別ジョブが
    // 追加された場合、切り出す範囲の意味がエラー無しに変わってしまう。
    // 【補足】gate はジョブ定義の先頭から `runs-on:` までの部分（= `if:` 条件を含む範囲）。
    const gate = workflow.slice(
      startIdx,
      workflow.indexOf('runs-on:', startIdx),
    );

    it('gates on association and sender before a runner is allocated', () => {
      expect(gate).toContain('if: >-');
      expect(gate).toContain("github.event.sender.type != 'Bot'");
      expect(gate).toContain('!contains(');
      expect(gate).toContain('["OWNER","MEMBER","COLLABORATOR"]');
      // Both payload shapes: reviews carry the association on `review`,
      // comments on `comment`. Missing one silently un-gates that event.
      // 両方のペイロード形式を扱う: レビューは関係情報を `review` に、コメントは `comment` に持つ。
      // 片方が欠けると、そのイベントはエラー無しにゲートが効かなくなる。
      expect(gate).toContain('github.event.comment.author_association');
      expect(gate).toContain('github.event.review.author_association');
      // The script must KEEP its own copy — defence in depth, and the two
      // are allowed to disagree only in the safe direction.
      // スクリプト側も自前の判定を「維持」しなければならない — 多層防御（defence in depth）であり、
      // 2 つの判定が食い違ってよいのは安全側（スキャンする側）の場合だけ。
      expect(script).toContain('trustedAssociations');
      expect(script).toContain("sender?.type === 'Bot'");
    });

    // Replicates GitHub expression semantics: `a || b` yields the first
    // truthy value, a missing path is '', and contains(list, '') is false.
    // GitHub Actions の式の意味論を再現する: `a || b` は最初の truthy な値を返し、存在しない
    // パスは ''、contains(list, '') は false になる。
    // 【補足】runs() が `if:` 条件の JS 版。true ならジョブ実行（スキャンする）、false ならスキップ。
    it('resolves every payload shape, ambiguity toward running', () => {
      const TRUSTED = ['OWNER', 'MEMBER', 'COLLABORATOR'];
      const runs = (ev) =>
        (ev?.sender?.type ?? '') !== 'Bot' &&
        !TRUSTED.includes(
          ev?.comment?.author_association ||
            ev?.review?.author_association ||
            '',
        );
      const user = { type: 'User' };
      // Trusted -> skipped, which is the whole saving.
      // 信頼済み → スキップ。これが節約のすべて。
      for (const a of TRUSTED) {
        expect(runs({ sender: user, comment: { author_association: a } })).toBe(
          false,
        );
        expect(runs({ sender: user, review: { author_association: a } })).toBe(
          false,
        );
      }
      expect(
        runs({
          sender: { type: 'Bot' },
          comment: { author_association: 'NONE' },
        }),
      ).toBe(false);
      // Everyone else -> scanned. CONTRIBUTOR is deliberately NOT trusted:
      // a merged PR does not make someone's links safe.
      // それ以外 → スキャンする。CONTRIBUTOR は意図的に信頼しない: PR がマージされたことがあっても、
      // その人の貼るリンクが安全だとは言えないため。
      for (const a of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE', '']) {
        expect(runs({ sender: user, comment: { author_association: a } })).toBe(
          true,
        );
      }
      // Fail-safe: an unrecognised or empty payload runs the scan rather
      // than skipping it.
      // フェイルセーフ: 認識できない、あるいは空のペイロードではスキップせずスキャンを実行する。
      expect(runs({ sender: user })).toBe(true);
      expect(runs({})).toBe(true);
    });
  });

  // Every comment event started its own job, `edited` included — and the bot
  // PATCHes its own comments constantly, so repeated edits of one comment
  // stacked. The scan reads the CURRENT body, so a queued earlier scan is
  // already stale and cancelling it loses nothing.
  // コメントイベントごとに個別のジョブが起動していた（`edited` も含む）— しかもボットは自分の
  // コメントを頻繁に PATCH（更新）するので、1 つのコメントの連続編集でジョブが積み重なっていた。
  // スキャンは「現在の」本文を読むので、キューで待っている以前のスキャンは既に古く、
  // キャンセルしても何も失わない。
  // 【補足】GitHub Actions の concurrency グループ（同じキーのジョブは同時に 1 つ）と
  // cancel-in-progress（新しい実行が来たら古い実行を取り消す）の設定を確認している。
  it('collapses repeated scans of one comment', () => {
    const concurrency = workflow.slice(
      workflow.indexOf('concurrency:'),
      workflow.indexOf('jobs:'),
    );
    expect(concurrency).toContain('cancel-in-progress: true');
    // Keyed per comment, not globally — a global group would serialise every
    // scan in the repo behind one runner.
    // キーはコメント単位であり全体共通ではない — 全体共通のグループだと、リポジトリ内の全スキャンが
    // 1 つのランナーの後ろに直列に並んでしまう。
    expect(concurrency).toContain('github.event.comment.id');
    expect(concurrency).toContain('github.event.review.id');
    // ...and an unexpected payload gets its own group rather than joining a
    // shared empty-key group where unrelated scans cancel each other.
    // ……さらに想定外のペイロードは、空キーの共有グループに入って無関係なスキャン同士が
    // キャンセルし合うのではなく、run_id による専用のグループを得る。
    expect(concurrency).toContain('github.run_id');
  });

  // 【補足】以下の it 群は YAML 文字列内の実装断片を固定する検査。各機能の意図:
  //   - 拡張子の直後が英数字なら別単語とみなす（例: .execution は .exe ではない）
  //   - Markdown リンクは表示テキストではなく URL 側を調べる
  //   - PR レビュー本文（pull_request_review の submitted）も監視する
  //   - 国別 TLD（.sh, .so 等）のホスト名ではなく URL のパス部分で判定する
  //   - 他人が編集したコメントは対象外（メンテナーが整形した場合などに誤削除しない）
  //   - コードブロック/インラインコードは引用とみなしてスキャンしない
  //   - 壊れた URL でも例外で止まらない、パーセントエンコードや全角文字（NFKC 正規化）、
  //     ゼロ幅文字による拡張子の偽装を見破る、プロトコル相対 URL（//host/...）も検出する
  //   - 削除やサマリー書き込みが失敗しても診断情報を残し、どの処理を行ったか記録する
  it('stops risky extensions only on alphanumeric continuation', () => {
    expect(workflow).toContain('(?![a-zA-Z0-9])');
  });

  it('checks markdown link URLs instead of display text', () => {
    expect(workflow).toContain('const url = mdMatch ? mdMatch[1] : snippet;');
    expect(workflow).toContain(
      'return highRiskExtension.test(highRiskTarget(url));',
    );
  });

  it('listens for PR review summaries', () => {
    expect(workflow).toContain('pull_request_review:\n    types:');
    expect(workflow).toContain("- 'submitted'");
  });

  it('checks URL paths instead of country-code TLD hosts', () => {
    expect(workflow).toContain('const parsedUrl = new URL(');
    expect(workflow).toContain('/^www\\./i.test(url)');
    expect(workflow).toContain('...parsedUrl.pathname.split');
    expect(workflow).toContain(
      '.find((segment) => highRiskExtension.test(segment))',
    );
    expect(workflow).not.toContain('|sh|');
    expect(workflow).not.toContain('|so)');
  });

  it('skips comments edited by a different user', () => {
    expect(workflow).toContain("const action = context.payload.action ?? '';");
    expect(workflow).toContain("comment.user?.login ?? 'ghost'");
    expect(workflow).toContain("action === 'edited'");
    expect(workflow).toContain('sender.login !== commentAuthor');
  });

  it('does not scan fenced code blocks or inline code spans', () => {
    expect(workflow).toContain("replace(/```[\\s\\S]*?```/g, '')");
    expect(workflow).toContain("replace(/`[^`]*`/g, '')");
    expect(workflow).toContain('const linkSnippets = scanBody.match');
  });

  it('does not throw on malformed URL-like links', () => {
    expect(workflow).toContain('} catch {\n                  targets = [url];');
  });

  it('decodes escaped risky extensions in URL paths', () => {
    expect(workflow).toContain('const next = decodeURIComponent(decoded);');
    expect(workflow).toContain(".normalize('NFKC')");
    expect(workflow).toContain('Number.parseInt(match.slice(1), 16)');
  });

  it('strips zero-width characters before extension matching', () => {
    expect(workflow).toContain('[\\u200B-\\u200D\\uFEFF\\u00AD\\u2060\\u180E]');
  });

  it('detects protocol-relative URLs', () => {
    expect(workflow).toContain('www\\.|\\/\\/');
    expect(workflow).toContain('/^\\/\\//.test(url)');
  });

  it('keeps parenthesized URL segments in link matches', () => {
    expect(workflow).toContain(
      String.raw`/(?:https?:\/\/|www\.|\/\/)[^\s"'<>\]]+|\[[^\]]+\]\((?:[^()\s]|\([^()\s]*\))+\)/gi;`,
    );
  });

  it('keeps diagnostics when deletion or summary writing fails', () => {
    expect(workflow).toContain(
      'Failed to ${moderationVerb} suspicious comment ${comment.id}',
    );
    expect(workflow).toContain('Failed to write suspicious comment summary');
  });

  it('records which moderation action ran', () => {
    expect(workflow).toContain("let actionTaken = '';");
    expect(workflow).toContain(
      "actionTaken ||\n                      (eventName === 'pull_request_review'",
    );
    expect(workflow).toContain(".addHeading('Suspicious attachment detected')");
  });

  // 【補足】回避テクニックを使った危険なリンク一覧。いずれも issue コメント削除 API が
  // コメント ID 123 で 1 回呼ばれることを確認する（= 検出できている）。
  it.each([
    ['path subsegment', 'https://evil.com/malware.exe/readme.txt'],
    ['trailing slash', 'https://evil.com/malware.exe/'],
    ['encoded extension', 'https://evil.com/file.e%78e'],
    ['double encoded extension', 'https://evil.com/file%252ezip'],
    ['query parameter filename', 'https://evil.com/download?file=malware.zip'],
    ['fullwidth dot', 'https://evil.com/malware．exe'],
    ['trailing punctuation', 'https://evil.com/malware.exe.'],
    ['pipe delimiter', 'https://evil.com/malware.exe|note'],
    ['equals delimiter', 'https://evil.com/malware.exe=1'],
    ['plus delimiter', 'https://evil.com/malware.exe+1'],
    ['malformed percent fallback', 'https://evil.com/file.e%78e%ZZ'],
    ['markdown parentheses', '[patch](https://evil.com/file(1).exe)'],
    ['www autolink', 'www.evil.com/malware.exe'],
    ['protocol-relative URL', '//evil.com/malware.exe'],
    ['zero-width space in extension', 'https://evil.com/malware.\u200Bexe'],
    ['zero-width joiner in extension', 'https://evil.com/malware.\u200Dzip'],
  ])('deletes risky links with %s', async (_name, body) => {
    const { calls } = await runGuard(body);

    expect(calls).toEqual([['issue', 123]]);
  });

  // 【補足】誤検出してはいけない無害なリンク・引用の一覧。削除 API が呼ばれないことを確認する。
  it.each([
    ['alphanumeric continuation', 'https://example.com/run.execution'],
    ['common .sh repository path', 'https://github.com/nvm-sh/nvm.sh/issues/1'],
    ['www .zip TLD host', 'www.example.zip/download'],
    ['inline code', '`https://evil.com/malware.exe`'],
    ['fenced code', '```txt\nhttps://evil.com/malware.exe\n```'],
  ])('keeps benign or quoted links with %s', async (_name, body) => {
    const { calls } = await runGuard(body);

    expect(calls).toEqual([]);
  });

  // 【補足】PR のレビューコメント（コード行への指摘）は issue コメントとは別の削除 API を使う。
  it('uses the review-comment delete API for PR review comments', async () => {
    const { calls } = await runGuard('https://evil.com/malware.exe', {
      eventName: 'pull_request_review_comment',
    });

    expect(calls).toEqual([['review', 123]]);
  });

  // 【補足】レビュー本文自体は削除できないので、GraphQL で minimize（折りたたみ）し、
  // サマリーにもその旨を記録する。
  it('minimizes risky PR review summaries', async () => {
    const { calls, summaries } = await runGuard('www.evil.com/malware.exe', {
      action: 'submitted',
      eventName: 'pull_request_review',
      nodeId: 'PRR_test',
    });

    expect(calls).toEqual([['review-summary', 'PRR_test']]);
    expect(JSON.stringify(summaries)).toContain('minimized');
  });

  // 【補足】編集者（sender）とコメント作成者が違う edited イベントは処理しない。
  it('skips edited comments when the editor is not the author', async () => {
    const { calls } = await runGuard('https://evil.com/malware.exe', {
      action: 'edited',
      sender: { type: 'User', login: 'maintainer' },
    });

    expect(calls).toEqual([]);
  });

  // 【補足】削除が 404（既に消えている）で失敗した場合: 警告とサマリーは残すが、
  // ジョブは失敗扱いにしない（目的は達成済みのため）。
  it('keeps the audit summary when deleting fails', async () => {
    const { calls, failures, summaries, warnings } = await runGuard(
      'https://evil.com/malware.exe',
      { deleteThrows: true },
    );

    expect(calls).toEqual([['issue', 123]]);
    expect(warnings).toEqual([
      'Failed to delete suspicious comment 123: 404 gone',
    ]);
    expect(summaries).toContainEqual([
      'heading',
      'Suspicious attachment detected',
    ]);
    expect(JSON.stringify(summaries)).toContain('delete failed');
    expect(failures).toEqual([]);
  });

  // 【補足】削除が 500 など想定外のエラーで失敗した場合: サマリーを書いた後でジョブを失敗させ、
  // 危険なコメントが残っていることに気付けるようにする。
  it('fails the job after summary when deleting fails unexpectedly', async () => {
    const { calls, failures, summaries, warnings } = await runGuard(
      'https://evil.com/malware.exe',
      { deleteThrows: true, deleteStatus: 500, deleteMessage: 'server error' },
    );

    expect(calls).toEqual([['issue', 123]]);
    expect(warnings).toEqual([
      'Failed to delete suspicious comment 123: 500 server error',
    ]);
    expect(summaries).toContainEqual([
      'heading',
      'Suspicious attachment detected',
    ]);
    expect(JSON.stringify(summaries)).toContain('delete failed');
    expect(failures).toEqual([
      'Failed to delete suspicious comment 123: 500 server error',
    ]);
  });
});
