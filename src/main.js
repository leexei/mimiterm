const { app, BrowserWindow, Menu, Notification, ipcMain, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const pty = require('node-pty');
const { TMUX, tmuxArgs, tmuxExec, tmuxExecP } = require('./tmux');
const { startMcpServer } = require('./mcp-server');
const { autoTabName } = require('./tab-name');

// macOSのfdソフトリミット既定は256で、タブ数×pty + Chromium内部だけでほぼ使い切る。
// 上限に達すると execFile(tmux/ps) が EMFILE で失敗し、稼働判定（スピナー・通知・Dockバッジ）が沈黙する
process.setFdLimit(8192);

const STATE_DIR = path.join(os.homedir(), '.mimiterm');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const SESSIONS_DIR = path.join(STATE_DIR, 'sessions');
const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

// 同期出力(DECSET 2026)を外側ターミナル(=MimiTerm)へ通すようtmuxへ宣言する。
// レンダラー側で2026をパースしてバッファ描画するため、Claude Code等の再描画がちらつかない。
// hyperlinksを宣言しないとtmuxはOSC 8を剥がして文字だけ送るため、埋め込みリンクがクリックできない
const TMUX_CONF = path.join(STATE_DIR, 'tmux.conf');
const TMUX_TERMINAL_FEATURES = 'xterm*:sync:hyperlinks';
function ensureTmuxConf() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(TMUX_CONF, `set -s terminal-features '${TMUX_TERMINAL_FEATURES}'\n`);
}
function applyTmuxSyncFeature() {
  // 既に起動中のtmuxサーバーにも反映（サーバー未起動ならエラーになるだけなので無視）
  tmuxExec(['set', '-s', 'terminal-features', TMUX_TERMINAL_FEATURES]);
}

// ---------- リモートタブ: ssh 先の tmux セッションをタブとして開く ----------
// タブに remote: { host } があれば、tmux の操作はすべて ssh 越しに行う。
// 鍵認証が通る前提（パスワード入力が要る相手は、ターミナル上で入力すれば開ける）。
// ssh の非対話シェルは Homebrew の PATH を読まないことがあるので、既知の場所を先頭に足す
const SSH = '/usr/bin/ssh';
const REMOTE_PATH_PREFIX = 'PATH=/opt/homebrew/bin:/usr/local/bin:$PATH';
const SAFE_HOST = /^[A-Za-z0-9._@:-]+$/; // user@host / ssh_config の Host 名。オプションとして解釈されないよう先頭の - は別で弾く
const SAFE_SESSION = /^[A-Za-z0-9._-]+$/;
const SSH_BATCH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5'];

function isSafeHost(host) {
  return typeof host === 'string' && SAFE_HOST.test(host) && !host.startsWith('-');
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// リモートのログインシェルが sh 系でなくても動くよう、sh -c で包む。
// リモート側の tmux にも tmuxArgs で -u を付ける: ssh の非対話シェルにはロケール環境変数が無いことが多く、
// -u なしだと一覧や probe の区切り（タブ文字）が '_' に置き換わって読めなくなる（ローカルと同じ理由）
function remoteTmuxCommand(args) {
  return `sh -c ${shellQuote(`${REMOTE_PATH_PREFIX} tmux ${tmuxArgs(args).map(shellQuote).join(' ')}`)}`;
}

// ssh 越しに tmux を叩く。'--' で宛先がオプションとして読まれないようにする
function sshTmux(host, args, cb) {
  execFile(SSH, [...SSH_BATCH_OPTS, '--', host, remoteTmuxCommand(args)], { timeout: 10000 }, cb);
}

// ssh の失敗を、画面に出せる短い文に
function sshErrorText(err, stderr) {
  if (err.killed) return '接続がタイムアウトしたよ';
  const msg = String(stderr || '').trim();
  return msg.split('\n').pop() || 'ssh に失敗したよ';
}

// tmux の操作先を振り分ける。remoteHost はタブの remote.host をレンダラーから受け取る（state.json を引かない）。
// remoteHost が渡されたのに不正なら、ローカルへ落とさず失敗させる（同名のローカルセッションを触らない）
function tmuxOn(remoteHost, args, cb) {
  if (remoteHost === undefined || remoteHost === null) return tmuxExec(args, cb);
  if (!isSafeHost(remoteHost)) {
    cb(new Error('invalid remote host'), '', '');
    return;
  }
  sshTmux(remoteHost, args, cb);
}

// 設定済みのリモート先にある tmux セッションの一覧
ipcMain.handle('remote:list-sessions', (_e, host) => {
  return new Promise((resolve) => {
    if (!isSafeHost(host)) {
      resolve({ ok: false, error: 'ホスト名に使えない文字が入っているよ' });
      return;
    }
    const fmt = '#{session_name}\t#{session_activity}\t#{session_attached}\t#{pane_current_command}';
    sshTmux(host, ['list-sessions', '-F', fmt], (err, stdout, stderr) => {
        if (err) {
          // tmux サーバーが動いていないだけなら空の一覧
          if (/no server running|error connecting to/.test(String(stderr))) resolve({ ok: true, sessions: [] });
          else resolve({ ok: false, error: sshErrorText(err, stderr) });
          return;
        }
        const sessions = String(stdout)
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const [name, activity, attached, command] = line.split('\t');
            return { name, activity: Number(activity) * 1000, attached: Number(attached) > 0, command };
          })
          .filter((s) => SAFE_SESSION.test(s.name))
          .sort((a, b) => b.activity - a.activity);
        resolve({ ok: true, sessions });
    });
  });
});

const ptys = new Map(); // tabId -> IPty

function defaultState() {
  // toISOStringはUTCで、JSTの0時〜9時に日付がズレるためローカル日付を使う
  const today = new Date().toLocaleDateString('sv-SE');
  const groupId = 'g-' + Date.now().toString(36);
  return {
    groups: [{ id: groupId, name: `📅 ${today}`, collapsed: false }],
    tabs: [],
    activeTabId: null,
  };
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return defaultState();
  }
}

function saveState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // hook等の外部プロセスが読むので、書きかけを見せないようアトミックに置き換える
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

// main側からのstate変更はディスクを直接更新し、レンダラーへpushして即時反映する
function mutateState(fn) {
  const state = loadState();
  const result = fn(state);
  saveState(state);
  if (win && !win.isDestroyed()) win.webContents.send('state:reload', state);
  return result;
}

app.setName('MimiTerm');

function buildMenu() {
  const template = [
    {
      label: 'MimiTerm',
      submenu: [
        { label: 'MimiTerm について', role: 'about' },
        { type: 'separator' },
        { label: 'MimiTerm を隠す', role: 'hide' },
        { label: 'ほかを隠す', role: 'hideOthers' },
        { label: 'すべてを表示', role: 'unhide' },
        { type: 'separator' },
        { label: 'MimiTerm を終了', role: 'quit' },
      ],
    },
    {
      label: 'ファイル',
      submenu: [{ label: 'ウィンドウを閉じる', role: 'close' }],
    },
    {
      label: '編集',
      submenu: [
        { label: '取り消す', role: 'undo' },
        { label: 'やり直す', role: 'redo' },
        { type: 'separator' },
        { label: 'カット', role: 'cut' },
        { label: 'コピー', role: 'copy' },
        { label: 'ペースト', role: 'paste' },
        { label: 'すべてを選択', role: 'selectAll' },
      ],
    },
    {
      label: '表示',
      submenu: [
        { label: '再読み込み', role: 'reload' },
        { label: '開発者ツール', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '実際のサイズ', role: 'resetZoom' },
        { label: '拡大', role: 'zoomIn' },
        { label: '縮小', role: 'zoomOut' },
        { type: 'separator' },
        { label: 'フルスクリーンにする', role: 'togglefullscreen' },
      ],
    },
    {
      label: 'ウィンドウ',
      submenu: [
        { label: 'しまう', role: 'minimize' },
        { label: '拡大/縮小', role: 'zoom' },
        { type: 'separator' },
        { label: 'すべてを手前に移動', role: 'front' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    title: 'MimiTerm',
    backgroundColor: '#1e1e2e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

ipcMain.handle('state:load', () => loadState());
// レンダラーは手元のstateを丸ごと送ってくる。mainが付けた目印（agentMarks）は、レンダラーが
// reloadを受け取る前の古いstateで上書きされると消えてしまうので、ディスク側との和集合で守る。
// 目印を消す操作は 'agent:clear-marks' がmain側で行う
ipcMain.on('state:save', (_e, state) => {
  try {
    const disk = loadState();
    for (const tab of state.tabs || []) {
      const marks = disk.tabs?.find((t) => t.id === tab.id)?.agentMarks;
      if (marks?.length) tab.agentMarks = [...new Set([...(tab.agentMarks || []), ...marks])];
    }
    const conductor = (state.tabs || []).find((t) => t.id === state.conductorTabId);
    if (conductor?.agentMarks?.length) delete state.conductorTabId;
  } catch {
    // マージに失敗しても保存自体は止めない
  }
  saveState(state);
});

// リモートタブの pty: ssh -t で相手の tmux に attach（なければ作る）。
// 回線が切れても相手の tmux は残るので、タブをクリックすれば張り直せる
function spawnRemotePty(host, tmuxSession, cols, rows) {
  return pty.spawn(
    SSH,
    [
      '-t',
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '--',
      host,
      remoteTmuxCommand(['new-session', '-A', '-s', tmuxSession]),
    ],
    {
      name: 'xterm-256color',
      cols: cols || 80,
      rows: rows || 24,
      cwd: os.homedir(),
      env: { ...process.env, LANG: process.env.LANG || 'ja_JP.UTF-8' },
    }
  );
}

ipcMain.handle('pty:create', (_e, { tabId, tmuxSession, cols, rows, initialCommand, remoteHost }) => {
  if (ptys.has(tabId)) return 'exists';
  // リモートタブはレンダラーが remote.host を渡す。不正ならローカルに落とさず断る
  if (remoteHost !== undefined && remoteHost !== null) {
    if (!isSafeHost(remoteHost) || !SAFE_SESSION.test(tmuxSession)) return 'invalid';
    const p = spawnRemotePty(remoteHost, tmuxSession, cols, rows);
    ptys.set(tabId, p);
    wirePty(tabId, p);
    return 'created';
  }
  // settings.claudeModel が設定されている場合のみ、タブのシェルへ ANTHROPIC_MODEL を注入する。
  // 既定は注入なし（組織の管理設定を尊重）。有効化は各ユーザーが自分の判断で settings に書く
  const claudeModel = loadState().settings?.claudeModel || null;
  const modelArgs = claudeModel ? ['-e', `ANTHROPIC_MODEL=${claudeModel}`] : [];
  ensureTmuxConf();
  const p = pty.spawn(TMUX, tmuxArgs(['-f', TMUX_CONF, 'new-session', '-A', ...modelArgs, '-s', tmuxSession]), {
    name: 'xterm-256color',
    cols: cols || 80,
    rows: rows || 24,
    cwd: os.homedir(),
    env: {
      ...process.env,
      LANG: process.env.LANG || 'ja_JP.UTF-8',
      ...(claudeModel ? { ANTHROPIC_MODEL: claudeModel } : {}),
    },
  });
  ptys.set(tabId, p);
  if (initialCommand) {
    // セッション生成直後はシェル起動前なので、少し待ってから send-keys で流し込む
    setTimeout(() => {
      tmuxExec(['send-keys', '-t', tmuxSession, initialCommand, 'Enter']);
    }, 700);
  }
  wirePty(tabId, p);
  return 'created';
});

function wirePty(tabId, p) {
  p.onData((data) => {
    // タブ復旧でptyを張り替えた後に旧ptyから届いた残データは捨てる
    if (ptys.get(tabId) !== p) return;
    if (win && !win.isDestroyed()) win.webContents.send('pty:data', tabId, data);
  });
  p.onExit(() => {
    // 同じtabIdで新しいptyが張り替え済みなら、旧ptyの終了で消したり通知したりしない
    if (ptys.get(tabId) !== p) return;
    ptys.delete(tabId);
    if (win && !win.isDestroyed()) win.webContents.send('pty:exit', tabId);
  });
}

ipcMain.on('pty:input', (_e, { tabId, data }) => {
  const p = ptys.get(tabId);
  if (p) p.write(data);
  clearAttentionOnKey(tabId, data);
});

ipcMain.on('pty:resize', (_e, { tabId, cols, rows }) => {
  const p = ptys.get(tabId);
  if (p && cols > 0 && rows > 0) p.resize(cols, rows);
});

ipcMain.on('pty:kill', (_e, { tabId }) => {
  const p = ptys.get(tabId);
  if (p) p.kill();
  ptys.delete(tabId);
});

// タブ復旧トリアージ用: セッションの有無と前面プロセス名を1回で返す
// リモートでは、セッションがないのか ssh がつながらないのかを分ける（exists: null は「わからない」）
ipcMain.handle('tmux:probe', (_e, sessionName, remoteHost) => {
  return new Promise((resolve) => {
    // display-message は存在しないセッションでも成功して空を返すので、list-panes の完全一致で見る。
    // 「=名前:」と末尾にコロンを付けてセッション名として読ませる（コロンなしだと前方一致で別のセッションに当たる）
    tmuxOn(remoteHost, ['list-panes', '-t', `=${sessionName}:`, '-F', '#{pane_active}\t#{pane_current_command}'], (err, stdout, stderr) => {
      if (!err) {
        const lines = String(stdout).split('\n').filter(Boolean);
        const active = lines.find((l) => l.startsWith('1\t')) || lines[0] || '';
        resolve({ exists: true, command: active.split('\t')[1] || '' });
      } else if (remoteHost == null || /can't find|no server running|error connecting to/.test(String(stderr)))
        resolve({ exists: false, command: null });
      else resolve({ exists: null, command: null, error: sshErrorText(err, stderr) });
    });
  });
});

// Claude以外のエージェントCLI（Qwen Code等）の再開情報。ラッパー側が起動時に書き、正常終了時に消す。
// ~/.mimiterm/agent-sessions/<tmuxSession>.json = { "label", "cwd", "resumeCommand" }
// ファイルがある＝そのタブでエージェントが動いていた（落ちた・tmuxごと消えた）ので、🚑復旧で再開を提案する。
const AGENT_SESSIONS_DIR = path.join(STATE_DIR, 'agent-sessions');
ipcMain.handle('agent:session', (_e, sessionName) => {
  if (!/^[A-Za-z0-9._-]+$/.test(String(sessionName))) return null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(AGENT_SESSIONS_DIR, `${sessionName}.json`), 'utf8'));
    const cmd = typeof j.resumeCommand === 'string' ? j.resumeCommand.trim() : '';
    if (!cmd || /[\r\n]/.test(cmd)) return null; // 1行コマンドのみ（ptyへ流すので改行は拒否）
    return {
      label: typeof j.label === 'string' && j.label ? j.label : 'agent',
      cwd: typeof j.cwd === 'string' && j.cwd ? j.cwd : null,
      resumeCommand: cmd,
    };
  } catch {
    return null;
  }
});

// 非Claudeエージェントが動いたタブに、消えない目印（tab.agentMarks = [ラベル]）を付ける。
// 登録ファイルは正常終了で消えるので、見つけた時点でstateへ写しておく。
// 目印のあるタブは司令塔タブの対象外になる（scripts/conductor.py と conductor_status が参照）
function syncAgentMarks(state) {
  let files = [];
  try {
    files = fs.readdirSync(AGENT_SESSIONS_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return;
  }
  const found = []; // [tabId, label]
  for (const file of files) {
    // 登録はローカルの tmux セッション名。同名のリモートタブに目印を付けない
    const tab = state.tabs.find((t) => !t.remote && t.tmuxSession === file.replace(/\.json$/, ''));
    if (!tab) continue;
    let label = 'agent';
    try {
      const j = JSON.parse(fs.readFileSync(path.join(AGENT_SESSIONS_DIR, file), 'utf8'));
      if (typeof j.label === 'string' && j.label.trim()) label = j.label.trim().slice(0, 40);
    } catch {
      // 壊れた登録でも「何かが動いた」事実は残す
    }
    if (!(tab.agentMarks || []).includes(label)) found.push([tab.id, label]);
  }
  if (!found.length) return;
  mutateState((s) => {
    for (const [tabId, label] of found) {
      const tab = s.tabs.find((t) => t.id === tabId);
      if (!tab) continue;
      tab.agentMarks = [...new Set([...(tab.agentMarks || []), label])];
      // 目印の付いたタブは司令塔になれない
      if (s.conductorTabId === tabId) delete s.conductorTabId;
    }
  });
}

// ---------- 司令塔タブ ----------
// タスクタブのイベントは Claude Code の hook（scripts/conductor.py）が events.jsonl へ書く。
// アプリは「どのタブが司令塔か / 対象外か」をstateに持ち、MCPへ現況を返すだけ。
const CONDUCTOR_DIR = path.join(STATE_DIR, 'conductor');
const CONDUCTOR_EVENTS = path.join(CONDUCTOR_DIR, 'events.jsonl');
ipcMain.handle('conductor:ready', () => fs.existsSync(path.join(CONDUCTOR_DIR, 'prompt.md')));
ipcMain.handle('agent:clear-marks', (_e, tabId) =>
  mutateState((state) => {
    const tab = state.tabs.find((t) => t.id === tabId);
    if (tab) delete tab.agentMarks;
    return !!tab;
  })
);

// ユーザーが今見ているタブ（ウィンドウ前面＋表示中）をhookへ伝える。見ているタブのイベントは司令塔へ流さない
const CONDUCTOR_WATCHING = path.join(CONDUCTOR_DIR, 'watching');
let lastWatching = null;
function publishWatching(state) {
  const watching = win && !win.isDestroyed() && win.isFocused() ? state.activeTabId || '' : '';
  if (watching === lastWatching) return;
  fs.mkdirSync(CONDUCTOR_DIR, { recursive: true });
  fs.writeFileSync(CONDUCTOR_WATCHING, watching);
  lastWatching = watching;
}

// 直近tickの稼働判定（MCPの conductor_status / list_tabs 用）
let lastTick = { working: {}, paneCommands: {}, sessions: {} };

// レンダラーの applyStatus と同じ区分をタブ単位で返す
function tabRunState(tmuxSession) {
  const cmd = lastTick.paneCommands[tmuxSession];
  if (cmd === undefined) return null; // tmuxセッション無し
  const isShell = !cmd || SHELL_CMDS.includes(cmd);
  const isClaudeCmd = cmd === 'claude.exe' || cmd === 'claude' || cmd === 'node';
  if (isShell) return 'shell';
  if (!isClaudeCmd) return 'other-process';
  if (lastTick.working[tmuxSession]) return 'working';
  const info = lastTick.sessions[tmuxSession];
  if (!info) return 'unknown';
  return info.permissionMode === 'plan' ? 'plan-stopped' : 'waiting';
}

// タブごとの最新イベント（末尾64KBだけ読む）
function latestConductorEvents() {
  const latest = {};
  try {
    const st = fs.statSync(CONDUCTOR_EVENTS);
    const size = Math.min(st.size, 65536);
    const buf = Buffer.alloc(size);
    const fd = fs.openSync(CONDUCTOR_EVENTS, 'r');
    try {
      fs.readSync(fd, buf, 0, size, st.size - size);
    } finally {
      fs.closeSync(fd);
    }
    for (const line of buf.toString('utf8').split('\n')) {
      try {
        const ev = JSON.parse(line);
        if (ev && ev.tabId) latest[ev.tabId] = { kind: ev.kind, ts: ev.ts, message: String(ev.message || '').slice(0, 200) };
      } catch {
        // 途中から読んだ先頭行・空行は無視
      }
    }
  } catch {
    // イベント未発生
  }
  return latest;
}

// 🆘診断用: 壊れたタブの状況をmdに書き出し、別タブのClaudeに渡すためのファイルパスを返す
ipcMain.handle('diagnose:prepare', (_e, { tabName, tmuxSession, claudeSessionId, remoteHost }) => {
  const isRemote = remoteHost != null;
  return new Promise((resolve) => {
    tmuxOn(remoteHost, ['capture-pane', '-p', '-t', tmuxSession, '-S', '-50'], (err, stdout) => {
      const capture = err ? `(capture-pane 失敗: ${err.message})` : String(stdout).replace(/\s+$/, '');
      const file = path.join(STATE_DIR, 'diagnose', `${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        [
          '# MimiTerm タブ復旧の診断依頼',
          '',
          'MimiTermの🆘ボタンが押された（🚑タブ復旧では直らなかった、またはユーザーが直接エスカレーションした）。',
          '以下の壊れたタブを調査して復旧してほしい。',
          '',
          `- 対象タブ名: ${tabName}`,
          `- tmuxセッション: ${tmuxSession}`,
          ...(isRemote ? [`- リモート: ${remoteHost} の tmux（操作は \`ssh ${remoteHost} tmux ...\` で。ローカルの同名セッションとは別物）`] : []),
          `- ClaudeセッションID: ${claudeSessionId || '不明'}`,
          `- 発生時刻: ${new Date().toLocaleString('ja-JP')}`,
          '',
          '## 対応ガイド',
          '',
          isRemote
            ? `- まず \`ssh ${remoteHost} tmux has-session -t '=${tmuxSession}:'\` 等で、リモート側の実態を確認する（ローカルの tmux を調べても意味がない）`
            : `- まず \`tmux has-session -t ${tmuxSession}\` 等で実態を確認する`,
          '- 復旧手順はメモリ reference_mimiterm_tab_restore_procedure.md を参照（claude --resume での再開、描画だけ壊れた場合の swap-window 引っ越し等）',
          isRemote
            ? `- 対象セッションへの操作は \`ssh ${remoteHost} tmux send-keys / capture-pane\`（必ず ssh 越し）、タブ操作は mimiterm MCP（list_tabs 等）を使う`
            : '- 対象セッションへの操作は tmux send-keys / capture-pane、タブ操作は mimiterm MCP（list_tabs 等）を使う',
          '- 直せたら何が原因だったかを一言で報告する',
          '',
          '## 直前の画面（capture-pane -S -50）',
          '',
          '```',
          capture,
          '```',
          '',
        ].join('\n')
      );
      resolve(file);
    });
  });
});

// ホバープレビュー用: セッションの現在画面をテキストで取得（LLM不要・低コスト）
ipcMain.handle('tmux:capture', (_e, sessionName) => {
  return new Promise((resolve) => {
    tmuxExec(['capture-pane', '-p', '-t', sessionName, '-S', '-5'], (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      resolve(String(stdout).replace(/\s+$/, ''));
    });
  });
});

ipcMain.on('tmux:kill-session', (_e, name) => {
  tmuxExec(['kill-session', '-t', name]);
  fs.rm(path.join(SESSIONS_DIR, `${name}.json`), { force: true }, () => {});
});

// ---------- 会話ビュー: Claude Code の transcript(JSONL) を差分読みして構造化エントリで返す ----------
// transcript の場所は statusline tap が書く ~/.mimiterm/sessions/<tmuxセッション>.json の transcript_path。
// knownPath/offset はレンダラーが持ち回り、パスが変わった（新しいセッション）/縮んだ時は reset=true で読み直す。
const { parseTranscript, compileFoldPatterns } = require('./convo');
const CONVO_MAX_INITIAL = 8 * 1024 * 1024; // 初回読みの上限（巨大transcriptでUIを固めない）

ipcMain.handle('convo:read', (_e, { tmuxSession, knownPath, offset }) => {
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, `${tmuxSession}.json`), 'utf8'));
  } catch {
    return { ok: false, reason: 'このタブのClaudeセッション情報がまだ届いていないよ（Claude起動後に出力があると届く）' };
  }
  const transcriptPath = info.transcript_path;
  if (!transcriptPath) return { ok: false, reason: 'transcriptの場所が分からないよ' };
  let st;
  try {
    st = fs.statSync(transcriptPath);
  } catch {
    return { ok: false, reason: 'transcriptファイルが見つからないよ' };
  }
  let from = offset;
  let reset = false;
  let truncated = false;
  if (transcriptPath !== knownPath || !Number.isFinite(from) || from < 0 || from > st.size) {
    reset = true;
    from = 0;
  }
  if (reset && st.size > CONVO_MAX_INITIAL) {
    from = st.size - CONVO_MAX_INITIAL; // 行の途中から始まるが、不完全な先頭行はパーサが読み飛ばす
    truncated = true;
  }
  if (from >= st.size) return { ok: true, path: transcriptPath, offset: from, entries: [], reset, truncated };
  const size = st.size - from;
  const buf = Buffer.alloc(size);
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    fs.readSync(fd, buf, 0, size, from);
  } finally {
    fs.closeSync(fd);
  }
  // 書き込み途中の最終行は次回に回す（完全な行だけパースする）
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl === -1) return { ok: true, path: transcriptPath, offset: from, entries: [], reset, truncated };
  const chunk = buf.subarray(0, lastNl + 1).toString('utf8');
  const entries = parseTranscript(chunk, compileFoldPatterns(loadState().settings?.convo?.foldPatterns));
  return { ok: true, path: transcriptPath, offset: from + lastNl + 1, entries, reset, truncated };
});

// 会話ビューの入力欄からの送信。文字と Enter を分けて送り（同時だと貼り付け扱いで Enter が消える）、
// 入力欄が空になったかを capture-pane で検証して再送する（~/scripts/tab-send.py と同じ作法）。
// ダイアログ表示中・入力欄に未送信の文字がある時は、画面を壊さないよう送らずに断る。
ipcMain.handle('convo:send', async (_e, { tmuxSession, text }) => {
  const body = String(text || '').replace(/\s+$/, '');
  if (!body.trim()) return { ok: false, reason: '空メッセージだよ' };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const capture = () => tmuxExecP(['capture-pane', '-e', '-p', '-t', tmuxSession]);
  let pane;
  try {
    pane = await capture();
  } catch {
    return { ok: false, reason: 'tmuxセッションが見つからないよ' };
  }
  if (dialogVisible(pane)) return { ok: false, reason: 'ダイアログ表示中だよ（🖥コンソールで答えてから送ってね）' };
  if (unsentInputText(pane)) return { ok: false, reason: '入力欄に未送信の文字があるよ（🖥コンソールで確認してね）' };
  await tmuxExecP(['send-keys', '-t', tmuxSession, '-l', body]);
  await sleep(800);
  for (let attempt = 0; attempt < 3; attempt++) {
    await tmuxExecP(['send-keys', '-t', tmuxSession, 'Enter']);
    await sleep(1000);
    try {
      if (!unsentInputText(await capture())) return { ok: true };
    } catch {
      return { ok: true }; // セッションが読めなくなった時は送信済みとみなす（以後はコンソールで確認）
    }
  }
  return { ok: false, reason: 'Enterが通らなかったみたい（🖥コンソールで確認してね）' };
});

// ターミナル出力中のリンクをOS既定ブラウザで開く（http/https以外は開かない）
ipcMain.on('link:open-external', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//.test(url)) shell.openExternal(url);
});

// ---------- 埋め込みブラウザ（webview）の guest webContents を掌握し、MCPから読めるようにする ----------
const { webContents: electronWebContents } = require('electron');
let browserWCId = null;

ipcMain.on('browser:attached', (_e, id) => {
  browserWCId = id;
  // target=_blank / window.open は別ウィンドウにせず埋め込みペイン内で開く
  // （外に出るとMCPから操作できなくなるため）
  const wc = electronWebContents.fromId(id);
  if (wc) {
    wc.setWindowOpenHandler(({ url }) => {
      if (win && !win.isDestroyed()) win.webContents.send('browser:open', url);
      return { action: 'deny' };
    });
  }
});

function getBrowserWC() {
  if (browserWCId == null) return null;
  const wc = electronWebContents.fromId(browserWCId);
  return wc && !wc.isDestroyed() ? wc : null;
}

function requireBrowserWC() {
  const wc = getBrowserWC();
  if (!wc) {
    throw new Error('ブラウザペインが開いていません。browser_navigate で開くか、ユーザーに🌐ボタンで開いてもらってください');
  }
  return wc;
}

const browserOps = {
  navigate: async (url) => {
    if (win && !win.isDestroyed()) win.webContents.send('browser:open', url);
    for (let i = 0; i < 20; i++) {
      if (getBrowserWC()) return { ok: true, url };
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('ブラウザペインを初期化できませんでした');
  },
  getPage: async () => {
    const wc = requireBrowserWC();
    const text = await wc.executeJavaScript('document.body ? document.body.innerText : ""');
    const limit = 80000;
    return {
      url: wc.getURL(),
      title: wc.getTitle(),
      text: text.length > limit ? `${text.slice(0, limit)}\n…（${text.length}文字中${limit}文字で切り詰め）` : text,
    };
  },
  getSelection: async () => {
    const wc = requireBrowserWC();
    const text = await wc.executeJavaScript('window.getSelection().toString()');
    return { url: wc.getURL(), title: wc.getTitle(), selection: text };
  },
  getStyles: async () => {
    const wc = requireBrowserWC();
    const result = await wc.executeJavaScript(`(() => {
      const sel = window.getSelection();
      if (!sel.rangeCount || sel.isCollapsed) return { error: 'ページ上で範囲選択されていません' };
      const range = sel.getRangeAt(0);
      let container = range.commonAncestorContainer;
      if (container.nodeType !== 1) container = container.parentElement;
      const cells = Array.from(container.querySelectorAll('td,th')).filter((c) => range.intersectsNode(c)).slice(0, 120);
      const targets = cells.length ? cells : [container];
      return {
        items: targets.map((el) => ({
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || '').trim().slice(0, 200),
          backgroundColor: getComputedStyle(el).backgroundColor,
          color: getComputedStyle(el).color,
        })),
      };
    })()`);
    return { url: wc.getURL(), ...result };
  },
  click: async ({ selector, text }) => {
    const wc = requireBrowserWC();
    const result = await wc.executeJavaScript(`(() => {
      const sel = ${JSON.stringify(selector || '')};
      const text = ${JSON.stringify(text || '')};
      let el = null;
      if (sel) {
        el = document.querySelector(sel);
      } else if (text) {
        const clickable = Array.from(document.querySelectorAll(
          'a,button,[role="button"],[role="tab"],[role="menuitem"],[role="link"],input[type="submit"],[onclick],summary'
        ));
        el = clickable.find((n) => ((n.innerText || n.value || '').trim()).includes(text)) || null;
        if (!el) {
          const leaves = Array.from(document.querySelectorAll('div,span,td,th,li,p,h1,h2,h3'))
            .filter((n) => n.children.length === 0 && (n.innerText || '').trim().includes(text));
          el = leaves[0] || null;
        }
      }
      if (!el) return { error: 'クリック対象の要素が見つかりませんでした' };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      const opts = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.x + rect.width / 2,
        clientY: rect.y + rect.height / 2,
      };
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        const Ev = type.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Ev(type, opts));
      }
      return { ok: true, clicked: ((el.innerText || el.value || el.tagName) + '').trim().slice(0, 80) };
    })()`);
    return { url: wc.getURL(), ...result };
  },
  type: async ({ text, selector, submit }) => {
    const wc = requireBrowserWC();
    if (selector) {
      const focused = await wc.executeJavaScript(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.focus();
        return true;
      })()`);
      if (!focused) throw new Error(`selector に一致する要素がありません: ${selector}`);
    }
    await wc.insertText(text);
    if (submit) {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      wc.sendInputEvent({ type: 'char', keyCode: '\r' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    }
    return { ok: true, typed: text.slice(0, 80), submitted: !!submit };
  },
  screenshot: async () => {
    const wc = requireBrowserWC();
    const image = await wc.capturePage();
    const dir = path.join(STATE_DIR, 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `browser-${Date.now()}.png`);
    fs.writeFileSync(file, image.toPNG());
    return { path: file, url: wc.getURL(), note: 'このPNGをReadツールで開くと見た目を確認できます' };
  },
};

// 指定ディレクトリの Claude trust ダイアログを事前承認する。
// autoTrustImports（インポート時）/ autoTrustNewTabs（タブ作成時）が有効な場合のみ呼ばれる
ipcMain.handle('claude:trust-dir', (_e, dir) => {
  const claudeJson = path.join(os.homedir(), '.claude.json');
  if (!dir) dir = os.homedir(); // UI新規タブはcwd未指定＝ホーム
  try {
    const config = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    config.projects = config.projects || {};
    config.projects[dir] = config.projects[dir] || {};
    if (config.projects[dir].hasTrustDialogAccepted === true) return 'already';
    config.projects[dir].hasTrustDialogAccepted = true;
    // Claude Code全体の設定ファイルなので、途中クラッシュで壊さないようアトミックに書く
    const tmp = `${claudeJson}.mimiterm-tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
    fs.renameSync(tmp, claudeJson);
    return 'trusted';
  } catch (e) {
    return `error: ${e.message}`;
  }
});

// ~/.claude/projects/ を走査して直近の Claude Code セッション一覧を返す（インポート用）
ipcMain.handle('claude:list-sessions', () => {
  const found = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR);
  } catch {
    return found;
  }
  for (const d of dirs) {
    const dirPath = path.join(CLAUDE_PROJECTS_DIR, d);
    let files = [];
    try {
      files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const full = path.join(dirPath, f);
      try {
        const st = fs.statSync(full);
        if (!st.isFile() || st.size < 2000) continue; // ほぼ空のセッションは除外
        found.push({ file: full, sessionId: f.replace(/\.jsonl$/, ''), mtime: st.mtimeMs });
      } catch {
        // skip
      }
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  const top = found.slice(0, 30);
  const { settings } = loadState();
  for (const s of top) {
    try {
      const fd = fs.openSync(s.file, 'r');
      const buf = Buffer.alloc(131072);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      let firstUser = null;
      for (const line of buf.toString('utf8', 0, n).split('\n')) {
        if (!s.cwd) {
          const m = line.match(/"cwd":"([^"]+)"/);
          if (m) s.cwd = m[1];
        }
        if (!s.title || !firstUser) {
          try {
            const obj = JSON.parse(line);
            if (obj.type === 'summary' && obj.summary) s.title = obj.summary;
            if (!firstUser && obj.type === 'user' && typeof obj.message?.content === 'string') {
              const text = obj.message.content.replace(/\s+/g, ' ').trim();
              if (text && !text.startsWith('<')) firstUser = text;
            }
          } catch {
            // 途中で切れた行などは無視
          }
        }
        if (s.cwd && s.title) break;
      }
      s.title = autoTabName(s.title || firstUser || s.sessionId, settings).slice(0, 60);
    } catch {
      s.title = s.sessionId;
    }
    delete s.file;
  }
  return top.filter((s) => s.cwd);
});

// ---------- 今日パネル: calendar-cache.json から今日の予定を読む ----------
// アプリ自身はカレンダーへ一切アクセスしない。予定の取得はClaudeセッション等の外部ツールが
// 行い、~/.mimiterm/calendar-cache.json へ書く（フォーマットはREADME参照）。
// 旧方式（tmux run-shell + gcloud）は認証失効と、失敗ジョブ起因のtmux 3.7c segvで廃止した。

const CALENDAR_CACHE = path.join(STATE_DIR, 'calendar-cache.json');
let calendarCache = null;

function refreshCalendarFromCache() {
  let next = null;
  try {
    const raw = JSON.parse(fs.readFileSync(CALENDAR_CACHE, 'utf8'));
    // 日付が今日でないキャッシュは古い情報を出すより非表示の方がまし
    if (raw && raw.date === new Date().toLocaleDateString('sv-SE') && Array.isArray(raw.events)) {
      const events = raw.events
        .map((e) => ({
          start: e.start || null,
          end: e.end || null,
          title: String(e.title || '').trim(),
          allDay: !!e.allDay || !e.start,
        }))
        .filter((e) => e.title);
      next = { events, fetchedAt: Date.parse(raw.updatedAt) || Date.now() };
    }
  } catch {
    // ファイル無し・壊れたJSONはパネルのカレンダー部を非表示にするだけ
  }
  if (JSON.stringify(next) !== JSON.stringify(calendarCache)) {
    calendarCache = next;
    if (win && !win.isDestroyed()) win.webContents.send('calendar:update', calendarCache);
  }
}

setInterval(refreshCalendarFromCache, 60 * 1000);

ipcMain.handle('calendar:get', () => calendarCache);

// statusline-tap.sh が書く Claude セッション情報を集約してレンダラーへ push する
// rate_limits はアカウント全体の値なので、最も新しいセッションの値を採用する
let latestRateLimits = null;

// transcript末尾から現在の権限モード（default/plan/acceptEdits等）を読む
function readPermissionMode(transcriptPath) {
  try {
    const st = fs.statSync(transcriptPath);
    const size = Math.min(st.size, 65536);
    const buf = Buffer.alloc(size);
    const fd = fs.openSync(transcriptPath, 'r');
    fs.readSync(fd, buf, 0, size, st.size - size);
    fs.closeSync(fd);
    const matches = [...buf.toString('utf8').matchAll(/"permissionMode":"(\w+)"/g)];
    return matches.length ? matches[matches.length - 1][1] : null;
  } catch {
    return null;
  }
}

function collectClaudeSessions() {
  const result = {};
  let files = [];
  try {
    files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return result;
  }
  let newestMtime = 0;
  for (const file of files) {
    try {
      const full = path.join(SESSIONS_DIR, file);
      const info = JSON.parse(fs.readFileSync(full, 'utf8'));
      const tmuxSession = file.replace(/\.json$/, '');
      const mtime = fs.statSync(full).mtimeMs;
      result[tmuxSession] = {
        pct: info.context_window?.used_percentage ?? null,
        model: info.model?.display_name ?? null,
        sessionId: info.session_id ?? null,
        permissionMode: info.transcript_path ? readPermissionMode(info.transcript_path) : null,
        transcriptPath: info.transcript_path ?? null,
        updatedAt: mtime,
      };
      if (info.rate_limits && mtime > newestMtime) {
        newestMtime = mtime;
        latestRateLimits = { ...info.rate_limits, updatedAt: mtime };
      }
    } catch {
      // 書き込み途中・壊れたファイルはスキップ
    }
  }
  return result;
}

// ---------- 回答のコピー（transcript由来） ----------
// 画面から拾うとレンダラーの装飾（行頭2スペース・⏺/⎿・表の罫線・折り返し改行・NBSP）が混ざる。
// transcript のJSONLにはClaudeが出力した生テキストがそのまま入っているので、そちらを正とする。

const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

function readLastAssistantText(transcriptPath) {
  const st = fs.statSync(transcriptPath);
  const size = Math.min(st.size, TRANSCRIPT_TAIL_BYTES);
  const buf = Buffer.alloc(size);
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    fs.readSync(fd, buf, 0, size, st.size - size);
  } finally {
    fs.closeSync(fd);
  }
  const lines = buf.toString('utf8').split('\n');
  if (size < st.size) lines.shift(); // 途中から読んだ場合、先頭行は壊れている
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== 'assistant') continue;
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
      .trim();
    if (text) return text; // ツール呼び出しだけのassistant行は読み飛ばして、本文のある最後の回答を返す
  }
  return null;
}

function extractFencedBlocks(text) {
  return [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)]
    .map((m) => m[1].replace(/\n+$/, ''))
    .filter((s) => s.trim());
}

// 「貼り付け用の文面」は引用(>)で提示されることも多い。引用記号を外した本文を取り出す
function extractBlockquotes(text) {
  const blocks = [];
  let current = null;
  for (const line of text.split('\n')) {
    const m = /^ {0,3}>\s?(.*)$/.exec(line);
    if (m) {
      (current ||= []).push(m[1]);
    } else if (current) {
      blocks.push(current.join('\n').trim());
      current = null;
    }
  }
  if (current) blocks.push(current.join('\n').trim());
  return blocks.filter(Boolean);
}

// 候補が複数ある時は最長のものを本命とみなす（手順コマンドより本文の方が長いのが通例）
function pickLongest(list) {
  return list.reduce((best, s) => (s.length >= best.length ? s : best), list[0]);
}

ipcMain.handle('clipboard:copy-last', (_e, { tmuxSession, mode }) => {
  const info = collectClaudeSessions()[tmuxSession];
  if (!info?.transcriptPath) return { ok: false, reason: 'no-transcript' };
  let text;
  try {
    text = readLastAssistantText(info.transcriptPath);
  } catch {
    return { ok: false, reason: 'read-failed' };
  }
  if (!text) return { ok: false, reason: 'no-message' };

  const fenced = extractFencedBlocks(text);
  const quoted = extractBlockquotes(text);
  // 文面の提示手段はコードブロック → 引用 の順に優先する。どちらも無ければ回答全文
  let source = 'full';
  let candidates = [];
  if (mode !== 'full') {
    if (fenced.length) {
      source = 'block';
      candidates = fenced;
    } else if (quoted.length) {
      source = 'quote';
      candidates = quoted;
    }
  }
  const payload = candidates.length ? pickLongest(candidates) : text;
  clipboard.writeText(payload);
  return { ok: true, source, chars: payload.length, candidates: candidates.length };
});

// ---------- ペースト内容の解決 ----------
// Finderでコピーしたファイル/フォルダは NSFilenamesPboardType にPOSIXパスのplistが入る。
// テキスト形はファイル名だけになるので、ペースト時はこちらを優先してパスとして貼る

const decodeXmlEntities = (s) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

ipcMain.on('clipboard:write', (_e, text) => {
  if (text) clipboard.writeText(String(text));
});

ipcMain.handle('clipboard:read-paste', () => {
  try {
    const buf = clipboard.readBuffer('NSFilenamesPboardType');
    if (buf && buf.length) {
      const paths = [...buf.toString('utf8').matchAll(/<string>([\s\S]*?)<\/string>/g)]
        .map((m) => decodeXmlEntities(m[1]))
        .filter((p) => p.startsWith('/'));
      if (paths.length) return { paths };
    }
  } catch {
    // フォーマット未対応環境では素通し
  }
  try {
    const url = clipboard.read('public.file-url');
    if (url && url.startsWith('file://')) {
      return { paths: [decodeURIComponent(url.replace(/^file:\/\/(localhost)?/, ''))] };
    }
  } catch {
    // 同上
  }
  return { text: clipboard.readText() };
});

// ---------- 通知（アプリ→ユーザー方向） ----------
// タブが「考え中→応答待ち」に変わった時と、コンテキストが70%を超えた時に知らせる
const workingStreak = new Map(); // tmuxSession -> 連続で作業中だったtick数
const lastWorkingAt = new Map(); // tmuxSession -> 最後に作業中と判定した時刻（ヒステリシス用）
const activityStreak = new Map(); // tmuxSession -> 出力信号が連続で新鮮だったtick数
const cpuStreak = new Map(); // tmuxSession -> CPU信号が連続で高かったtick数
const notifiedWaiting = new Set(); // 応答待ち通知済みのセッション（再作業で解除）
const ctxAlerted = new Set(); // コンテキスト70%通知済みのセッション（60%未満に下がると解除）

function notifyTab(tab, body) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: `MimiTerm — ${tab.name}`, body });
  n.on('click', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send('tab:activate', tab.id);
    }
  });
  n.show();
}

// ---------- 入力待ち（attention）: Claude Code のフックが set_tab_attention で付ける ----------
const { ATTENTION_ICON, unsentInputText, dialogVisible } = require('./attention');
const ATTENTION_TEXT = {
  permission: '許可ダイアログで待ってるよ',
  question: '質問の答えを待ってるよ',
  limit: '使用上限で止まってるよ',
  error: '接続断/サーバーエラーで止まってるよ',
  unsent: '入力欄に未送信の文字が残ってるよ',
};
const lastAttentionNotifyAt = new Map(); // `${tabId}:${kind}` -> 時刻（通知連打防止）

function notifyAttention(tab, attention) {
  if (!attention) return;
  const state = loadState();
  if (state.settings?.notifications === false) return;
  const watching = win && !win.isDestroyed() && win.isFocused() && state.activeTabId === tab.id;
  if (watching) return; // 見ているタブはダイアログが目の前にあるので鳴らさない
  const now = Date.now();
  const key = `${tab.id}:${attention.kind}`; // 同じタブ・同じ種類の待ちだけ60秒抑止（種類が変われば鳴らす）
  if (now - (lastAttentionNotifyAt.get(key) || 0) < 60 * 1000) return;
  lastAttentionNotifyAt.set(key, now);
  const icon = ATTENTION_ICON[attention.kind] || '🙋';
  const detail = attention.message ? `\n${attention.message}` : '';
  notifyTab(tab, `${icon} ${ATTENTION_TEXT[attention.kind] || '入力を待ってるよ'}${detail}`);
}

function setAttention(tabId, attention) {
  const state = loadState();
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return null;
  const prev = tab.attention?.kind ?? null;
  if ((attention?.kind ?? null) === prev) return tab;
  if (attention) tab.attention = attention;
  else delete tab.attention;
  saveState(state);
  if (win && !win.isDestroyed()) win.webContents.send('state:reload', state);
  return tab;
}

// ユーザーがそのタブで Enter / Esc / 数字（選択肢）を押したら、ダイアログ系の待ちは解消とみなす。
// フック側（PostToolUse 等）でも外すが、Esc キャンセル等フックが来ない経路の保険。
// フォーカス通知（\e[I / \e[O）はキー操作ではないので無視する。
function clearAttentionOnKey(tabId, data) {
  if (!data || data === '\x1b[I' || data === '\x1b[O') return;
  const answered = data.includes('\r') || data === '\x1b' || /^[1-9]$/.test(data);
  if (!answered) return;
  const tab = loadState().tabs.find((t) => t.id === tabId);
  const kind = tab?.attention?.kind;
  if (kind === 'permission' || kind === 'question' || kind === 'limit' || kind === 'error' || kind === 'unsent') {
    setAttention(tabId, null);
  }
}

// ---------- 入力待ちを司令塔タブへ1行で知らせる（src/attention-relay.js） ----------
const { planRelay, targetReady } = require('./attention-relay');
const ATTENTION_DIR = path.join(STATE_DIR, 'attention');
const RELAY_LOG = path.join(ATTENTION_DIR, 'relay.jsonl');
const relayTracked = new Map();
const relayCtx = { held: false };
let relayQueue = [];
let relayBusy = false;

function logRelay(events) {
  if (!events.length) return;
  const ts = new Date().toISOString();
  try {
    fs.mkdirSync(ATTENTION_DIR, { recursive: true });
    fs.appendFileSync(RELAY_LOG, events.map((e) => JSON.stringify({ ts, ...e })).join('\n') + '\n');
  } catch {}
}

async function relayAttention() {
  if (relayBusy) return;
  relayBusy = true;
  try {
    const { target, lines, events } = planRelay(loadState(), relayTracked, Date.now(), relayCtx);
    logRelay(events);
    if (!target) {
      relayQueue = [];
      return;
    }
    if (events.some((e) => e.event === 'digest')) relayQueue = []; // 保留前に溜まっていた古い行はまとめに置き換える
    relayQueue.push(...lines);
    if (!relayQueue.length || target.remote) return;
    const pane = await tmuxExecP(['capture-pane', '-e', '-p', '-t', target.tmuxSession]);
    if (!targetReady(pane)) {
      return; // ダイアログ表示中・入力中は待つ（溜めた分は次の機会にまとめて送る）
    }
    const text = relayQueue.join(' ｜ ');
    relayQueue = [];
    // 文字と Enter を同時に送ると貼り付け扱いで Enter が消えるので、分けて送る
    await tmuxExecP(['send-keys', '-t', target.tmuxSession, '-l', text]);
    await new Promise((r) => setTimeout(r, 800));
    await tmuxExecP(['send-keys', '-t', target.tmuxSession, 'Enter']);
    logRelay([{ event: 'sent', to: target.id, text }]);
  } finally {
    relayBusy = false;
  }
}

const UNSENT_SCAN_EVERY_TICKS = 20; // 1.5秒×20 = 30秒ごと
const UNSENT_MIN_MS = 3 * 60 * 1000; // 3分残っていたら印を付ける
const unsentSince = new Map(); // tmuxSession -> { text, since }
const dialogSince = new Map(); // tmuxSession -> ダイアログを最初に見た時刻（フックが来ない待ちの保険）
let unsentTick = 0;

async function scanUnsentInput(state, idleClaudeSessions) {
  for (const sess of idleClaudeSessions) {
    const tab = state.tabs.find((t) => !t.remote && t.tmuxSession === sess); // リモートタブは対象外
    if (!tab) continue;
    const kind = tab.attention?.kind;
    if (kind === 'limit' || kind === 'error') continue;
    const text = await tmuxExecP(['capture-pane', '-e', '-p', '-t', sess]); // -e: 薄い文字（入力候補）を見分けるため。-u（UTF-8）は tmuxExecP が付ける
    // フックが来ない待ち（導入前から開いていたダイアログ・フック非対応のダイアログ）の保険:
    // 画面にダイアログが2回続けて（30秒以上）出ていたら印を付ける
    if (!kind && text && dialogVisible(text)) {
      const firstSeen = dialogSince.get(sess);
      if (!firstSeen) {
        dialogSince.set(sess, Date.now());
      } else if (Date.now() - firstSeen >= 25 * 1000) {
        const attention = {
          kind: /Enter to select/.test(text) ? 'question' : 'permission',
          since: new Date(firstSeen).toISOString(),
          message: '画面にダイアログが出たまま止まっています',
        };
        const t = setAttention(tab.id, attention);
        if (t) notifyAttention(t, attention);
      }
      continue;
    }
    dialogSince.delete(sess);
    if (kind === 'permission' || kind === 'question') {
      // Esc での取り消し等はフックが来ないので、ダイアログが画面から消えていたら外す（付与直後は除く）
      const age = Date.now() - new Date(tab.attention.since).getTime();
      if (text && !dialogVisible(text) && age > 15 * 1000) setAttention(tab.id, null);
      continue;
    }
    const unsent = text ? unsentInputText(text) : null;
    if (!unsent) {
      unsentSince.delete(sess);
      if (tab.attention?.kind === 'unsent') setAttention(tab.id, null);
      continue;
    }
    const seen = unsentSince.get(sess);
    if (!seen || seen.text !== unsent) {
      unsentSince.set(sess, { text: unsent, since: Date.now() });
      continue;
    }
    if (!tab.attention && Date.now() - seen.since >= UNSENT_MIN_MS) {
      const attention = {
        kind: 'unsent',
        since: new Date(seen.since).toISOString(),
        message: unsent.slice(0, 60),
      };
      const t = setAttention(tab.id, attention);
      if (t) notifyAttention(t, attention);
    }
  }
}

const execFileP = (cmd, args, opts = {}) =>
  new Promise((resolve) => execFile(cmd, args, opts, (err, stdout) => resolve(err ? null : String(stdout))));

const SHELL_CMDS = ['zsh', 'bash', 'fish', 'sh', 'dash', 'tcsh', '-zsh', '-bash'];

// ps全体から pid -> 子pid[] と pid -> %cpu のマップを作る
async function processSnapshot() {
  const out = await execFileP('/bin/ps', ['-axo', 'pid=,ppid=,%cpu=']);
  const children = new Map();
  const cpu = new Map();
  if (out) {
    for (const line of out.trim().split('\n')) {
      const [pid, ppid, pcpu] = line.trim().split(/\s+/);
      const p = Number(pid);
      const pp = Number(ppid);
      if (!children.has(pp)) children.set(pp, []);
      children.get(pp).push(p);
      cpu.set(p, Number(pcpu) || 0);
    }
  }
  return { children, cpu };
}

// 子孫プロセスのCPU合計。アイドルなら0近傍、ツール実行中は上がる
function descendantsCpu(snap, pid, depth = 0) {
  if (depth > 10) return 0;
  let total = 0;
  for (const kid of snap.children.get(pid) || []) {
    total += (snap.cpu.get(kid) || 0) + descendantsCpu(snap, kid, depth + 1);
  }
  return total;
}

// ペイン直下のプロセス（claude本体等）自身のCPUは除き、その子（ツール・MCP）以下だけを合計する。
// claude自身のアイドル時CPUスパイク（GC等）で稼働判定がチラつくのを防ぐ
function toolProcessesCpu(snap, panePid) {
  let total = 0;
  for (const child of snap.children.get(panePid) || []) {
    total += descendantsCpu(snap, child);
  }
  return total;
}

// サブエージェントの transcript (agent-*.jsonl) の書き込みから「裏で動いてるセッション」を検出
const agentFileSession = new Map(); // filePath -> claude sessionId

function collectAgentActivity(sessions, now) {
  const active = {}; // claude sessionId -> true
  const dirs = new Set();
  for (const info of Object.values(sessions)) {
    if (info.transcriptPath) dirs.add(path.dirname(info.transcriptPath));
  }
  for (const dir of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.startsWith('agent-') && f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        if (now - fs.statSync(full).mtimeMs > 20000) continue;
        let sid = agentFileSession.get(full);
        if (!sid) {
          const fd = fs.openSync(full, 'r');
          const buf = Buffer.alloc(4096);
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          fs.closeSync(fd);
          sid = buf.toString('utf8', 0, n).match(/"sessionId":"([0-9a-f-]{8,})"/)?.[1] ?? null;
          if (sid) agentFileSession.set(full, sid);
        }
        if (sid) active[sid] = true;
      } catch {
        // 読み取り中のファイル等は無視
      }
    }
  }
  return active;
}

// ---- 異常時だけ書くログ ----
// Finder / Dock から起動したアプリの console 出力は後から見られないので、警告とエラーはファイルにも残す。
// 膨らみ続けないよう、上限を超えたら1世代（.1）だけ残して切り替える（現行＋.1 で約512KBまで）
const LOG_MAX_BYTES = 256 * 1024;
const MAIN_LOG = path.join(STATE_DIR, 'main.log');
const RENDERER_LOG = path.join(STATE_DIR, 'renderer.log');
// 以前の調査用ログ。もう書く処理は無いので、起動時に一度だけ消す
const LEGACY_DEBUG_LOGS = ['debug-tick.log', 'debug-renderer.log', 'debug-renderer.log.1'];
function logAppend(file, msg) {
  try {
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      // まだ無いファイルは切り替え不要
    }
    fs.appendFileSync(file, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    // ログ失敗は無視
  }
}

// 画面側の例外の記録。1.5秒ごとの更新処理の中で起きるものは同じ内容が毎回届くので、
// 同じ文言は RENDERER_LOG_REPEAT_MS が過ぎるまで書かない（最初の記録が切り替えで流れて消えるのを防ぐ）
const RENDERER_LOG_REPEAT_MS = 10 * 60 * 1000;
const RENDERER_LOG_TRACKED_MAX = 100;
const rendererLoggedAt = new Map(); // 文言 -> 最後に書いた時刻
const RENDERER_LOG_MSG_MAX = 4000;
ipcMain.on('renderer:log-error', (_e, rawMsg) => {
  const msg = String(rawMsg).slice(0, RENDERER_LOG_MSG_MAX);
  const now = Date.now();
  const loggedAt = rendererLoggedAt.get(msg);
  // Map は挿入順を保つ。届くたびに入れ直して末尾へ送り、先頭が「最も長く届いていない文言」になるようにする
  rendererLoggedAt.delete(msg);
  if (loggedAt !== undefined && now - loggedAt < RENDERER_LOG_REPEAT_MS) {
    rendererLoggedAt.set(msg, loggedAt);
    return;
  }
  // 文言が毎回違う異常で覚える量が増え続けないよう、長く届いていないものから1件ずつ忘れる。
  // （全部忘れると、毎回届く同じ文言まで抑えが外れてしまう）
  if (rendererLoggedAt.size >= RENDERER_LOG_TRACKED_MAX) {
    rendererLoggedAt.delete(rendererLoggedAt.keys().next().value);
  }
  rendererLoggedAt.set(msg, now);
  logAppend(RENDERER_LOG, msg);
});

// 1.5秒ごとのtickで起きる異常は、同じものが続く間は最初の1回だけ記録する。
// 毎tick書くと、原因を示す最初の記録と発生時刻が切り替えで流れて消えるため。
// signature が変われば別の異常として記録し直す。解消したら clearProblem で戻し、再発時にまた記録する
const PROBLEM = {
  PANE_FORMAT: 'PANE FORMAT',
  CONDUCTOR: 'CONDUCTOR ERROR',
  TICK: 'TICK ERROR',
};
const activeProblems = new Map(); // key -> signature
function reportProblem(key, signature, detail) {
  if (activeProblems.get(key) === signature) return;
  activeProblems.set(key, signature);
  console.error(`[MimiTerm] ${key}: ${detail}`);
  logAppend(MAIN_LOG, `${key}: ${detail}`);
}
function clearProblem(key) {
  activeProblems.delete(key);
}
// 例外は「種類＋エラーコード＋投げられた場所」で同じ異常とみなす。
// 文言にパスや時刻などの可変部分が入っても、毎tick別物として書かないため。
// 場所は Node 内部（node:fs 等）を飛ばした最初のフレーム。内部だけなら先頭フレームを使う
function errorSignature(e) {
  const frames = String(e?.stack || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at '));
  const frame = frames.find((l) => !l.includes('node:')) || frames[0];
  if (!frame) return String(e);
  return `${e.name ?? 'Error'}:${e.code ?? ''}@${frame}`;
}
const reportError = (key, e) => reportProblem(key, errorSignature(e), e?.stack || String(e));

setInterval(async () => {
  try {
  if (!win || win.isDestroyed()) return;
  const out = await tmuxExecP([
    'list-panes',
    '-a',
    '-F',
    '#{session_name}\t#{window_activity}\t#{pane_current_command}\t#{pane_pid}\t#{socket_path}',
  ]);
  const activity = {};
  const paneCommands = {};
  const panePids = {};
  if (out) {
    let brokenLine = null;
    for (const line of out.trim().split('\n')) {
      const [sess, at, cmd, pid] = line.split('\t');
      if (pid === undefined) {
        // 区切りのタブ文字が届いていない（tmuxが非UTF-8扱いで置き換えた等）
        if (brokenLine === null) brokenLine = line;
        continue;
      }
      if (sess && sess.startsWith('mimi-')) {
        activity[sess] = Number(at) * 1000;
        paneCommands[sess] = cmd || null;
        panePids[sess] = Number(pid) || null;
      }
    }
    // 黙って全タブの状態を失わないよう知らせる。出力が取れなかったtick（out が null）は判定材料が無いので状態を変えない
    if (brokenLine !== null) {
      reportProblem(
        PROBLEM.PANE_FORMAT,
        'unsplittable',
        `tmux list-panes の出力を区切れません: ${JSON.stringify(brokenLine.slice(0, 120))}`
      );
    } else {
      clearProblem(PROBLEM.PANE_FORMAT);
    }
  }
  const sessions = collectClaudeSessions();
  const now = Date.now();
  const procSnap = await processSnapshot();
  const agentActive = collectAgentActivity(sessions, now);
  const working = {};
  // シェルのままバックグラウンドジョブ（cmd & 等）が動いているペインの検出
  const shellProcs = {};
  for (const sess of Object.keys(activity)) {
    const isShell = !paneCommands[sess] || SHELL_CMDS.includes(paneCommands[sess]);
    if (isShell && panePids[sess] && (procSnap.children.get(panePids[sess]) || []).length > 0) {
      shellProcs[sess] = true;
    }
  }
  for (const sess of Object.keys(activity)) {
    // 1) 出力が直近流れている（ストリーミング・スピナー描画中）
    // ただしタブ切替・リサイズ時のtmux再描画も「出力」に見えるため、3tick(約4.5秒)継続した時のみ採用する
    // （本物のターン開始はユーザー入力が即transcriptに書かれ信号②が先に発火するので、体感は遅れない）
    const activityFresh = now - activity[sess] < 4000;
    activityStreak.set(sess, activityFresh ? (activityStreak.get(sess) || 0) + 1 : 0);
    if (activityFresh && activityStreak.get(sess) >= 3) {
      working[sess] = true;
      continue;
    }
    // 2) transcriptが直近書かれている（メッセージ/ツール呼び出しが進行中）
    const info = sessions[sess];
    if (info?.transcriptPath) {
      try {
        if (now - fs.statSync(info.transcriptPath).mtimeMs < 15000) {
          working[sess] = true;
          continue;
        }
      } catch {
        // transcript未作成などは無視
      }
    }
    // 3) プロセスツリーのCPU: ツール実行中はclaude配下の子プロセスが働く（claude自身のCPUは見ない）
    // 瞬間的なシステム全体のCPUスパイクで全タブが一斉に✳化しないよう、3tick(約4.5秒)継続を要求する
    // （実際のツール実行はスパイクより圧倒的に長く、開始の即応は信号②が担う）
    const isShellOnly = !paneCommands[sess] || SHELL_CMDS.includes(paneCommands[sess]);
    const cpuHigh =
      !isShellOnly && panePids[sess] && toolProcessesCpu(procSnap, panePids[sess]) >= 5;
    cpuStreak.set(sess, cpuHigh ? (cpuStreak.get(sess) || 0) + 1 : 0);
    if (cpuHigh && cpuStreak.get(sess) >= 3) {
      working[sess] = true;
      continue;
    }
    // 4) サブエージェントのtranscriptが書き込まれ続けている（バックグラウンドエージェント）
    if (info?.sessionId && agentActive[info.sessionId]) {
      working[sess] = true;
    }
  }

  // ヒステリシス: 一度「作業中」になったら5秒間は維持し、信号の瞬断でチラつかないようにする
  for (const sess of Object.keys(activity)) {
    if (working[sess]) lastWorkingAt.set(sess, now);
    else if (now - (lastWorkingAt.get(sess) || 0) < 5000) working[sess] = true;
  }

  lastTick = { working, paneCommands, sessions };

  // ---- 通知とDockバッジ ----
  // 司令塔まわりの失敗で、後続の通知・Dockバッジ・状態pushを巻き添えにしない
  try {
    syncAgentMarks(loadState());
    publishWatching(loadState());
    clearProblem(PROBLEM.CONDUCTOR);
  } catch (e) {
    reportError(PROBLEM.CONDUCTOR, e);
  }
  const state = loadState();
  const notifEnabled = state.settings?.notifications !== false;
  let waitingCount = 0;
  for (const sess of Object.keys(activity)) {
    const info = sessions[sess];
    const cmd = paneCommands[sess];
    const isClaudePane = !!info && !!cmd && !SHELL_CMDS.includes(cmd);
    const stale = !info || now - info.updatedAt > 10 * 60 * 1000;
    const streak = workingStreak.get(sess) || 0;
    if (working[sess]) {
      workingStreak.set(sess, streak + 1);
      notifiedWaiting.delete(sess);
    } else {
      workingStreak.set(sess, 0);
    }
    if (isClaudePane && !working[sess] && !stale) {
      waitingCount++;
      // 直前まで数tick連続で作業中だった場合のみ「応答待ちになった」とみなす（チラつき防止）
      if (notifEnabled && streak >= 3 && !notifiedWaiting.has(sess)) {
        notifiedWaiting.add(sess);
        const tab = state.tabs.find((t) => !t.remote && t.tmuxSession === sess);
        const watching = win && win.isFocused() && state.activeTabId === tab?.id;
        if (tab && !watching) notifyTab(tab, '応答待ちになったよ 🐾');
      }
    }
    if (notifEnabled && isClaudePane && info?.pct != null) {
      if (info.pct >= 70 && !ctxAlerted.has(sess)) {
        ctxAlerted.add(sess);
        const tab = state.tabs.find((t) => !t.remote && t.tmuxSession === sess);
        if (tab) notifyTab(tab, `コンテキスト ${Math.round(info.pct)}% 🔥 そろそろ /compact か引き継ぎを`);
      } else if (info.pct < 60) {
        ctxAlerted.delete(sess);
      }
    }
  }
  // 未送信入力のスキャン（30秒ごと・作業していないClaudeタブだけ）
  unsentTick = (unsentTick + 1) % UNSENT_SCAN_EVERY_TICKS;
  if (unsentTick === 0) {
    const idle = Object.keys(activity).filter((sess) => {
      const cmd = paneCommands[sess];
      return !!sessions[sess] && !!cmd && !SHELL_CMDS.includes(cmd) && !working[sess];
    });
    await scanUnsentInput(state, idle);
  }
  // 入力待ちの司令塔への中継（3秒ごと）
  if (unsentTick % 2 === 0) relayAttention().catch(() => {});

  // 人の入力を待っているタブ（attention）は Dock バッジ・メニューで最優先に出す
  const attentionTabs = state.tabs.filter((t) => t.attention);
  if (app.dock && attentionTabs.length) {
    app.dock.setBadge(`🙋${attentionTabs.length}`);
    app.dock.setMenu(
      Menu.buildFromTemplate(
        attentionTabs.map((t) => ({
          label: `${ATTENTION_ICON[t.attention.kind] || '🙋'} ${t.name}`,
          click: () => {
            if (win && !win.isDestroyed()) {
              if (win.isMinimized()) win.restore();
              win.show();
              win.focus();
              win.webContents.send('tab:activate', t.id);
            }
          },
        }))
      )
    );
  } else if (app.dock) {
    app.dock.setBadge(waitingCount > 0 ? String(waitingCount) : '');
    // Dockアイコン右クリックで応答待ちタブの一覧→選択でジャンプ
    const waitingTabs = state.tabs.filter((t) => {
      if (t.remote) return false; // 稼働判定はローカルの tmux だけ
      const info = sessions[t.tmuxSession];
      const cmd = paneCommands[t.tmuxSession];
      return (
        info && cmd && !SHELL_CMDS.includes(cmd) && !working[t.tmuxSession] &&
        now - info.updatedAt <= 10 * 60 * 1000
      );
    });
    app.dock.setMenu(
      Menu.buildFromTemplate(
        waitingTabs.length
          ? waitingTabs.map((t) => ({
              label: `● ${t.name}`,
              click: () => {
                if (win && !win.isDestroyed()) {
                  if (win.isMinimized()) win.restore();
                  win.show();
                  win.focus();
                  win.webContents.send('tab:activate', t.id);
                }
              },
            }))
          : [{ label: '応答待ちのタブはないよ 🐾', enabled: false }]
      )
    );
  }
  if (win && !win.isDestroyed()) {
    win.webContents.send('claude:sessions', {
      sessions,
      activity,
      paneCommands,
      working,
      shellProcs,
      rateLimits: latestRateLimits,
    });
  }
  clearProblem(PROBLEM.TICK);
  } catch (e) {
    reportError(PROBLEM.TICK, e);
  }
}, 1500);

// 二重起動防止（開発版とパッケージ版の同時起動によるMCPポート競合も防ぐ）
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    for (const name of LEGACY_DEBUG_LOGS) fs.rm(path.join(STATE_DIR, name), { force: true }, () => {});
    buildMenu();
    // 開発起動（npm start）でもDockに猫アイコンを出す
    const devIcon = path.join(__dirname, '..', 'assets', 'icon-1024.png');
    if (app.dock && fs.existsSync(devIcon)) {
      app.dock.setIcon(devIcon);
    }
    createWindow();
    applyTmuxSyncFeature();
    refreshCalendarFromCache();
    startMcpServer({
      getState: loadState,
      getClaudeSessions: collectClaudeSessions,
      browser: browserOps,
      clipboard: { write: (text) => clipboard.writeText(text) },
      notifyAttention: (tab, attention) => notifyAttention(tab, attention),
      getTabRunState: tabRunState,
      getConductorEvents: latestConductorEvents,
      mutateState,
      closeTabOps: {
        getState: loadState,
        getTabRunState: tabRunState,
        getClaudeSessions: collectClaudeSessions,
        // 司令塔へイベントを流さない判定（publishWatching）と同じ: ウィンドウ前面で表示中のタブ
        getWatchingTabId: () => (win && !win.isDestroyed() && win.isFocused() ? loadState().activeTabId || null : null),
        mutateState,
        isShellCommand: (cmd) => !cmd || SHELL_CMDS.includes(cmd),
        appendClosedRecord: (record) => {
          fs.mkdirSync(STATE_DIR, { recursive: true });
          fs.appendFileSync(path.join(STATE_DIR, 'closed-tabs.jsonl'), `${JSON.stringify(record)}\n`);
        },
        tmux: {
          capture: (sess) => tmuxExecP(['capture-pane', '-e', '-p', '-t', sess]),
          paneCommand: async (sess) => {
            const out = await tmuxExecP(['display-message', '-p', '-t', sess, '#{pane_current_command}']);
            return out === null ? null : out.trim();
          },
          paneCwd: async (sess) => {
            const out = await tmuxExecP(['display-message', '-p', '-t', sess, '#{pane_current_path}']);
            return out === null ? null : out.trim() || null;
          },
          sendText: (sess, text) => tmuxExecP(['send-keys', '-t', sess, '-l', text]),
          sendEnter: (sess) => tmuxExecP(['send-keys', '-t', sess, 'Enter']),
          kill: async (sess) => {
            await tmuxExecP(['kill-session', '-t', sess]);
            fs.rm(path.join(SESSIONS_DIR, `${sess}.json`), { force: true }, () => {});
          },
        },
      },
    });
  });
}

app.on('window-all-closed', () => {
  // ptyをkillしてもtmuxセッション自体は生き残る（detach相当）
  for (const p of ptys.values()) p.kill();
  ptys.clear();
  app.quit();
});
