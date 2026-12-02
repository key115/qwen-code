/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveEnvVarsInString } from '@qwen-code/qwen-code-core/envVarResolver';
import type {
  ModHostReads,
  ModSettingsLayer,
} from '@qwen-code/qwen-code-core/mods/types.js';
import type { LoadedSettings } from '../config/settings.js';
import { isCredentialName } from '../utils/credential-names.js';

// 【補足】このファイルの役割: Mod（ユーザーが入れた拡張）が `$.env.get` / `$.settings.read` で
// 環境変数や設定を読むときの「ホスト側の読み取り窓口」（core の ModHostReads インターフェースの実装）を作る。
// 最大の目的は、API キー等の認証情報（credential）を Mod から隠すこと（情報漏えい対策）。
// 隠す対象の判定:
// - 名前自体が認証情報らしい変数/設定キー（isCredentialName: `OPENAI_API_KEY`, `apiKey` など）
// - 設定中で「認証情報を持つ変数名」を指すキー（`envKey`, `apiKeyEnv` など）の値に書かれた変数
// - 認証情報フィールドに `$VAR` / `${VAR}` で参照されている変数、それを settings.env でコピーした変数
// - それらの変数の値（や設定読み込み時に展開された値）を部分文字列として含む任意の値
// 呼び出し元: packages/cli/src/services/mod-session.ts（ModSession 生成時に modHostReads(settings) を渡す）。
// ベストエフォートであり、設定から識別できない認証情報は読めてしまう場合がある（下の JSDoc 参照）。

type Json = Record<string, unknown>;
// 【補足】設定 JSON 内の位置を表すキーの列（例: ['mcpServers', 'github', 'env', 'TOKEN']）。
type Path = readonly string[];

// A shorter value would match ordinary text.
// これより短い値だと普通のテキストにも一致してしまう。
// 【補足】秘密の値を部分一致で探すとき、3 文字以下の値は誤検出が多すぎるので対象外にする。
const MIN_SECRET_LENGTH = 4;
// `envKey`, `credentialEnv`, `apiKeyEnv`: a key naming the variable that
// holds a credential.
// `envKey`、`credentialEnv`、`apiKeyEnv` のように、認証情報を保持する「変数の名前」を値に持つキー。
const NAMES_A_VARIABLE = /^envKey$|Env$/;
// Built-in channel fields that hold a credential under no credential name.
// 組み込みチャネル設定のうち、認証情報らしくない名前で認証情報を保持するフィールド。
const CHANNEL_CREDENTIALS = new Set([
  'encodingAESKey',
  'encryptKey',
  'webhookUrl',
]);

// A settings string as the resolver reads it: the literal text around each
// `$VAR` or `${VAR}` it would replace, and the variable each one names.
// 設定文字列を、環境変数リゾルバーが読むとおりに分解する。リゾルバーが置換する各 `$VAR` / `${VAR}` の
// 前後にあるリテラル文字列と、それぞれが指す変数名を返す。
// 【補足】仕組み: 環境変数マップの代わりに Proxy（プロパティアクセスを横取りできる JS の仕組み。
// Java の動的プロキシに近い）を渡し、参照された変数名を記録しつつ `\0番号\0` という目印に置換させる。
// その結果を目印で split すると、偶数番目がリテラル、奇数番目が変数の番号になる。
// 例: "Bearer ${TOKEN}-x" → { text: ['Bearer ', '-x'], names: ['TOKEN'] }
// 本物のリゾルバー（resolveEnvVarsInString）を使うので、構文解釈が実際の展開と必ず一致する。
function placeholders(value: string): { text: string[]; names: string[] } {
  const seen: string[] = [];
  const marked = resolveEnvVarsInString(
    value,
    new Proxy({} as Record<string, string>, {
      get: (_, name) => {
        if (typeof name !== 'string') return undefined;
        seen.push(name);
        return `\0${seen.length - 1}\0`;
      },
    }),
    { processEnvFallback: false },
  );
  const pieces = marked.split(/\0(\d+)\0/);
  return {
    text: pieces.filter((_, i) => i % 2 === 0),
    names: pieces.filter((_, i) => i % 2 === 1).map((i) => seen[Number(i)]!),
  };
}

// 【補足】文字列が参照している変数名の一覧だけを返す短縮形。
const references = (value: string) => placeholders(value).names;

// 【補足】任意の JSON 値を再帰的にたどり、すべての文字列値について (位置パス, 値) で visit を呼ぶ。
function eachString(
  value: unknown,
  visit: (path: Path, value: string) => void,
  path: Path = [],
): void {
  if (typeof value === 'string') visit(path, value);
  else if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value))
      eachString(item, visit, [...path, key]);
}

// An MCP server's environment and headers name their credentials freely.
// MCP サーバーの env と headers は、認証情報を任意の名前で持ちうる。
// 【補足】そのため `mcpServers.<名前>.env` / `.headers` は中身を確認せずオブジェクトごと除外する。
// `path.at(-1)` は配列の末尾要素（Java の list.get(list.size()-1) 相当）。
const isServerSecrets = (path: Path) =>
  path[0] === 'mcpServers' &&
  path.length >= 3 &&
  (path.at(-1) === 'env' || path.at(-1) === 'headers');

// 【補足】その位置の文字列が認証情報フィールドかを判定する:
// キー名が認証情報らしい / MCP サーバーの env・headers 配下 / channels.<名前>.<CHANNEL_CREDENTIALS のキー>。
const isCredentialField = (path: Path) =>
  isCredentialName(path.at(-1) ?? '') ||
  (path[0] === 'mcpServers' &&
    path.slice(2).some((key) => key === 'env' || key === 'headers')) ||
  (path[0] === 'channels' &&
    path.length === 3 &&
    CHANNEL_CREDENTIALS.has(path[2]!));

// The variables that hold a credential: by name, by a key that names them,
// by a credential field that references them, and by a `settings.env` entry
// that copies one of them.
// 認証情報を保持する変数を判定する。対象は、名前で判定できるもの、それを名指しするキーの値に
// 書かれたもの、認証情報フィールドが参照しているもの、そしてそれらの 1 つをコピーする
// `settings.env` のエントリ。
// 【補足】引数: original = 各スコープの展開前の設定（`$VAR` が残っている）、resolved = 展開後の設定。
// 最後の for ループは不動点計算: env の A が隠し変数 B を参照するなら A も隠す、を新たな追加が
// 無くなるまで繰り返す（A→B→C のような連鎖コピーにも対応）。戻り値は判定関数（大文字小文字は無視）。
function hiddenVariables(
  original: unknown[],
  resolved: unknown[],
): (name: string) => boolean {
  const names = new Set<string>();
  const addNamedVariable = (path: Path, value: string) => {
    if (NAMES_A_VARIABLE.test(path.at(-1) ?? '')) {
      names.add(value.toUpperCase());
      names.add(value.trim().toUpperCase());
    }
  };
  for (const source of resolved) eachString(source, addNamedVariable);
  for (const source of original)
    eachString(source, (path, value) => {
      addNamedVariable(path, value);
      if (isCredentialField(path))
        for (const name of references(value)) names.add(name.toUpperCase());
    });
  const hidden = (name: string) =>
    isCredentialName(name) || names.has(name.toUpperCase());
  for (let grew = true; grew; ) {
    grew = false;
    for (const source of original) {
      const env = (source as Json)['env'];
      if (!env || typeof env !== 'object') continue;
      for (const [name, value] of Object.entries(env))
        if (
          typeof value === 'string' &&
          !hidden(name) &&
          references(value).some(hidden)
        ) {
          names.add(name.toUpperCase());
          grew = true;
        }
    }
  }
  return hidden;
}

// 【補足】展開前のリテラル片 text と展開後の文字列 resolved から、各プレースホルダーが
// resolved のどの範囲 [start, end) に置き換わったかを推定する。
// 手順:
// 1) 先頭リテラル（prefix）と末尾リテラル（suffix）が resolved の両端に一致しなければ undefined。
// 2) 中間のリテラルを左から最も早い位置で探す（earliest）。
// 3) 右から最も遅い位置でも探す（latest）。
// 4) 両者が一致すれば区切りは一意。ずれていれば（例: 置換値の中に同じリテラル文字列が含まれる）
//    ambiguous=true とし、どちらの分割でも確実にそのプレースホルダーに属する重なり部分だけを範囲とする。
// 例: text=['a=', ';b=', ''], resolved='a=XYZ;b=123' → [{start:2,end:5}, {start:8,end:11}]
function resolvedSubstitutions(
  text: string[],
  resolved: string,
): Array<{ start: number; end: number; ambiguous: boolean }> | undefined {
  const prefix = text[0];
  const suffix = text.at(-1)!;
  const end = resolved.length - suffix.length;
  if (
    end < prefix.length ||
    !resolved.startsWith(prefix) ||
    !resolved.endsWith(suffix)
  )
    return undefined;

  const earliest = [0];
  let cursor = prefix.length;
  for (const literal of text.slice(1, -1)) {
    const offset = resolved.indexOf(literal, cursor);
    if (offset < 0 || offset + literal.length > end) return undefined;
    earliest.push(offset);
    cursor = offset + literal.length;
  }
  earliest.push(end);
  const latest = [...earliest];
  cursor = end;
  for (let i = latest.length - 2; i > 0; i--) {
    const literal = text[i];
    cursor = resolved.lastIndexOf(literal, cursor - literal.length);
    latest[i] = cursor;
  }
  // Every split assigns the overlap between these bounds to this placeholder.
  // どの分割の仕方でも、これらの境界の重なり部分はこのプレースホルダーに割り当てられる。
  return earliest.slice(0, -1).map((start, i) => ({
    start: latest[i] + text[i].length,
    end: earliest[i + 1],
    ambiguous: start !== latest[i] || earliest[i + 1] !== latest[i + 1],
  }));
}

// What each source put in place of a hidden variable as it loaded: the
// value then may differ from the variable's value now.
// 各設定ソースが読み込み時に隠し変数の代わりに埋め込んだ値を集める。読み込み時の値は、
// 現在の変数の値と異なっている可能性がある（だから現在の env だけでなくこちらも秘密として扱う）。
// 【補足】展開前（raw）と展開後（resolved）を同じ構造で再帰的に突き合わせ、隠し変数の置換範囲を
// secrets に追加する。位置が特定できない・曖昧なときは安全側に倒し、展開後の文字列全体を秘密とする。
// 変数が未設定でリゾルバーが `$NAME` / `${NAME}` をそのまま残した場合（unresolved）は、その目印を
// 秘密として扱わない。
function resolvedSecrets(
  raw: unknown,
  resolved: unknown,
  hidden: (name: string) => boolean,
  secrets: Set<string>,
): void {
  if (typeof raw === 'string' && typeof resolved === 'string') {
    if (raw === resolved) return;
    const { text, names } = placeholders(raw);
    if (!names.some(hidden)) return;
    const substitutions = resolvedSubstitutions(text, resolved);
    names.forEach((name, i) => {
      if (!hidden(name)) return;
      const value = substitutions?.[i];
      if (!value || value.ambiguous) secrets.add(resolved);
      if (!value || value.end <= value.start) return;
      const unresolved = [`$${name}`, `\${${name}}`].some((marker) => {
        const offset = resolved.lastIndexOf(marker, value.start);
        const end = offset + marker.length;
        return value.ambiguous
          ? offset >= 0 && end >= value.end
          : offset === value.start && end === value.end;
      });
      if (!unresolved) secrets.add(resolved.slice(value.start, value.end));
    });
  } else if (
    raw &&
    resolved &&
    typeof raw === 'object' &&
    typeof resolved === 'object'
  )
    for (const [key, item] of Object.entries(raw))
      resolvedSecrets(item, (resolved as Json)[key], hidden, secrets);
}

/**
 * What a Mod reads of the environment and the settings, with the
 * credentials this session's own settings and environment identify left
 * out. It is a best effort, decided from what is current: a credential the
 * settings do not identify, or one inherited from a process whose settings
 * differ, can stay readable.
 *
 * 日本語
 * Mod が読める環境変数と設定。ただし、このセッション自身の設定と環境から識別できる認証情報は
 * 除外する。これはその時点の状態から判断するベストエフォートであり、設定が識別していない
 * 認証情報や、設定の異なるプロセスから引き継いだ認証情報は読めたままになることがある。
 * 【補足】戻り値の env(name) / settings() は呼ばれるたびに rule() を計算し直すので、
 * 設定や環境変数がセッション中に変わっても最新の状態で判定される。
 */
export function modHostReads(
  settings: LoadedSettings,
  env: NodeJS.ProcessEnv = process.env,
): ModHostReads {
  // 【補足】信頼されていない（untrusted）フォルダのプロジェクト設定は適用されないので、判定にも含めない。
  const includeProject = settings.isTrusted && settings.workspaceSettingsActive;
  // 【補足】判定ルールを作る: hidden（隠すべき変数名か）と holdsSecret（値が秘密を含むか）。
  // 秘密の値の集合 = 隠し変数の現在の値 + 各スコープで読み込み時に展開された値（4 文字以上のみ）。
  const rule = () => {
    const scopes = [
      settings.systemDefaults,
      settings.user,
      ...(includeProject ? [settings.workspace] : []),
      settings.system,
    ];
    const hidden = hiddenVariables(
      scopes.map((scope) => scope.originalSettings),
      [settings.merged, ...scopes.map((scope) => scope.settings)],
    );
    const secrets = new Set<string>();
    for (const [name, value] of Object.entries(env))
      if (value && hidden(name)) secrets.add(value);
    for (const scope of scopes)
      resolvedSecrets(scope.originalSettings, scope.settings, hidden, secrets);
    const held = [...secrets].filter(
      (secret) => secret.length >= MIN_SECRET_LENGTH,
    );
    const holdsSecret = (value: string) =>
      held.some((secret) => value.includes(secret));
    return { hidden, holdsSecret };
  };

  // 【補足】JSON 値を再帰的にコピーしつつ、MCP サーバーの env/headers と drops が true の文字列を
  // 取り除く（配列なら要素ごと、オブジェクトならキーごと消す）。flatMap で「残すなら [値]、
  // 消すなら []」を返して平坦化するのは、filter と map を同時に行う JS の定番イディオム。
  const withoutCredentials = (
    value: unknown,
    drops: (path: Path, value: string) => boolean,
    path: Path = [],
  ): unknown => {
    const kept = (item: unknown, at: Path) =>
      isServerSecrets(at) || (typeof item === 'string' && drops(at, item))
        ? []
        : [withoutCredentials(item, drops, at)];
    if (Array.isArray(value))
      return value.flatMap((item, i) => kept(item, [...path, String(i)]));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) =>
        kept(item, [...path, key]).map((clean) => [key, clean]),
      ),
    );
  };

  // 【補足】env(name): 隠し変数、または値に秘密を含む変数は undefined（未設定と区別がつかない）を返す。
  // settings(): 認証情報フィールド・隠し変数の settings.env エントリ・秘密を含む文字列を除いた、
  // スコープ別の設定（layers）とマージ結果（merged）を返す。
  return {
    env: (name) => {
      const value = env[name];
      if (typeof value !== 'string') return undefined;
      const { hidden, holdsSecret } = rule();
      return hidden(name) || holdsSecret(value) ? undefined : value;
    },
    settings: () => {
      const { hidden, holdsSecret } = rule();
      const drops = (path: Path, value: string) =>
        isCredentialField(path) ||
        (path.length === 2 && path[0] === 'env' && hidden(path[1]!)) ||
        holdsSecret(value);
      const clean = (value: unknown) =>
        withoutCredentials(value, drops) as Json;
      // System defaults name no source a Mod reads; they still count in
      // the merge. An untrusted folder's settings do not apply.
      // システム既定値（system defaults）は Mod が読む出所としては名前を持たないが、マージ結果には
      // 含まれる。信頼されていないフォルダの設定は適用されない。
      // 【補足】空のレイヤーは除外し、優先度の低い順（user → project → policy）に並べる。
      const layers: ModSettingsLayer[] = [
        { source: 'user' as const, settings: settings.user.settings },
        ...(includeProject
          ? [
              {
                source: 'project' as const,
                settings: settings.workspace.settings,
              },
            ]
          : []),
        { source: 'policy' as const, settings: settings.system.settings },
      ]
        .filter((layer) => Object.keys(layer.settings).length)
        .map((layer) => ({ ...layer, settings: clean(layer.settings) }));
      return { layers, merged: clean(settings.merged) };
    },
  };
}
