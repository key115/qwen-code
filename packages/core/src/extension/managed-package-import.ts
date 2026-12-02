/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーがアップロードしたファイル（拡張機能アーカイブ / 単体 Skill アーカイブ /
// MCP 定義 JSON）を検証し、Managed 拡張パッケージ（managed-package.ts 参照）に変換する「インポート」処理。
// - parseManagedPackageImportMetadata(): アップロードに付随するメタデータ（種類・ターゲット・SHA-256）を検証。
// - inspectManagedPackageArchive(): アーカイブを展開して中身（Skill / MCP / 設定）の概要を返す（プレビュー用）。
// - prepareManagedPackageImport(): 入力を正規の拡張機能ディレクトリに組み立て、package.tar.gz を作る。
// 呼び出し元: packages/cli/src/serve/hosted-package-preparation.ts。
// アップロードされたファイルは信頼できない入力なので、ダイジェスト照合・サイズ上限・形式チェックを徹底している。

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { extractArchiveFile, extractFile } from './github.js';
import {
  managedSkillCatalogEntry,
  MANAGED_SKILL_BODY_MAX_BYTES,
} from './managed-skill-content.js';
import { parseSkillContent } from '../skills/skill-load.js';
import {
  compileManagedExtensionPackage,
  listManagedPackageFiles,
  MANAGED_PACKAGE_COMPILER_VERSION,
  MANAGED_PACKAGE_MAX_ARCHIVE_BYTES,
  ManagedPackageCompatibilityError,
  prepareManagedExtensionPackage,
  type ManagedPackageManifest,
  type ManagedPackageSkill,
  type ManagedPackageTarget,
} from './managed-package.js';
import {
  parseManagedMcpRecipe,
  type ManagedMcpRecipe,
} from './managed-mcp-recipe.js';

// 【補足】インポート要求のメタデータ。sourceKind は入力の種類（Skill 単体 / 拡張機能 / MCP 定義）、
// sourceDigest はアップロードファイルの SHA-256（16 進 64 文字）で、改ざんや取り違えの検出に使う。
export interface ManagedPackageImportMetadata {
  sourceKind: 'skill' | 'extension' | 'mcp';
  target: ManagedPackageTarget;
  sourceDigest: string;
  compilerVersion: 1;
  packageName?: string;
}

// 【補足】パッケージ検査結果（UI 等で確認表示するための要約）。files は最大 256 件で、
// それを超えた場合 truncated=true。mcpServers の redacted は秘密値を伏せたかどうか。
export interface ManagedPackageInspection {
  manifest: ManagedPackageManifest;
  fileCount: number;
  files: string[];
  truncated: boolean;
  skills: Array<{ name: string; description: string }>;
  mcpServers: Array<{
    name: string;
    recipe: ManagedMcpRecipe;
    redacted: boolean;
  }>;
  settings: Array<{ name: string; envVar: string; sensitive?: boolean }>;
}

// 【補足】パッケージ名・MCP サーバー名として許す識別子（英数字始まり、最大 128 文字）。
const identity = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
// 【補足】理由付きで ManagedPackageCompatibilityError を投げるショートカット（戻り値 never = 必ず throw）。
const invalid = (reason: string): never => {
  throw new ManagedPackageCompatibilityError([reason]);
};

// 【補足】プレーンオブジェクトであることを確認する検証ヘルパー。
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('invalid import object');
  return value as Record<string, unknown>;
}

// 【補足】未検証のメタデータを検証する。未知のキー、target のキー構成（arch と platform のみ）、
// 対応外の OS/arch/種類、コンパイラバージョン不一致、ダイジェスト形式、パッケージ名形式をすべて拒否する。
// 戻り値は structuredClone によるディープコピー（呼び出し側の元オブジェクトと切り離す）。
export function parseManagedPackageImportMetadata(
  value: unknown,
): ManagedPackageImportMetadata {
  const input = object(value);
  if (
    Object.keys(input).some(
      (key) =>
        ![
          'sourceKind',
          'target',
          'sourceDigest',
          'compilerVersion',
          'packageName',
        ].includes(key),
    )
  )
    invalid('unknown import field');
  const target = object(input['target']);
  if (
    Object.keys(target).sort().join(',') !== 'arch,platform' ||
    !['linux', 'darwin'].includes(String(target['platform'])) ||
    !['x64', 'arm64', 'any'].includes(String(target['arch'])) ||
    !['skill', 'extension', 'mcp'].includes(String(input['sourceKind'])) ||
    input['compilerVersion'] !== MANAGED_PACKAGE_COMPILER_VERSION ||
    typeof input['sourceDigest'] !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(input['sourceDigest']) ||
    (input['packageName'] !== undefined &&
      (typeof input['packageName'] !== 'string' ||
        !identity.test(input['packageName'])))
  ) {
    invalid('invalid import metadata');
  }
  return structuredClone(input) as unknown as ManagedPackageImportMetadata;
}

// 【補足】ファイルの SHA-256 を計算する。`for await ... of` で読み取りストリームのチャンクを順に処理するので、
// 大きなファイルでも全体をメモリに載せずに済む。
async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// 【補足】ファイル先頭のマジックナンバーで形式を判定し、適切な拡張子を付けて directory にコピーする。
// 0x1f 0x8b = gzip（.tar.gz として扱う）、0x50 0x4b（"PK"）= zip。それ以外は非対応。
// アップロードのファイル名を信用せず中身で判断し、展開関数（extractArchiveFile）が拡張子で形式を選べるようにする。
async function archiveCopy(file: string, directory: string): Promise<string> {
  const handle = await fs.open(file, 'r');
  const prefix = Buffer.alloc(4);
  try {
    await handle.read(prefix, 0, prefix.length, 0);
  } finally {
    await handle.close();
  }
  const extension =
    prefix[0] === 0x1f && prefix[1] === 0x8b
      ? '.tar.gz'
      : prefix[0] === 0x50 && prefix[1] === 0x4b
        ? '.zip'
        : invalid('unsupported archive format');
  const archive = path.join(directory, `source${extension}`);
  await fs.copyFile(file, archive);
  return archive;
}

// 【補足】展開済みディレクトリをコンパイル（プレースホルダー未解決）し、検査結果を作る。
// MCP の env / headers の値は、`${VAR}` または `Bearer ${VAR}` という「設定値の参照」だけならそのまま表示し、
// それ以外（直書きのトークン等の可能性がある値）は '[redacted]' に置き換えて redacted=true にする。
// 検査結果の JSON が 2 MiB を超える場合は拒否する。戻り値には完全な Skill 一覧も含む（standaloneSkill 用）。
async function inspectDirectory(root: string, target: ManagedPackageTarget) {
  const compiled = await compileManagedExtensionPackage(root, {
    target,
    resolveRecipes: false,
  });
  const files = await listManagedPackageFiles(root);
  const { contributions } = compiled;
  const inspection: ManagedPackageInspection = {
    manifest: compiled.manifest,
    fileCount: files.length,
    files: files.slice(0, 256),
    truncated: files.length > 256,
    skills: contributions.skills.map(({ name, description }) => ({
      name,
      description,
    })),
    mcpServers: Object.entries(contributions.mcpServers).map(
      ([name, value]) => {
        const recipe = parseManagedMcpRecipe(value, {
          allowPlaceholders: true,
        });
        let redacted = false;
        for (const field of ['env', 'headers'] as const) {
          const entries = recipe[field];
          if (entries)
            recipe[field] = Object.fromEntries(
              Object.entries(entries).map(([key, item]) => {
                if (/^(?:Bearer )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/u.test(item))
                  return [key, item];
                redacted = true;
                return [key, '[redacted]'];
              }),
            );
        }
        return { name, recipe, redacted };
      },
    ),
    settings: contributions.settings,
  };
  if (Buffer.byteLength(JSON.stringify(inspection)) > 2 * 1024 * 1024)
    invalid('package inspection exceeds its size limit');
  return { inspection, skills: contributions.skills };
}

// 【補足】アーカイブの検査結果だけを返す公開関数（内部の inspectArchive のラッパー）。
export async function inspectManagedPackageArchive(
  file: string,
  metadata: ManagedPackageImportMetadata,
  signal?: AbortSignal,
): Promise<ManagedPackageInspection> {
  return (await inspectArchive(file, metadata, signal)).inspection;
}

// 【補足】アーカイブのサイズとダイジェストをメタデータと照合してから、一時ディレクトリに展開して検査する。
// 一時ディレクトリは finally で必ず削除する。
async function inspectArchive(
  file: string,
  metadata: ManagedPackageImportMetadata,
  signal?: AbortSignal,
) {
  const temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-inspect-'),
  );
  try {
    if (
      (await fs.stat(file)).size > MANAGED_PACKAGE_MAX_ARCHIVE_BYTES ||
      (await digest(file)) !== metadata.sourceDigest
    ) {
      invalid('source digest or size mismatch');
    }
    const archive = await archiveCopy(file, temporary);
    const root = path.join(temporary, 'package');
    await fs.mkdir(root);
    await extractArchiveFile(archive, root, signal, {
      enforceResourceLimits: true,
    });
    return await inspectDirectory(root, metadata.target);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

// 【補足】単体 Skill インポート時に、Skill の名前・説明・ユーザー呼び出し可否・カタログ項目サイズを返す。
// 本文が空、または 512 KiB 超なら拒否する。
function standaloneSkillMetadata(skill: ManagedPackageSkill) {
  // MAS assigns every extension an ext_ prefixed UUID. Its value does not
  // affect UTF-8 or JSON escaping, including inside expanded instructions.
  //
  // 日本語
  // MAS はすべての拡張機能に ext_ で始まる UUID を割り当てる。その値は UTF-8 のバイト長や
  // JSON エスケープに影響しない（展開後の指示文の中でも同様）。
  // 【補足】そのため、実際の ID が未確定でも同じ長さのダミー ID でカタログ項目を組み立てれば、
  // 本文サイズやカタログ項目のバイト数（catalogEntryBytes）を正確に見積もれる。
  // MAS は Managed Agent Server（packages/managed-agent-server）を指すと考えられる【推測】。
  const entry = managedSkillCatalogEntry(
    skill,
    'ext_00000000-0000-0000-0000-000000000000',
  );
  if (!entry.body.trim()) invalid('Standalone Skill body is empty');
  if (Buffer.byteLength(entry.body) > MANAGED_SKILL_BODY_MAX_BYTES)
    invalid('Standalone Skill body exceeds its size limit');
  return {
    name: entry.name,
    description: entry.description,
    userInvocable: entry.user_invocable,
    catalogEntryBytes: Buffer.byteLength(JSON.stringify(entry)),
  };
}

// 【補足】アップロードファイルを Managed パッケージに変換する。処理の流れ:
// 1. メタデータを再検証し、ファイルが通常ファイル・サイズ上限内・ダイジェスト一致であることを確認。
// 2. 種類ごとに一時ディレクトリへ「拡張機能の形」を組み立てる:
//    - mcp: 64 KiB 以下の JSON（name / serverName / recipe / settings）を検証し、
//      qwen-extension.json に mcpServers として書き出す。
//    - extension: アーカイブをそのまま展開する。
//    - skill: 展開し、SKILL.md がちょうど 1 つあることを確認して、wrapper/skills/<Skill 名>/ に移し、
//      最小限の qwen-extension.json を持つ拡張機能として包む。
// 3. prepareManagedExtensionPackage() に 'snapshot' 型ソースとして渡し package.tar.gz を作る。
// 4. 出来たアーカイブを再検査（inspectArchive）し、コンパイラバージョンを確認して結果を返す。
export async function prepareManagedPackageImport(
  file: string,
  metadata: ManagedPackageImportMetadata,
  options: { destination: string; signal?: AbortSignal },
): Promise<{
  archivePath: string;
  packageDigest: string;
  manifest: ManagedPackageManifest;
  inspection: ManagedPackageInspection;
  standaloneSkill?: {
    name: string;
    description: string;
    userInvocable: boolean;
    catalogEntryBytes: number;
  };
  byteLength: number;
}> {
  parseManagedPackageImportMetadata(metadata);
  const temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-import-'),
  );
  try {
    const stat = await fs.stat(file);
    if (
      !stat.isFile() ||
      stat.size > MANAGED_PACKAGE_MAX_ARCHIVE_BYTES ||
      (await digest(file)) !== metadata.sourceDigest
    )
      invalid('source digest or size mismatch');
    const root = path.join(temporary, 'package');
    await fs.mkdir(root);
    let source = root;
    if (metadata.sourceKind === 'mcp') {
      if (stat.size > 64 * 1024) invalid('MCP input is too large');
      const input = object(
        JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(
            await fs.readFile(file),
          ),
        ),
      );
      if (
        Object.keys(input).some(
          (key) => !['name', 'serverName', 'recipe', 'settings'].includes(key),
        ) ||
        typeof input['name'] !== 'string' ||
        !identity.test(input['name']) ||
        typeof input['serverName'] !== 'string' ||
        !identity.test(input['serverName'])
      )
        invalid('invalid MCP document');
      const recipe = parseManagedMcpRecipe(input['recipe'], {
        allowPlaceholders: true,
      });
      const settings = input['settings'];
      if (settings !== undefined && !Array.isArray(settings))
        invalid('invalid MCP settings');
      // 【補足】MCP 定義の env / headers の値は、settings で宣言された環境変数の参照
      // （`${VAR}`、ヘッダーは `Bearer ${VAR}` も可）でなければならない。
      // 秘密値を MCP 定義に直書きさせず、ユーザー設定経由で注入させるための制約。
      const declared = new Set(
        ((settings ?? []) as unknown[]).map(
          (setting) => object(setting)['envVar'],
        ),
      );
      for (const field of ['env', 'headers'] as const) {
        for (const value of Object.values(recipe[field] ?? {})) {
          const reference = (
            field === 'headers'
              ? /^(?:Bearer )?\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/iu
              : /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u
          ).exec(value);
          if (!reference || !declared.has(reference[1]))
            invalid(
              'MCP environment and headers require declared settings placeholders',
            );
        }
      }
      // 【補足】URL 中のプレースホルダーもすべて宣言済み設定の参照である必要がある。
      // `${` の出現数と正しい形式の参照数を比べ、不正な `${` が混じっていないかも確認する。
      // その上でダミー値に置換した URL で再検証し、置換後に有効な URL になることを確かめる
      // （URL 全体が 1 つの参照なら https://placeholder.invalid を当てはめる）。
      const address = recipe.httpUrl ?? recipe.url;
      if (address) {
        const placeholder = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;
        const references = [...address.matchAll(placeholder)];
        if (
          address.split('${').length - 1 !== references.length ||
          references.some((reference) => !declared.has(reference[1]))
        )
          invalid('MCP addresses require declared settings placeholders');
        if (references.length > 0) {
          const hydrated =
            references.length === 1 && references[0][0] === address
              ? 'https://placeholder.invalid'
              : address.replace(placeholder, 'placeholder');
          try {
            parseManagedMcpRecipe({
              ...recipe,
              ...(recipe.httpUrl === undefined
                ? { url: hydrated }
                : { httpUrl: hydrated }),
            });
          } catch {
            invalid(
              'MCP addresses require declared settings placeholders and valid hydrated values',
            );
          }
        }
      }
      await fs.writeFile(
        path.join(root, 'qwen-extension.json'),
        JSON.stringify({
          name: metadata.packageName ?? input['name'],
          version: '1.0.0',
          mcpServers: { [input['serverName'] as string]: recipe },
          ...(input['settings'] === undefined
            ? {}
            : { settings: input['settings'] }),
        }),
        { mode: 0o644 },
      );
    } else {
      const archive = await archiveCopy(file, temporary);
      if (metadata.sourceKind === 'extension') {
        await extractArchiveFile(archive, root, options.signal, {
          enforceResourceLimits: true,
        });
      } else {
        await extractFile(archive, root, options.signal, {
          enforceResourceLimits: true,
        });
        // 【補足】SKILL.md がルート直下に無ければ、「ディレクトリが 1 つだけ」の場合に限りその中をルートとみなす
        // （my-skill/SKILL.md のように 1 階層包まれた zip を許容するため）。
        const entries = await fs.readdir(root, { withFileTypes: true });
        if (
          !entries.some((entry) => entry.name === 'SKILL.md' && entry.isFile())
        ) {
          if (entries.length !== 1 || !entries[0].isDirectory())
            invalid('Skill archive must contain one SKILL.md root');
          source = path.join(root, entries[0].name);
        }
        const skillFiles = await listManagedPackageFiles(source);
        if (
          skillFiles.filter(
            (file) => file === 'SKILL.md' || file.endsWith('/SKILL.md'),
          ).length !== 1
        )
          invalid(
            'Standalone Skill archives must contain exactly one SKILL.md',
          );
        const skillFile = path.join(source, 'SKILL.md');
        if ((await fs.stat(skillFile)).size > 1024 * 1024)
          invalid('Skill manifest exceeds its size limit');
        const skill = parseSkillContent(
          await fs.readFile(skillFile, 'utf8'),
          skillFile,
        );
        const wrapper = path.join(temporary, 'wrapper');
        await fs.mkdir(path.join(wrapper, 'skills'), { recursive: true });
        await fs.rename(source, path.join(wrapper, 'skills', skill.name));
        await fs.writeFile(
          path.join(wrapper, 'qwen-extension.json'),
          JSON.stringify({
            name: metadata.packageName ?? skill.name,
            version: '1.0.0',
          }),
          { mode: 0o644 },
        );
        source = wrapper;
      }
    }
    const prepared = await prepareManagedExtensionPackage(
      {
        type: 'snapshot',
        source,
        ref: metadata.sourceDigest,
      },
      {
        target: metadata.target,
        destination: options.destination,
        signal: options.signal,
      },
    );
    const { inspection, skills } = await inspectArchive(
      prepared.archivePath,
      {
        ...metadata,
        sourceKind: 'extension',
        sourceDigest: prepared.packageDigest,
      },
      options.signal,
    );
    // 【補足】生成パッケージのコンパイラバージョンが要求元の想定より新しければ拒否（互換性確保）。
    if (prepared.manifest.compilerVersion > metadata.compilerVersion)
      invalid('compiler version does not match package requirements');
    return {
      ...prepared,
      inspection,
      ...(metadata.sourceKind === 'skill'
        ? { standaloneSkill: standaloneSkillMetadata(skills[0]) }
        : {}),
      byteLength: (await fs.stat(prepared.archivePath)).size,
    };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
