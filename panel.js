// ChatDump v4 — Side Panel JS
'use strict';

const STORAGE_KEY  = 'chatdump_sessions_v3';
const SETTINGS_KEY = 'chatdump_settings_v3';
const GEMINI_MODEL = 'gemini-2.0-flash';

// ── State ─────────────────────────────────────────────────────────────────────
const S = {
  tab:          'md',
  messages:     [],
  markdown:     '',
  summary:      '',
  flow:         [],
  sessions:     [],
  geminiKey:    '',
  sessionId:    null,
  sessionTitle: '',
  scanning:     false,
  currentTabId: null,
};

// ── Boot ──────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  await loadSettings();
  await loadSessions();
  renderTab('md');
  wireUI();
  await checkCurrentTab();
});

async function checkCurrentTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return setStatus('err', 'No active tab');
    S.currentTabId = tab.id;
    const SUPPORTED = ['claude.ai', 'chatgpt.com', 'chat.openai.com', 'gemini.google.com'];
    const host = new URL(tab.url || 'about:blank').hostname;
    const ok   = SUPPORTED.some(s => host.includes(s));
    if (ok) {
      setStatus('ok', `Ready on ${host}`);
      document.getElementById('scan-btn').disabled = false;
      const label = host.split('.')[0];
      document.getElementById('site-name').textContent =
        label.charAt(0).toUpperCase() + label.slice(1);
    } else {
      setStatus('err', 'Open Claude, ChatGPT or Gemini first');
    }
  } catch (e) {
    setStatus('err', 'Cannot read tab');
  }
}

// ── UI wiring ─────────────────────────────────────────────────────────────────
function wireUI() {
  document.querySelectorAll('.tab').forEach(el =>
    el.addEventListener('click', () => switchTab(el.dataset.tab))
  );
  document.getElementById('scan-btn').addEventListener('click', runScan);
}

function switchTab(tab) {
  S.tab = tab;
  document.querySelectorAll('.tab').forEach(el =>
    el.classList.toggle('active', el.dataset.tab === tab)
  );
  renderTab(tab);
}

function setStatus(state, text) {
  const dot  = document.getElementById('dot');
  const span = document.getElementById('status-text');
  dot.className  = 'status-dot ' + ({'ok':'ok','busy':'busy','err':'err'}[state] || '');
  span.textContent = text;
}

// ── Scan ──────────────────────────────────────────────────────────────────────
async function runScan() {
  if (S.scanning) return;
  S.scanning = true;
  const btn = document.getElementById('scan-btn');
  btn.disabled    = true;
  btn.textContent = '...';

  document.getElementById('body').innerHTML = `
    <div class="progress-wrap">
      <div class="prog-step" id="ps1"><span class="step-icon">○</span> Scraping messages</div>
      <div class="prog-step" id="ps2"><span class="step-icon">○</span> Building markdown</div>
      <div class="prog-step" id="ps3"><span class="step-icon">○</span> Generating summary</div>
      <div class="prog-step" id="ps4"><span class="step-icon">○</span> Analysing flow</div>
    </div>`;

  try {
    // Step 1 — scrape
    setProgStep(1, 'active');
    setStatus('busy', 'Scraping...');

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    S.currentTabId = tab.id;

    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    } catch (_) {}

    const result = await chrome.tabs.sendMessage(tab.id, { type: 'SCRAPE_CHAT' });
    if (result?.error) throw new Error(result.error);
    if (!result?.messages?.length) throw new Error('No messages found. Make sure a chat is open and scrolled.');

    S.messages     = result.messages;
    S.sessionTitle = result.title || tab.title || 'Chat';
    S.sessionId    = S.sessionId || ('s_' + Date.now());

    // Warn if we only got one role (scraper may have missed AI turns)
    const userCount = S.messages.filter(m => m.role === 'user').length;
    const aiCount   = S.messages.filter(m => m.role === 'assistant').length;
    if (aiCount === 0 && userCount > 0) {
      // Try injecting and re-scraping once more before giving up
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      const retry = await chrome.tabs.sendMessage(tab.id, { type: 'SCRAPE_CHAT' });
      if (retry?.messages?.length) S.messages = retry.messages;
    }
    setProgStep(1, 'done');

    // Step 2 — markdown (Gemini-enhanced if key available, plain fallback)
    setProgStep(2, 'active');
    setStatus('busy', 'Formatting markdown...');
    if (S.geminiKey) {
      try   { S.markdown = await geminiMarkdown(S.messages, S.sessionTitle); }
      catch (_) { S.markdown = buildMarkdownPlain(S.messages, S.sessionTitle); }
    } else {
      S.markdown = buildMarkdownPlain(S.messages, S.sessionTitle);
    }
    setProgStep(2, 'done');

    // Step 3 — summary
    setProgStep(3, 'active');
    setStatus('busy', 'Summarising with Gemini...');
    if (S.geminiKey) {
      try   { S.summary = await geminiSummary(S.messages); }
      catch (e) { S.summary = `Summary failed: ${e.message}`; }
    } else {
      S.summary = 'No Gemini API key set.\nGo to Settings and add your key.\n\nThe chat markdown is still available above.';
    }
    setProgStep(3, 'done');

    // Step 4 — flow
    setProgStep(4, 'active');
    setStatus('busy', 'Analysing conversation flow...');
    if (S.geminiKey) {
      try   { S.flow = await geminiFlow(S.messages); }
      catch (_) { S.flow = []; }
    } else {
      S.flow = [];
    }
    setProgStep(4, 'done');

    saveSession();
    await loadSessions();
    const u = S.messages.filter(m => m.role === 'user').length;
    const a = S.messages.filter(m => m.role === 'assistant').length;
    setStatus('ok', `${u} user · ${a} AI · ${S.flow.length} flow items`);
    switchTab('md');

  } catch (e) {
    setStatus('err', e.message);
    document.getElementById('body').innerHTML =
      `<div class="empty"><div class="empty-icon">⚠</div><h3>Scan failed</h3><p>${esc(e.message)}</p></div>`;
  }

  S.scanning      = false;
  btn.disabled    = false;
  btn.textContent = 'Scan';
}

function setProgStep(n, state) {
  const el = document.getElementById('ps' + n);
  if (!el) return;
  el.className = 'prog-step ' + state;
  const icon = el.querySelector('.step-icon');
  if (!icon) return;
  if      (state === 'active') icon.innerHTML   = '<span class="spin"></span>';
  else if (state === 'done')   icon.textContent = '✓';
  else if (state === 'err')    icon.textContent = '✗';
  else                         icon.textContent = '○';
}

// ── Markdown builders ─────────────────────────────────────────────────────────

// Plain fallback — used when no Gemini key or Gemini fails
function buildMarkdownPlain(msgs, title) {
  const ts    = new Date().toLocaleString();
  const lines = [`# ${title}\n\n> 📅 Exported ${ts} · ${msgs.length} messages\n\n---\n`];
  msgs.forEach((m, i) => {
    const label = m.role === 'user' ? '## 🧑 You' : '## 🤖 Assistant';
    lines.push(`\n${label}\n`);
    lines.push(m.text.trim());
    lines.push('\n\n---');
  });
  return lines.join('\n');
}

// Gemini-enhanced markdown — structured, readable, with highlights
async function geminiMarkdown(msgs, title) {
  const ts      = new Date().toLocaleString();
  const userCnt = msgs.filter(m => m.role === 'user').length;
  const aiCnt   = msgs.filter(m => m.role === 'assistant').length;

  const raw = msgs.map((m, i) => {
    const speaker = m.role === 'user' ? 'USER' : 'ASSISTANT';
    return `=== MESSAGE ${i + 1} of ${msgs.length} [${speaker}] ===\n${m.text.trim()}`;
  }).join('\n\n');

  const prompt = [
    `Convert this AI chat transcript (${msgs.length} messages: ${userCnt} user, ${aiCnt} AI) into polished Markdown.`,
    ``,
    `RULES — follow exactly:`,
    `1. Output ALL ${msgs.length} messages. Do NOT skip, merge, or shorten any.`,
    `2. USER messages get heading: ## You`,
    `3. ASSISTANT messages get heading: ## Assistant`,
    `4. Separate each section with: ---`,
    `5. Start document with: # ${title}`,
    `   Then: > Exported ${ts} — ${msgs.length} messages (${userCnt} user, ${aiCnt} AI)`,
    `6. Keep ALL code in fenced blocks with correct language tags.`,
    `7. For ASSISTANT messages >100 words, add after the heading: > **TL;DR:** one-line summary`,
    `8. Bold important technical terms, filenames, key concepts.`,
    `9. End with: ## Key Takeaways`,
    `   - 3-6 bullet points of the most important outcomes`,
    ``,
    `OUTPUT: Markdown only. No preamble.`,
    ``,
    `TRANSCRIPT:`,
    raw,
  ].join('\n');

  return callGemini(prompt);
}


// ── Gemini API ────────────────────────────────────────────────────────────────

async function callGemini(prompt) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${S.geminiKey}`,
    {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    }
  );
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    throw new Error(e?.error?.message || `Gemini ${res.status}`);
  }
  const d = await res.json();
  return d.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

async function geminiSummary(msgs) {
  const transcript = msgs.slice(0, 50)
    .map(m => `${m.role.toUpperCase()}:\n${m.text.slice(0, 600)}`)
    .join('\n\n---\n\n');

  return callGemini(`Summarise this AI chat session so a student can continue it on a new account.

Sections:
1. GOAL — What they were building/solving (2 sentences max)
2. PROGRESS — What was done, key decisions made
3. CODE STATUS — Each file/snippet: language + what it does
4. NEXT STEPS — Exactly where they left off
5. CONTEXT PASTE — A short paragraph they paste as the first message in a new chat

Max 400 words. Be specific, not generic.

TRANSCRIPT:
${transcript}`);
}

async function geminiFlow(msgs) {
  const transcript = msgs.slice(0, 60)
    .map(m => `${m.role.toUpperCase()}: ${m.text.slice(0, 400)}`)
    .join('\n\n');

  const raw = await callGemini(`Analyse this AI chat. Extract every bug, error, task, or question raised and classify its status.

Return a JSON array only — no explanation, no markdown fences:
[{"id":"unique_short_id","type":"bug|task|question|error","title":"short title","description":"1-2 sentences","status":"solved|unsolved|in_progress","evidence":"brief quote or paraphrase"}]

Status rules:
- "solved" = problem raised AND working solution confirmed
- "unsolved" = problem raised but NOT resolved
- "in_progress" = partially addressed

TRANSCRIPT:
${transcript}`);

  const m = raw.match(/\[[\s\S]*\]/);
  if (!m) return [];
  try { return JSON.parse(m[0]); } catch { return []; }
}

// ── Tab renderers ─────────────────────────────────────────────────────────────
function renderTab(tab) {
  const body = document.getElementById('body');
  if (!body) return;
  switch (tab) {
    case 'md':       renderMd(body);       break;
    case 'summary':  renderSummary(body);  break;
    case 'flow':     renderFlow(body);     break;
    case 'sessions': renderSessions(body); break;
    case 'settings': renderSettings(body); break;
  }
}

function renderMd(body) {
  if (!S.markdown) {
    body.innerHTML = emptyState('📄', 'No chat scanned yet', 'Click Scan to read messages from the active tab.');
    return;
  }
  body.innerHTML = '';

  // Warn if AI messages were not captured
  const aiCount = S.messages.filter(m => m.role === 'assistant').length;
  if (S.messages.length > 0 && aiCount === 0) {
    const warn = document.createElement('div');
    warn.style.cssText = 'background:rgba(251,191,36,.1);border:1px solid rgba(251,191,36,.3);border-radius:6px;padding:8px 12px;margin-bottom:10px;font-size:11px;color:#fbbf24;line-height:1.5';
    warn.innerHTML = '⚠ Only user messages were captured — the AI responses were not found in the page DOM. Scroll the full conversation into view and click <strong>Scan</strong> again.';
    body.appendChild(warn);
  }

  const copyBtn       = document.createElement('button');
  copyBtn.className   = 'copy-btn';
  copyBtn.innerHTML   = '<span>⎘</span> Copy markdown';
  copyBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(S.markdown).then(() => {
      copyBtn.textContent = '✓ Copied!';
      setTimeout(() => { copyBtn.innerHTML = '<span>⎘</span> Copy markdown'; }, 1500);
    }).catch(() => {});
  });

  const div     = document.createElement('div');
  div.className = 'md';
  if (typeof marked !== 'undefined') {
    marked.setOptions({ breaks: true, gfm: true });
    div.innerHTML = marked.parse(S.markdown);
  } else {
    div.innerHTML = `<pre style="white-space:pre-wrap;font-size:11px;color:var(--text2)">${esc(S.markdown)}</pre>`;
  }

  body.appendChild(copyBtn);
  body.appendChild(div);
}

function renderSummary(body) {
  if (!S.summary) {
    body.innerHTML = emptyState('🤖', 'No summary yet', 'Scan the chat with a Gemini key set in Settings.');
    return;
  }
  body.innerHTML = '';

  const copyBtn       = document.createElement('button');
  copyBtn.className   = 'copy-btn';
  copyBtn.innerHTML   = '<span>⎘</span> Copy summary';
  copyBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(S.summary).then(() => {
      copyBtn.textContent = '✓ Copied!';
      setTimeout(() => { copyBtn.innerHTML = '<span>⎘</span> Copy summary'; }, 1500);
    }).catch(() => {});
  });

  const div       = document.createElement('div');
  div.className   = 'summary-body';
  div.textContent = S.summary;

  body.appendChild(copyBtn);
  body.appendChild(div);
}

function renderFlow(body) {
  if (!S.flow.length) {
    body.innerHTML = emptyState('🗺', 'No flow data yet', 'Scan the chat — Gemini auto-detects bugs, tasks, and their resolution status.');
    return;
  }

  const counts = { solved: 0, unsolved: 0, in_progress: 0 };
  S.flow.forEach(f => { if (f.status in counts) counts[f.status]++; });

  body.innerHTML = `
    <div class="flow-stats">
      <span class="stat-pill pill-green">${counts.solved} solved</span>
      <span class="stat-pill pill-red">${counts.unsolved} unsolved</span>
      <span class="stat-pill pill-amber">${counts.in_progress} in progress</span>
    </div>`;

  S.flow.forEach(f => {
    const item     = document.createElement('div');
    item.className = 'flow-item';
    item.id        = 'fi_' + f.id;
    item.innerHTML = `
      <div class="flow-header">
        <span class="flow-badge badge-${esc(f.status)}">${esc(f.status.replace('_', ' '))}</span>
        <span class="flow-type">${esc(f.type)}</span>
        <span class="flow-title">${esc(f.title)}</span>
        <button class="toggle-btn">toggle</button>
      </div>
      <div class="flow-desc">${esc(f.description)}</div>
      ${f.evidence ? `<div class="flow-evidence">"${esc(f.evidence)}"</div>` : ''}`;
    item.querySelector('.toggle-btn').addEventListener('click', () => toggleFlow(f.id));
    body.appendChild(item);
  });
}

function renderSessions(body) {
  if (!S.sessions.length) {
    body.innerHTML = emptyState('💾', 'No sessions saved', 'Each scan is saved automatically and listed here.');
    return;
  }
  body.innerHTML = '';
  S.sessions.forEach(s => {
    const item     = document.createElement('div');
    item.className = 'session-item';
    item.innerHTML = `
      <div class="session-title">${esc(s.title)}</div>
      <div class="session-meta">
        ${s.messageCount} messages &middot;
        ${new Date(s.savedAt).toLocaleDateString()} ${new Date(s.savedAt).toLocaleTimeString()}
      </div>
      <div class="session-meta" style="margin-top:1px;color:var(--text3)">${esc((s.url || '').slice(0, 55))}</div>
      <div class="session-actions">
        <button class="session-btn load-btn">Load</button>
        <button class="session-btn del del-btn">Delete</button>
      </div>`;
    item.querySelector('.load-btn').addEventListener('click', () => loadSession(s.id));
    item.querySelector('.del-btn').addEventListener('click',  () => deleteSession(s.id));
    body.appendChild(item);
  });
}

function renderSettings(body) {
  body.innerHTML = `
    <div class="settings-section">
      <label class="settings-label">Gemini API key</label>
      <input type="password" class="settings-input" id="gemini-key-input"
        placeholder="AIzaSy..." autocomplete="off" />
      <div class="settings-hint">
        Free at <strong>aistudio.google.com</strong> → Get API Key.<br>
        Used for markdown formatting, summary, and flow analysis.<br>
        Stored only in Chrome extension storage on your device.
      </div>
      <button class="save-btn" id="save-key-btn">Save key</button>
      <div class="save-confirm" id="save-confirm">Saved ✓</div>
    </div>
    <hr class="divider">
    <div class="how-to">
      <strong>How to use</strong><br>
      1. Open Claude, ChatGPT or Gemini<br>
      2. Click the ChatDump icon in your toolbar<br>
      3. Click <strong>Scan</strong> in the panel<br>
      4. Chat tab shows the full conversation, formatted by Gemini<br>
      5. Summary tab gives a handoff brief for continuing in a new chat<br>
      6. Flow tab shows every bug/task and whether it was solved<br><br>
      <strong>No Gemini key?</strong><br>
      Chat tab still works with plain markdown. Summary and Flow tabs need a key.
    </div>`;

  const input = document.getElementById('gemini-key-input');
  input.value = S.geminiKey;
  document.getElementById('save-key-btn').addEventListener('click', saveSettingsUI);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') saveSettingsUI(); });
}

// ── Actions ───────────────────────────────────────────────────────────────────
function toggleFlow(id) {
  const item = S.flow.find(f => f.id === id);
  if (!item) return;
  const cycle = { solved: 'unsolved', unsolved: 'in_progress', in_progress: 'solved' };
  item.status = cycle[item.status] || 'unsolved';
  saveSession();
  renderFlow(document.getElementById('body'));
}

function loadSession(id) {
  const s = S.sessions.find(x => x.id === id);
  if (!s) return;
  S.sessionId    = s.id;
  S.sessionTitle = s.title;
  S.markdown     = s.markdown || '';
  S.summary      = s.summary  || '';
  S.flow         = s.flow     || [];
  S.messages     = [];
  setStatus('ok', `Loaded: ${s.title}`);
  switchTab('md');
}

function deleteSession(id) {
  if (!confirm('Delete this session?')) return;
  S.sessions = S.sessions.filter(s => s.id !== id);
  chrome.storage.local.set({ [STORAGE_KEY]: S.sessions });
  renderSessions(document.getElementById('body'));
}

function saveSettingsUI() {
  const val = document.getElementById('gemini-key-input')?.value?.trim();
  if (val !== undefined) S.geminiKey = val;
  saveSettings();
  const el = document.getElementById('save-confirm');
  if (el) { el.style.display = 'block'; setTimeout(() => { el.style.display = 'none'; }, 2000); }
}

// ── Storage ───────────────────────────────────────────────────────────────────
function saveSettings() {
  return chrome.storage.local.set({ [SETTINGS_KEY]: { geminiKey: S.geminiKey } });
}

function loadSettings() {
  return new Promise(resolve => {
    chrome.storage.local.get(SETTINGS_KEY, res => {
      S.geminiKey = res[SETTINGS_KEY]?.geminiKey || '';
      resolve();
    });
  });
}

function saveSession() {
  if (!S.sessionId) return;
  const entry = {
    id:           S.sessionId,
    title:        S.sessionTitle,
    url:          '',
    savedAt:      Date.now(),
    messageCount: S.messages.length,
    markdown:     S.markdown,
    summary:      S.summary,
    flow:         S.flow,
  };
  const idx = S.sessions.findIndex(s => s.id === S.sessionId);
  if (idx >= 0) S.sessions[idx] = entry;
  else S.sessions.unshift(entry);
  S.sessions = S.sessions.slice(0, 50);
  chrome.storage.local.set({ [STORAGE_KEY]: S.sessions });
}

function loadSessions() {
  return new Promise(resolve => {
    chrome.storage.local.get(STORAGE_KEY, res => {
      S.sessions = res[STORAGE_KEY] || [];
      resolve();
    });
  });
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function emptyState(icon, title, desc) {
  return `<div class="empty"><div class="empty-icon">${icon}</div><h3>${title}</h3><p>${desc}</p></div>`;
}
