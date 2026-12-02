/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Regenerates the committed Managed /loop skill sidecars (description + body)
 * from the bundled SKILL.md. Run after editing SKILL.md (the parity test
 * reddens until you do):
 *
 *   npx tsx packages/core/src/skills/bundled/loop/regenerate-managed-loop-assets.ts
 *
 * The generated JSON sidecars live in managed-runtime/contracts and are copied
 * onto the Java classpath by the contracts module; the parity test pins them to
 * this generator's output byte for byte.
 *
 * 日本語
 * コミット済みの Managed /loop スキルのサイドカー（description + 本文）を、同梱の SKILL.md から
 * 再生成する。SKILL.md を編集したら実行すること（実行するまでパリティテストが失敗し続ける）:
 *
 *   npx tsx packages/core/src/skills/bundled/loop/regenerate-managed-loop-assets.ts
 *
 * 生成される JSON サイドカーは managed-runtime/contracts に置かれ、contracts モジュールによって
 * Java のクラスパスへコピーされる。パリティテストはそれらがこのジェネレーターの出力とバイト単位で
 * 一致することを固定している。
 *
 * 【補足】このファイルの役割: 開発者が手動で実行するスクリプト（実行時コードではない）。
 * import された時点でトップレベルのコードが走り、ファイルを書き出す（関数としては公開していない）。
 * 出力先: packages/core/src/managed-runtime/contracts/managed-loop-skill-{union,cron,wakeup}.json と
 * managed-loop-skill-bundled-body.json。組み立てロジックは managed-loop-skill.ts の buildManagedLoopSkill()。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildManagedLoopSkill,
  MANAGED_LOOP_PROFILES,
} from './managed-loop-skill.js';

// 【補足】ESM には CommonJS の __dirname がないため、import.meta.url（file:// URL）から
// このファイルのディレクトリを求める定番の書き方。
// 続く処理: SKILL.md を読み、先頭の BOM 除去と改行コードの正規化（CRLF/CR → LF）をしてから、
// `---` で囲まれた YAML フロントマターと本文に正規表現で分け、description 行の値を取り出す。
const here = dirname(fileURLToPath(import.meta.url));
const raw = readFileSync(join(here, 'SKILL.md'), 'utf8');
const normalized = raw
  .replace(/^/, '')
  .replace(/\r\n/g, '\n')
  .replace(/\r/g, '\n');
const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
if (!match) throw new Error('SKILL.md frontmatter not found');
const frontmatter = match[1];
const body = match[2];
const descLine = frontmatter
  .split('\n')
  .find((line) => line.startsWith('description:'));
if (!descLine) throw new Error('SKILL.md frontmatter has no description');
const description = descLine.slice('description:'.length).trim();

const contractsDir = join(here, '../../../managed-runtime/contracts');
// Derive the targets from the declared profile set so the producer cannot
// drift from MANAGED_LOOP_PROFILES: an added profile is generated here, and a
// removed one stops being written (the parity set assertion catches a sidecar
// left on disk). The filename convention is read by ASSETS in the parity test
// and by ManagedLoopSkill.java on the Java classpath.
// 日本語
// 出力対象は宣言済みのプロファイル集合から導出し、生成側が MANAGED_LOOP_PROFILES とずれないようにする:
// プロファイルを追加すればここで生成され、削除すれば書き出されなくなる（ディスクに残ったサイドカーは
// パリティテストの集合アサーションが検出する）。ファイル名の規則は、パリティテストの ASSETS と、
// Java クラスパス上の ManagedLoopSkill.java が読み取る。
for (const profile of MANAGED_LOOP_PROFILES) {
  const file = `managed-loop-skill-${profile}.json`;
  const skill = buildManagedLoopSkill(profile, body, description);
  const out = JSON.stringify(skill, null, 2) + '\n';
  writeFileSync(join(contractsDir, file), out);
  // eslint-disable-next-line no-console
  console.log(`${file}: ${Buffer.byteLength(out, 'utf8')} bytes`);
}

// The bundled body as the daemon publishes it, so admission can tell the Web
// Shell's bundled `loop` import apart from a user-authored `loop` and only
// replace the former. The producer trims (skill-manager.ts / parseSkillContent
// `body: body.trim()`), so the reference must be the trimmed wire value or the
// exact byte comparison never matches a real creation.
// 日本語
// デーモンが公開するのと同じ形の同梱本文。受け付け（admission）処理で、Web Shell が取り込んだ同梱の
// `loop` とユーザーが書いた `loop` を区別し、前者だけを置き換えられるようにする。生成側はトリムする
// （skill-manager.ts / parseSkillContent の `body: body.trim()`）ので、参照値もトリム後の送信値でないと、
// 厳密なバイト比較が実際の作成と一致しなくなる。
const bundledOut = JSON.stringify({ body: body.trim() }, null, 2) + '\n';
writeFileSync(
  join(contractsDir, 'managed-loop-skill-bundled-body.json'),
  bundledOut,
);
// eslint-disable-next-line no-console
console.log(
  `managed-loop-skill-bundled-body.json: ${Buffer.byteLength(bundledOut, 'utf8')} bytes`,
);
