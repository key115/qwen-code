/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: scripts/create-managed-runtime-package.js（CLI スクリプト）の
// 結合テスト。このスクリプトは Managed Agent サーバーの server.jar と（任意で）Java 21 JRE を
// まとめ、CLI 本体とは別配布の tar.gz アーカイブ「qwen-code-managed-runtime-<target>.tar.gz」と
// その SHA-256 チェックサムファイルを作る。--without-jre を付けると JRE を含まない
// 「lite」アーカイブ（利用者のマシンにある Java 21 を使う）を作る。
// テストでは実リポジトリを汚さないよう、一時ディレクトリに偽の checkout（package.json と
// スクリプト 2 本だけ）を作ってスクリプトを子プロセスとして実行し、生成物を検査する。
// ファイル配置・入力検証の本体は scripts/managed-local-package.js の copyManagedLocalRuntime()。

// 【補足】describe.skipIf(条件) は条件が真のときこの describe 全体をスキップする vitest の機能。
// スクリプトが tar コマンドに依存し、そもそも Windows を配布ターゲットにしていないため除外する。
describe.skipIf(process.platform === 'win32')(
  'separate Managed runtime archive',
  () => {
    let temporary;
    let script;
    let args;
    let outDir;
    // 【補足】各テストの前に次を準備する:
    // 1. 一時 checkout を作り、version 0.25.3 の package.json と本物のスクリプト 2 本をコピー
    //    （スクリプトは自分の位置から見た ../package.json の version をアーカイブ内パスに使う）
    // 2. darwin-arm64 向け Java 21 を名乗る偽 JRE と、ZIP マジックナンバーだけの偽 server.jar を作る
    // 3. スクリプトに渡すコマンドライン引数 args を組み立てる
    //    （args の添字: [3]=JAR パス, [4]='--jre-home', [5]=JRE パス, [6]='--out-dir', [7]=出力先）
    beforeEach(() => {
      temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-package-'));
      const checkout = path.join(temporary, 'checkout');
      fs.mkdirSync(path.join(checkout, 'scripts'), { recursive: true });
      fs.writeFileSync(
        path.join(checkout, 'package.json'),
        JSON.stringify({ type: 'module', version: '0.25.3' }),
      );
      const source = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
      );
      for (const file of [
        'create-managed-runtime-package.js',
        'managed-local-package.js',
      ]) {
        fs.copyFileSync(
          path.join(source, file),
          path.join(checkout, 'scripts', file),
        );
      }
      script = path.join(
        checkout,
        'scripts',
        'create-managed-runtime-package.js',
      );
      const jre = path.join(temporary, 'jre');
      fs.mkdirSync(path.join(jre, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(jre, 'lib'));
      fs.mkdirSync(path.join(jre, 'legal'));
      fs.writeFileSync(
        path.join(jre, 'release'),
        'JAVA_VERSION="21.0.12"\nOS_NAME="Darwin"\nOS_ARCH="aarch64"\n',
      );
      fs.writeFileSync(path.join(jre, 'bin', 'java'), 'fixture', {
        mode: 0o755,
      });
      fs.writeFileSync(path.join(jre, 'lib', 'modules'), 'modules');
      fs.writeFileSync(path.join(jre, 'legal', 'LICENSE'), 'license');
      // 【補足】macOS では拡張属性（xattr）付きファイルを tar に入れると、"._java" のような
      // AppleDouble 形式の隠しエントリが混入しうる。それが起きないことを 1 つ目のテストで
      // 検証するため、わざと拡張属性を付けておく（スクリプト側は COPYFILE_DISABLE=1 で抑止している）。
      if (process.platform === 'darwin') {
        execFileSync('xattr', [
          '-w',
          'com.qwen.package-test',
          'fixture',
          path.join(jre, 'bin', 'java'),
        ]);
      }
      const jar = path.join(temporary, 'server.jar');
      fs.writeFileSync(jar, Buffer.from('504b03040000', 'hex'));
      outDir = path.join(temporary, 'output');
      args = [
        '--target',
        'darwin-arm64',
        '--server-jar',
        jar,
        '--jre-home',
        jre,
        '--out-dir',
        outDir,
      ];
    });
    afterEach(() => fs.rmSync(temporary, { recursive: true, force: true }));

    // 【補足】正常系（JRE 同梱版）。次を確認する:
    // - tar 内の全エントリが managed-runtime/ 配下にあり、AppleDouble（"._" 始まり）が無い
    // - .sha256 ファイルが `<ハッシュ>  <ファイル名>\n`（sha256sum 互換形式）になっている
    // - 展開すると managed-runtime/<CLI バージョン>/<target>/ に jre・manifest.json・server.jar が並ぶ
    //   （CLI が自分のバージョンと一致するランタイムだけを見つけられるようにするための配置）
    // - manifest.json の javaSource が 'bundled'、serverSha256 が入力 JAR のハッシュと一致
    // - --out-dir 指定時は checkout 側に dist/ を作らない（CLI の既存成果物を汚さない）

    it('builds from JAR/JRE inputs alone and installs under the exact CLI version and target', () => {
      execFileSync(process.execPath, [script, ...args], { cwd: temporary });
      const name = 'qwen-code-managed-runtime-darwin-arm64.tar.gz';
      const archive = path.join(outDir, name);
      // macOS tar hides AppleDouble entries when listing; inspect raw headers.
      // macOS の tar は一覧表示（tar -t）で AppleDouble エントリを隠してしまうため、
      // tar のヘッダーを直接読んで調べる。
      // 【補足】tar 形式は 512 バイト単位のブロック列。各エントリは 512 バイトのヘッダー
      // （先頭 100 バイト=ファイル名、124〜135 バイト=8 進数のサイズ、156 バイト目=種別）と、
      // サイズを 512 の倍数に切り上げたデータ部が続く。名前の先頭バイトが 0 になったら終端。
      // 種別 'x'/'g' は PAX 拡張ヘッダー（実ファイルではないメタデータ）なので一覧から除く。
      const tar = gunzipSync(fs.readFileSync(archive));
      const entries = [];
      for (let offset = 0; tar[offset]; ) {
        const name = tar
          .subarray(offset, offset + 100)
          .toString()
          .split('\0')[0];
        const type = String.fromCharCode(tar[offset + 156]);
        if (type !== 'x' && type !== 'g') entries.push(name);
        const size = Number.parseInt(
          tar.subarray(offset + 124, offset + 136).toString(),
          8,
        );
        offset += 512 + Math.ceil(size / 512) * 512;
      }
      expect(
        entries.every((entry) => entry.startsWith('managed-runtime/')),
      ).toBe(true);
      expect(
        entries.some((entry) =>
          entry.split('/').some((part) => part.startsWith('._')),
        ),
      ).toBe(false);
      const digest = createHash('sha256')
        .update(fs.readFileSync(archive))
        .digest('hex');
      expect(fs.readFileSync(`${archive}.sha256`, 'utf8')).toBe(
        `${digest}  ${name}\n`,
      );
      const extraction = path.join(temporary, 'extracted');
      fs.mkdirSync(extraction);
      execFileSync('tar', ['-xzf', archive, '-C', extraction]);
      const payload = path.join(
        extraction,
        'managed-runtime',
        '0.25.3',
        'darwin-arm64',
      );
      expect(fs.readdirSync(extraction)).toEqual(['managed-runtime']);
      expect(fs.readdirSync(payload).sort()).toEqual([
        'jre',
        'manifest.json',
        'server.jar',
      ]);
      expect(
        fs.readFileSync(path.join(payload, 'jre', 'legal', 'LICENSE'), 'utf8'),
      ).toBe('license');
      expect(
        JSON.parse(
          fs.readFileSync(path.join(payload, 'manifest.json'), 'utf8'),
        ),
      ).toMatchObject({
        schemaVersion: 1,
        cliVersion: '0.25.3',
        target: 'darwin-arm64',
        javaMajor: 21,
        javaSource: 'bundled',
        serverSha256: createHash('sha256')
          .update(fs.readFileSync(args[3]))
          .digest('hex'),
      });
      expect(
        fs.existsSync(path.join(path.dirname(path.dirname(script)), 'dist')),
      ).toBe(false);
    });
    // 【補足】lite 版（--without-jre）の検証。まず JRE 同梱版を作ってバイト列を保存し、
    // 引数から '--jre-home <JRE>' を '--without-jre' に差し替え、JRE ディレクトリ自体も削除して
    // 実行する（JRE を一切参照しないことの確認）。lite アーカイブは別名
    // （...-lite-darwin-arm64.tar.gz）で作られ、中身は manifest.json と server.jar のみ、
    // manifest の javaSource は 'system'（利用者の Java を使う）。同梱版アーカイブが
    // 上書きされず元のバイト列のままであることも確認する。
    it('builds a separate lite archive from the server alone, without replacing the bundled archive', () => {
      execFileSync(process.execPath, [script, ...args]);
      const bundled = path.join(
        outDir,
        'qwen-code-managed-runtime-darwin-arm64.tar.gz',
      );
      const bundledBytes = fs.readFileSync(bundled);
      const liteArgs = [...args.slice(0, 4), '--without-jre', ...args.slice(6)];
      fs.rmSync(args[5], { recursive: true });
      execFileSync(process.execPath, [script, ...liteArgs]);
      const name = 'qwen-code-managed-runtime-lite-darwin-arm64.tar.gz';
      const archive = path.join(outDir, name);
      const digest = createHash('sha256')
        .update(fs.readFileSync(archive))
        .digest('hex');
      expect(fs.readFileSync(`${archive}.sha256`, 'utf8')).toBe(
        `${digest}  ${name}\n`,
      );
      const extraction = path.join(temporary, 'lite-extracted');
      fs.mkdirSync(extraction);
      execFileSync('tar', ['-xzf', archive, '-C', extraction]);
      const payload = path.join(
        extraction,
        'managed-runtime',
        '0.25.3',
        'darwin-arm64',
      );
      expect(fs.readdirSync(payload).sort()).toEqual([
        'manifest.json',
        'server.jar',
      ]);
      expect(
        JSON.parse(
          fs.readFileSync(path.join(payload, 'manifest.json'), 'utf8'),
        ),
      ).toMatchObject({ javaSource: 'system', javaMajor: 21 });
      expect(fs.readFileSync(bundled)).toEqual(bundledBytes);
    });
    // 【補足】Java の提供方法は「--jre-home で同梱」か「--without-jre でシステムの Java」の
    // どちらか一方を必ず指定する必要がある。両方なし・両方ありの 2 パターンで、終了コード 1 と
    // エラーメッセージが出ること、そして出力ディレクトリが作られない（中途半端な成果物を残さない）ことを確認する。
    it('requires exactly one Java delivery mode', () => {
      for (const invalid of [
        [...args.slice(0, 4), ...args.slice(6)],
        [...args, '--without-jre'],
      ]) {
        const result = spawnSync(process.execPath, [script, ...invalid], {
          encoding: 'utf8',
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          'exactly one of --jre-home DIR or --without-jre',
        );
      }
      expect(fs.existsSync(outDir)).toBe(false);
    });
    // 【補足】--out-dir を省略したとき（args.slice(0, -2) で末尾の '--out-dir <dir>' を除去）、
    // 既定の出力先 packages/managed-agent-server/server/target/managed-runtime/ に作られることを確認する。
    // CLI の成果物置き場 dist/ にはアーカイブを置かず、既存の dist/cli.js だけが残ることも確認する。
    // dist/ に混ざると CLI のパッケージングやランタイム探索に誤って拾われるおそれがあるため。
    it('keeps default archives outside existing CLI assets and runtime discovery', () => {
      const checkout = path.dirname(path.dirname(script));
      const cliDist = path.join(checkout, 'dist');
      fs.mkdirSync(cliDist);
      fs.writeFileSync(path.join(cliDist, 'cli.js'), 'existing CLI');
      execFileSync(process.execPath, [script, ...args.slice(0, -2)]);

      expect(fs.readdirSync(cliDist)).toEqual(['cli.js']);
      expect(
        fs.existsSync(
          path.join(
            checkout,
            'packages',
            'managed-agent-server',
            'server',
            'target',
            'managed-runtime',
            'qwen-code-managed-runtime-darwin-arm64.tar.gz',
          ),
        ),
      ).toBe(true);
    });
    // 【補足】必須の --server-jar が無い場合と、未対応ターゲット win-x64 の場合に、
    // 終了コード 1 で失敗し、アーカイブ（出力ディレクトリ）を一切作らないことを確認する。
    it('refuses missing runtime inputs and an unsupported target without emitting an archive', () => {
      const missing = spawnSync(
        process.execPath,
        [script, '--target', 'darwin-arm64'],
        { encoding: 'utf8' },
      );
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain('--server-jar is required');
      const unsupported = spawnSync(
        process.execPath,
        [
          script,
          ...args.map((arg) => (arg === 'darwin-arm64' ? 'win-x64' : arg)),
        ],
        { encoding: 'utf8' },
      );
      expect(unsupported.status).toBe(1);
      expect(unsupported.stderr).toContain('native Linux/macOS');
      expect(fs.existsSync(outDir)).toBe(false);
    });
  },
);
