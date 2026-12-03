/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割:
// PowerShell のコマンド（powerShellParser.ts でパース済みの ParsedPowerShellCommand）が
// 読み取り専用かを判定する。Bash 側の shellCommandValidation.ts に相当する PowerShell 版。
// - 呼び出し元: powerShellPermissions.ts（validateReadOnlyPowerShellCommand で読み取り専用判定、
//   powerShellNativeSafetyIssue で Windows ネイティブコマンド特有の危険を検出）。
// - cmdlet（Get-ChildItem など「動詞-名詞」形式）は READ_ONLY_COMMANDS の許可パラメータ一覧で、
//   ネイティブコマンド（ipconfig, netstat など）は許可フラグ一覧で、git / docker は Bash 側の
//   フラグ検証（ALLOWLIST_INDEX / validateFlags）を再利用して判定する。
// - 注意: command.args[i] に対応する要素は command.elements[i + 1]（elements[0] はコマンド名）。
//   staticValue は静的に確定した値（変数等を含まない場合のみ存在）。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { getPlatform } from '../../utils/platform.js';
import {
  normalizePowerShellFlag as normalizeFlag,
  type ParsedPowerShellCommand,
} from './powerShellParser.js';
import { ALLOWLIST_INDEX } from './shellReadOnlyCommandConfigs.js';
import { validateFlags as validateNativeFlags } from './shellCommandValidation.js';

// 【補足】前後を囲む同種のクォート（'...' または "..."）を 1 組だけ外す。
function stripQuotes(value: string): string {
  return value.trim().replace(/^(['"])(.*)\1$/su, '$2');
}

type ReadOnlySpec = readonly string[];

// 【補足】読み取り専用として許可するコマンド（小文字）→ 許可するパラメータ名の一覧。
// cmdlet（名前に `-` を含む）は PowerShell のパラメータ名（-Path 等）、
// ネイティブコマンド（ipconfig 等）は `/all` や `-a` のようなフラグ名を表す。
// ここに無いパラメータが 1 つでもあれば読み取り専用とは判定しない（例: Get-Content は許可するが Set-Content は無い）。
const READ_ONLY_COMMANDS: Readonly<Record<string, ReadOnlySpec>> = {
  'get-childitem': [
    'Path',
    'LiteralPath',
    'Filter',
    'Include',
    'Exclude',
    'Recurse',
    'Depth',
    'Name',
    'Force',
    'Attributes',
    'Directory',
    'File',
    'Hidden',
    'ReadOnly',
    'System',
  ],
  'get-content': [
    'Path',
    'LiteralPath',
    'TotalCount',
    'Head',
    'Tail',
    'Raw',
    'Encoding',
    'Delimiter',
    'ReadCount',
  ],
  'get-item': ['Path', 'LiteralPath', 'Force', 'Stream'],
  'get-itemproperty': ['Path', 'LiteralPath', 'Name'],
  'test-path': [
    'Path',
    'LiteralPath',
    'PathType',
    'Filter',
    'Include',
    'Exclude',
    'IsValid',
    'NewerThan',
    'OlderThan',
  ],
  'resolve-path': ['Path', 'LiteralPath', 'Relative'],
  'get-filehash': ['Path', 'LiteralPath', 'Algorithm', 'InputStream'],
  'get-acl': ['Path', 'LiteralPath', 'Audit', 'Filter', 'Include', 'Exclude'],
  'set-location': ['Path', 'LiteralPath', 'PassThru', 'StackName'],
  'push-location': ['Path', 'LiteralPath', 'PassThru', 'StackName'],
  'pop-location': ['PassThru', 'StackName'],
  'select-string': [
    'Path',
    'LiteralPath',
    'Pattern',
    'InputObject',
    'SimpleMatch',
    'CaseSensitive',
    'Quiet',
    'List',
    'NotMatch',
    'AllMatches',
    'Encoding',
    'Context',
    'Raw',
    'NoEmphasis',
  ],
  'convertto-json': [
    'InputObject',
    'Depth',
    'Compress',
    'EnumsAsStrings',
    'AsArray',
  ],
  'convertfrom-json': ['InputObject', 'Depth', 'AsHashtable', 'NoEnumerate'],
  'convertto-csv': [
    'InputObject',
    'Delimiter',
    'NoTypeInformation',
    'NoHeader',
    'UseQuotes',
  ],
  'convertfrom-csv': ['InputObject', 'Delimiter', 'Header', 'UseCulture'],
  'convertto-xml': ['InputObject', 'Depth', 'As', 'NoTypeInformation'],
  'convertto-html': [
    'InputObject',
    'Property',
    'Head',
    'Title',
    'Body',
    'Pre',
    'Post',
    'As',
    'Fragment',
  ],
  'format-hex': [
    'Path',
    'LiteralPath',
    'InputObject',
    'Encoding',
    'Count',
    'Offset',
  ],
  'get-member': [
    'InputObject',
    'MemberType',
    'Name',
    'Static',
    'View',
    'Force',
  ],
  'get-unique': ['InputObject', 'AsString', 'CaseInsensitive', 'OnType'],
  'compare-object': [
    'ReferenceObject',
    'DifferenceObject',
    'Property',
    'SyncWindow',
    'CaseSensitive',
    'Culture',
    'ExcludeDifferent',
    'IncludeEqual',
    'PassThru',
  ],
  'join-string': [
    'InputObject',
    'Property',
    'Separator',
    'SingleQuote',
    'DoubleQuote',
    'FormatString',
  ],
  'get-random': [
    'InputObject',
    'Minimum',
    'Maximum',
    'Count',
    'SetSeed',
    'Shuffle',
  ],
  'convert-path': ['Path', 'LiteralPath'],
  'join-path': ['Path', 'ChildPath', 'AdditionalChildPath'],
  'split-path': [
    'Path',
    'LiteralPath',
    'Qualifier',
    'NoQualifier',
    'Parent',
    'Leaf',
    'LeafBase',
    'Extension',
    'IsAbsolute',
  ],
  'get-itempropertyvalue': ['Path', 'LiteralPath', 'Name'],
  'get-psprovider': ['PSProvider'],
  'get-computerinfo': ['Property'],
  'get-host': [],
  'get-date': ['Date', 'Format', 'UFormat', 'DisplayHint', 'AsUTC'],
  'get-location': ['PSProvider', 'PSDrive', 'Stack', 'StackName'],
  'get-psdrive': ['Name', 'PSProvider', 'Scope'],
  'get-module': [
    'Name',
    'ListAvailable',
    'All',
    'FullyQualifiedName',
    'PSEdition',
  ],
  'get-alias': ['Name', 'Definition', 'Scope', 'Exclude'],
  'get-history': ['Id', 'Count'],
  'get-culture': ['Name', 'NoUserOverrides', 'ListAvailable'],
  'get-uiculture': [],
  'get-timezone': ['Name', 'Id', 'ListAvailable'],
  'get-uptime': ['Since'],
  'write-output': ['InputObject', 'NoEnumerate'],
  'write-host': [
    'Object',
    'NoNewline',
    'Separator',
    'ForegroundColor',
    'BackgroundColor',
  ],
  'start-sleep': ['Seconds', 'Milliseconds', 'Duration'],
  'format-table': [
    'AutoSize',
    'RepeatHeader',
    'HideTableHeaders',
    'Wrap',
    'Property',
    'GroupBy',
    'View',
    'ShowError',
    'DisplayError',
    'Force',
    'Expand',
    'InputObject',
  ],
  'format-list': [
    'Property',
    'GroupBy',
    'View',
    'ShowError',
    'DisplayError',
    'Force',
    'Expand',
    'InputObject',
  ],
  'format-wide': [
    'Property',
    'AutoSize',
    'Column',
    'GroupBy',
    'View',
    'ShowError',
    'DisplayError',
    'Force',
    'Expand',
    'InputObject',
  ],
  'format-custom': [
    'Property',
    'Depth',
    'GroupBy',
    'View',
    'ShowError',
    'DisplayError',
    'Force',
    'Expand',
    'InputObject',
  ],
  'measure-object': [
    'InputObject',
    'Property',
    'StandardDeviation',
    'Sum',
    'AllStats',
    'Average',
    'Maximum',
    'Minimum',
    'Line',
    'Word',
    'Character',
    'IgnoreWhiteSpace',
  ],
  'select-object': [
    'InputObject',
    'Property',
    'ExcludeProperty',
    'ExpandProperty',
    'Unique',
    'CaseInsensitive',
    'Last',
    'First',
    'Skip',
    'SkipLast',
    'Wait',
    'Index',
    'SkipIndex',
  ],
  'sort-object': [
    'Stable',
    'Descending',
    'Unique',
    'Top',
    'Bottom',
    'InputObject',
    'Property',
    'Culture',
    'CaseSensitive',
  ],
  'group-object': [
    'NoElement',
    'AsHashTable',
    'AsString',
    'InputObject',
    'Property',
    'Culture',
    'CaseSensitive',
  ],
  'where-object': [
    'InputObject',
    'Property',
    'Value',
    'EQ',
    'CEQ',
    'NE',
    'CNE',
    'GT',
    'CGT',
    'LT',
    'CLT',
    'GE',
    'CGE',
    'LE',
    'CLE',
    'Like',
    'CLike',
    'NotLike',
    'CNotLike',
    'Match',
    'CMatch',
    'NotMatch',
    'CNotMatch',
    'Contains',
    'CContains',
    'NotContains',
    'CNotContains',
    'In',
    'CIn',
    'NotIn',
    'CNotIn',
    'Is',
    'IsNot',
    'Not',
  ],
  'out-string': ['Stream', 'Width', 'NoNewline', 'InputObject'],
  'out-host': ['Paging', 'InputObject'],
  'out-null': ['InputObject'],
  'get-netadapter': [
    'Name',
    'InterfaceDescription',
    'InterfaceIndex',
    'Physical',
  ],
  'get-netipaddress': [
    'InterfaceIndex',
    'InterfaceAlias',
    'AddressFamily',
    'Type',
  ],
  'get-netroute': [
    'InterfaceIndex',
    'InterfaceAlias',
    'AddressFamily',
    'DestinationPrefix',
  ],
  'get-dnsclient': ['InterfaceIndex', 'InterfaceAlias'],
  'get-winevent': [
    'LogName',
    'ListLog',
    'ListProvider',
    'ProviderName',
    'Path',
    'MaxEvents',
    'FilterXPath',
    'Force',
    'Oldest',
  ],
  ipconfig: ['all', 'allcompartments'],
  netstat: ['a', 'b', 'e', 'f', 'n', 'o', 'p', 'q', 'r', 's', 't', 'x', 'y'],
  systeminfo: ['FO', 'NH'],
  tasklist: ['M', 'SVC', 'V', 'FI', 'FO', 'NH'],
  'where.exe': ['R', 'Q', 'F', 'T'],
  hostname: ['a', 'd', 'f', 'i', 'I', 's', 'y', 'A'],
  whoami: ['user', 'groups', 'claims', 'priv', 'logonid', 'all', 'fo', 'nh'],
  ver: [],
  arp: ['a', 'g', 'v', 'n'],
  getmac: ['FO', 'NH', 'V'],
  tree: ['F', 'A', 'Q', 'L'],
  findstr: [
    'B',
    'E',
    'L',
    'R',
    'S',
    'I',
    'X',
    'V',
    'N',
    'M',
    'O',
    'P',
    'C',
    'G',
    'D',
    'A',
  ],
};

// 【補足】位置引数（フラグ以外の引数）や `/flag:value` 形式の値を許さないネイティブコマンド。
// 例: `hostname newname` はホスト名の変更になりうるため拒否する。
const NATIVE_COMMANDS_WITHOUT_POSITIONAL_ARGS = new Set([
  'hostname',
  'whoami',
  'ver',
  'arp',
  'ipconfig',
]);
// 【補足】PowerShell はパラメータ名を一意に決まる範囲で省略できる（-Rec → -Recurse）。
// 完全一致、または前方一致する候補がちょうど 1 つの場合だけ許可する（大文字小文字は区別しない）。
function isAllowedFlag(flag: string, spec: ReadOnlySpec): boolean {
  const normalized = flag.toLowerCase();
  if (spec.some((candidate) => candidate.toLowerCase() === normalized))
    return true;
  const matches = spec.filter((candidate) =>
    candidate.toLowerCase().startsWith(normalized),
  );
  return matches.length === 1;
}

// 【補足】cmdlet の全引数のうち、パラメータ（-Name 形式）がすべて許可リストにあるかを確認する。
// 位置引数（パラメータでないもの）は normalizeFlag が null を返すので検査対象外。
function validateFlags(
  command: ParsedPowerShellCommand,
  spec: ReadOnlySpec,
): boolean {
  for (const argument of command.args) {
    const flag = normalizeFlag(argument);
    if (flag && !isAllowedFlag(flag, spec)) return false;
  }
  return true;
}

// 【補足】git コマンドを Bash 側の ALLOWLIST_INDEX（git log / git status 等の定義）で判定する。
function validateGit(command: ParsedPowerShellCommand): boolean {
  // Reuse argv-based specs, never parse PowerShell source as Bash.
  // argv（引数配列）ベースの定義を再利用する。PowerShell のソースを Bash としてパースすることは決してしない。
  // 【補足】クォートや変数の規則が違うため、Bash として解析すると誤判定（すり抜け）の原因になる。
  const args = command.args.map(
    (raw, index) =>
      command.elements[index + 1]?.staticValue ?? stripQuotes(raw),
  );
  const tokens = ['git', ...args];
  const candidate = ALLOWLIST_INDEX.get('git')?.find(({ keyTokens }) =>
    keyTokens.every((token, index) => tokens[index] === token),
  );
  if (!candidate) return false;
  const { config, keyTokens } = candidate;
  return (
    validateNativeFlags(tokens, keyTokens.length, config, {
      commandName: keyTokens.join(' '),
    }) &&
    !config.additionalIsDangerousCallback?.(
      command.text,
      tokens.slice(keyTokens.length),
    )
  );
}

// 【補足】読み取り専用として許可する docker サブコマンドと、その許可フラグ・引数の種類。
const dockerFlags: Record<
  string,
  Record<string, 'none' | 'string' | 'number'>
> = {
  ps: {
    '--all': 'none',
    '-a': 'none',
    '--filter': 'string',
    '-f': 'string',
    '--format': 'string',
    '--last': 'number',
    '-n': 'number',
    '--latest': 'none',
    '-l': 'none',
    '--no-trunc': 'none',
    '--quiet': 'none',
    '-q': 'none',
    '--size': 'none',
    '-s': 'none',
  },
  images: {
    '--all': 'none',
    '-a': 'none',
    '--digests': 'none',
    '--filter': 'string',
    '-f': 'string',
    '--format': 'string',
    '--no-trunc': 'none',
    '--quiet': 'none',
    '-q': 'none',
  },
  inspect: {
    '--format': 'string',
    '-f': 'string',
    '--size': 'none',
    '-s': 'none',
    '--type': 'string',
  },
  logs: {
    '--details': 'none',
    '--follow': 'none',
    '-f': 'none',
    '--since': 'string',
    '--until': 'string',
    '--tail': 'string',
    '-n': 'string',
    '--timestamps': 'none',
    '-t': 'none',
  },
  stats: {
    '--all': 'none',
    '-a': 'none',
    '--format': 'string',
    '--no-stream': 'none',
    '--no-trunc': 'none',
  },
  version: { '--format': 'string', '-f': 'string' },
  info: { '--format': 'string', '-f': 'string' },
  top: {},
  port: {},
  diff: {},
  events: {
    '--filter': 'string',
    '-f': 'string',
    '--format': 'string',
    '--since': 'string',
    '--until': 'string',
  },
};
// 【補足】docker の第 1 引数（サブコマンド）が dockerFlags にあり、フラグもすべて許可されていれば true。
// 引数なしの `docker` 単体（ヘルプ表示）も true。
function validateDocker(command: ParsedPowerShellCommand): boolean {
  const args = command.args.map(
    (raw, index) =>
      command.elements[index + 1]?.staticValue ?? stripQuotes(raw),
  );
  if (args.length === 0) return true;
  const spec = dockerFlags[args[0]];
  return (
    !!spec &&
    validateNativeFlags(
      args,
      1,
      { safeFlags: spec },
      { commandName: `docker ${args[0]}` },
    )
  );
}

// 【補足】route は `route print`（-4 / -6 付き可）のみ許可。add / delete などの変更系は拒否。
function validateRoute(command: ParsedPowerShellCommand): boolean {
  const args = command.args.map(stripQuotes);
  const firstPositional = args.find((arg) => !arg.startsWith('-'));
  return (
    firstPositional?.toLowerCase() === 'print' &&
    args.every((arg) => /^(?:print|-4|-6)$/iu.test(arg))
  );
}

// 【補足】公開エントリポイント: パース済みの 1 コマンドが読み取り専用なら true。
// 判定順:
// 1. git / gh（常に拒否）/ docker / dotnet（--list-runtimes, --list-sdks のみ）/ route を個別処理
// 2. cmdlet と同名の .exe（例: get-content.exe）は cmdlet ではないので拒否
// 3. READ_ONLY_COMMANDS に無ければ拒否
// 4. ネイティブコマンド（名前に `-` が無い）はフラグを厳密に照合、cmdlet は validateFlags で照合
export function validateReadOnlyPowerShellCommand(
  command: ParsedPowerShellCommand,
): boolean {
  const name = (command.canonicalName ?? command.name ?? '').toLowerCase();
  if (name === 'git' || name === 'git.exe') return validateGit(command);
  if (name === 'gh' || name === 'gh.exe') return false;
  if (name === 'docker' || name === 'docker.exe')
    return validateDocker(command);
  if (name === 'dotnet' || name === 'dotnet.exe') {
    return (
      command.args.length > 0 &&
      command.args.every((arg) =>
        /^(?:--list-runtimes|--list-sdks)$/iu.test(stripQuotes(arg)),
      )
    );
  }
  if (name === 'route' || name === 'route.exe') return validateRoute(command);
  const baseName = name.replace(/\.exe$/u, '');
  // An executable sharing a cmdlet's name is not that cmdlet.
  // cmdlet と同じ名前を持つ実行ファイルは、その cmdlet ではない。
  if (name.endsWith('.exe') && baseName.includes('-')) return false;
  const spec = READ_ONLY_COMMANDS[baseName] ?? READ_ONLY_COMMANDS[name];
  if (spec === undefined) return false;
  if (!baseName.includes('-')) {
    // Native argv has no cmdlet abbreviations, Unicode dash normalization,
    // or case-insensitive flags on Unix. Keep values exactly as parsed.
    // ネイティブコマンドの argv には、cmdlet のような省略形、Unicode ダッシュの正規化、
    // （Unix 上での）大文字小文字を無視したフラグ照合は存在しない。値はパースされたとおりに扱う。
    // 【補足】Windows では `/all` や `-a`、`/FO:CSV` のような形式を受け付け大文字小文字を無視、
    // Unix では `-abc` 形式のみ・大文字小文字を区別して照合する。
    const windows = getPlatform() === 'windows';
    return command.args.every((raw, index) => {
      const value =
        command.elements[index + 1]?.staticValue ?? stripQuotes(raw);
      const match = windows
        ? /^(?:-|\/)([a-z0-9]+)(?::(.+))?$/iu.exec(value)
        : /^-([a-zA-Z]+)$/u.exec(value);
      if (!match) {
        if (/^[-/]/u.test(value)) return false;
        return !NATIVE_COMMANDS_WITHOUT_POSITIONAL_ARGS.has(baseName);
      }
      if (match[2] && NATIVE_COMMANDS_WITHOUT_POSITIONAL_ARGS.has(baseName))
        return false;
      return spec.some((flag) =>
        windows
          ? flag.toLowerCase() === match[1].toLowerCase()
          : flag === match[1],
      );
    });
  }
  return validateFlags(command, spec);
}

/** Windows native argument re-parsing and cwd lookup are not cmdlet semantics. （Windows のネイティブコマンドでの引数の再解析やカレントディレクトリ探索は、cmdlet の意味論とは異なる） */
// 【補足】Windows のネイティブコマンドについて、静的解析では安全性を保証できない事情があれば
// その理由（文字列）を返し、問題なければ undefined を返す。検出するのは次の 2 つ:
// 1. 引数に `"` や改行を含む: Windows では実行ファイル側がコマンドライン文字列を独自に再解析するため、
//    PowerShell 上の引数の区切りと実際の区切りが一致する保証がない。
// 2. 実行ディレクトリ（cwd）に同名のファイル（例: whoami.exe, whoami.bat）がある: 本物のコマンドの代わりに
//    それが実行される（シャドーイング）恐れがある。
// 呼び出し元: powerShellPermissions.ts（読み取り専用の自動許可を取り消して確認に回す判断に使う）。
export function powerShellNativeSafetyIssue(
  command: ParsedPowerShellCommand,
  cwd?: string,
): string | undefined {
  if (getPlatform() !== 'windows') return undefined;
  const name = command.canonicalName ?? command.name ?? '';
  const native = command.nameType === 'Application' || !name.includes('-');
  if (!native) return undefined;
  for (const [index, raw] of command.args.entries()) {
    const value = command.elements[index + 1]?.staticValue ?? stripQuotes(raw);
    if (value.includes('"') || /[\r\n]/u.test(value))
      return 'Windows native argument quoting cannot be safely verified.';
  }
  if (cwd && name && !/[\\/:]/u.test(name)) {
    const candidates = path.extname(name)
      ? [name]
      : [
          name,
          ...['.exe', '.com', '.cmd', '.bat', '.ps1'].map((ext) => name + ext),
        ];
    if (candidates.some((candidate) => existsSync(path.join(cwd, candidate))))
      return 'A file in the execution directory may shadow the native command.';
  }
  return undefined;
}
