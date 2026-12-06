/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pathShape.ts（パス文字列の「形」を分類する純粋関数群）の単体テスト。
// パスを 2 つの軸で判定する:
//   1. network 軸: UNC（\\server\share）、WebDAV、/net 自動マウントなどネットワーク先を指すか。
//      ファイルに触れるだけで NTLM 資格情報が外部ホストへ送られる等のリスクがあるため重要。
//   2. local suspicion 軸: 代替データストリーム（ADS）、8.3 短縮名、デバイスパス、予約デバイス名など、
//      パス名による許可チェック（例: .git への書き込み禁止）をすり抜けうる表記か。
// 結果は sandbox/権限判定やセッション成果物の保存先チェック（services/sessionArtifactRoots.ts、
// services/worktreeSessionService.ts、workflows/workflow-storage.ts など）で使われる。
// it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest 相当）。テスト名の %s に各行の値が入る。
// 【補足】TypeScript の文字列リテラルでは `\\` が 1 文字のバックスラッシュなので、
// '\\\\server\\share' は実際には \\server\share を表す。
//
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  classifyPathShape,
  isFsTouchUnsafePath,
  isLocallySuspiciousPath,
  isNetworkShapedPath,
  stripLocalDevicePrefix,
} from './pathShape.js';

describe('pathShape', () => {
  // ==========================================================================
  // Module invariant
  // モジュールの不変条件
  // ==========================================================================

  // 【補足】pathShape.ts は一切 import を持たないこと（＝どの層からも循環依存なく使える）を、
  // ソースファイルを読んで import 文が無いことで検証している。
  it('must have no imports so every layer can depend on it', () => {
    const source = readFileSync(
      new URL('./pathShape.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toMatch(/^\s*import\s/m);
  });

  // ==========================================================================
  // Axis 1: network
  //
  // Every case is asserted in BOTH sigils: windowsPathToPosixPath flips
  // `\\srv\share` to `//srv/share` at different points in different pipelines,
  // so the classifier must be spelling-agnostic.
  //
  // 日本語
  // 軸 1: ネットワーク
  // すべてのケースを両方の区切り記法（sigil: \ と /）で検証する。windowsPathToPosixPath は
  // パイプラインごとに異なるタイミングで `\\srv\share` を `//srv/share` に変換するため、
  // 分類器は表記に依存しない（どちらの綴りでも同じ判定になる）必要がある。
  // ==========================================================================

  describe('network axis', () => {
    it.each([
      ['backslash UNC', '\\\\server\\share\\file.txt'],
      ['slash UNC', '//server/share/file.txt'],
      ['bare backslash host', '\\\\server'],
      ['bare slash host', '//server'],
      ['IPv4 host', '\\\\10.0.0.1\\share'],
      ['IPv4 host, slash', '//10.0.0.1/share'],
      ['IPv6 host', '\\\\[fe80::1]\\share'],
      // 【補足】ループバック（127.0.0.1 / localhost）も例外扱いしない。SMB 経由のリレー等を避けるため【推測】。
      ['loopback is NOT exempt', '\\\\127.0.0.1\\share'],
      ['loopback name is NOT exempt', '//localhost/share'],
      ['triple separator', '///server/share'],
      ['four separators', '\\\\\\\\server'],
      ['mixed sigil', '/\\server\\share'],
    ])('treats %s as network', (_label, input) => {
      expect(isNetworkShapedPath(input)).toBe(true);
    });

    // 【補足】\\?\UNC\ や \\.\UNC\ は「拡張長パス」のローカルデバイス接頭辞を持つが、実体は UNC（ネットワーク）なので network と判定し、ホスト名も取り出せることを検証する。
    it.each([
      ['extended UNC', '\\\\?\\UNC\\server\\share\\file.txt'],
      ['extended UNC, slash', '//?/UNC/server/share/file.txt'],
      ['extended UNC via device dot', '\\\\.\\UNC\\server\\share'],
    ])('treats %s as network despite the local device prefix', (_l, input) => {
      const shape = classifyPathShape(input);
      expect(shape.network).toMatchObject({ kind: 'network', via: 'uncDevice' });
      expect(shape.network.kind === 'network' && shape.network.host).toBe(
        'server',
      );
    });

    // 【補足】WebDAV（HTTP 上のファイル共有）を示す @SSL@ / @ポート / DavWWWRoot の表記を検出する。
    it.each([
      ['@SSL@ port', '\\\\host@SSL@443\\DavWWWRoot\\x'],
      ['@port@SSL', '//host@443@SSL/x'],
      ['DavWWWRoot marker', '\\\\host\\DavWWWRoot\\x'],
    ])('flags %s as WebDAV', (_label, input) => {
      const shape = classifyPathShape(input);
      expect(shape.network).toMatchObject({ kind: 'network', via: 'webdav' });
    });

    // 【補足】/net/<host>/ は Unix 系の自動マウント（automount）でネットワーク先を指すことが多い。
    it.each([
      ['/net automount', '/net/fileserver/export/x'],
      ['/net host only', '/net/fileserver'],
    ])('flags %s as automount', (_label, input) => {
      const shape = classifyPathShape(input);
      expect(shape.network).toMatchObject({
        kind: 'network',
        via: 'automount',
        host: 'fileserver',
      });
    });

    it('normalizes the host for identity comparison', () => {
      // Windows ignores a trailing dot, so both spellings reach the same host.
      // Windows は末尾のドットを無視するので、どちらの綴りでも同じホストに届く
      // 【補足】ホスト名は小文字化・末尾ドット除去で正規化され、許可リスト等との比較で表記ゆれに騙されない。
      const dotted = classifyPathShape('\\\\Evil.COM.\\share');
      const plain = classifyPathShape('//evil.com/share');
      expect(dotted.network.kind === 'network' && dotted.network.host).toBe(
        'evil.com',
      );
      expect(plain.network.kind === 'network' && plain.network.host).toBe(
        'evil.com',
      );
    });

    // 【補足】通常のローカルパスや、/var/net/... のように単に net という名前のディレクトリ、/cygdrive、/Volumes は誤検出しないことを検証する。
    it.each([
      ['plain relative', 'src/index.ts'],
      ['posix absolute', '/home/user/project/file.ts'],
      ['windows absolute', 'C:\\Users\\me\\file.ts'],
      ['single leading separator', '/tmp/data'],
      ['a directory merely named net', '/var/net/host/x'],
      ['cygdrive is single-separator', '/cygdrive/c/Users/me'],
      ['macOS volume is single-separator', '/Volumes/Data/x'],
    ])('treats %s as local', (_label, input) => {
      expect(isNetworkShapedPath(input)).toBe(false);
    });
  });

  // ==========================================================================
  // Local-mount exemptions
  // ローカルマウントの例外
  // 【補足】形は UNC に似ていても実体はローカル（WSL のファイルシステム、拡張長のドライブパス、ボリューム GUID）
  // なので、network ではなく localMount として扱う。
  // ==========================================================================

  describe('local mount exemptions', () => {
    it.each([
      ['wsl$ backslash', '\\\\wsl$\\Ubuntu\\home\\me', 'wsl'],
      ['wsl$ slash', '//wsl$/Ubuntu/home/me', 'wsl'],
      ['wsl.localhost backslash', '\\\\wsl.localhost\\Ubuntu\\home', 'wsl'],
      ['wsl.localhost slash', '//wsl.localhost/Ubuntu/home', 'wsl'],
      ['extended drive', '\\\\?\\C:\\project\\file.ts', 'devicePath'],
      ['extended drive, slash', '//?/C:/project/file.ts', 'devicePath'],
      [
        'volume GUID',
        '\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\x',
        'volumeGuid',
      ],
    ])('treats %s as a local mount', (_label, input, mount) => {
      const shape = classifyPathShape(input);
      expect(shape.network).toEqual({ kind: 'localMount', mount });
      expect(shape.local.kind).toBe('clean');
    });

    it('does not exempt a host that merely starts with the wsl sentinel', () => {
      // `\\wsl$evil\share` has no separator after the sentinel, so it is a host.
      // `\\wsl$evil\share` は sentinel（wsl$）の直後に区切り文字が無いので、ホスト名とみなされる
      // 【補足】「wsl$ で始まる」だけで例外扱いすると、攻撃者が wsl$evil というホストを使って抜けられてしまう。
      expect(isNetworkShapedPath('\\\\wsl$evil\\share')).toBe(true);
      expect(isNetworkShapedPath('\\\\wsl.localhost.evil\\share')).toBe(true);
    });
  });

  // ==========================================================================
  // Axis 2: local suspicion
  // 軸 2: ローカルの不審な表記
  // 【補足】Windows では同じファイルを別の綴りで指せる（ADS の file.txt:stream、PROGRA~1 の短縮名、
  // 末尾のドット・空白は無視される、NUL/CON などの予約デバイス名 等）。名前ベースの安全チェックを
  // すり抜ける恐れがあるので suspicious（不審）として理由（reasons）付きで報告する。
  // ==========================================================================

  describe('local suspicion axis', () => {
    it.each([
      ['alternate data stream', 'file.txt:Zone.Identifier', 'alternateDataStream'],
      ['ADS on an absolute path', 'C:\\x\\file.txt:hidden', 'alternateDataStream'],
      ['8.3 short name', 'C:\\PROGRA~1\\app.exe', 'shortName83'],
      ['device path', '\\\\.\\COM1', 'devicePath'],
      ['device path, unknown target', '\\\\?\\GLOBALROOT\\Device\\x', 'devicePath'],
      ['NT object prefix', '\\??\\C:\\x', 'ntObjectPath'],
      ['trailing dot', 'C:\\repo\\.git.', 'trailingDot'],
      ['trailing space', 'C:\\repo\\secret ', 'trailingDot'],
      ['three consecutive dots', 'C:\\a\\...\\b', 'consecutiveDots'],
      ['reserved device name', 'C:\\temp\\NUL', 'reservedDeviceName'],
      ['reserved name with extension', 'C:\\temp\\con.txt', 'reservedDeviceName'],
    ])('flags %s', (_label, input, reason) => {
      const shape = classifyPathShape(input);
      expect(shape.local.kind).toBe('suspicious');
      expect(
        shape.local.kind === 'suspicious' ? shape.local.reasons : [],
      ).toContain(reason);
    });

    // 【補足】[...slug] のような Next.js のルート名やドットファイル、数字を伴わない ~ は誤検出しないことを検証する。
    it.each([
      ['plain relative', 'src/index.ts'],
      ['drive absolute', 'C:\\Users\\me\\file.ts'],
      ['relative dot segment', './src/index.ts'],
      ['parent segment', '../sibling/file.ts'],
      ['spread syntax in a filename', 'app/routes/[...slug]/page.tsx'],
      ['dotfile', '/home/me/.bashrc'],
      ['tilde without a digit', 'C:\\a\\backup~\\x'],
    ])('leaves %s clean', (_label, input) => {
      expect(isLocallySuspiciousPath(input)).toBe(false);
    });

    it('collects every reason instead of stopping at the first', () => {
      // Regression: the previous implementation returned on the first hit, so
      // the device-path branch was unreachable for `\\?\` inputs.
      // 回帰テスト: 以前の実装は最初に該当した時点で return していたため、
      // `\\?\` で始まる入力ではデバイスパスの分岐に到達できなかった。
      const shape = classifyPathShape('\\\\?\\GLOBALROOT\\a\\file.txt:hidden');
      const reasons =
        shape.local.kind === 'suspicious' ? shape.local.reasons : [];
      expect(reasons).toContain('devicePath');
      expect(reasons).toContain('alternateDataStream');
    });
  });

  // ==========================================================================
  // The two axes must agree on overlapping prefixes
  // 2 つの軸は、重なり合う接頭辞について一貫した判定をしなければならない
  // ==========================================================================

  describe('the two axes agree on overlapping prefixes', () => {
    it('extended UNC is network, not merely suspicious', () => {
      const shape = classifyPathShape('\\\\?\\UNC\\server\\share');
      expect(shape.network.kind).toBe('network');
      expect(shape.local.kind).toBe('clean');
    });

    it('extended local drive is neither network nor suspicious', () => {
      const shape = classifyPathShape('\\\\?\\C:\\project\\file.ts');
      expect(shape.network).toEqual({
        kind: 'localMount',
        mount: 'devicePath',
      });
      expect(shape.local.kind).toBe('clean');
    });

    it('an unvouched device path is local but suspicious', () => {
      const shape = classifyPathShape('\\\\.\\COM1');
      expect(shape.network.kind).toBe('local');
      expect(shape.local.kind).toBe('suspicious');
    });

    it('judges ADS on the canonical form, not the raw prefix', () => {
      // `\\?\C:\x` contains a colon at index 5; judging the raw string would
      // `\\?\C:\x` はインデックス 5 にコロンを含む。生の文字列のまま判定すると、
      // 存在しない代替データストリーム（ADS）を誤って報告してしまう。
      // 【補足】そのため接頭辞を除いた正規形（canonical: C:\x）で判定する。
      // report a bogus alternate data stream.
      const shape = classifyPathShape('\\\\?\\C:\\x');
      expect(shape.canonical).toBe('C:\\x');
      expect(shape.local.kind).toBe('clean');
    });
  });

  // ==========================================================================
  // canonical / stripLocalDevicePrefix
  // 正規形（canonical）/ stripLocalDevicePrefix
  // 【補足】stripLocalDevicePrefix は \\?\ や //?/ のローカルデバイス接頭辞を取り除く。\\?\UNC\ は \\ に戻す。
  // ==========================================================================

  describe('stripLocalDevicePrefix', () => {
    it.each([
      ['\\\\?\\C:\\x', 'C:\\x'],
      ['//?/C:/x', 'C:/x'],
      ['\\\\?\\UNC\\srv\\share', '\\\\srv\\share'],
      ['//?/UNC/srv/share', '\\\\srv/share'],
      ['C:\\x', 'C:\\x'],
      ['/home/me/x', '/home/me/x'],
      ['\\\\srv\\share', '\\\\srv\\share'],
    ])('maps %s to %s', (input, expected) => {
      expect(stripLocalDevicePrefix(input)).toBe(expected);
    });

    it('leaves a volume GUID path intact', () => {
      // Stripping the prefix would yield a string that is not a usable path.
      // 接頭辞を取り除くと、使えるパスではない文字列になってしまうため、そのまま残す
      const input = '\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\x';
      expect(stripLocalDevicePrefix(input)).toBe(input);
      expect(classifyPathShape(input).canonical).toBe(input);
    });
  });

  // ==========================================================================
  // isFsTouchUnsafePath
  // 【補足】isFsTouchUnsafePath: そのパスに stat などのファイル操作をすること自体が危険か
  // （ネットワーク先への接続やデバイスを開く副作用が起きうるか）を判定する。
  // ==========================================================================

  describe('isFsTouchUnsafePath', () => {
    it.each([
      ['UNC', '\\\\server\\share'],
      ['UNC, slash', '//server/share'],
      ['extended UNC', '\\\\?\\UNC\\server\\share'],
      ['automount', '/net/host/x'],
      ['device path', '\\\\.\\COM1'],
      ['NT object path', '\\??\\C:\\x'],
    ])('refuses to touch %s', (_label, input) => {
      expect(isFsTouchUnsafePath(input)).toBe(true);
    });

    it.each([
      ['plain path', '/home/me/x'],
      ['drive path', 'C:\\x'],
      ['extended local drive', '\\\\?\\C:\\x'],
      ['wsl mount', '\\\\wsl$\\Ubuntu\\home'],
      // Comparison-defeating spellings are safe to stat: the risk is that a
      // name check is fooled, not that the call itself leaks.
      // 比較をすり抜ける綴り（ADS、短縮名）は stat しても安全。危険なのは名前チェックが
      // 騙されることであって、呼び出し自体が情報を漏らすことではない。
      ['alternate data stream', 'file.txt:hidden'],
      ['short name', 'C:\\PROGRA~1\\x'],
    ])('allows touching %s', (_label, input) => {
      expect(isFsTouchUnsafePath(input)).toBe(false);
    });
  });

  // ==========================================================================
  // Sigil
  // 区切り記法（sigil）
  // 【補足】パスがバックスラッシュ / スラッシュ / 混在 / 区切り無し のどれで書かれているかを報告する。
  // ==========================================================================

  describe('sigil', () => {
    it.each([
      ['\\\\server\\share', 'backslash'],
      ['//server/share', 'slash'],
      ['/\\server\\share', 'mixed'],
      ['C:\\x', 'backslash'],
      ['/home/me', 'slash'],
      ['C:/mixed\\path', 'mixed'],
      ['filename.txt', 'none'],
    ])('reports %s as %s', (input, expected) => {
      expect(classifyPathShape(input).sigil).toBe(expected);
    });
  });
});
