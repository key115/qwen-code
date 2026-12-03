/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デスクトップアプリ（Tauri 製）を独自ブランドに書き換えるスクリプト
// packages/desktop/.agents/skills/desktop-brand-builder/scripts/brand-create.mjs の安全性チェックを検証する。
// このスクリプトは brand.json（brandId, logo, appName, updaterEndpoints 等）を受け取り、
// tauri.conf.json・bootstrap.js・bootstrap/index.html などを書き換える。テストでは一時ディレクトリに
// 最小限の偽シェルルート（shell-root）を作り、子プロセスでスクリプトを実行して
// 「不正な設定を拒否するか」「悪意ある文字列でも壊れたファイルを出力しないか」を確認する。
// テストケース名の R1-4 などは、過去のレビュー指摘（ラウンド番号-項目番号）を表すと思われる【推測】。
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

// 【補足】テスト対象スクリプトの絶対パス。vitest は CommonJS 互換の __dirname を提供するのでここでは使える。
const SCRIPT = join(
  __dirname,
  '..',
  '..',
  'packages',
  'desktop',
  '.agents',
  'skills',
  'desktop-brand-builder',
  'scripts',
  'brand-create.mjs',
);

/**
 * Create a minimal fake shell-root with the files brand-create.mjs expects.
 * Pass { withUpdater: false } to model a fork or hand-edited shell-root
 * whose tauri.conf.json has no plugins.updater section.
 *
 * 日本語
 * brand-create.mjs が必要とするファイルだけを持つ最小限の偽シェルルートを作成する。
 * { withUpdater: false } を渡すと、tauri.conf.json に plugins.updater セクションが無い
 * フォーク版や手で編集されたシェルルートを再現する。
 */
function makeShellRoot({ withUpdater = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'brand-test-shell-'));
  mkdirSync(join(root, 'src-tauri', 'icons'), { recursive: true });
  mkdirSync(join(root, 'bootstrap'), { recursive: true });
  const tauriConfig = {
    productName: 'Qwen Code Desktop',
    identifier: 'com.qwen.code.desktop',
    bundle: { createUpdaterArtifacts: true, shortDescription: '' },
  };
  if (withUpdater) {
    tauriConfig.plugins = {
      updater: {
        endpoints: ['https://updater.qwen-code.org'],
        pubkey: 'dGVzdA==',
      },
    };
  }
  writeFileSync(
    join(root, 'src-tauri', 'tauri.conf.json'),
    JSON.stringify(tauriConfig),
  );
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'desktop', type: 'module' }),
  );
  return root;
}

/**
 * Seed a minimal @tauri-apps/cli stub so generateIcons resolves and runs it
 * locally instead of falling back to a slow, network-dependent `npx --yes`.
 *
 * 日本語
 * 最小限の @tauri-apps/cli スタブを置き、generateIcons がそれを見つけてローカルで実行するようにする。
 * スタブがないと、遅くネットワークに依存する `npx --yes` にフォールバックしてしまう。
 * 【補足】スタブの tauri.js は何もせず exit 0 するだけなので、アイコン生成は成功扱いになる。
 */
function seedTauriCliStub(root) {
  const cliDir = join(root, 'node_modules', '@tauri-apps', 'cli');
  mkdirSync(cliDir, { recursive: true });
  writeFileSync(
    join(cliDir, 'package.json'),
    JSON.stringify({ name: '@tauri-apps/cli', version: '0.0.0' }),
  );
  writeFileSync(join(cliDir, 'tauri.js'), 'process.exit(0);\n');
}

// 【補足】1x1 ピクセルの PNG 画像（base64 文字列からデコード）をロゴとして書き出す。
function makeLogo(dir) {
  const logoPath = join(dir, 'logo.png');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  writeFileSync(logoPath, png);
  return logoPath;
}

// 【補足】brand.json を一時ディレクトリに書き出し、brand-create.mjs を子プロセスとして実行する。
// spawnSync の戻り値（status = 終了コード、stdout、stderr）をそのまま返し、各テストで検証する。
// 10 秒でタイムアウトさせ、スクリプトがハングしてもテスト全体が止まらないようにしている。
function runBrand(shellRoot, brandConfig) {
  const dir = mkdtempSync(join(tmpdir(), 'brand-test-cfg-'));
  const configPath = join(dir, 'brand.json');
  writeFileSync(configPath, JSON.stringify(brandConfig));
  const result = spawnSync(
    process.execPath,
    [SCRIPT, '--shell-root', shellRoot, '--config', configPath],
    { encoding: 'utf8', timeout: 10_000 },
  );
  return { ...result, configDir: dir };
}

// 【補足】各テストで共有するシェルルートとロゴ。beforeEach で毎回作り直し、afterEach で削除する。
// テスト内で追加作成したシェルルートは tmpDirs に積んで、afterEach でまとめて削除する。
let shellRoot;
let logoPath;
const tmpDirs = [];

beforeEach(() => {
  shellRoot = makeShellRoot();
  logoPath = makeLogo(shellRoot);
});

afterEach(() => {
  for (const d of tmpDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup（ベストエフォートの後片付け。削除に失敗しても無視する） */
    }
  }
  try {
    rmSync(shellRoot, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup（ベストエフォートの後片付け。削除に失敗しても無視する） */
  }
});

describe('brand-create.mjs safety checks', () => {
  // R1-4: Shell injection via logo path
  // R1-4: ロゴパス経由のシェルインジェクション
  // 【補足】ロゴのパスにシェルのメタ文字（; や $() など）が含まれると、shell: true で子プロセスを
  // 起動した場合にコマンドインジェクションになる。generateIcons 関数のソースを正規表現で切り出し、
  // shell: true やその場しのぎのエスケープ（safeLogo）が使われていないことを静的に確認する。
  it('does not use shell:true when invoking the icon generator', () => {
    const source = readFileSync(SCRIPT, 'utf8');
    const fnMatch = source.match(/function generateIcons[\s\S]*?\n\}/);
    expect(fnMatch).toBeTruthy();
    expect(fnMatch[0]).not.toContain('shell: true');
    expect(fnMatch[0]).not.toContain('shell:true');
    expect(fnMatch[0]).not.toContain('safeLogo');
  });

  // R1-1: Missing updaterPubkey for bring-your-own-feed
  // R1-1: 独自のアップデートフィード（bring-your-own-feed）使用時に updaterPubkey が欠けている
  // 【補足】アップデート配信先（updaterEndpoints）を指定するなら、署名検証用の公開鍵（updaterPubkey）も
  // 必須。公開鍵がないと配信元を検証できず、偽のアップデートを受け入れる危険があるため。
  it('rejects updaterEndpoints without updaterPubkey', () => {
    const result = runBrand(shellRoot, {
      brandId: 'acme-ai',
      logo: logoPath,
      updaterEndpoints: ['https://updates.acme.ai'],
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('updaterPubkey');
  });

  // R6-1: a scalar (non-array) updaterEndpoints must fail loudly instead
  // of being silently coerced to [], which would ship the brand with
  // in-app updates permanently disabled while brand-create exits 0.
  //
  // 日本語
  // R6-1: 配列でない（スカラー値の）updaterEndpoints は、黙って [] に変換されるのではなく、はっきり失敗しなければ
  // ならない。[] に変換されると、brand-create は exit 0 で終わるのに、アプリ内アップデートが恒久的に
  // 無効なブランドが出荷されてしまう。
  // 【補足】失敗した場合に tauri.conf.json が一切書き換えられていない（before と同一）ことも確認する。
  it('rejects non-array updaterEndpoints instead of coercing to []', () => {
    const confPath = join(shellRoot, 'src-tauri', 'tauri.conf.json');
    const scalars = [
      'https://updates.acme.ai/feed.json', // typo of the array shape（配列にし忘れた書き間違い）
      { url: 'https://updates.acme.ai/feed.json' },
      42,
      true,
    ];
    for (const updaterEndpoints of scalars) {
      const before = readFileSync(confPath, 'utf8');
      const result = runBrand(shellRoot, {
        brandId: 'acme-ai',
        logo: logoPath,
        updaterEndpoints,
      });
      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain('JSON array');
      expect(
        readFileSync(confPath, 'utf8'),
        `value=${JSON.stringify(updaterEndpoints)}`,
      ).toBe(before);
    }
  });

  // 【補足】逆方向の確認: updaterEndpoints を省略した場合や空配列の場合は正常に成功すること
  // （バリデーションが厳しすぎて正当な設定まで弾かないこと）。
  it('still accepts omitted or empty-array updaterEndpoints', () => {
    for (const extra of [{}, { updaterEndpoints: [] }]) {
      const root = makeShellRoot();
      tmpDirs.push(root);
      seedTauriCliStub(root);
      const logo = makeLogo(root);
      const result = runBrand(root, {
        brandId: 'acme-ai',
        logo,
        ...extra,
      });
      expect(result.status, result.stderr).toBe(0);
    }
  });

  // 【補足】公開鍵とセットで指定すれば、少なくとも公開鍵のバリデーションでは失敗しないこと。
  it('accepts updaterEndpoints when updaterPubkey is provided', () => {
    const result = runBrand(shellRoot, {
      brandId: 'acme-ai',
      logo: logoPath,
      updaterEndpoints: ['https://updates.acme.ai'],
      updaterPubkey: 'dGVzdHB1YmtleQ==',
    });
    // May fail later (e.g., tauri icon not installed) but must NOT fail
    // on the updaterPubkey validation.
    //
    // 日本語
    // 後の処理（例: tauri icon が未インストール）で失敗する可能性はあるが、
    // updaterPubkey のバリデーションで失敗してはならない。
    expect(result.stderr).not.toContain('updaterPubkey is missing');
  });

  // R3-4: Single-use guard bypass when appName === productName
  // R3-4: appName === productName のとき、1 回限り実行ガードがすり抜けられる
  // 【補足】brand-create.mjs は「productName が既定値から変わっているか」で既にブランド化済みかを判定し、
  // 2 回目の実行を防いでいる。appName を既定値と同じにされるとこのガードが働かず、2 回目の実行で
  // ブランド文字列が二重置換されるため、設定読み込み時点で拒否することを確認する。
  it('rejects appName equal to the pristine default "Qwen Code Desktop"', () => {
    const result = runBrand(shellRoot, {
      brandId: 'acme-ai',
      logo: logoPath,
      appName: 'Qwen Code Desktop',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Qwen Code Desktop');
    expect(result.stderr).toContain('re-run guard');
  });

  // 【補足】appName を明示しなくても、brandId から自動生成された appName が既定値と同じになる場合も拒否すること。
  it('rejects brandId that derives appName "Qwen Code Desktop"', () => {
    // brandId "qwen-code-desktop" → titleWords → "Qwen Code Desktop"
    // brandId "qwen-code-desktop" → titleWords（単語の先頭を大文字化） → "Qwen Code Desktop"
    const result = runBrand(shellRoot, {
      brandId: 'qwen-code-desktop',
      logo: logoPath,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Qwen Code Desktop');
  });

  // Hostile appName escaping: appName is a free-form override, and the
  // bootstrap.js patcher must not emit invalid JS for it. Previously only
  // single quotes were escaped, so a trailing backslash escaped the
  // literal's closing quote while brand-create still exited 0.
  //
  // 日本語
  // 悪意ある appName のエスケープ: appName は自由入力で上書きできる値であり、bootstrap.js を書き換える
  // 処理は、どんな値に対しても不正な JS を出力してはならない。以前はシングルクォートだけをエスケープして
  // いたため、末尾のバックスラッシュが文字列リテラルの閉じクォートをエスケープしてしまい、それでも
  // brand-create は exit 0 で終わっていた。
  // 【補足】生成後の bootstrap.js を `node --check`（構文チェックのみで実行しない）にかけて検証している。
  it('keeps generated bootstrap.js valid JS for hostile appName values', () => {
    const hostileNames = [
      "Bob's App\\", // trailing backslash (the reported trigger)（末尾のバックスラッシュ。報告された不具合の原因）
      'Line1\nLine2', // raw newline is invalid in a single-quoted literal（生の改行はシングルクォート文字列内では不正）
      'Say "hi"', // double quotes（ダブルクォート）
      'It\'s "quoted" \\ done', // quotes and backslashes combined（クォートとバックスラッシュの組み合わせ）
    ];
    for (const appName of hostileNames) {
      const root = makeShellRoot();
      tmpDirs.push(root);
      seedTauriCliStub(root);
      const logo = makeLogo(root);
      const bootstrapPath = join(root, 'bootstrap', 'bootstrap.js');
      writeFileSync(
        bootstrapPath,
        "const a = 'Starting Qwen Code';\nconst b = 'Restarting Qwen Code';\n",
      );
      const result = runBrand(root, {
        brandId: 'acme-ai',
        logo,
        appName,
      });
      expect(result.status, result.stderr).toBe(0);
      const check = spawnSync(process.execPath, ['--check', bootstrapPath], {
        encoding: 'utf8',
      });
      expect(check.status, check.stderr).toBe(0);
    }
  }, 60_000);

  // R5-1: appName is also spliced into bootstrap/index.html (<title>,
  // alt attribute, <h1>, <h2>), where it must be HTML-escaped so the
  // branded startup screen stays well-formed for free-form brand names.
  //
  // 日本語
  // R5-1: appName は bootstrap/index.html（<title>、alt 属性、<h1>、<h2>）にも埋め込まれる。
  // 自由入力のブランド名でも起動画面の HTML が正しい構造を保つよう、HTML エスケープしなければならない。
  // 【補足】期待されるエスケープ済み文字列（&lt; &gt; &quot;）が含まれ、エスケープされていない
  // 危険な断片（hostileFragment）が含まれないことを確認する。
  it('HTML-escapes hostile appName values in bootstrap/index.html', () => {
    const cases = [
      {
        appName: 'Acme <Corp>',
        expected: [
          '<title>Acme &lt;Corp&gt;</title>',
          'alt="Acme &lt;Corp&gt;"',
          '<h1>Acme &lt;Corp&gt;</h1>',
          '<h2 id="title">Starting Acme &lt;Corp&gt;</h2>',
        ],
        hostileFragment: '<Corp>',
      },
      {
        appName: 'Acme "Beta" <Desktop>',
        expected: [
          '<title>Acme &quot;Beta&quot; &lt;Desktop&gt;</title>',
          'alt="Acme &quot;Beta&quot; &lt;Desktop&gt;"',
          '<h1>Acme &quot;Beta&quot; &lt;Desktop&gt;</h1>',
          '<h2 id="title">Starting Acme &quot;Beta&quot; &lt;Desktop&gt;</h2>',
        ],
        hostileFragment: 'alt="Acme "Beta"',
      },
    ];
    for (const { appName, expected, hostileFragment } of cases) {
      const root = makeShellRoot();
      tmpDirs.push(root);
      seedTauriCliStub(root);
      const logo = makeLogo(root);
      const indexPath = join(root, 'bootstrap', 'index.html');
      writeFileSync(
        indexPath,
        '<!doctype html>\n<html>\n<head>\n<title>Qwen Code</title>\n' +
          '</head>\n<body>\n<img src="qwen-code-logo.svg" alt="Qwen Code">\n' +
          '<h1>Qwen Code</h1>\n<h2 id="title">Starting Qwen Code</h2>\n' +
          '</body>\n</html>\n',
      );
      const result = runBrand(root, {
        brandId: 'acme-ai',
        logo,
        appName,
      });
      expect(result.status, result.stderr).toBe(0);
      const html = readFileSync(indexPath, 'utf8');
      for (const snippet of expected) {
        expect(html, `appName=${appName}`).toContain(snippet);
      }
      expect(html, `appName=${appName}`).not.toContain(hostileFragment);
    }
  }, 60_000);

  // R5-8: the brand's validated updater config must not be silently
  // discarded when the target tauri.conf.json has no plugins.updater
  // section; fail closed with the config file left unmutated.
  //
  // 日本語
  // R5-8: 対象の tauri.conf.json に plugins.updater セクションが無い場合に、検証済みのブランドの
  // アップデーター設定が黙って捨てられてはならない。設定ファイルを書き換えないまま、
  // 安全側に倒して失敗（fail closed）させる。
  it('fails closed when the shell-root has no plugins.updater section', () => {
    const root = makeShellRoot({ withUpdater: false });
    tmpDirs.push(root);
    const logo = makeLogo(root);
    const confPath = join(root, 'src-tauri', 'tauri.conf.json');
    const before = readFileSync(confPath, 'utf8');
    const result = runBrand(root, {
      brandId: 'acme-ai',
      logo,
      updaterEndpoints: ['https://updates.acme.ai'],
      updaterPubkey: 'dGVzdHB1YmtleQ==',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('plugins.updater');
    expect(readFileSync(confPath, 'utf8')).toBe(before);
  }, 60_000);
});
