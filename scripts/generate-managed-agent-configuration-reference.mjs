#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Writes the Managed Agent server's configuration reference, in English and
// Chinese, from three sources: the configuration metadata the server build
// writes for ManagedAgentProperties (names, types, the server's defaults),
// the packaged application.yml (environment variables and their defaults),
// and the descriptions kept in DESCRIPTIONS. --check fails when a setting has
// no description, a description names no setting, or either page differs
// from what this script writes.
//
// 日本語
// Managed Agent サーバーの設定リファレンス（英語版と中国語版）を、次の 3 つの情報源から書き出す:
//   - サーバーのビルドが ManagedAgentProperties について出力する設定メタデータ
//     （名前、型、サーバー側の既定値）
//   - パッケージ同梱の application.yml（環境変数とその既定値）
//   - DESCRIPTIONS（configuration-descriptions.json）に保持している説明文
// --check を付けると、説明のない設定がある、どの設定にも対応しない説明がある、あるいは
// いずれかのページがこのスクリプトの出力と異なる場合に失敗する。
//
// 【補足】このファイルの役割: managed-agent-server は Java（Spring Boot）製のサーバー。Spring Boot は
// ビルド時に @ConfigurationProperties クラスから spring-configuration-metadata.json を生成するので、
// それを「どんな設定があるか」の正として使い、docs/users/managed-agent-configuration-reference(.zh-CN).md
// を自動生成する。CI（.github/workflows/release-managed-agent-reference.yml）では --check で
// ドキュメントの更新漏れを検出する。テストは scripts/tests/generate-managed-agent-configuration-reference.test.mjs。

import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const SERVER = 'packages/managed-agent-server';
export const METADATA = `${SERVER}/server/target/classes/META-INF/spring-configuration-metadata.json`;
export const APPLICATION_YML = `${SERVER}/server/src/main/resources/application.yml`;
// Every module's main sources: a setting read through a placeholder may
// live in any of them.
// 日本語: 全モジュールのメインソースを走査対象にする。プレースホルダー（`${...}`）経由で読まれる
// 設定は、どのモジュールにあってもおかしくないため。
export const JAVA_SOURCES = SERVER;
export const DESCRIPTIONS = `${SERVER}/configuration-descriptions.json`;
export const PAGES = Object.freeze({
  en: 'docs/users/managed-agent-configuration-reference.md',
  zh: 'docs/users/managed-agent-configuration-reference.zh-CN.md',
});
const PREFIX = 'qwen.managed-agent';
// clean: an incremental build skips the metadata compile when the classes
// are newer than the sources, which keeps metadata older than the code.
// 日本語: clean を付ける理由: インクリメンタルビルドでは、クラスファイルがソースより新しいと
// メタデータのコンパイルが省略され、メタデータがコードより古いまま残ってしまうため。
const BUILD = `mvn -f ${SERVER}/pom.xml -DskipTests clean process-classes`;
const REGENERATE = `${BUILD} && node scripts/generate-managed-agent-configuration-reference.mjs`;

/**
 * The scalar settings of application.yml by dotted path, with quotes
 * removed. Only the block mappings the file uses are read; anything else is
 * refused, so a construct this reader does not know cannot be misread.
 *
 * 日本語
 * application.yml のスカラー設定を、ドット区切りパス → 値（引用符は除去）の Map として返す。
 * このファイルが実際に使っているブロック形式のマッピングだけを読み、それ以外は拒否する。
 * そうすることで、このリーダーが知らない構文を誤読することがない。
 * 【補足】汎用 YAML パーサー（依存ライブラリ）を使わず、行単位で「インデント幅」をスタック（keys）で
 * 管理して親キーを追跡する簡易実装。例:
 *   qwen:
 *     managed-agent:
 *       port: ${PORT:8080}
 * → "qwen.managed-agent.port" => "${PORT:8080}"
 */
export function parseApplicationYml(text) {
  const values = new Map();
  const keys = [];
  text.split('\n').forEach((line, index) => {
    if (line.trim() === '' || line.trim().startsWith('#')) {
      return;
    }
    const match = /^( *)([A-Za-z0-9_.-]+):(?: +(.*))?$/.exec(line);
    if (!match) {
      throw new Error(`application.yml:${index + 1}: unsupported YAML`);
    }
    const [, indent, key, raw] = match;
    while (keys.length > 0 && keys.at(-1).indent >= indent.length) {
      keys.pop();
    }
    keys.push({ indent: indent.length, key });
    if (raw !== undefined) {
      values.set(keys.map((each) => each.key).join('.'), scalar(raw, index));
    }
  });
  return values;
}

// 【補足】YAML のスカラー値 1 つを解釈する。単一引用符で囲まれた値は引用符を外し `''` を `'` に戻す。
// 二重引用符・フロー形式（[ {）・複数行（| >）・アンカー/エイリアス（& *）・タグ（!）は未対応として例外。
// それ以外は行末の ` # コメント` を除去して返す。
function scalar(raw, index) {
  if (raw.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(raw)) {
      throw new Error(`application.yml:${index + 1}: unsupported YAML`);
    }
    return raw.slice(1, -1).replaceAll("''", "'");
  }
  if (/^["[{|>&*!]/.test(raw)) {
    throw new Error(`application.yml:${index + 1}: unsupported YAML`);
  }
  return raw.replace(/ +#.*$/, '');
}

/**
 * `${NAME:default}` as { name, fallback }, where the fallback may itself be
 * a placeholder; undefined for a value that is not one placeholder.
 *
 * 日本語
 * Spring のプレースホルダー `${NAME:default}` を { name, fallback } に分解する。fallback 自体が
 * プレースホルダーのこともある。値全体が 1 つのプレースホルダーでなければ undefined。
 * 【補足】入れ子に対応するため、`${` で深さ +1、`}` で -1 しながら走査し、深さ 1 の最初の `:` を
 * 名前と既定値の区切りとみなす。途中で深さ 0 に戻ったら（`${A}${B}` のような連結）undefined。
 * 例: "${DB_URL:${FALLBACK_URL}}" → { name: 'DB_URL', fallback: '${FALLBACK_URL}' }
 */
export function parsePlaceholder(value) {
  if (!value.startsWith('${') || !value.endsWith('}')) {
    return undefined;
  }
  let depth = 0;
  let colon = -1;
  for (let index = 0; index < value.length; index += 1) {
    if (value.startsWith('${', index)) {
      depth += 1;
      index += 1;
    } else if (value[index] === '}') {
      depth -= 1;
      if (depth === 0 && index !== value.length - 1) {
        return undefined;
      }
    } else if (value[index] === ':' && depth === 1 && colon < 0) {
      colon = index;
    }
  }
  const name = value.slice(2, colon < 0 ? -1 : colon);
  return {
    name,
    fallback: colon < 0 ? undefined : value.slice(colon + 1, -1),
  };
}

/**
 * The settings read through `${qwen.managed-agent.…}` placeholders in the
 * main Java sources under `root` (each `src/main/java`, not tests), such as
 * scheduling delays, by name, with their defaults.
 *
 * 日本語
 * `root` 配下のメイン Java ソース（各 `src/main/java`、テストは除く）で、`${qwen.managed-agent.…}`
 * プレースホルダー経由で読まれている設定（スケジューリングの遅延時間など）を、名前と既定値の組で返す。
 * 【補足】@Value("${...}") や @Scheduled(fixedDelayString = "${...}") のように、
 * ConfigurationProperties クラスを経由しない設定はメタデータに出てこないため、ソースを正規表現で拾う。
 * 同じ設定名に異なる既定値が書かれていたら problems に記録する。
 */
export async function scanJavaPlaceholders(root) {
  const found = new Map();
  const problems = [];
  const pattern = /\$\{(qwen\.managed-agent\.[a-z0-9.-]+)(?::([^}"]*))?\}/g;
  for (const file of await javaFiles(root)) {
    const text = await readFile(file, 'utf8');
    for (const [, name, fallback] of text.matchAll(pattern)) {
      if (found.has(name) && found.get(name) !== fallback) {
        problems.push(
          `${name} has two defaults in the Java sources: ${found.get(name)} and ${fallback}`,
        );
      }
      found.set(name, fallback);
    }
  }
  return { placeholders: found, problems };
}

// 【補足】directory 以下を再帰的に走査し、パスに /src/main/java/ を含む .java ファイルを
// ソート済みで返す（ソートは出力を実行環境によらず安定させるため）。
async function javaFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await javaFiles(full)));
    } else if (
      entry.name.endsWith('.java') &&
      full.split(path.sep).join('/').includes('/src/main/java/')
    ) {
      files.push(full);
    }
  }
  return files.sort();
}

// 【補足】Java の型名 → ドキュメントに表示する型ラベル の対応表。
const TYPES = {
  boolean: ['java.lang.Boolean', 'boolean'],
  integer: [
    'java.lang.Integer',
    'int',
    'java.lang.Long',
    'long',
    'java.lang.Short',
  ],
  number: ['java.lang.Double', 'double', 'java.lang.Float'],
  duration: ['java.time.Duration'],
  size: ['org.springframework.util.unit.DataSize'],
  string: ['java.lang.String'],
  path: ['java.nio.file.Path'],
  list: ['java.util.List<java.lang.String>', 'java.util.Set<java.lang.String>'],
};

// 【補足】Java の型名を表示用ラベルに変換する。表に無い List/Set/Map は「YAML でのみ設定可能」な
// 型として扱い、それ以外はパッケージ名を除いた単純クラス名を返す（例: com.x.Mode → Mode）。
function typeOf(javaType) {
  for (const [label, types] of Object.entries(TYPES)) {
    if (types.includes(javaType)) {
      return label;
    }
  }
  if (/^java\.util\.(List|Set)</.test(javaType)) {
    return 'yaml-list';
  }
  if (/^java\.util\.Map</.test(javaType)) {
    return 'yaml-map';
  }
  return javaType.replace(/^.*[.$]/, '');
}

// 【補足】生成ページの言語別文言（英語 en / 簡体字中国語 zh）。出力される Markdown 本文なので文言は変更しない。
const WORDS = {
  en: {
    title: 'Managed Agent server configuration reference',
    columns: ['Property', 'Variable', 'Type', 'Default', 'Description'],
    other: 'Database and listener',
    otherIntro:
      'Spring settings the packaged `application.yml` maps to variables, and the listener port.',
    empty: '*(empty)*',
    none: '—',
    follows: (name) => `follows \`${name}\``,
    types: {
      boolean: 'boolean',
      integer: 'integer',
      number: 'number',
      duration: 'duration',
      size: 'size',
      string: 'string',
      path: 'path',
      list: 'list',
      'yaml-list': 'YAML list',
      'yaml-map': 'YAML map',
    },
    intro: [
      "Every setting of the Managed Agent control plane, `qwen-managed-agent-server`. The page is generated from the server build's configuration metadata, the packaged `application.yml` and `packages/managed-agent-server/configuration-descriptions.json`; edit that file, not this page, and regenerate:",
      '',
      '```bash',
      REGENERATE,
      '```',
      '',
      '- **Variable** is the environment variable the packaged `application.yml` maps to the property, which `server.env` sets. A property without one is set in `config/application.yml`, which the launchers load when it exists; see the [deployment guide](managed-agent-reference-deployment.md).',
      "- **Default** is what the packaged `application.yml` sets, or else the server's own default. *(empty)* is an empty value, *follows* names the property whose value is the default, and — means no value: the description says what applies then.",
      '- A **duration** is a number with a unit, such as `500ms`, `30s`, `10m`, `24h` or `30d`. Always write the unit: a bare number does not mean the same unit everywhere.',
      '- A **list** takes comma-separated values in a variable. A **YAML list** or **YAML map** can only be set in a configuration file.',
    ],
  },
  zh: {
    title: 'Managed Agent 服务端配置参考',
    columns: ['属性', '环境变量', '类型', '默认值', '说明'],
    other: '数据库与监听',
    otherIntro:
      '打包的 `application.yml` 映射到环境变量的 Spring 设置，以及监听端口。',
    empty: '*（空）*',
    none: '—',
    follows: (name) => `同 \`${name}\``,
    types: {
      boolean: '布尔',
      integer: '整数',
      number: '数值',
      duration: '时长',
      size: '大小',
      string: '字符串',
      path: '路径',
      list: '列表',
      'yaml-list': 'YAML 列表',
      'yaml-map': 'YAML 映射',
    },
    intro: [
      'Managed Agent 控制面 `qwen-managed-agent-server` 的全部设置。本页由服务端构建生成的配置元数据、打包的 `application.yml` 和 `packages/managed-agent-server/configuration-descriptions.json` 生成；请修改该文件而不是本页，然后重新生成：',
      '',
      '```bash',
      REGENERATE,
      '```',
      '',
      '- **环境变量**是打包的 `application.yml` 为该属性映射的环境变量，在 `server.env` 中设置。没有环境变量的属性写在 `config/application.yml` 中，该文件存在时启动脚本会加载它，见[部署指南](managed-agent-reference-deployment.zh-CN.md)。',
      '- **默认值**是打包的 `application.yml` 设置的值，没有时为服务端自身的默认值。*（空）* 表示空值，“同”指默认值取自所列属性的值，— 表示没有值，此时的行为见说明。',
      '- **时长**是带单位的数字，例如 `500ms`、`30s`、`10m`、`24h` 或 `30d`。请始终写上单位：不带单位的数字在不同属性中单位并不相同。',
      '- **列表**在环境变量中用逗号分隔。**YAML 列表**和 **YAML 映射**只能写在配置文件中。',
    ],
  },
};

/**
 * Both pages and what keeps them from being written: the settings come from
 * `metadata` (spring-configuration-metadata.json), `yml` (application.yml's
 * text), `placeholders` (from scanJavaPlaceholders) and `descriptions`.
 *
 * 日本語
 * 両言語のページと、それらを書き出せない理由（problems）を組み立てる。設定の情報源は
 * `metadata`（spring-configuration-metadata.json）、`yml`（application.yml の本文）、
 * `placeholders`（scanJavaPlaceholders の結果）、`descriptions` の 4 つ。
 *
 * 【補足】処理の流れ:
 *   1. メタデータのプロパティと Java のプレースホルダーから「サーバーが読む設定」一覧（settings）を作る
 *   2. application.yml の qwen.managed-agent.* でサーバーが読まないものは問題として記録。
 *      それ以外の接頭辞でプレースホルダーを使うもの（DB 接続など）は「その他」（other）に入れる
 *   3. 全設定に en/zh の説明・型があるか、余分な説明やグループ説明がないかを検査
 *   4. 問題が 1 つでもあればページを作らず problems だけ返す
 *   5. 問題がなければ、言語ごとに「その他」表 → グループ別の表 の順で Markdown を生成
 */
export function buildReference({ metadata, yml, placeholders, descriptions }) {
  const problems = [];
  const values = parseApplicationYml(yml);
  const groups = metadata.groups
    .map((group) => group.name)
    .filter((name) => name === PREFIX || name.startsWith(`${PREFIX}.`));
  const settings = new Map();
  for (const property of metadata.properties) {
    settings.set(property.name, {
      type: typeOf(property.type ?? ''),
      fallback: serverDefault(property.defaultValue),
    });
  }
  for (const [name, fallback] of placeholders) {
    if (!settings.has(name)) {
      settings.set(name, { fallback: serverDefault(fallback) });
    }
  }
  const other = new Set();
  for (const [name, value] of values) {
    if (name.startsWith(`${PREFIX}.`)) {
      if (!settings.has(name)) {
        problems.push(
          `${APPLICATION_YML} sets ${name}, which the server neither binds nor reads`,
        );
      }
    } else if (parsePlaceholder(value)) {
      other.add(name);
    }
  }
  const described = descriptions.properties ?? {};
  for (const [name, entry] of Object.entries(described)) {
    if (entry.variable !== undefined && !settings.has(name)) {
      other.add(name);
    }
  }
  const all = [...settings.keys(), ...other];
  for (const name of all) {
    const entry = described[name];
    for (const language of ['en', 'zh']) {
      const text = entry?.[language];
      if (typeof text !== 'string' || text.trim() === '') {
        problems.push(
          `${name} has no ${language} description in ${DESCRIPTIONS}`,
        );
      } else if (/[|\n]/.test(text)) {
        problems.push(
          `${name}'s ${language} description has a | or a line break`,
        );
      }
    }
    if (!settings.get(name)?.type && !entry?.type) {
      problems.push(`${name} needs a "type" in ${DESCRIPTIONS}`);
    }
  }
  for (const name of Object.keys(described)) {
    if (!all.includes(name)) {
      problems.push(`${DESCRIPTIONS} describes ${name}, which is no setting`);
    }
  }
  for (const group of groups) {
    for (const language of ['en', 'zh']) {
      if (!descriptions.groups?.[group]?.[language]) {
        problems.push(
          `group ${group} has no ${language} description in ${DESCRIPTIONS}`,
        );
      }
    }
  }
  for (const group of Object.keys(descriptions.groups ?? {})) {
    if (!groups.includes(group)) {
      problems.push(
        `${DESCRIPTIONS} describes group ${group}, which is no group`,
      );
    }
  }
  if (problems.length > 0) {
    return { problems };
  }

  // 【補足】表の 1 行（セル配列）を作る。既定値（fallback）の決め方の優先順位:
  //   descriptions の default 指定 → yml に無ければサーバー既定値 → yml の素の値
  //   → プレースホルダーの既定値（それ自体がプレースホルダーなら「〜に従う（follows）」表示）
  // 環境変数名は descriptions の variable 指定、なければ大文字のプレースホルダー名を使う。
  const row = (language, label, name) => {
    const words = WORDS[language];
    const entry = described[name];
    const raw = values.get(name);
    const placeholder = raw === undefined ? undefined : parsePlaceholder(raw);
    const variable =
      entry.variable ??
      (placeholder && /^[A-Z][A-Z0-9_]*$/.test(placeholder.name)
        ? placeholder.name
        : undefined);
    let fallback;
    if (entry.default !== undefined) {
      fallback = { value: entry.default };
    } else if (raw === undefined) {
      fallback = settings.get(name)?.fallback;
    } else if (!placeholder) {
      fallback = { value: raw };
    } else if (placeholder.fallback === undefined) {
      fallback = undefined;
    } else {
      const inner = parsePlaceholder(placeholder.fallback);
      fallback = inner
        ? { follows: inner.name }
        : { value: placeholder.fallback };
    }
    const type = entry.type ?? settings.get(name).type;
    return [
      code(label),
      variable ? code(variable) : words.none,
      words.types[type] ?? code(type),
      fallback === undefined
        ? words.none
        : fallback.follows
          ? words.follows(fallback.follows)
          : fallback.value === ''
            ? words.empty
            : code(fallback.value),
      entry[language],
    ];
  };
  const table = (language, rows) => {
    const words = WORDS[language];
    return [
      `| ${words.columns.join(' | ')} |`,
      `| ${words.columns.map(() => '---').join(' | ')} |`,
      ...rows.map((cells) => `| ${cells.join(' | ')} |`),
    ];
  };
  // 【補足】設定名が属するグループを決める。前方一致するグループのうち最も長い（最も具体的な）もの。
  const groupOf = (name) =>
    groups
      .filter((group) => name.startsWith(`${group}.`))
      .sort((left, right) => right.length - left.length)[0] ?? PREFIX;
  const ordered = [PREFIX, ...groups.filter((each) => each !== PREFIX).sort()];
  const pages = {};
  for (const language of ['en', 'zh']) {
    const words = WORDS[language];
    const lines = [
      `# ${words.title}`,
      '',
      `[English](${path.basename(PAGES.en)}) | [简体中文](${path.basename(PAGES.zh)})`,
      '',
      `<!-- Generated by scripts/generate-managed-agent-configuration-reference.mjs; edit ${DESCRIPTIONS} instead. -->`,
      '',
      ...words.intro,
      '',
      `## ${words.other}`,
      '',
      words.otherIntro,
      '',
      ...table(
        language,
        [...other].sort().map((name) => row(language, name, name)),
      ),
    ];
    for (const group of ordered) {
      const members = [...settings.keys()]
        .filter((name) => groupOf(name) === group)
        .sort();
      if (members.length === 0) {
        continue;
      }
      lines.push(
        '',
        `## \`${group}\``,
        '',
        descriptions.groups[group][language],
        '',
        ...table(
          language,
          members.map((name) =>
            row(language, name.slice(group.length + 1), name),
          ),
        ),
      );
    }
    pages[language] = `${lines.join('\n')}\n`;
  }
  return { problems, pages };
}

// 【補足】メタデータ上の既定値を { value: 文字列 } に正規化する（配列はカンマ区切り）。無ければ undefined。
function serverDefault(value) {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return { value: value.join(',') };
  }
  return { value: String(value) };
}

// 【補足】Markdown のインラインコードにする。表のセル区切り `|` はエスケープし、値にバッククォートを
// 含む場合は二重バッククォートで囲む。
function code(value) {
  const text = String(value).replaceAll('|', '\\|');
  const fence = text.includes('`') ? '``' : '`';
  return `${fence}${text}${fence}`;
}

// 【補足】CLI のエントリー。メタデータ（要 Maven ビルド）→ Java ソース走査 → buildReference() の順に実行し、
// 問題があれば例外。生成結果が既存ページと異なる場合、通常モードでは書き込み、--check モードでは
// 古いページとして列挙してエラーにする（CI でのドキュメント更新漏れ検出用）。
async function main() {
  const { values } = parseArgs({
    options: {
      check: { type: 'boolean', default: false },
      metadata: { type: 'string', default: METADATA },
    },
  });
  let metadata;
  try {
    metadata = JSON.parse(await readFile(values.metadata, 'utf8'));
  } catch (error) {
    throw new Error(
      `cannot read ${values.metadata} (${error.message}); build the server first: ${BUILD}`,
    );
  }
  const scanned = await scanJavaPlaceholders(JAVA_SOURCES);
  const result = buildReference({
    metadata,
    yml: await readFile(APPLICATION_YML, 'utf8'),
    placeholders: scanned.placeholders,
    descriptions: JSON.parse(await readFile(DESCRIPTIONS, 'utf8')),
  });
  const problems = [...scanned.problems, ...result.problems];
  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }
  const stale = [];
  for (const [language, page] of Object.entries(PAGES)) {
    const current = await readFile(page, 'utf8').catch(() => undefined);
    if (current === result.pages[language]) {
      continue;
    }
    if (values.check) {
      stale.push(page);
    } else {
      await writeFile(page, result.pages[language]);
      console.log(`Wrote ${page}`);
    }
  }
  if (stale.length > 0) {
    throw new Error(
      `${stale.join(' and ')} ${stale.length > 1 ? 'are' : 'is'} out of date; run: ${REGENERATE}`,
    );
  }
}

// 【補足】直接実行されたときだけ main() を動かす（テストからの import 時は動かさない）。
// エラー時は process.exitCode = 1 にして、出力を書き切ってから非 0 で終了させる。
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
