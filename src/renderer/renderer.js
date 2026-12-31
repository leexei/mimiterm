/* global Terminal, FitAddon, WebLinksAddon, Unicode11Addon, MimiSchedule */

// Finder / Dock から起動したアプリでは画面側のコンソールを後から見られないので、
// 拾われなかった例外は ~/.mimiterm/renderer.log に残す
window.addEventListener('error', (e) => {
  window.mimi?.logError?.(`window.onerror: ${e.message} @${e.filename}:${e.lineno}`);
});
window.addEventListener('unhandledrejection', (e) => {
  window.mimi?.logError?.(`unhandledrejection: ${e.reason?.stack || e.reason}`);
});

// シェル/Claude入力にそのまま渡せるよう、スペース等のシェル特殊文字だけをエスケープする
// （日本語ファイル名はそのまま残す。Finderからターミナルへのドラッグと同じ流儀）
function escapeShellPath(p) {
  return p.replace(/([ !"#$&'()*,:;<=>?@[\\\]^`{|}])/g, '\\$1');
}

// Claude Codeは引用ブロック（Slack/コンフル用の文面ドラフト等）を各行 ▎ 付きで
// 描画する。選択コピーでその装飾ごと持っていくと貼り付け先で邪魔になるため、
// 選択範囲の全行が引用装飾で揃っている場合に限りプレフィックスを剥がす。
// （表の罫線 │ や、装飾行と本文が混在する選択はそのまま＝誤爆防止）
function stripQuoteBars(text) {
  const lines = text.split('\n');
  const bar = /^\s*[▎▏▍▌](\s?)/;
  const blank = /^\s*$/;
  if (!lines.some((l) => bar.test(l))) return text;
  if (!lines.every((l) => bar.test(l) || blank.test(l))) return text;
  return lines.map((l) => l.replace(bar, '')).join('\n');
}

// Cmd+C はアクティブタブのターミナル選択を確実にコピーする。
// xterm(canvas描画)の選択はDOM選択ではないため、既定のメニュー「コピー」は
// フォーカスが端末の隠しtextareaに乗っている瞬間しか効かない（コピーできたり
// できなかったりの原因）。keydownで横取りして明示的に書き込む
window.addEventListener(
  'keydown',
  (e) => {
    if (!(e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'c')) return;
    const ae = document.activeElement;
    // リネーム欄など通常の入力要素は素通し（xtermの隠しtextareaは除く）
    if (
      ae &&
      (ae.tagName === 'INPUT' ||
        (ae.tagName === 'TEXTAREA' && !ae.classList.contains('xterm-helper-textarea')))
    )
      return;
    if (String(window.getSelection())) return; // サイドバー等のDOM選択は既定のコピーに任せる
    const entry = terms.get(state.activeTabId);
    if (entry && entry.term.hasSelection()) {
      const text = stripQuoteBars(entry.term.getSelection());
      if (text) {
        window.mimi.copyText(text);
        e.preventDefault();
        e.stopPropagation();
      }
    }
  },
  true
);

let state = { groups: [], tabs: [], activeTabId: null };
const terms = new Map(); // tabId -> { term, fit, container, attached }
let claudeSessions = {}; // tmuxSession -> { pct, model, sessionId, updatedAt }
let activityMap = {}; // tmuxSession -> 最終出力アクティビティ(ms epoch)
let workingMap = {}; // tmuxSession -> 作業中判定（main側で複数信号から算出）
let shellProcsMap = {}; // tmuxSession -> シェル配下でバックグラウンドジョブ実行中
const seenWaitingTabs = new Set(); // 応答待ちになってから一度開いた（既読の）タブID
let paneCommands = {}; // tmuxSession -> 前面プロセス名（zsh / claude / node 等）
const SPIN_FRAMES = ['✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳'];
let spinFrame = 0;

const groupsEl = document.getElementById('groups');
const terminalsEl = document.getElementById('terminals');

const uid = (prefix) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

// ローカル(JST)のYYYY-MM-DD。toISOStringはUTCで0〜9時にズレるので使わない
const localToday = () => MimiSchedule.todayStr();
let renderedDay = null; // サイドバーを最後に描いた日付（日付またぎの検知用）

function save() {
  window.mimi.saveState(state);
}

function updateWindowTitle() {
  const tab = state.tabs.find((t) => t.id === state.activeTabId);
  document.title = tab ? `${tab.name} — MimiTerm` : 'MimiTerm';
}

// ---------- sidebar rendering ----------

function render() {
  renderedDay = localToday();
  groupsEl.innerHTML = '';
  for (const group of state.groups) {
    groupsEl.appendChild(renderGroup(group));
  }
  renderEmptyHint();
  updateWindowTitle();
  renderTodayPanel();
  renderPinnedTabButton();
}

function renderGroup(group) {
  const groupEl = document.createElement('div');
  groupEl.className = 'group' + (group.collapsed ? ' collapsed' : '');

  const header = document.createElement('div');
  header.className = 'group-header';
  header.draggable = true;
  header.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/group-id', group.id);
  });
  header.innerHTML = `<svg class="chevron" viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M4 6l4 4 4-4z"/></svg>`;

  const name = document.createElement('span');
  name.className = 'group-name';
  name.textContent = group.name;
  header.appendChild(name);

  // 折りたたむと見出しも期限切れの赤も隠れるので、再開日が来ているタブの件数を見出しの右側に出す
  const groupTabs = state.tabs.filter((t) => t.groupId === group.id);
  if (group.collapsed) {
    const today = localToday();
    const dueCount = groupTabs.filter((t) => MimiSchedule.isDue(t.scheduledFor, today)).length;
    const overdueCount = groupTabs.filter((t) => MimiSchedule.sectionOf(t.scheduledFor, today).overdue).length;
    if (dueCount > 0) {
      const due = document.createElement('span');
      due.className = 'group-due' + (overdueCount > 0 ? ' overdue' : '');
      due.textContent = `⏰${dueCount}`;
      due.title =
        `再開予定日が来ているタブ ${dueCount}件` + (overdueCount > 0 ? `（うち期限切れ ${overdueCount}件）` : '');
      header.appendChild(due);
    }
  }

  const addTabBtn = iconButton('＋', 'タブを追加', (e) => {
    e.stopPropagation();
    createTab(group.id);
  });
  const delBtn = iconButton('🗑', 'グループを削除', (e) => {
    e.stopPropagation();
    deleteGroup(group);
  });
  header.appendChild(addTabBtn);
  header.appendChild(delBtn);

  header.addEventListener('click', () => {
    group.collapsed = !group.collapsed;
    save();
    render();
  });
  // クリックが折りたたみ→再renderに化けるとdblclickが成立しないため、名前上のclickは止める
  name.addEventListener('click', (e) => e.stopPropagation());
  name.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    startRename(name, group.name, (v) => {
      group.name = v;
      save();
      render();
    });
  });

  groupEl.appendChild(header);

  const tabsEl = document.createElement('div');
  tabsEl.className = 'tabs';
  // グループ内を再開予定日で区切る（今日/明日/今週/それ以降/未定）。並びは表示だけで、state.tabs の順序は変えない。
  // 予定日つきのタブが1つも無いグループは「未定」だけになるので、見出しを出さず従来どおりに並べる
  const sections = MimiSchedule.splitIntoSections(groupTabs, localToday());
  const showHeadings = sections.some((s) => s.key !== 'unscheduled');
  for (const section of sections) {
    if (showHeadings) tabsEl.appendChild(renderSectionHeading(section));
    for (const tab of section.tabs) tabsEl.appendChild(renderTab(tab, group, section.key));
  }
  groupEl.appendChild(tabsEl);

  // drop target: タブ移動（グループへ）/ グループ並び替え の両対応
  groupEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer.types.includes('text/group-id')) {
      const rect = groupEl.getBoundingClientRect();
      const before = e.clientY - rect.top < rect.height / 2;
      groupEl.classList.toggle('drop-before', before);
      groupEl.classList.toggle('drop-after', !before);
      groupEl.classList.remove('drag-over');
    } else {
      groupEl.classList.add('drag-over');
    }
  });
  groupEl.addEventListener('dragleave', () =>
    groupEl.classList.remove('drag-over', 'drop-before', 'drop-after')
  );
  groupEl.addEventListener('drop', (e) => {
    e.preventDefault();
    const before = groupEl.classList.contains('drop-before');
    groupEl.classList.remove('drag-over', 'drop-before', 'drop-after');
    const draggedGroupId = e.dataTransfer.getData('text/group-id');
    if (draggedGroupId) {
      moveGroupRelative(draggedGroupId, group, before);
      return;
    }
    const tabId = e.dataTransfer.getData('text/tab-id');
    const tab = state.tabs.find((t) => t.id === tabId);
    if (tab && tab.groupId !== group.id) {
      tab.groupId = group.id;
      save();
      render();
    }
  });

  return groupEl;
}

function renderSectionHeading(section) {
  const el = document.createElement('div');
  el.className = `schedule-section section-${section.key}`;
  el.title = MimiSchedule.sectionRange(section.key, localToday());
  const label = document.createElement('span');
  label.className = 'section-label';
  label.textContent = section.label;
  el.appendChild(label);
  const count = document.createElement('span');
  count.className = 'section-count';
  count.textContent = section.tabs.length;
  el.appendChild(count);
  if (section.overdueCount > 0) {
    const overdue = document.createElement('span');
    overdue.className = 'section-overdue';
    overdue.textContent = `期限切れ ${section.overdueCount}`;
    el.appendChild(overdue);
  }
  return el;
}

function moveGroupRelative(draggedId, targetGroup, before) {
  const dragged = state.groups.find((g) => g.id === draggedId);
  if (!dragged || dragged.id === targetGroup.id) return;
  state.groups = state.groups.filter((g) => g.id !== draggedId);
  const idx = state.groups.findIndex((g) => g.id === targetGroup.id) + (before ? 0 : 1);
  state.groups.splice(idx, 0, dragged);
  save();
  render();
}

function renderTab(tab, group, sectionKey) {
  const entry = terms.get(tab.id);
  const tabEl = document.createElement('div');
  tabEl.className =
    'tab' +
    (tab.id === state.activeTabId ? ' active' : '') +
    (entry && !entry.attached ? ' detached' : '');
  tabEl.dataset.tabId = tab.id;
  tabEl.draggable = true;

  const status = document.createElement('span');
  status.className = 'tab-status';
  tabEl.appendChild(status);
  applyStatus(status, tab);

  // 人の入力を待っている印（フックが付ける。バッジとは別枠なので 🤔 等を上書きしない）
  if (tab.attention) {
    const icons = { permission: '🙋', question: '🙋', limit: '⛔', error: '🔌', unsent: '✍️' };
    const labels = {
      permission: '許可ダイアログで待機中',
      question: '質問の答えを待機中',
      limit: '使用上限で停止中',
      error: '接続断/サーバーエラーで停止中',
      unsent: '入力欄に未送信の文字あり',
    };
    const att = document.createElement('span');
    att.className = `attention-badge ${tab.attention.kind}`;
    att.textContent = icons[tab.attention.kind] || '🙋';
    const since = tab.attention.since
      ? new Date(tab.attention.since).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
      : '';
    att.title = `${labels[tab.attention.kind] || '入力待ち'}${since ? `（${since}〜）` : ''}` +
      (tab.attention.message ? `\n${tab.attention.message}` : '');
    tabEl.appendChild(att);
    tabEl.classList.add('needs-attention');
  }

  if (tab.badgeEmoji) {
    const emoji = document.createElement('span');
    emoji.className = 'emoji-badge';
    emoji.textContent = tab.badgeEmoji;
    tabEl.appendChild(emoji);
  }

  if (tab.id === state.conductorTabId) {
    tabEl.classList.add('conductor');
    const mark = document.createElement('span');
    mark.className = 'conductor-mark';
    mark.textContent = '🎛';
    mark.title = '司令塔タブ: 他のタブへ指示を出し、状況を集める';
    tabEl.appendChild(mark);
  }

  const name = document.createElement('span');
  name.className = 'tab-name';
  name.textContent = tab.name;
  tabEl.appendChild(name);

  // Claude以外のエージェントが動いたことのあるタブの目印（消えない）。司令塔の対象外になる
  for (const label of tab.agentMarks || []) {
    const mark = document.createElement('span');
    mark.className = 'agent-mark';
    mark.textContent = label.slice(0, 1).toUpperCase();
    mark.title = `${label} が動作したタブ（司令塔の対象外）`;
    tabEl.appendChild(mark);
  }
  if (tab.conductorExcluded && !tab.agentMarks?.length) {
    const mark = document.createElement('span');
    mark.className = 'agent-mark manual';
    mark.textContent = '⊘';
    mark.title = '司令塔の対象外に指定したタブ';
    tabEl.appendChild(mark);
  }

  // 暦として壊れた値は「未定」扱いなので、チップも出さない
  if (MimiSchedule.isYmd(tab.scheduledFor)) {
    const due = MimiSchedule.isDue(tab.scheduledFor, localToday());
    const overdue = tab.scheduledFor < localToday();
    if (overdue) tabEl.classList.add('overdue');
    // 日付グループに入っているタブは、グループ名が同じ日付を示すのでチップは重複。
    // 当日を迎えたものだけ ⏰ を残して気づけるようにする
    const shownByGroup = group?.name === `📅 ${tab.scheduledFor}`;
    if (!shownByGroup || due) {
      // 年内は月日だけ。年をまたぐ予定は年も出す（08/06 が実は来年、を防ぐ）
      const sameYear = tab.scheduledFor.slice(0, 4) === localToday().slice(0, 4);
      const label = sameYear
        ? tab.scheduledFor.slice(5).replace('-', '/')
        : tab.scheduledFor.replace(/-/g, '/');
      const chip = document.createElement('span');
      chip.className = 'schedule-chip' + (overdue ? ' overdue' : due ? ' due' : '');
      // 日付グループ名や「今日」「明日」の見出しが同じ日付を示しているなら、絵文字だけにしてタブ名の幅を空ける。
      // 期限切れは、いつの予定だったかが要るので日付を残す
      const dateShownElsewhere = shownByGroup || sectionKey === 'today' || sectionKey === 'tomorrow';
      const icon = due ? '⏰' : '⏳';
      chip.textContent = dateShownElsewhere && !overdue ? icon : `${icon}${label}`;
      chip.title = overdue
        ? `再開予定日を過ぎています: ${tab.scheduledFor}`
        : due
          ? `再開予定日が来ています: ${tab.scheduledFor}`
          : `再開予定: ${tab.scheduledFor}`;
      tabEl.appendChild(chip);
    }
  }

  const badge = document.createElement('span');
  badge.className = 'tab-badge';
  tabEl.appendChild(badge);
  applyBadge(badge, tab);

  const closeBtn = iconButton('✕', 'タブを閉じる', (e) => {
    e.stopPropagation();
    closeTab(tab);
  });
  tabEl.appendChild(closeBtn);

  tabEl.addEventListener('click', () => activateTab(tab.id));
  tabEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showTabMenu(tab, e.clientX, e.clientY);
  });
  attachHoverPreview(tabEl, tab);
  name.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    startRename(name, tab.name, (v) => {
      tab.name = v;
      save();
      render();
    });
  });
  tabEl.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/tab-id', tab.id);
  });

  // タブ上へのドロップ = 並び替え（マウス位置で前後どちらに挿すか決める）
  // グループのドラッグ中はここでは扱わず、親グループのハンドラに任せる
  tabEl.addEventListener('dragover', (e) => {
    if (e.dataTransfer.types.includes('text/group-id')) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = tabEl.getBoundingClientRect();
    const before = e.clientY - rect.top < rect.height / 2;
    tabEl.classList.toggle('drop-before', before);
    tabEl.classList.toggle('drop-after', !before);
  });
  tabEl.addEventListener('dragleave', () => {
    tabEl.classList.remove('drop-before', 'drop-after');
  });
  tabEl.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const before = tabEl.classList.contains('drop-before');
    tabEl.classList.remove('drop-before', 'drop-after');
    const draggedId = e.dataTransfer.getData('text/tab-id');
    moveTabRelative(draggedId, tab, before);
  });

  return tabEl;
}

// タブの右クリックメニュー（司令塔まわりの指定）
const tabMenuEl = document.createElement('div');
tabMenuEl.id = 'tab-menu';
tabMenuEl.className = 'hidden';
document.body.appendChild(tabMenuEl);
document.addEventListener('click', () => tabMenuEl.classList.add('hidden'));
window.addEventListener('blur', () => tabMenuEl.classList.add('hidden'));

function showTabMenu(tab, x, y) {
  const tabId = tab.id;
  // リモートタブは稼働状態を取れないので、司令塔にも司令塔の対象にもしない
  const excluded = !!(tab.agentMarks?.length || tab.conductorExcluded || tab.remote);
  const isConductor = state.conductorTabId === tabId;
  // メニュー表示中にstateがreloadされるとタブのオブジェクトが入れ替わるので、実行時に引き直す
  const apply = (fn) => () => {
    const current = state.tabs.find((t) => t.id === tabId);
    if (!current) return;
    fn(current);
    save();
    render();
  };
  const items = [];
  if (isConductor) {
    items.push(['🎛 司令塔を解除', apply(() => delete state.conductorTabId)]);
  } else if (!excluded) {
    items.push([
      '🎛 このタブを司令塔にする',
      apply((t) => {
        if (!t.agentMarks?.length && !t.conductorExcluded && !t.remote) state.conductorTabId = tabId;
      }),
    ]);
  }
  if (tab.conductorExcluded) {
    items.push(['司令塔の対象に戻す', apply((t) => delete t.conductorExcluded)]);
  } else if (!tab.agentMarks?.length) {
    items.push([
      '⊘ 司令塔の対象外にする',
      apply((t) => {
        t.conductorExcluded = true;
        if (state.conductorTabId === tabId) delete state.conductorTabId;
      }),
    ]);
  }
  if (tab.agentMarks?.length) {
    items.push([
      `目印を消す（${tab.agentMarks.join(', ')}）`,
      () => {
        const ok = confirm(
          `「${tab.name}」の目印を消すと、このタブは司令塔の対象に戻ります。\n` +
            'エージェントが動作中、または異常終了して登録が残っている間は、目印はすぐに付き直します。よろしいですか？'
        );
        // 目印はmain側が持つ（レンダラーの保存では消えない）ので、mainに消してもらう
        if (ok) window.mimi.clearAgentMarks(tabId);
      },
    ]);
  }
  tabMenuEl.replaceChildren(
    ...items.map(([label, run]) => {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.addEventListener('click', run);
      return btn;
    })
  );
  tabMenuEl.classList.remove('hidden');
  tabMenuEl.style.left = `${Math.min(x, window.innerWidth - tabMenuEl.offsetWidth - 8)}px`;
  tabMenuEl.style.top = `${Math.min(y, window.innerHeight - tabMenuEl.offsetHeight - 8)}px`;
}

function moveTabRelative(draggedId, targetTab, before) {
  const dragged = state.tabs.find((t) => t.id === draggedId);
  if (!dragged || dragged.id === targetTab.id) return;
  state.tabs = state.tabs.filter((t) => t.id !== draggedId);
  dragged.groupId = targetTab.groupId;
  const idx = state.tabs.findIndex((t) => t.id === targetTab.id) + (before ? 0 : 1);
  state.tabs.splice(idx, 0, dragged);
  save();
  render();
  // 表示は予定日の区切り→日付順なので、予定日の違うタブの所へ落としても見た目の位置は動かない。
  // 無反応に見えないよう理由を伝える（グループ移動と、同じ予定日どうしの並べ替えは反映される）
  const dateOf = (t) => (MimiSchedule.isYmd(t.scheduledFor) ? t.scheduledFor : null);
  if (dateOf(dragged) !== dateOf(targetTab)) {
    showToast('タブは再開予定日の順に並ぶよ。区切りを移すには予定日を変えてね');
  }
}

function iconButton(label, title, onClick) {
  const btn = document.createElement('button');
  btn.className = 'icon-btn';
  btn.textContent = label;
  btn.title = title;
  btn.addEventListener('click', onClick);
  return btn;
}

function startRename(spanEl, current, commit) {
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.value = current;
  spanEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (apply) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (apply && v) commit(v);
    else render();
  };
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // IME変換確定のEnterでは決定しない
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

// ---------- ホバープレビュー ----------
// タブに乗せると、そのtmuxセッションの現在画面をポップオーバー表示する（tmux capture-pane、LLM不要）

let previewEl = null;
let previewToken = 0;

function hidePreview() {
  previewToken++;
  if (previewEl) {
    previewEl.remove();
    previewEl = null;
  }
}

function attachHoverPreview(tabEl, tab) {
  let timer = null;
  tabEl.addEventListener('mouseenter', () => {
    timer = setTimeout(async () => {
      // アクティブタブは本物が見えているのでプレビュー不要
      if (tab.id === state.activeTabId) return;
      const token = ++previewToken;
      const text = tab.remote ? null : await window.mimi.capturePane(tab.tmuxSession);
      if (token !== previewToken) return; // すでにマウスが離れた
      showPreview(tabEl, tab, text);
    }, 350);
  });
  tabEl.addEventListener('mouseleave', () => {
    clearTimeout(timer);
    hidePreview();
  });
  tabEl.addEventListener('click', () => {
    clearTimeout(timer);
    hidePreview();
  });
}

function showPreview(tabEl, tab, text) {
  hidePreview();
  previewToken++; // hidePreviewのincrementと合わせトークンを進めておく
  const info = claudeSessions[localSession(tab)];
  const lines = (text ?? '').split('\n').filter((l, i, arr) => !(l === '' && arr[i + 1] === ''));
  const tail = lines.slice(-24).join('\n');

  previewEl = document.createElement('div');
  previewEl.id = 'tab-preview';
  const meta = [info?.model, info?.pct != null ? `ctx ${Math.round(info.pct)}%` : null]
    .filter(Boolean)
    .join(' ・ ');
  const header = document.createElement('div');
  header.className = 'preview-header';
  header.textContent = meta ? `${tab.name} — ${meta}` : tab.name;
  const body = document.createElement('pre');
  body.className = 'preview-body';
  body.textContent = text == null ? '（セッションが起動していないよ）' : tail || '（画面は空だよ）';
  previewEl.appendChild(header);
  previewEl.appendChild(body);
  document.body.appendChild(previewEl);

  const rect = tabEl.getBoundingClientRect();
  const top = Math.min(rect.top, window.innerHeight - previewEl.offsetHeight - 12);
  previewEl.style.left = `${rect.right + 8}px`;
  previewEl.style.top = `${Math.max(8, top)}px`;
}

// タブの稼働状態: 出力が流れている=考え中(スピナー) / Claudeセッションありで静止=応答待ち(●)
function applyStatus(statusEl, tab) {
  const info = claudeSessions[localSession(tab)];
  const cmd = paneCommands[localSession(tab)];
  const isShell = !cmd || SHELL_COMMANDS.includes(cmd);
  const isClaudeCmd = cmd === 'claude.exe' || cmd === 'claude' || cmd === 'node';
  if (!isShell && !isClaudeCmd) {
    // Claude以外のプロセスが前面で動いてる（モニター・tail・ビルド・エディタ等）
    statusEl.className = 'tab-status proc';
    statusEl.textContent = '⚙';
    statusEl.title = `実行中: ${cmd}`;
  } else if (isShell && shellProcsMap[localSession(tab)]) {
    // シェルのままバックグラウンドジョブが動いてる
    statusEl.className = 'tab-status proc';
    statusEl.textContent = '⚙';
    statusEl.title = 'バックグラウンドジョブ実行中';
  } else if (isClaudeCmd && workingMap[localSession(tab)]) {
    statusEl.className = 'tab-status busy';
    statusEl.textContent = SPIN_FRAMES[spinFrame % SPIN_FRAMES.length];
    statusEl.title = '考え中…';
  } else if (isClaudeCmd && info) {
    const stale = Date.now() - info.updatedAt > 10 * 60 * 1000;
    if (info.permissionMode === 'plan') {
      // planモードのまま止まっている = 計画の承認待ちの可能性が高い
      statusEl.className = 'tab-status plan' + (stale ? ' stale' : '');
      statusEl.textContent = '📋';
      statusEl.title = 'planモードで停止中（計画の承認待ちかも）';
    } else {
      statusEl.className = 'tab-status waiting' + (stale ? ' stale' : '');
      statusEl.textContent = '●';
      statusEl.title = stale ? '待機中（10分以上更新なし）' : '応答待ち';
    }
  } else {
    statusEl.className = 'tab-status';
    statusEl.textContent = '';
    statusEl.title = '';
  }
}

setInterval(() => {
  spinFrame++;
  document.querySelectorAll('.tab-status.busy').forEach((el) => {
    el.textContent = SPIN_FRAMES[spinFrame % SPIN_FRAMES.length];
  });
}, 280);

// Claude Code コンテキスト使用率バッジ（statusline-tap.sh 経由の情報）
function applyBadge(badgeEl, tab) {
  const info = claudeSessions[localSession(tab)];
  if (!info || info.pct == null) {
    badgeEl.textContent = '';
    badgeEl.className = 'tab-badge';
    return;
  }
  const pct = Math.round(info.pct);
  const level = pct >= 70 ? 'high' : pct >= 50 ? 'mid' : 'low';
  const stale = Date.now() - info.updatedAt > 10 * 60 * 1000;
  badgeEl.textContent = `${pct}%`;
  badgeEl.className = `tab-badge ${level}${stale ? ' stale' : ''}`;
  badgeEl.title = `${info.model ?? ''}\nsession: ${info.sessionId ?? '?'}${stale ? '\n(10分以上更新なし)' : ''}`;
}

function updateBadges() {
  document.querySelectorAll('.tab').forEach((el) => {
    const tab = state.tabs.find((t) => t.id === el.dataset.tabId);
    if (!tab) return;
    const badgeEl = el.querySelector('.tab-badge');
    if (badgeEl) applyBadge(badgeEl, tab);
    const statusEl = el.querySelector('.tab-status');
    if (statusEl) applyStatus(statusEl, tab);
    // 応答待ちを一度見たタブは薄く（既読）。再び作業が始まると未読に戻る
    if (workingMap[localSession(tab)]) seenWaitingTabs.delete(tab.id);
    const waiting = !!claudeSessions[localSession(tab)] && !workingMap[localSession(tab)];
    el.classList.toggle(
      'seen',
      waiting && seenWaitingTabs.has(tab.id) && tab.id !== state.activeTabId
    );
  });
}

// active/detached の見た目更新。DOMを作り直すとdblclick等が途切れるため、クラス切替のみ行う
function updateSidebarActive() {
  document.querySelectorAll('.tab').forEach((el) => {
    const id = el.dataset.tabId;
    const entry = terms.get(id);
    el.classList.toggle('active', id === state.activeTabId);
    el.classList.toggle('detached', !!entry && !entry.attached);
  });
}

function renderEmptyHint() {
  const existing = document.getElementById('empty-hint');
  if (existing) existing.remove();
  if (state.tabs.length > 0) return;
  const hint = document.createElement('div');
  hint.id = 'empty-hint';
  hint.innerHTML = `
    <svg viewBox="0 0 100 100" width="80" height="80">
      <path fill="currentColor" d="M20 40 L14 14 L34 26 Q50 20 66 26 L86 14 L80 40 Q90 55 88 72 Q86 92 50 94 Q14 92 12 72 Q10 55 20 40 Z" />
    </svg>
    <div>グループの「＋」からタブを作ってね 🐾</div>`;
  terminalsEl.appendChild(hint);
}

// ---------- groups / tabs ----------

function createGroup() {
  state.groups.push({ id: uid('g'), name: `📅 ${localToday()}`, collapsed: false });
  save();
  render();
}

function deleteGroup(group) {
  const tabsInGroup = state.tabs.filter((t) => t.groupId === group.id);
  if (tabsInGroup.length > 0) {
    const remoteCount = tabsInGroup.filter((t) => t.remote).length;
    const note = remoteCount > 0 ? `（リモートの ${remoteCount} 個は相手側の tmux セッションを残します）` : '';
    if (!confirm(`グループ「${group.name}」の ${tabsInGroup.length} 個のタブと tmux セッションをすべて終了します${note}。よろしいですか？`)) return;
    for (const tab of tabsInGroup) removeTab(tab, true);
  }
  state.groups = state.groups.filter((g) => g.id !== group.id);
  save();
  render();
}

// settings.autoTrustNewTabs 有効時、タブ起動前にcwd（省略時はホーム）のtrustダイアログを事前承認する
async function autoTrustCwd(cwd) {
  if (state.settings?.autoTrustNewTabs === true) await window.mimi.trustDir(cwd || '');
}

async function createTab(groupId) {
  const tab = {
    id: uid('t'),
    name: '新しいタブ',
    groupId,
    tmuxSession: uid('mimi'),
  };
  state.tabs.push(tab);
  const group = state.groups.find((g) => g.id === groupId);
  if (group) group.collapsed = false;
  save();
  render();
  await autoTrustCwd();
  activateTab(tab.id);
}

function closeTab(tab) {
  if (tab.remote) {
    // リモートのセッションは相手側の持ち物なので、タブを閉じても終了させない（detach だけ）
    if (!confirm(`タブ「${tab.name}」を閉じます（${tab.remote.host} の tmux セッションは残ります）。よろしいですか？`)) return;
    removeTab(tab, false);
    save();
    render();
    return;
  }
  if (!confirm(`タブ「${tab.name}」を閉じて tmux セッションも終了します。よろしいですか？`)) return;
  removeTab(tab, true);
  save();
  render();
}

function removeTab(tab, killSession) {
  // 先に状態から消す（ターミナル破棄が例外を投げてもタブがサイドバーに残らないように）
  state.tabs = state.tabs.filter((t) => t.id !== tab.id);
  if (state.activeTabId === tab.id) state.activeTabId = null;
  if (state.conductorTabId === tab.id) delete state.conductorTabId;
  // リモートのセッションは相手側の持ち物なので、タブを消しても終了させない
  if (killSession && !tab.remote) window.mimi.killTmuxSession(tab.tmuxSession);
  disposeTerm(tab.id);
}

// main 側（MCP の close_tab）が state からタブを消したとき、残った端末を片付ける。
// tmux セッションの終了は main 側で済んでいるので、ここでは端末と pty だけを破棄する
function disposeRemovedTerms() {
  const alive = new Set(state.tabs.map((t) => t.id));
  for (const id of [...terms.keys()]) {
    if (!alive.has(id)) disposeTerm(id);
  }
}

function disposeTerm(tabId) {
  const entry = terms.get(tabId);
  terms.delete(tabId);
  if (entry) {
    window.mimi.ptyKill(tabId);
    clearTimeout(entry.syncTimer);
    try {
      entry.webgl?.dispose();
      entry.webgl = null;
    } catch {
      // WebGLコンテキスト破棄失敗は無視してよい
    }
    try {
      entry.term.dispose();
    } catch {
      // dispose中の例外でクローズ処理を止めない
    }
    entry.container.remove();
  }
}

// ---------- terminals ----------

// 復旧結果の通知。actionを渡すとボタン付きになる（例: claude --resume の提案）
let toastTimer = null;
function showToast(msg, action) {
  const el = document.getElementById('toast');
  el.replaceChildren();
  el.appendChild(document.createTextNode(msg));
  if (action) {
    const btn = document.createElement('button');
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      hideToast();
      action.run();
    });
    el.appendChild(btn);
  }
  el.classList.add('visible');
  clearTimeout(toastTimer);
  // 提案付きは押す時間を長めに取る
  toastTimer = setTimeout(hideToast, action ? 20000 : 5000);
}
function hideToast() {
  document.getElementById('toast').classList.remove('visible');
}

// 緊急復旧: アクティブタブのxterm/ptyを丸ごと作り直してtmuxへ再attachする。
// 描画が真っ白（WebGLコンテキスト喪失等）・入力が届かない（pty詰まり）・
// attached状態の食い違い、いずれもtmuxセッション自体は無傷なので、
// クライアント側を捨てて張り直せば画面ごと復元される。マウスだけで押せるのが要件。
// 張り直し後に前面プロセスを確認し、claudeが死んでシェルに落ちていたらresumeを提案する
const PLAIN_SHELLS = new Set(['zsh', 'bash', 'fish', 'sh', '-zsh', '-bash']);

// 稼働判定（claudeSessions 等）はローカルの tmux セッション名で引く。リモートタブは対象外
function localSession(tab) {
  return tab.remote ? undefined : tab.tmuxSession;
}

// main へ渡す ssh 先。ローカルタブは undefined。
// remote はあるのに host が壊れているタブは '' を渡して main に断らせる（undefined だとローカルの同名セッションを触ってしまう）
function remoteHostOf(tab) {
  if (!tab.remote) return undefined;
  return typeof tab.remote.host === 'string' ? tab.remote.host : '';
}

function knownClaudeSessionId(tab) {
  return claudeSessions[localSession(tab)]?.sessionId || tab.claudeSessionId || null;
}

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function suggestResume(tab, reason) {
  // Claude以外のエージェント（agent-sessions登録あり）を優先: 登録は動作中だけ残るので、それが直近のもの
  // 登録（~/.mimiterm/agent-sessions）はローカルのセッション名で引くので、リモートタブでは見ない
  const agent = tab.remote ? null : await window.mimi.agentSession(tab.tmuxSession);
  if (agent) {
    const cmd = agent.cwd ? `cd ${shellQuote(agent.cwd)} && ${agent.resumeCommand}` : agent.resumeCommand;
    showToast(`${reason}。前回の${agent.label}セッションを再開する？`, {
      label: `▶ ${agent.label} を再開`,
      run: () => window.mimi.ptyInput(tab.id, `${cmd}\r`),
    });
    return;
  }
  const sid = knownClaudeSessionId(tab);
  if (!sid) {
    showToast(`${reason}。再開できるClaudeセッションIDは見つからなかったよ`);
    return;
  }
  showToast(`${reason}。前回のClaudeセッションを再開する？`, {
    label: `▶ claude --resume ${sid.slice(0, 8)}…`,
    run: () => window.mimi.ptyInput(tab.id, `claude --resume ${sid}\r`),
  });
}

async function recoverActiveTab() {
  const tab = state.tabs.find((t) => t.id === state.activeTabId) || state.tabs[0];
  if (!tab) return;
  // Step1: 張り直す前にtmuxセッションの生死を見ておく（張り直すと -A で必ず出来てしまうため）
  const before = await window.mimi.tmuxProbe(tab.tmuxSession, remoteHostOf(tab));
  if (before.exists === null) {
    // リモートで ssh がつながらない。セッションが消えたとは限らないので、作り直さずに知らせる
    showToast(`${tab.remote?.host} につながらないよ（${before.error}）`);
    return;
  }
  // Step2: クライアント側（xterm/pty）を丸ごと作り直して再attach
  const entry = terms.get(tab.id);
  terms.delete(tab.id);
  window.mimi.ptyKill(tab.id); // tmuxはdetachされるだけでセッションは生き残る
  if (entry) {
    clearTimeout(entry.syncTimer);
    try {
      entry.webgl?.dispose();
    } catch {
      // WebGLコンテキスト破棄失敗は無視してよい
    }
    try {
      entry.term.dispose();
    } catch {
      // dispose中の例外で復旧を止めない
    }
    try {
      entry.container.remove();
    } catch {
      // コンテナが既に外れていても続行
    }
  }
  await activateTab(tab.id);
  if (!before.exists) {
    suggestResume(tab, 'tmuxセッションが消えていたので作り直したよ');
    return;
  }
  showToast('ターミナルを張り直したよ');
  // Step3: attachが落ち着いてから前面プロセスを確認。claudeのはずがシェルに落ちていたら提案
  setTimeout(async () => {
    const probe = await window.mimi.tmuxProbe(tab.tmuxSession, remoteHostOf(tab));
    if (!probe.exists || !PLAIN_SHELLS.has(probe.command)) return;
    // エージェントの再開情報（~/.mimiterm/agent-sessions）はローカルのセッション名で引くので、リモートタブでは見ない
    const agent = tab.remote ? null : await window.mimi.agentSession(tab.tmuxSession);
    if (agent || knownClaudeSessionId(tab)) {
      suggestResume(tab, `ターミナルは張り直したけど、${agent ? agent.label : 'claude'}が動いてないみたい`);
    }
  }, 800);
}

document.getElementById('recover-tab').addEventListener('click', () => {
  recoverActiveTab();
});

// 🆘エスカレーション: 壊れたタブとは別の新規タブでclaudeを起動し、
// 状況ファイル（capture-pane等）を渡して外から復旧してもらう。
// 壊れたタブ自身やそのclaudeに依存しないので、🚑で直らないケースの保険になる
document.getElementById('diagnose-tab').addEventListener('click', async () => {
  const tab = state.tabs.find((t) => t.id === state.activeTabId);
  if (!tab) return;
  const file = await window.mimi.diagnosePrepare({
    tabName: tab.name,
    tmuxSession: tab.tmuxSession,
    claudeSessionId: knownClaudeSessionId(tab),
    remoteHost: remoteHostOf(tab),
  });
  const dtab = {
    id: uid('t'),
    name: `🆘 ${tab.name} 診断`,
    groupId: tab.groupId,
    tmuxSession: uid('mimi'),
  };
  state.tabs.push(dtab);
  save();
  render();
  await autoTrustCwd();
  await activateTab(dtab.id, `claude '🆘MimiTermのタブ復旧依頼だよ。${file} を読んで、書かれているタブを調査・復旧して。'`);
});

// 📌常設タブボタン: settings.pinnedTab = { name, command, group?, label? } を設定すると
// サイドバーに表示される。クリックで同名タブへ切り替え（無ければ作成して command を実行）。
// 二重作成はしない。タブはあるがコマンドが終了してシェルに戻っている場合は、🚑と同じ流儀で再実行を提案する
const pinnedTabButton = document.getElementById('pinned-tab');

function renderPinnedTabButton() {
  const pin = state.settings?.pinnedTab;
  if (pin?.name && pin?.command) {
    pinnedTabButton.textContent = pin.label || `📌 ${pin.name}`;
    pinnedTabButton.classList.remove('hidden');
  } else {
    pinnedTabButton.classList.add('hidden');
  }
}

pinnedTabButton.addEventListener('click', async () => {
  const pin = state.settings?.pinnedTab;
  if (!pin?.name || !pin?.command) return;
  const existing = state.tabs.find((t) => t.name === pin.name);
  if (existing) {
    await activateTab(existing.id);
    showToast(`「${pin.name}」タブに切り替えたよ`);
    // attachが落ち着いてから前面プロセスを確認。コマンドが動いていなければ再実行を提案
    setTimeout(async () => {
      const probe = await window.mimi.tmuxProbe(existing.tmuxSession, remoteHostOf(existing));
      if (probe.exists && PLAIN_SHELLS.has(probe.command)) {
        showToast(`「${pin.name}」タブはあるけど、コマンドが動いてないみたい`, {
          label: `▶ ${pin.command}`,
          run: () => window.mimi.ptyInput(existing.id, `${pin.command}\r`),
        });
      }
    }, 800);
    return;
  }
  let group = null;
  if (pin.group) {
    group = state.groups.find((g) => g.name === pin.group);
    if (!group) {
      group = { id: uid('g'), name: pin.group, collapsed: false };
      state.groups.push(group);
    }
    group.collapsed = false;
  }
  // cwdは渡さない＝ホームディレクトリ起動（リポジトリ配下のsandbox巻き込み防止）
  const tab = {
    id: uid('t'),
    name: pin.name,
    groupId: group ? group.id : currentGroupId(),
    tmuxSession: uid('mimi'),
  };
  state.tabs.push(tab);
  save();
  render();
  await autoTrustCwd();
  await activateTab(tab.id, pin.command);
});

// 🎛司令塔ボタン: 司令塔タブへ切り替える。無ければ作成し、司令塔用の指示を付けてClaudeを起動する。
// 指示文とイベント受信スクリプトは `scripts/setup.sh conductor` が ~/.mimiterm/conductor/ へ配置する
const CONDUCTOR_COMMAND =
  'claude -n conductor --append-system-prompt "$(cat ~/.mimiterm/conductor/prompt.md)" "司令塔モードを開始して"';

document.getElementById('conductor-tab').addEventListener('click', async () => {
  const existing = state.tabs.find((t) => t.id === state.conductorTabId);
  if (existing) {
    await activateTab(existing.id);
    setTimeout(async () => {
      const probe = await window.mimi.tmuxProbe(existing.tmuxSession, remoteHostOf(existing));
      if (probe.exists && PLAIN_SHELLS.has(probe.command)) {
        showToast('司令塔タブでClaudeが動いてないみたい', {
          label: '▶ 司令塔を起動',
          run: () => window.mimi.ptyInput(existing.id, `${CONDUCTOR_COMMAND}\r`),
        });
      }
    }, 800);
    return;
  }
  if (!(await window.mimi.conductorReady())) {
    showToast('司令塔の準備がまだだよ。リポジトリで scripts/setup.sh conductor を実行してね');
    return;
  }
  // cwdは渡さない＝ホームディレクトリ起動（リポジトリ配下のsandbox巻き込み防止）
  const tab = { id: uid('t'), name: '司令塔', groupId: currentGroupId(), tmuxSession: uid('mimi') };
  state.tabs.push(tab);
  state.conductorTabId = tab.id;
  save();
  render();
  await autoTrustCwd();
  await activateTab(tab.id, CONDUCTOR_COMMAND);
});

// おまかせ🚀ボタン: どのタブを見ていても、司令塔タブのClaudeへ進行GOの定型文をワンクリックで送る。
// 送信は会話ビューと同じ convo:send（ダイアログ表示中・未送信文字ありのガード付き）。
// 文言は settings.omakaseText で変えられる
const OMAKASE_DEFAULT_TEXT = 'おまかせで進めて';
let omakaseSending = false;

document.getElementById('omakase').addEventListener('click', async () => {
  if (omakaseSending) return;
  const tab = state.tabs.find((t) => t.id === state.conductorTabId);
  if (!tab) {
    showToast('司令塔タブが見つからないよ（🎛ボタンかタブの右クリックで設定してね）');
    return;
  }
  const btn = document.getElementById('omakase');
  omakaseSending = true;
  btn.disabled = true;
  try {
    const text = String(state.settings?.omakaseText || OMAKASE_DEFAULT_TEXT);
    const r = await window.mimi.convoSend({ tmuxSession: tab.tmuxSession, text });
    if (r.ok) showToast(`司令塔へ「${text}」を送ったよ 🚀`);
    else showToast(`司令塔へ送れなかった: ${r.reason}`);
  } catch {
    showToast('司令塔へ送れなかった（送信エラー）');
  } finally {
    omakaseSending = false;
    btn.disabled = false;
  }
});

// 背景画像設定（MCPのset_backgroundから変更される）
function currentTheme() {
  const bg = state.settings?.background;
  const opacity = state.settings?.backgroundOpacity ?? 0.25;
  return {
    background: bg ? `rgba(30, 30, 46, ${Math.max(0.4, 1 - opacity)})` : '#1e1e2e',
    foreground: '#cdd6f4',
    cursor: '#f5c2e7',
    // 既定の明色ハイライトだと明色文字が同化して読めないため、暗めのsurface色を明示する
    selectionBackground: '#585b70',
    selectionInactiveBackground: '#45475a',
  };
}

// WebGLレンダラー: セル幅の丸め誤差蓄積による右端欠けを防ぐ。
// 背景画像使用時は透過描画のためDOMレンダラーに切り替える
function syncRenderer(entry) {
  const wantWebgl = !state.settings?.background;
  if (wantWebgl && !entry.webgl) {
    try {
      const addon = new WebglAddon.WebglAddon();
      addon.onContextLoss(() => {
        addon.dispose();
        entry.webgl = null;
      });
      entry.term.loadAddon(addon);
      entry.webgl = addon;
    } catch {
      entry.webgl = null; // WebGL不可の環境ではDOMレンダラーのまま
    }
  } else if (!wantWebgl && entry.webgl) {
    entry.webgl.dispose();
    entry.webgl = null;
  }
}

function applySettings() {
  applyRemoteButton();
  const bg = state.settings?.background;
  if (bg) {
    terminalsEl.style.backgroundImage = `url('file://${bg}')`;
    terminalsEl.style.backgroundSize = 'cover';
    terminalsEl.style.backgroundPosition = 'center';
  } else {
    terminalsEl.style.backgroundImage = '';
  }
  const theme = currentTheme();
  for (const entry of terms.values()) {
    entry.term.options.theme = theme;
    syncRenderer(entry);
  }
  applySidebarWidth(state.settings?.sidebarWidth);
}

// ---------- 左サイドバーの幅 ----------

const sidebarEl = document.getElementById('sidebar');
const sidebarDivider = document.getElementById('sidebar-divider');
const SIDEBAR_DEFAULT_WIDTH = 240;
const SIDEBAR_MIN_WIDTH = 160;

function clampSidebarWidth(width) {
  const max = Math.max(SIDEBAR_MIN_WIDTH, Math.min(640, window.innerWidth * 0.5));
  return Math.round(Math.min(max, Math.max(SIDEBAR_MIN_WIDTH, width)));
}

function applySidebarWidth(width) {
  const w = clampSidebarWidth(width || SIDEBAR_DEFAULT_WIDTH);
  sidebarEl.style.width = `${w}px`;
  sidebarEl.style.minWidth = `${w}px`;
}

function saveSidebarWidth(width) {
  state.settings = state.settings || {};
  if (width) state.settings.sidebarWidth = width;
  else delete state.settings.sidebarWidth;
  save();
}

sidebarDivider.addEventListener('mousedown', (e) => {
  e.preventDefault();
  document.body.classList.add('resizing');
  const onMove = (ev) => applySidebarWidth(ev.clientX);
  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.body.classList.remove('resizing');
    saveSidebarWidth(sidebarEl.offsetWidth);
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
});

sidebarDivider.addEventListener('dblclick', () => {
  applySidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  saveSidebarWidth(null);
});

window.addEventListener('resize', () => applySidebarWidth(state.settings?.sidebarWidth));

// ターミナル出力中のリンクを開く。通常クリック=組み込みブラウザペイン、
// Cmd+クリック=OS既定ブラウザ。ファイルパス等のハンドラ追加はここに集約する
function handleLinkOpen(event, uri) {
  // mimiterm://tab/<tabId> はタブ切り替えリンク（各タブのClaudeがOSC 8で貼る）
  if (uri.startsWith('mimiterm:')) {
    const m = uri.match(/^mimiterm:\/\/tab\/([A-Za-z0-9-]+)\/?$/);
    const tab = m && state.tabs.find((t) => t.id === m[1]);
    if (tab) activateTab(tab.id);
    else showToast('リンク先のタブが見つからないよ');
    return;
  }
  // allowNonHttpProtocols で届く他スキーム（file:等）は開かない（OSC 8は出力側が自由に書けるため）
  if (!/^https?:/i.test(uri)) return;
  if (event.metaKey) window.mimi.openExternal(uri);
  else openBrowserPane(uri);
}

function ensureTerm(tab) {
  let entry = terms.get(tab.id);
  if (entry) return entry;

  const container = document.createElement('div');
  container.className = 'term-container';
  terminalsEl.appendChild(container);

  const term = new Terminal({
    fontFamily: 'Menlo, "Hiragino Sans", monospace',
    fontSize: 13,
    scrollback: 10000,
    allowTransparency: true,
    allowProposedApi: true, // Unicode11Addon が要求（6.1系ではproposed API扱い）
    // Claude Code等がマウスモードを使っていても、素のドラッグはxtermネイティブ選択にする
    // （アプリ独自の選択描画は明色文字が読めないため。アプリへのマウス送信はAlt+操作で可能）
    mouseEventsRequireAlt: true,
    // Claude Codeの埋め込みリンク（[text](URL)）はOSC 8ハイパーリンクで届く。
    // WebLinksAddonは平文URLしか拾わないため、OSC 8はこのハンドラで開く
    linkHandler: {
      activate: (event, uri) => handleLinkOpen(event, uri),
      // 既定はhttp(s)のみ。mimiterm://タブリンクを通す（スキーム検査はhandleLinkOpen側）
      allowNonHttpProtocols: true,
    },
    theme: currentTheme(),
  });
  // Shift+Enter / Option+Enter は ESC CR を送る（Claude Code が改行として解釈する。
  // iTerm2 の /terminal-setup 相当を組み込みで持つ）
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.key === 'Enter' && (ev.shiftKey || ev.altKey)) {
      // keydown で ESC CR を1回だけ送り、keypress/keyup も含めて既定処理を止める
      // （keypress を素通しすると裸の \r が続けて飛び、送信扱いになってしまう）
      if (ev.type === 'keydown') window.mimi.ptyInput(tab.id, '\x1b\r');
      return false;
    }
    return true;
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon.WebLinksAddon(handleLinkOpen));
  // 既定の幅テーブルは絵文字をセル幅1と数えるため後続文字が絵文字の裏に潜る。
  // Unicode 11幅（絵文字=2セル）に切り替えて描画とセル割当を一致させる
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = '11';
  term.open(container);
  // ペーストは常にmain経由で解決する: Finderでコピーしたファイル/フォルダは
  // 既定だとファイル名テキストが貼られるため、POSIXパスに変換して貼る
  container.addEventListener(
    'paste',
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      window.mimi.readPaste().then((res) => {
        const text = res.paths ? res.paths.map(escapeShellPath).join(' ') : res.text;
        if (text) term.paste(text);
      });
    },
    true
  );
  term.onData((data) => window.mimi.ptyInput(tab.id, data));
  term.onResize(({ cols, rows }) => window.mimi.ptyResize(tab.id, cols, rows));

  entry = {
    term,
    fit,
    container,
    attached: false,
    webgl: null,
    syncing: false,
    syncBuf: [],
    syncCarry: '',
    syncTimer: null,
  };
  terms.set(tab.id, entry);
  syncRenderer(entry);
  return entry;
}

async function activateTab(tabId, initialCommand) {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  state.activeTabId = tabId;
  seenWaitingTabs.add(tabId); // 開いた=既読
  save();
  // 会話ビューは開いたタブのtranscript専用なので、別のタブに切り替えたら閉じる
  if (!convoPane.classList.contains('hidden') && convoCtx.tabId !== tabId) closeConvoPane();

  const entry = ensureTerm(tab);
  for (const [id, e] of terms) {
    e.container.classList.toggle('visible', id === tabId);
  }
  entry.fit.fit();
  if (!entry.attached) {
    entry.attached = true;
    const created = await window.mimi.ptyCreate({
      tabId: tab.id,
      tmuxSession: tab.tmuxSession,
      remoteHost: remoteHostOf(tab),
      cols: entry.term.cols,
      rows: entry.term.rows,
      initialCommand,
    });
    if (created === 'invalid') showToast('リモート先の指定が正しくないので開けないよ');
  }
  entry.term.focus();
  updateSidebarActive();
  updateWindowTitle();
  renderQuickbar();
  renderStatusBar();
}

// ---- 同期出力(DECSET 2026)の自前実装 ----
// xterm.js 5.5は2026未対応のため、BSU(ESC[?2026h)〜ESU(ESC[?2026l)間の出力をバッファし
// ESUで一括writeすることで、Claude Code等の画面再描画を原子的に反映する（ガタつき防止）
const SYNC_PREFIX = '\x1b[?2026';
const SYNC_MARKER_LEN = SYNC_PREFIX.length + 1;

function emitData(entry, text) {
  if (!text) return;
  if (entry.syncing) entry.syncBuf.push(text);
  else entry.term.write(text);
}

function endSync(entry) {
  if (!entry.syncing) return;
  clearTimeout(entry.syncTimer);
  entry.syncing = false;
  const text = entry.syncBuf.join('');
  entry.syncBuf = [];
  if (text) entry.term.write(text);
}

function startSync(entry) {
  if (entry.syncing) return;
  entry.syncing = true;
  entry.syncBuf = [];
  // ESUが届かない場合の安全弁（描画が止まりっぱなしにならないように）
  entry.syncTimer = setTimeout(() => endSync(entry), 100);
}

function feedData(entry, data) {
  let s = entry.syncCarry + data;
  entry.syncCarry = '';
  // 末尾がマーカーの途中で切れている可能性があれば持ち越す
  for (let len = SYNC_PREFIX.length; len >= 1; len--) {
    if (s.length >= len && s.endsWith(SYNC_PREFIX.slice(0, len))) {
      entry.syncCarry = s.slice(s.length - len);
      s = s.slice(0, s.length - len);
      break;
    }
  }
  let pos = 0;
  while (pos < s.length) {
    const idx = s.indexOf(SYNC_PREFIX, pos);
    if (idx === -1) {
      emitData(entry, s.slice(pos));
      break;
    }
    emitData(entry, s.slice(pos, idx));
    const mode = s[idx + SYNC_PREFIX.length];
    if (mode === 'h') startSync(entry);
    else if (mode === 'l') endSync(entry);
    else emitData(entry, s.slice(idx, idx + SYNC_MARKER_LEN)); // 2026以外(例:20261)はそのまま流す
    pos = idx + SYNC_MARKER_LEN;
  }
}

window.mimi.onPtyData((tabId, data) => {
  const entry = terms.get(tabId);
  if (entry) feedData(entry, data);
});

window.mimi.onPtyExit((tabId) => {
  const entry = terms.get(tabId);
  if (entry) {
    entry.attached = false;
    entry.term.write('\r\n\x1b[90m[MimiTerm] セッションが終了しました。タブをクリックすると再接続します 🐾\x1b[0m\r\n');
  }
  updateSidebarActive();
});

// MCP経由でstateが変更されたら即時反映（ターミナル実体はtabId紐付け。close_tab で消えたタブの端末だけ片付ける）
window.mimi.onStateReload((newState) => {
  state = newState;
  disposeRemovedTerms();
  applySettings();
  renderQuickbar();
  renderBookmarks();
  render();
  consumePendingTabs();
  convoAutoShowConsole(); // 反転表示中に待ちが立ったらコンソールを出す
});

// MCPのcreate_tabで作られたタブは、レンダラー側でtmuxセッションを起動して初期コマンドを流す
async function consumePendingTabs() {
  for (const tab of state.tabs) {
    if (tab.pendingCommand === undefined || terms.has(tab.id)) continue;
    const cmd = tab.pendingCommand;
    const cwd = tab.pendingCwd;
    const focus = tab.pendingActivate !== false;
    delete tab.pendingCommand;
    delete tab.pendingCwd;
    delete tab.pendingActivate;
    save();
    const safeCwd = cwd ? cwd.replace(/'/g, `'\\''`) : '';
    const initial = cmd && safeCwd ? `cd '${safeCwd}' && ${cmd}` : cmd || (safeCwd ? `cd '${safeCwd}'` : '');
    await autoTrustCwd(cwd);
    if (focus) {
      await activateTab(tab.id, initial);
    } else {
      const entry = ensureTerm(tab);
      entry.attached = true;
      const created = await window.mimi.ptyCreate({
        tabId: tab.id,
        tmuxSession: tab.tmuxSession,
        remoteHost: remoteHostOf(tab),
        cols: entry.term.cols,
        rows: entry.term.rows,
        initialCommand: initial,
      });
      if (created === 'invalid') showToast('リモート先の指定が正しくないので開けないよ');
    }
    render();
  }
}

// Claude 全体の利用制限（5時間 / 7日ウィンドウ）をサイドバー下部に表示
function renderRateLimits(rl) {
  const el = document.getElementById('rate-limits');
  if (!rl) {
    el.innerHTML = '';
    return;
  }
  const fmtRemain = (resetsAt) => {
    if (!resetsAt) return '';
    let s = Math.max(0, resetsAt * 1000 - Date.now()) / 1000;
    const d = Math.floor(s / 86400);
    s %= 86400;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `あと${d}d${h}h`;
    if (h > 0) return `あと${h}h${m}m`;
    return `あと${m}m`;
  };
  const row = (label, win) => {
    if (!win || win.used_percentage == null) return '';
    const pct = Math.round(win.used_percentage);
    const level = pct >= 90 ? 'high' : pct >= 70 ? 'mid' : 'low';
    const resets = win.resets_at
      ? new Date(win.resets_at * 1000).toLocaleString('ja-JP', {
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : '';
    return `
      <div class="rl-row" title="リセット: ${resets}">
        <span class="rl-label">${label}</span>
        <span class="rl-bar">
          <span class="rl-fill ${level}" style="width:${Math.min(100, pct)}%"></span>
          <span class="rl-reset">${fmtRemain(win.resets_at)}</span>
        </span>
        <span class="rl-pct ${level}">${pct}%</span>
      </div>`;
  };
  el.innerHTML = row('5h', rl.five_hour) + row('週', rl.seven_day);
}

window.mimi.onClaudeSessions(({ sessions, activity, paneCommands: cmds, working, shellProcs, rateLimits }) => {
  claudeSessions = sessions;
  activityMap = activity;
  workingMap = working ?? {};
  shellProcsMap = shellProcs ?? {};
  paneCommands = cmds ?? {};
  // 補助UI（利用制限バー・クイックバー・会話ビューの状態表示）の例外で本体のステータス更新を道連れにしない
  try {
    renderRateLimits(rateLimits);
    renderQuickbar();
    updateConvoStatus();
  } catch (e) {
    window.mimi.logError(`aux render error: ${e.stack || e}`);
  }
  // 将来の claude --resume 用にセッションIDをタブへ永続化する
  let changed = false;
  for (const tab of state.tabs) {
    const sid = sessions[localSession(tab)]?.sessionId;
    if (sid && tab.claudeSessionId !== sid) {
      tab.claudeSessionId = sid;
      changed = true;
    }
  }
  if (changed) save();
  try {
    updateBadges();
    renderStatusBar();
  } catch (e) {
    window.mimi.logError(`updateBadges error: ${e.stack || e}`);
  }
});

function fitActive() {
  const entry = terms.get(state.activeTabId);
  if (entry && entry.container.classList.contains('visible')) entry.fit.fit();
}

window.addEventListener('resize', fitActive);
// ウィンドウリサイズ以外の要因（スクロールバー出現等）でも追従させる
new ResizeObserver(fitActive).observe(terminalsEl);
// フォント読み込み完了前に文字幅を計測すると列数がズレて右端が欠けるため、読み込み後に再フィット
document.fonts.ready.then(fitActive);

document.getElementById('add-group').addEventListener('click', createGroup);

// ---------- Claude セッションインポート ----------

function relativeTime(ms) {
  const diff = Date.now() - ms;
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'たった今';
  if (min < 60) return `${min}分前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}時間前`;
  return `${Math.floor(hour / 24)}日前`;
}

function currentGroupId() {
  const activeTab = state.tabs.find((t) => t.id === state.activeTabId);
  if (activeTab) return activeTab.groupId;
  if (state.groups.length === 0) createGroup();
  return state.groups[0].id;
}

async function openImportModal() {
  const sessions = await window.mimi.listClaudeSessions();
  const known = new Set(state.tabs.map((t) => t.claudeSessionId).filter(Boolean));
  const candidates = sessions.filter((s) => !known.has(s.sessionId));

  const overlay = document.createElement('div');
  overlay.id = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'mimi-modal';
  modal.innerHTML = '<div class="modal-title">Claude セッションを取り込む 🐾</div>';

  const listEl = document.createElement('div');
  listEl.className = 'modal-list';
  if (candidates.length === 0) {
    listEl.innerHTML = '<div class="modal-empty">取り込めるセッションが見つからないよ</div>';
  }
  for (const s of candidates) {
    const item = document.createElement('div');
    item.className = 'modal-item';
    const cwdShort = s.cwd.replace(/^\/Users\/[^/]+/, '~');
    item.innerHTML = `
      <div class="modal-item-title"></div>
      <div class="modal-item-meta"></div>`;
    item.querySelector('.modal-item-title').textContent = s.title;
    item.querySelector('.modal-item-meta').textContent = `${cwdShort} ・ ${relativeTime(s.mtime)} ・ ${s.sessionId.slice(0, 8)}`;
    item.addEventListener('click', () => {
      overlay.remove();
      importSession(s);
    });
    listEl.appendChild(item);
  }
  modal.appendChild(listEl);
  overlay.appendChild(modal);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove();
  });
  document.addEventListener('keydown', function esc(e) {
    if (e.key === 'Escape') {
      overlay.remove();
      document.removeEventListener('keydown', esc);
    }
  });
  document.body.appendChild(overlay);
}

async function importSession(s) {
  // settings.autoTrustImports が有効な場合のみ、trust ダイアログを事前承認する
  // （過去に自分が作業していたディレクトリに限られるため安全だが、明示opt-in制）
  if (state.settings?.autoTrustImports === true) {
    await window.mimi.trustDir(s.cwd);
  }
  const tab = {
    id: uid('t'),
    name: s.title.slice(0, 24),
    groupId: currentGroupId(),
    tmuxSession: uid('mimi'),
    claudeSessionId: s.sessionId,
  };
  state.tabs.push(tab);
  save();
  render();
  const safeCwd = s.cwd.replace(/'/g, `'\\''`); // シングルクォート入りパスでも壊れないように
  activateTab(tab.id, `cd '${safeCwd}' && claude --resume ${s.sessionId}`);
}

document.getElementById('import-session').addEventListener('click', openImportModal);

// ---------- リモートのセッション ----------
// settings.remoteHosts = [{ name: "mini", host: "user@100.x.x.x" }] を設定すると、
// その ssh 先の tmux セッションを一覧から選んでタブで開ける（例: 別のマシンで常駐させている claude）
function remoteHosts() {
  const list = state.settings?.remoteHosts;
  return Array.isArray(list) ? list.filter((h) => h && typeof h.host === 'string' && h.host) : [];
}

function applyRemoteButton() {
  document.getElementById('open-remote').classList.toggle('hidden', remoteHosts().length === 0);
}

async function openRemoteModal() {
  const overlay = document.createElement('div');
  overlay.id = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'mimi-modal';
  modal.innerHTML = '<div class="modal-title">リモートのセッションを開く 🌐</div>';
  const listEl = document.createElement('div');
  listEl.className = 'modal-list';
  listEl.innerHTML = '<div class="modal-empty">接続して一覧を取ってるよ…</div>';
  modal.appendChild(listEl);
  overlay.appendChild(modal);
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', esc);
  };
  function esc(e) {
    if (e.key === 'Escape') close();
  }
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  document.addEventListener('keydown', esc);
  document.body.appendChild(overlay);

  const hosts = remoteHosts();
  const results = await Promise.all(hosts.map((h) => window.mimi.listRemoteSessions(h.host)));
  listEl.innerHTML = '';
  hosts.forEach((h, i) => {
    const label = h.name || h.host;
    const head = document.createElement('div');
    head.className = 'modal-host';
    head.textContent = `${label}（${h.host}）`;
    listEl.appendChild(head);
    const r = results[i];
    if (!r.ok || r.sessions.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'modal-empty';
      empty.textContent = r.ok ? 'tmux のセッションがないよ' : `つながらなかったよ: ${r.error}`;
      listEl.appendChild(empty);
      return;
    }
    for (const sess of r.sessions) {
      const item = document.createElement('div');
      item.className = 'modal-item';
      item.innerHTML = '<div class="modal-item-title"></div><div class="modal-item-meta"></div>';
      item.querySelector('.modal-item-title').textContent = sess.name;
      const meta = [relativeTime(sess.activity), sess.command, sess.attached ? '誰かが接続中' : null].filter(Boolean);
      item.querySelector('.modal-item-meta').textContent = meta.join(' ・ ');
      item.addEventListener('click', () => {
        close();
        openRemoteTab(h, sess.name);
      });
      listEl.appendChild(item);
    }
  });
}

function openRemoteTab(hostEntry, sessionName) {
  // 同じセッションのタブが既にあれば、それを前に出す
  const existing = state.tabs.find((t) => t.remote?.host === hostEntry.host && t.tmuxSession === sessionName);
  if (existing) {
    activateTab(existing.id);
    return;
  }
  const tab = {
    id: uid('t'),
    name: `🌐 ${hostEntry.name || hostEntry.host}:${sessionName}`.slice(0, 32),
    groupId: currentGroupId(),
    tmuxSession: sessionName,
    remote: { host: hostEntry.host },
  };
  state.tabs.push(tab);
  save();
  render();
  activateTab(tab.id);
}

document.getElementById('open-remote').addEventListener('click', openRemoteModal);

// ---------- クイックコマンドバー ----------
// ボタンひとつでアクティブタブのターミナルへコマンド+Enterを流し込む

// モード別ボタンセット: アクティブタブの前面プロセス（tmux pane_current_command）で自動切替
const DEFAULT_QUICK_COMMANDS_BY_MODE = {
  claude: [
    { label: '📉 compact', command: '/compact' },
    { label: '🧹 clear', command: '/clear' },
    { label: '🧠 context', command: '/context' },
    { label: '🔌 mcp', command: '/mcp' },
  ],
  shell: [
    { label: '🐱 claude', command: 'claude' },
    { label: '⏪ claude -c', command: 'claude -c' },
    { label: '🌿 git status', command: 'git status' },
  ],
};

const SHELL_COMMANDS = ['zsh', 'bash', 'fish', 'sh', 'dash', 'tcsh', '-zsh', '-bash'];

function currentMode() {
  const tab = state.tabs.find((t) => t.id === state.activeTabId);
  if (!tab) return 'shell';
  const cmd = paneCommands[localSession(tab)];
  if (!cmd || SHELL_COMMANDS.includes(cmd)) return 'shell';
  return 'claude';
}

function quickCommandsByMode() {
  const s = (state.settings = state.settings || {});
  if (!s.quickCommandsByMode) {
    // 旧形式（フラット配列）からの移行: スラッシュコマンドはclaude用、それ以外はシェル用へ
    if (Array.isArray(s.quickCommands)) {
      const claude = s.quickCommands.filter((c) => c.command.startsWith('/'));
      const shell = s.quickCommands.filter((c) => !c.command.startsWith('/'));
      s.quickCommandsByMode = {
        claude: claude.length ? claude : [...DEFAULT_QUICK_COMMANDS_BY_MODE.claude],
        shell: shell.length ? shell : [...DEFAULT_QUICK_COMMANDS_BY_MODE.shell],
      };
      delete s.quickCommands;
      save();
    } else {
      return DEFAULT_QUICK_COMMANDS_BY_MODE;
    }
  }
  return s.quickCommandsByMode;
}

function quickCommands(mode = currentMode()) {
  return quickCommandsByMode()[mode] ?? DEFAULT_QUICK_COMMANDS_BY_MODE[mode];
}

function saveQuickCommands(list, mode = currentMode()) {
  const s = (state.settings = state.settings || {});
  const byMode = quickCommandsByMode();
  s.quickCommandsByMode = {
    claude: [...(byMode.claude ?? DEFAULT_QUICK_COMMANDS_BY_MODE.claude)],
    shell: [...(byMode.shell ?? DEFAULT_QUICK_COMMANDS_BY_MODE.shell)],
  };
  s.quickCommandsByMode[mode] = list;
  save();
  renderQuickbar(true);
}

function sendQuick(command) {
  const entry = terms.get(state.activeTabId);
  if (!entry || !entry.attached) return;
  window.mimi.ptyInput(state.activeTabId, command + '\r');
  entry.term.focus();
}

let lastQuickbarKey = null;

function renderQuickbar(force = false) {
  const mode = currentMode();
  const list = quickCommands(mode);
  const showConvo = convoEligible(state.tabs.find((t) => t.id === state.activeTabId));
  // 1.5秒ポーリングごとのDOM再構築はドラッグ/ホバーを壊すため、変化があった時だけ描画する。
  // 📜の表示条件もキーに含める（含めないと、非対象タブで描画→司令塔タブへ切替の順で📜が出ない）
  const key = mode + JSON.stringify(list) + (showConvo ? '|convo' : '');
  if (!force && key === lastQuickbarKey) return;
  lastQuickbarKey = key;

  const bar = document.getElementById('quickbar');
  bar.innerHTML = '';
  const modeChip = document.createElement('span');
  modeChip.className = 'qc-mode';
  modeChip.textContent = mode === 'claude' ? '🤖 claude' : '💻 shell';
  modeChip.title = 'アクティブタブの状態に応じてボタンセットが切り替わるよ';
  bar.appendChild(modeChip);
  list.forEach((qc, i) => {
    const btn = document.createElement('button');
    btn.className = 'qc-btn';
    btn.textContent = qc.label;
    btn.title = `「${qc.command}」を入力して実行（右クリックで削除）`;
    btn.addEventListener('click', () => sendQuick(qc.command));
    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!confirm(`ボタン「${qc.label}」を削除しますか？`)) return;
      const list = [...quickCommands()];
      list.splice(i, 1);
      saveQuickCommands(list);
    });
    // ドラッグで並び替え（左右どちらに挿すかはマウス位置で判定）
    btn.draggable = true;
    btn.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/qc-index', String(i));
    });
    btn.addEventListener('dragover', (e) => {
      if (!e.dataTransfer.types.includes('text/qc-index')) return;
      e.preventDefault();
      const rect = btn.getBoundingClientRect();
      const before = e.clientX - rect.left < rect.width / 2;
      btn.classList.toggle('drop-left', before);
      btn.classList.toggle('drop-right', !before);
    });
    btn.addEventListener('dragleave', () => btn.classList.remove('drop-left', 'drop-right'));
    btn.addEventListener('drop', (e) => {
      e.preventDefault();
      const before = btn.classList.contains('drop-left');
      btn.classList.remove('drop-left', 'drop-right');
      const from = Number(e.dataTransfer.getData('text/qc-index'));
      if (!Number.isInteger(from) || from === i) return;
      const list = [...quickCommands()];
      const [moved] = list.splice(from, 1);
      let to = i + (before ? 0 : 1);
      if (from < to) to--;
      list.splice(to, 0, moved);
      saveQuickCommands(list);
    });
    bar.appendChild(btn);
  });
  const add = document.createElement('button');
  add.className = 'qc-btn qc-add';
  add.textContent = '＋';
  add.title = 'クイックコマンドを追加';
  add.addEventListener('click', openQuickAddModal);
  bar.appendChild(add);

  const spacer = document.createElement('span');
  spacer.style.flex = '1';
  bar.appendChild(spacer);
  const browserBtn = document.createElement('button');
  browserBtn.className = 'qc-btn';
  browserBtn.textContent = '🌐';
  browserBtn.title = 'ブラウザペインを開く/閉じる';
  browserBtn.addEventListener('click', toggleBrowserPane);
  bar.appendChild(browserBtn);
  if (showConvo) {
    const convoBtn = document.createElement('button');
    convoBtn.className = 'qc-btn';
    convoBtn.textContent = '📜';
    convoBtn.title = '会話ビューを開く/閉じる（他タブとのやりとりを畳んで、本来の会話だけ追える）';
    convoBtn.addEventListener('click', toggleConvoPane);
    bar.appendChild(convoBtn);
  }
}

function openQuickAddModal() {
  const overlay = document.createElement('div');
  overlay.id = 'modal-overlay';
  const mode = currentMode();
  const modal = document.createElement('div');
  modal.className = 'mimi-modal';
  modal.innerHTML = `<div class="modal-title">クイックコマンドを追加 ⚡（${
    mode === 'claude' ? '🤖 Claude実行中' : '💻 シェル'
  }用セット）</div>`;

  const form = document.createElement('div');
  form.className = 'modal-form';
  const cmdInput = document.createElement('input');
  cmdInput.placeholder = '入力するコマンド（例: /compact、claude --resume）';
  const labelInput = document.createElement('input');
  labelInput.placeholder = 'ボタン名（省略時はコマンドがそのまま表示）';
  const okBtn = document.createElement('button');
  okBtn.textContent = '追加する';

  const submit = () => {
    const command = cmdInput.value.trim();
    if (!command) return;
    const label = labelInput.value.trim() || command;
    saveQuickCommands([...quickCommands(mode), { label, command }], mode);
    overlay.remove();
  };
  okBtn.addEventListener('click', submit);
  [cmdInput, labelInput].forEach((input) =>
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return; // IME変換確定のEnterでは送信しない
      if (e.key === 'Enter') submit();
      if (e.key === 'Escape') overlay.remove();
    })
  );

  form.appendChild(cmdInput);
  form.appendChild(labelInput);
  form.appendChild(okBtn);
  modal.appendChild(form);
  overlay.appendChild(modal);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove();
  });
  document.body.appendChild(overlay);
  cmdInput.focus();
}

// ---------- ステータスバー（アクティブタブのコンテキスト量 + ハンドオフ） ----------

const HANDOFF_PROMPT =
  'コンテキストが逼迫してきたのでハンドオフしよう。' +
  'まず ~/Knowledge/sessions/ にスナップショット（今のタスク・進捗・残作業・合意事項・参照中のファイルやブランチ）を書き込んで、' +
  '書き込みが完了したら mimiterm の create_tab で新しいタブを作って、' +
  'そのスナップショットを読むところから再開できる状態にして。' +
  '新タブの claude は必ずホームディレクトリで起動すること（create_tab に cwd を渡さず、command にも cd を入れない）。' +
  'このタブは最後に閉じる案内だけしてね。';

function renderStatusBar() {
  const tab = state.tabs.find((t) => t.id === state.activeTabId);
  const info = tab ? claudeSessions[localSession(tab)] : null;
  const pct = info?.pct != null ? Math.round(info.pct) : null;
  document.getElementById('sb-tab').textContent = tab ? tab.name : '';
  const ctxEl = document.getElementById('sb-ctx');
  const btn = document.getElementById('sb-handoff');
  if (pct == null) {
    ctxEl.textContent = '';
    ctxEl.className = '';
    btn.classList.remove('urgent');
    return;
  }
  const level = pct >= 70 ? 'high' : pct >= 50 ? 'mid' : 'low';
  ctxEl.textContent = `ctx ${pct}%`;
  ctxEl.className = level;
  // 70%以上＝引き継ぎ推奨。ボタンを目立たせる
  btn.classList.toggle('urgent', pct >= 70);
}

// 📋 直近の回答をコピー。画面の選択範囲ではなくtranscriptの生テキストを使うので装飾が混ざらない
const copyBtn = document.getElementById('sb-copy');
let copyResetTimer = null;
function flashCopyResult(label, ok) {
  clearTimeout(copyResetTimer);
  copyBtn.textContent = label;
  copyBtn.classList.toggle('done', ok);
  copyBtn.classList.toggle('failed', !ok);
  copyResetTimer = setTimeout(() => {
    copyBtn.textContent = '📋 文面をコピー';
    copyBtn.classList.remove('done', 'failed');
  }, 1800);
}

copyBtn.addEventListener('click', async (e) => {
  const tab = state.tabs.find((t) => t.id === state.activeTabId);
  if (!tab) return;
  if (tab.remote) {
    showToast('リモートのタブではまだコピーできないよ');
    return;
  }
  const res = await window.mimi.copyLastMessage({
    tmuxSession: tab.tmuxSession,
    mode: e.shiftKey ? 'full' : 'auto',
  });
  if (!res?.ok) {
    const reason =
      res?.reason === 'no-transcript'
        ? 'このタブにClaudeの記録がまだない'
        : res?.reason === 'no-message'
          ? '回答が見つからない'
          : '読み取り失敗';
    flashCopyResult(`✕ ${reason}`, false);
    return;
  }
  const kind = { block: 'コードブロック', quote: '引用文面', full: '回答全文' }[res.source] || '回答';
  const which = res.candidates > 1 ? `(最長/${res.candidates}個中)` : '';
  flashCopyResult(`✓ ${kind}${which} ${res.chars}字`, true);
});

document.getElementById('sb-handoff').addEventListener('click', () => {
  const entry = terms.get(state.activeTabId);
  if (!entry || !entry.attached) return;
  // 貼り付け扱いで入れてから改行を送る（プロンプト内の改行で誤送信しないように）
  window.mimi.ptyInput(state.activeTabId, `\x1b[200~${HANDOFF_PROMPT}\x1b[201~`);
  setTimeout(() => window.mimi.ptyInput(state.activeTabId, '\r'), 120);
  entry.term.focus();
});

// ---------- 今日パネル（カレンダー × 期日タブ） ----------

let calendar = null; // { events: [{start,end,title,allDay}], fetchedAt }

function nowHHMM() {
  return new Date().toTimeString().slice(0, 5);
}

// 09:00-18:00 の勤務窓から、時刻付き予定を除いた残り空き時間(h)を出す
function calcFreeHours(events) {
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const winStart = Math.max(toMin('09:00'), toMin(nowHHMM()));
  const winEnd = toMin('18:00');
  if (winStart >= winEnd) return 0;
  const busy = events
    .filter((e) => !e.allDay)
    .map((e) => [Math.max(toMin(e.start), winStart), Math.min(toMin(e.end), winEnd)])
    .filter(([s, e]) => s < e)
    .sort((a, b) => a[0] - b[0]);
  let free = 0;
  let cursor = winStart;
  for (const [s, e] of busy) {
    if (s > cursor) free += s - cursor;
    cursor = Math.max(cursor, e);
  }
  free += Math.max(0, winEnd - cursor);
  return Math.round((free / 60) * 10) / 10;
}

function renderTodayPanel() {
  const panel = document.getElementById('today-panel');
  const dueTabs = state.tabs.filter((t) => MimiSchedule.isDue(t.scheduledFor, localToday()));
  if (!calendar && dueTabs.length === 0) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');
  const d = new Date();
  const dateLabel = `${d.getMonth() + 1}/${d.getDate()}(${'日月火水木金土'[d.getDay()]})`;
  let html = '';
  if (calendar) {
    const events = calendar.events;
    const now = nowHHMM();
    const remaining = events.filter((e) => !e.allDay && e.end > now);
    const ongoing = remaining.find((e) => e.start <= now);
    const next = remaining.find((e) => e.start > now);
    html += `<div class="tp-head">📅 ${dateLabel} ・ MTG残り${remaining.length}件 ・ 空き${calcFreeHours(events)}h</div>`;
    if (ongoing) html += `<div class="tp-next ongoing">▶ ${ongoing.start}-${ongoing.end} ${escapeHtml(ongoing.title)}</div>`;
    if (next) html += `<div class="tp-next">🕐 ${next.start} ${escapeHtml(next.title)}</div>`;
    if (!ongoing && !next) html += `<div class="tp-next done">✨ 今日のMTGは終了</div>`;
  } else {
    html += `<div class="tp-head">📅 ${dateLabel}</div>`;
  }
  if (dueTabs.length > 0) {
    html += `<div class="tp-due">⏰ 今日が再開日のタブ ${dueTabs.length}件</div>`;
  }
  panel.innerHTML = html;
}

// 今日パネルのホバーで全予定リストをポップオーバー表示する
let calPreviewEl = null;

function hideCalendarPreview() {
  if (calPreviewEl) {
    calPreviewEl.remove();
    calPreviewEl = null;
  }
}

function showCalendarPreview() {
  hideCalendarPreview();
  if (!calendar || calendar.events.length === 0) return;
  const now = nowHHMM();
  calPreviewEl = document.createElement('div');
  calPreviewEl.id = 'calendar-preview';
  const header = document.createElement('div');
  header.className = 'preview-header';
  header.textContent = `📅 今日の予定 全${calendar.events.length}件`;
  const body = document.createElement('div');
  body.className = 'preview-body cal-list';
  for (const e of calendar.events) {
    const row = document.createElement('div');
    if (e.allDay) {
      row.className = 'cal-row allday';
      row.textContent = `◇ 終日 ${e.title}`;
    } else {
      const past = e.end <= now;
      const ongoing = !past && e.start <= now;
      row.className = 'cal-row' + (past ? ' past' : ongoing ? ' ongoing' : '');
      row.textContent = `${ongoing ? '▶ ' : ''}${e.start}-${e.end} ${e.title}`;
    }
    body.appendChild(row);
  }
  calPreviewEl.appendChild(header);
  calPreviewEl.appendChild(body);
  document.body.appendChild(calPreviewEl);
  const rect = document.getElementById('today-panel').getBoundingClientRect();
  const top = Math.min(rect.top, window.innerHeight - calPreviewEl.offsetHeight - 12);
  calPreviewEl.style.left = `${rect.right + 8}px`;
  calPreviewEl.style.top = `${Math.max(8, top)}px`;
}

{
  const panel = document.getElementById('today-panel');
  let timer = null;
  panel.addEventListener('mouseenter', () => {
    timer = setTimeout(showCalendarPreview, 350);
  });
  panel.addEventListener('mouseleave', () => {
    clearTimeout(timer);
    hideCalendarPreview();
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

window.mimi.onCalendarUpdate((data) => {
  calendar = data;
  renderTodayPanel();
});

// 通知クリックからのタブジャンプ
window.mimi.onTabActivate((tabId) => activateTab(tabId));

setInterval(renderTodayPanel, 60 * 1000);

// 開きっぱなしで日付をまたいだら、予定日の区切り（今日/明日/…）を引き直す。
// スリープ明けはタイマーが遅れることがあるので、ウィンドウに戻った時にも確かめる
function refreshOnDayChange() {
  if (renderedDay === localToday()) return;
  // リネーム入力中に描き直すと入力欄が消えるので、確定後の次回に回す
  if (document.querySelector('.rename-input')) return;
  render();
}
setInterval(refreshOnDayChange, 30 * 1000);
window.addEventListener('focus', refreshOnDayChange);

// ---------- 埋め込みブラウザペイン ----------

const browserPane = document.getElementById('browser-pane');
const browserDivider = document.getElementById('browser-divider');
const webviewEl = document.getElementById('bw-view');
const urlInput = document.getElementById('bw-url');

function browserSettings() {
  state.settings = state.settings || {};
  return state.settings.browser || {};
}

function saveBrowserSettings(patch) {
  state.settings.browser = { ...browserSettings(), ...patch };
  save();
}

function openBrowserPane(url) {
  browserPane.classList.remove('hidden');
  browserDivider.classList.remove('hidden');
  const width = browserSettings().width;
  if (width) browserPane.style.width = `${width}px`;
  const target = url || browserSettings().url || 'https://www.google.com';
  if (url || !webviewEl.getAttribute('src')) webviewEl.setAttribute('src', target);
  saveBrowserSettings({ visible: true });
}

function closeBrowserPane() {
  browserPane.classList.add('hidden');
  browserDivider.classList.add('hidden');
  saveBrowserSettings({ visible: false });
}

function toggleBrowserPane() {
  if (browserPane.classList.contains('hidden')) openBrowserPane();
  else closeBrowserPane();
}

webviewEl.addEventListener('dom-ready', () => {
  window.mimi.browserAttached(webviewEl.getWebContentsId());
});
webviewEl.addEventListener('did-navigate', (e) => {
  urlInput.value = e.url;
  saveBrowserSettings({ url: e.url });
});
webviewEl.addEventListener('did-navigate-in-page', (e) => {
  urlInput.value = e.url;
  saveBrowserSettings({ url: e.url });
});

document.getElementById('bw-back').addEventListener('click', () => webviewEl.goBack());
document.getElementById('bw-fwd').addEventListener('click', () => webviewEl.goForward());
document.getElementById('bw-reload').addEventListener('click', () => webviewEl.reload());
document.getElementById('bw-close').addEventListener('click', closeBrowserPane);
urlInput.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key !== 'Enter') return;
  let url = urlInput.value.trim();
  if (!url) return;
  if (!/^https?:\/\//.test(url)) url = `https://${url}`;
  webviewEl.setAttribute('src', url);
});

// 選択テキストをアクティブタブのClaude入力欄へ引用として注入する（送信はしない）
document.getElementById('bw-ask').addEventListener('click', async () => {
  const text = ((await webviewEl.executeJavaScript('window.getSelection().toString()')) || '').trim();
  const entry = terms.get(state.activeTabId);
  if (!entry || !entry.attached) return;
  const title = webviewEl.getTitle();
  const url = webviewEl.getURL();
  const body = text
    ? `${text.split('\n').map((l) => `> ${l}`).join('\n')}\n（引用元: ${title} — ${url}）\n`
    : `（閲覧中: ${title} — ${url}）\n`;
  // 改行で送信扱いにならないよう bracketed paste で「貼り付け」として渡す
  window.mimi.ptyInput(state.activeTabId, `\x1b[200~${body}\x1b[201~`);
  entry.term.focus();
});

// 幅のドラッグ調整
browserDivider.addEventListener('mousedown', (e) => {
  e.preventDefault();
  // ドラッグ中はwebview（別プロセス）にマウスイベントを奪われないよう遮断する
  document.body.classList.add('resizing');
  const onMove = (ev) => {
    const width = Math.min(window.innerWidth * 0.7, Math.max(320, window.innerWidth - ev.clientX));
    browserPane.style.width = `${width}px`;
  };
  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.body.classList.remove('resizing');
    saveBrowserSettings({ width: browserPane.offsetWidth });
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
});

// ---- ブックマーク（ClaudeもMCPのbookmark_*ツールで管理できる） ----

const bookmarksBar = document.getElementById('bw-bookmarks');

function bookmarks() {
  return browserSettings().bookmarks ?? [];
}

function saveBookmarks(list) {
  saveBrowserSettings({ bookmarks: list });
  renderBookmarks();
}

function renderBookmarks() {
  bookmarksBar.innerHTML = '';
  for (const bm of bookmarks()) {
    const pill = document.createElement('button');
    pill.className = 'bm-pill';
    pill.textContent = bm.label;
    pill.title = `${bm.url}\n（右クリックで削除）`;
    pill.addEventListener('click', () => openBrowserPane(bm.url));
    pill.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (confirm(`ブックマーク「${bm.label}」を削除しますか？`)) {
        saveBookmarks(bookmarks().filter((b) => b.url !== bm.url));
      }
    });
    bookmarksBar.appendChild(pill);
  }
  bookmarksBar.classList.toggle('hidden', bookmarks().length === 0);
}

document.getElementById('bw-star').addEventListener('click', () => {
  const url = webviewEl.getURL();
  if (!url) return;
  if (bookmarks().some((b) => b.url === url)) return;
  const label = (webviewEl.getTitle() || url).slice(0, 28);
  saveBookmarks([...bookmarks(), { label, url }]);
});

// Claude（MCPのbrowser_navigate）からの要求でペインを開く
window.mimi.onBrowserOpen((url) => openBrowserPane(url));

// ---------- 会話ビュー（司令塔タブ用: transcriptの構造表示・他タブとのやりとりを畳む） ----------
// ターミナル本体には手を入れず、Claude Code の transcript(JSONL) を併置ペインに構造描画する。
// 他タブ⇔このタブのやりとり（fold=true）は折りたたみチップにし、本来の会話だけを追えるようにする。

const convoPane = document.getElementById('convo-pane');
const convoDivider = document.getElementById('convo-divider');
const convoList = document.getElementById('convo-list');
const convoNote = document.getElementById('convo-note');
const convoSearchInput = document.getElementById('convo-search');

function convoSettings() {
  state.settings = state.settings || {};
  return state.settings.convo || {};
}

function saveConvoSettings(patch) {
  state.settings.convo = { ...convoSettings(), ...patch };
  save();
}

// 会話ビューを出すタブ: 司令塔タブと、待ち中継の送り先タブ（settings.attentionRelayTab）だけ
function convoEligible(tab) {
  if (!tab || tab.remote) return false;
  if (tab.id === state.conductorTabId) return true;
  const ref = state.settings?.attentionRelayTab;
  return !!ref && (tab.id === ref || tab.name === ref || tab.tmuxSession === ref);
}

const convoCtx = { tabId: null, path: null, offset: 0, timer: null, pending: false, truncated: false };
let convoFoldEl = null; // 直前の折りたたみチップ（続くassistant応答を同じチップへ入れる）
let convoFoldTailRow = null; // チップ直後に昇格表示している「現時点で最後の応答」の行
let convoAllOpen = false;
let convoConsoleHidden = true; // 反転モード中にコンソール(#main)をしまっているか（セッション内のみ保持）
let convoSending = false;

function convoReset() {
  convoCtx.path = null;
  convoCtx.offset = 0;
  convoCtx.truncated = false;
  convoFoldEl = null;
  convoFoldTailRow = null;
  convoList.innerHTML = '';
}

// 反転（メイン表示）モード: 会話ビューを主役に、コンソール(#main)を右の控えにする。
// DOMは動かさず #app.convo-main の flex order だけで並べ替える（xterm/WebGLを壊さないため）
function applyConvoLayout() {
  const mainEl = document.getElementById('main');
  const open = !convoPane.classList.contains('hidden');
  const mainView = open && !!convoSettings().mainView;
  document.getElementById('app').classList.toggle('convo-main', mainView);
  if (mainView) {
    convoPane.style.width = ''; // flex:1 に任せる
    mainEl.style.width = `${convoSettings().consoleWidth || 480}px`;
    mainEl.classList.toggle('hidden', convoConsoleHidden);
    convoDivider.classList.toggle('hidden', convoConsoleHidden);
  } else {
    mainEl.classList.remove('hidden');
    mainEl.style.width = '';
    const width = convoSettings().width;
    convoPane.style.width = width ? `${width}px` : '';
    convoDivider.classList.toggle('hidden', !open);
  }
  const flipBtn = document.getElementById('convo-flip');
  flipBtn.textContent = mainView ? '⇄ ドロワーに戻す' : '⇄ メイン表示';
  const consoleBtn = document.getElementById('convo-console');
  consoleBtn.textContent = convoConsoleHidden ? '🖥 コンソール' : '🖥 しまう';
  // コンソールを出し直した時はターミナルを今の枠に合わせ直す
  if (!mainEl.classList.contains('hidden')) {
    const entry = terms.get(state.activeTabId);
    if (entry?.attached) entry.fit.fit();
  }
}

function openConvoPane() {
  const tab = state.tabs.find((t) => t.id === state.activeTabId);
  if (!tab) return;
  if (convoCtx.tabId !== tab.id) {
    convoCtx.tabId = tab.id;
    convoReset();
  }
  convoPane.classList.remove('hidden');
  convoConsoleHidden = true;
  applyConvoLayout();
  convoPoll();
  if (!convoCtx.timer) convoCtx.timer = setInterval(convoPoll, 2000);
}

function closeConvoPane() {
  convoPane.classList.add('hidden');
  convoDivider.classList.add('hidden');
  clearInterval(convoCtx.timer);
  convoCtx.timer = null;
  applyConvoLayout(); // 反転を解いてコンソールを戻す
}

function toggleConvoPane() {
  if (convoPane.classList.contains('hidden')) openConvoPane();
  else closeConvoPane();
}

function convoShowNote(text) {
  convoNote.textContent = text || '';
  convoNote.classList.toggle('hidden', !text);
}

async function convoPoll() {
  if (convoCtx.pending) return;
  const tab = state.tabs.find((t) => t.id === convoCtx.tabId);
  if (!tab) return;
  convoCtx.pending = true;
  try {
    const r = await window.mimi.convoRead({
      tmuxSession: tab.tmuxSession,
      knownPath: convoCtx.path,
      offset: convoCtx.offset,
    });
    if (!r.ok) {
      convoShowNote(r.reason || 'transcriptが読めなかったよ');
      return;
    }
    if (r.reset) {
      convoReset();
      convoCtx.truncated = !!r.truncated;
    }
    convoShowNote(convoCtx.truncated ? '長いので先頭は省略したよ（最新の約8MBぶんを表示）' : '');
    convoCtx.path = r.path;
    convoCtx.offset = r.offset;
    if (r.entries.length) convoAppend(r.entries);
  } catch (err) {
    convoShowNote('transcriptが読めなかったよ');
    window.mimi.logError(`convoPoll: ${err}`);
  } finally {
    convoCtx.pending = false;
  }
}

const convoTime = (ts) => {
  const d = new Date(ts || NaN);
  return Number.isNaN(d.getTime())
    ? ''
    : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

// 本文の Markdown を展開して表示する。パースは src/convo-markdown.js（純粋関数・テスト対象）、
// DOM 化はここで createElement/textContent のみで行う（innerHTML 不使用で transcript 由来でも安全）。
// リンクは mimiterm://tab/ と http(s) だけをクリック可能にする（従来挙動を包含）
function convoLinkEl(href, label) {
  const a = document.createElement('a');
  a.className = 'convo-link';
  a.textContent = label;
  if (href !== label) a.title = href; // [ラベル](URL) は hover で実URLを確認できるように
  a.addEventListener('click', (ev) => {
    ev.preventDefault();
    handleLinkOpen(ev, href);
  });
  return a;
}

function convoInlineInto(el, tokens) {
  for (const t of tokens) {
    if (t.type === 'text') {
      el.appendChild(document.createTextNode(t.text));
    } else if (t.type === 'code') {
      const c = document.createElement('code');
      c.textContent = t.text;
      el.appendChild(c);
    } else if (t.type === 'link') {
      el.appendChild(convoLinkEl(t.href, t.label));
    } else {
      const n = document.createElement(t.type === 'strong' ? 'strong' : t.type === 'em' ? 'em' : 'del');
      convoInlineInto(n, t.children);
      el.appendChild(n);
    }
  }
}

// 複数行をひとつの要素に（pre-wrap が効くので改行は \n のままで良い）
function convoLinesInto(el, lines) {
  lines.forEach((ln, idx) => {
    if (idx) el.appendChild(document.createTextNode('\n'));
    convoInlineInto(el, ln);
  });
}

function convoBlockEl(b) {
  switch (b.type) {
    case 'heading': {
      const h = document.createElement(`h${b.level}`);
      convoInlineInto(h, b.inline);
      return h;
    }
    case 'code': {
      const pre = document.createElement('pre');
      if (b.lang) pre.dataset.lang = b.lang;
      const code = document.createElement('code');
      code.textContent = b.text;
      pre.appendChild(code);
      return pre;
    }
    case 'list': {
      // ul/ol ではなく flex 行＋マーカーで描く（箇条書き/番号の混在やネストに素直に対応するため）
      const wrap = document.createElement('div');
      wrap.className = 'convo-mdlist';
      for (const it of b.items) {
        const row = document.createElement('div');
        row.className = `convo-li convo-li-d${it.depth}`;
        const marker = document.createElement('span');
        marker.className = 'convo-li-m';
        marker.textContent = it.ordered ? `${it.num}.` : '•';
        const content = document.createElement('span');
        content.className = 'convo-li-c';
        convoInlineInto(content, it.inline);
        row.appendChild(marker);
        row.appendChild(content);
        wrap.appendChild(row);
      }
      return wrap;
    }
    case 'quote': {
      const q = document.createElement('blockquote');
      convoLinesInto(q, b.lines);
      return q;
    }
    case 'hr':
      return document.createElement('hr');
    case 'table': {
      const table = document.createElement('table');
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      for (const cell of b.header) {
        const th = document.createElement('th');
        convoInlineInto(th, cell);
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      table.appendChild(thead);
      const tbody = document.createElement('tbody');
      for (const r of b.rows) {
        const tr = document.createElement('tr');
        for (const cell of r) {
          const td = document.createElement('td');
          convoInlineInto(td, cell);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      return table;
    }
    default: {
      const p = document.createElement('div');
      p.className = 'convo-p';
      convoLinesInto(p, b.lines);
      return p;
    }
  }
}

function convoBody(text) {
  const body = document.createElement('div');
  body.className = 'convo-text';
  let blocks;
  try {
    blocks = MimiMarkdown.parseMarkdown(text);
  } catch {
    // パーサ異常時も本文は必ず読めるように素のテキストへフォールバック
    body.textContent = text == null ? '' : String(text);
    return body;
  }
  for (const b of blocks) body.appendChild(convoBlockEl(b));
  return body;
}

// 吹き出しの表示名。settings.convo.names = { user, assistant } で変えられる（既定は汎用名）
function convoNames() {
  const n = convoSettings().names || {};
  return { user: n.user || 'あなた', assistant: n.assistant || 'Claude' };
}

function convoMsgEl(e) {
  const div = document.createElement('div');
  div.className = `convo-msg convo-${e.role}`;
  const head = document.createElement('div');
  head.className = 'convo-head';
  // 畳んだ受信（他タブからの注入・シグナル）を「あなた」と表示しないよう区別する
  const names = convoNames();
  const who = e.peer
    ? `📨 ${e.peer.name || '別セッション'}`
    : e.role === 'user'
      ? e.fold
        ? '🔁 受信'
        : names.user
      : names.assistant;
  head.textContent = `${who} ${convoTime(e.ts)}`;
  div.appendChild(head);
  div.appendChild(convoBody(e.text));
  return div;
}

// アバター画像（任意）: ~/.mimiterm/avatars/user.png / assistant.png を置くと吹き出し横に出る。
// 無ければ onerror で画像だけ消え、ラベル表示のまま（リポジトリに個人画像を入れないための規約パス）
const CONVO_AVATARS = {
  user: encodeURI(`file://${window.mimi.homeDir}/.mimiterm/avatars/user.png`),
  assistant: encodeURI(`file://${window.mimi.homeDir}/.mimiterm/avatars/assistant.png`),
};

function convoRow(role, msgEl) {
  const row = document.createElement('div');
  row.className = `convo-row convo-row-${role}`;
  const img = document.createElement('img');
  img.className = 'convo-avatar';
  img.src = CONVO_AVATARS[role];
  img.addEventListener('error', () => img.remove());
  row.appendChild(img);
  row.appendChild(msgEl);
  return row;
}

// 入力欄から送った直後のローカルエコー。「送信はされたが、まだtranscriptに載っていない」間を可視化する
// （Claudeが作業中だと入力はキューに入り、ターンが始まるまでtranscriptに現れないため）
function convoAddPending(text) {
  const div = document.createElement('div');
  div.className = 'convo-msg convo-user convo-pending';
  const head = document.createElement('div');
  head.className = 'convo-head';
  head.textContent = `${convoNames().user} ${convoTime(Date.now())} ・ ⏳送信済み（相手が読むと確定表示になるよ）`;
  div.appendChild(head);
  div.appendChild(convoBody(text));
  const row = convoRow('user', div);
  row.classList.add('convo-pending-row');
  row.dataset.text = text;
  convoList.appendChild(row);
  convoScrollBottom();
  return row;
}

// 最下部へスクロール。直後のレイアウト変化（入力中インジケーターの出現・アバター読込など）で
// ずれても追従するよう、次フレームでもう一度合わせる
function convoScrollBottom() {
  convoList.scrollTop = convoList.scrollHeight;
  requestAnimationFrame(() => {
    convoList.scrollTop = convoList.scrollHeight;
  });
}

// transcriptに本物のユーザー発言が載ったら、同じローカルエコーの枠をその場で確定表示に変える
// （枠を増やさない: 破線の枠が実線になるだけ）。一致したら true＝呼び出し側は新しい枠を作らない
function convoResolvePending(e) {
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  const text = e.text.trim();
  for (const pass of ['exact', 'norm']) {
    for (const row of convoList.querySelectorAll('.convo-pending-row')) {
      const stored = row.dataset.text || '';
      if (pass === 'exact' ? stored !== text : norm(stored) !== norm(text)) continue;
      row.classList.remove('convo-pending-row');
      const msg = row.querySelector('.convo-msg');
      if (msg) {
        msg.classList.remove('convo-pending');
        const head = msg.querySelector('.convo-head');
        if (head) head.textContent = `${convoNames().user} ${convoTime(e.ts)}`;
      }
      return true;
    }
  }
  return false;
}

function convoNewFold(e) {
  const details = document.createElement('details');
  details.className = 'convo-fold';
  if (convoAllOpen) details.open = true;
  const summary = document.createElement('summary');
  const firstLine = e.text.split('\n')[0];
  const label = e.peer ? `📨 ${e.peer.name || '別セッション'}: ` : '🔁 ';
  summary.textContent = `${label}${firstLine}`.slice(0, 90);
  summary.title = '他タブとのやりとり（クリックで展開）';
  const time = document.createElement('span');
  time.className = 'convo-time';
  time.textContent = convoTime(e.ts);
  summary.appendChild(time);
  details.appendChild(summary);
  details.appendChild(convoMsgEl(e));
  return details;
}

function convoAppend(entries) {
  const stick = convoList.scrollTop + convoList.clientHeight >= convoList.scrollHeight - 80;
  for (const e of entries) {
    if (e.role === 'user') {
      if (e.fold) {
        convoFoldEl = convoNewFold(e);
        convoFoldTailRow = null; // 直前ターンの最終応答は昇格したまま残す
        convoList.appendChild(convoFoldEl);
        continue;
      }
      convoFoldEl = null;
      convoFoldTailRow = null;
      // 入力欄から送った分のエコーがあれば、その枠を確定表示に変えるだけ（枠を二重にしない）
      if (!convoResolvePending(e)) convoList.appendChild(convoRow('user', convoMsgEl(e)));
    } else if (convoFoldEl) {
      // 畳んだ受信への応答でも、ターンの「現時点で最後の応答」は常にチップの外へ昇格表示する
      // （最終応答がアコーディオンに埋もれて気づけない問題の対策）。
      // 新しい応答が来たら、昇格中だったものは途中経過としてチップの中へ降格する
      if (convoFoldTailRow) {
        const prev = convoFoldTailRow.querySelector('.convo-msg');
        if (prev) convoFoldEl.appendChild(prev);
        convoFoldTailRow.remove();
      }
      convoFoldTailRow = convoRow('assistant', convoMsgEl(e));
      convoList.appendChild(convoFoldTailRow);
    } else {
      convoList.appendChild(convoRow('assistant', convoMsgEl(e)));
    }
  }
  convoApplyFilter();
  if (stick) convoScrollBottom();
}

function convoApplyFilter() {
  const q = convoSearchInput.value.trim().toLowerCase();
  for (const el of convoList.children) {
    const hit = !q || el.textContent.toLowerCase().includes(q);
    el.classList.toggle('hidden', !hit);
    if (el.tagName !== 'DETAILS') continue;
    // 検索ヒットした折りたたみは開いて見せる。検索のために開いたものだけ、解除時に畳み直す
    // （手で開いたチップの状態はいじらない）
    if (q && hit && !el.open) {
      el.open = true;
      el.dataset.searchOpened = '1';
    } else if (!q && el.dataset.searchOpened) {
      el.open = false;
      delete el.dataset.searchOpened;
    }
  }
}

convoSearchInput.addEventListener('input', convoApplyFilter);
document.getElementById('convo-close').addEventListener('click', closeConvoPane);
document.getElementById('convo-expand').addEventListener('click', (e) => {
  convoAllOpen = !convoAllOpen;
  e.target.textContent = convoAllOpen ? '⊟ 全部畳む' : '⊞ 全展開';
  for (const el of convoList.querySelectorAll('details')) el.open = convoAllOpen;
});

// 幅のドラッグ調整（ブラウザペインと同じ作法）。
// 通常モードは会話ビュー（右側）の幅、反転モードはコンソール(#main・右側)の幅を変える
convoDivider.addEventListener('mousedown', (e) => {
  e.preventDefault();
  document.body.classList.add('resizing');
  const mainView = document.getElementById('app').classList.contains('convo-main');
  const target = mainView ? document.getElementById('main') : convoPane;
  const minWidth = mainView ? 320 : 280;
  const onMove = (ev) => {
    const right = target.getBoundingClientRect().right;
    const width = Math.min(window.innerWidth * 0.7, Math.max(minWidth, right - ev.clientX));
    target.style.width = `${width}px`;
  };
  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.body.classList.remove('resizing');
    saveConvoSettings(mainView ? { consoleWidth: target.offsetWidth } : { width: target.offsetWidth });
    if (mainView) {
      const entry = terms.get(state.activeTabId);
      if (entry?.attached) entry.fit.fit();
    }
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
});

document.getElementById('convo-flip').addEventListener('click', () => {
  saveConvoSettings({ mainView: !convoSettings().mainView });
  applyConvoLayout();
});

document.getElementById('convo-console').addEventListener('click', () => {
  convoConsoleHidden = !convoConsoleHidden;
  applyConvoLayout();
});

// ---- 反転モードの入力欄: HTMLのtextareaからptyへ送る（IME・ペーストはネイティブ） ----

const convoTextarea = document.getElementById('convo-text');
const convoSendBtn = document.getElementById('convo-send');

async function convoSubmit() {
  const tab = state.tabs.find((t) => t.id === convoCtx.tabId);
  const text = convoTextarea.value.trim();
  if (!tab || !text || convoSending) return;
  convoSending = true;
  convoSendBtn.disabled = true;
  convoSendBtn.textContent = '送信中…';
  // 送信検証（約2秒）より先にポーリングが確定枠を描くと二重表示になるため、エコーは送信前に出す
  const pendingRow = convoAddPending(text);
  try {
    const r = await window.mimi.convoSend({ tmuxSession: tab.tmuxSession, text });
    if (r.ok) {
      convoTextarea.value = '';
      convoPoll();
    } else {
      pendingRow.remove();
      showToast(r.reason || '送れなかったよ');
    }
  } catch (err) {
    pendingRow.remove();
    showToast('送れなかったよ');
    window.mimi.logError(`convoSubmit: ${err}`);
  } finally {
    convoSending = false;
    convoSendBtn.disabled = false;
    convoSendBtn.textContent = '送信';
    convoTextarea.focus();
  }
}

convoSendBtn.addEventListener('click', convoSubmit);
convoTextarea.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return; // IME変換中のEnterは確定
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    convoSubmit();
  }
});

// ヘッダの状態表示（コンテキスト%・モデル・許可モード）と「入力中…」インジケーター。
// claude:sessionsの受信（1.5秒毎）ごとに更新。入力中判定は稼働判定（workingMap・4信号）をそのまま使う
function updateConvoStatus() {
  const statusEl = document.getElementById('convo-status');
  const typingEl = document.getElementById('convo-typing');
  const tab = state.tabs.find((t) => t.id === convoCtx.tabId);
  const info = tab && claudeSessions[tab.tmuxSession];
  if (convoPane.classList.contains('hidden') || !info) {
    statusEl.textContent = '';
    typingEl.classList.add('hidden');
    convoSplashPause();
    return;
  }
  const parts = [];
  if (info.model) parts.push(info.model);
  if (info.pct != null) parts.push(`${info.pct}%`);
  if (info.permissionMode) parts.push(`🛡 ${info.permissionMode}`);
  statusEl.textContent = parts.join(' ・ ');
  const typing = !!workingMap[tab.tmuxSession];
  const waiting = !typing && !!tab.attention; // 許可・質問・返信待ちなどの確認待ちも対象
  const show = typing || waiting;
  // インジケーターの出現/消滅でリストの高さが変わり、最下部が隠れる（FB6）。
  // 変化の前に「ほぼ最下部にいたか」を控え、変化後に追従スクロールする
  const wasHidden = typingEl.classList.contains('hidden');
  const nearBottom = convoList.scrollTop + convoList.clientHeight >= convoList.scrollHeight - 80;
  if (show) {
    if (typingEl.classList.contains('hidden')) {
      const img = document.getElementById('convo-typing-avatar');
      if (!img.getAttribute('src')) {
        img.src = CONVO_AVATARS.assistant;
        img.addEventListener('error', () => img.classList.add('hidden'), { once: true });
      }
    }
    document.getElementById('convo-typing-name').textContent =
      `${convoNames().assistant}が${waiting ? '確認待ち' : '入力中'}`;
    convoSplashShow();
  } else {
    convoSplashPause();
  }
  typingEl.classList.toggle('hidden', !show);
  if (wasHidden === show && nearBottom) convoScrollBottom();
}

// 入力中/確認待ちのスプラッシュ動画（任意）: ~/.mimiterm/splash/typing.mp4 を置くと
// インジケーターに小さくループ再生される。無ければ error で動画だけ消え、従来のドット表示のまま
// （アバターと同じく、ペルソナ素材をリポジトリに入れないための規約パス）。非表示中は pause する
const CONVO_SPLASH = encodeURI(`file://${window.mimi.homeDir}/.mimiterm/splash/typing.mp4`);
let convoSplashDead = false;

function convoSplashShow() {
  if (convoSplashDead) return;
  const video = document.getElementById('convo-typing-video');
  if (!video.getAttribute('src')) {
    video.addEventListener(
      'error',
      () => {
        convoSplashDead = true;
        video.classList.add('hidden');
      },
      { once: true }
    );
    video.src = CONVO_SPLASH;
  }
  video.classList.remove('hidden');
  if (video.paused) video.play().catch(() => {});
}

function convoSplashPause() {
  const video = document.getElementById('convo-typing-video');
  if (!video.paused) video.pause();
}

// 反転モード中、自分のタブに待ち（許可・質問など）が立ったらコンソールを自動で出す。
// 許可ダイアログやAskUserQuestionは生TUIでしか答えられないため
function convoAutoShowConsole() {
  if (!document.getElementById('app').classList.contains('convo-main')) return;
  if (!convoConsoleHidden) return;
  const tab = state.tabs.find((t) => t.id === convoCtx.tabId);
  if (!tab?.attention) return;
  convoConsoleHidden = false;
  applyConvoLayout();
  showToast('入力待ちになったのでコンソールを出したよ');
}

// ---------- init ----------

(async () => {
  state = await window.mimi.loadState();
  // 前回セッションのPTYは再起動で消えているため、attach状態はリセットして描画する
  applySettings();
  renderQuickbar();
  render();
  renderBookmarks();
  calendar = await window.mimi.getCalendar();
  renderTodayPanel();
  if (browserSettings().visible) openBrowserPane();
  if (state.activeTabId && state.tabs.some((t) => t.id === state.activeTabId)) {
    activateTab(state.activeTabId);
  }
})();
