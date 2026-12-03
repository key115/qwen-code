/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/external-agents/acp-subagent-executor.ts のテスト。
// この executor はサブエージェントを外部の ACP（Agent Client Protocol）対応エージェント（Claude Code の
// ACP アダプターや別の qwen など）に子プロセスとして実行させ、stdin/stdout 上の ndjson で通信する。
// テストは大きく 2 種類:
// 1) 純粋関数のテスト（権限モードの対応付け、権限選択肢の選び方、終了時エラーの分類）— 全 OS で実行
// 2) 実サブプロセスのテスト — 下の `fixture`（ACP エージェント側を真似る小さな Node スクリプト）を
//    `node -e` で起動し、シナリオ名（process.argv[1]）ごとに異常系（初期化中の終了・ハング、
//    権限要求、タイムアウト後の遅延イベント、SIGTERM を無視する孫プロセスなど）を再現する。POSIX 専用。
// テスト名やコメント中の「(R11-3)」などはレビュー指摘の番号と思われる【推測】。各テストは
// 「この修正を戻すとテストが赤（失敗）になる」ことを狙って書かれている。

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentEventEmitter,
  AgentEventType,
  AgentTerminateMode,
  ContextState,
  ToolConfirmationOutcome,
  type ExternalAgentExecutorParams,
  type SubagentExecutor,
} from '@qwen-code/qwen-code-core/subagentRuntime';
import { Config, InputFormat } from '@qwen-code/qwen-code-core';
import {
  acpExternalAgentExecutor,
  assertExternalAgentSpawnPlatformSupported,
  externalModelLabel,
  isExpectedExternalAgentCleanupExit,
  isUnprovenExternalAgentTreeExit,
  optionKindForOutcome,
  resolvePermissionMode,
  selectPeerModeId,
  selectPermissionOption,
  selectRejectOption,
} from './acp-subagent-executor.js';

// 【補足】テスト用の偽 ACP エージェント（peer）のソースコード。String.raw でエスケープを解釈せずに
// 文字列化し、`node --input-type=module -e <fixture> <scenario>` として子プロセスで実行する。
// AgentSideConnection（ACP のエージェント側）として initialize / newSession / setSessionMode / prompt
// などに応答し、scenario 文字列に応じて「プロセス終了」「応答しない（ハング）」「権限要求を送る」
// 「受け取ったモードを MODE:xxx としてエコー」などの振る舞いをする。
// 安全なモードが設定される前に prompt が来たら 'PROMPT BEFORE SAFE MODE' で失敗し、
// executor が必ず prompt より先にモードを設定することも暗黙に検証している。
// 注意: 文字列内の `// ...` コメントは子プロセス側のコードの一部（実行時の値）なので翻訳しない。
const fixture = String.raw`
import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import { spawn } from 'node:child_process';
const scenario = process.argv[1];
if (scenario === 'term-resistant' || scenario === 'late-after-timeout')
  process.on('SIGTERM', () => {});
let mode;
let prompts = 0;
let permissionCount = 0;
let connection;
const send = (update) => connection.sessionUpdate({sessionId:'fixture', update});
connection = new AgentSideConnection(() => ({
  initialize: async () => {
    if (scenario === 'init-exit') process.exit(3);
    if (scenario === 'init-hang') return new Promise(() => {});
    return {protocolVersion:1, agentCapabilities:{}};
  },
  newSession: async () => {
    if (scenario === 'session-exit') process.exit(4);
    if (scenario === 'session-hang') return new Promise(() => {});
    return {sessionId:'fixture', modes:{currentModeId:'auto', availableModes:scenario === 'no-mode' ? [] : scenario === 'claude-modes' ? [{id:'default',name:'Ask'},{id:'acceptEdits',name:'AcceptEdits'},{id:'bypassPermissions',name:'Bypass'}] : scenario === 'qwen-modes' ? [{id:'plan'},{id:'default'},{id:'auto-edit'},{id:'auto'},{id:'yolo'}] : [{id:'default',name:'Ask'},{id:'plan',name:'Plan'}]}};
  },
  setSessionMode: async (params) => {
    if (scenario === 'mode-error') throw new Error('cannot set mode');
    if (scenario === 'mode-hang') return new Promise(() => {});
    mode = params.modeId;
    return {};
  },
  authenticate: async () => ({}),
  cancel: async () => { await send({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'CANCEL_RECEIVED'}}); },
  prompt: async (params) => {
    prompts++;
    const safeModes = scenario === 'claude-modes' ? ['default','acceptEdits','bypassPermissions'] : scenario === 'qwen-modes' ? ['plan','default','auto-edit','auto','yolo'] : ['default','plan'];
    if (!safeModes.includes(mode)) throw new Error('PROMPT BEFORE SAFE MODE');
    if (scenario === 'claude-modes' || scenario === 'qwen-modes') { await send({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'MODE:'+mode}}); return {stopReason:'end_turn'}; }
    if (scenario === 'prompt-exit') process.exit(5);
    if (scenario === 'prompt-close') { process.stdout.end(); return new Promise(() => {}); }
    if (scenario === 'prompt-hang') return new Promise(() => {});
    if (scenario === 'unsupported-extension') {
      try {
        await connection.extMethod('_fixture/unsupported', {sessionId:'fixture'});
        throw new Error('Unsupported method unexpectedly succeeded');
      } catch (error) {
        await send({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({code:error.code,message:error.message})}});
      }
      return {stopReason:'end_turn'};
    }
    if (scenario === 'tree') {
      const descendant = spawn(process.execPath, ['-e','process.on("SIGTERM",()=>{});process.send("ready");setInterval(()=>{},1000)'], {stdio:['ignore','ignore','ignore','ipc']});
      await new Promise(resolve => descendant.once('message', resolve));
      await send({sessionUpdate:'agent_message_chunk',content:{type:'text',text:String(descendant.pid)}});
      return {stopReason:'end_turn'};
    }
    if (scenario === 'tool-open-hang') {
      await send({sessionUpdate:'tool_call',toolCallId:'open-1',title:'Shell',kind:'execute',status:'in_progress',rawInput:{command:'sleep'}});
      return new Promise(() => {});
    }
    if (scenario === 'late-after-timeout') {
      // Outlive the wall-time budget, then emit after the turn was declared
      // over (during dispose's SIGTERM grace). The widened onSessionUpdate
      // guard must drop these (R8-1).
      await new Promise((resolve) => setTimeout(resolve, 400));
      await send({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'LATE_AFTER_TIMEOUT'}});
      await send({sessionUpdate:'tool_call',toolCallId:'late-1',title:'Shell',kind:'execute',status:'in_progress',rawInput:{}});
      await send({sessionUpdate:'tool_call_update',toolCallId:'late-1',status:'completed'});
      return {stopReason:'end_turn'};
    }
    if (scenario.startsWith('permission')) {
      const toolName = scenario === 'permission-question' ? 'AskUserQuestion' : scenario === 'permission-question-snake' ? 'ask_user_question' : 'Write';
      const request = () => connection.requestPermission({sessionId:'fixture',toolCall:{toolCallId:'same',title:'Write',kind:'edit',rawInput:{command:'rm -rf ./build'},_meta:{claudeCode:{toolName}}},options:[{optionId:'once',name:'Once',kind:'allow_once'},{optionId:'always',name:'Always',kind:'allow_always'},{optionId:'no',name:'No',kind:'reject_once'}]});
      const result = scenario === 'permission-duplicate' ? await Promise.all([request(), request()]) : [await request()];
      await send({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(result)}});
      permissionCount++;
      return {stopReason: result[0] && result[0].outcome.outcome === 'cancelled' ? 'cancelled' : 'end_turn'};
    }
    if (scenario === 'env') {
      await send({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(['QWEN_SERVER_TOKEN','QWEN_DAEMON_TOKEN','QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN','QWEN_CODE_PRIVATE_ACP_CAPABILITY'].map(k => process.env[k] ?? null))}});
      return {stopReason:'end_turn'};
    }
    await send({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'thinking'}});
    await send({sessionUpdate:'agent_message_chunk',content:{type:'text',text:params.prompt.map(p=>p.text).join('|')}});
    await send({sessionUpdate:'tool_call_update',toolCallId:'lifecycle-orphan',_meta:{toolLifecycle:{v:1,phase:'started'}}});
    await send({sessionUpdate:'tool_call',toolCallId:'tool-'+prompts,title:'Shell',kind:'execute',status:'in_progress',rawInput:{}});
    await send({sessionUpdate:'tool_call_update',toolCallId:'tool-'+prompts,rawInput:{command:'printf hello'},_meta:{claudeCode:{toolName:'Bash'}},content:[{type:'content',content:{type:'text',text:'hello'}}]});
    await send({sessionUpdate:'tool_call_update',toolCallId:'tool-'+prompts,status:'completed'});
    await send({sessionUpdate:'tool_call_update',toolCallId:'tool-'+prompts,status:'completed'});
    return {stopReason:scenario === 'continuation-refusal' && prompts > 1 ? 'refusal' : scenario === 'max-tokens' ? 'max_tokens' : scenario === 'unknown-stop' ? 'future_reason' : 'end_turn'};
  },
}), ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin)));
setInterval(()=>{},1000);
`;

// 【補足】テスト中に作った executor を記録し、afterEach で必ず dispose（子プロセスの終了・回収）する。
// これを怠ると子プロセスがテスト後も残り続ける（プロセスリーク）。モックと環境変数のスタブも元に戻す。
const executors: SubagentExecutor[] = [];
afterEach(async () => {
  await Promise.all(
    executors.splice(0).map((executor) => executor.dispose?.()),
  );
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// 【補足】executor の生成パラメータを組み立てるヘルパー。spec.command に現在の Node 実行ファイル
// （process.execPath）を指定して fixture を起動する。runtimeContext は本物の Config を使い、
// isInteractive() だけを true にスパイして「対話モード（承認ダイアログを出せる）」とみなさせる。
function params(scenario = 'normal'): ExternalAgentExecutorParams {
  const runtimeContext = new Config({
    sessionId: 'fixture-test',
    targetDir: process.cwd(),
    cwd: process.cwd(),
    model: 'unused',
    debugMode: false,
  });
  vi.spyOn(runtimeContext, 'isInteractive').mockReturnValue(true);
  return {
    spec: {
      kind: 'acp',
      command: process.execPath,
      args: ['--input-type=module', '-e', fixture, scenario],
    },
    name: 'fixture',
    promptConfig: { systemPrompt: '' },
    modelConfig: { model: 'unused' },
    runConfig: {},
    runtimeContext,
    eventEmitter: new AgentEventEmitter(),
  };
}

// 【補足】acpExternalAgentExecutor.create() で executor を作り、後片付け用に記録するヘルパー。
async function create(
  options: ExternalAgentExecutorParams,
): Promise<SubagentExecutor> {
  const executor = await acpExternalAgentExecutor.create(options);
  executors.push(executor);
  return executor;
}

// 【補足】サブエージェントへのタスク（'task_prompt'）を入れた ContextState を作るヘルパー。
// executor はこれを最初のプロンプトとして peer に送る。
function context(text = 'task'): ContextState {
  const state = new ContextState();
  state.set('task_prompt', text);
  return state;
}

// 【補足】権限まわりの純粋関数のテスト。ホスト（qwen-code 側）の承認モードを外部エージェントの
// モードへ変換するとき、権限を「広げない」（より強い権限を与えない）ことが最重要の性質。
describe('permission mapping', () => {
  // 【補足】resolvePermissionMode(permissionMode, approvalMode) は第 2 引数 approvalMode を優先し、
  // 未知の値は最も安全な 'default'（毎回確認する）に倒すこと。
  it('honors loader approval precedence and fails unknown modes towards asking', () => {
    expect(resolvePermissionMode('bypassPermissions', 'plan')).toBe('plan');
    expect(resolvePermissionMode('auto', 'default')).toBe('default');
    expect(resolvePermissionMode('auto', 'auto-edit')).toBe('acceptEdits');
    expect(resolvePermissionMode(undefined, undefined)).toBe('default');
    expect(resolvePermissionMode('unknown', undefined)).toBe('default');
  });
  // 【補足】ホストの語彙（yolo / auto など）を相手固有のモード ID ではなく、中立のポリシートークン
  // （bypass / acceptEdits）に変換すること。相手ごとの ID 選びは selectPeerModeId の役目。
  it('maps host approval vocabulary to policy tokens, never peer mode ids (R11-3)', () => {
    expect(resolvePermissionMode('yolo', undefined)).toBe('bypass');
    expect(resolvePermissionMode('bypassPermissions', undefined)).toBe(
      'bypass',
    );
    expect(resolvePermissionMode('auto', undefined)).toBe('acceptEdits');
    expect(resolvePermissionMode('auto-edit', undefined)).toBe('acceptEdits');
  });
  // 【補足】ポリシートークンに対し、相手が提示（advertise）しているモード ID の中から別名を選ぶこと。
  // 該当が無ければ undefined を返し、推測で別モードを選ばないこと。
  it('selects the peer-advertised alias for a policy, never a host token (R11-3)', () => {
    // Claude vocabulary: host auto-edit maps to the peer's acceptEdits, never
    // the qwen-only 'auto' (which a Claude peer does not even advertise).
    //
    // 日本語
    // Claude の語彙: ホストの auto-edit は相手の acceptEdits に対応させる。qwen 専用の 'auto'
    // （Claude の相手はそもそも提示しない）には決して対応させない。
    expect(
      selectPeerModeId('acceptEdits', [
        'default',
        'acceptEdits',
        'bypassPermissions',
      ]),
    ).toBe('acceptEdits');
    // qwen vocabulary: host auto-edit maps to the peer's auto-edit.
    // qwen の語彙: ホストの auto-edit は相手の auto-edit に対応させる。
    expect(
      selectPeerModeId('acceptEdits', ['auto-edit', 'auto', 'default']),
    ).toBe('auto-edit');
    expect(selectPeerModeId('bypass', ['bypassPermissions'])).toBe(
      'bypassPermissions',
    );
    expect(selectPeerModeId('bypass', ['yolo'])).toBe('yolo');
    // No advertised alias → undefined so the caller refuses, not guesses.
    // 提示された別名が無ければ undefined。呼び出し側は推測せずに拒否する。
    expect(selectPeerModeId('bypass', ['default', 'plan'])).toBeUndefined();
  });
  // 【補足】承認以外の結果（元に戻す、エディタで修正）は拒否扱いにすること。また「今回だけ許可」
  // （ProceedOnce）に対し allow_once が無いからといって allow_always（常に許可）を選ばず拒否を選ぶこと
  // （権限を広げない）。逆に「常に許可」に allow_once しか無ければ狭い方で許可してよい。
  // Cancel はターン全体の取り消しなので選択肢は選ばない（undefined）。optionId が重複していたら推測しない。
  it('never grants for non-approval outcomes or widens a single approval', () => {
    expect(optionKindForOutcome(ToolConfirmationOutcome.RestorePrevious)).toBe(
      'reject_once',
    );
    expect(optionKindForOutcome(ToolConfirmationOutcome.ModifyWithEditor)).toBe(
      'reject_once',
    );
    const options = [
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'no', kind: 'reject_once' },
    ];
    expect(
      selectPermissionOption(options, ToolConfirmationOutcome.ProceedOnce),
    ).toBe('no');
    expect(
      selectPermissionOption(options, ToolConfirmationOutcome.Cancel),
    ).toBeUndefined();
    expect(
      selectPermissionOption(
        [{ optionId: 'once', kind: 'allow_once' }],
        ToolConfirmationOutcome.ProceedAlways,
      ),
    ).toBe('once');
    expect(
      selectPermissionOption(
        [
          { optionId: 'same', kind: 'allow_once' },
          { optionId: 'same', kind: 'reject_once' },
        ],
        ToolConfirmationOutcome.ProceedOnce,
      ),
    ).toBeUndefined();
  });
  // 【補足】UI・統計に表示するモデル名は 'external-acp:<コマンド名>'。POSIX/Windows どちらの
  // パス区切りでも最後の要素を取り出すこと。
  it('uses an external model label', () => {
    expect(externalModelLabel('/usr/bin/claude')).toBe('external-acp:claude');
    expect(externalModelLabel('C:\\tools\\claude')).toBe('external-acp:claude');
  });
  // 【補足】権限要求を拒否するとき、最も狭い拒否（reject_once）を優先して選ぶこと。
  it('selects the narrowest reject option and refuses to guess', () => {
    const full = [
      { optionId: 'once', kind: 'allow_once' },
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'no', kind: 'reject_once' },
    ];
    // Prefers reject_once over reject_always (deny this call, not the session).
    // reject_always より reject_once を優先する（セッション全体ではなく、この呼び出しだけを拒否する）。
    expect(selectRejectOption(full)).toBe('no');
    expect(
      selectRejectOption([
        { optionId: 'never', kind: 'reject_always' },
        { optionId: 'once', kind: 'allow_once' },
      ]),
    ).toBe('never');
    // No reject option at all → undefined, so the caller falls back to cancel
    // rather than selecting an allow.
    //
    // 日本語
    // 拒否の選択肢がまったく無ければ undefined。呼び出し側は許可を選ぶのではなく、
    // キャンセルにフォールバックする。
    expect(
      selectRejectOption([
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'always', kind: 'allow_always' },
      ]),
    ).toBeUndefined();
    expect(selectRejectOption([])).toBeUndefined();
    // Ambiguous duplicate IDs → refuse to guess.
    // ID が重複していて曖昧な場合は、推測せずに拒否する（undefined）。
    expect(
      selectRejectOption([
        { optionId: 'same', kind: 'reject_once' },
        { optionId: 'same', kind: 'allow_once' },
      ]),
    ).toBeUndefined();
  });
});

// 【補足】外部エージェント終了時（dispose）に acp-bridge が投げるエラーメッセージの分類テスト。
// 1) 相手プロセス自身の不正終了 → プロセスツリーが消えたことは証明済みなので黙って許容
// 2) スナップショット競合（ツリー列挙前に親が終了）→ 孫プロセスが残る可能性があるので「報告して続行」
// 3) それ以外の後始末失敗 → 子孫プロセスが生き残っているかもしれないので必ず再スロー
// の 3 通りに正しく振り分けられることを確認する。
describe('cleanup-exit classification', () => {
  it("tolerates the peer's own unclean exit but not the unproven-tree race", () => {
    // The peer's own exit status, for ANY code/signal: acp-bridge raises this
    // only after the tree is proven gone, so dispose() tolerates it silently
    // (R7-2). Letting dispose() reject on it would override the turn's
    // classified terminal state.
    //
    // 日本語
    // 相手自身の終了ステータス（どのコード/シグナルでも）: acp-bridge はプロセスツリーが消えたことを
    // 証明した後でしかこのエラーを出さないため、dispose() はこれを黙って許容する（R7-2）。
    // dispose() をこのエラーで reject させると、ターンについて分類済みの終了状態を上書きしてしまう。
    for (const status of [
      'code=none, signal=SIGTERM',
      'code=none, signal=SIGKILL',
      'code=5, signal=none',
      'code=1, signal=none',
      'code=none, signal=SIGHUP',
      'code=143, signal=none',
    ]) {
      const error = new Error(
        `ACP child pid=4242 exited uncleanly during shutdown (${status})`,
      );
      expect(isExpectedExternalAgentCleanupExit(error)).toBe(true);
      expect(isUnprovenExternalAgentTreeExit(error)).toBe(false);
    }
    // The snapshot-race shape means the tree was NEVER enumerated (a detached
    // descendant may survive), so it is reported, not silently swallowed
    // (R10-3). isExpectedExternalAgentCleanupExit must be false so dispose()
    // does not treat it as a clean exit; isUnprovenExternalAgentTreeExit routes
    // it to the report-and-resolve path.
    //
    // 日本語
    // スナップショット競合の形は、ツリーが一度も列挙されなかったことを意味する（切り離された子孫が
    // 生き残っている可能性がある）ため、黙って握りつぶさずに報告する（R10-3）。
    // dispose() が正常終了扱いしないよう isExpectedExternalAgentCleanupExit は false でなければならず、
    // isUnprovenExternalAgentTreeExit が「報告して解決（resolve）する」経路に振り分ける。
    const snapshot = new Error(
      'ACP child pid=2628870 exited before its initial process-tree snapshot completed',
    );
    expect(isExpectedExternalAgentCleanupExit(snapshot)).toBe(false);
    expect(isUnprovenExternalAgentTreeExit(snapshot)).toBe(true);
  });
  // 【補足】ツリーが消えたことを証明できなかった本物の失敗は、どちらの判定にも当てはまらず再スローされること。
  it('propagates every genuine cleanup-proof failure', () => {
    const mustThrow = [
      // These are raised when the tree could NOT be proven gone — a descendant
      // we owned may have survived, so they must never be swallowed.
      //
      // 日本語
      // これらはツリーが消えたことを証明できなかったときに出る。自分たちが所有していた子孫が
      // 生き残っているかもしれないため、決して握りつぶしてはならない。
      'ACP child pid=4242 process-tree snapshot exceeded 512 processes or depth 8',
      'ACP child pid=4242 was absent from the initial process-tree snapshot',
      'ACP child pid=4242 was not an isolated process-group leader',
      'ACP child pid=4242 process-tree snapshot failed: ps exited 1',
      'ACP child pid=4242 could not send SIGKILL to pgid=4242: EPERM',
      'ACP child pid=4242 could not inspect pgid=999: EACCES',
      'ACP child pid=4242 did not exit within 5000ms',
    ];
    for (const message of mustThrow) {
      // Neither silently tolerated nor report-and-resolved: these must rethrow.
      // 黙って許容も、報告して解決もしない。これらは再スローしなければならない。
      expect(isExpectedExternalAgentCleanupExit(new Error(message))).toBe(
        false,
      );
      expect(isUnprovenExternalAgentTreeExit(new Error(message))).toBe(false);
    }
  });
  // 【補足】Error 以外の値や、メッセージ形式が微妙に違う（先頭に余計な文字、pid が数値でない）値を
  // 誤って許容しないこと。正規表現が先頭固定・pid 検証付きであることの確認。
  it('rejects non-Error and near-miss values', () => {
    for (const predicate of [
      isExpectedExternalAgentCleanupExit,
      isUnprovenExternalAgentTreeExit,
    ]) {
      expect(predicate(undefined)).toBe(false);
      expect(predicate(null)).toBe(false);
    }
    // The snapshot shape's anchoring and pid validation now live in
    // isUnprovenExternalAgentTreeExit (R10-3).
    //
    // 日本語
    // スナップショット形式の先頭固定（anchoring）と pid の検証は、現在は
    // isUnprovenExternalAgentTreeExit 側にある（R10-3）。
    const tail = 'exited before its initial process-tree snapshot completed';
    expect(isUnprovenExternalAgentTreeExit(`ACP child pid=1 ${tail}`)).toBe(
      false,
    );
    expect(
      isUnprovenExternalAgentTreeExit(
        new Error(`prefix ACP child pid=1 ${tail}`),
      ),
    ).toBe(false);
    expect(
      isUnprovenExternalAgentTreeExit(
        new Error(`ACP child pid=notanumber ${tail}`),
      ),
    ).toBe(false);
  });
});

// Real subprocess + real ProcessRegistry tree-kill. On Windows the registry
// kills via taskkill/SIGKILL and Node reports a numeric exit code with
// signalCode null, which dispose() surfaces as an unclean-exit error — the same
// exposure the repo's other real-process suites gate (process-registry.process,
// hook-runner.process). The pure-function suites above run on every platform.
//
// 日本語
// 実サブプロセスと本物の ProcessRegistry によるツリー kill を使う。Windows ではレジストリが
// taskkill/SIGKILL で終了させ、Node は signalCode=null で数値の終了コードを報告するため、
// dispose() はそれを不正終了エラーとして表に出す。これはリポジトリ内の他の実プロセス系スイート
// （process-registry.process、hook-runner.process）が OS で制限しているのと同じ事情。
// 上の純粋関数のスイートはすべてのプラットフォームで実行される。
describe('spawn platform guard (R3-1)', () => {
  // 【補足】win32 では明確な「POSIX-only」エラーで拒否し、darwin/linux では許可すること。
  it('refuses with a clear POSIX-only error on win32, allows POSIX', () => {
    // The guard throws BEFORE any spawn, so on win32 a user gets a clear
    // "POSIX-only" refusal instead of a misleading `spawn <cmd> ENOENT` (an
    // npm-installed launcher resolving to a `.cmd` libuv never finds).
    // Removing the win32 throw turns the first assertion red.
    //
    // 日本語
    // このガードは spawn より「前」に例外を投げるため、win32 の利用者は誤解を招く `spawn <cmd> ENOENT`
    // （npm でインストールされたランチャーが libuv の見つけられない `.cmd` に解決される）ではなく、
    // 明確な「POSIX-only」の拒否を受け取る。win32 での throw を消すと最初のアサーションが赤になる。
    expect(() => assertExternalAgentSpawnPlatformSupported('win32')).toThrow(
      /POSIX-only/,
    );
    expect(() =>
      assertExternalAgentSpawnPlatformSupported('darwin'),
    ).not.toThrow();
    expect(() =>
      assertExternalAgentSpawnPlatformSupported('linux'),
    ).not.toThrow();
  });

  // 【補足】process.platform を一時的に 'win32' に書き換え（Object.defineProperty）、create() が
  // 子プロセスを起動せずに reject することを確認する。finally で必ず元に戻す。
  it('create() rejects on win32 without spawning', async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await expect(create(params())).rejects.toThrow(/POSIX-only/);
    } finally {
      Object.defineProperty(process, 'platform', { value: realPlatform });
    }
  });
});
// 【補足】fixture を実際に子プロセスとして起動する統合寄りのテスト群（Windows ではスキップ）。
// executor の「ACP 通信 → AgentEventEmitter のイベント変換」「権限要求の橋渡し」「時間予算（wall time）」
// 「キャンセル・タイムアウト時の後始末」を実際の通信経路で検証する。
describe.skipIf(process.platform === 'win32')('real ACP subprocess', () => {
  // 【補足】相手が未知の拡張メソッド（`_` で始まる extMethod）を呼んだとき、クライアント側が
  // JSON-RPC の method-not-found（-32601）を返すこと。相手はそのエラーを本文としてエコーする。
  it('returns method-not-found -32601 across the real extension request wire', async () => {
    const executor = await create(params('unsupported-extension'));
    await executor.execute(context());
    expect(JSON.parse(executor.getFinalText())).toMatchObject({ code: -32601 });
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
  });
  // 【補足】正常系。prompt 前に「確認する」モード（default）を設定し、相手から届いた
  // 思考（thought）・本文・ツール呼び出しのストリームが ROUND_TEXT / STREAM_TEXT / TOOL_RESPONSES_FINALIZED
  // イベントとして正しく変換されること、統計（ツール 1 回成功・1 ラウンド）と、
  // 終了後に所要時間（totalDurationMs）が増え続けないことを確認する。
  it('sets an advertised asking mode before prompt and preserves text/thought/tool transcript events', async () => {
    const options = params();
    const text = vi.fn();
    const stream = vi.fn();
    const results = vi.fn();
    options.eventEmitter!.on(AgentEventType.ROUND_TEXT, text);
    options.eventEmitter!.on(AgentEventType.STREAM_TEXT, stream);
    options.eventEmitter!.on(AgentEventType.TOOL_RESPONSES_FINALIZED, results);
    const executor = await create(options);
    await executor.execute(context());
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
    expect(text).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'task', thoughtText: 'thinking' }),
    );
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'thinking', thought: true }),
    );
    expect(results).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(results.mock.calls)).toContain('hello');
    expect(
      results.mock.calls[0]![0].responses[0].responseParts[0].functionResponse,
    ).toMatchObject({
      name: 'execute',
      response: { input: { command: 'printf hello' }, toolName: 'Bash' },
    });
    expect(executor.getExecutionSummary()).toMatchObject({
      totalToolCalls: 1,
      successfulToolCalls: 1,
      rounds: 1,
    });
    const duration = executor.getExecutionSummary().totalDurationMs;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(executor.getExecutionSummary().totalDurationMs).toBe(duration);
  });
  // 【補足】モード未提示・モード設定エラー・初期化中/セッション作成中のプロセス終了では、
  // executor の生成自体を失敗させること（安全なモードを保証できないまま実行しない）。
  it.each(['no-mode', 'mode-error', 'init-exit', 'session-exit'])(
    'fails creation for %s',
    async (scenario) => {
      await expect(create(params(scenario))).rejects.toThrow();
    },
  );
  // 【補足】Claude 型の相手に対し、ホストの auto-edit が相手の acceptEdits として伝わること。
  it('drives the peer-advertised acceptEdits mode for a host auto-edit approval (R11-3)', async () => {
    const options = params('claude-modes');
    options.approvalMode = 'auto-edit';
    const executor = await create(options);
    await executor.execute(context());
    // The peer is told 'acceptEdits' (its own vocabulary), never the qwen-only
    // 'auto'/'auto-edit' token — the fixture echoes the mode it received.
    //
    // 日本語
    // 相手には（相手自身の語彙である）'acceptEdits' が伝えられ、qwen 専用の 'auto'/'auto-edit' は
    // 決して伝えられない。fixture は受け取ったモードをそのままエコーする。
    expect(executor.getFinalText()).toContain('MODE:acceptEdits');
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
  });
  // 【補足】Claude 型の相手に対し、ホストの yolo が相手の bypassPermissions として伝わること。
  it('drives the peer-advertised bypassPermissions mode for a host yolo approval (R11-3)', async () => {
    const options = params('claude-modes');
    options.approvalMode = 'yolo';
    const executor = await create(options);
    await executor.execute(context());
    expect(executor.getFinalText()).toContain('MODE:bypassPermissions');
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
  });
  it('refuses creation when the peer advertises no mode for the host bypass policy (R11-3)', async () => {
    // The default fixture advertises only default+plan; a host yolo approval
    // maps to the bypass policy, which has no advertised alias → connect must
    // fail loudly (naming the policy), never silently weaken the mode.
    //
    // 日本語
    // 既定の fixture は default と plan しか提示しない。ホストの yolo 承認は bypass ポリシーに対応するが、
    // 提示された別名が無いため、接続は（ポリシー名を示して）はっきり失敗しなければならず、
    // 黙ってモードを弱めてはならない。
    const options = params();
    options.approvalMode = 'yolo';
    await expect(create(options)).rejects.toThrow(/bypass/);
  });
  it('selects the qwen peer auto-edit mode for a host auto-edit approval (R11-3)', async () => {
    // A qwen-vocabulary peer advertises auto-edit (NOT the Claude-only
    // acceptEdits), so the old hard-coded 'acceptEdits' id made connect() throw
    // and killed the delegation. The policy token + alias selection must find
    // the peer's own auto-edit id and connect must succeed.
    //
    // 日本語
    // qwen の語彙を使う相手は（Claude 専用の acceptEdits ではなく）auto-edit を提示するため、以前の
    // ハードコードされた 'acceptEdits' の ID では connect() が例外を投げ、委譲が失敗していた。
    // ポリシートークンと別名選択によって相手自身の auto-edit の ID を見つけ、接続が成功しなければならない。
    const options = params('qwen-modes');
    options.approvalMode = 'auto-edit';
    const executor = await create(options);
    await executor.execute(context());
    expect(executor.getFinalText()).toContain('MODE:auto-edit');
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
  });
  it('selects the qwen peer yolo mode for a host yolo approval, never a weaker auto (R11-3)', async () => {
    // The old mapping sent host yolo → 'auto', which a qwen peer accepted —
    // silently running a YOLO delegation in the strictly weaker AUTO mode (and
    // against a Claude peer, 'auto' is not advertised, so it threw). The bypass
    // policy must select the peer's yolo id.
    //
    // 日本語
    // 以前の対応付けではホストの yolo を 'auto' として送っており、qwen の相手はそれを受け入れていた。
    // つまり YOLO の委譲が、より弱い AUTO モードで黙って実行されていた（Claude の相手では 'auto' が
    // 提示されないため例外になっていた）。bypass ポリシーは相手の yolo の ID を選ばなければならない。
    const options = params('qwen-modes');
    options.approvalMode = 'yolo';
    const executor = await create(options);
    await executor.execute(context());
    expect(executor.getFinalText()).toContain('MODE:yolo');
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
  });
  // 【補足】ハンドシェイク（初期化・セッション作成・モード設定）で相手が応答しない場合、
  // タイムアウト（INIT_TIMEOUT_MS = 10 秒）で打ち切り、子プロセスを回収すること。テスト上限は 15 秒。
  it.each(['init-hang', 'session-hang', 'mode-hang'])(
    'bounds and reaps a %s handshake',
    async (scenario) => {
      await expect(create(params(scenario))).rejects.toThrow('timed out');
    },
    15000,
  );
  // 【補足】prompt 中に相手が終了・stdout を閉じた場合、ERROR イベントのリスナーが無くても
  // execute() が reject し、終了モードが ERROR になること（未処理のまま固まらない）。
  it.each(['prompt-exit', 'prompt-close'])(
    'rejects %s without an error listener',
    async (scenario) => {
      const executor = await create(params(scenario));
      await expect(executor.execute(context())).rejects.toThrow();
      expect(executor.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
    },
  );
  // 【補足】停止理由が max_tokens（出力上限で打ち切り）や未知の値の場合、成功（GOAL）と
  // みなさず ERROR にすること。途中で切れた回答を完了として親に渡さないため。
  it.each(['max-tokens', 'unknown-stop'])(
    'never certifies %s as success',
    async (scenario) => {
      const executor = await create(params(scenario));
      await executor.execute(context());
      expect(executor.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
    },
  );
  // 【補足】継続入力（executeExternalInputs）で、文字列入力と通知（notification）入力の両方が
  // 相手に届き、EXTERNAL_MESSAGE が記録されること。resetStats: false なら統計が累積し（2 ラウンド）、
  // 次の新規 execute() では統計がリセットされることも確認する。
  it('preserves both external-input variants and updates continuation lifecycle and stats', async () => {
    const options = params('continuation-refusal');
    const finish = vi.fn();
    const external = vi.fn();
    options.eventEmitter!.on(AgentEventType.FINISH, finish);
    options.eventEmitter!.on(AgentEventType.EXTERNAL_MESSAGE, external);
    const executor = await create(options);
    await executor.execute(context('first'));
    await executor.executeExternalInputs(
      ['second', { kind: 'notification', text: 'notice' }],
      undefined,
      { resetStats: false },
    );
    expect(executor.getFinalText()).toBe('second|notice');
    // The continuation peer returned ACP `refusal` — the agent declined, which
    // is a failure the parent must see, not a user cancel (R6-2).
    //
    // 日本語
    // 継続ターンで相手は ACP の `refusal` を返した。これはエージェントが断ったということであり、
    // ユーザーによるキャンセルではなく、親が把握すべき失敗である（R6-2）。
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
    expect(executor.getExecutionSummary()).toMatchObject({
      rounds: 2,
      totalToolCalls: 2,
    });
    expect(finish).toHaveBeenCalledTimes(2);
    expect(external).toHaveBeenCalledTimes(2);
    await executor.execute(context('fresh'));
    expect(executor.getExecutionSummary()).toMatchObject({
      rounds: 1,
      totalToolCalls: 1,
    });
  });
  // 【補足】常駐する外部エージェントで、2 回目以降の execute()（継続ターン）のタスクが
  // ユーザー側の発言として EXTERNAL_MESSAGE で記録されること（1 回目は二重記録しない）。
  it('records the user-side transcript entry on a continuation execute() turn', async () => {
    const options = params();
    const external = vi.fn();
    options.eventEmitter!.on(AgentEventType.EXTERNAL_MESSAGE, external);
    const executor = await create(options);
    await executor.execute(context('first'));
    // The first turn's task is seeded into the transcript as the initial user
    // prompt by the dispatcher, so execute() must not double-record it.
    //
    // 日本語
    // 最初のターンのタスクはディスパッチャーが最初のユーザープロンプトとして会話記録（transcript）に
    // 入れるため、execute() で二重に記録してはならない。
    expect(external).not.toHaveBeenCalled();
    await executor.execute(context('second'));
    // A resident external agent re-invoked per incoming user message must
    // record each continuation task, or the JSONL transcript loses every
    // message after the first and round 2 shows an answer to an unasked
    // question (R6-1). The in-process sibling emits the same event.
    //
    // 日本語
    // ユーザーのメッセージが届くたびに呼び直される常駐の外部エージェントは、継続タスクを毎回記録しなければ
    // ならない。そうしないと JSONL の会話記録から最初以降のメッセージがすべて失われ、2 ラウンド目には
    // 誰も尋ねていない質問への回答が表示されてしまう（R6-1）。プロセス内実行の同等実装も同じイベントを出す。
    expect(external).toHaveBeenCalledTimes(1);
    expect(external).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'message', text: 'second' }),
    );
  });
  // 【補足】ツール実行中のままターンがキャンセルされた場合、開いたままのツール呼び出しを
  // 「失敗」として締めくくる（TOOL_RESULT と TOOL_RESPONSES_FINALIZED を出す）こと。
  it('flushes a tool call left open when the turn is cancelled', async () => {
    const options = params('tool-open-hang');
    const results = vi.fn();
    const finalized = vi.fn();
    options.eventEmitter!.on(AgentEventType.TOOL_RESULT, results);
    options.eventEmitter!.on(
      AgentEventType.TOOL_RESPONSES_FINALIZED,
      finalized,
    );
    const abort = new AbortController();
    // Cancel once the peer's in-progress tool_call has been recorded, so the
    // turn ends with that tool still open (R7-3).
    //
    // 日本語
    // 相手の実行中 tool_call が記録された時点でキャンセルし、そのツールが開いたままの状態で
    // ターンが終わるようにする（R7-3）。
    options.eventEmitter!.on(AgentEventType.TOOL_CALL, () => abort.abort());
    const executor = await create(options);
    await executor.execute(context(), abort.signal);
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.CANCELLED);
    // The open tool gets a terminal failed TOOL_RESULT + a finalized response,
    // so the inline frame / Web Shell row stop showing it as executing, the
    // JSONL functionCall is paired, and the FINISH totals sum.
    //
    // 日本語
    // 開いたままのツールには、終端の失敗 TOOL_RESULT と確定済みレスポンスが与えられる。
    // これにより、インライン表示枠や Web Shell の行が実行中表示をやめ、JSONL の functionCall に対応する
    // レスポンスが揃い、FINISH の合計値も整合する。
    expect(results).toHaveBeenCalledWith(
      expect.objectContaining({ callId: 'open-1', success: false }),
    );
    expect(finalized).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({
            callId: 'open-1',
            responseParts: [
              expect.objectContaining({
                functionResponse: expect.objectContaining({ id: 'open-1' }),
              }),
            ],
          }),
        ],
      }),
    );
    const summary = executor.getExecutionSummary();
    expect(summary.totalToolCalls).toBe(1);
    expect(summary.failedToolCalls).toBe(1);
    expect(summary.successfulToolCalls).toBe(0);
  });
  // 【補足】setExternalMessageProvider で登録したキュー（親から届いたメッセージ）に未送信があれば、
  // 完了を報告する前に追加ラウンドで相手へ送ること（ここでは 'queued' が 2 ラウンド目で届く）。
  it('drains registered external messages before reporting completion', async () => {
    const executor = await create(params());
    const provider = vi
      .fn()
      .mockReturnValueOnce(['queued'])
      .mockReturnValue([]);
    executor.setExternalMessageProvider(provider);
    await executor.execute(context('first'));
    expect(executor.getFinalText()).toContain('queued');
    expect(executor.getExecutionSummary().rounds).toBe(2);
  });
  // 【補足】ここから数件は「時間予算（wall time、max_time_minutes）」のテスト。Date.now をスパイして
  // 時計を進め、さらに executor 内部の connection を差し替えて prompt 呼び出しを数えられるようにする
  // （`as unknown as {...}` で private フィールドに無理やりアクセスしている）。
  it('does not dispatch a continuation prompt once the wall-time budget is spent (R9-1)', async () => {
    const options = params();
    // An explicit cap: an absent max_time_minutes now means "no cap" (R10-5), so
    // the budget logic this test exercises needs a real value.
    //
    // 日本語
    // 明示的な上限を設定する: max_time_minutes が無い場合は現在「上限なし」を意味する（R10-5）ため、
    // このテストで検証する予算ロジックには実際の値が必要。
    options.runConfig.max_time_minutes = 10;
    const executor = await create(options);
    // Stub the connection so prompt() is countable and resolves end_turn
    // immediately; the first prompt also advances the mocked clock past the
    // 10-minute budget, simulating a peer that consumed the whole wall time on
    // round 1. A message is queued, so without a budget check the loop would
    // dispatch round 2 with `remaining` clamped to 0 — billing a prompt it then
    // abandons (wait's 0ms timer rejects with ExternalAgentTimeoutError) and
    // killing the peer in dispose(), after emitInputs already recorded the
    // queued message as delivered. The guard must stop before that dispatch.
    //
    // 日本語
    // prompt() を数えられ、すぐに end_turn で解決するよう接続をスタブ化する。最初の prompt では
    // モックした時計を 10 分の予算より先に進め、相手が 1 ラウンド目で予算を使い切った状況を再現する。
    // メッセージがキューにあるので、予算チェックが無いとループは `remaining` を 0 に切り詰めたまま
    // 2 ラウンド目を送ってしまう。すると課金されるプロンプトを送った直後に放棄し（wait の 0ms タイマーが
    // ExternalAgentTimeoutError で reject）、dispose() で相手を kill することになる。しかもその時点で
    // emitInputs はキューのメッセージを配信済みと記録済み。ガードはその送信の前に止めなければならない。
    const realNow = Date.now();
    let mockNow = realNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => mockNow);
    const prompt = vi.fn().mockImplementation(() => {
      mockNow = realNow + 11 * 60_000;
      return Promise.resolve({ stopReason: 'end_turn' });
    });
    (
      executor as unknown as {
        connection: { prompt: typeof prompt; cancel: () => Promise<void> };
      }
    ).connection = { prompt, cancel: async () => {} };
    executor.setExternalMessageProvider(
      vi.fn().mockReturnValueOnce(['queued']).mockReturnValue([]),
    );
    await executor.execute(context('first'));
    // Removing the budget guard turns both red: round 2 dispatches (prompt is
    // called twice) and resolves end_turn against the empty queue, so the turn
    // ends GOAL instead of TIMEOUT.
    //
    // 日本語
    // 予算ガードを消すと両方が赤になる: 2 ラウンド目が送られ（prompt が 2 回呼ばれる）、空のキューに
    // 対して end_turn で解決するため、ターンが TIMEOUT ではなく GOAL で終わる。
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
    nowSpy.mockRestore();
  });
  // 【補足】予算切れで送れないメッセージを、キューから取り出したり配信済みと記録したりしないこと。
  // 取り出してしまうとメッセージが誰にも届かず消える（データ損失）。
  it('does not drain or record a queued message it has no budget to dispatch (R10-4)', async () => {
    const options = params();
    options.runConfig.max_time_minutes = 10;
    const delivered: unknown[] = [];
    options.eventEmitter!.on(AgentEventType.EXTERNAL_MESSAGE, (event) =>
      delivered.push(event),
    );
    const executor = await create(options);
    // Spend the budget during round 1 (the R9-1 construction) and back the
    // provider with a mutable queue that drains destructively, like
    // registry.drainMessages. Round 1 returns end_turn with a message waiting.
    //
    // 日本語
    // 1 ラウンド目で予算を使い切らせ（R9-1 と同じ構成）、registry.drainMessages のように
    // 取り出すと中身が消える可変キューでプロバイダーを実装する。1 ラウンド目はメッセージが待っている
    // 状態で end_turn を返す。
    const realNow = Date.now();
    let mockNow = realNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => mockNow);
    const prompt = vi.fn().mockImplementation(() => {
      mockNow = realNow + 11 * 60_000;
      return Promise.resolve({ stopReason: 'end_turn' });
    });
    (
      executor as unknown as {
        connection: { prompt: typeof prompt; cancel: () => Promise<void> };
      }
    ).connection = { prompt, cancel: async () => {} };
    const queue = ['USER MESSAGE FROM PARENT'];
    const provider = vi.fn().mockImplementation(() => queue.splice(0));
    executor.setExternalMessageProvider(provider);
    await executor.execute(context('first'));
    // The budget is spent before round 2, so the loop must break BEFORE the
    // destructive drain: the queue still holds the message, the provider was
    // never called, and no EXTERNAL_MESSAGE certified a delivery that never
    // reached the peer. Removing the pre-drain budget/abort check turns these
    // red — the queue empties, the provider runs, and the message is recorded as
    // delivered while `next` is dropped at the round-top guard.
    //
    // 日本語
    // 2 ラウンド目の前に予算が尽きているので、ループは破壊的な取り出しの「前」に抜けなければならない:
    // キューにはメッセージが残り、プロバイダーは一度も呼ばれず、相手に届かなかった配信を EXTERNAL_MESSAGE
    // で配信済みと記録しない。取り出し前の予算/中断チェックを消すとこれらが赤になる — キューが空になり、
    // プロバイダーが実行され、メッセージは配信済みと記録される一方で `next` はラウンド先頭のガードで捨てられる。
    expect(queue).toEqual(['USER MESSAGE FROM PARENT']);
    expect(provider).not.toHaveBeenCalled();
    expect(delivered).toEqual([]);
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
    nowSpy.mockRestore();
  });
  // 【補足】resetStats: false の継続ターンでは、時間予算をターンごとではなく委譲全体で累積して
  // 適用すること（継続を繰り返して上限を無限に延長できないようにする）。
  it('enforces the wall-time budget cumulatively across resetStats:false continuations (R11-2)', async () => {
    const options = params();
    options.runConfig.max_time_minutes = 10;
    const executor = await create(options);
    const realNow = Date.now();
    let mockNow = realNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => mockNow);
    // Each prompt burns 7 of the 10 budget minutes (mocked clock), resolving
    // end_turn immediately so wait() never times out the in-flight round.
    //
    // 日本語
    // 各 prompt は 10 分の予算のうち 7 分を消費し（モックした時計）、すぐに end_turn で解決するので、
    // wait() が実行中のラウンドをタイムアウトさせることはない。
    const prompt = vi.fn().mockImplementation(() => {
      mockNow += 7 * 60_000;
      return Promise.resolve({ stopReason: 'end_turn' });
    });
    (
      executor as unknown as {
        connection: { prompt: typeof prompt; cancel: () => Promise<void> };
      }
    ).connection = { prompt, cancel: async () => {} };
    // Turn 1 (fresh, resetStats default): burns 7min < 10min cap, ends GOAL.
    // ターン 1（新規、resetStats は既定値）: 7 分 < 上限 10 分なので GOAL で終わる。
    await executor.execute(context('first'));
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
    // Turn 2 (continuation, stats preserved): the cumulative clock starts at
    // 7min, leaving only 3min. Its prompt burns 7min more, pushing the
    // cumulative elapsed (14min) past the 10min cap, so the turn is cut off
    // TIMEOUT. Without subtracting this.durationMs, turn 2 would get a fresh
    // per-turn 10min budget, its 7min prompt would fit, and it would end GOAL —
    // a continued agent overrunning the whole-delegation cap.
    //
    // 日本語
    // ターン 2（継続、統計を保持）: 累積の時計は 7 分から始まり、残りは 3 分だけ。その prompt がさらに
    // 7 分消費し、累積経過時間（14 分）が上限 10 分を超えるので、ターンは TIMEOUT で打ち切られる。
    // this.durationMs を差し引かないと、ターン 2 はターン単位で新たに 10 分の予算を得て、7 分の prompt が
    // 収まり GOAL で終わってしまう — 継続されたエージェントが委譲全体の上限を超過することになる。
    await executor.execute(context('second'), undefined, { resetStats: false });
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
    nowSpy.mockRestore();
  });
  // 【補足】システムプロンプト（サブエージェント定義の指示）は最初のターンにだけタスクと一緒に送り、
  // 同じセッションの継続ターンではタスクだけを送ること（トークンの無駄な重複を防ぐ）。
  it('sends the system-prompt bundle only on the first turn, not continuations (R12-1)', async () => {
    const options = params();
    options.promptConfig.systemPrompt = 'SYSTEM PROMPT SENTINEL';
    const executor = await create(options);
    const payloads: string[][] = [];
    const prompt = vi
      .fn()
      .mockImplementation((p: { prompt: Array<{ text: string }> }) => {
        payloads.push(p.prompt.map((block) => block.text));
        return Promise.resolve({ stopReason: 'end_turn' });
      });
    (
      executor as unknown as {
        connection: { prompt: typeof prompt; cancel: () => Promise<void> };
      }
    ).connection = { prompt, cancel: async () => {} };
    // Turn 1: the bundle (system + task) is the only channel the instruction has.
    // ターン 1: 指示を伝える手段はこのまとまり（システム + タスク）しかない。
    await executor.execute(context('first'));
    // Turn 2 (continuation on the same live session): only the task is sent —
    // the session already holds the bundle. Re-sending it would duplicate the
    // whole bundle per turn. Removing the gate turns this red (turn 2 gets 2
    // blocks again).
    //
    // 日本語
    // ターン 2（同じ生きたセッションでの継続）: タスクだけを送る — セッションはすでにまとまりを保持している。
    // 再送するとターンごとにまとまり全体が重複する。この条件分岐を消すとこれが赤になる
    // （ターン 2 で再び 2 ブロック送られる）。
    await executor.execute(context('second'));
    expect(payloads.length).toBe(2);
    expect(payloads[0].length).toBe(2);
    expect(payloads[0][0]).toContain('SYSTEM PROMPT SENTINEL');
    expect(payloads[0][1]).toBe('first');
    expect(payloads[1]).toEqual(['second']);
  });
  // 【補足】自動メモリのカタログ（getAutoMemoryContext）は、システムプロンプトを送る最初のターンに限り
  // タスクの後ろに付けること。システムプロンプトが無い場合や継続ターンでは付けない。
  // payloads[0]=システムあり1回目、[1]=システムあり2回目、[2]=システムなし1回目。
  it('delivers the memory catalog after the task on the first turn only when a system prompt is sent', async () => {
    const withSystem = params();
    withSystem.promptConfig.systemPrompt = 'SYSTEM PROMPT SENTINEL';
    vi.spyOn(withSystem.runtimeContext, 'getAutoMemoryContext').mockReturnValue(
      'CATALOG SENTINEL',
    );
    const withoutSystem = params();
    vi.spyOn(
      withoutSystem.runtimeContext,
      'getAutoMemoryContext',
    ).mockReturnValue('CATALOG SENTINEL');
    const payloads: string[][] = [];
    const prompt = vi
      .fn()
      .mockImplementation((p: { prompt: Array<{ text: string }> }) => {
        payloads.push(p.prompt.map((block) => block.text));
        return Promise.resolve({ stopReason: 'end_turn' });
      });
    for (const options of [withSystem, withoutSystem]) {
      const executor = await create(options);
      (
        executor as unknown as {
          connection: { prompt: typeof prompt; cancel: () => Promise<void> };
        }
      ).connection = { prompt, cancel: async () => {} };
      await executor.execute(context('first'));
      if (options === withSystem) await executor.execute(context('second'));
    }
    expect(payloads.length).toBe(3);
    expect(payloads[0].slice(1)).toEqual(['first', 'CATALOG SENTINEL']);
    expect(payloads[1]).toEqual(['second']);
    expect(payloads[2]).toEqual(['first']);
  });
  // 【補足】予算切れで継続ターンが送信前に打ち切られた場合、そのターンの入力（'second'）を
  // 配信済みとして記録しないこと（記録の emit は予算ガードの後に置く必要がある）。
  it('does not record entry inputs as delivered when the budget guard breaks a continuation (R12-2)', async () => {
    const options = params();
    options.runConfig.max_time_minutes = 10;
    const executor = await create(options);
    const realNow = Date.now();
    let mockNow = realNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => mockNow);
    // Turn 1's single prompt burns 11 minutes — past the 10-minute cap.
    // ターン 1 の唯一の prompt が 11 分消費する — 上限 10 分を超える。
    const prompt = vi.fn().mockImplementation(() => {
      mockNow += 11 * 60_000;
      return Promise.resolve({ stopReason: 'end_turn' });
    });
    (
      executor as unknown as {
        connection: { prompt: typeof prompt; cancel: () => Promise<void> };
      }
    ).connection = { prompt, cancel: async () => {} };
    const delivered: string[] = [];
    options.eventEmitter!.on(AgentEventType.EXTERNAL_MESSAGE, (event) => {
      delivered.push(String((event as { text?: unknown }).text));
    });
    // Turn 1 ends via the round-bottom budget guard (TIMEOUT); durationMs=11min.
    // ターン 1 はラウンド末尾の予算ガードで終わる（TIMEOUT）。durationMs=11 分。
    await executor.execute(context('first'));
    expect(prompt).toHaveBeenCalledTimes(1);
    // Turn 2 (continuation, resetStats:false): the cumulative budget is already
    // spent, so the round-top guard breaks TIMEOUT before any dispatch. The entry
    // input ('second') must NOT be recorded as delivered — the peer never gets
    // it. Moving the emit back above the guard turns this red (delivered becomes
    // ['second']).
    //
    // 日本語
    // ターン 2（継続、resetStats:false）: 累積予算はすでに尽きているので、ラウンド先頭のガードが送信前に
    // TIMEOUT で抜ける。入力（'second'）は相手に届かないので、配信済みとして記録してはならない。
    // emit をガードより上に戻すとこれが赤になる（delivered が ['second'] になる）。
    await executor.execute(context('second'), undefined, { resetStats: false });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual([]);
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
    nowSpy.mockRestore();
  });
  // 【補足】開始時点ですでに中断（abort）済みのシグナルなら、prompt を送らずに CANCELLED で終わること。
  it('does not send a prompt for an already-aborted turn', async () => {
    const executor = await create(params('prompt-exit'));
    await executor.execute(context(), AbortSignal.abort());
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.CANCELLED);
    expect(executor.getFinalText()).toBe('');
  });
  // 【補足】応答しない相手への継続入力を、50ms 後の中断でキャンセルし、回収できること。
  it('cancels and reaps an uncooperative continuation', async () => {
    const executor = await create(params('prompt-hang'));
    const abort = new AbortController();
    const running = executor.executeExternalInputs(['continue'], abort.signal);
    setTimeout(() => abort.abort(), 50);
    await running;
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.CANCELLED);
  });
  // 【補足】max_time_minutes（ここでは約 60ms）を超えたら TIMEOUT で打ち切ること。
  it('enforces the configured wall time', async () => {
    const options = params('prompt-hang');
    options.runConfig.max_time_minutes = 0.001;
    const executor = await create(options);
    await executor.execute(context());
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
  });
  // 【補足】タイムアウトでターン終了を宣言した後（dispose の SIGTERM 猶予中）に届いた
  // 遅延イベントを捨てること。遅れて届いた本文やツール完了が結果・統計に混ざらないようにする。
  it('drops session updates that arrive after a timeout declared the turn over', async () => {
    const options = params('late-after-timeout');
    options.runConfig.max_time_minutes = 0.002; // 120ms budget （120ms の予算）
    const executor = await create(options);
    await executor.execute(context());
    // The turn times out at ~120ms; the SIGTERM-resistant peer then emits a
    // chunk and a completing tool_call at ~400ms, during dispose's grace window
    // while `executing` is still true and `cancelled` is false (the timeout path
    // never sets it). The widened guard must drop them, so the late text never
    // reaches finalText (the TIMEOUT path hands it to the parent verbatim) and
    // the late tool never inflates the FINISH totals (R8-1).
    //
    // 日本語
    // ターンは約 120ms でタイムアウトする。その後 SIGTERM を無視する相手が約 400ms 時点で本文チャンクと
    // 完了する tool_call を送る。これは dispose の猶予期間中で、`executing` はまだ true、`cancelled` は false
    // （タイムアウト経路では設定されない）。拡張されたガードがそれらを捨てるので、遅れた本文は finalText に
    // 入らず（TIMEOUT 経路では finalText がそのまま親に渡される）、遅れたツールが FINISH の合計を
    // 水増しすることもない（R8-1）。
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
    expect(executor.getFinalText()).not.toContain('LATE_AFTER_TIMEOUT');
    expect(executor.getExecutionSummary().totalToolCalls).toBe(0);
    expect(executor.getExecutionSummary().successfulToolCalls).toBe(0);
  }, 15000);
  // 【補足】setTimeout をスパイし、10 分（約 600000ms）のタイマーが設定されていないことで
  // 「既定の時間上限が無い」ことを確認する。
  it('installs no wall-time deadline when max_time_minutes is absent (R10-5)', async () => {
    // An absent max_time_minutes means "no cap" everywhere else in the codebase
    // (agent-core installs no timer when maxTimeMinutes is falsy), so the
    // external executor must not borrow a 10-minute default: that would make the
    // same definition behave differently based only on whether it declares an
    // executor, and would make a TIMEOUT turn — handed to the parent as the
    // answer with no truncation marker — reachable by default. wait() already
    // treats an undefined budget as "no timer". Reinstating `?? 10` turns this
    // red (a ~600000ms timer is installed).
    //
    // 日本語
    // max_time_minutes が無いことはコードベースの他の場所すべてで「上限なし」を意味する（agent-core は
    // maxTimeMinutes が falsy ならタイマーを設定しない）。そのため外部 executor が 10 分の既定値を
    // 借りてはならない: 同じ定義が executor を宣言しているかどうかだけで振る舞いが変わり、しかも
    // 切り詰めマーカー無しで回答として親に渡される TIMEOUT のターンが既定で発生しうるようになってしまう。
    // wait() はすでに予算 undefined を「タイマーなし」として扱う。`?? 10` を復活させるとこれが赤になる
    // （約 600000ms のタイマーが設定される）。
    const executor = await create(params());
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await executor.execute(context());
    const tenMinute = timers.mock.calls.find(
      ([, delay]) =>
        typeof delay === 'number' && delay > 599_000 && delay <= 600_000,
    );
    expect(tenMinute).toBeUndefined();
  });
  // 【補足】dispose 時に「プロセスツリーが消えたことを証明できない」エラーが出た場合、
  // ERROR イベントで報告しつつ、dispose 自体は例外を投げずに完了すること。
  it('reports an unproven process tree on disposal instead of swallowing it (R10-3)', async () => {
    const options = params();
    const errors: string[] = [];
    options.eventEmitter!.on(AgentEventType.ERROR, (event) =>
      errors.push(String((event as { error?: unknown }).error)),
    );
    const executor = await create(options);
    // Stub the tracked child so terminate() reaps the real peer first (no leaked
    // subprocess) and then rejects with the snapshot-race proof error — the shape
    // acp-bridge raises when the root exited before the tree was enumerated, so a
    // detached descendant may survive. dispose() must report it (not swallow it
    // silently) and must NOT rethrow: it is awaited between the turn's
    // terminal-state classification and the return, so rethrowing would replace a
    // classified TIMEOUT/CANCELLED with a thrown ERROR.
    //
    // 日本語
    // 追跡中の子プロセスをスタブ化し、terminate() がまず本物の相手を回収した上で（サブプロセスを漏らさない）、
    // スナップショット競合の証明エラーで reject するようにする。これは親がツリー列挙前に終了したときに
    // acp-bridge が出す形で、切り離された子孫が生き残っている可能性がある。dispose() はこれを（黙って
    // 握りつぶさずに）報告しなければならず、かつ再スローしてはならない: dispose() はターンの終了状態の
    // 分類と return の間で await されるため、再スローすると分類済みの TIMEOUT/CANCELLED が投げられた
    // ERROR に置き換わってしまう。
    const real = (
      executor as unknown as { child: { terminate: () => Promise<void> } }
    ).child;
    (
      executor as unknown as { child: { terminate: () => Promise<void> } }
    ).child = {
      terminate: async () => {
        await real.terminate().catch(() => {});
        throw new Error(
          'ACP child pid=4242 exited before its initial process-tree snapshot completed',
        );
      },
    };
    await expect(executor.dispose!()).resolves.toBeUndefined();
    expect(errors.some((message) => message.includes('not proven gone'))).toBe(
      true,
    );
  });
  // 【補足】max_turns（内部のターン数上限）は外部エージェントの内部動作を制御できず守らせられないため、
  // 指定されていたら生成時に拒否すること。
  it('refuses an unenforceable internal turn limit', async () => {
    const options = params();
    options.runConfig.max_turns = 1;
    await expect(create(options)).rejects.toThrow('max_turns');
  });
  // 【補足】不正な max_time_minutes（NaN・無限大・負・0・極端に大きい値）は、子プロセスを起動する前に
  // 拒否すること。存在しないコマンドを指定し、起動まで進んでいないことも担保している。
  it.each([NaN, Infinity, -1, 0, 100_000])(
    'rejects invalid timeout %s before spawning',
    async (minutes) => {
      const options = params();
      options.spec.command = '/nonexistent/external-agent';
      options.runConfig.max_time_minutes = minutes;
      await expect(create(options)).rejects.toThrow('max_time_minutes');
    },
  );
  // 【補足】START イベントのリスナーが例外を投げたら、その例外で execute() を失敗させ、
  // executor を閉じる（以降の execute() は 'closed' で失敗）こと。
  it('cleans up when a START subscriber throws', async () => {
    const options = params();
    options.eventEmitter!.on(AgentEventType.START, () => {
      throw new Error('start listener failed');
    });
    const executor = await create(options);
    await expect(executor.execute(context())).rejects.toThrow(
      'start listener failed',
    );
    await expect(executor.execute(context())).rejects.toThrow('closed');
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
  });
  // 【補足】ここから権限要求（session/request_permission）の橋渡しのテスト。fixture は rawInput に
  // `rm -rf ./build` を持つ Write ツールの権限を求め、受け取った結果を本文としてエコーする。
  // 相手が AskUserQuestion（ユーザーへの質問ツール）の権限を求めた場合は、ユーザーに承認ダイアログを出さず
  // 拒否する（外部エージェントの対話的な質問はホスト経由で中継できないため【推測】）。
  it.each(['permission-question', 'permission-question-snake'])(
    'denies routed interactive question %s',
    async (scenario) => {
      const options = params(scenario);
      const approval = vi.fn();
      options.eventEmitter!.on(AgentEventType.TOOL_WAITING_APPROVAL, approval);
      const executor = await create(options);
      await executor.execute(context());
      // Denies the TOOL (selects reject_once), not the TURN (`cancelled`).
      // ターン（`cancelled`）ではなく、ツールを拒否する（reject_once を選ぶ）。
      expect(JSON.parse(executor.getFinalText())).toEqual([
        { outcome: { outcome: 'selected', optionId: 'no' } },
      ]);
      expect(approval).not.toHaveBeenCalled();
    },
  );
  // 【補足】承認ダイアログを出すリスナーが居なければ、安全側に倒して拒否すること。
  it('denies when no approval listener exists', async () => {
    const executor = await create(params('permission'));
    await executor.execute(context());
    expect(JSON.parse(executor.getFinalText())).toEqual([
      { outcome: { outcome: 'selected', optionId: 'no' } },
    ]);
  });
  // 【補足】ユーザーが承認ダイアログでキャンセルしても、ターン全体ではなくそのツールだけを拒否すること。
  it('denies the TOOL, not the TURN, when the user explicitly cancels (R8-3)', async () => {
    const options = params('permission');
    options.eventEmitter!.on(
      AgentEventType.TOOL_WAITING_APPROVAL,
      async (event) => event.respond(ToolConfirmationOutcome.Cancel),
    );
    const executor = await create(options);
    await executor.execute(context());
    // An explicit user rejection of this one tool selects the peer's
    // reject_once option, so the peer continues and ends the turn normally.
    // Routing Cancel to ACP `cancelled` instead would abort the whole delegated
    // turn (the peer answers stopReason `cancelled` → CANCELLED), abandoning the
    // remaining work and billing a fresh prompt to re-delegate.
    //
    // 日本語
    // ユーザーがこのツール 1 つを明示的に拒否した場合は相手の reject_once を選ぶので、相手は作業を続けて
    // ターンを普通に終える。代わりに Cancel を ACP の `cancelled` に振り向けると、委譲したターン全体が
    // 中断され（相手は stopReason `cancelled` を返す → CANCELLED）、残りの作業が放棄され、再委譲のために
    // 新たなプロンプトの費用がかかってしまう。
    expect(JSON.parse(executor.getFinalText())).toEqual([
      { outcome: { outcome: 'selected', optionId: 'no' } },
    ]);
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
  });
  // 【補足】ランタイムが権限確認の表示を禁止している（getShouldAvoidPermissionPrompts）場合は、リスナーがあっても拒否すること。
  it('denies when the runtime disallows permission prompts even with a listener', async () => {
    const options = params('permission');
    vi.spyOn(
      options.runtimeContext,
      'getShouldAvoidPermissionPrompts',
    ).mockReturnValue(true);
    const approval = vi.fn();
    options.eventEmitter!.on(AgentEventType.TOOL_WAITING_APPROVAL, approval);
    const executor = await create(options);
    await executor.execute(context());
    expect(JSON.parse(executor.getFinalText())).toEqual([
      { outcome: { outcome: 'selected', optionId: 'no' } },
    ]);
    expect(approval).not.toHaveBeenCalled();
  });
  // 【補足】通常のヘッドレス（非対話・テキスト入力）では、表示専用のリスナーがあっても応答できる人が
  // 居ないため拒否すること。
  it('denies plain headless requests despite a display-only approval listener', async () => {
    const options = params('permission');
    vi.spyOn(options.runtimeContext, 'isInteractive').mockReturnValue(false);
    vi.spyOn(
      options.runtimeContext,
      'getExperimentalZedIntegration',
    ).mockReturnValue(false);
    vi.spyOn(options.runtimeContext, 'getInputFormat').mockReturnValue(
      InputFormat.TEXT,
    );
    vi.spyOn(
      options.runtimeContext,
      'getShouldAvoidPermissionPrompts',
    ).mockReturnValue(false);
    const displayOnly = vi.fn();
    options.eventEmitter!.on(AgentEventType.TOOL_WAITING_APPROVAL, displayOnly);
    const executor = await create(options);
    await executor.execute(context());
    expect(JSON.parse(executor.getFinalText())).toEqual([
      { outcome: { outcome: 'selected', optionId: 'no' } },
    ]);
    expect(displayOnly).not.toHaveBeenCalled();
  });
  // 【補足】非対話でも stream-json 入力なら外部クライアントが承認に応答できるので、ProceedOnce で許可できること。
  it('allows stream-json approval responders', async () => {
    const options = params('permission');
    vi.spyOn(options.runtimeContext, 'isInteractive').mockReturnValue(false);
    vi.spyOn(options.runtimeContext, 'getInputFormat').mockReturnValue(
      InputFormat.STREAM_JSON,
    );
    options.eventEmitter!.on(
      AgentEventType.TOOL_WAITING_APPROVAL,
      async (event) => event.respond(ToolConfirmationOutcome.ProceedOnce),
    );
    const executor = await create(options);
    await executor.execute(context());
    expect(executor.getFinalText()).toContain('"optionId":"once"');
  });
  // 【補足】承認ダイアログに「何を許可するのか」（ツールの引数）を表示し、プレーンテキストで描画させること。
  it('carries the action arguments into the approval confirmation (R11-5)', async () => {
    const options = params('permission');
    let seenDetails:
      | { prompt?: unknown; renderPromptAsPlainText?: unknown }
      | undefined;
    options.eventEmitter!.on(
      AgentEventType.TOOL_WAITING_APPROVAL,
      async (event) => {
        seenDetails = (
          event as {
            confirmationDetails?: {
              prompt?: unknown;
              renderPromptAsPlainText?: unknown;
            };
          }
        ).confirmationDetails;
        await event.respond(ToolConfirmationOutcome.ProceedOnce);
      },
    );
    const executor = await create(options);
    await executor.execute(context());
    // The approval dialog must show WHAT the user is authorizing — the action's
    // arguments — not just the tool title and the option labels the dialog
    // already renders as buttons. The fixture peer asks permission for a Write
    // whose rawInput carries {command: 'rm -rf ./build'}. Reverting the prompt
    // back to the option-names join turns this red (no command string).
    //
    // 日本語
    // 承認ダイアログは、ユーザーが何を許可しようとしているか — アクションの引数 — を示さなければならない。
    // ツール名や、ダイアログがすでにボタンとして描画している選択肢ラベルだけでは不十分。fixture の相手は
    // rawInput に {command: 'rm -rf ./build'} を持つ Write の権限を求める。プロンプトを選択肢名の連結に
    // 戻すとこれが赤になる（コマンド文字列が無い）。
    expect(String(seenDetails?.prompt)).toContain('rm -rf ./build');
    // The payload is foreign-process text, so the dialog must render it as plain
    // text — otherwise markdown in it (a glob `**`, a `[label](url)`) is eaten
    // or mis-rendered, misrepresenting what the user approves. Removing the flag
    // turns this red. (R11-5 fix)
    //
    // 日本語
    // この内容は外部プロセス由来のテキストなので、ダイアログはプレーンテキストとして描画しなければならない。
    // そうしないと中のマークダウン（グロブの `**`、`[label](url)` など）が消えたり誤って描画されたりし、
    // ユーザーが承認する内容を誤って伝えてしまう。このフラグを消すとこれが赤になる（R11-5 の修正）。
    expect(seenDetails?.renderPromptAsPlainText).toBe(true);
  });
  // 【補足】同じ toolCallId の権限要求が 2 件同時に来た場合、取り違えないよう分離すること
  // （1 件目は承認されて 'once'、重複した 2 件目は cancelled）。また、処理済みの承認コールバックを
  // 後から呼んでも（callbacks[0]）何も起きず例外にならないことを確認する。
  it('isolates duplicate outstanding tool IDs and ignores stale approval callbacks', async () => {
    const options = params('permission-duplicate');
    const callbacks: Array<() => Promise<void>> = [];
    options.eventEmitter!.on(AgentEventType.TOOL_WAITING_APPROVAL, (event) => {
      callbacks.push(() => event.respond(ToolConfirmationOutcome.ProceedOnce));
      setTimeout(
        () => void event.respond(ToolConfirmationOutcome.ProceedOnce),
        30,
      );
    });
    const executor = await create(options);
    await executor.execute(context());
    expect(JSON.parse(executor.getFinalText())).toEqual([
      { outcome: { outcome: 'selected', optionId: 'once' } },
      { outcome: { outcome: 'cancelled' } },
    ]);
    await callbacks[0]!();
  });
  // 【補足】承認待ちの最中にターンが中断されたら、保留中の権限要求を解放して CANCELLED で終わること（ハングしない）。
  it('releases pending permission requests on cancellation', async () => {
    const options = params('permission');
    const abort = new AbortController();
    options.eventEmitter!.on(AgentEventType.TOOL_WAITING_APPROVAL, () =>
      abort.abort(),
    );
    const executor = await create(options);
    await executor.execute(context(), abort.signal);
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.CANCELLED);
  });
  // 【補足】セキュリティ: qwen-code 内部のトークン類（サーバー/デーモンのトークン等）を外部エージェントの
  // 子プロセスの環境変数に渡さないこと。fixture が環境変数を読み、すべて null であることを確認する。
  it('scrubs all internal credentials in the real child environment', async () => {
    for (const name of [
      'QWEN_SERVER_TOKEN',
      'QWEN_DAEMON_TOKEN',
      'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
      'QWEN_CODE_PRIVATE_ACP_CAPABILITY',
    ])
      vi.stubEnv(name, 'secret');
    const executor = await create(params('env'));
    await executor.execute(context());
    expect(JSON.parse(executor.getFinalText())).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });
  // 【補足】相手が SIGTERM を無視する孫プロセスを作っても、dispose() がプロセスツリー全体を確実に
  // 終了させること。process.kill(pid, 0) はシグナルを送らずに生存確認する慣用句（死んでいれば例外）。
  it('awaits verified disposal of a SIGTERM-resistant descendant', async () => {
    const executor = await create(params('tree'));
    await executor.execute(context());
    const pid = Number(executor.getFinalText());
    expect(pid).toBeGreaterThan(0);
    process.kill(pid, 0);
    await executor.dispose?.();
    expect(() => process.kill(pid, 0)).toThrow();
  }, 15000);
});
