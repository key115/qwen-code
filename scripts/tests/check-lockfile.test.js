/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: scripts/check-lockfile.js の「Playwright パリティ（バージョン一致）」部分のテスト。
// ルート package.json の `playwright` と packages/web-shell の `@playwright/test` は、どちらも
// 画面キャプチャ用ハーネスが起動する chromium のリビジョンを決めるため、同じ厳密なバージョンに
// 固定（pin）しておく必要がある。範囲指定（^1.57.0 等）や pnpm-lock.yaml 内の食い違いがあると、
// 2 系統の Playwright がインストールされ、ハーネスが起動できないブラウザになってしまう。
// 各テストは実リポジトリのマニフェストと lockfile をコピーした fixture を少しだけ書き換え（perturb）、
// スクリプトがその食い違いを検出するかを確かめ、finally で元に戻す。
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = join(root, 'scripts', 'check-lockfile.js');

// The script derives the tree it inspects from its own location, with no
// injectable override, so the fixtures run a copy of it inside a throwaway
// tree. That tree sits under the repository's node_modules for two reasons: it
// is gitignored, so a crashed run cannot leave tracked residue, and Node
// resolves the script's `yaml` import by walking up into the real
// node_modules. Copying the real manifests and lockfiles in — rather than
// writing minimal ones — keeps the script's integrity section green, so the
// parity section is the only thing under test.
//
// 日本語
// スクリプトは検査対象のツリーを自身の場所から決め、外から差し替える手段が無い。そこで fixture は
// 使い捨てのツリーの中でスクリプトのコピーを実行する。そのツリーはリポジトリの node_modules 配下に
// 置く。理由は 2 つ: gitignore されているので、テストが途中で落ちても追跡対象のゴミが残らないこと、
// そして Node がスクリプトの `yaml` の import を、上位ディレクトリを辿って本物の node_modules から
// 解決できること。最小限のファイルを書くのではなく本物のマニフェストと lockfile をコピーするのは、
// スクリプトの整合性（integrity）セクションを緑に保ち、パリティセクションだけを検証対象にするため。
let fixtureRoot;

// 【補足】fixture にコピーするファイル（パリティ検査が読むマニフェストと lockfile）。
const FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'packages/web-shell/package.json',
];

// 【補足】fixture 内の各ファイルの元の内容を { 相対パス: 内容 } で読み取る（restore() で戻すため）。
function pristine() {
  return Object.fromEntries(
    FILES.map((rel) => [rel, readFileSync(join(fixtureRoot, rel), 'utf8')]),
  );
}

let saved;

// 【補足】fixture 内のスクリプトのコピーを実行し、終了コードと stdout+stderr の結合を返す。
function runCheck() {
  const result = spawnSync(
    process.execPath,
    [join(fixtureRoot, 'scripts', 'check-lockfile.js')],
    { cwd: fixtureRoot, encoding: 'utf8' },
  );
  return { status: result.status, out: result.stdout + result.stderr };
}

// The parity banner is what separates this section's verdict from the
// integrity section's, so every arm asserts on it rather than on the exit code
// alone.
//
// 日本語
// パリティ検査の見出し行が、このセクションの判定と整合性セクションの判定を分ける目印になる。
// そのため各テストは終了コードだけでなく、見出し以降の出力に対して検証する。
function parityLines(out) {
  return out.slice(out.indexOf('Checking Playwright parity...'));
}

function writeFixture(rel, contents) {
  writeFileSync(join(fixtureRoot, rel), contents);
}

// The pin under test, read from the real root manifest instead of repeated as
// a literal: a hardcoded version turns the next Playwright bump into a dozen
// fixture failures that all look like the check itself broke.
//
// 日本語
// 検証対象の固定バージョンは、リテラルで繰り返し書かず本物のルートマニフェストから読む。
// バージョンを直書きすると、次に Playwright を上げたとき十数件の fixture が一斉に失敗し、
// まるでチェック自体が壊れたかのように見えてしまう。
const PINNED = (() => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return pkg.devDependencies?.playwright ?? pkg.dependencies?.playwright;
})();

// `String.replace` no-ops on a miss, and an unperturbed fixture then asserts
// against the committed tree — loudly, but for the wrong reason. Every
// perturbation proves it landed.
//
// 日本語
// `String.replace` は一致しないと何もしない。書き換わらなかった fixture はコミット済みの
// ツリーに対して検証することになり、失敗はするが理由が間違っている。そこで、どの書き換えも
// 実際に適用されたことを確かめる（変わっていなければここで失敗させる）。
function replaced(text, from, to) {
  const patched = text.replace(from, to);
  expect(patched).not.toBe(text);
  return patched;
}

// A package's own dependencies are recorded only in the snapshots section, so
// these blocks are unique in the file; `replaced` proves each edit landed.
//
// 日本語
// パッケージ自身の依存は pnpm-lock.yaml の snapshots セクションにしか記録されないので、
// 以下のブロックはファイル内で一意。`replaced` が各編集の適用を保証する。
// 【補足】TEST_SNAPSHOT は「@playwright/test が依存する playwright のバージョン」、
// PLAYWRIGHT_SNAPSHOT は「playwright が依存する playwright-core のバージョン」を記録した部分。
const TEST_SNAPSHOT = `  '@playwright/test@${PINNED}':\n    dependencies:\n      playwright: ${PINNED}\n`;
const PLAYWRIGHT_SNAPSHOT = `  playwright@${PINNED}:\n    dependencies:\n      playwright-core: ${PINNED}\n`;

// 【補足】pnpm-lock.yaml の snapshots 部分の文字列を置換して書き戻す。
function perturbPnpmSnapshot(from, to) {
  const text = readFileSync(join(fixtureRoot, 'pnpm-lock.yaml'), 'utf8');
  writeFixture('pnpm-lock.yaml', replaced(text, from, to));
}

// Scoped to the web-shell importer block: the same specifier string appears
// under other importers, and a global replace would perturb the wrong one.
//
// 日本語
// 置換範囲を web-shell の importer ブロックに限定する。同じ指定子文字列は他の importer の下にも
// 現れるため、ファイル全体で置換すると別の箇所を書き換えてしまう。
// 【補足】field は 'specifier'（package.json に書かれた指定）か 'version'（実際に解決されたバージョン）。
function perturbPnpmWebShell(field, value) {
  const text = readFileSync(join(fixtureRoot, 'pnpm-lock.yaml'), 'utf8');
  const start = text.indexOf('  packages/web-shell:');
  expect(start).toBeGreaterThan(-1);
  const block = text.slice(start);
  const target = `      '@playwright/test':\n        specifier: ${PINNED}\n        version: ${PINNED}\n`;
  expect(block).toContain(target);
  const patched = block.replace(
    target,
    target.replace(`${field}: ${PINNED}`, `${field}: ${value}`),
  );
  writeFixture('pnpm-lock.yaml', text.slice(0, start) + patched);
}

// 【補足】全テストの前に一度だけ fixture を作り、元の内容を saved に保存する。
beforeAll(() => {
  fixtureRoot = mkdtempSync(join(root, 'node_modules', '.tmp-check-lockfile-'));
  mkdirSync(join(fixtureRoot, 'scripts'), { recursive: true });
  cpSync(script, join(fixtureRoot, 'scripts', 'check-lockfile.js'));
  for (const rel of FILES) {
    const from = join(root, rel);
    const to = join(fixtureRoot, rel);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to);
  }
  saved = pristine();
});

afterAll(() => {
  if (fixtureRoot) {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

// 【補足】各テストの finally で呼び、書き換えたファイルを元の内容に戻す（テスト間の干渉を防ぐ）。
function restore() {
  for (const [rel, contents] of Object.entries(saved)) {
    writeFixture(rel, contents);
  }
}

describe('check-lockfile Playwright parity', () => {
  // 【補足】基準: 何も書き換えないコミット済みのツリーなら合格すること。
  it('passes on the committed tree', () => {
    const { status, out } = runCheck();

    expect(parityLines(out)).toContain('Playwright parity check passed.');
    expect(status).toBe(0);
  });

  // 【補足】2 つのマニフェストが異なる厳密バージョンに固定されていたら不合格。
  it('rejects two manifests pinned to different exact versions', () => {
    try {
      writeFixture(
        'packages/web-shell/package.json',
        replaced(
          saved['packages/web-shell/package.json'],
          `"@playwright/test": "${PINNED}"`,
          '"@playwright/test": "1.62.0"',
        ),
      );

      const { status, out } = runCheck();

      expect(parityLines(out)).toContain('must declare the same version');
      expect(status).toBe(1);
    } finally {
      restore();
    }
  });

  it('rejects a range on either manifest', () => {
    try {
      // The state main was in before the pin: both sides equal as strings, but
      // a caret on both, which is exactly how the two trees came to resolve
      // apart in the first place.
      //
      // 日本語
      // 固定する前の main の状態: 文字列としては両者が等しいが、両方ともキャレット（^）付き。
      // まさにこれが原因で、2 つのツリーがそもそも別々のバージョンに解決されてしまった。
      writeFixture(
        'packages/web-shell/package.json',
        replaced(
          saved['packages/web-shell/package.json'],
          `"@playwright/test": "${PINNED}"`,
          '"@playwright/test": "^1.57.0"',
        ),
      );

      const { status, out } = runCheck();

      expect(parityLines(out)).toContain('expected an exact version');
      expect(status).toBe(1);
    } finally {
      restore();
    }
  });

  // 【補足】@playwright/test の下に別リビジョンの playwright がネストして解決されていたら不合格
  // （chromium のリビジョンが分裂する）。
  it('rejects a nested copy at a different revision', () => {
    try {
      perturbPnpmSnapshot(
        TEST_SNAPSHOT,
        TEST_SNAPSHOT.replace(`playwright: ${PINNED}`, 'playwright: 1.62.0'),
      );

      const { status, out } = runCheck();

      expect(parityLines(out)).toContain(
        `resolves playwright under @playwright/test@${PINNED} to 1.62.0, splitting the chromium revision`,
      );
      expect(status).toBe(1);
    } finally {
      restore();
    }
  });

  // 【補足】固定したパッケージの snapshot が lockfile に無ければ不合格。
  it('rejects a missing snapshot for a pinned package', () => {
    try {
      perturbPnpmSnapshot(
        TEST_SNAPSHOT,
        TEST_SNAPSHOT.replace(
          `  '@playwright/test@${PINNED}':`,
          `  '@playwright/test-missing@${PINNED}':`,
        ),
      );

      const { status, out } = runCheck();

      expect(parityLines(out)).toContain(
        `pnpm-lock.yaml has no snapshot for @playwright/test@${PINNED}`,
      );
      expect(status).toBe(1);
    } finally {
      restore();
    }
  });

  it('tolerates a peer suffix on the pinned revision', () => {
    try {
      // pnpm appends the peers it resolved to a version; the revision is the
      // part before them, so a suffix alone is not a split.
      //
      // 日本語
      // pnpm は解決した peer 依存をバージョンの後ろに付け足す（例: 1.x.y(fsevents@2.3.2)）。
      // リビジョンはその前の部分なので、接尾辞があるだけでは分裂ではない。
      perturbPnpmSnapshot(
        TEST_SNAPSHOT,
        TEST_SNAPSHOT.replace(
          `playwright: ${PINNED}`,
          `playwright: ${PINNED}(fsevents@2.3.2)`,
        ),
      );

      const { status, out } = runCheck();

      expect(parityLines(out)).toContain('Playwright parity check passed.');
      expect(status).toBe(0);
    } finally {
      restore();
    }
  });

  // 【補足】lockfile に記録された指定子（specifier）がマニフェストの更新に追従していなければ不合格。
  it('rejects a pnpm specifier that lags the manifest', () => {
    try {
      perturbPnpmWebShell('specifier', '^1.57.0');

      const { status, out } = runCheck();

      expect(parityLines(out)).toContain(
        'records @playwright/test in "packages/web-shell" as "^1.57.0"',
      );
      expect(status).toBe(1);
    } finally {
      restore();
    }
  });

  it('rejects a pnpm resolved version that lags the specifier', () => {
    try {
      // pnpm's --frozen-lockfile validates specifiers only, so this is the arm
      // that would otherwise install a different browser silently.
      //
      // 日本語
      // pnpm の --frozen-lockfile は指定子しか検証しない。だからこのケースがなければ、
      // 別のブラウザが黙ってインストールされてしまう。
      perturbPnpmWebShell('version', '1.62.0');

      const { status, out } = runCheck();

      expect(parityLines(out)).toContain(
        `resolves @playwright/test in "packages/web-shell" to 1.62.0 instead of ${PINNED}`,
      );
      expect(status).toBe(1);
    } finally {
      restore();
    }
  });

  // 【補足】web-shell の importer エントリ自体が lockfile に無い場合、値を決めている層
  // （pnpm-workspace.yaml の packages:）を名指しして案内すること。
  it('names the layer that decides the value when an importer entry is missing', () => {
    try {
      const text = readFileSync(join(fixtureRoot, 'pnpm-lock.yaml'), 'utf8');
      const start = text.indexOf('  packages/web-shell:');
      expect(start).toBeGreaterThan(-1);
      const block = text.slice(start);
      const target = `      '@playwright/test':\n        specifier: ${PINNED}\n        version: ${PINNED}\n`;
      expect(block).toContain(target);
      writeFixture(
        'pnpm-lock.yaml',
        text.slice(0, start) + block.replace(target, ''),
      );

      const { status, out } = runCheck();

      // "regenerate it" is a no-op for this arm — the importer list comes from
      // pnpm-workspace.yaml, so the message has to say so.
      //
      // 日本語
      // このケースでは「lockfile を再生成せよ」は何の解決にもならない——importer の一覧は
      // pnpm-workspace.yaml から来るので、メッセージでそう伝えなければならない。
      expect(parityLines(out)).toContain(
        'pnpm-lock.yaml has no @playwright/test entry for importer "packages/web-shell"',
      );
      expect(parityLines(out)).toContain(
        "importers come from pnpm-workspace.yaml's packages:",
      );
      expect(status).toBe(1);
    } finally {
      restore();
    }
  });

  it('applies the agreement check to a third manifest, not just the second', () => {
    try {
      // The list is documented as extensible, so extending it must buy the
      // coverage the first two rows get. A positional destructure of [0] and
      // [1] hands a third entry the exactness check while silently skipping
      // the agreement check — which is the divergence that matters here,
      // because the triage workflow resolves playwright from
      // terminal-capture's own directory.
      //
      // 日本語
      // 対象マニフェストの一覧は拡張可能と明記されているので、拡張したら最初の 2 行と同じ検査が
      // 効かなければならない。[0] と [1] を位置で分割代入する実装だと、3 つ目のエントリには
      // 厳密性の検査だけが掛かり、一致検査は黙って飛ばされる。ここで重要なのはまさにその食い違い。
      // トリアージ用ワークフローは terminal-capture 自身のディレクトリから playwright を解決するため。
      // 【補足】スクリプトのコピー自体を書き換えて 3 つ目のエントリを足し、finally で元のスクリプトに戻す。
      const thirdManifest = 'integration-tests/terminal-capture/package.json';
      mkdirSync(dirname(join(fixtureRoot, thirdManifest)), { recursive: true });
      writeFixture(
        thirdManifest,
        JSON.stringify(
          {
            name: '@qwen-code/terminal-capture',
            dependencies: { playwright: '1.62.0' },
          },
          null,
          2,
        ),
      );
      writeFixture(
        'scripts/check-lockfile.js',
        replaced(
          readFileSync(
            join(fixtureRoot, 'scripts', 'check-lockfile.js'),
            'utf8',
          ),
          "  { manifest: 'packages/web-shell/package.json', name: '@playwright/test' },",
          "  { manifest: 'packages/web-shell/package.json', name: '@playwright/test' },\n" +
            `  { manifest: '${thirdManifest}', name: 'playwright' },`,
        ),
      );

      const { out } = runCheck();

      expect(parityLines(out)).toContain(
        `playwright ${PINNED} (package.json) and playwright 1.62.0 (integration-tests/terminal-capture/package.json) must declare the same version`,
      );
    } finally {
      cpSync(script, join(fixtureRoot, 'scripts', 'check-lockfile.js'));
      rmSync(join(fixtureRoot, 'integration-tests'), {
        recursive: true,
        force: true,
      });
      restore();
    }
  });

  it('rejects a range on the pin entry itself', () => {
    try {
      // Every other arm perturbs the second manifest. The pin entry carries the
      // exactness check the whole invariant hangs from, and `pinEntry.exact ===
      // false` also skips the resolved-version block, so this is the only arm
      // that reaches either path from the first entry.
      //
      // 日本語
      // 他のケースはすべて 2 番目のマニフェストを書き換える。固定の基準となる最初のエントリには、
      // 不変条件全体の拠り所である厳密性の検査が掛かり、さらに `pinEntry.exact === false` だと
      // 解決済みバージョンの検査ブロックも飛ばされる。最初のエントリからどちらの経路にも到達するのは
      // このケースだけである。
      writeFixture(
        'package.json',
        replaced(
          saved['package.json'],
          `"playwright": "${PINNED}"`,
          `"playwright": "^${PINNED}"`,
        ),
      );

      const { status, out } = runCheck();

      expect(parityLines(out)).toContain(
        `package.json declares playwright as "^${PINNED}"; expected an exact version`,
      );
      expect(status).toBe(1);
    } finally {
      restore();
    }
  });

  it('rejects a nested copy in the other direction too', () => {
    try {
      // The nested candidates are derived from the manifest list, so the pair
      // is checked both ways: a playwright that depends on another
      // @playwright/test splits the chromium revision exactly as the reverse does.
      //
      // 日本語
      // ネストの候補はマニフェスト一覧から導出されるので、組は両方向で検査される。別の
      // @playwright/test に依存する playwright も、逆方向と全く同じように chromium のリビジョンを分裂させる。
      perturbPnpmSnapshot(
        PLAYWRIGHT_SNAPSHOT,
        PLAYWRIGHT_SNAPSHOT.replace(
          'dependencies:\n',
          "dependencies:\n      '@playwright/test': 1.62.0\n",
        ),
      );

      const { status, out } = runCheck();

      expect(parityLines(out)).toContain(
        `resolves @playwright/test under playwright@${PINNED} to 1.62.0`,
      );
      expect(status).toBe(1);
    } finally {
      restore();
    }
  });

  it('diagnoses a dropped declaration once, not three times', () => {
    try {
      // Every remedy the pnpm block offers — regenerate, check the importer is
      // listed, an overrides entry decides the value — presupposes a
      // declaration to compare against. Running them on an absent one
      // interpolated the string "null" as the manifest's spec and diagnosed the
      // same absence twice more.
      //
      // 日本語
      // pnpm ブロックが提示する対処法（再生成する、importer が一覧にあるか確認する、overrides が
      // 値を決めている）はどれも、比較対象となる宣言があることが前提。宣言が無いのにそれらを実行すると、
      // マニフェストの指定として文字列 "null" が埋め込まれ、同じ欠落をさらに 2 回診断していた。
      // 【補足】そのため「宣言が無い」というメッセージがちょうど 1 回だけ出ることを確認する。
      const manifest = JSON.parse(saved['package.json']);
      delete manifest.devDependencies.playwright;
      writeFixture('package.json', `${JSON.stringify(manifest, null, 2)}\n`);

      const { status, out } = runCheck();
      const parity = parityLines(out);

      expect(parity).toContain('package.json does not declare playwright');
      expect(parity.match(/does not declare playwright/g)).toHaveLength(1);
      expect(parity).not.toContain('declares "null"');
      expect(status).toBe(1);
    } finally {
      restore();
    }
  });
});
