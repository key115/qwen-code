/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: OpenTUI プレビュー版のインストーラー
// （scripts/installation/install-opentui-preview.sh / Windows では .ps1）を「本物のシェルで実際に
// 実行して」検証する結合テスト。主眼は「失敗しても既存の環境を壊さないこと（preservation）」で、
// 壊れたアーカイブ・不正な構造・シンボリックリンク・ロック競合・最終切り替え（activation）の失敗の
// いずれでも、既存のプレビュー版・従来版（classic）のインストール・PATH 設定・ホームディレクトリの
// ファイルが変化しないことを、ディレクトリツリーのハッシュ比較で確認する。
// インストーラーは「一時ステージング領域に展開 → 検証 → mv でアトミックに差し替え」する設計で、
// その途中で失敗しても半端な状態を残さないことがユーザーデータ保護の要。

// 【補足】quote は POSIX シェル用、psQuote は PowerShell 用のシングルクォートでのエスケープ。
// hash はファイル内容の SHA-256（ツリー比較で「中身が変わっていないか」を見るため）。
const windows = process.platform === 'win32';
const installer = path.resolve(
  `scripts/installation/install-opentui-preview.${windows ? 'ps1' : 'sh'}`,
);
const powershell = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const psQuote = (value) => `'${value.replaceAll("'", "''")}'`;
const hash = (data) => createHash('sha256').update(data).digest('hex');

// 【補足】root 以下を再帰的に走査し「相対パス → {権限, リンク先 or ディレクトリ印 or 内容ハッシュ}」
// の辞書を作る。操作の前後でこの辞書を toEqual 比較すれば、1 ファイルでも変化があれば検出できる。
// lstat を使うのはシンボリックリンクを辿らずリンク自体を記録するため。存在しなければ null。
function tree(root) {
  if (!existsSync(root)) return null;
  const entries = {};
  const visit = (file) => {
    const stat = lstatSync(file);
    const row = { mode: stat.mode & 0o777 };
    if (stat.isSymbolicLink()) row.link = readlinkSync(file);
    else if (stat.isDirectory()) {
      row.directory = true;
      for (const child of readdirSync(file).sort())
        visit(path.join(file, child));
    } else row.sha256 = hash(readFileSync(file));
    entries[path.relative(root, file)] = row;
  };
  visit(root);
  return entries;
}

// Windows shells create their own %USERPROFILE%\AppData folders on first run;
// only file contents are an installer's to preserve.
// Windows のシェルは初回実行時に %USERPROFILE%\AppData フォルダーを勝手に作る。
// インストーラーが保全すべきなのはファイルの内容だけなので、ここではファイルだけを比較対象にする。
function filesIn(root) {
  return Object.fromEntries(
    Object.entries(tree(root) ?? {}).filter(([, row]) => row.sha256),
  );
}

function put(file, content, executable = false) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (executable) chmodSync(file, 0o755);
}

// 【補足】spawnSync で同期実行し、起動失敗（error）やシグナルによる強制終了（タイムアウト 15 秒等）が
// なかったことだけを保証する。終了コード（status）の成否は呼び出し側で判定する。
function checked(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 15000,
    ...options,
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.signal, null, result.stderr);
  return result;
}

// 【補足】1 テスト分の隔離環境を一時ディレクトリに作り、操作用の関数群を返すフィクスチャ。
//   - preview/qwen-code: 既存プレビュー版（起動すると 'OLD_PREVIEW' を出力）
//   - classic-and-path: 従来版インストールと PATH 設定の代役（絶対に変更されてはいけない領域）
//   - home: HOME / USERPROFILE の代わり。実ユーザーのホームを汚さないよう環境変数を差し替える
// 返す関数: archive()=テスト用アーカイブ作成、install()=インストーラー実行、launch()=インストール済み
// qwen を起動して出力を得る、assertOld/assertProtected/assertNoStaging=保全確認用アサーション。
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'qwen-preview-preserve-'));
  const dir = path.join(root, 'preview');
  const live = path.join(dir, 'qwen-code');
  const protectedRoot = path.join(root, 'classic-and-path');
  put(path.join(protectedRoot, 'classic', 'userdata'), 'CLASSIC_DATA\n');
  put(path.join(protectedRoot, 'bin', 'qwen'), 'CLASSIC_ENTRY\n');
  put(path.join(protectedRoot, '.profile'), 'ORIGINAL_PATH_CONFIG\n');
  put(path.join(root, 'home', '.profile'), 'OWNED_HOME_PROFILE\n');
  mkdirSync(path.join(root, 'tmp'));
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    TMPDIR: path.join(root, 'tmp'),
    TMP: path.join(root, 'tmp'),
    TEMP: path.join(root, 'tmp'),
    ...(windows
      ? {
          SystemRoot: process.env.SystemRoot,
          ComSpec: process.env.ComSpec,
          // PowerShell writes its own startup cache under these. Keep it out of
          // the home tree whose contents the assertions attribute to installers.
          // PowerShell は自分の起動キャッシュをこれらの下に書き込む。アサーションが「インストーラーが
          // 書いたもの」と見なす home ツリーにそれが混ざらないよう、別の場所に向けておく。
          APPDATA: path.join(root, 'appdata', 'Roaming'),
          LOCALAPPDATA: path.join(root, 'appdata', 'Local'),
        }
      : { LC_ALL: 'C' }),
  };
  const initialPath = process.env.PATH;
  const initialProtected = tree(protectedRoot);
  const initialHome = filesIn(path.join(root, 'home'));
  const entry = (base) => path.join(base, 'bin', windows ? 'qwen.cmd' : 'qwen');
  // 【補足】base に qwen 起動スクリプト（marker を出力するだけ）とユーザーデータの目印ファイルを置く。
  // 目印に「甲」を含めているのは、非 ASCII のファイル内容も壊さずコピーされるかを見るため【推測】。
  const seed = (base, marker) => {
    put(
      entry(base),
      windows
        ? `@echo off\r\necho ${marker}\r\n`
        : `#!/bin/sh\nprintf '%s\\n' ${quote(marker)}\n`,
      true,
    );
    put(path.join(base, 'userdata-sentinel.txt'), `${marker}_USERDATA_甲\n`);
  };
  seed(live, 'OLD_PREVIEW');
  put(path.join(dir, 'outside-preview-data'), 'PRESERVE_SIBLING\n');
  const oldTree = tree(live);
  const launch = () => {
    const result = windows
      ? // A .cmd cannot be spawned directly; route it through cmd.exe. Going via
        // PowerShell's `&` plus `exit $LASTEXITCODE` returns before the batch
        // child writes its output and leaves the process holding qwen.cmd.
        // .cmd は直接 spawn できないので cmd.exe 経由（shell: true）で起動する。PowerShell の `&` と
        // `exit $LASTEXITCODE` を経由すると、バッチの子プロセスが出力を書く前に戻ってしまい、
        // qwen.cmd を掴んだままのプロセスが残る。
        checked(entry(live), [], { env, shell: true })
      : checked(entry(live), [], { env });
    expect(result.status).toBe(0);
    return result.stdout.trim();
  };
  const installArgs = (archive) =>
    windows
      ? [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          installer,
          '-Archive',
          archive,
          '-Dir',
          dir,
        ]
      : [
          installer,
          '--archive',
          archive,
          '--target',
          'darwin-arm64',
          '--dir',
          dir,
        ];
  const install = (archive, overrides = {}) =>
    checked(windows ? powershell : '/bin/sh', installArgs(archive), {
      cwd: root,
      env: { ...env, ...overrides },
    });
  // 【補足】テスト用アーカイブ（POSIX は tar.gz、Windows は zip）を作る。kind の意味:
  //   'valid'   = 正しいプレビュー版（manifest.json、lib/、bun・node ランタイムを含む。起動で 'NEW_PREVIEW'）
  //   'invalid' = 展開はできるが必要な構造（起動スクリプトやランタイム）がない
  //   'outside' = qwen-code 以外の想定外トップレベル要素を含む（展開先の外を汚す攻撃の模擬）
  //   'symlink' = lib/cli.js が外部ファイルへのシンボリックリンク（リンク経由での外部書き換えの模擬）
  const archive = (name, kind = 'valid') => {
    const payload = path.join(root, `payload-${name}`);
    const packageRoot = path.join(payload, 'qwen-code');
    mkdirSync(packageRoot, { recursive: true });
    if (kind !== 'invalid') {
      seed(packageRoot, 'NEW_PREVIEW');
      put(
        path.join(packageRoot, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: '0.0.1',
          runtime: 'bun',
          target: windows ? 'win-x64' : 'darwin-arm64',
        }),
      );
      put(path.join(packageRoot, 'lib', 'cli.js'), 'export {};\n');
      put(path.join(packageRoot, 'lib', 'cli-entry.js'), 'export {};\n');
      put(path.join(packageRoot, 'lib', 'package.json'), '{"type":"module"}\n');
      for (const runtime of windows
        ? ['bun/bun.exe', 'node/node.exe']
        : ['bun/bin/bun', 'node/bin/node']) {
        put(path.join(packageRoot, runtime), '#!/bin/sh\nexit 0\n', true);
      }
    } else put(path.join(packageRoot, 'unrelated'), 'NOT_A_PREVIEW\n');
    const members = ['qwen-code'];
    if (kind === 'outside') {
      put(path.join(payload, 'unexpected-top-level'), 'OUTSIDE_PACKAGE\n');
      members.push('unexpected-top-level');
    }
    if (kind === 'symlink') {
      const external = path.join(root, `archive-link-target-${name}`);
      put(external, 'OWNED_EXTERNAL_LINK_TARGET\n');
      rmSync(path.join(packageRoot, 'lib', 'cli.js'));
      symlinkSync(external, path.join(packageRoot, 'lib', 'cli.js'));
    }
    const file = path.join(root, `${name}.${windows ? 'zip' : 'tar.gz'}`);
    const packed = windows
      ? checked(
          powershell,
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Compress-Archive -LiteralPath @(${members.map((member) => psQuote(path.join(payload, member))).join(',')}) -DestinationPath ${psQuote(file)}`,
          ],
          { env },
        )
      : checked('tar', ['-czf', file, '-C', payload, ...members], { env });
    expect(packed.status, packed.stderr).toBe(0);
    return file;
  };
  return {
    root,
    dir,
    live,
    env,
    archive,
    install,
    installArgs,
    launch,
    // 【補足】既存プレビュー版がビット単位で元のままで、起動しても旧版の出力になること。
    assertOld() {
      expect(tree(live)).toEqual(oldTree);
      expect(launch()).toBe('OLD_PREVIEW');
    },
    // 【補足】従来版・PATH 設定・ホームのファイル・このテストプロセスの PATH・同じ親ディレクトリの
    // 無関係なファイルが、どれも変更されていないこと（withFixture が毎テスト最後に必ず呼ぶ）。
    assertProtected() {
      expect(tree(protectedRoot)).toEqual(initialProtected);
      expect(filesIn(path.join(root, 'home'))).toEqual(initialHome);
      expect(process.env.PATH).toBe(initialPath);
      expect(readFileSync(path.join(dir, 'outside-preview-data'), 'utf8')).toBe(
        'PRESERVE_SIBLING\n',
      );
    },
    // 【補足】ステージング用一時ディレクトリやロックが後片付けされ、元の 2 要素しか残っていないこと。
    assertNoStaging() {
      expect(readdirSync(dir).sort()).toEqual([
        'outside-preview-data',
        'qwen-code',
      ]);
    },
  };
}

// 【補足】フィクスチャを作ってテスト本体を実行し、最後に保護領域の不変を確認、成否に関わらず
// 一時ディレクトリを削除する（try/finally。Java の try-finally と同じ）。
async function withFixture(check) {
  const f = fixture();
  try {
    await check(f);
    f.assertProtected();
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}

// 【補足】インストーラーが非 0 で終了した（＝拒否した）ことを確認する。失敗時に出力を表示する。
function rejected(result) {
  expect(result.status, result.stdout + result.stderr).not.toBe(0);
}

describe(`real ${windows ? 'PowerShell' : 'POSIX'} preview installer preservation`, () => {
  // 【補足】途中で切れたアーカイブ（gzip/zip のヘッダーだけ）と、そもそもアーカイブでないファイル。
  // 展開に失敗しても旧版が残り、ステージングのゴミも残らないこと。
  it.each(['truncated', 'bad-format'])(
    'rejects %s archives without deleting the prior executable or data',
    async (kind) => {
      await withFixture(async (f) => {
        const file = path.join(f.root, `broken.${windows ? 'zip' : 'tar.gz'}`);
        writeFileSync(
          file,
          kind === 'truncated'
            ? Buffer.from(windows ? '504b0304' : '1f8b0800000000000003', 'hex')
            : Buffer.from('THIS_IS_NOT_AN_ARCHIVE\n'),
        );
        rejected(f.install(file));
        f.assertOld();
        f.assertNoStaging();
      });
    },
  );

  // 【補足】展開には成功するが中身がプレビュー版の構造でない場合、切り替え前の検証で拒否すること。
  it('rejects an extractable package missing the launcher/runtime structure', async () => {
    await withFixture(async (f) => {
      rejected(f.install(f.archive('invalid-structure', 'invalid')));
      f.assertOld();
      f.assertNoStaging();
    });
  });

  // 【補足】想定外のトップレベル要素を含むアーカイブは拒否し、その要素がインストール先に漏れ出ないこと。
  it('rejects an archive with an unexpected top-level member before activation', async () => {
    await withFixture(async (f) => {
      rejected(f.install(f.archive('outside', 'outside')));
      f.assertOld();
      expect(existsSync(path.join(f.dir, 'unexpected-top-level'))).toBe(false);
      f.assertNoStaging();
    });
  });

  // 【補足】正常系: 新版に切り替わり（起動で NEW_PREVIEW）、ランタイムも配置され、
  // 保護領域（withFixture 内の assertProtected）は変わらないこと。
  it('activates a complete preview and leaves classic entry, PATH config and siblings alone', async () => {
    await withFixture(async (f) => {
      const result = f.install(f.archive('complete'));
      expect(result.status, result.stderr).toBe(0);
      expect(f.launch()).toBe('NEW_PREVIEW');
      expect(
        readFileSync(path.join(f.live, 'userdata-sentinel.txt'), 'utf8'),
      ).toBe('NEW_PREVIEW_USERDATA_甲\n');
      expect(
        existsSync(path.join(f.live, 'bun', windows ? 'bun.exe' : 'bin/bun')),
      ).toBe(true);
      f.assertNoStaging();
    });
  });

  // 【補足】インストール先 qwen-code がディレクトリでなく普通のファイルだったら、ユーザーの持ち物の
  // 可能性があるので消さずに拒否すること。
  it('rejects a non-directory live destination without removing its contents', async () => {
    await withFixture(async (f) => {
      const file = f.archive('non-directory');
      rmSync(f.live, { recursive: true });
      writeFileSync(f.live, 'OWNED_EXISTING_FILE\n');
      const before = tree(f.live);
      rejected(f.install(file));
      expect(tree(f.live)).toEqual(before);
      f.assertNoStaging();
    });
  });

  // 【補足】インストール先がシンボリックリンク（Windows ではジャンクション）なら、リンク先の別の
  // インストールを上書き・削除する危険があるので拒否し、リンクもリンク先も変えないこと。
  it('rejects a live symlink or junction without touching its target', async () => {
    await withFixture(async (f) => {
      const file = f.archive('linked');
      const external = path.join(f.root, 'owned-other-install');
      mkdirSync(external);
      put(path.join(external, 'userdata'), 'LINK_TARGET_DATA\n');
      const before = tree(external);
      rmSync(f.live, { recursive: true });
      symlinkSync(external, f.live, windows ? 'junction' : 'dir');
      const link = readlinkSync(f.live);
      rejected(f.install(file));
      expect(lstatSync(f.live).isSymbolicLink()).toBe(true);
      expect(readlinkSync(f.live)).toBe(link);
      expect(tree(external)).toEqual(before);
      f.assertNoStaging();
    });
  });

  // 【補足】他のインストーラーがロック（POSIX はディレクトリ、Windows はファイル）を持っていたら、
  // 待たずに拒否し、ロックも既存インストールも変更しないこと（他プロセスのロックを奪わない）。
  it('rejects an occupied install lock without modifying the active install or lock owner', async () => {
    await withFixture(async (f) => {
      const file = f.archive('occupied-lock');
      const lock = path.join(f.dir, '.qwen-preview-install.lock');
      if (windows) writeFileSync(lock, 'OTHER_INSTALLER\n');
      else {
        mkdirSync(lock);
        put(path.join(lock, 'owner'), 'OTHER_INSTALLER\n');
      }
      const before = tree(lock);
      rejected(f.install(file));
      f.assertOld();
      expect(tree(lock)).toEqual(before);
    });
  });
});

// 【補足】以降の 3 テストは POSIX 専用（it.skipIf(windows)）。
// アーカイブ内のシンボリックリンクを拒否し、リンク先の外部ファイルが変更されないこと。
it.skipIf(windows)(
  'rejects a real archive symlink without touching its owned target',
  async () => {
    await withFixture(async (f) => {
      const file = f.archive('linked-entry', 'symlink');
      const external = path.join(f.root, 'archive-link-target-linked-entry');
      const before = tree(external);
      rejected(f.install(file));
      f.assertOld();
      expect(tree(external)).toEqual(before);
      f.assertNoStaging();
    });
  },
);

// 【補足】最終切り替え（ステージングから qwen-code への mv）だけを失敗させるため、PATH の先頭に
// 偽の mv（shim）を置く。shim はステージングの qwen-code を動かそうとした時だけ印のファイルを作って
// 終了コード 71 で失敗し、それ以外は本物の /bin/mv に委ねる。切り替え失敗後に旧版が復元されること。
it.skipIf(windows)(
  'restores the prior tree if actual final activation fails',
  async () => {
    await withFixture(async (f) => {
      const file = f.archive('failed-activation');
      const shims = path.join(f.root, 'shims');
      const activationAttempt = path.join(f.root, 'activation-attempted');
      put(
        path.join(shims, 'mv'),
        '#!/bin/sh\n' +
          'for arg do\n' +
          ` case "$arg" in */.qwen-preview-stage.*/qwen-code) : > ${quote(activationAttempt)}; exit 71 ;; esac\n` +
          'done\nexec /bin/mv "$@"\n',
        true,
      );
      const result = f.install(file, { PATH: `${shims}:${f.env.PATH}` });
      rejected(result);
      expect(existsSync(activationAttempt)).toBe(true);
      expect(result.stderr).toContain('failed to activate preview');
      f.assertOld();
      f.assertNoStaging();
    });
  },
);

// 【補足】同時実行の排他制御の確認。偽の tar（shim）で 1 つ目のインストーラーを展開中に止めておき:
//   1. 1 つ目が展開を始めたら ready ファイルを作る（最大約 4 秒待つ）。
//   2. その間に 2 つ目のインストーラーを実行 → ロックにより拒否され、旧版のままであること。
//   3. release ファイルを作って 1 つ目を再開させ、正常終了（code 0）すること。
//   4. 最終的に新版が起動できること。
// shim 側も release を最大 100 回 × 0.05 秒で待ち、来なければ 72 で失敗する（無限待ちの防止）。
it.skipIf(windows)(
  'excludes a second real installer while the first extracts',
  async () => {
    await withFixture(async (f) => {
      const file = f.archive('concurrent');
      const shims = path.join(f.root, 'shims');
      const ready = path.join(f.root, 'extracting');
      const release = path.join(f.root, 'release-extraction');
      put(
        path.join(shims, 'tar'),
        '#!/bin/sh\n' +
          'if [ "$1" = -xzf ]; then\n' +
          ` : > ${quote(ready)}\n` +
          ' n=0\n' +
          ` while [ ! -f ${quote(release)} ]; do\n` +
          '  n=$((n + 1)); [ "$n" -lt 100 ] || exit 72\n' +
          '  sleep 0.05\n done\nfi\nexec /usr/bin/tar "$@"\n',
        true,
      );
      const first = spawn('/bin/sh', f.installArgs(file), {
        cwd: f.root,
        env: { ...f.env, PATH: `${shims}:${f.env.PATH}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      first.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      first.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      const exited = new Promise((resolve, reject) => {
        first.once('error', reject);
        first.once('exit', (code, signal) => resolve({ code, signal }));
      });
      try {
        const deadline = Date.now() + 4000;
        while (!existsSync(ready) && Date.now() < deadline) await delay(20);
        expect(existsSync(ready), stdout + stderr).toBe(true);
        rejected(f.install(file));
        f.assertOld();
      } finally {
        writeFileSync(release, 'RELEASE\n');
        const result = await exited;
        expect(result, stdout + stderr).toEqual({ code: 0, signal: null });
      }
      expect(f.launch()).toBe('NEW_PREVIEW');
      f.assertNoStaging();
    });
  },
);
