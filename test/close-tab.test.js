const test = require('node:test');
const assert = require('node:assert/strict');
const { judgeClose, closeTab } = require('../src/close-tab');

const RULE = '─'.repeat(40);
const IDLE_PANE = `会話のログ\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts\n`;
const UNSENT_PANE = `会話のログ\n${RULE}\n❯ これ送ってない\n${RULE}\n`;
const DIALOG_PANE = `Do you want to proceed?\n❯ 1. Yes\n  2. No\n\nEsc to cancel\n`;
const SUGGEST_PANE = `会話のログ\n${RULE}\n❯ \x1b[2m次の入力候補\x1b[0m\n${RULE}\n`; // 薄い文字は入力ではない

const baseTab = (over = {}) => ({ id: 't1', name: '作業タブ', groupId: 'g1', tmuxSession: 'mimi-1', ...over });
const baseState = (tab, over = {}) => ({ tabs: [tab], groups: [{ id: 'g1', name: '📅 2026-12-10' }], ...over });
const judge = (o) => {
  const tab = o.tab || baseTab();
  return judgeClose({ tab, state: o.state || baseState(tab), runState: o.runState ?? 'waiting', paneText: o.pane ?? IDLE_PANE, watchingTabId: o.watching ?? null });
};

test('待機中で入力欄が空なら閉じてよい', () => {
  assert.deepEqual(judge({}), { ok: true, reasons: [] });
});

test('入力候補（薄い文字）だけなら未送信扱いしない', () => {
  assert.equal(judge({ pane: SUGGEST_PANE }).ok, true);
});

test('灰色（256色 235〜245）のゴーストも未送信扱いしない', () => {
  for (const c of [235, 240, 245]) {
    const pane = `会話のログ\n${RULE}\n\x1b[39m❯ \x1b[38;5;${c}m司令塔タブ見てきたから\x1b[39m\n${RULE}\n`;
    assert.equal(judge({ pane }).ok, true, `color ${c}`);
  }
});

test('デフォルト色の入力はゴーストと並んでいても未送信として検知する', () => {
  const typed = `会話のログ\n${RULE}\n\x1b[39m❯ 打った文字\x1b[38;5;240m候補\x1b[39m\n${RULE}\n`;
  assert.match(judge({ pane: typed }).reasons.join(), /未送信の文字あり（打った文字）/);
  const brighter = `会話のログ\n${RULE}\n❯ \x1b[38;5;250m明るい色の入力\x1b[39m\n${RULE}\n`; // 範囲外の色は入力扱い
  assert.equal(judge({ pane: brighter }).ok, false);
});

test('実機の形（罫線が灰色 245 で行末リセット無し）でも入力を検知し、ゴーストは無視する', () => {
  const G = `\x1b[38;5;245m${RULE}\n`;
  const real = (line) => `会話のログ\n${G}\x1b[39m❯ ${line}\n${G}\x1b[39m  ? for shortcuts\n`;
  assert.match(judge({ pane: real('打った文字') }).reasons.join(), /未送信の文字あり（打った文字）/);
  assert.equal(judge({ pane: real('\x1b[38;5;240mTry "refactor style.css"\x1b[39m') }).ok, true);
});

test('シェルだけのタブと tmux セッション無しのタブは閉じてよい', () => {
  assert.equal(judge({ runState: 'shell', pane: null }).ok, true);
  assert.equal(judgeClose({ tab: baseTab(), state: baseState(baseTab()), runState: null, paneText: null }).ok, true);
});

const refusals = [
  ['作業中', { runState: 'working' }, /作業中/],
  ['plan 停止', { runState: 'plan-stopped' }, /plan/],
  ['他プロセス', { runState: 'other-process' }, /Claude 以外/],
  ['判定不能', { runState: 'unknown' }, /判定できない/],
  ['未送信の文字', { pane: UNSENT_PANE }, /未送信/],
  ['ダイアログ', { pane: DIALOG_PANE }, /ダイアログ/],
  ['attention の印', { tab: baseTab({ attention: { kind: 'permission' } }) }, /permission/],
  ['リモート', { tab: baseTab({ remote: { host: 'x' } }) }, /リモート/],
  ['対象外', { tab: baseTab({ agentMarks: ['codex'] }) }, /対象外/],
  ['見ているタブ', { watching: 't1' }, /見ている/],
];
for (const [label, o, re] of refusals) {
  test(`拒否: ${label}`, () => {
    const r = judge(o);
    assert.equal(r.ok, false);
    assert.match(r.reasons.join(' / '), re);
  });
}

test('拒否: 画面を取得できない', () => {
  const tab = baseTab();
  const r = judgeClose({ tab, state: baseState(tab), runState: 'waiting', paneText: null });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /画面/);
});

test('拒否: 司令塔のタブ', () => {
  const tab = baseTab();
  const r = judgeClose({ tab, state: baseState(tab, { conductorTabId: 't1' }), runState: 'waiting', paneText: IDLE_PANE });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /司令塔/);
});

// ---------- closeTab（実行） ----------
const resolve = (state, ref) => state.tabs.find((t) => t.id === ref || t.name === ref);

function fakeCtx({ tab = baseTab(), runState = 'waiting', pane = IDLE_PANE, exitAfterPolls = 1, stateOver = {} } = {}) {
  let state = baseState(tab, { activeTabId: 't1', ...stateOver });
  const calls = [];
  let polls = 0;
  const ctx = {
    calls,
    records: [],
    getState: () => state,
    getTabRunState: () => runState,
    getClaudeSessions: () => ({ 'mimi-1': { sessionId: 'sess-abc', transcriptPath: '/tmp/t.jsonl' } }),
    getWatchingTabId: () => null,
    mutateState: (fn) => fn(state),
    isShellCommand: (c) => c === 'zsh',
    appendClosedRecord: (r) => ctx.records.push(r),
    now: () => new Date('2026-12-09T10:30:00Z'),
    sleep: async () => {},
    tmux: {
      capture: async () => pane,
      paneCommand: async () => (++polls >= exitAfterPolls ? 'zsh' : 'claude'),
      paneCwd: async () => "/Users/me/it's here",
      sendText: async (s, t) => calls.push(['text', s, t]),
      sendEnter: async (s) => calls.push(['enter', s]),
      kill: async (s) => calls.push(['kill', s]),
    },
  };
  return { ctx, getState: () => state };
}

test('dry_run は何もせず予定と記録を返す', async () => {
  const { ctx, getState } = fakeCtx();
  const r = await closeTab({ tab: 't1', dry_run: true }, ctx, resolve);
  assert.equal(r.ok, true);
  assert.equal(r.closed, false);
  assert.equal(r.record.claudeSessionId, 'sess-abc');
  assert.equal(r.record.group, '📅 2026-12-10');
  assert.equal(r.record.resume, `cd '/Users/me/it'\\''s here' && claude --resume sess-abc`);
  assert.equal(ctx.calls.length, 0);
  assert.equal(ctx.records.length, 0);
  assert.equal(getState().tabs.length, 1);
});

test('待機中のタブ: /exit → Enter → kill → 記録 → タブ削除', async () => {
  const { ctx, getState } = fakeCtx({ exitAfterPolls: 3 });
  const r = await closeTab({ tab: '作業タブ' }, ctx, resolve);
  assert.equal(r.closed, true);
  assert.deepEqual(ctx.calls, [['text', 'mimi-1', '/exit'], ['enter', 'mimi-1'], ['kill', 'mimi-1']]);
  assert.equal(ctx.records.length, 1);
  assert.equal(ctx.records[0].closedAt, '2026-12-09T10:30:00.000Z');
  assert.equal(getState().tabs.length, 0);
  assert.equal(getState().activeTabId, null);
});

test('/exit 後に終了しなければ中止してタブを残す（kill しない）', async () => {
  const { ctx, getState } = fakeCtx({ exitAfterPolls: Infinity });
  const r = await closeTab({ tab: 't1' }, ctx, resolve);
  assert.equal(r.closed, false);
  assert.match(r.reasons[0], /終了しなかった/);
  assert.ok(!ctx.calls.some((c) => c[0] === 'kill'));
  assert.equal(ctx.records.length, 0);
  assert.equal(getState().tabs.length, 1);
});

test('シェルのタブは /exit を送らずに閉じる', async () => {
  const { ctx, getState } = fakeCtx({ runState: 'shell', pane: null });
  const r = await closeTab({ tab: 't1' }, ctx, resolve);
  assert.equal(r.closed, true);
  assert.deepEqual(ctx.calls, [['kill', 'mimi-1']]);
  assert.equal(getState().tabs.length, 0);
});

test('拒否されたら何も触らない', async () => {
  const { ctx, getState } = fakeCtx({ pane: UNSENT_PANE });
  const r = await closeTab({ tab: 't1' }, ctx, resolve);
  assert.equal(r.ok, false);
  assert.equal(ctx.calls.length, 0);
  assert.equal(getState().tabs.length, 1);
});

test('存在しないタブはエラー', async () => {
  const { ctx } = fakeCtx();
  await assert.rejects(closeTab({ tab: 'nope' }, ctx, resolve), /見つかりません/);
});
