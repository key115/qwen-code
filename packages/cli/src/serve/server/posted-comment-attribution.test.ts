/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearPostedCommentScanCache,
  extractPostedCommentIds,
  issueCommentKey,
  postedCommentIdsForTranscript,
  reviewCommentKey,
} from './posted-comment-attribution.js';

// 【補足】このファイルの役割: ./posted-comment-attribution.ts の単体テスト。セッションのトランスクリプト
// （JSONL）に記録されたシェルツール結果から「そのセッション自身が GitHub に投稿したコメント」の ID
// （会話コメントは ic:<id>、インラインレビューコメントは rc:<id>）を抽出する処理を検証する。
// 本番では packages/cli/src/serve/routes/session-posted-comments.ts が postedCommentIdsForTranscript() を呼び、
// PR コメント監視が自分の投稿を自分へ通知し返す（self-echo）のを防ぐ。
// 検証の大原則: シェルコマンドの静的解析で「この出力は確かにコメント作成コマンドのものだ」と証明できる
// ときだけ帰属させ、少しでも曖昧なら帰属しない（fail-open）。誤って帰属させると、他人のコメントを
// 読んだだけのセッションにイベントが届かなくなる（深刻）が、帰属し損ねても自分のコメントが 1 回届くだけ（軽微）。
// そのため、テストの大半は「帰属してはいけない」紛らわしいコマンド（読み取り・引用・ヒアドキュメント・
// 条件分岐・変数を表示する組み込みコマンドなど）を列挙している。
//
// 【補足】run_shell_command ツールの結果エントリ（トランスクリプトの 1 行分）を組み立てるヘルパー。
// 既定の text は、シェルツールが返す出力の形式（Command / Directory / Output (stdout and stderr combined) /
// Execution Error / Exit Code の各行）を模している。第 3 引数で旧形式（Output: / Error:）など任意の本文に差し替えられる。
function shellResult(
  command: string,
  output: string,
  text = `Command: ${command}\nDirectory: (root)\nOutput (stdout and stderr combined): ${output}\nExecution Error: (none)\nExit Code: 0\n`,
): unknown {
  return {
    type: 'tool_result',
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'run_shell_command',
            response: {
              output: text,
            },
          },
        },
      ],
    },
  };
}

// 【補足】トランスクリプト 1 エントリから投稿コメント ID を取り出す extractPostedCommentIds() のテスト群。
// 期待値 [] は「帰属しない」、['ic:42'] などは「このセッションが投稿した」と判定されたことを意味する。
describe('extractPostedCommentIds', () => {
  it('pins the cross-package ic:/rc: wire format with literals', () => {
    // The adapter builds attrKey with these exact prefixes; a helper-only
    // expectation would let a prefix rename pass both sides while they no
    // longer match. Pin the literals the watch relies on.
    //
    // 日本語
    // アダプター（packages 間の別モジュール）はまさにこの接頭辞で attrKey を組み立てる。ヘルパー関数だけで
    // 期待値を書くと、接頭辞を改名しても両側が一緒に変わってテストが通ってしまい、実際には一致しなくなる。
    // そこで、監視側が依存するリテラル文字列そのものを固定（pin）する。
    expect(issueCommentKey(1)).toBe('ic:1');
    expect(reviewCommentKey(2)).toBe('rc:2');
    const entry = shellResult(
      'gh pr comment 1 --body a',
      'https://github.com/o/r/pull/1#issuecomment-42',
    );
    expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
  });

  // 【補足】旧版のシェルツール出力ラベル（Output: / Error:）で記録された古いトランスクリプトでも帰属できること。
  it('attributes a creation recorded with the earlier Output/Error labels', () => {
    const command = 'gh pr comment 1 --body a';
    const entry = shellResult(
      command,
      '',
      `Command: ${command}\nDirectory: (root)\nOutput: https://github.com/o/r/pull/1#issuecomment-42\nError: (none)\nExit Code: 0\n`,
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('42')]);
  });

  // 【補足】コマンド本文（--body の引用文字列）の中に出力ラベルと別 URL（issuecomment-99）が書かれていても、
  // それを実際の出力と取り違えず、本物の出力の URL（42）だけを採ること。新旧どちらのラベル形式でも確認する。
  it.each([
    { outputLabel: 'Output', errorLabel: 'Error' },
    {
      outputLabel: 'Output (stdout and stderr combined)',
      errorLabel: 'Execution Error',
    },
  ])(
    'ignores shell result labels quoted in the command ($outputLabel)',
    ({ outputLabel, errorLabel }) => {
      const url = 'https://github.com/o/r/pull/1#issuecomment-42';
      const command =
        "gh pr comment 1 --body 'Example:\n" +
        'Output (stdout and stderr combined): https://github.com/o/r/pull/1#issuecomment-99\n' +
        "Execution Error: (none)'";
      const entry = shellResult(
        command,
        '',
        `Command: ${command}\nDirectory: (root)\n${outputLabel}: ${url}\n${errorLabel}: (none)\nExit Code: 0\n`,
      );
      expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
    },
  );

  // 【補足】出力本文中に別形式のラベル（例: 旧形式の出力中に 'Execution Error: retrying'）が現れても、
  // それを出力の終端（フッター）と誤認しないこと。
  it.each([
    {
      outputLabel: 'Output',
      errorLabel: 'Error',
      diagnostic: 'Execution Error',
    },
    {
      outputLabel: 'Output (stdout and stderr combined)',
      errorLabel: 'Execution Error',
      diagnostic: 'Error',
    },
  ])(
    'does not treat a $diagnostic diagnostic as the $errorLabel footer',
    ({ outputLabel, errorLabel, diagnostic }) => {
      const command = 'gh pr comment 1 --body a';
      const url = 'https://github.com/o/r/pull/1#issuecomment-42';
      const entry = shellResult(
        command,
        '',
        `Command: ${command}\nDirectory: (root)\n${outputLabel}: notice\n${diagnostic}: retrying\n${url}\n${errorLabel}: (none)\nExit Code: 0\n`,
      );
      expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
    },
  );

  // 【補足】コマンド内に完全なヘッダー例が含まれ、かつ Directory が改行入りなどで出力の開始位置を
  // 一意に決められない場合は、帰属しない（どこからが本物の出力か証明できないため）。
  it.each([
    { directory: '(root)', outputLabel: 'Output', errorLabel: 'Error' },
    {
      directory: '/repository/notes\n2026',
      outputLabel: 'Output',
      errorLabel: 'Error',
    },
    {
      directory: '/repository/notes\n2026',
      outputLabel: 'Output (stdout and stderr combined)',
      errorLabel: 'Execution Error',
    },
  ])(
    'does not attribute an ambiguous header ($outputLabel, $directory)',
    ({ directory, outputLabel, errorLabel }) => {
      const command =
        "gh pr comment 1 --body 'Example:\nDirectory: (root)\n" +
        'Output (stdout and stderr combined): https://github.com/o/r/pull/1#issuecomment-99\n' +
        "Execution Error: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)'";
      const url = 'https://github.com/o/r/pull/1#issuecomment-42';
      const entry = shellResult(
        command,
        '',
        `Command: ${command}\nDirectory: ${directory}\n${outputLabel}: ${url}\n${errorLabel}: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)`,
      );
      expect(extractPostedCommentIds(entry)).toEqual([]);
    },
  );

  // 【補足】出力中に同じラベル（Error: retrying など）の診断行があっても、最後の本物のフッターまでを出力として扱うこと。
  it.each([
    { outputLabel: 'Output', errorLabel: 'Error' },
    {
      outputLabel: 'Output (stdout and stderr combined)',
      errorLabel: 'Execution Error',
    },
  ])(
    'retains same-label diagnostics before the real $errorLabel footer',
    ({ outputLabel, errorLabel }) => {
      const command = 'gh pr comment 1 --body a';
      const url = 'https://github.com/o/r/pull/1#issuecomment-42';
      const entry = shellResult(
        command,
        '',
        `Command: ${command}\nDirectory: (root)\n${outputLabel}: notice\n${errorLabel}: retrying\n${url}\n${errorLabel}: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)`,
      );
      expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
    },
  );

  // 【補足】URL が Execution Error（実行エラー欄）にだけ現れる場合は投稿失敗の可能性があるので帰属しない。
  it.each(['', '\nExecution Error: (none)'])(
    'does not attribute a URL found only in the execution error (suffix %j)',
    (suffix) => {
      const command = 'gh pr comment 1 --body a';
      const url = 'https://github.com/o/r/pull/1#issuecomment-99';
      const entry = shellResult(
        command,
        '',
        `Command: ${command}\nDirectory: (root)\nOutput (stdout and stderr combined): (empty)\nExecution Error: could not post ${url}${suffix}\nExit Code: (none)\nSignal: (none)\nProcess Group PGID: (none)`,
      );
      expect(extractPostedCommentIds(entry)).toEqual([]);
    },
  );

  // 【補足】出力中の「Status: / Exit Code:」のようなブロックが Error 欄を伴わなければ、フッターとみなさず読み進めること。
  it('does not stop at a status block without an error field in shell output', () => {
    const entry = shellResult(
      'gh pr comment 1 --body a',
      'Status:\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)\n\n' +
        'https://github.com/o/r/pull/1#issuecomment-42',
    );
    expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
  });

  // 【補足】出力中に単独のラベル行（Output: retrying）があっても、2 つ目の完全なヘッダーとはみなさないこと。
  it('does not treat standalone labels as a second complete header', () => {
    const entry = shellResult(
      "gh pr comment 1 --body 'Example:\nDirectory: sample'",
      'notice\nOutput: retrying\nhttps://github.com/o/r/pull/1#issuecomment-42',
    );
    expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
  });

  // 【補足】Directory 行が無いさらに古い形式のトランスクリプトでも帰属できること。
  it('still attributes a legacy transcript without a Directory line', () => {
    const command = 'gh pr comment 1 --body a';
    const entry = shellResult(
      command,
      '',
      `Command: ${command}\nOutput: https://github.com/o/r/pull/1#issuecomment-42\nError: (none)\nExit Code: 0\n`,
    );
    expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
  });

  // 【補足】フッター（Error/Exit Code/Signal/PGID）の後に追記された文脈（前回実行の出力など）は読まないこと。
  // 本物の出力が (empty) なら帰属せず、URL なら 42 だけを帰属する。
  it.each([
    { outputLabel: 'Output', errorLabel: 'Error' },
    {
      outputLabel: 'Output (stdout and stderr combined)',
      errorLabel: 'Execution Error',
    },
  ])(
    'stops at the shell footer before appended context ($outputLabel)',
    ({ outputLabel, errorLabel }) => {
      const command = 'gh api repos/o/r/issues/1/comments -X POST --silent';
      const url = 'https://github.com/o/r/pull/1#issuecomment-42';
      const previousUrl = 'https://github.com/o/r/pull/1#issuecomment-99';
      const footer = `\n${errorLabel}: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)`;
      for (const context of [
        previousUrl,
        `Directory: (root)\n${outputLabel}: ${previousUrl}`,
      ]) {
        const transcript = (result: string) =>
          shellResult(
            command,
            '',
            `Command: ${command}\nDirectory: (root)\n${outputLabel}: ${result}${footer}\n\nPrevious run:\n${context}${footer}`,
          );
        expect(extractPostedCommentIds(transcript('(empty)'))).toEqual([]);
        expect(extractPostedCommentIds(transcript(url))).toEqual(['ic:42']);
      }
    },
  );

  // 【補足】Directory 行の無い旧形式では、コマンド内に引用された完全な出力例と本物の出力を区別できないので帰属しない。
  it.each(['', '\n\nEnd of example'])(
    'does not trust a complete example quoted in a directory-less legacy record (suffix %j)',
    (suffix) => {
      const command =
        "gh pr comment 1 --body 'Example:\nDirectory: (root)\n" +
        'Output (stdout and stderr combined): https://github.com/o/r/pull/1#issuecomment-99\n' +
        `Execution Error: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)${suffix}'`;
      const entry = shellResult(
        command,
        '',
        `Command: ${command}\nOutput: https://github.com/o/r/pull/1#issuecomment-42\nError: (none)\nExit Code: 0\n`,
      );
      expect(extractPostedCommentIds(entry)).toEqual([]);
    },
  );

  // 【補足】作業ディレクトリ名に改行が含まれていても、引用例が無ければ正しく帰属できること。
  it('attributes a creation from a working directory containing a newline', () => {
    const command =
      "gh pr comment 1 --body 'Example:\nOutput: (empty)\nError: (none)'";
    const entry = shellResult(
      command,
      '',
      `Command: ${command}\nDirectory: /repository/notes\n2026\nOutput (stdout and stderr combined): https://github.com/o/r/pull/1#issuecomment-42\nExecution Error: (none)\nExit Code: 0\n`,
    );
    expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
  });

  // 【補足】閉じられていない（終端区切りが無い）ヒアドキュメント（heredoc）では、以降のテキストはすべて
  // ヒアドキュメント本文の可能性があるため、シェル結果として読まない。
  it.each([
    "gh pr comment 1 --body-file - <<'NOTE'",
    "gh pr comment 1 --body-file - <<'INTRO' <<'NOTE'\nIntro\nINTRO",
  ])('does not read a shell result from an open heredoc (%j)', (command) => {
    const example =
      '\nDirectory: (root)\n' +
      'Output (stdout and stderr combined): https://github.com/o/r/pull/1#issuecomment-99\n' +
      'Execution Error: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)\n\n';
    const entry = shellResult(
      command,
      '',
      `Command: ${command}${example}End of example.\nNOTE\nDirectory: (root)\nOutput (stdout and stderr combined): https://github.com/o/r/pull/1#issuecomment-42\nExecution Error: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)`,
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】ヒアドキュメントの終端区切りに似ているが一致しない行（バックスラッシュの有無、ノーブレークスペース
  //  、末尾の \r）で本文を終わらせないこと。
  it.each([
    ['END\\\\MARK', 'ENDMARK', 'END\\MARK'],
    ['END\u00a0OF_NOTE', 'END', 'END\u00a0OF_NOTE'],
    ["'NOTE'", 'NOTE\r', 'NOTE'],
  ])(
    'does not end a heredoc at a lookalike delimiter (%j, %j)',
    (opener, bodyLine, delimiter) => {
      const command = `gh pr comment 1 --body-file - <<${opener}\n${bodyLine}`;
      const header =
        '\nDirectory: (root)\nOutput (stdout and stderr combined): ';
      const footer =
        '\nExecution Error: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)';
      const exampleUrl = 'https://github.com/o/r/pull/1#issuecomment-99';
      const postedUrl = 'https://github.com/o/r/pull/1#issuecomment-42';
      const entry = shellResult(
        command,
        '',
        `Command: ${command}${header}${exampleUrl}${footer}\n\nEnd of example.\n${delimiter}${header}${postedUrl}${footer}`,
      );
      expect(extractPostedCommentIds(entry)).toEqual([]);
    },
  );

  // 【補足】シェルのエスケープされた引用符（'\''、\"、$'...'、末尾のバックスラッシュ）を含む本文でも、
  // 引用の解析を誤らずに作成コマンドとして帰属できること。String.raw はエスケープを解釈しない生文字列。
  it.each([
    String.raw`gh pr comment 1 --body 'It'\''s fixed; ready'`,
    String.raw`gh pr comment 1 --body "The \"Output; stderr\" section is fixed"`,
    String.raw`gh pr comment 1 --body $'It\'s fixed; ready'`,
    String.raw`gh pr comment 1 --body 'Ends with a backslash: \'`,
  ])('attributes a creation with a shell-escaped quote (%j)', (command) => {
    const entry = shellResult(
      command,
      'https://github.com/o/r/pull/1#issuecomment-42',
    );
    expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
  });

  // 【補足】標準入力から完全な（閉じた）ヒアドキュメントを読む作成コマンドは帰属できること。
  it('attributes a creation reading a complete heredoc from stdin', () => {
    const entry = shellResult(
      "gh pr comment 1 --body-file - <<'NOTE'\nIt's fixed.\nNOTE",
      'https://github.com/o/r/pull/1#issuecomment-42',
    );
    expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
  });

  // 【補足】ヒアドキュメントの区切りの引用・エスケープ規則（バックスラッシュの保持/除去、行継続）を
  // シェルと同じように解釈し、本文を正しく読み飛ばした上で後続の作成コマンドを帰属できること。
  it.each([
    'cat > note.md <<"END\\MARK"\nbody\nEND\\MARK',
    "cat > note.md <<'NOTE'\n# trailing \\\nNOTE",
    'cat > note.md <<NOTE\nbody\nNO\\\nTE',
    'cat > note.md <<END\\\\MARK\nbody\nEND\\MARK',
    'cat > note.md <<END\\ MARK\\;\nbody\nEND MARK;',
    'cat > note.md <<NO\\\nTE\nbody\nNO\\\nTE',
  ])('preserves backslashes according to heredoc quoting (%j)', (setup) => {
    const entry = shellResult(
      `${setup}\ngh pr comment 1 --body-file note.md`,
      'https://github.com/o/r/pull/1#issuecomment-42',
    );
    expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
  });

  // 【補足】区切り文字列にノーブレークスペースや \r を含む場合も、完全に一致すれば本文を終わらせて帰属できること。
  it.each([
    'cat > note.md <<END\u00a0OF_NOTE\nbody\nEND\u00a0OF_NOTE',
    "cat > note.md <<'NOTE\r'\nbody\nNOTE\r",
  ])('attributes a complete heredoc with a literal delimiter (%j)', (setup) => {
    const entry = shellResult(
      `${setup}\ngh pr comment 1 --body-file note.md`,
      'https://github.com/o/r/pull/1#issuecomment-42',
    );
    expect(extractPostedCommentIds(entry)).toEqual(['ic:42']);
  });

  // 【補足】ここから基本形: gh pr comment / gh issue comment / gh api（issue コメント・PR レビューコメント）/
  // curl POST の各作成コマンドを、出力の URL や JSON の id から帰属できること。
  it('attributes a gh pr comment creation', () => {
    const entry = shellResult(
      'gh pr comment 16458 --repo QwenLM/qwen-code --body-file report.md',
      'https://github.com/QwenLM/qwen-code/pull/16458#issuecomment-6684204082',
    );
    expect(extractPostedCommentIds(entry)).toEqual([
      issueCommentKey('6684204082'),
    ]);
  });

  it('attributes a gh issue comment creation', () => {
    const entry = shellResult(
      'gh issue comment 42 --body hi',
      'https://github.com/o/r/issues/42#issuecomment-777',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('777')]);
  });

  it('attributes a gh api POST to an issue comments collection', () => {
    const entry = shellResult(
      'gh api repos/o/r/issues/42/comments -f body=hi',
      '{"id":987654,"html_url":"https://github.com/o/r/issues/42#issuecomment-987654"}',
    );
    const ids = extractPostedCommentIds(entry);
    expect(ids).toContain(issueCommentKey('987654'));
  });

  it('attributes a gh api POST to a pull review-comment collection', () => {
    const entry = shellResult(
      'gh api repos/o/r/pulls/7/comments -f body=note -f commit_id=abc -f path=a.ts -F line=3',
      '{"id":555,"html_url":"https://github.com/o/r/pull/7#discussion_r555"}',
    );
    const ids = extractPostedCommentIds(entry);
    expect(ids).toContain(reviewCommentKey('555'));
  });

  it('attributes a curl POST creating a comment', () => {
    const entry = shellResult(
      'curl -X POST -H "Authorization: bearer x" https://api.github.com/repos/o/r/issues/9/comments -d \'{"body":"hi"}\'',
      '{"id":321}',
    );
    expect(extractPostedCommentIds(entry)).toContain(issueCommentKey('321'));
  });

  // 【補足】コメントの閲覧（gh pr view --comments）や一覧取得（gh api の GET）は帰属しないこと。
  it('does not attribute a read/list of comments', () => {
    const read = shellResult(
      'gh pr view 7 --comments',
      'author: someone\nhttps://github.com/o/r/pull/7#issuecomment-111\nhttps://github.com/o/r/pull/7#issuecomment-222',
    );
    expect(extractPostedCommentIds(read)).toEqual([]);
    const apiGet = shellResult(
      'gh api repos/o/r/issues/7/comments',
      '[{"id":111},{"id":222}]',
    );
    expect(extractPostedCommentIds(apiGet)).toEqual([]);
  });

  it('does not attribute an explicit GET that passes field flags as query params', () => {
    // gh api sends -f/-F values as query parameters on a GET; this is the
    // repo's own triage listing shape and must never attribute the listed ids.
    //
    // 日本語
    // gh api は GET のとき -f/-F の値をクエリパラメータとして送る。これはこのリポジトリ自身のトリアージ用一覧取得の形であり、
    // 一覧に出た id を決して帰属させてはならない。
    const methodGet = shellResult(
      'gh api repos/o/r/issues/42/comments --method GET --paginate -F per_page=100',
      '[{"id":111},{"id":222}]',
    );
    expect(extractPostedCommentIds(methodGet)).toEqual([]);
    const xGet = shellResult(
      'gh api repos/o/r/pulls/7/comments -X GET -F per_page=100 -f since=2026-01-01',
      '[{"id":333}]',
    );
    expect(extractPostedCommentIds(xGet)).toEqual([]);
    const curlGet = shellResult(
      'curl -X GET https://api.github.com/repos/o/r/issues/9/comments -d per_page=100',
      '[{"id":444}]',
    );
    expect(extractPostedCommentIds(curlGet)).toEqual([]);
  });

  // 【補足】明示的な POST なら -f フラグ付きでも帰属すること（上のテストとの対照）。
  it('still attributes a POST that carries field flags', () => {
    const post = shellResult(
      'gh api repos/o/r/issues/42/comments -X POST -f body=hi',
      '{"id":555}',
    );
    expect(extractPostedCommentIds(post)).toContain(issueCommentKey('555'));
  });

  // 【補足】--method "GET" のように引用されたメソッド値でも GET として拒否（veto）すること。
  it('vetoes a quoted GET method value', () => {
    const entry = shellResult(
      'gh api repos/o/r/issues/42/comments --method "GET" --paginate -F per_page=100',
      '[{"id":111},{"id":222}]',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】改行はコマンドの区切り。2 行目の stat -f の -f を、1 行目の gh api の書き込みフラグと混同しない。
  it('treats a newline as a command boundary (listing then stat -f)', () => {
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments\nstat -f '%Sm' report.md",
      '[{"id":111},{"id":222}]',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not split on separators inside quotes (read-only search)', () => {
    // The `|` is inside the search pattern, not a pipeline: the quoted
    // `gh pr comment` must not be mistaken for a real creation.
    //
    // 日本語
    // `|` は検索パターンの中にあり、パイプラインではない。引用された `gh pr comment` を本物の作成と誤認してはならない。
    const pipe = shellResult(
      "rg 'gh api|gh pr comment' transcript.jsonl",
      'match: https://github.com/o/r/pull/1#issuecomment-111',
    );
    expect(extractPostedCommentIds(pipe)).toEqual([]);
    const semicolon = shellResult(
      "grep 'gh pr comment; echo' transcript.jsonl",
      'https://github.com/o/r/pull/1#issuecomment-222',
    );
    expect(extractPostedCommentIds(semicolon)).toEqual([]);
    const or = shellResult(
      "rg 'gh pr comment || gh issue comment' transcript.jsonl",
      'https://github.com/o/r/pull/1#issuecomment-333',
    );
    expect(extractPostedCommentIds(or)).toEqual([]);
  });

  // 【補足】--jq '.id' で出力が数値の id だけになる作成も帰属できること。
  it('attributes a creation whose output is a bare id (--jq .id)', () => {
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments -X POST --input payload.json --jq '.id'",
      '6556188465',
    );
    expect(extractPostedCommentIds(entry)).toEqual([
      issueCommentKey('6556188465'),
    ]);
  });

  // 【補足】curl のフラグが URL より前にある書き込み、引用されたコレクションパス、バックスラッシュによる
  // 行継続の先にある書き込みフラグ、env/time/nohup/sudo などのラッパー越し、$(...) による代入の中、
  // といった表記ゆれでも作成を検出できること（以下の数テスト）。
  it('attributes a curl write whose flags precede the URL', () => {
    const entry = shellResult(
      'curl -X POST -d \'{"body":"hi"}\' https://api.github.com/repos/o/r/issues/9/comments',
      '{"id":6600000002}',
    );
    expect(extractPostedCommentIds(entry)).toContain(
      issueCommentKey('6600000002'),
    );
  });

  it('attributes a creation with a quoted collection path', () => {
    const entry = shellResult(
      'gh api "repos/o/r/issues/42/comments" -X POST -f body=x',
      '{"id":99}',
    );
    expect(extractPostedCommentIds(entry)).toContain(issueCommentKey('99'));
  });

  it('attributes a creation whose write flag is on a backslash-continued line', () => {
    const entry = shellResult(
      'gh api repos/o/r/pulls/6535/comments \\\n  -f body=note -f commit_id=abc -f path=a.ts -F line=3',
      '{"id":102}',
    );
    expect(extractPostedCommentIds(entry)).toContain(reviewCommentKey('102'));
  });

  it('attributes a creation behind an env wrapper (assignment and -u flag)', () => {
    const assign = shellResult(
      'env FOO=1 gh api repos/o/r/issues/42/comments -X POST -f body=x',
      '{"id":701}',
    );
    expect(extractPostedCommentIds(assign)).toContain(issueCommentKey('701'));
    const unset = shellResult(
      "env -u HTTP_PROXY gh api repos/o/r/pulls/3820/comments/9/replies -f body=x --jq '.id'",
      '3182736379',
    );
    expect(extractPostedCommentIds(unset)).toContain(
      reviewCommentKey('3182736379'),
    );
  });

  it('attributes a creation behind time/nohup/sudo wrappers', () => {
    for (const wrapper of ['time', 'nohup', 'sudo']) {
      const entry = shellResult(
        `${wrapper} gh api repos/o/r/issues/42/comments -X POST -f body=x`,
        '{"id":702}',
      );
      expect(extractPostedCommentIds(entry)).toContain(issueCommentKey('702'));
    }
  });

  it('attributes a creation captured in an assignment', () => {
    const entry = shellResult(
      'cid=$(gh api repos/o/r/issues/42/comments -X POST -f body=x)',
      '{"id":703}',
    );
    expect(extractPostedCommentIds(entry)).toContain(issueCommentKey('703'));
  });

  it('does not attribute a search that quotes a creation with path and write flag', () => {
    // Pins the stage-start anchor: the stage leads with the search tool, not a
    // wrapper or gh api/curl, so the quoted creation is not a real command.
    //
    // 日本語
    // ステージ先頭のアンカーを固定する: このステージは検索ツールで始まっており、ラッパーや gh api/curl ではない。
    // したがって引用された作成コマンドは本物のコマンドではない。
    const entry = shellResult(
      'grep -n "gh api repos/o/r/issues/1/comments -X POST" notes.md',
      '{"id":888}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not credit a create-then-list compound with the listed comments', () => {
    // The output mixes the created URL with a listing; that is ambiguous, so
    // attribute nothing rather than crediting the mere reader (fail-open).
    //
    // 日本語
    // 出力には作成された URL と一覧が混在しており曖昧である。単に読んだだけのものを帰属させるよりも、
    // 何も帰属させない（fail-open）ほうを選ぶ。
    const entry = shellResult(
      'gh pr comment 42 --body hi && gh api repos/o/r/issues/42/comments',
      'https://github.com/o/r/pull/42#issuecomment-900\n[{"id":6538275524,"html_url":"https://github.com/o/r/issues/42#issuecomment-6538275524"},{"id":6538275599,"html_url":"https://github.com/o/r/issues/42#issuecomment-6538275599"}]',
    );
    const ids = extractPostedCommentIds(entry);
    expect(ids).not.toContain(issueCommentKey('6538275524'));
    expect(ids).not.toContain(issueCommentKey('6538275599'));
  });

  // 【補足】作成結果の JSON からはトップレベルの id だけを採り、入れ子の user.id などは採らないこと。
  it('harvests only the top-level id of a single creation object, not nested user.id', () => {
    const entry = shellResult(
      'gh api repos/o/r/issues/42/comments -X POST -f body=x',
      '{"id":555,"user":{"id":999}}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('555')]);
  });

  // 【補足】curl -G（データをクエリとして送る＝GET）による一覧取得は帰属しないこと。
  it('does not attribute a curl -G listing', () => {
    const entry = shellResult(
      'curl -sG https://api.github.com/repos/o/r/issues/42/comments -d per_page=100',
      '[{"id":111},{"id":222}]',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute a read backgrounded before an unrelated -f command', () => {
    // A lone `&` ends the stage, so the read is not merged with `stat -f`.
    // 単独の `&` はステージを終わらせるので、読み取りが `stat -f` と結合されることはない。
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments --jq '.[].id' & stat -f %Sm x",
      '111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】2>&1 のようなリダイレクトの & を、バックグラウンド実行の & と取り違えないこと。
  it('still attributes a creation that redirects with >& or &>', () => {
    const redir = shellResult(
      'gh api repos/o/r/issues/42/comments -X POST -f body=x 2>&1',
      '{"id":131}',
    );
    expect(extractPostedCommentIds(redir)).toContain(issueCommentKey('131'));
  });

  it('does not attribute when a comments read precedes the creation (output origin ambiguous)', () => {
    // The read leaves comment-shaped output that cannot be distinguished from
    // the creation's, even though the creation targets another collection.
    //
    // 日本語
    // 読み取りが残すコメント形の出力は、作成コマンドの出力と区別できない。作成先が別のコレクションであっても同じ。
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments --jq '.[0].id' ; gh api repos/o/r/pulls/42/comments -X POST -f body=x",
      '{"id":900}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】ここからは「出力の出どころ（origin）が作成コマンドだと証明できない」複合コマンドの例。
  // 読み取りが作成より前に出力している、作成の出力が /dev/null に捨てられている、別の gh コマンドと連結されている、
  // などの場合はすべて帰属しない。
  it('does not credit a read object that precedes the creation object in the output', () => {
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments --jq '.[0] | {id,body}' && gh api repos/o/r/issues/42/comments -f body=hi --jq '{id,body}'",
      '{"id":111,"body":"existing comment"}\n{"id":900,"body":"hi"}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not credit a read URL when the creation output is redirected away', () => {
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments --jq '.[0].html_url' && gh pr comment 42 --body hi >/dev/null",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute a creation chained with another gh command (output origin unprovable)', () => {
    // Even a non-comments read shares the chain; enumerating read shapes cannot
    // prove no other command contributed comment output, so stay fail-open.
    //
    // 日本語
    // コメント以外の読み取りであっても同じ連結に含まれる。読み取りの形を列挙していっても、他のコマンドが
    // コメント形の出力を出していないことは証明できないので、fail-open に留まる。
    const entry = shellResult(
      'gh pr view 42 --json state --jq .state && gh pr comment 42 --body-file comment.md',
      'OPEN\nhttps://github.com/o/r/pull/42#issuecomment-802',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not credit a single-comment-endpoint read chained after a redirected creation', () => {
    const entry = shellResult(
      'gh pr comment 42 --body hi >/dev/null && gh api repos/o/r/issues/comments/111 --jq .html_url',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not credit a gh pr view --json comments read chained after a redirected creation', () => {
    const entry = shellResult(
      "gh pr comment 42 --body hi >/dev/null && gh pr view 42 --json comments --jq '.comments[0].url'",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not credit a gh pr view --comments read chained before a creation', () => {
    const entry = shellResult(
      'gh pr view 42 --comments && gh pr comment 42 --body x',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute a creation inside an if-then guard (execution unprovable)', () => {
    // Static analysis cannot prove the creation branch ran, so stay fail-open.
    // 静的解析では作成の分岐が実行されたことを証明できないので、fail-open に留まる。
    const entry = shellResult(
      'if [ "$STATE" = "OPEN" ]; then gh pr comment 42 --body c.md; else echo skip; fi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】case の分岐内、if の条件部での読み取り、if false の else 側でのファイル読み取り、
  // 条件分岐内で読み取りと連結された作成なども、同じ理由で帰属しない（以下の数テスト）。
  it('does not attribute a creation inside a case arm (execution unprovable)', () => {
    const entry = shellResult(
      'case "$S" in open*) gh pr comment 42 --body c.md;; *) echo skip;; esac',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not credit the condition read when the creation output is redirected', () => {
    const entry = shellResult(
      'if gh api repos/o/r/issues/comments/111 --jq .html_url; then gh pr comment 42 --body hi >/dev/null; fi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute when no gh command executes (if-false else file read)', () => {
    const entry = shellResult(
      'if false; then gh pr comment 42 --body hi; else cat comment-url.txt; fi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute a conditional whose creation branch is chained with a comments read', () => {
    const entry = shellResult(
      'if [ "$S" = "OPEN" ]; then gh api repos/o/r/issues/42/comments --jq ".[0].html_url"; gh pr comment 42 --body x; fi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】ここからヒアドキュメントの扱い。本文はデータであり実行されないので、本文を読み飛ばしてから
  // コマンドを分割する（stripHeredocBodies）。本文を読み飛ばさないと、本文中のアポストロフィが引用を開いて
  // 後続の作成コマンドを飲み込んだり、本文中の作成コマンド風の文字列を本物と誤認したりする。
  it('attributes a creation after a heredoc with a plain body (heredoc control)', () => {
    const entry = shellResult(
      "cat > /tmp/note.md <<'EOF'\nplain body\nEOF\ngh pr comment 42 --body-file /tmp/note.md",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('attributes a creation after a heredoc whose body contains an apostrophe', () => {
    // The heredoc body is data: its apostrophe must not open a shell quote that
    // swallows the following creation stage. stripHeredocBodies consumes the
    // body up to the delimiter before segmentation.
    //
    // 日本語
    // ヒアドキュメント本文はデータである: その中のアポストロフィが、後続の作成ステージを飲み込むシェルの引用を
    // 開いてはならない。stripHeredocBodies は、分割（segmentation）の前に区切りまでの本文を消費する。
    const entry = shellResult(
      "cat > /tmp/note.md <<'EOF'\nit's quoted\nEOF\ngh pr comment 42 --body-file /tmp/note.md",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not scan creation-shaped text inside a heredoc body as a creation', () => {
    // The body is written to a file, not executed: a `gh pr comment` line inside
    // it is data and must not attribute when no real creation follows.
    //
    // 日本語
    // 本文はファイルに書き込まれるだけで実行されない: その中の `gh pr comment` 行はデータであり、
    // 本物の作成が後に続かない限り帰属させてはならない。
    const entry = shellResult(
      "cat > /tmp/note.md <<'EOF'\ngh pr comment 42 --body x\nEOF",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】ヒアストリング（<<<）や算術式の左シフト（<<）をヒアドキュメントの開始と誤認しないこと。
  it('does not mistake a herestring for a heredoc (create after still attributes)', () => {
    const entry = shellResult(
      'cat <<< "it\'s a test" >/dev/null\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not mistake an arithmetic left-shift for a heredoc', () => {
    const entry = shellResult(
      'n=$((1 << 2 ))\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not let a << inside a shell comment start heredoc consumption that hides a read', () => {
    // The comment's <<'EOF' must not be treated as a heredoc start: finding the
    // later real heredoc's EOF line would otherwise delete the gh api read in
    // between, leaving a single API command and crediting the read's URL to the
    // redirected creation. The visible output comes from the read → ambiguous.
    //
    // 日本語
    // コメント中の <<'EOF' をヒアドキュメントの開始とみなしてはならない。そうすると後方にある本物のヒアドキュメントの
    // EOF 行を見つけて、その間にある gh api の読み取りを削除してしまい、API コマンドが 1 つだけ残って、
    // 読み取りの URL がリダイレクトされた作成に帰属してしまう。見えている出力は読み取りのもの → 曖昧。
    const entry = shellResult(
      "gh pr comment 42 --body hi >/dev/null\n# Use <<'EOF' for the note\ngh api repos/o/r/issues/comments/111 --jq .html_url\ncat >/dev/null <<'EOF'\nplain note\nEOF",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】末尾のシェルコメントが << に言及しているだけなら、通常どおり帰属すること。
  it('still attributes a creation when a trailing comment merely mentions <<', () => {
    const entry = shellResult(
      "gh pr comment 42 --body hi\n# note about <<'EOF' usage",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not treat a # after an escaped space as a comment that hides a heredoc', () => {
    // In `tee review\ #1.md` the space is escaped, so #1.md is part of the
    // filename word (not a comment) and <<'EOF' is a real heredoc. The body is
    // data printed by tee — no creation runs, so nothing is attributed.
    //
    // 日本語
    // `tee review\ #1.md` では空白がエスケープされているので、#1.md はファイル名の単語の一部（コメントではない）で、
    // <<'EOF' は本物のヒアドキュメントである。本文は tee が表示するデータ — 作成は実行されないので何も帰属しない。
    const entry = shellResult(
      "tee review\\ #1.md <<'EOF'\ngh pr comment 42 --body hi\nhttps://github.com/o/r/pull/42#issuecomment-111\nEOF",
      'gh pr comment 42 --body hi\nhttps://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('pins the escaped-space guard via a provable create-after-heredoc chain (F7)', () => {
    // Unlike the tee fixture above (which the structural rule vetoes either
    // way), this chain is provable: the heredoc writes the body to the escaped
    // filename and the creation posts it. If the escaped-space guard regressed
    // (the # treated as a comment), the heredoc would not be consumed and the
    // creation would lose attribution — so this fixture reds without the guard.
    //
    // 日本語
    // 上の tee の例（どちらにせよ構造ルールで拒否される）と違い、この連結は証明可能である: ヒアドキュメントが
    // エスケープされたファイル名に本文を書き、作成がそれを投稿する。もしエスケープ空白のガードが後退して
    // # がコメント扱いされると、ヒアドキュメントが消費されず作成の帰属が失われる — つまりガードが無いと
    // このフィクスチャは失敗する（red になる）。
    const entry = shellResult(
      "cat > review\\ #1.md <<'EOF'\nbody text\nEOF\ngh pr comment 42 --body-file review\\ #1.md",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not credit an unredirected read printed before the creation (structural source proof)', () => {
    // `cat url.txt` writes the comment URL to stdout before the creation runs;
    // the visible result is the read's, not the creation's, so attribute nothing.
    //
    // 日本語
    // `cat url.txt` は作成の実行前にコメント URL を標準出力へ書く。見えている結果は作成ではなく読み取りのものなので、何も帰属しない。
    const entry = shellResult(
      'cat url.txt\ngh pr comment 42 --body x',
      'https://github.com/o/r/pull/42#issuecomment-777',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('still attributes when the preceding command redirects stdout (heredoc body to a file)', () => {
    // The heredoc writes the body to a file (stdout redirected), contributing no
    // visible output, so the creation that follows is the provable source.
    //
    // 日本語
    // ヒアドキュメントは本文をファイルに書く（標準出力はリダイレクト済み）ので見える出力を生まない。
    // したがって後続の作成が、証明可能な出力元である。
    const entry = shellResult(
      "cat > note.md <<'EOF'\nbody text\nEOF\ngh pr comment 42 --body-file note.md",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('attributes a creation after a no-stdout builtin such as cd (F5)', () => {
    // cd writes nothing to stdout, so it must not count as a stdout producer
    // that vetoes the creation.
    //
    // 日本語
    // cd は標準出力に何も書かないので、作成を拒否する「標準出力の生成元」として数えてはならない。
    const entry = shellResult(
      'cd /tmp\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  // 【補足】cd && ヒアドキュメント→ファイル、export、set -e のような出力しないコマンドの後の作成は帰属すること。
  it('attributes cd && heredoc-to-file then create (F5, the corpus note shape)', () => {
    const entry = shellResult(
      "cd /tmp && cat > note.md <<'EOF'\nbody text\nEOF\ngh pr comment 42 --body-file note.md",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('attributes a creation after export (F5)', () => {
    const entry = shellResult(
      'export FOO=1\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('attributes a creation after set -e (silent operand form)', () => {
    const entry = shellResult(
      'set -e\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not attribute when a pipe downstream reads a FILE instead of stdin', () => {
    // `cat url.txt` ignores stdin and prints the file's old comment, so leading
    // the pipeline does not prove the visible output is the creation's.
    //
    // 日本語
    // `cat url.txt` は標準入力を無視してファイル内の古いコメントを表示するので、パイプラインの先頭にあることは
    // 見えている出力が作成のものだという証明にならない。
    const entry = shellResult(
      'gh pr comment 42 --body hi | cat url.txt',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not treat tee as a passthrough when its stdin is redirected from a file', () => {
    // `tee < url.txt` reads the FILE instead of the pipe, so the visible URL is
    // the file's old comment even though tee normally echoes stdin.
    //
    // 日本語
    // `tee < url.txt` はパイプではなくファイルを読むので、tee が普段は標準入力をそのまま出すとしても、
    // 見えている URL はファイル内の古いコメントである。
    const entry = shellResult(
      'gh pr comment 42 --body hi | tee < url.txt',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】ヒアストリングが tee の標準入力を置き換える場合も、素通し（passthrough）とはみなさない。
  it('does not treat tee as a passthrough when a herestring replaces its stdin', () => {
    const entry = shellResult(
      'gh pr comment 42 --body hi | tee <<< word',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】ここから「変数を表示しうる組み込みコマンド（export / set）」の扱い。export -p・引数なしの export/set・
  // set -o などは環境変数（そこにコメント URL が入っていることがある）を標準出力へ表示するので、
  // 第 2 の出力元として数え、帰属を拒否する。引用・エスケープ・変数展開・グロブ展開・ブレース展開で
  // 結果的に表示用の形になりうるものも、静的に「出力しない」と証明できないので拒否する。
  it('does not exempt a QUOTED export -p, which prints the variables', () => {
    // `export '-p'` runs the same print as `export -p`; stripping quoted spans
    // would turn it into an empty operand and wrongly look silent.
    //
    // 日本語
    // `export '-p'` は `export -p` と同じ表示を行う。引用部分を取り除いてしまうと空の引数になり、誤って無出力に見えてしまう。
    const entry = shellResult(
      "export REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111; false && gh pr comment 42 --body hi; export '-p'",
      'export REVIEW_URL="https://github.com/o/r/pull/42#issuecomment-111"',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】引用された値での export（FOO='bar'）は何も表示しないので、後続の作成は帰属すること。
  it('still attributes after export with a quoted value (silent operand form)', () => {
    const entry = shellResult(
      "export FOO='bar'\ngh pr comment 42 --body hi",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not exempt a BACKSLASH-escaped export -p (F1)', () => {
    // The shell removes the backslash, so the builtin still sees `-p`.
    // シェルはバックスラッシュを取り除くので、組み込みコマンドには依然として `-p` が渡る。
    const entry = shellResult(
      'export REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111; false && gh pr comment 42 --body hi; export \\-p',
      'export REVIEW_URL="https://github.com/o/r/pull/42#issuecomment-111"',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not exempt an ANSI-C quoted export -p (F1)', () => {
    // `$'-p'` is unquoted by the shell to the same `-p` argument.
    // `$'-p'` はシェルによって引用が外され、同じ `-p` 引数になる。
    const entry = shellResult(
      "export REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111; false && gh pr comment 42 --body hi; export $'-p'",
      'export REVIEW_URL="https://github.com/o/r/pull/42#issuecomment-111"',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not exempt an export operand that EXPANDS to a printing flag', () => {
    // `export $FLAGS` with FLAGS=-p prints; the operand text is not a literal
    // NAME/NAME=value, so its silence cannot be proven.
    //
    // 日本語
    // FLAGS=-p のとき `export $FLAGS` は表示を行う。引数のテキストがリテラルの NAME/NAME=value ではないので、
    // 無出力であることを証明できない。
    const entry = shellResult(
      'export REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111; FLAGS=-p; false && gh pr comment 42 --body hi; export $FLAGS',
      'export REVIEW_URL="https://github.com/o/r/pull/42#issuecomment-111"',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】二重引用符で囲んでも変数展開は起こるので、"$FLAGS" も同様に拒否する。
  it('does not exempt a QUOTED export operand that expands to a printing flag', () => {
    const entry = shellResult(
      'export REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111; FLAGS=-p; false && gh pr comment 42 --body hi; export "$FLAGS"',
      'export REVIEW_URL="https://github.com/o/r/pull/42#issuecomment-111"',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not exempt a set operand that expands away, leaving a bare set', () => {
    // `set $E` with an empty E is a bare `set`, which prints every variable.
    // E が空のとき `set $E` は引数なしの `set` になり、すべての変数を表示する。
    const entry = shellResult(
      'export REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111; E=; false && gh pr comment 42 --body hi; set $E',
      'REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('counts a trailing set -o as a stdout producer (it lists the options)', () => {
    // Two commands: the URL is the creation's own stdout, `allexport off` is
    // what `set -o` adds. `set -o` alone could never emit a comment URL.
    //
    // 日本語
    // 2 つのコマンド: URL は作成自身の標準出力で、`allexport off` は `set -o` が追加したもの。
    // `set -o` 単独ではコメント URL を出力しようがない。
    const entry = shellResult(
      'gh pr comment 42 --body hi; set -o',
      'https://github.com/o/r/pull/42#issuecomment-111\nallexport off',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('still attributes an ANSI-C quoted assignment (S1)', () => {
    // `$'FOO=1'` is unquoted by the shell to the literal word `FOO=1`; without
    // the ANSI-C branch the `$` would look like an unquoted expansion and the
    // operand would be refused.
    //
    // 日本語
    // `$'FOO=1'` はシェルによってリテラルの単語 `FOO=1` に引用解除される。ANSI-C 引用の分岐が無いと、`$` が
    // 引用されていない展開に見えて、引数が拒否されてしまう。
    const entry = shellResult(
      "export $'FOO=1'\ngh pr comment 42 --body hi",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('refuses a set cluster containing p as a deliberate over-count (S2)', () => {
    // bash `set -p` is privileged mode and prints nothing, so this costs one
    // attribution. The margin is kept on purpose rather than assuming every
    // shell treats `-p` the same way; the direction is fail-open.
    //
    // 日本語
    // bash の `set -p` は特権モードで何も表示しないので、これは帰属を 1 件失う。すべてのシェルが `-p` を同じように
    // 扱うと仮定するよりも、意図的にこの余裕を残している。方向としては fail-open。
    const entry = shellResult(
      'set -p\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not exempt a set operand that pathname expansion can delete', () => {
    // Under `nullglob` a pattern matching nothing is removed, so this runs a
    // bare `set`, which prints every variable. `shopt` is redirected so it is
    // not itself the second producer that would make this vacuous.
    //
    // 日本語
    // `nullglob` のもとでは何にも一致しないパターンは取り除かれるので、これは引数なしの `set` を実行し、すべての変数を
    // 表示する。`shopt` はリダイレクトしてあるので、それ自体が（テストを無意味にする）第 2 の出力元にはならない。
    const entry = shellResult(
      'U=issuecomment; export REVIEW_URL=https://github.com/o/r/pull/42#$U-111; shopt -s nullglob >/dev/null; false && gh pr comment 42 --body hi; set zzz*',
      'REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not exempt a brace list that expands into a set option', () => {
    // `set {-o,}` expands to `set -o ''`, which lists the options — the
    // unexpanded word looks like an innocuous positional parameter.
    //
    // 日本語
    // `set {-o,}` は `set -o ''` に展開され、オプション一覧を表示する — 展開前の単語は無害な位置パラメータに見える。
    const entry = shellResult(
      'gh pr comment 42 --body hi; set {-o,}',
      'https://github.com/o/r/pull/42#issuecomment-111\nallexport off',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not exempt an unquoted glob in an export operand', () => {
    // Bash protects an assignment word from `nullglob`, but the detector cannot
    // assume that across shells: a deleted `FOO=*` would leave a bare `export`.
    // Refusing it costs this attribution, which is the fail-open direction.
    //
    // 日本語
    // bash は代入語を `nullglob` から保護するが、検出器はそれをすべてのシェルで仮定できない: `FOO=*` が削除されると
    // 引数なしの `export` が残る。これを拒否するとこの帰属を失うが、それが fail-open の方向である。
    const entry = shellResult(
      'shopt -s nullglob >/dev/null\nexport FOO=*\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】set -- の後の単語は位置パラメータの設定であり表示はしない。引用されたグロブ値も展開されない。どちらも帰属する。
  it('still attributes after set -- with a glob (positional words never print)', () => {
    const entry = shellResult(
      'set -- zzz*\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('still attributes after a QUOTED glob in an export value', () => {
    const entry = shellResult(
      'export FOO="*"\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('refuses an export VALUE that expands (the word may not survive)', () => {
    // Bash keeps an assignment word, but the expanded text is unknown, so it
    // cannot be proven to survive `nullglob` in every shell. Refusing costs an
    // attribution; accepting could credit a reader as the author.
    //
    // 日本語
    // bash は代入語を保持するが、展開後のテキストは不明なので、すべてのシェルで `nullglob` を生き延びると証明できない。
    // 拒否すると帰属を 1 件失うが、受け入れると読んだだけの者を投稿者として扱いかねない。
    const entry = shellResult(
      'X="a -p"\nexport FOO=$X\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】PATH=$PATH:/x のような展開を含む値は（二重引用符で囲んでも）拒否し、単一引用符内（真にリテラル）なら帰属する。
  it('refuses export PATH=$PATH:/x for the same unprovable-survival reason', () => {
    const entry = shellResult(
      'export PATH=$PATH:/x\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('refuses a DOUBLE-quoted expansion (quotes do not stop expansion)', () => {
    const entry = shellResult(
      'export PATH="$PATH:/x"\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('still attributes a SINGLE-quoted expansion (truly literal)', () => {
    const entry = shellResult(
      "export SEARCH='$PATH:/x'\ngh pr comment 42 --body hi",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not exempt set "$@", which expands to ZERO words', () => {
    // With no positional parameters `"$@"` supplies no argument at all, so the
    // bare, printing `set` runs. Double quotes are not proof of a kept word.
    //
    // 日本語
    // 位置パラメータが無いとき `"$@"` は引数を一切渡さないので、引数なしで表示を行う `set` が実行される。
    // 二重引用符は単語が保持される証拠にならない。
    const entry = shellResult(
      'set --\nexport REVIEW_URL="https://github.com/o/r/pull/42#issuecomment-"111; false && gh pr comment 42 --body hi; set "$@"',
      'REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】エスケープされた $（\$@）はリテラルで展開されないので帰属する。
  it('still attributes an ESCAPED dollar (literal, never expands)', () => {
    const entry = shellResult(
      'set --\nset "\\$@"\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not exempt an EXTGLOB operand that nullglob can delete', () => {
    // `@(…)` carries none of `*?[`, yet under extglob+nullglob it vanishes and
    // leaves a bare `set`. `shopt` sits on its own line so the option is active
    // before the next command is parsed, and is redirected so it is not itself
    // the second producer that would make this vacuous.
    //
    // 日本語
    // `@(…)` は `*?[` のどれも含まないが、extglob+nullglob のもとでは消えて引数なしの `set` が残る。`shopt` は
    // 独立した行に置いてあるので、次のコマンドが解析される前にオプションが有効になる。また、リダイレクトしてあるので
    // それ自体が（テストを無意味にする）第 2 の出力元にはならない。
    const entry = shellResult(
      'shopt -s extglob nullglob >/dev/null\nU=issuecomment; export REVIEW_URL=https://github.com/o/r/pull/42#$U-111; false && gh pr comment 42 --body hi; set @(zzz-no-match)',
      'REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】引用された extglob 風の引数はパターンにならないので帰属する。
  it('still attributes a QUOTED extglob operand (never a pattern)', () => {
    const entry = shellResult(
      'set "@(zzz-no-match)"\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('refuses set "$E" too rather than model which expansions keep a word', () => {
    // `"$E"` does keep one empty parameter in bash, but telling it apart from
    // `"$@"` means modelling every expansion form. Refusing both is the
    // fail-open direction and keeps the rule a single quote-level distinction.
    //
    // 日本語
    // bash では `"$E"` は空の引数を 1 つ保持するが、それを `"$@"` と区別するには全展開形式をモデル化する必要がある。
    // 両方を拒否するのが fail-open の方向で、ルールを「引用レベルの区別」1 つに保てる。
    const entry = shellResult(
      'E=\nset "$E"\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】空白を含む引用された値、set -euo pipefail、set -- a b、素の cat への パイプ（標準入力の素通し）は
  // いずれも余計な出力を生まないので帰属する。
  it('still attributes after a quoted export value containing spaces', () => {
    const entry = shellResult(
      'export FOO="a -p"\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('still attributes after set -euo pipefail (option with its operand)', () => {
    const entry = shellResult(
      'set -euo pipefail\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('still attributes after set -- a b (positional parameters)', () => {
    const entry = shellResult(
      'set -- a b\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('attributes a creation piped into a bare cat (stdin passthrough)', () => {
    const entry = shellResult(
      'gh pr comment 42 --body hi | cat',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not exempt export -p, which prints the variables', () => {
    // No creation runs (`false && …`); the only comment URL is printed by
    // `export -p`, so the first word alone must not exempt it.
    //
    // 日本語
    // 作成は実行されない（`false && …`）。唯一のコメント URL は `export -p` が表示したものなので、
    // 先頭の単語だけで免除してはならない。
    const entry = shellResult(
      'export REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111; false && gh pr comment 42 --body hi; export -p',
      'export REVIEW_URL="https://github.com/o/r/pull/42#issuecomment-111"',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not exempt a bare export, which prints the variables', () => {
    // The creation is NOT redirected here, so a blanket exemption would leave
    // it as the sole producer and attribute; the bare `export` must count as a
    // second stdout producer instead.
    //
    // 日本語
    // ここでは作成がリダイレクトされていないので、一律に免除すると作成が唯一の出力元として残って帰属してしまう。
    // 代わりに、引数なしの `export` を第 2 の標準出力の生成元として数えなければならない。
    const entry = shellResult(
      'export REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111; gh pr comment 42 --body hi; export',
      'export REVIEW_URL="https://github.com/o/r/pull/42#issuecomment-111"',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】引数なしの set も変数を表示するので同様に拒否する。
  it('does not exempt a bare set, which prints the variables', () => {
    const entry = shellResult(
      'REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111; gh pr comment 42 --body hi; set',
      'REVIEW_URL=https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not treat a stderr-only redirect as silencing stdout (R2-1)', () => {
    // `cat url.txt 2>/dev/null` redirects only stderr; its stdout (the comment
    // URL) is still visible, and the creation's own stdout is redirected away,
    // so the visible result is the read's — attribute nothing.
    //
    // 日本語
    // `cat url.txt 2>/dev/null` は標準エラーだけをリダイレクトする。その標準出力（コメント URL）は見えたままで、
    // 作成自身の標準出力は捨てられているので、見えている結果は読み取りのもの — 何も帰属しない。
    const entry = shellResult(
      'cat url.txt 2>/dev/null; gh pr comment 42 --body hi >/dev/null',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not credit a read printed AFTER the redirected creation (R2-1)', () => {
    // The source proof covers the whole command, not just the prefix: the cat
    // after the creation is the visible stdout source, not the creation.
    //
    // 日本語
    // 出どころの証明はコマンド全体に及び、前方部分だけではない: 作成の後にある cat が見える標準出力の出どころであり、作成ではない。
    const entry = shellResult(
      'gh pr comment 42 --body hi >/dev/null; cat url.txt',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute a two-heredoc body printed back by cat (H1 is over-attribution)', () => {
    // The second heredoc body (creation-shaped text + URL) is written to the
    // file and printed by `cat note.md`; no gh runs. The visible output is not
    // provably a creation's, so attribute nothing.
    //
    // 日本語
    // 2 つ目のヒアドキュメント本文（作成コマンド風のテキスト + URL）はファイルに書かれ、`cat note.md` で表示される。
    // gh は実行されない。見えている出力が作成のものだと証明できないので、何も帰属しない。
    const entry = shellResult(
      "cat >note.md <<'A' <<'B'\nignored\nA\ngh pr comment 42 --body hi\nhttps://github.com/o/r/pull/42#issuecomment-111\nB\ncat note.md",
      'gh pr comment 42 --body hi\nhttps://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not scan a heredoc with an escaped delimiter as a creation', () => {
    // <<\EOF is <<'EOF': the body is data, and the example creation inside it
    // must not attribute.
    //
    // 日本語
    // <<\EOF は <<'EOF' と同じ: 本文はデータであり、その中の作成コマンドの例を帰属させてはならない。
    const entry = shellResult(
      'cat > note.md <<\\EOF\ngh pr comment 42 --body x\nEOF',
      'https://github.com/o/r/pull/42#issuecomment-777',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('attributes a creation after a heredoc with an escaped delimiter (H2)', () => {
    // The escaped delimiter must still be recognised so the body is consumed
    // and its apostrophe does not swallow the creation that follows.
    //
    // 日本語
    // エスケープされた区切りも認識して本文を消費し、本文中のアポストロフィが後続の作成を飲み込まないようにしなければならない。
    const entry = shellResult(
      "cat > note.md <<\\EOF\nit's quoted\nEOF\ngh pr comment 42 --body-file note.md",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not let a line continuation hide a real comment before a later heredoc', () => {
    // `: \` + newline joins to `: # Use <<'EOF' …`: the # is a real comment, the
    // gh api read between it and the later heredoc is real → two API commands.
    //
    // 日本語
    // `: \` + 改行は `: # Use <<'EOF' …` に結合される: この # は本物のコメントで、それと後方のヒアドキュメントの間にある
    // gh api の読み取りは本物 → API コマンドが 2 つある。
    const entry = shellResult(
      "gh pr comment 42 --body hi >/dev/null\n: \\\n# Use <<'EOF' for the note\ngh api repos/o/r/issues/comments/111 --jq .html_url\ncat >/dev/null <<'EOF'\nplain note\nEOF",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】<<-（タブのインデントを除去する形式）や二重引用符付きの区切りのヒアドキュメントも、本文を正しく読み飛ばして帰属できること。
  it('attributes a creation after a <<- heredoc with a tab-indented delimiter', () => {
    const entry = shellResult(
      "cat > note.md <<-'EOF'\n\tit's quoted\n\tEOF\ngh pr comment 42 --body-file note.md",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('attributes a creation after a heredoc with a double-quoted delimiter', () => {
    const entry = shellResult(
      'cat > note.md <<"EOF"\nit\'s quoted\nEOF\ngh pr comment 42 --body-file note.md',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('does not re-read a herestring as a heredoc (redirected herestring then create)', () => {
    // The <<< is a herestring, not a heredoc; the redirected cat contributes no
    // visible stdout, so the creation is the provable source.
    //
    // 日本語
    // <<< はヒアストリングでありヒアドキュメントではない。リダイレクトされた cat は見える標準出力を生まないので、
    // 作成が証明可能な出力元である。
    const entry = shellResult(
      'cat <<< x >/dev/null\ngh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  it('treats a # at the very start of the command as a comment', () => {
    // The i===0 word boundary: the leading comment (even one mentioning
    // <<'EOF') is ignored, leaving the creation as the sole stdout source.
    //
    // 日本語
    // i===0 の単語境界: 先頭のコメント（<<'EOF' に言及するものでも）は無視され、作成が唯一の標準出力の出どころとして残る。
    const entry = shellResult(
      "# Use <<'EOF' note\ngh pr comment 42 --body hi",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('111')]);
  });

  // 【補足】POST の引用された本文に '--method GET' という文字列があっても、GET として拒否しないこと。
  it('does not veto a POST whose quoted body merely quotes --method GET', () => {
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments -X POST -f body='--method GET' --jq '.id'",
      '45678',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('45678')]);
  });

  it('does not attribute a GET listing chained with an unrelated -f (stat -f)', () => {
    // The write flag must be in the same pipeline stage as the collection
    // path; a trailing `stat -f` in the chain is not a POST body field.
    //
    // 日本語
    // 書き込みフラグはコレクションパスと同じパイプラインステージになければならない。連結の末尾にある `stat -f` は POST 本文のフィールドではない。
    const entry = shellResult(
      "gh api repos/QwenLM/qwen-code/issues/15974/comments --jq '.[] | {id, user: .user.login}' | tail -20; echo done; stat -f '%Sm %N' report.md",
      '[{"id":6538275524},{"id":111}]',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】grep のパターン中の作成サブコマンドは帰属しない。作成の出力を tee などの読み手にパイプする場合は帰属する。
  it('does not attribute a creation subcommand inside a quoted grep pattern', () => {
    const entry = shellResult(
      "grep -n 'gh pr comment' scripts/post.sh",
      'https://github.com/o/r/pull/1#issuecomment-999',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('still attributes a creation piped into a reader', () => {
    const entry = shellResult(
      'gh pr comment 42 --body hi | tee comment.log',
      'https://github.com/o/r/pull/42#issuecomment-777',
    );
    expect(extractPostedCommentIds(entry)).toContain(issueCommentKey('777'));
  });

  // 【補足】チャネルから届いた GitHub イベント（ユーザーメッセージとして記録される）に含まれる URL は、
  // シェルツール結果ではないので帰属しない。
  it('does not attribute a received channel event (user message)', () => {
    const entry = {
      type: 'user',
      provenance: 'real_user',
      message: {
        role: 'user',
        parts: [
          {
            text: '[GitHub event for a PR this session follows] … https://github.com/o/r/pull/7#issuecomment-111',
          },
        ],
      },
    };
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  // 【補足】コメント以外のエンドポイント（PR 本体の更新など）の JSON id は採らないこと。
  it('does not grab a bare JSON id from a non-comments endpoint', () => {
    const entry = shellResult(
      'gh api repos/o/r/pulls/7 -X POST -f title=x',
      '{"id":424242}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute a review body creation (out of scope, different id table)', () => {
    // Review bodies are not delivered by the watch, and a review-object id is
    // not an inline review-comment id; neither spelling may credit the session.
    //
    // 日本語
    // レビュー本文は監視によって配信されないし、レビューオブジェクトの id はインラインレビューコメントの id ではない。
    // どちらの書き方でもセッションに帰属させてはならない。
    const ghReview = shellResult(
      'gh pr review 42 --approve --body "LGTM"',
      'https://github.com/o/r/pull/42#pullrequestreview-123',
    );
    expect(extractPostedCommentIds(ghReview)).toEqual([]);
    const apiReview = shellResult(
      'gh api repos/o/r/pulls/42/reviews -X POST -f event=COMMENT -f body=summary',
      '{"id":999}',
    );
    expect(extractPostedCommentIds(apiReview)).toEqual([]);
  });

  // 【補足】ここからは gh api のフラグ順序、環境変数の前置代入、JSON 本文中に引用された URL、シェルコメント中の
  // サブコマンドや書き込みフラグ、curl --request GET、リダイレクトされた作成の後に連結された読み取り（URL/JSON/id）、
  // 作成結果の後に続く trailer 行など、細かな表記ゆれ・紛らわしいケースを 1 つずつ確認する。
  it('attributes a gh api creation whose write flags precede the collection path', () => {
    const entry = shellResult(
      'gh api --method POST --input p.json repos/o/r/issues/5/comments',
      '{"id":987}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('987')]);
  });

  it('does not attribute a flags-first gh api GET listing', () => {
    const entry = shellResult(
      'gh api -F per_page=100 repos/o/r/issues/42/comments --method GET',
      '[{"id":111},{"id":222}]',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('attributes a creation behind bare environment assignments', () => {
    const entry = shellResult(
      'FOO=1 BAR=2 gh api repos/o/r/issues/5/comments -X POST -f body=x',
      '{"id":701}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('701')]);
  });

  it('credits only the top-level id of a JSON result, not a URL quoted in its body', () => {
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments -f body='see https://github.com/o/r/pull/42#issuecomment-111' --jq '{id,body}'",
      '{"id":900,"body":"see https://github.com/o/r/pull/42#issuecomment-111"}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('900')]);
  });

  it('does not attribute a bare URL produced by a read chained after a redirected creation', () => {
    const entry = shellResult(
      "gh pr comment 42 --body-file report.md >/dev/null && gh api repos/o/r/issues/42/comments --jq '.[0].html_url'",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('still attributes a lone creation whose output is a single comment URL', () => {
    const entry = shellResult(
      'gh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-777',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('777')]);
  });

  it('does not attribute a read whose shell comment merely names a creation subcommand', () => {
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments --jq '.[0].html_url' # gh pr comment",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute a read whose shell comment contains a write flag', () => {
    const entry = shellResult(
      'gh api repos/o/r/issues/42/comments # -f body=x',
      '{"id":111}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute an unquoted search for a creation subcommand', () => {
    const entry = shellResult(
      'grep -n gh pr comment scripts/post.sh',
      'https://github.com/o/r/pull/1#issuecomment-999',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('vetoes curl --request GET even when a jq stage reduces the listing to one URL', () => {
    const entry = shellResult(
      "curl --request GET https://api.github.com/repos/o/r/issues/42/comments -d per_page=100 | jq -r '.[0].html_url'",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('vetoes a quoted curl --request "GET" method value', () => {
    const entry = shellResult(
      'curl --request "GET" https://api.github.com/repos/o/r/issues/42/comments -d per_page=100',
      '{"id":111}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute a JSON object produced by a read chained after a redirected creation', () => {
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments -f body=hi >/dev/null && gh api repos/o/r/issues/42/comments --jq '.[0] | {id,body}'",
      '{"id":111,"body":"someone else wrote this"}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not attribute a bare id produced by a read chained after a redirected creation', () => {
    const entry = shellResult(
      "gh api repos/o/r/issues/42/comments -f body=hi >/dev/null && gh api repos/o/r/issues/42/comments --jq '.[0].id'",
      '111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('counts a wrapper-with-flags read in a chain (env -u) when checking output origin', () => {
    const entry = shellResult(
      "gh pr comment 42 --body-file report.md >/dev/null && env -u HTTP_PROXY gh api repos/o/r/issues/42/comments --jq '.[0].html_url'",
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('does not split a shell comment on its separators into a phantom creation', () => {
    const entry = shellResult(
      'cat comment-url.txt # inspect; gh pr comment 42 --body hi',
      'https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([]);
  });

  it('still attributes a lone creation with a JSON result (origin-check control)', () => {
    const entry = shellResult(
      'gh api repos/o/r/issues/42/comments -f body=hi',
      '{"id":900}',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('900')]);
  });

  it('attributes a creation whose JSON object is followed by a trailer line', () => {
    const entry = shellResult(
      'gh api repos/o/r/pulls/42/comments/7/replies -f body=x',
      '{ "id": 3180644908 }\nALL DONE',
    );
    expect(extractPostedCommentIds(entry)).toEqual([
      reviewCommentKey('3180644908'),
    ]);
  });

  it('does not scan a URL in the trailer of a structured creation result', () => {
    const entry = shellResult(
      'gh api repos/o/r/issues/42/comments -f body=x',
      '{"id":900}\nsee https://github.com/o/r/pull/42#issuecomment-111',
    );
    expect(extractPostedCommentIds(entry)).toEqual([issueCommentKey('900')]);
  });

  // 【補足】null・空オブジェクト・シェル以外のツール結果（write_file）など、対象外や不正な形のエントリは例外を投げず空配列を返すこと。
  it('ignores non-shell tool results and malformed entries', () => {
    expect(extractPostedCommentIds(null)).toEqual([]);
    expect(extractPostedCommentIds({})).toEqual([]);
    expect(
      extractPostedCommentIds({
        type: 'tool_result',
        message: {
          parts: [{ functionResponse: { name: 'write_file', response: {} } }],
        },
      }),
    ).toEqual([]);
  });
});

// 【補足】実ファイル（OS の一時ディレクトリに作る JSONL）を使い、増分走査とキャッシュを検証する。
// afterEach でモジュール内キャッシュを消し、一時ディレクトリを削除して、テスト間の干渉を防ぐ。
describe('postedCommentIdsForTranscript (incremental scan)', () => {
  let dir: string | undefined;

  afterEach(async () => {
    clearPostedCommentScanCache();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  // 【補足】追記ごとに ID が蓄積されること（追記分だけを走査）と、ファイルが変化していなければ
  // キャッシュ済みの同じ Set インスタンスがそのまま返ること（toBe は参照の同一性を比較）。
  it('accumulates ids across appends and answers unchanged files from cache', async () => {
    dir = await mkdtemp(join(tmpdir(), 'posted-comments-'));
    const path = join(dir, 'session.jsonl');
    const first = shellResult(
      'gh pr comment 1 --body a',
      'https://github.com/o/r/pull/1#issuecomment-10',
    );
    await writeFile(path, JSON.stringify(first) + '\n');
    const a = await postedCommentIdsForTranscript(path);
    expect([...a]).toEqual([issueCommentKey('10')]);

    const second = shellResult(
      'gh api repos/o/r/pulls/1/comments -f body=b',
      '{"id":20,"html_url":"https://github.com/o/r/pull/1#discussion_r20"}',
    );
    await appendFile(path, JSON.stringify(second) + '\n');
    const b = await postedCommentIdsForTranscript(path);
    expect([...b].sort()).toEqual(
      [issueCommentKey('10'), reviewCommentKey('20')].sort(),
    );

    // Unchanged file: same set instance from cache.
    // 変化の無いファイル: キャッシュから同じ Set インスタンスが返る。
    const c = await postedCommentIdsForTranscript(path);
    expect(c).toBe(b);
  });

  // 【補足】末尾の改行が無い書きかけの行は消費せず、残りが追記されて行が完成してから読むこと（壊れた JSON を読まない）。
  it('leaves a trailing partial line unconsumed until it completes', async () => {
    dir = await mkdtemp(join(tmpdir(), 'posted-comments-'));
    const path = join(dir, 'session.jsonl');
    const entry = shellResult(
      'gh pr comment 1 --body a',
      'https://github.com/o/r/pull/1#issuecomment-30',
    );
    const full = JSON.stringify(entry);
    await writeFile(path, full.slice(0, full.length - 5)); // no trailing newline, truncated （末尾の改行なし・途中で切れた行）
    expect([...(await postedCommentIdsForTranscript(path))]).toEqual([]);
    await appendFile(path, full.slice(full.length - 5) + '\n');
    expect([...(await postedCommentIdsForTranscript(path))]).toEqual([
      issueCommentKey('30'),
    ]);
  });

  // 【補足】存在しないトランスクリプトは例外ではなく空集合（fail-open）。
  it('returns an empty set for a missing transcript', async () => {
    dir = await mkdtemp(join(tmpdir(), 'posted-comments-'));
    const ids = await postedCommentIdsForTranscript(join(dir, 'absent.jsonl'));
    expect(ids.size).toBe(0);
  });

  // 【補足】キャッシュ上限（MAX_TRANSCRIPT_SCAN_CACHE = 256）を超える 257 ファイルを走査すると、
  // 最初に入れたファイルが追い出され、再走査で新しい Set が作られる（同一インスタンスではない）こと。
  it('evicts the oldest cached transcript past the bound', async () => {
    dir = await mkdtemp(join(tmpdir(), 'posted-comments-'));
    const paths: string[] = [];
    for (let i = 0; i < 257; i++) {
      const p = join(dir, `s${i}.jsonl`);
      const entry = shellResult(
        'gh pr comment 1 --body a',
        `https://github.com/o/r/pull/1#issuecomment-${i}`,
      );
      await writeFile(p, JSON.stringify(entry) + '\n');
      paths.push(p);
    }
    const first = await postedCommentIdsForTranscript(paths[0]!);
    expect([...first]).toEqual([issueCommentKey('0')]);
    for (let i = 1; i < 257; i++) {
      await postedCommentIdsForTranscript(paths[i]!);
    }
    // The oldest entry was evicted, so re-scanning rebuilds a fresh set rather
    // than returning the cached instance (removing the eviction keeps it cached).
    //
    // 日本語
    // 最も古いエントリは追い出されたので、再走査はキャッシュ済みのインスタンスを返すのではなく新しい集合を作り直す
    // （追い出し処理を取り除くとキャッシュに残ったままになる）。
    const rescan = await postedCommentIdsForTranscript(paths[0]!);
    expect([...rescan]).toEqual([issueCommentKey('0')]);
    expect(rescan).not.toBe(first);
  });
});
