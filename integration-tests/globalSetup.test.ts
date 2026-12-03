/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: globalSetup.ts（integration-tests の vitest globalSetup）の単体テスト。
// globalSetup.ts はモジュール読み込み時に環境変数（QWEN_HOME、TMPDIR）を読んでパスを確定するため、
// 各テストは環境変数を設定してから vi.resetModules() + 動的 import でモジュールを読み直し、
// setup() / teardown() のライフサイクルを実際に回して検証する。終了後は環境変数を元に戻す。
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ACP_HOME_PREFIX,
  HOSTED_HOME_PREFIX,
  HOSTED_STORE_PREFIX,
} from './scratch-dir.js';

import {
  PROVIDER_MEDIA_MYSQL_PREFIX,
  PROVIDER_MEDIA_HARNESS_PREFIX,
  PROVIDER_MEDIA_FIXTURES_PREFIX,
  PROVIDER_MEDIA_PROBE_PREFIX,
} from './helpers/provider-media-process-cleanup.mjs';

// The env keys globalSetup's setup() writes, saved so a case can restore the
// suite-wide values after re-importing the module and running its lifecycle.
// globalSetup の setup() が書き込む環境変数のキー。モジュールを読み直してライフサイクルを回した後で、
// スイート全体の値を復元できるよう保存しておく。
const SETUP_ENV_KEYS = [
  'INTEGRATION_TEST_FILE_DIR',
  'QWEN_CODE_INTEGRATION_TEST',
  'TELEMETRY_LOG_FILE',
  'E2E_TEST_FILE_DIR',
  'TEST_CLI_PATH',
  'VERBOSE',
  'KEEP_OUTPUT',
  'QWEN_CODE_MODELS_DEV_REFRESH',
] as const;

// 【補足】QWEN_HOME を呼び出し側が固定している（＝モジュールが所有しない）場合の、メモリーファイル
// （QWEN.md）の退避と復元を検証する。
describe('globalSetup memory-file save/restore', () => {
  let qwenHome: string;
  let savedEnv: Map<string, string | undefined>;

  beforeEach(async () => {
    qwenHome = await mkdtemp(join(tmpdir(), 'qwen-globalsetup-test-'));
    savedEnv = new Map(
      [...SETUP_ENV_KEYS, 'QWEN_HOME'].map((key) => [key, process.env[key]]),
    );
    process.env['QWEN_HOME'] = qwenHome;
    // Let teardown remove the run directories this case creates.
    // このケースが作る実行ディレクトリを teardown に削除させる。
    process.env['KEEP_OUTPUT'] = 'false';
  });

  afterEach(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    vi.resetModules();
    await rm(qwenHome, { recursive: true, force: true });
  });

  // memoryFilePath is captured at module import time, so point QWEN_HOME at
  // the scratch dir BEFORE a fresh import of the module.
  // memoryFilePath はモジュールの import 時に確定するので、モジュールを新たに import する「前に」
  // QWEN_HOME を一時ディレクトリへ向けておく。
  async function loadGlobalSetup() {
    vi.resetModules();
    return import('./globalSetup.js');
  }

  // 【補足】テスト中に書き換えられた QWEN.md が、teardown で setup 時点の内容に戻ること。
  it('restores the saved memory file after the run', async () => {
    await writeFile(join(qwenHome, 'QWEN.md'), 'original content', 'utf-8');
    const { setup, teardown } = await loadGlobalSetup();
    await setup();
    await writeFile(join(qwenHome, 'QWEN.md'), 'mutated by tests', 'utf-8');

    await expect(teardown()).resolves.toBeUndefined();

    await expect(readFile(join(qwenHome, 'QWEN.md'), 'utf-8')).resolves.toBe(
      'original content',
    );
  });

  it('does not exit an all-green run red when the restore cannot write', async () => {
    // The persistent pool runners can carry a readable-but-unwritable
    // QWEN.md left behind by a privileged job; before #10325 the teardown
    // restore threw on it and exited every all-green E2E run on that host
    // red with no failing test. Swap the file for a directory after setup()
    // read it — the write then fails regardless of privilege, since root
    // bypasses permission bits.
    // 永続プールのランナーには、特権ジョブが残した「読めるが書けない」QWEN.md が存在しうる。#10325 以前は
    // teardown の復元がそれで例外を投げ、そのホストではすべて成功した E2E 実行が、失敗したテストも無いのに
    // 赤で終了していた。setup() が読んだ後でファイルをディレクトリにすり替える — こうすると権限に関係なく
    // 書き込みが失敗する（root はパーミッションビットを無視するため、権限の操作では再現できない）。
    await writeFile(join(qwenHome, 'QWEN.md'), 'original content', 'utf-8');
    const { setup, teardown } = await loadGlobalSetup();
    await setup();
    await rm(join(qwenHome, 'QWEN.md'), { force: true });
    await mkdir(join(qwenHome, 'QWEN.md'));

    await expect(teardown()).resolves.toBeUndefined();
  });
});

// 【補足】QWEN_HOME が未設定（モジュールが所有する）の場合の、隔離ホームの作成・掃除・削除を検証する。
describe('globalSetup hermetic qwen home', () => {
  let tmpRoot: string;
  let savedEnv: Map<string, string | undefined>;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'qwen-globalsetup-tmp-'));
    savedEnv = new Map(
      [...SETUP_ENV_KEYS, 'QWEN_HOME', 'TMPDIR'].map((key) => [
        key,
        process.env[key],
      ]),
    );
    // The scratch home is only created when nothing has pinned QWEN_HOME, and
    // it lands in the OS temp dir — redirect that so the case owns what the
    // module picks. Both are read at import time, so they must be set first.
    // 一時ホームは QWEN_HOME が固定されていないときだけ作られ、OS の一時ディレクトリに置かれる — そこで
    // それをリダイレクトし、モジュールが選ぶ場所をこのケースが所有するようにする。どちらも import 時に
    // 読まれるので、先に設定しておかなければならない。
    // 【補足】Node の os.tmpdir() は TMPDIR 環境変数を参照するので、TMPDIR の差し替えで一時ディレクトリを変えられる。
    delete process.env['QWEN_HOME'];
    process.env['QWEN_CODE_MODELS_DEV_REFRESH'] = 'on';
    process.env['TMPDIR'] = tmpRoot;
    process.env['KEEP_OUTPUT'] = 'false';
  });

  afterEach(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    vi.resetModules();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function loadGlobalSetup() {
    vi.resetModules();
    return import('./globalSetup.js');
  }

  // 【補足】setup 後は QWEN_HOME が一時ディレクトリ配下を指し、models.dev の更新が 'off' になり、
  // teardown 後にはそのホームが削除されていること。
  it('points the run at its own qwen home', async () => {
    const { setup, teardown } = await loadGlobalSetup();
    await setup();

    const home = process.env['QWEN_HOME'];
    expect(home?.startsWith(tmpRoot)).toBe(true);
    expect(process.env['QWEN_CODE_MODELS_DEV_REFRESH']).toBe('off');

    await expect(teardown()).resolves.toBeUndefined();
    expect(existsSync(home!)).toBe(false);
  });

  // 【補足】他のテストやヘルパーが作る一時ルートの接頭辞がすべて掃除対象（qwen-e2e-home- の下）に
  // 入っていることを、48 時間前の古いディレクトリが setup で削除されることによって確認する。
  // 接頭辞を変えて掃除対象から外れてしまう退行を防ぐ。
  it.each([
    ['per-agent ACP home', ACP_HOME_PREFIX],
    ['Hosted process root', HOSTED_HOME_PREFIX],
    ['Hosted Session Store root', HOSTED_STORE_PREFIX],
    ['provider media MySQL root', PROVIDER_MEDIA_MYSQL_PREFIX],
    ['provider media harness root', PROVIDER_MEDIA_HARNESS_PREFIX],
    ['provider media fixture root', PROVIDER_MEDIA_FIXTURES_PREFIX],
    ['provider media probe root', PROVIDER_MEDIA_PROBE_PREFIX],
  ])(
    'sweeps a stale %s a torn-down run left behind',
    async (_label, prefix) => {
      // cli/acp-integration.test.ts and the Hosted process helpers create their
      // scratch roots directly under the OS temp dir, and a worker torn down
      // mid-test never runs the cleanup that removes them. A root is reclaimed
      // only while its prefix stays nested under the sweeper's — each prefix is
      // the exact string its creation site builds the name from.
      // cli/acp-integration.test.ts と Hosted プロセスのヘルパーは、一時ルートを OS の一時ディレクトリ直下に
      // 作る。テストの途中で破棄されたワーカーは、それらを削除する後片付けを実行しない。ルートが回収されるのは、
      // その接頭辞が掃除処理の接頭辞の下にある場合だけ — 各接頭辞は、作成箇所が名前を組み立てるのに使う文字列そのもの。
      const leakedHome = join(tmpRoot, `${prefix}leaked`);
      await mkdir(leakedHome, { recursive: true });
      const leakedAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
      await utimes(leakedHome, leakedAt, leakedAt);

      const { setup, teardown } = await loadGlobalSetup();
      await setup();

      expect(existsSync(leakedHome)).toBe(false);

      await teardown();
    },
  );

  it('does not exit an all-green run red when the scratch home cannot be removed', async () => {
    // A CLI child that outlives its test keeps writing under `debug/`, so the
    // removal walk reaches a directory that refills before the rmdir and
    // throws ENOTEMPTY. That is how this cleanup first exited an all-green
    // E2E run red, the same way the memory-file restore did in #10325. Stand
    // in for that child with a writer that keeps the directory refilling —
    // unlike a permission trick, it does not depend on not running as root.
    // テストより長生きした CLI の子プロセスは `debug/` の下に書き込み続けるので、削除処理の走査が、rmdir の前に
    // 再び中身が増えるディレクトリに行き当たり、ENOTEMPTY を投げる。この後片付けが、すべて成功した E2E 実行を
    // 初めて赤で終わらせたのはこの経緯で、#10325 のメモリーファイル復元と同じ形だった。その子プロセスの代わりに、
    // ディレクトリを埋め続ける書き込みプロセスを使う — 権限の小細工と違い、root で実行していないことに依存しない。
    const { setup, teardown } = await loadGlobalSetup();
    await setup();
    const debugDir = join(process.env['QWEN_HOME']!, 'debug');
    await mkdir(debugDir, { recursive: true });

    const writer = spawn(
      process.execPath,
      [
        '-e',
        // A tight loop, not a timer: the removal walk only fails when a file
        // appears between its readdir and its rmdir, and a millisecond timer
        // is far too slow to land inside that window. Self-limiting, so a
        // child that outlives the kill below cannot spin indefinitely.
        // タイマーではなくタイトなループ: 削除処理の走査が失敗するのは、readdir と rmdir の間にファイルが
        // 現れたときだけで、ミリ秒単位のタイマーではその隙間に入るには遅すぎる。30 秒で自ら止まるので、
        // 下の kill より長生きした子プロセスが無限に回り続けることはない。
        `const fs = require('node:fs');
         const dir = ${JSON.stringify(debugDir)};
         const stopAt = Date.now() + 30_000;
         while (Date.now() < stopAt) {
           try {
             fs.mkdirSync(dir, { recursive: true });
             fs.writeFileSync(dir + '/' + process.hrtime.bigint() + '.log', 'x');
           } catch {}
         }`,
      ],
      { stdio: 'ignore' },
    );

    try {
      // Node takes tens of milliseconds to boot, and the removal walk finishes
      // in about one — without waiting for the writer to actually be producing,
      // teardown would clear an idle directory and the case would pass against
      // the very bug it exists to catch.
      // Node の起動には数十ミリ秒かかり、削除処理の走査は約 1 ミリ秒で終わる — 書き込みプロセスが実際に
      // 書き始めるのを待たないと、teardown はアイドル状態のディレクトリを片付けてしまい、このケースが
      // 捕まえるべきバグそのものに対して合格してしまう。
      const deadline = Date.now() + 10_000;
      while ((await readdir(debugDir)).length < 50) {
        if (Date.now() > deadline) {
          throw new Error('writer never started refilling the debug directory');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      await expect(teardown()).resolves.toBeUndefined();
    } finally {
      writer.kill('SIGKILL');
    }
  });
});

// 【補足】ホストの ~/.qwen（ここでは HOME を一時ディレクトリに差し替えて偽装）にある settings.json と
// oauth_creds.json が、CI では隔離ホームに持ち込まれず、CI 以外では持ち込まれることを検証する。
describe('globalSetup host config carry-over', () => {
  let tmpRoot: string;
  let homeDir: string;
  let savedEnv: Map<string, string | undefined>;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'qwen-globalsetup-ci-'));
    homeDir = await mkdtemp(join(tmpdir(), 'qwen-globalsetup-home-'));
    savedEnv = new Map(
      [...SETUP_ENV_KEYS, 'QWEN_HOME', 'HOME', 'CI', 'TMPDIR'].map((key) => [
        key,
        process.env[key],
      ]),
    );
    delete process.env['QWEN_HOME'];
    process.env['HOME'] = homeDir;
    process.env['TMPDIR'] = tmpRoot;
    process.env['KEEP_OUTPUT'] = 'false';
    process.env['QWEN_CODE_MODELS_DEV_REFRESH'] = 'on';
    await mkdir(join(homeDir, '.qwen'), { recursive: true });
    await writeFile(
      join(homeDir, '.qwen', 'settings.json'),
      JSON.stringify({ security: { auth: { selectedType: 'qwen-oauth' } } }),
      'utf-8',
    );
    await writeFile(
      join(homeDir, '.qwen', 'oauth_creds.json'),
      '{"access_token":"host"}',
      'utf-8',
    );
  });

  afterEach(async () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    vi.resetModules();
    await rm(tmpRoot, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  });

  async function loadGlobalSetup() {
    vi.resetModules();
    return import('./globalSetup.js');
  }

  it('does not carry host auth state into the hermetic home on CI', async () => {
    process.env['CI'] = 'true';
    const { setup, teardown } = await loadGlobalSetup();
    await setup();

    const home = process.env['QWEN_HOME']!;
    await expect(
      readFile(join(home, 'settings.json'), 'utf-8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readFile(join(home, 'oauth_creds.json'), 'utf-8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    await teardown();
  });

  it('carries host config into the hermetic home outside CI', async () => {
    delete process.env['CI'];
    const { setup, teardown } = await loadGlobalSetup();
    await setup();

    const home = process.env['QWEN_HOME']!;
    await expect(
      readFile(join(home, 'settings.json'), 'utf-8'),
    ).resolves.toContain('qwen-oauth');
    await expect(
      readFile(join(home, 'oauth_creds.json'), 'utf-8'),
    ).resolves.toContain('host');

    await teardown();
  });
});
