/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  statSync,
  readFileSync,
  utimesSync,
  existsSync,
  readdirSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SSH_WORKSPACE_SCRIPT } from './ssh-workspace-script.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】このファイルの役割: SSH_WORKSPACE_SCRIPT（ssh-workspace-script.ts に文字列として埋め込まれた
// Python スクリプト）を、実際に python3 で実行して動作を検証する結合テスト。
// 本番では ssh-workspace.ts の SshWorkspaceClient がこのスクリプトを `python3 -c` でリモートホスト上で実行し、
// stdin に { root, operation, params } の JSON を送り、stdout から JSON 応答を受け取る。
// このテストでは ssh を介さず、ローカルの一時ディレクトリを「リモートのワークスペース root」に見立てて
// 直接 python3 を起動する。検証対象は read/write/list/glob/grep/execute 等の各操作の結果形式、
// ワークスペース外への脱出（../ やシンボリックリンク）防止、.gitignore/.qwenignore の尊重、
// サイズ上限、接続断時のリモートプロセス停止など、セキュリティと正確性に関わる挙動。

// 【補足】スクリプトが返す応答の形。ok=true なら result に結果、ok=false なら error に code/message が入る。
interface Reply {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

/** The exact reply shapes for a success and for a failure with `code`. （成功時の応答と、`code` 付き失敗時の応答の正確な形） */
// 【補足】期待値を短く書くためのヘルパー。failure は message を含めないので、toMatchObject と組み合わせて
// 「code が一致すること」だけを検証する（toEqual だと message 不一致で失敗する）。
const success = (result: unknown) => ({ ok: true, result });
const failure = (code: string) => ({ ok: false, error: { code } });

// 【補足】Windows ではスキップ（スクリプトは POSIX 系のリモートホストを前提とし、シンボリックリンクや
// パーミッションビット、プロセスグループなどの検証が成立しないため）。
// 各テストで新しい一時ディレクトリを作り、realpathSync で実体パスに正規化してから root とする
// （macOS の /tmp → /private/tmp のようなリンクがあると、スクリプトが返す正規化パスと比較できないため）。
describe.skipIf(process.platform === 'win32')('SSH filesystem script', () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-ssh-script-')));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // 【補足】1 回のファイル操作要求を同期実行するヘルパー。spawnSync で python3 -c <スクリプト> を起動し、
  // stdin に JSON 要求を渡して stdout の JSON 応答を返す。
  // env はテストごとに環境変数（PATH や GIT_DIR）を差し替えるため、script は改変版スクリプトを注入するために使う。
  // stderr が空・終了コード 0 であることも毎回確認する（エラーも必ず JSON 応答で返すという契約の検証）。
  function request(
    operation: string,
    params: Record<string, unknown> = {},
    env?: NodeJS.ProcessEnv,
    script = SSH_WORKSPACE_SCRIPT,
  ): Reply {
    const child = spawnSync('python3', ['-c', script], {
      input: JSON.stringify({ root, operation, params }),
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 32 * 1024 * 1024,
      env,
    });
    expect(child.error).toBeUndefined();
    expect(child.stderr).toBe('');
    expect(child.status).toBe(0);
    return JSON.parse(child.stdout) as Reply;
  }

  /** Runs `execute` to completion; `frames()` parses its output after the caller's own checks. （`execute` 操作を完了まで実行する。`frames()` は呼び出し側が自分の検証を済ませた後で出力を解析する） */
  // 【補足】execute の出力は 1 行 1 JSON の「フレーム」列（出力断片 { stream, data } と最後の終了フレーム）。
  // frames を関数にして遅延評価にしているのは、出力が JSON でなかった場合でも先に status 等を検証できるようにするため。
  // `...(cond && { timeout })` は条件が真のときだけプロパティを追加する TypeScript/JS の定番イディオム。
  function runExecute(params: Record<string, unknown>, timeout?: number) {
    const child = spawnSync('python3', ['-c', SSH_WORKSPACE_SCRIPT], {
      input: JSON.stringify({ root, operation: 'execute', params }),
      encoding: 'utf8',
      ...(timeout !== undefined && { timeout }),
    });
    const frames = () =>
      child.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    return { child, frames };
  }

  // 【補足】出力フレームの Base64 データを復号して連結し、1 つの文字列に戻す。
  const decode = (frames: Array<{ data: string }>) =>
    frames
      .map((frame) => Buffer.from(frame.data, 'base64').toString())
      .join('');

  // 【補足】基本の読み書きを検証する。
  // 1. probe は正規化済みの root を返す。
  // 2. read は BOM（﻿）や CRLF を勝手に除去・変換せず、そのままの内容とバイト数、sha256 ハッシュを返す。
  // 3. write の expectedHash（楽観的ロック）: 読んだ時のハッシュと現在の内容が一致すれば置換でき、
  //    既存ファイルのパーミッション（0o700）も維持される。
  // 4. 置換後に古いハッシュで再度書くと 'hash_mismatch' で拒否され、内容は変わらない
  //    （他者がファイルを変更していた場合に上書きしてしまう事故を防ぐ）。
  it('probes the remote root and preserves UTF-8 BOM and CRLF in reads and conditional writes', () => {
    expect(request('probe')).toEqual(success({ directory: root }));
    const content = '\uFEFF你好\r\nsecond\r\n';
    writeFileSync(join(root, 'script.sh'), content, { mode: 0o700 });
    const read = request('read', { path: 'script.sh' });
    expect(read.ok).toBe(true);
    const result = read.result as {
      content: string;
      hash: string;
      sizeBytes: number;
    };
    expect(result).toMatchObject({
      content,
      sizeBytes: Buffer.byteLength(content),
      hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
    expect(
      request('write', {
        path: 'script.sh',
        content: 'changed\r\n',
        expectedHash: result.hash,
        mode: 'replace',
      }),
    ).toMatchObject(success({ created: false }));
    expect(statSync(join(root, 'script.sh')).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(root, 'script.sh'), 'utf8')).toBe('changed\r\n');
    expect(
      request('write', {
        path: 'script.sh',
        content: 'stale',
        expectedHash: result.hash,
        mode: 'replace',
      }),
    ).toMatchObject(failure('hash_mismatch'));
    expect(readFileSync(join(root, 'script.sh'), 'utf8')).toBe('changed\r\n');
  });

  // 【補足】mode: 'create'（新規作成）の検証。新規ファイルは所有者のみ読み書き可（0o600）で作られ、
  // 既に存在すれば 'file_already_exists'。mode: 'replace' で expectedHash なしは 'invalid_argument'
  // （ハッシュ確認なしの上書きは許可しない）。
  it('creates private files atomically and rejects overwrite through create mode', () => {
    expect(request('mkdir', { path: 'a/b', recursive: true }).ok).toBe(true);
    expect(
      request('write', { path: 'a/b/new', content: 'one', mode: 'create' }),
    ).toMatchObject(success({ created: true, sizeBytes: 3 }));
    expect(statSync(join(root, 'a/b/new')).mode & 0o777).toBe(0o600);
    expect(
      request('write', { path: 'a/b/new', content: 'two', mode: 'create' }),
    ).toMatchObject(failure('file_already_exists'));
    expect(
      request('write', { path: 'a/b/new', content: 'two', mode: 'replace' }),
    ).toMatchObject(failure('invalid_argument'));
  });

  // 【補足】ワークスペース外へのアクセス防止の検証（read/write 両方）。
  // - '../outside' や絶対パス '/etc/passwd' → 'path_outside_workspace'
  // - ファイルへのシンボリックリンク 'link'、ディレクトリリンクを経由する 'directory-link/safe' → 'symlink_escape'
  //   （リンク先が root 内でも、リンクを辿ること自体を禁止している）
  // 書き込みが全て拒否され 'safe' の内容が変わらないこと、stat ではリンク自体を 'symlink' として報告することも確認。
  it('rejects traversal and symbolic links for both reads and writes', () => {
    writeFileSync(join(root, 'safe'), 'original');
    symlinkSync(join(root, 'safe'), join(root, 'link'));
    symlinkSync(root, join(root, 'directory-link'));
    for (const operation of ['read', 'write'])
      for (const [path, code] of [
        ['../outside', 'path_outside_workspace'],
        ['/etc/passwd', 'path_outside_workspace'],
        ['link', 'symlink_escape'],
        ['directory-link/safe', 'symlink_escape'],
      ])
        expect(request(operation, { path, content: 'changed' })).toMatchObject(
          failure(code),
        );
    expect(readFileSync(join(root, 'safe'), 'utf8')).toBe('original');
    expect(request('stat', { path: 'link' })).toMatchObject(
      success({ kind: 'symlink' }),
    );
  });

  // 【補足】バイナリ読み込み（readBytes）の検証。
  // - data（Base64）で書いたバイナリを、範囲指定なしで読むとハッシュ付きで返る。
  // - offset/maxBytes で一部の範囲（ウィンドウ）だけを読むと、その範囲のデータと「ファイル全体の」サイズが返る。
  //   部分読みではファイル全体のハッシュを計算しないので hash は含まれない（toEqual で厳密に確認）。
  // - 負の offset は 'invalid_argument'。
  // - テキスト読み込み（read）では NUL を含むファイルは 'binary_file'、UTF-8 でないファイルは 'unsupported_encoding'。
  it('returns bounded byte windows with the full file size and hash', () => {
    const bytes = Buffer.from([0, 255, 1, 2, 3]);
    expect(
      request('write', {
        path: 'bytes',
        data: bytes.toString('base64'),
        mode: 'create',
      }).ok,
    ).toBe(true);
    expect(request('readBytes', { path: 'bytes' })).toMatchObject(
      success({ hash: expect.stringMatching(/^sha256:/) }),
    );
    expect(
      request('readBytes', { path: 'bytes', offset: 1, maxBytes: 2 }),
    ).toEqual(
      success({
        data: bytes.subarray(1, 3).toString('base64'),
        sizeBytes: 5,
      }),
    );
    expect(request('readBytes', { path: 'bytes', offset: -1 })).toMatchObject(
      failure('invalid_argument'),
    );
    expect(request('read', { path: 'bytes' })).toMatchObject(
      failure('binary_file'),
    );
    writeFileSync(join(root, 'non-utf8'), Buffer.from([255, 254]));
    expect(request('read', { path: 'non-utf8' })).toMatchObject(
      failure('unsupported_encoding'),
    );
  });

  // 【補足】テキスト読み込みの上限（16MiB）を 1 バイト超えるファイルは、途中まで読んだ内容を返すのではなく
  // 'file_too_large' で失敗すること、存在しないファイルは 'path_not_found' になることを確認する。
  // （ここでは root 内の絶対パスを渡しているので、root 内の絶対パスは許可されることも暗に検証している）
  it('enforces the file size limit without returning partial text as complete', () => {
    const file = join(root, 'large');
    writeFileSync(file, Buffer.alloc(16 * 1024 * 1024 + 1));
    expect(request('read', { path: file })).toMatchObject(
      failure('file_too_large'),
    );
    expect(request('read', { path: 'missing' })).toMatchObject(
      failure('path_not_found'),
    );
  });

  // 【補足】glob/grep が ignore ルールを守ることの検証。
  // 1. .gitignore の ignored.txt と .qwenignore の secret.txt を、あえて `git add --force` で追跡対象にする。
  //    それでも検索結果から除外されること（「追跡済みなら表示」ではなく ignore ルールを優先）。
  // 2. core.fsmonitor に「実行されたら印のファイルを作る」スクリプトを設定し、検索時に git が
  //    リポジトリ設定由来の外部プログラムを実行しないこと（最後の fsmonitor-ran が存在しない）を確認する。
  //    リモートの悪意あるリポジトリ設定で任意コード実行されるのを防ぐセキュリティ検証。
  // 3. 環境変数 GIT_DIR が不正な場所を指していても、それに影響されず同じ結果になる。
  // 4. grep の limit / caseSensitive / path 指定、結果が上限で切れたときの truncated: true。
  it('honors Git and Qwen ignore rules, including tracked files, and bounds search results', () => {
    execFileSync('git', ['init', '-q', root]);
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
    writeFileSync(join(root, '.qwenignore'), 'secret.txt\n');
    for (const name of [
      'ignored.txt',
      'secret.txt',
      'visible.txt',
      'src/nested.txt',
    ]) {
      writeFileSync(join(root, name), 'needle\nNEEDLE\n');
    }
    execFileSync('git', [
      '-C',
      root,
      'add',
      '--force',
      'ignored.txt',
      'secret.txt',
    ]);
    const monitor = join(root, '.git', 'test-fsmonitor');
    writeFileSync(monitor, '#!/bin/sh\ntouch "$PWD/fsmonitor-ran"\n', {
      mode: 0o700,
    });
    execFileSync('git', ['-C', root, 'config', 'core.fsmonitor', monitor]);
    expect(request('glob', { pattern: '**/*.txt' })).toEqual(
      success({
        paths: [join(root, 'src/nested.txt'), join(root, 'visible.txt')],
        truncated: false,
      }),
    );
    expect(
      request(
        'glob',
        { pattern: '**/*.txt' },
        { ...process.env, GIT_DIR: join(root, 'missing-git-directory') },
      ),
    ).toMatchObject(
      success({
        paths: [join(root, 'src/nested.txt'), join(root, 'visible.txt')],
      }),
    );
    expect(
      request('grep', {
        pattern: 'needle',
        glob: '*.txt',
        caseSensitive: false,
        limit: 1,
      }),
    ).toEqual(success({ text: 'src/nested.txt:1:needle', truncated: true }));
    expect(request('glob', { pattern: '*.txt', path: 'src' })).toEqual(
      success({ paths: [join(root, 'src/nested.txt')], truncated: false }),
    );
    expect(request('grep', { pattern: 'needle', glob: '*.txt' })).toMatchObject(
      success({
        text: 'src/nested.txt:1:needle\nvisible.txt:1:needle',
        truncated: false,
      }),
    );
    expect(existsSync(join(root, 'fsmonitor-ran'))).toBe(false);
  });

  // 【補足】追加の ignore ファイルの扱いをファイル名ごとに検証する。
  // - .qwenignore で first.txt を除外し、追加 ignore ファイルで `!first.txt`（除外の取り消し）と second.txt の除外を書く。
  //   結果に first.txt が戻らないこと＝ .qwenignore の除外は他のファイルで打ち消せないこと、second.txt も除外されることを確認。
  // - .agentignore/.aiignore は既定で読まれるので options 不要。それ以外は ignoreFiles で明示する
  //   （'./.cursorignore' や '.config/./ignore' のような冗長な表記も正規化されて効くこと）。
  // - 最後に .git と .qwenignore を消すと（git なしで ignore を正しく解釈できないため）、
  //   黙って不完全な結果を返さず 'unsupported_ignore' で失敗することを確認する。
  it.each([
    '.agentignore',
    '.aiignore',
    '.cursorignore',
    '.config/ignore',
    './.cursorignore',
    '.config/./ignore',
  ])(
    'applies %s to tracked and untracked search results and listings',
    (ignoreFile) => {
      execFileSync('git', ['init', '-q', root]);
      mkdirSync(join(root, '.config'));
      writeFileSync(join(root, '.qwenignore'), 'first.txt\n');
      writeFileSync(join(root, ignoreFile), '!first.txt\nsecond.txt\n');
      for (const name of ['first.txt', 'second.txt', 'visible.txt'])
        writeFileSync(join(root, name), 'needle\n');
      execFileSync('git', ['-C', root, 'add', '-f', 'first.txt']);
      const options = ['.agentignore', '.aiignore'].includes(ignoreFile)
        ? {}
        : { ignoreFiles: ['.qwenignore', ignoreFile] };
      expect(request('glob', { pattern: '**/*.txt', ...options })).toEqual(
        success({ paths: [join(root, 'visible.txt')], truncated: false }),
      );
      expect(
        request('grep', { pattern: 'needle', glob: '*.txt', ...options }),
      ).toEqual(success({ text: 'visible.txt:1:needle', truncated: false }));
      const listed = request('list', { ...options }).result as Array<{
        name: string;
      }>;
      expect(listed.map((entry) => entry.name)).not.toContain('first.txt');
      expect(listed.map((entry) => entry.name)).not.toContain('second.txt');
      rmSync(join(root, '.git'), { recursive: true });
      rmSync(join(root, '.qwenignore'));
      for (const operation of ['glob', 'grep'])
        expect(request(operation, { pattern: '*', ...options })).toMatchObject(
          failure('unsupported_ignore'),
        );
    },
  );

  // 【補足】gitUntrackedStats（未追跡ファイルの追加行数を集計する操作。差分表示用）の検証。
  // - 'text' は 8 バイトだが maxBytes: 6 で途中までしか読まない → 2 行、truncated: true。
  // - バイナリ、シンボリックリンク（リンク先は辿らない）、存在しないファイルはすべて isBinary: true・0 行扱い。
  // - ワークスペース外のパスは 'path_outside_workspace'。
  // - maxLines: 1 を指定すると、内容の先頭 1 行（lines）も返す。
  it('collects bounded Git untracked statistics in one request without following links', () => {
    writeFileSync(join(root, 'text'), 'one\ntwo\n');
    writeFileSync(join(root, 'binary'), Buffer.from([0, 1, 2]));
    symlinkSync('/outside-workspace', join(root, 'link'));
    expect(
      request('gitUntrackedStats', {
        paths: ['text', 'binary', 'link', 'missing'],
        maxBytes: 6,
      }),
    ).toEqual(
      success([
        { path: 'text', added: 2, isBinary: false, truncated: true },
        { path: 'binary', added: 0, isBinary: true, truncated: false },
        { path: 'link', added: 0, isBinary: true, truncated: false },
        { path: 'missing', added: 0, isBinary: true, truncated: false },
      ]),
    );
    expect(
      request('gitUntrackedStats', { paths: ['../outside'] }),
    ).toMatchObject(failure('path_outside_workspace'));
    expect(
      request('gitUntrackedStats', { paths: ['text'], maxLines: 1 }),
    ).toMatchObject(
      success([{ path: 'text', added: 2, lines: ['one'], truncated: true }]),
    );
  });

  // 【補足】glob は更新日時の新しい順に並べてから件数上限（limit）を適用する。utimesSync で
  // a.txt を古く、z.txt を新しく設定し、limit: 1 で z.txt だけが返る（名前順なら a.txt になる）ことを確認。
  it('sorts glob matches by modification time before applying the result limit', () => {
    writeFileSync(join(root, 'a.txt'), 'older');
    writeFileSync(join(root, 'z.txt'), 'newer');
    utimesSync(join(root, 'a.txt'), 100, 100);
    utimesSync(join(root, 'z.txt'), 200, 200);
    expect(request('glob', { pattern: '*.txt', limit: 1 })).toEqual(
      success({ paths: [join(root, 'z.txt')], truncated: true }),
    );
  });

  // 【補足】list の maxEntries で先頭 N 件だけ返すこと、glob が maxResults: 50001 を受け付けることを確認する。
  // 【推測】50001 は呼び出し側（ルート/ツール層）が「上限 50000 件を超えるか」を判定するために 1 件多く要求する値。
  it('returns the requested directory window and accepts the route glob truncation probe', () => {
    for (const name of ['a.txt', 'b.txt', 'c.txt'])
      writeFileSync(join(root, name), 'text');
    expect(request('list', { maxEntries: 2 })).toEqual(
      success([
        { name: 'a.txt', kind: 'file', ignored: false },
        { name: 'b.txt', kind: 'file', ignored: false },
      ]),
    );
    const result = request('glob', { pattern: '*.txt', maxResults: 50001 });
    expect(result).toMatchObject(success({ truncated: false }));
    expect((result.result as { paths: string[] }).paths).toHaveLength(3);
  });

  // 【補足】grep の path にファイルを直接指定したときも、glob フィルタ（*.txt）がそのファイル名に対して
  // 正しく評価され、ヒットすることを確認する。
  it('matches a glob filter against an explicitly selected file name', () => {
    writeFileSync(join(root, 'visible.txt'), 'needle\n');
    expect(
      request('grep', {
        pattern: 'needle',
        path: 'visible.txt',
        glob: '*.txt',
      }),
    ).toMatchObject(
      success({ text: 'visible.txt:1:needle', truncated: false }),
    );
  });

  // 【補足】サポートできない状況では明示的に失敗することの検証。
  // - git リポジトリでないのに .gitignore がある → ignore を正しく適用できないので 'unsupported_ignore'
  //   （secret が漏れた結果を返すより失敗する方が安全）。
  // - ブレース展開 {a,b} のような未対応の glob 構文 → 'unsupported_pattern'。
  it('fails explicitly for unsupported ignore files and glob features', () => {
    writeFileSync(join(root, '.gitignore'), 'secret\n');
    writeFileSync(join(root, 'secret'), 'secret');
    expect(request('glob', { pattern: '**/*' })).toMatchObject(
      failure('unsupported_ignore'),
    );
    expect(
      request('glob', { pattern: '{a,b}', includeIgnored: true }),
    ).toMatchObject(failure('unsupported_pattern'));
  });

  // 【補足】execute の基本動作。シングルクォートを含むディレクトリ名でも正しく cd でき（文字列埋め込みで
  // シェルが壊れない）、出力フレームを結合すると pwd と printf の出力になり、最後のフレームに
  // コマンドの終了コード 7 が入ること。スクリプト自体（python3）は終了コード 0 で正常終了する点に注意。
  it('runs shell commands in a checked remote directory without interpolating the command', () => {
    mkdirSync(join(root, "quoted ' directory"));
    const run = runExecute({
      path: "quoted ' directory",
      command: 'pwd; printf "value\\n"; exit 7',
    });
    expect(run.child.status).toBe(0);
    const frames = run.frames();
    expect(frames.at(-1)).toEqual(success({ exitCode: 7 }));
    expect(decode(frames.slice(0, -1))).toBe(
      `${join(root, "quoted ' directory")}\nvalue\n`,
    );
    expect(run.child.stderr).toBe('');
  });
  // 【補足】コマンドが /bin/sh ではなく bash で実行されることの検証。[[ ]]、source、set -o pipefail、
  // ブレース展開 {one,two} は bash 固有の構文。$0 が 'bash' になることも確認する。
  // エージェント（LLM）にはシェルツールが Bash だと案内しているので、実行環境もそれに合わせる必要がある。
  it('executes the Bash syntax advertised to the agent', () => {
    const run = runExecute(
      {
        command:
          '[[ -d . ]] && source /dev/null && set -o pipefail && printf "%s\\n" "$0" {one,two}',
      },
      5000,
    );
    expect(run.child.error).toBeUndefined();
    const frames = run.frames();
    expect(frames.at(-1)).toEqual(success({ exitCode: 0 }));
    expect(frames.filter((frame) => frame.stream === 'stderr')).toEqual([]);
    const output = decode(frames.filter((frame) => frame.stream === 'stdout'));
    expect(output).toBe('bash\none\ntwo\n');
  });

  // 【補足】接続断（ローカル側の ssh が死んだ状況）でリモートのプロセスグループ全体が止まることの検証。
  // 手順:
  // 1. スクリプトを非同期 spawn し、watchStdin: true 付きで execute を送る。コマンドは最初に自分の PID
  //    （$$＝プロセスグループ ID）を group-pid に書き、started を作ってから 4 秒後に after-disconnect を作る。
  // 2. started ができたら、stdin を閉じる（接続断の模擬）か、closeOutput=true なら stdout を破棄する（出力先の消失）。
  // 3. スクリプトが 4 秒以内に終了し、さらに 4.5 秒経っても after-disconnect が作られない＝コマンドが止まったことを確認。
  // パターン: 何も出力しない / 出力を /dev/null に向ける / SIGTERM を無視する子プロセス / 出力パイプ破断。
  // finally では、失敗時に残ったプロセスをグループごと SIGKILL して後始末する（テスト環境を汚さないため）。
  // 最後の 10_000 はこのテストのタイムアウト（ms）。
  it.each([
    ['silent', 'touch started; sleep 4; touch after-disconnect', false],
    [
      'redirected output',
      'exec >/dev/null 2>&1; touch started; sleep 4; touch after-disconnect',
      false,
    ],
    [
      'TERM-ignoring child',
      `bash -c 'trap "" TERM; touch started; sleep 4; touch after-disconnect' & wait`,
      false,
    ],
    [
      'broken output pipe',
      'touch started; sleep 1; printf output; sleep 3; touch after-disconnect',
      true,
    ],
  ])(
    'stops the remote process group on disconnect: %s',
    async (_name, command, closeOutput) => {
      const child = spawn('python3', ['-c', SSH_WORKSPACE_SCRIPT], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const closed = new Promise<void>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', () => resolve());
      });
      child.stdout.resume();
      child.stderr.resume();
      child.stdin.on('error', () => {});
      child.stdin.write(
        JSON.stringify({
          root,
          operation: 'execute',
          watchStdin: true,
          params: { command: `printf '%s' "$$" > group-pid; ${command}` },
        }) + '\n',
      );
      try {
        await vi.waitFor(
          () => expect(existsSync(join(root, 'started'))).toBe(true),
          { timeout: 3000 },
        );
        const disconnectedAt = Date.now();
        if (closeOutput) child.stdout.destroy();
        else child.stdin.end();
        await closed;
        expect(Date.now() - disconnectedAt).toBeLessThan(4000);
        await new Promise((resolve) =>
          setTimeout(resolve, 4500 - (Date.now() - disconnectedAt)),
        );
        expect(existsSync(join(root, 'after-disconnect'))).toBe(false);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          if (existsSync(join(root, 'group-pid'))) {
            const group = Number(readFileSync(join(root, 'group-pid'), 'utf8'));
            if (Number.isSafeInteger(group) && group > 1) {
              try {
                process.kill(-group, 'SIGKILL');
              } catch {
                /* Already exited. （既に終了している） */
              }
            }
          }
          child.kill('SIGKILL');
        }
        child.stdin.destroy();
        await closed;
      }
    },
    10_000,
  );

  // 【補足】名前付きパイプ（FIFO）は open すると書き手が現れるまでブロックする。list/stat では開かずに
  // kind: 'other' と報告し、read は 'not_file' で拒否する（スクリプトがハングしないことの確認）。
  it('lists FIFOs without opening them and rejects reading one', () => {
    execFileSync('mkfifo', [join(root, 'pipe')]);
    expect(request('list')).toMatchObject(
      success([{ name: 'pipe', kind: 'other' }]),
    );
    expect(request('stat', { path: 'pipe' })).toMatchObject(
      success({ kind: 'other' }),
    );
    expect(request('read', { path: 'pipe' })).toMatchObject(
      failure('not_file'),
    );
  });

  // 【補足】createParents: true の新規作成では途中のディレクトリも作られ、そのパーミッションは
  // 0o755 から umask を引いた値になる。親ディレクトリがシンボリックリンク経由の場合は 'symlink_escape' で拒否し、
  // リンク先に何も作らないことを確認する。
  it('creates missing parents only for an approved create and refuses symlink parents', () => {
    expect(
      request('write', {
        path: 'new/sub/file',
        content: 'new',
        mode: 'create',
        createParents: true,
      }),
    ).toMatchObject({ ok: true });
    expect(readFileSync(join(root, 'new/sub/file'), 'utf8')).toBe('new');
    expect(statSync(join(root, 'new/sub')).mode & 0o777).toBe(
      0o755 & ~process.umask(),
    );
    symlinkSync(join(root, 'new'), join(root, 'link'));
    expect(
      request('write', {
        path: 'link/escape/file',
        content: 'bad',
        mode: 'create',
        createParents: true,
      }),
    ).toMatchObject(failure('symlink_escape'));
    expect(existsSync(join(root, 'new/escape'))).toBe(false);
  });

  // 【補足】テキスト上限（16MiB）を超える 17MiB 地点のバイト範囲も readBytes なら読める（先頭から読まず
  // シークする）こと、部分読みなので hash が付かない（toEqual で厳密比較）ことを確認する。
  it('seeks directly to byte windows beyond the text limit without a partial-file hash', () => {
    const offset = 17 * 1024 * 1024;
    writeFileSync(
      join(root, 'large'),
      Buffer.concat([Buffer.alloc(offset), Buffer.from('tail')]),
    );
    expect(
      request('readBytes', { path: 'large', offset, maxBytes: 4 }),
    ).toEqual(
      success({
        sizeBytes: offset + 4,
        data: Buffer.from('tail').toString('base64'),
      }),
    );
  });

  // 【補足】PATH の先頭に偽の git ラッパーを置いて git の挙動を検証する。偽 git は:
  // - 毎回 stderr に警告を出す → 警告がパス一覧に混入しないこと
  // - `--others --ignored` が両方付いた呼び出し（無視された未追跡ファイルの全列挙。node_modules 等で巨大になる）
  //   なら 99 で失敗する → スクリプトがそういう呼び出しをしないこと
  // - それ以外は本物の git に委譲する（パスは '"'"' でシングルクォートをエスケープして埋め込む）
  // 警告が出た場合は結果が不完全かもしれないので truncated: true になることも確認している。
  it('keeps Git warnings separate from paths and never expands ignored untracked trees', () => {
    execFileSync('git', ['init', '-q', root]);
    writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'node_modules/hidden.txt'), 'needle');
    writeFileSync(join(root, 'visible.txt'), 'needle');
    const bin = join(root, '.git', 'bin');
    mkdirSync(bin);
    const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nprintf 'warning: skipped unreadable entry\n' >&2\ncase " $* " in *" --others "*" --ignored "*) exit 99;; esac\nexec '${git.replaceAll("'", "'\"'\"'")}' "$@"\n`,
      { mode: 0o700 },
    );
    const env = { ...process.env, PATH: bin + ':' + process.env['PATH'] };
    expect(request('glob', { pattern: '*.txt' }, env)).toMatchObject(
      success({ paths: [join(root, 'visible.txt')], truncated: true }),
    );
    expect(
      request('grep', { pattern: 'needle', glob: '*.txt' }, env),
    ).toMatchObject(success({ text: 'visible.txt:1:needle', truncated: true }));
  });

  // 【補足】glob は既定で大文字小文字を区別する（*.md は README.MD に一致しない）。caseSensitive: false で一致する。
  it('matches glob case when requested and preserves the default exact-case API', () => {
    writeFileSync(join(root, 'README.MD'), 'text');
    expect(request('glob', { pattern: '*.md' })).toMatchObject({
      result: { paths: [] },
    });
    expect(
      request('glob', { pattern: '*.md', caseSensitive: false }),
    ).toMatchObject({ result: { paths: [join(root, 'README.MD')] } });
  });
  // 【補足】サブディレクトリの .qwenignore も有効であること。.gitignore で .qwenignore 自体が無視されていても
  // （git の一覧に出てこなくても）ルールファイルとして読み込まれ、secret.txt が除外されることを確認する。
  it('honors a nested Qwen ignore file even when Git ignores that rule file', () => {
    execFileSync('git', ['init', '-q', root]);
    mkdirSync(join(root, 'nested'));
    writeFileSync(join(root, '.gitignore'), '.qwenignore\n');
    writeFileSync(join(root, 'nested/.qwenignore'), 'secret.txt\n');
    writeFileSync(join(root, 'nested/secret.txt'), 'needle');
    writeFileSync(join(root, 'nested/visible.txt'), 'needle');
    expect(request('glob', { pattern: '**/*.txt' })).toMatchObject(
      success({ paths: [join(root, 'nested/visible.txt')], truncated: false }),
    );
  });
  // 【補足】list の ignore 処理。既定では無視対象（.git、node_modules、secret.txt）を一覧から除き、
  // includeIgnored: true では全件を返しつつ無視対象に ignored: true の印を付ける。
  it('filters and marks ignored directory entries without descending ignored trees', () => {
    execFileSync('git', ['init', '-q', root]);
    writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(root, '.qwenignore'), 'secret.txt\n');
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'node_modules/ignored'), 'ignored');
    writeFileSync(join(root, 'secret.txt'), 'secret');
    writeFileSync(join(root, 'visible.txt'), 'visible');
    const filtered = request('list').result as Array<{ name: string }>;
    expect(filtered.map((entry) => entry.name)).toEqual([
      '.gitignore',
      '.qwenignore',
      'visible.txt',
    ]);
    const all = request('list', { includeIgnored: true }).result as Array<{
      name: string;
      ignored: boolean;
    }>;
    expect(
      all.filter((entry) => entry.ignored).map((entry) => entry.name),
    ).toEqual(['.git', 'node_modules', 'secret.txt']);
  });

  // 【補足】git にはパス指定の特殊記法 pathspec magic（':(literal)' など）がある。ディレクトリ名が
  // ':(literal)plain' でも git に特殊記法として解釈されず、文字どおりのディレクトリ名として扱われることを確認する。
  it.each(['plain', ':(literal)plain'])(
    'treats directory names literally when listing ignored entries: %s',
    (directory) => {
      execFileSync('git', ['init', '-q', root]);
      writeFileSync(join(root, '.gitignore'), 'secret.txt\n');
      mkdirSync(join(root, directory));
      writeFileSync(join(root, directory, 'secret.txt'), 'secret');
      writeFileSync(join(root, directory, 'visible.txt'), 'visible');
      expect(request('list', { path: directory })).toMatchObject(
        success([{ name: 'visible.txt', ignored: false }]),
      );
      expect(
        request('list', { path: directory, includeIgnored: true }),
      ).toMatchObject(
        success([
          { name: 'secret.txt', ignored: true },
          { name: 'visible.txt', ignored: false },
        ]),
      );
    },
  );

  // 【補足】16MiB を超えるファイルの grep では、読めた範囲のヒット（1 行目の needle）は返しつつ、
  // 残りを読み飛ばしたので truncated: true（結果が不完全）とすることを確認する。
  it('returns readable grep hits and marks a skipped tail as incomplete', () => {
    writeFileSync(
      join(root, 'a-large.txt'),
      'needle\n' + 'x'.repeat(16 * 1024 * 1024),
    );
    writeFileSync(join(root, 'z-small.txt'), 'needle');
    expect(request('grep', { pattern: 'needle' })).toMatchObject(
      success({
        text: 'a-large.txt:1:needle\nz-small.txt:1:needle',
        truncated: true,
      }),
    );
  });

  // 【補足】読み取り権限のないファイル/ディレクトリ（mode 0o000）があっても検索全体を失敗させず、
  // 読めた結果を返して truncated: true にする。gitUntrackedStats では読めないファイルをバイナリ扱いにする。
  // root ユーザー等でパーミッションが効かない環境ではスキップ。finally で権限を戻し、後片付け（rmSync）を可能にする。
  it.skipIf(!arePermissionBitsEnforced())(
    'keeps readable results when files and directories deny access',
    () => {
      writeFileSync(join(root, 'visible.txt'), 'needle');
      writeFileSync(join(root, 'locked.txt'), 'needle', { mode: 0o000 });
      mkdirSync(join(root, 'locked-dir'), { mode: 0o000 });
      try {
        expect(request('grep', { pattern: 'needle' })).toMatchObject(
          success({ text: 'visible.txt:1:needle', truncated: true }),
        );
        expect(request('glob', { pattern: '**/*.txt' })).toMatchObject(
          success({
            paths: expect.arrayContaining([join(root, 'visible.txt')]),
            truncated: true,
          }),
        );
        expect(
          request('gitUntrackedStats', {
            paths: ['visible.txt', 'locked.txt'],
          }),
        ).toMatchObject(
          success([
            { path: 'visible.txt', added: 1 },
            { path: 'locked.txt', added: 0, isBinary: true },
          ]),
        );
      } finally {
        chmodSync(join(root, 'locked.txt'), 0o600);
        chmodSync(join(root, 'locked-dir'), 0o700);
      }
    },
  );
  // 【補足】スクリプト文字列を置換して障害を注入するテスト。
  // 1. 一時ファイルを本来の名前で公開する os.link の直前に fail('io_error') を挿入 → 'io_error' で失敗し、
  //    一時ファイルが残らない（root が空）ことを確認。
  // 2. os.fsync(fd) を EINVAL 例外に置換（ディレクトリの fsync 非対応のファイルシステムを模擬）→
  //    書き込み自体は成功し、ファイルが正しく作られることを確認。
  it('removes temporary writes after publication fails and tolerates unsupported directory fsync', () => {
    const failedPublish = SSH_WORKSPACE_SCRIPT.replace(
      'os.link(temporary, name,',
      "fail('io_error', 'injected publish failure')\n                    os.link(temporary, name,",
    );
    expect(
      request(
        'write',
        { path: 'file', content: 'value', mode: 'create' },
        undefined,
        failedPublish,
      ),
    ).toMatchObject(failure('io_error'));
    expect(readdirSync(root)).toEqual([]);
    const unsupportedSync = SSH_WORKSPACE_SCRIPT.replace(
      'os.fsync(fd)',
      "raise OSError(errno.EINVAL, 'directory sync unavailable')",
    );
    expect(
      request(
        'write',
        { path: 'file', content: 'value', mode: 'create' },
        undefined,
        unsupportedSync,
      ),
    ).toMatchObject({ ok: true });
    expect(readdirSync(root)).toEqual(['file']);
    expect(readFileSync(join(root, 'file'), 'utf8')).toBe('value');
  });

  // 【補足】全てのパス指定操作で '../outside' は 'path_outside_workspace'、途中にシンボリックリンクを
  // 含む 'link/nested' は 'symlink_escape' で拒否されることを網羅的に確認する。
  // 例外: gitUntrackedStats は集計用途なので、リンク経由のパスは失敗にせず「バイナリ・0 行」として扱う。
  // 各操作が必要とする引数（path/paths/pattern/recursive）をまとめて渡している。
  it.each([
    'stat',
    'list',
    'glob',
    'grep',
    'readBytes',
    'mkdir',
    'gitUntrackedStats',
  ])(
    'rejects parent traversal and intermediate symlinks for %s',
    (operation) => {
      symlinkSync(root, join(root, 'link'));
      for (const target of ['../outside', 'link/nested']) {
        expect(
          request(operation, {
            path: target,
            paths: [target],
            pattern: '*',
            recursive: true,
          }),
        ).toMatchObject(
          operation === 'gitUntrackedStats' && target.startsWith('link/')
            ? success([{ path: target, added: 0, isBinary: true }])
            : failure(
                target.startsWith('..')
                  ? 'path_outside_workspace'
                  : 'symlink_escape',
              ),
        );
      }
    },
  );

  // 【補足】root 自体がシンボリックリンク（alias）の場合の扱い。
  // - probe（ワークスペース登録時の確認）ではリンクを解決した実体パスを返す → 以後はこの実体パスを root として使う想定。
  // - それ以外の操作に alias のまま root を渡すと 'symlink_escape'。登録後にリンク先がすり替えられる攻撃を防ぐ。
  it('canonicalizes a selected root symlink at registration but rejects later symlink traversal', () => {
    const alias = root + '-alias';
    symlinkSync(root, alias);
    try {
      const script = SSH_WORKSPACE_SCRIPT;
      const probe = spawnSync('python3', ['-c', script], {
        input: JSON.stringify({ root: alias, operation: 'probe', params: {} }),
        encoding: 'utf8',
      });
      expect(JSON.parse(probe.stdout)).toEqual(success({ directory: root }));
      const read = spawnSync('python3', ['-c', script], {
        input: JSON.stringify({ root: alias, operation: 'stat', params: {} }),
        encoding: 'utf8',
      });
      expect(JSON.parse(read.stdout)).toMatchObject(failure('symlink_escape'));
    } finally {
      rmSync(alias);
    }
  });
  // 【補足】git update-index で mode 160000（サブモジュール/gitlink）のエントリを直接登録する。
  // 検索はサブモジュール内に入らないので inside.txt は結果に出ないが、その分を「不完全」と示すため truncated: true になる。
  it('marks an omitted checked-out submodule as incomplete', () => {
    execFileSync('git', ['init', '-q', root]);
    mkdirSync(join(root, 'submodule'));
    writeFileSync(join(root, 'submodule/inside.txt'), 'needle');
    execFileSync('git', [
      '-C',
      root,
      'update-index',
      '--add',
      '--cacheinfo',
      '160000,' + '1'.repeat(40) + ',submodule',
    ]);
    expect(request('glob', { pattern: '**/*.txt' })).toMatchObject(
      success({ paths: [], truncated: true }),
    );
    expect(request('grep', { pattern: 'needle' })).toMatchObject(
      success({ text: '', truncated: true }),
    );
  });

  // 【補足】root が bare リポジトリ（作業ツリーのない git ディレクトリ）の場合、git の作業ツリー操作は失敗するが、
  // それを検索失敗とせず普通のディレクトリとして検索することを確認する。
  it('searches a bare repository as a filesystem instead of misclassifying it as a Git failure', () => {
    execFileSync('git', ['init', '--bare', '-q', root]);
    writeFileSync(join(root, 'visible.txt'), 'needle');
    expect(request('glob', { pattern: '*.txt' })).toMatchObject(
      success({ paths: [join(root, 'visible.txt')], truncated: false }),
    );
  });
});
