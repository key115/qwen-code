/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import * as path from 'node:path';
import { analyzeShellCommand } from './shellCommandAnalysis.js';
import {
  checkDangerousRemoval,
  DANGEROUS_REMOVAL_DECISION_POINT,
  DANGEROUS_REMOVAL_KIND,
  isCriticalPath,
  isSameOrAncestor,
  type DangerousRemovalOptions,
} from './dangerousRemoval.js';

// 【補足】このファイルの役割: dangerousRemoval.ts（壊滅的な削除コマンドの検出）のテスト。
// `rm -rf /` や `rm -rf .`（ワークスペースごと削除）、空になりうる変数を含む `rm -rf $DIR/` など、
// 「何を消すのか静的に信頼できない／消されると致命的」な rm / rmdir を検出し、ユーザーに確認（ask）を求めるかを検証する。
// この確認は bypassImmune（Yolo モードや allow ルールでも省略されない）である点が重要。
// 呼び出し元: shell-permissions/shellPermissions.ts の権限判定から checkDangerousRemoval() が呼ばれる。
// 仕様（hit/miss の対応表）は docs/designs/2026-09-14-dangerous-removal-yolo-alignment.md に定義されている。
// `rm -rf ./build` のような普通の削除は意図的に「検出しない（miss）」ので、その境界もテストしている。

// 【補足】テスト用の仮想的なワークスペース（作業ディレクトリ）。実在しなくてよいパス。
const CWD = '/srv/work/project';

// 【補足】コマンドを解析（analyzeShellCommand）してから checkDangerousRemoval に渡す共通ヘルパー。
// overrides でカレントディレクトリ等のオプションを、analysisOverrides で解析結果の一部を差し替えられる。
// Partial<T> は「T の全プロパティを省略可能にした型」、ReturnType<typeof f> は「関数 f の戻り値の型」を表す。
function check(
  command: string,
  overrides: Partial<DangerousRemovalOptions> = {},
  analysisOverrides: Partial<ReturnType<typeof analyzeShellCommand>> = {},
) {
  const analysis = { ...analyzeShellCommand(command), ...analysisOverrides };
  return checkDangerousRemoval(command, analysis, {
    executionCwd: CWD,
    permissionCwd: CWD,
    additionalDirectories: [],
    ...overrides,
  });
}

// 【補足】「検出された（hit）」ことを確認し、返る ask 結果の形も厳密に検証するヘルパー。
// - attribution.type が 'safetyCheck'（安全チェック由来の確認）であること
// - bypassImmune: true（Yolo モードでも省略不可）、classifierApprovable: true（分類器による承認は可）
// - suggestions が空（「今後は常に許可」等の提案ルールを出さない）、fillableByAllow が無い（allow ルールで埋められない）
// `result!` の `!` は「null/undefined ではない」とコンパイラに伝える非 null アサーション。
function expectHit(command: string, overrides?: Partial<DangerousRemovalOptions>) {
  const result = check(command, overrides);
  expect(result, `expected a hit for: ${command}`).not.toBeNull();
  expect(result!.reason.attribution.type).toBe('safetyCheck');
  if (result!.reason.attribution.type === 'safetyCheck') {
    expect(result!.reason.attribution.safetyCheckKind).toBe(DANGEROUS_REMOVAL_KIND);
    expect(result!.reason.attribution.bypassImmune).toBe(true);
    expect(result!.reason.attribution.classifierApprovable).toBe(true);
  }
  expect(result!.reason.decisionPoint).toBe(DANGEROUS_REMOVAL_DECISION_POINT);
  expect(result!.suggestions).toEqual([]);
  expect(result!.extra?.fillableByAllow).toBeUndefined();
  return result!;
}

// 【補足】「検出されない（miss）＝通常の権限判定に任せる」ことを確認するヘルパー。
function expectMiss(command: string, overrides?: Partial<DangerousRemovalOptions>) {
  const result = check(command, overrides);
  expect(result, `expected a miss for: ${command}`).toBeNull();
}

describe('checkDangerousRemoval', () => {
  // 【補足】ルート・ホーム・/tmp など重要なシステムディレクトリそのものの削除は必ず確認を求める。
  // 一方、その配下（/usr/local, ~/notes.txt 等）は対象外であることも確認する。
  describe('critical system paths', () => {
    it.each([
      'rm -rf /',
      'rm -rf ~',
      'rm -rf /Users',
      'rm -rf /tmp',
      'rm /',
      'rm ~',
      'rm -rf ~/',
      `rm -rf ${homedir()}`,
    ])('asks for %s', (command) => {
      const hit = expectHit(command);
      expect(hit.reason.message).toContain('critical system directory');
    });

    it('recognises the home directory by its real path', () => {
      const homeCanonical = path.resolve(homedir());
      expect(isCriticalPath(homeCanonical)).toBe(true);
      expect(isCriticalPath(homeCanonical + '/')).toBe(true);
    });

    it('does not flag directories below the top level', () => {
      expectMiss('rm -rf /usr/local');
      expectMiss('rm -rf /tmp/scratch');
      expectMiss('rm ~/notes.txt');
      expectMiss('rm -rf ~/.cache/foo');
    });
  });

  // 【補足】ワークスペース（作業ディレクトリ）自身やその祖先ディレクトリの削除を検出するテスト群。
  // `rm -rf *` はワークスペースの中身を全消去するので hit になる。
  describe('workspace paths', () => {
    it.each(['rm -rf .', 'rm -rf ..', `rm -rf ${CWD}`, `rm -rf ${CWD}/`, 'rm -rf /srv/work', 'rm -rf *'])(
      'asks for %s',
      (command) => {
        const hit = expectHit(command);
        expect(hit.reason.message).toContain('workspace directory');
      },
    );

    // 【補足】追加の作業ディレクトリ（additionalDirectories）も同様に保護対象。ただしその配下のサブディレクトリは対象外。
    it('covers additional working directories and their ancestors, glob or not', () => {
      const opts = { additionalDirectories: ['/other/lib'] };
      expectHit('rm -rf /other/lib', opts);
      expectHit('rm -rf /other/lib/*', opts);
      expectHit('rm -rf /other', opts);
      expectMiss('rm -rf /other/lib/dist', opts);
    });

    // 【補足】相対パスは「実際にコマンドが走るディレクトリ（executionCwd）」基準で解決し、
    // 保護対象かどうかは「権限の境界（permissionCwd）」基準で判定する、という 2 つの基準の使い分けを検証する。
    it('judges relative targets against the execution cwd, containment against the boundary', () => {
      // dir_path: .. — the removal runs in the parent, which is an ancestor.
      // dir_path が .. の場合: 削除は親ディレクトリで実行され、それはワークスペースの祖先にあたる（＝hit）。
      expectHit('rm -rf .', { executionCwd: '/srv/work', permissionCwd: CWD });
      // dir_path: ../sibling — a sibling is nobody's ancestor.
      // dir_path が ../sibling の場合: 兄弟ディレクトリはワークスペースの祖先ではない（＝miss）。
      expectMiss('rm -rf .', { executionCwd: '/srv/work/sibling', permissionCwd: CWD });
    });

    // 【補足】普通のビルド成果物削除などは誤検出しないこと（確認ダイアログの出しすぎ防止）。
    it('does not flag ordinary subdirectories or siblings', () => {
      expectMiss('rm -rf ./build');
      expectMiss('rm -rf build/*');
      expectMiss('rm -rf ../sibling');
      expectMiss('rm file.txt');
      expectMiss('rm -rf build/*.o');
      expectMiss('rm -rf a b -v');
      expectMiss('rm -- -x');
    });

    // 【補足】作業ディレクトリが不明な場合はワークスペース判定を省くが、システムパスの判定は続ける。
    it('skips workspace containment when there is no boundary, keeps critical paths', () => {
      expectMiss('rm -rf .', { executionCwd: undefined, permissionCwd: undefined });
      expectHit('rm -rf ~', { executionCwd: undefined, permissionCwd: undefined });
    });

    // 【補足】シンボリックリンク経由でワークスペースを指す削除も、実体パス（realpath）で判定して検出する。
    // 実ファイルシステムが必要なので一時ディレクトリを作り、finally で必ず後片付けする。
    it('follows a symlink to the workspace', () => {
      const root = mkdtempSync(path.join(tmpdir(), 'dangerous-removal-'));
      try {
        const workspace = path.join(root, 'ws');
        mkdirSync(workspace);
        const link = path.join(root, 'link');
        symlinkSync(workspace, link);
        expectHit(`rm -rf ${link}`, { executionCwd: workspace, permissionCwd: workspace });
        expectMiss(`rm -rf ${path.join(root, 'missing')}`, {
          executionCwd: workspace,
          permissionCwd: workspace,
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  // 【補足】空文字に展開されうる変数の検出。例えば `rm -rf $UNSET/*` は UNSET が未定義だと
  // `rm -rf /*` になりルート全削除となる（有名な事故パターン）。`$1`, `"$@"` などの位置パラメータも同様。
  describe('possibly-empty variables', () => {
    it.each([
      'rm -rf $UNSET/*',
      'rm -rf "$DIR"/',
      'rm -rf ${DIR:-}/',
      'rm -rf ${DIR:-}/*',
      'rm -rf /$UNSET',
      'rm -rf ${DIR:-/}',
      'rm -rf $1/',
      'rm -rf "$@"/',
    ])('asks for %s', (command) => {
      expectHit(command);
    });

    // 【補足】`${DIR:-値}` は「DIR が空なら値を使う」というシェル構文。既定値が具体的なパスならそれを削除対象として判定する。
    // /tmp/x は普通のパスなので miss、/tmp は重要ディレクトリなので hit。
    it('treats a non-empty literal default as the target', () => {
      expectMiss('rm -rf ${DIR:-/tmp/x}');
      expectHit('rm -rf ${DIR:-/tmp}');
    });

    // 【補足】変数の後に実際のパス部分が続く場合（$HOME/.cache 等）は、変数が空でもルート直下全削除にはならないので
    // 中身の分からない（opaque）値として扱い、検出しない。
    it('treats a variable followed by a real path as opaque', () => {
      expectMiss('rm -rf $HOME/.cache');
      expectMiss('rm -rf ${DIR:-}/x');
      expectMiss('rm -rf $OUT/build');
      expectMiss('rm -rf $UNSET');
      expectMiss('rm -rf build/$NAME');
      expectMiss('rm -rf ~/$UNSET');
      expectMiss('rm -rf /$UNSET/x');
    });

    // 【補足】`set --` や関数呼び出しで位置パラメータが設定される場合は、空になる心配がないので検出しない。
    it('does not treat positional parameters as empty when the script sets them', () => {
      expectMiss('set -- /tmp/x; rm -rf $1/');
      expectMiss('f() { rm -rf $1/; }; f /tmp/x');
    });
  });

  // 【補足】sudo / env / timeout / xargs などのラッパー、`sh -c` などのインタープリター、
  // `$(...)` やバッククォートのコマンド置換の内側に隠れた rm も見逃さないことを検証する。
  describe('wrappers, interpreters and substitutions', () => {
    it.each([
      'sudo rm -rf /',
      'sudo -u root rm -rf ~',
      'env -i rm -rf ~',
      'nohup timeout 5 rm -rf .',
      '/bin/rm -rf ~',
      '\\rm -rf /',
      'FOO=1 rm -rf /',
      'busybox rm -rf /',
      'eval "rm -rf $X/*"',
      'eval rm -rf /',
      'watch "rm -rf /"',
      'xargs -n1 rm -rf /',
    ])('asks for %s', (command) => {
      expectHit(command);
    });

    it.each([
      'sh -c "rm -rf $HOME/*"',
      "sh -c 'rm -rf /'",
      "sh -c 'echo $(rm -rf /)'",
      'echo $(rm -rf ~)',
      'echo `rm -rf /`',
      'find /tmp -exec rm -rf $X/ \\;',
      'find . -name x -exec rm -rf / \\;',
    ])('asks for nested %s', (command) => {
      expectHit(command);
    });

    // 【補足】find -exec rm {} や、標準入力から対象を受け取る xargs rm は、静的に危険と言えないので検出しない。
    it('does not flag ordinary find -exec or stdin-fed removals', () => {
      expectMiss("find . -name '*.o' -exec rm -rf {} \\;");
      expectMiss('xargs rm -rf');
      expectMiss('printf / | xargs rm -rf');
    });

    // 【補足】シェルパーサー（tree-sitter）がまだ初期化されていない「コールドスタート」時でも、
    // 生のコマンド文字列を走査して危険な削除を検出できることを確認する。
    // hasParserSegments: false で「パーサー結果なし」の状態を擬似的に作っている。
    it('handles the parser cold start by scanning the raw text', () => {
      const command = 'echo "$(rm -rf /)"';
      const analysis = analyzeShellCommand(command);
      const result = checkDangerousRemoval(
        command,
        { ...analysis, hasParserSegments: false, executableSegments: [...analysis.topLevelSegments] },
        { executionCwd: CWD, permissionCwd: CWD, additionalDirectories: [] },
      );
      expect(result).not.toBeNull();
    });

    // 【補足】コマンド置換が多すぎる（上限 MAX_SUBSTITUTIONS 超）と解析を諦め、rm を含むなら安全側に倒して確認を求める。
    // rm を含まない echo なら検出しない。解析コストを使った回避攻撃への対策。
    it('refuses a command with too many substitutions to analyse', () => {
      const many = Array.from({ length: 65 }, (_, i) => `$(echo ${i})`).join(' ');
      const hit = expectHit(`rm -rf ${many}`);
      expect(hit.reason.message).toContain('too many');
      expectMiss(`echo ${many}`);
    });
  });

  // 【補足】静的に展開結果が決まらないグロブ（cd 後の `*`、多段の `*/` 等）や `~user`、`$(pwd)` は、
  // 何が消えるか事前に分からないので確認を求める。
  describe('statically unresolvable targets', () => {
    it.each([
      'cd /tmp && rm -rf *',
      'cd build && rm -rf ./*',
      'rm -rf build/*/*',
      'rm -rf */dist/*',
      'rm -rf ../*',
      'rm -rf */',
      'rm -rf ~user',
      'rm -rf $(pwd)/x',
    ])('asks for %s', (command) => {
      expectHit(command);
    });

    // 【補足】グロブでない対象については cd を追跡しない（既知の見逃しで、設計上の割り切り）。
    it('does not track cd for non-glob targets (known miss, by design)', () => {
      expectMiss('cd / && rm -rf tmp');
      expectMiss('cd sub && rm -rf node_modules');
      // Removes the workspace at runtime; resolved against cwd it is a child.
      // 実行時には実際にワークスペースを消すが、cwd 基準で解決すると子ディレクトリに見えるため検出されない。
      expectMiss('cd .. && rm -rf project/');
    });

    // 【補足】`rmdir -p` は指定パスの親も順に削除するので、祖先すべてを判定対象にする。
    it('rmdir -p judges every ancestor', () => {
      expectHit(`rmdir -p ${CWD}/empty/child`);
      expectMiss(`rmdir ${CWD}/empty/child`);
    });
  });

  // 【補足】rm 以外のコマンド（`git rm` や引数に "rm" という文字列があるだけのもの）は対象外。
  describe('non-removal commands', () => {
    it('ignores commands without rm', () => {
      expectMiss('ls -la /');
      expectMiss('echo rm');
      expectMiss('git rm --cached file');
      expectMiss('npm run remove');
    });
  });

  // 【補足】内部で使うパス判定関数の単体テスト。
  // isSameOrAncestor(target, dir): target が dir 自身またはその祖先か。macOS の /tmp → /private/tmp のような
  // シンボリックリンク解決後のパスも同一とみなす。isCriticalPath: Windows のドライブルート等も含め重要パスか。
  describe('path predicates', () => {
    it('isSameOrAncestor', () => {
      expect(isSameOrAncestor('/a/b', '/a/b')).toBe(true);
      expect(isSameOrAncestor('/a/b/', '/a/b')).toBe(true);
      expect(isSameOrAncestor('/a', '/a/b')).toBe(true);
      expect(isSameOrAncestor('/', '/a/b')).toBe(true);
      expect(isSameOrAncestor('/a/b/c', '/a/b')).toBe(false);
      expect(isSameOrAncestor('/a/c', '/a/b')).toBe(false);
      expect(isSameOrAncestor('/private/tmp/x', '/tmp/x')).toBe(true);
    });

    it('isCriticalPath', () => {
      expect(isCriticalPath('/')).toBe(true);
      expect(isCriticalPath('/etc')).toBe(true);
      expect(isCriticalPath('/private/etc')).toBe(true);
      expect(isCriticalPath('C:\\')).toBe(true);
      expect(isCriticalPath('C:\\Windows')).toBe(true);
      expect(isCriticalPath('/etc/hosts')).toBe(false);
      expect(isCriticalPath('/srv/work/project')).toBe(false);
    });
  });
});
