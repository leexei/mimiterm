// MCP の close_tab: 作業が終わったタブを閉じる。
// 判定（judgeClose）は副作用なしの純関数にして、テストで拒否パターンを網羅する。
// 実行（closeTab）は ctx 経由で tmux とディスクを触るので、テストでは ctx を差し替える。
const { unsentInputText, dialogVisible } = require('./attention');

const EXIT_WAIT_MS = 10 * 1000;
const EXIT_POLL_MS = 500;

// 閉じてよいか判定する。reasons が空なら閉じてよい。
// runState は main.js の tabRunState と同じ区分（null = tmux セッション無し）
function judgeClose({ tab, state, runState, paneText, watchingTabId }) {
  const reasons = [];
  if (state.conductorTabId === tab.id) reasons.push('司令塔のタブは閉じない');
  if (watchingTabId && watchingTabId === tab.id) reasons.push('ユーザーが今見ているタブ');
  if (tab.remote) reasons.push('リモートタブ（ssh 先の tmux。稼働状態を取れない）');
  if (tab.agentMarks?.length || tab.conductorExcluded) reasons.push('司令塔の対象外タブ（中身を読まない約束）');
  if (tab.attention?.kind) reasons.push(`入力待ちの印あり（${tab.attention.kind}）`);

  switch (runState) {
    case 'waiting':
      if (paneText == null) {
        reasons.push('画面を取得できない');
      } else {
        if (dialogVisible(paneText)) reasons.push('ダイアログが表示中');
        const unsent = unsentInputText(paneText);
        if (unsent) reasons.push(`入力欄に未送信の文字あり（${unsent.slice(0, 30)}）`);
      }
      break;
    case 'shell':
    case null: // tmux セッションが既に無いタブは、タブを消すだけ
      break;
    case 'working':
      reasons.push('作業中（呼び出し元のタブ自身もここで弾かれる）');
      break;
    case 'plan-stopped':
      reasons.push('plan モードで停止中（計画の承認待ちのことがある）');
      break;
    case 'other-process':
      reasons.push('Claude 以外のプロセスが動作中');
      break;
    default:
      reasons.push(`稼働状態を判定できない（${runState}）`);
  }
  return { ok: reasons.length === 0, reasons };
}

// 戻すための記録（claude --resume で再開できるように）
function buildRecord({ tab, state, runState, session, cwd, now }) {
  const sessionId = tab.claudeSessionId ?? session?.sessionId ?? null;
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  return {
    closedAt: now.toISOString(),
    id: tab.id,
    name: tab.name,
    group: state.groups.find((g) => g.id === tab.groupId)?.name ?? null,
    tmuxSession: tab.tmuxSession,
    runState,
    claudeSessionId: sessionId,
    transcriptPath: session?.transcriptPath ?? null,
    cwd: cwd ?? null,
    scheduledFor: tab.scheduledFor ?? null,
    badge: tab.badgeEmoji ?? null,
    resume: sessionId ? `${cwd ? `cd ${q(cwd)} && ` : ''}claude --resume ${sessionId}` : null,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ctx に要るもの: getState / getTabRunState / getClaudeSessions / getWatchingTabId / mutateState /
//   tmux: { capture(sess), paneCommand(sess), paneCwd(sess), sendText(sess, text), sendEnter(sess), kill(sess) } /
//   isShellCommand(cmd) / appendClosedRecord(record) / now() / sleep(ms)
async function closeTab(args, ctx, resolveTab) {
  const wait = ctx.sleep || sleep;
  const state = ctx.getState();
  const tab = resolveTab(state, args.tab);
  if (!tab) throw new Error(`タブが見つかりません: ${args.tab}`);
  const sess = tab.tmuxSession;
  const runState = ctx.getTabRunState(sess);
  const paneText = runState === 'waiting' ? await ctx.tmux.capture(sess) : null;
  const verdict = judgeClose({ tab, state, runState, paneText, watchingTabId: ctx.getWatchingTabId() });
  const session = ctx.getClaudeSessions()[sess];
  const cwd = runState === null ? null : await ctx.tmux.paneCwd(sess);
  const record = buildRecord({ tab, state, runState, session, cwd, now: ctx.now ? ctx.now() : new Date() });
  const steps = [
    ...(runState === 'waiting' ? ['Claude に /exit を送り、シェルに戻るのを待つ（最大10秒）'] : []),
    '閉じた記録を ~/.mimiterm/closed-tabs.jsonl に追記',
    ...(runState === null ? [] : [`tmux セッション ${sess} を終了`]),
    'タブを一覧から消す',
  ];

  if (!verdict.ok) {
    return { ok: false, closed: false, tab: tab.name, runState, reasons: verdict.reasons };
  }
  if (args.dry_run) {
    return { ok: true, closed: false, dryRun: true, tab: tab.name, runState, steps, record };
  }

  if (runState === 'waiting') {
    await ctx.tmux.sendText(sess, '/exit');
    await wait(800); // 文字と Enter を同時に送ると貼り付け扱いで Enter が消える
    await ctx.tmux.sendEnter(sess);
    let exited = false;
    for (let waited = 0; waited < EXIT_WAIT_MS; waited += EXIT_POLL_MS) {
      await wait(EXIT_POLL_MS);
      const cmd = await ctx.tmux.paneCommand(sess);
      if (cmd === null || ctx.isShellCommand(cmd)) {
        exited = true;
        break;
      }
    }
    if (!exited) {
      return {
        ok: false,
        closed: false,
        tab: tab.name,
        runState,
        reasons: ['/exit を送ったが10秒以内に Claude が終了しなかった（タブはそのまま残した。画面を確認して）'],
      };
    }
  }

  ctx.appendClosedRecord(record);
  if (runState !== null) await ctx.tmux.kill(sess);
  ctx.mutateState((s) => {
    s.tabs = s.tabs.filter((t) => t.id !== tab.id);
    if (s.activeTabId === tab.id) s.activeTabId = null;
    if (s.conductorTabId === tab.id) delete s.conductorTabId;
  });
  return { ok: true, closed: true, tab: tab.name, record };
}

module.exports = { judgeClose, buildRecord, closeTab, EXIT_WAIT_MS };
