/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: local-anchor.ts の invisibleTrackedPaths() のうち、
// スパースチェックアウト時に `git sparse-checkout check-rules` で免除を判定する分岐（arm）を、
// Git の応答を差し替えて検証する「オラクル」テスト。invisibleTrackedPaths() は capture-local.ts から呼ばれ、
// `git diff` に見えない追跡済みパス（assume-unchanged / skip-worktree ビット付き）を列挙して、
// ローカルレビューの停止判定が「見えない変更」を見逃さないようにする。
// 実 Git で構成できる分岐は local-anchor.integration.test.ts が担当する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The git layer is scripted, not real: the shape these tests pin — a manual
// skip-worktree bit surviving on an IN-CONE path whose file was deleted — is
// version-dependent (git 2.43 retains the bit, 2.47 re-clears it and
// restores the file during `sparse-checkout set`), so real git on a modern
// machine cannot construct it end to end. The integration suite drives the
// constructible arms against real git; this file drives the 2.43 arms
// against the same production code with git's answers replayed.
// Git の応答は所定の値を返すようにする。
// 対象はスパースチェックアウト範囲内でファイルを削除しても、手動の skip-worktree ビットが残る場合。
// Git 2.43 はビットを保持するが、2.47 は sparse-checkout set の際にビットを消してファイルを復元するので、新しい Git では実機で最初から最後までその状態を作れない。
// 統合テストで実際に構成できる場合を検査し、ここでは2.43の応答を再生して同じ本番コードを通す。
// 【補足】script は各テストが書き換える「Git の台本」。lsFiles は `git ls-files -v -z` の出力
// （`<タグ> <パス>\0` の並び）、sparseBool は core.sparseCheckout の値、checkRules は check-rules の出力、
// checkRulesThrows は check-rules が使えない古い Git を表す。
// vi.mock は import より先に巻き上げ（hoist）られるが、モック内の関数は呼ばれた時点で script を参照するので問題ない。
const script = {
  lsFiles: '' as string,
  sparseBool: null as string | null,
  checkRules: '' as string,
  checkRulesThrows: false,
};
// 【補足】./git.js をモックし、該当する引数のときだけ台本の値を返す。それ以外は importOriginal で得た本物に委譲する
// （部分モック）。ls-files → gitRaw、core.sparseCheckout → gitOpt、check-rules → gitWithInputRaw に対応する。
vi.mock('./git.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./git.js')>();
  return {
    ...real,
    gitRaw: (...args: string[]): Buffer => {
      if (args.includes('ls-files')) return Buffer.from(script.lsFiles);
      return real.gitRaw(...args);
    },
    gitOpt: (...args: string[]): string | null => {
      if (args.includes('core.sparseCheckout')) return script.sparseBool;
      return real.gitOpt(...args);
    },
    gitWithInputRaw: (input: Buffer, args: string[]): string => {
      if (args.includes('check-rules')) {
        if (script.checkRulesThrows) throw new Error('no such subcommand');
        return script.checkRules;
      }
      return real.gitWithInputRaw(input, args);
    },
  };
});

import { invisibleTrackedPaths } from './local-anchor.js';

let repo: string;

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'oracle-')));
  script.lsFiles = '';
  script.sparseBool = null;
  script.checkRules = '';
  script.checkRulesThrows = false;
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('invisibleTrackedPaths — the check-rules arms real git cannot stage', () => {
  it('flags an absent IN-RULES path under sparse — the 2.43 hidden deletion', () => {
    // R18-3: git 2.43 retains a manual --skip-worktree on an in-cone path;
    // delete the file and every diff goes quiet while the bit hides the
    // deletion. Absence alone must not exempt — membership does: an
    // in-rules absent path is a deletion no round read.
    // R18-3: Git 2.43 は範囲内（in-cone）のパスに手動で付けた --skip-worktree を保持する。
    // ファイルを削除すると、ビットが削除を隠すのでどの差分にも何も出なくなる。
    // 存在しないことだけで除外してはならず、規則に含まれるかで決める: 規則内で存在しないパスは、どのラウンドも読んでいない削除である。
    script.lsFiles = 'S in.ts\0S sub/out.ts\0';
    script.sparseBool = 'true';
    script.checkRules = 'in.ts\0'; // in.ts IS in the rules; sub/out.ts is not（in.ts は規則の対象で、sub/out.ts は対象外。）
    // Neither file exists on disk; only the out-of-rules one is exempt.
    // どちらもディスク上にはないが、規則の対象外の方だけを除外する。
    expect(invisibleTrackedPaths(repo)).toEqual(['in.ts']);
  });

  it('exempts nothing when check-rules is unavailable — fail closed', () => {
    // An older git without the subcommand answers nothing: the exemption
    // stands down and the pre-exemption behaviour (flag every bit) returns —
    // a wedge on that git, never a certification.
    // サブコマンドのない古い Git は応答を返さないため、除外を行わず、以前と同様にすべてのビットを対象にする。
    // その Git で処理を進められないことはあっても、確認できたと認定しない。
    script.lsFiles = 'S sub/out.ts\0';
    script.sparseBool = 'true';
    script.checkRulesThrows = true;
    expect(invisibleTrackedPaths(repo)).toEqual(['sub/out.ts']);
  });

  it('an UNMEASURABLE out-of-rules path keeps flagging — only ENOENT is absence', () => {
    // R19-2: every lstat failure used to fold into "absent", so a PRESENT
    // flagged path under an unreadable ancestor was exempted and the oracle
    // read clean while `git diff` was blind to its bytes. ENOTDIR stages
    // the unmeasurable shape deterministically (EACCES needs a non-root
    // runner): the path runs through a regular FILE, so it cannot be
    // proven absent — and unmeasurable is uncertifiable.
    // R19-2: 以前は lstat の失敗をすべて「存在しない」とみなしていたため、読めない祖先ディレクトリの下に
    // 実在するフラグ付きパスが除外され、`git diff` がその内容を見られないままオラクルはクリーンと判定していた。
    // ENOTDIR なら測定不能な状態を確実に作れる（EACCES は root 以外の実行環境が必要）。
    // パスの途中が通常ファイルなので不在を証明できず、測定できないものは保証できない。
    // 【補足】ここでは `f` を通常ファイルとして作るので、`f/x.ts` の lstat は ENOTDIR になる。
    script.lsFiles = 'S f/x.ts\0';
    script.sparseBool = 'true';
    script.checkRules = ''; // out of the rules — exempt IF it were absent（規則の対象外。ファイルが存在しないと確認できた場合だけ除外できる。）
    writeFileSync(join(repo, 'f'), 'a regular file, not a directory\n');
    expect(invisibleTrackedPaths(repo)).toEqual(['f/x.ts']);
  });

  it('an undecodable name is never exempted — U+FFFD cannot be measured', () => {
    // R19-1: the utf8 decode folds invalid bytes to U+FFFD; lstat on the
    // mangled spelling misses the PRESENT file and check-rules is fed a
    // name git never knew — both halves of the exemption run on a name
    // that is not the path's. The discipline hashWorktreeFiles and
    // revisionIdentities already apply lands here too: flagged, always.
    // R19-1。
    // UTF-8 デコードで不正なバイトが U+FFFD になると、変形した名前での lstat は存在するファイルを見付けられず、check-rules にも Git が認識しない名前を渡してしまう。
    // 除外を決める二つの調査がともに本来と違うパスを扱う。
    // hashWorktreeFiles と revisionIdentities と同じ方針で、ここでも必ず要確認として扱う。
    script.lsFiles = 'h b\uFFFD.dat\0';
    script.sparseBool = 'true';
    script.checkRules = '';
    expect(invisibleTrackedPaths(repo)).toEqual(['b\uFFFD.dat']);
  });

  it('a PRESENT out-of-rules path keeps flagging — a file can hide an edit', () => {
    // Out-of-rules but materialized: whatever put the file there, its bytes
    // are invisible to `git diff` while the bit stands — the exemption is
    // for paths with NOTHING on disk, only.
    // 規則の対象外でも実ファイルがあれば、誰が配置したかにかかわらず、ビットが立つ限り git diff に内容は現れない。
    // 除外できるのはディスクに実体がないパスだけ。
    script.lsFiles = 'S sub/out.ts\0';
    script.sparseBool = 'true';
    script.checkRules = '';
    mkdirSync(join(repo, 'sub'), { recursive: true });
    writeFileSync(join(repo, 'sub/out.ts'), 'export const b = 1;\n');
    expect(invisibleTrackedPaths(repo)).toEqual(['sub/out.ts']);
  });
});
