/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: PowerShell コマンド文字列を「本物の PowerShell パーサー」で構文解析し、
// AST（抽象構文木）から権限判定に必要な情報（実行コマンド名・引数・リダイレクト・変数・危険な構文の有無など）を
// JSON として取り出す。bash 用の tree-sitter のような JS 製パーサーを使わず、PowerShell 本体の
// System.Management.Automation.Language.Parser を子プロセスで呼び出すのが特徴。
// 処理の流れ:
//   1. コマンドを Base64 化して解析用 PowerShell スクリプト（POWERSHELL_AST_SCRIPT）に埋め込む
//   2. `pwsh -EncodedCommand ...` を子プロセスとして起動（runParserProcess）
//   3. 標準出力の JSON を normalizeParsed() で型付きオブジェクトに正規化し、LRU キャッシュに保存
// 主な呼び出し元: powerShellPermissions.ts / powerShellReadOnlyValidation.ts / powerShellPathValidation.ts
// （PowerShell ツールの権限判定）、permissions/permission-modes/auto/auto-review-policy.ts、
// tools/confirmation-details-builder.ts（確認ダイアログの内容生成）。
// 解析に失敗した場合は valid: false の結果を返し、呼び出し側は安全側（確認を求める）に倒す。
import { spawn } from 'node:child_process';

import { getPowerShellRuntime } from '../../utils/shell/powerShell.js';
import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';

// 【補足】解析タイムアウトを上書きする環境変数名（ブランド固有の接頭辞 + PWSH_PARSE_TIMEOUT_MS）。
export const ENV_PWSH_PARSE_TIMEOUT_MS = `${BRAND_FIXED_ENV_PREFIX}PWSH_PARSE_TIMEOUT_MS`;
// 【補足】静的解析するコマンドの最大バイト数。これを超えると解析せず invalid 扱い。
// -EncodedCommand は UTF-16LE + Base64 でサイズが膨らみ、Windows のコマンドライン長上限（約 32K 文字）に
// 収める必要があるための制限と考えられる【推測】。
export const MAX_POWERSHELL_PARSE_BYTES = 4500;
const DEFAULT_PARSE_TIMEOUT_MS = 5000;
// 【補足】解析結果キャッシュの最大件数（超えたら最も古く使われたものから捨てる LRU 方式）。
const MAX_CACHE_ENTRIES = 256;

// 【補足】コマンド要素（引数など）の種類。PowerShell の AST ノード型を簡略化した分類。
// 例: 'StringConstant'＝ただの文字列、'Variable'＝$x、'SubExpression'＝$(...)、'ScriptBlock'＝{ ... }。
// 文字列以外（動的に値が決まるもの）は権限判定で慎重に扱う必要がある。
export type PowerShellElementType =
  | 'ArrayLiteral'
  | 'ScriptBlock'
  | 'SubExpression'
  | 'ExpandableString'
  | 'MemberInvocation'
  | 'Variable'
  | 'StringConstant'
  | 'Parameter'
  | 'Other';

// 【補足】コマンド名の種類: 'Cmdlet'＝Get-Content のような PowerShell コマンド、
// 'Application'＝パスや拡張子（.exe 等）付きの外部プログラム、'Unknown'＝名前が動的などで判別不能。
export type PowerShellCommandNameType = 'Cmdlet' | 'Application' | 'Unknown';

// 【補足】コマンドの 1 要素（コマンド名・引数・パラメータ）。children で入れ子の要素を再帰的に持つ。
// staticValue は解析時点で値が確定する場合の値（文字列定数や $true/$false/$null）、
// parameterName は `-Path` のようなパラメータの名前、splatted は @args 形式（スプラッティング）かどうか。
export type PowerShellCommandElement = {
  text: string;
  elementType: PowerShellElementType;
  children: PowerShellCommandElement[];
  staticValue?: string;
  parameterName?: string;
  splatted?: boolean;
};

// 【補足】リダイレクト（`> file`、`2>&1` など）の情報。kind: 'file'＝ファイルへの出力、'merge'＝ストリームの統合。
export type PowerShellRedirection = {
  text: string;
  kind: 'file' | 'merge';
  target: PowerShellCommandElement | null;
  append: boolean;
  fromStream: string;
  toStream?: string;
};

// 【補足】解析された 1 つのコマンド。name は元の表記、canonicalName はエイリアス（cat → Get-Content 等）や
// モジュール修飾を解決した正規名。権限判定では canonicalName を使って表記ゆれによるすり抜けを防ぐ。
export type ParsedPowerShellCommand = {
  name: string | null;
  canonicalName: string | null;
  nameType: PowerShellCommandNameType;
  elementType: PowerShellElementType;
  args: string[];
  text: string;
  elements: PowerShellCommandElement[];
  redirections: string[];
  redirectionDetails?: PowerShellRedirection[];
};

// 【補足】1 つの文（ステートメント）。commands はパイプラインに直接並ぶコマンド、
// nestedCommands は $(...) やスクリプトブロック内などに入れ子で含まれるコマンド。
// securityPatterns はパイプライン以外の文（if/foreach/代入など）や式を含むパイプラインの型名で、要注意構文の目印。
export type ParsedPowerShellStatement = {
  statementType: string;
  blockType?: string;
  nestedCommands?: ParsedPowerShellCommand[];
  securityPatterns?: string[];
  text: string;
  commands: ParsedPowerShellCommand[];
  redirections: string[];
  redirectionDetails?: PowerShellRedirection[];
};

// 【補足】解析結果全体。valid=構文エラーが無いか。hasStopParsing は `--%`（以降を解析しない記号）、
// hasUsingStatements は using 文、hasScriptRequirements は #Requires、hasBackgroundJob は `&` によるバックグラウンド実行の有無。
// いずれも静的解析では安全性を保証しにくい構文の検出に使う。
export type ParsedPowerShell = {
  valid: boolean;
  errors: string[];
  structuredErrors?: Array<{ message: string; errorId: string }>;
  splattedVariables?: string[];
  statements: ParsedPowerShellStatement[];
  variables: string[];
  typeLiterals: string[];
  hasStopParsing: boolean;
  hasUsingStatements: boolean;
  hasScriptRequirements: boolean;
  hasBackgroundJob: boolean;
  originalCommand: string;
};

type RunnerResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
};

// 【補足】子プロセス実行関数の型。テストでは _setPowerShellParserRunnerForTest() で差し替えられる
// （依存性注入の簡易版。PowerShell が無い環境でもテストできるようにするため）。
type PowerShellParserRunner = (
  executable: string,
  args: string[],
  timeoutMs: number,
) => Promise<RunnerResult>;

// 【補足】子プロセスの PowerShell で実行する解析スクリプト本体（中身は PowerShell 言語）。
// String.raw を使うのは、バックスラッシュをエスケープ文字として解釈させずそのまま埋め込むため。
// スクリプトの概要:
//   1. Base64 で渡されたコマンドを復元し、Parser::ParseInput() で AST とトークン・構文エラーを得る
//   2. Get-ElementType / Convert-Element / Convert-Redirection / Convert-Command で AST ノードを
//      上記の TypeScript 型に対応するハッシュテーブルへ変換する
//   3. param/begin/process/end 等の各ブロックの文を走査し、直接のコマンドと入れ子のコマンドを集める
//   4. 変数名、型リテラル、using 文、バックグラウンドジョブ、`--%`、#Requires の有無を集計
//   5. 全体を ConvertTo-Json で 1 行の JSON にして標準出力へ書く
// コマンドを文字列として直接埋め込まず Base64 経由にしているのは、引用符等によるスクリプト注入を防ぐため。
const POWERSHELL_AST_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__COMMAND_BASE64__'))
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$parseErrors)

function Get-ElementType($node) {
  if ($node -is [System.Management.Automation.Language.ArrayLiteralAst]) { return 'ArrayLiteral' }
  if ($node -is [System.Management.Automation.Language.ScriptBlockExpressionAst]) { return 'ScriptBlock' }
  if ($node -is [System.Management.Automation.Language.SubExpressionAst]) { return 'SubExpression' }
  if (($node -is [System.Management.Automation.Language.InvokeMemberExpressionAst]) -or ($node -is [System.Management.Automation.Language.MemberExpressionAst])) { return 'MemberInvocation' }
  if ($node -is [System.Management.Automation.Language.ExpandableStringExpressionAst]) { return 'ExpandableString' }
  if ($node -is [System.Management.Automation.Language.VariableExpressionAst]) { return 'Variable' }
  if ($node -is [System.Management.Automation.Language.StringConstantExpressionAst]) { return 'StringConstant' }
  if ($node -is [System.Management.Automation.Language.CommandParameterAst]) { return 'Parameter' }
  return 'Other'
}

function Convert-Element($node) {
  $children = @($node.FindAll({ param($child) $child.Parent -eq $node }, $true) | ForEach-Object { Convert-Element $_ })
  $value = $null
  if (($node -is [System.Management.Automation.Language.VariableExpressionAst]) -and (@('true', 'false', 'null') -contains $node.VariablePath.UserPath.ToLowerInvariant())) { $value = if ($node.VariablePath.UserPath -eq 'null') { '' } else { $node.VariablePath.UserPath.ToLowerInvariant() } }
  if ($node -is [System.Management.Automation.Language.ConstantExpressionAst]) { $value = [string]$node.Value }
  if (($node -is [System.Management.Automation.Language.ExpandableStringExpressionAst]) -and ($node.NestedExpressions.Count -eq 0)) { $value = $node.Value }
  return [ordered]@{
    text = $node.Extent.Text
    elementType = Get-ElementType $node
    children = $children
    staticValue = $value
    parameterName = if ($node -is [System.Management.Automation.Language.CommandParameterAst]) { $node.ParameterName } else { $null }
    splatted = ($node -is [System.Management.Automation.Language.VariableExpressionAst]) -and $node.Splatted
  }
}

function Convert-Redirection($node) {
  $isFile = $node -is [System.Management.Automation.Language.FileRedirectionAst]
  return [ordered]@{
    text = $node.Extent.Text
    kind = if ($isFile) { 'file' } else { 'merge' }
    target = if ($isFile) { Convert-Element $node.Location } else { $null }
    append = $isFile -and $node.Append
    fromStream = [string]$node.FromStream
    toStream = if ($isFile) { $null } else { [string]$node.ToStream }
  }
}

function Get-NameType($name, $element) {
  if ([string]::IsNullOrEmpty($name)) { return 'Unknown' }
  if (($name -match '[\\/]') -or ($name -match '\.(exe|com|bat|cmd|ps1)$')) { return 'Application' }
  if ((Get-ElementType $element) -ne 'StringConstant') { return 'Unknown' }
  return 'Cmdlet'
}

function Convert-Command($commandAst) {
  $elements = @($commandAst.CommandElements)
  $name = $commandAst.GetCommandName()
  $args = @()
  if ($elements.Count -gt 1) {
    $args = @($elements[1..($elements.Count - 1)] | ForEach-Object { $_.Extent.Text })
  }
  return [ordered]@{
    name = $name
    nameType = Get-NameType $name $elements[0]
    elementType = if ($elements.Count -gt 0) { Get-ElementType $elements[0] } else { 'Unknown' }
    args = $args
    text = $commandAst.Extent.Text
    elements = @($elements | ForEach-Object { Convert-Element $_ })
    redirections = @($commandAst.Redirections | ForEach-Object { $_.Extent.Text })
    redirectionDetails = @($commandAst.Redirections | ForEach-Object { Convert-Redirection $_ })
  }
}

$statements = @('ParamBlock', 'DynamicParamBlock', 'BeginBlock', 'ProcessBlock', 'EndBlock', 'CleanBlock' | ForEach-Object {
  $blockName = $_
  $block = $ast.$blockName
  if ($null -ne $block) {
    $blockStatements = if ($blockName -eq 'ParamBlock') { @($block) } else { @($block.Statements) + @($block.Traps) }
    $blockStatements | Where-Object { $null -ne $_ } | ForEach-Object {
      $statement = $_
      $direct = @()
      if ($statement -is [System.Management.Automation.Language.PipelineAst]) {
        $direct = @($statement.PipelineElements | Where-Object { $_ -is [System.Management.Automation.Language.CommandAst] })
      }
      $all = @($statement.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true))
      $redirections = @($statement.FindAll({ param($node) $node -is [System.Management.Automation.Language.RedirectionAst] }, $true))
      $patterns = @()
      if ($statement -isnot [System.Management.Automation.Language.PipelineAst]) { $patterns += $statement.GetType().Name }
      elseif ($direct.Count -ne $statement.PipelineElements.Count) { $patterns += 'CommandExpression' }
      [ordered]@{
        statementType = $statement.GetType().Name
        blockType = $blockName
        text = $statement.Extent.Text
        commands = @($direct | ForEach-Object { Convert-Command $_ })
        nestedCommands = @($all | Where-Object { $direct -notcontains $_ } | ForEach-Object { Convert-Command $_ })
        securityPatterns = $patterns
        redirections = @($redirections | ForEach-Object { $_.Extent.Text })
        redirectionDetails = @($redirections | ForEach-Object { Convert-Redirection $_ })
      }
    }
  }
})

$variables = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.VariableExpressionAst] }, $true) | ForEach-Object { $_.VariablePath.UserPath } | Sort-Object -Unique)
$typeLiterals = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.TypeExpressionAst] }, $true) | ForEach-Object { $_.Extent.Text } | Sort-Object -Unique)
$usingStatements = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.UsingStatementAst] }, $true))
$backgroundJobs = @($ast.FindAll({ param($node) ($node -is [System.Management.Automation.Language.PipelineAst]) -and $node.Background }, $true))
$stopParsing = @($tokens | Where-Object { $_.Kind.ToString() -eq 'Generic' -and $_.Text -eq '--%' })
$requirements = $ast.ScriptRequirements

[ordered]@{
  valid = ($parseErrors.Count -eq 0)
  errors = @($parseErrors | ForEach-Object { $_.Message })
  structuredErrors = @($parseErrors | ForEach-Object { [ordered]@{ message = $_.Message; errorId = $_.ErrorId } })
  splattedVariables = @($ast.FindAll({ param($node) ($node -is [System.Management.Automation.Language.VariableExpressionAst]) -and $node.Splatted }, $true) | ForEach-Object { $_.VariablePath.UserPath })
  statements = $statements
  variables = $variables
  typeLiterals = $typeLiterals
  hasStopParsing = ($stopParsing.Count -gt 0)
  hasUsingStatements = ($usingStatements.Count -gt 0)
  hasScriptRequirements = ($null -ne $requirements)
  hasBackgroundJob = ($backgroundJobs.Count -gt 0)
} | ConvertTo-Json -Depth 20 -Compress
`;

// 【補足】PowerShell の組み込みエイリアス → 正式なコマンドレット名の対応表（キーは小文字）。
// 例: `rm` や `del` も Remove-Item として判定できるようにし、エイリアスで権限チェックをすり抜けられないようにする。
// Readonly<Record<string, string>> は「文字列キー → 文字列値」の読み取り専用マップ型（Java の Map<String,String> に近い）。
const COMMAND_ALIASES: Readonly<Record<string, string>> = {
  ac: 'Add-Content',
  cat: 'Get-Content',
  cd: 'Set-Location',
  chdir: 'Set-Location',
  clc: 'Clear-Content',
  clear: 'Clear-Host',
  clhy: 'Clear-History',
  cli: 'Clear-Item',
  clp: 'Clear-ItemProperty',
  cls: 'Clear-Host',
  clv: 'Clear-Variable',
  cnsn: 'Connect-PSSession',
  compare: 'Compare-Object',
  copy: 'Copy-Item',
  cp: 'Copy-Item',
  cpi: 'Copy-Item',
  cpp: 'Copy-ItemProperty',
  cvpa: 'Convert-Path',
  dbp: 'Disable-PSBreakpoint',
  del: 'Remove-Item',
  diff: 'Compare-Object',
  dir: 'Get-ChildItem',
  dnsn: 'Disconnect-PSSession',
  ebp: 'Enable-PSBreakpoint',
  echo: 'Write-Output',
  epal: 'Export-Alias',
  epcsv: 'Export-Csv',
  epsn: 'Export-PSSession',
  erase: 'Remove-Item',
  etsn: 'Enter-PSSession',
  exsn: 'Exit-PSSession',
  fc: 'Format-Custom',
  fhx: 'Format-Hex',
  fl: 'Format-List',
  foreach: 'ForEach-Object',
  ft: 'Format-Table',
  fw: 'Format-Wide',
  gal: 'Get-Alias',
  gbp: 'Get-PSBreakpoint',
  gc: 'Get-Content',
  gci: 'Get-ChildItem',
  gcm: 'Get-Command',
  gcs: 'Get-PSCallStack',
  gdr: 'Get-PSDrive',
  ghy: 'Get-History',
  gi: 'Get-Item',
  gjb: 'Get-Job',
  gl: 'Get-Location',
  gm: 'Get-Member',
  gmo: 'Get-Module',
  gp: 'Get-ItemProperty',
  gps: 'Get-Process',
  gpv: 'Get-ItemPropertyValue',
  group: 'Group-Object',
  gsn: 'Get-PSSession',
  gsnp: 'Get-PSSnapin',
  gsv: 'Get-Service',
  gu: 'Get-Unique',
  gv: 'Get-Variable',
  history: 'Get-History',
  icm: 'Invoke-Command',
  icim: 'Invoke-CimMethod',
  iwmi: 'Invoke-WmiMethod',
  iex: 'Invoke-Expression',
  ihy: 'Invoke-History',
  ii: 'Invoke-Item',
  ipal: 'Import-Alias',
  ipcsv: 'Import-Csv',
  ipmo: 'Import-Module',
  ipsn: 'Import-PSSession',
  irm: 'Invoke-RestMethod',
  iwr: 'Invoke-WebRequest',
  kill: 'Stop-Process',
  lp: 'Out-Printer',
  ls: 'Get-ChildItem',
  man: 'Help',
  md: 'mkdir',
  measure: 'Measure-Object',
  mi: 'Move-Item',
  mount: 'New-PSDrive',
  move: 'Move-Item',
  mp: 'Move-ItemProperty',
  mv: 'Move-Item',
  nal: 'New-Alias',
  ndr: 'New-PSDrive',
  ni: 'New-Item',
  nmo: 'New-Module',
  npssc: 'New-PSSessionConfigurationFile',
  nsn: 'New-PSSession',
  nv: 'New-Variable',
  ogv: 'Out-GridView',
  oh: 'Out-Host',
  popd: 'Pop-Location',
  ps: 'Get-Process',
  pushd: 'Push-Location',
  pwd: 'Get-Location',
  r: 'Invoke-History',
  rbp: 'Remove-PSBreakpoint',
  rcjb: 'Receive-Job',
  rcsn: 'Receive-PSSession',
  rd: 'Remove-Item',
  rdr: 'Remove-PSDrive',
  ren: 'Rename-Item',
  ri: 'Remove-Item',
  rjb: 'Remove-Job',
  rm: 'Remove-Item',
  rmdir: 'Remove-Item',
  rmo: 'Remove-Module',
  rni: 'Rename-Item',
  rnp: 'Rename-ItemProperty',
  rp: 'Remove-ItemProperty',
  rsn: 'Remove-PSSession',
  rv: 'Remove-Variable',
  rvpa: 'Resolve-Path',
  sajb: 'Start-Job',
  sal: 'Set-Alias',
  saps: 'Start-Process',
  sasv: 'Start-Service',
  sbp: 'Set-PSBreakpoint',
  sc: 'Set-Content',
  select: 'Select-Object',
  set: 'Set-Variable',
  shcm: 'Show-Command',
  si: 'Set-Item',
  sl: 'Set-Location',
  sleep: 'Start-Sleep',
  sls: 'Select-String',
  sort: 'Sort-Object',
  sp: 'Set-ItemProperty',
  spjb: 'Stop-Job',
  spps: 'Stop-Process',
  spsv: 'Stop-Service',
  start: 'Start-Process',
  stz: 'Set-TimeZone',
  sv: 'Set-Variable',
  tee: 'Tee-Object',
  type: 'Get-Content',
  where: 'Where-Object',
  wjb: 'Wait-Job',
  write: 'Write-Output',
};

// 【補足】コマンド文字列 → 解析結果のキャッシュ。Map は挿入順を保持するので、
// 「削除して入れ直す」ことで最近使ったものを末尾に移し、先頭を最も古いものとして捨てる（LRU）。
// PowerShell の起動は数百ミリ秒以上かかるため、同じコマンドの再解析を避ける効果が大きい。
const parserCache = new Map<string, ParsedPowerShell>();

let parserRunner: PowerShellParserRunner = runParserProcess;

// 【補足】環境変数で正の数が指定されていればそれを、なければ既定の 5000ms を使う。
function getParseTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env[ENV_PWSH_PARSE_TIMEOUT_MS]);
  return Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : DEFAULT_PARSE_TIMEOUT_MS;
}

// 【補足】各種のダッシュ記号（en dash – や em dash —、マイナス記号 − など）を ASCII の `-` に統一する。
// PowerShell はこれらもパラメータの接頭辞として受け付けるため、`–Force` のような表記で判定をすり抜けられないようにする。
export function normalizeDash(value: string): string {
  return value.replace(/[\u2010-\u2015\u2212]/gu, '-');
}

// 【補足】フラグ表記を正規化してフラグ名だけを返す（フラグでなければ null）。
// 外側の引用符とバッククォート（PowerShell のエスケープ文字）を除去し、`-`/`--`/`/` 接頭辞と
// `:値` / `=値` の部分を取り除く。例: `"-Recurse"` → 'Recurse'、`/S` → 'S'、`-Path:C:\x` → 'Path'。
export function normalizePowerShellFlag(value: string): string | null {
  const normalized = normalizeDash(
    value.trim().replace(/^(['"])(.*)\1$/su, '$2'),
  ).replace(/`/gu, '');
  const match = /^(?:--?|\/)([^:=]+)(?:[:=].*)?$/u.exec(normalized);
  return match?.[1] ?? null;
}

function normalizeCommandName(value: string): string {
  // Rooted and relative executable paths must retain their path identity.
  // 絶対パスや相対パスで指定された実行ファイルは、パスとしての同一性を保たなければならない（パス部分を削らない）。
  return normalizeDash(value.trim());
}

// 【補足】コマンド名を正規名にする。手順:
//   1. ダッシュ記号を正規化
//   2. `Microsoft.PowerShell.Management\Remove-Item` のような組み込みモジュール修飾なら、修飾を外す
//   3. エイリアス表にあれば正式名に置き換える（例: rm → Remove-Item）
export function canonicalizePowerShellCommandName(
  name: string | null,
): string | null {
  if (!name) return null;
  const normalized = normalizeCommandName(name);
  // Only known built-in module qualification denotes the same cmdlet.
  // Unknown modules and executable paths retain their original identity.
  // 既知の組み込みモジュールによる修飾だけが同じコマンドレットを指す。
  // 未知のモジュールや実行ファイルのパスは元の識別をそのまま保つ（同名の別コマンドの可能性があるため）。
  const builtin =
    /^(?:Microsoft\.PowerShell\.(?:Management|Utility|Core|Security))\\([a-z][a-z0-9-]*)$/iu.exec(
      normalized,
    );
  const command = builtin?.[1] ?? normalized;
  return COMMAND_ALIASES[command.toLowerCase()] ?? command;
}

// 【補足】ConvertTo-Json は要素 1 つの配列を配列でなく単一値として出力することがあるため、
// 単一値・null・配列のいずれでも配列として扱えるようにする。<T> はジェネリクス（Java と同様）。
function asArray<T>(value: T | T[] | null | undefined): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

// 【補足】以下の normalize* 関数群は、子プロセスから受け取った信頼できない JSON（型は unknown）を、
// 欠損値に既定値を補いつつ TypeScript の型どおりのオブジェクトに変換する。
// `unknown` は「何が入っているか分からない」型で、使う前に変換・確認が必要（Java の Object に近いが、より厳格）。
function normalizeElement(raw: unknown): PowerShellCommandElement {
  const value = (raw ?? {}) as Record<string, unknown>;
  return {
    text: String(value['text'] ?? ''),
    elementType: String(
      value['elementType'] ?? 'Other',
    ) as PowerShellElementType,
    children: asArray(value['children']).map(normalizeElement),
    staticValue:
      value['staticValue'] == null ? undefined : String(value['staticValue']),
    parameterName:
      value['parameterName'] == null
        ? undefined
        : String(value['parameterName']),
    splatted: value['splatted'] === true,
  };
}

function normalizeRedirection(raw: unknown): PowerShellRedirection {
  const value = (raw ?? {}) as Record<string, unknown>;
  return {
    text: String(value['text'] ?? ''),
    kind: value['kind'] === 'merge' ? 'merge' : 'file',
    target: value['target'] == null ? null : normalizeElement(value['target']),
    append: value['append'] === true,
    fromStream: String(value['fromStream'] ?? ''),
    toStream: value['toStream'] == null ? undefined : String(value['toStream']),
  };
}

function normalizeCommand(raw: unknown): ParsedPowerShellCommand {
  const value = (raw ?? {}) as Record<string, unknown>;
  const name = value['name'] == null ? null : String(value['name']);
  return {
    name,
    canonicalName: canonicalizePowerShellCommandName(name),
    nameType: String(
      value['nameType'] ?? 'Unknown',
    ) as PowerShellCommandNameType,
    elementType: String(
      value['elementType'] ?? 'Other',
    ) as PowerShellElementType,
    args: asArray(value['args']).map(String),
    text: String(value['text'] ?? ''),
    elements: asArray(value['elements']).map(normalizeElement),
    redirections: asArray(value['redirections']).map(String),
    redirectionDetails: asArray(value['redirectionDetails']).map(
      normalizeRedirection,
    ),
  };
}

function normalizeParsed(raw: unknown, command: string): ParsedPowerShell {
  const value = (raw ?? {}) as Record<string, unknown>;
  return {
    valid: value['valid'] === true,
    errors: asArray(value['errors']).map(String),
    structuredErrors: asArray(value['structuredErrors']).map((raw) => {
      const error = (raw ?? {}) as Record<string, unknown>;
      return {
        message: String(error['message'] ?? ''),
        errorId: String(error['errorId'] ?? ''),
      };
    }),
    splattedVariables: asArray(value['splattedVariables']).map(String),
    statements: asArray(value['statements']).map((statement) => {
      const entry = (statement ?? {}) as Record<string, unknown>;
      return {
        statementType: String(entry['statementType'] ?? 'Unknown'),
        blockType: String(entry['blockType'] ?? 'EndBlock'),
        nestedCommands: asArray(entry['nestedCommands']).map(normalizeCommand),
        securityPatterns: asArray(entry['securityPatterns']).map(String),
        redirectionDetails: asArray(entry['redirectionDetails']).map(
          normalizeRedirection,
        ),
        text: String(entry['text'] ?? ''),
        commands: asArray(entry['commands']).map(normalizeCommand),
        redirections: asArray(entry['redirections']).map(String),
      };
    }),
    variables: asArray(value['variables']).map(String),
    typeLiterals: asArray(value['typeLiterals']).map(String),
    hasStopParsing: value['hasStopParsing'] === true,
    hasUsingStatements: value['hasUsingStatements'] === true,
    hasScriptRequirements: value['hasScriptRequirements'] === true,
    hasBackgroundJob: value['hasBackgroundJob'] === true,
    originalCommand: command,
  };
}

// 【補足】解析できなかったときの結果（valid: false）。呼び出し側はこれを「安全と確認できない」として扱う。
function invalidResult(command: string, error: string): ParsedPowerShell {
  return {
    valid: false,
    errors: [error],
    statements: [],
    variables: [],
    typeLiterals: [],
    hasStopParsing: false,
    hasUsingStatements: false,
    hasScriptRequirements: false,
    hasBackgroundJob: false,
    originalCommand: command,
  };
}

// 【補足】LRU キャッシュへの登録。上限を超えたら Map の先頭（最も古い）を削除する。
function putCache(command: string, result: ParsedPowerShell): void {
  parserCache.delete(command);
  parserCache.set(command, result);
  if (parserCache.size > MAX_CACHE_ENTRIES) {
    const oldest = parserCache.keys().next().value;
    if (oldest !== undefined) parserCache.delete(oldest);
  }
}

// 【補足】キャッシュ済みの結果だけを同期的に取得する（無ければ undefined）。取得時に末尾へ移して LRU を更新する。
// 非同期処理ができない呼び出し元（同期的な判定関数）から使われる。
export function getCachedPowerShellParseResult(
  command: string,
): ParsedPowerShell | undefined {
  const cached = parserCache.get(command);
  if (!cached) return undefined;
  parserCache.delete(command);
  parserCache.set(command, cached);
  return cached;
}

// 【補足】解析中（未完了）の Promise を保持するマップ。同じコマンドの解析要求が同時に来たとき、
// PowerShell プロセスを重複起動せず同じ Promise を共有する（リクエストの重複排除）。
const inflightParses = new Map<string, Promise<ParsedPowerShell>>();

// 【補足】公開 API: コマンドを解析する。キャッシュ → 解析中の Promise → 新規解析 の順に探す。
// finally() で、成功・失敗どちらでも完了時に inflightParses から取り除く。
export function parsePowerShellCommand(
  command: string,
): Promise<ParsedPowerShell> {
  const cached = getCachedPowerShellParseResult(command);
  if (cached) return Promise.resolve(cached);

  const inflight = inflightParses.get(command);
  if (inflight) return inflight;

  const parsePromise = parsePowerShellCommandUncached(command).finally(() => {
    inflightParses.delete(command);
  });
  inflightParses.set(command, parsePromise);
  return parsePromise;
}

// 【補足】実際の解析処理（キャッシュ無し）。手順:
//   1. サイズ上限超過、または `u{...}` 形式の Unicode エスケープを含む場合は解析せず invalid
//      （Unicode エスケープは実行時に別の文字になり、静的な文字列判定を欺けるため）
//   2. PowerShell 実行環境（pwsh / powershell.exe）が無ければ invalid
//   3. コマンドを UTF-8 → Base64 で解析スクリプトに埋め込み、スクリプト全体を UTF-16LE → Base64 にする
//      （-EncodedCommand は UTF-16LE の Base64 を要求する仕様）
//   4. -NoProfile（ユーザーのプロファイルスクリプトを読まない）等を付けて起動。最大 2 回試行する
//   5. 成功したら JSON を正規化してキャッシュに保存して返す。2 回とも失敗したら最後の失敗理由で invalid
async function parsePowerShellCommandUncached(
  command: string,
): Promise<ParsedPowerShell> {
  if (Buffer.byteLength(command, 'utf8') > MAX_POWERSHELL_PARSE_BYTES) {
    return invalidResult(
      command,
      `PowerShell command exceeds the ${MAX_POWERSHELL_PARSE_BYTES}-byte static analysis limit.`,
    );
  }
  if (/`u\{[0-9a-f]+\}/iu.test(command)) {
    return invalidResult(
      command,
      'PowerShell Unicode escape syntax cannot be statically validated.',
    );
  }

  const runtime = await getPowerShellRuntime();
  if (!runtime) {
    return invalidResult(
      command,
      'PowerShell is not available on this system.',
    );
  }

  const commandBase64 = Buffer.from(command, 'utf8').toString('base64');
  const parserScript = POWERSHELL_AST_SCRIPT.replace(
    '__COMMAND_BASE64__',
    commandBase64,
  );
  const encodedParser = Buffer.from(parserScript, 'utf16le').toString('base64');
  const timeoutMs = getParseTimeoutMs();
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-NoLogo',
    '-EncodedCommand',
    encodedParser,
  ];

  let lastFailure = 'PowerShell AST parser failed.';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await runWithOuterTimeout(
        parserRunner(runtime.executable, args, timeoutMs),
        timeoutMs + Math.min(timeoutMs, 10_000),
      );
      if (result.timedOut) {
        lastFailure = `PowerShell AST parser timed out after ${timeoutMs}ms.`;
        continue;
      }
      if (result.exitCode !== 0 || !result.stdout.trim()) {
        lastFailure =
          result.stderr.trim() ||
          `PowerShell AST parser exited with code ${String(result.exitCode)}.`;
        continue;
      }
      const parsed = normalizeParsed(JSON.parse(result.stdout), command);
      putCache(command, parsed);
      return parsed;
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
    }
  }
  return invalidResult(command, lastFailure);
}

// 【補足】外側のタイムアウト。子プロセス側のタイムアウト（SIGKILL）が何らかの理由で効かず Promise が
// いつまでも完了しない場合の保険として、一定時間後に reject する。
// timer.unref() は「このタイマーだけが残っていてもNode.jsプロセスの終了を妨げない」ようにする指定。
function runWithOuterTimeout(
  result: Promise<RunnerResult>,
  timeoutMs: number,
): Promise<RunnerResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`PowerShell AST parser did not settle after ${timeoutMs}ms.`),
      );
    }, timeoutMs);
    timer.unref();
    result.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// 【補足】全ステートメントの直接コマンドと入れ子コマンドを 1 つの配列に平坦化して返す。
// 権限判定で「実行されうるすべてのコマンド」を漏れなく検査するために使う。
export function getAllParsedPowerShellCommands(
  parsed: ParsedPowerShell,
): ParsedPowerShellCommand[] {
  return parsed.statements.flatMap((statement) => [
    ...statement.commands,
    ...(statement.nestedCommands ?? []),
  ]);
}

// 【補足】既定の子プロセス実行関数。spawn で PowerShell を起動し、stdout/stderr を文字列として集める。
//   - windowsHide: Windows でコンソールウィンドウを表示しない
//   - stdio: 標準入力は使わない（'ignore'）、標準出力・標準エラーはパイプで受け取る
//   - timeoutMs 経過で SIGKILL を送り timedOut=true とする
//   - 'error'（起動失敗）なら reject、'close'（終了）なら結果を resolve
// Node.js のイベント駆動 API（on/once でコールバック登録）を Promise に包んで async/await で使えるようにしている。
function runParserProcess(
  executable: string,
  args: string[],
  timeoutMs: number,
): Promise<RunnerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode, timedOut });
    });
  });
}

// 【補足】テストで子プロセス実行関数を差し替える。引数を省略すると本物に戻す。キャッシュも合わせて消去する。
/** @internal test-only （内部用・テスト専用） */
export function _setPowerShellParserRunnerForTest(
  runner?: PowerShellParserRunner,
): void {
  parserRunner = runner ?? runParserProcess;
  parserCache.clear();
  inflightParses.clear();
}
