// ChatDump content script — Claude, ChatGPT, Gemini
'use strict';

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type !== 'SCRAPE_CHAT') return;
  try {
    const host = location.hostname;
    let messages = [];
    if      (host.includes('claude.ai'))                                        messages = scrapeClaude();
    else if (host.includes('chatgpt.com') || host.includes('chat.openai.com')) messages = scrapeChatGPT();
    else if (host.includes('gemini.google.com'))                                messages = scrapeGemini();
    else { sendResponse({ error: `Unsupported site: ${host}` }); return true; }
    sendResponse({ messages, title: document.title, url: location.href });
  } catch (e) {
    sendResponse({ error: e.message });
  }
  return true;
});

// ── Claude ────────────────────────────────────────────────────────────────────
// Claude's DOM as of 2025-2026: conversation turns are rendered as a flat list
// of sibling divs inside the main scroll container. Each turn has ONE of these
// reliable markers we check in priority order.

function scrapeClaude() {

  // ── Pass 1: data-testid (most reliable, survives redesigns) ──────────────
  const byTestId = [...document.querySelectorAll(
    '[data-testid="human-turn"], [data-testid="ai-turn"]'
  )];
  if (byTestId.length) {
    return clean(byTestId.map(el => ({
      role: el.getAttribute('data-testid') === 'human-turn' ? 'user' : 'assistant',
      ...extractContent(el),
    })));
  }

  // ── Pass 2: data-message-role ─────────────────────────────────────────────
  const byMsgRole = [...document.querySelectorAll('[data-message-role]')];
  if (byMsgRole.length) {
    return clean(byMsgRole.map(el => ({
      role: el.getAttribute('data-message-role') === 'human' ? 'user' : 'assistant',
      ...extractContent(el),
    })));
  }

  // ── Pass 3: Sniff the DOM dynamically ────────────────────────────────────
  // Walk every direct child of the scroll container.
  // Heuristic: user messages in Claude are right-aligned / have a distinct
  // rounded bubble. We fingerprint by checking for:
  //   a) any ancestor class containing "human" / "user"
  //   b) presence of a contenteditable sibling (the input box — user msg comes just before)
  //   c) background-color or rounded corners via computed style
  //
  // We look for the scroll column first.
  const scrollCol =
    document.querySelector('[class*="scroll"][class*="col"]')   ||
    document.querySelector('[class*="conversation"]')            ||
    document.querySelector('[class*="chat-content"]')            ||
    document.querySelector('main > div > div')                   ||
    document.querySelector('main');

  if (scrollCol) {
    const msgs = [];
    // Grab all leaf-ish block elements with real text
    const blocks = [...scrollCol.querySelectorAll('div, article, section')].filter(el => {
      const text = (el.innerText || '').trim();
      if (text.length < 5) return false;
      // Must be leaf-ish: no child divs/articles with substantial text
      const childBlocks = [...el.querySelectorAll('div, article')].filter(c => c !== el && (c.innerText || '').trim().length > 20);
      return childBlocks.length === 0;
    });

    for (const el of blocks) {
      const cls   = getFullClassPath(el);
      const isUser = /human|user-bubble|user-message|usermessage|humanmessage|human-turn/i.test(cls);
      const isAI   = /assistant|claude|ai-turn|bot-message|model-response|response-text/i.test(cls);
      if (!isUser && !isAI) continue;
      const c = extractContent(el);
      if (c.text.length > 2) msgs.push({ role: isUser ? 'user' : 'assistant', ...c });
    }
    if (msgs.length) return dedupe(msgs);
  }

  // ── Pass 4: Universal positional heuristic ────────────────────────────────
  // If nothing class-based worked, gather all text blocks and assign roles
  // by whether they appear in a right-aligned container (user) or not (AI).
  {
    const msgs = [];
    const allBlocks = [...document.querySelectorAll('p, [class*="prose"] > *')].filter(el => {
      return (el.innerText || '').trim().length > 20;
    });

    for (const el of allBlocks) {
      const style  = window.getComputedStyle(el.closest('div') || el);
      const isUser = style.textAlign === 'right' || style.alignSelf === 'flex-end' || style.marginLeft === 'auto';
      const c = extractContent(el);
      if (c.text.length > 2) msgs.push({ role: isUser ? 'user' : 'assistant', ...c });
    }
    if (msgs.length) return dedupe(msgs);
  }

  return [];
}

// ── ChatGPT ───────────────────────────────────────────────────────────────────
function scrapeChatGPT() {
  const byRole = [...document.querySelectorAll('[data-message-author-role]')];
  if (byRole.length) {
    return clean(byRole.map(el => ({
      role: el.getAttribute('data-message-author-role'),
      ...extractContent(el),
    })));
  }
  const byArticle = [...document.querySelectorAll('article[data-testid]')];
  if (byArticle.length) {
    return clean(byArticle.map(el => ({
      role: /user/i.test(el.getAttribute('data-testid') || '') ? 'user' : 'assistant',
      ...extractContent(el),
    })));
  }
  return [];
}

// ── Gemini ────────────────────────────────────────────────────────────────────
function scrapeGemini() {
  const userEls = [...document.querySelectorAll(
    '.user-query-container,.query-text,[data-turn-role="user"],user-query,.user-message'
  )];
  const aiEls = [...document.querySelectorAll(
    '.model-response-text,.response-container,[data-turn-role="model"],model-response,.response-content'
  )];

  if (userEls.length || aiEls.length) {
    const msgs = [];
    const len  = Math.max(userEls.length, aiEls.length);
    for (let i = 0; i < len; i++) {
      if (userEls[i]) { const c = extractContent(userEls[i]); if (c.text.length > 1) msgs.push({ role: 'user', ...c }); }
      if (aiEls[i])   { const c = extractContent(aiEls[i]);   if (c.text.length > 1) msgs.push({ role: 'assistant', ...c }); }
    }
    if (msgs.length) return dedupe(msgs);
  }

  const msgs = [];
  document.querySelectorAll('[data-turn]').forEach(el => {
    const c = extractContent(el);
    if (c.text.length > 1) msgs.push({ role: el.getAttribute('data-turn') === 'user' ? 'user' : 'assistant', ...c });
  });
  return dedupe(msgs);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function extractContent(el) {
  const codeBlocks = [];
  const clone      = el.cloneNode(true);

  // Strip UI chrome
  clone.querySelectorAll(
    'button,[role="button"],svg,[aria-hidden="true"],' +
    '[class*="tooltip"],[class*="action"],[class*="copy"],' +
    '[class*="feedback"],[class*="vote"],[class*="timestamp"],[class*="metadata"]'
  ).forEach(n => n.remove());

  // Hoist code blocks to fenced markdown
  clone.querySelectorAll('pre').forEach(pre => {
    const codeEl = pre.querySelector('code');
    const raw    = (codeEl || pre).innerText?.trim();
    if (!raw) return;
    const cls  = codeEl?.className || pre.className || '';
    const m    = cls.match(/language-(\w+)|lang-(\w+)/);
    const lang = m ? (m[1] || m[2]) : guessLang(raw);
    codeBlocks.push({ lang, code: raw });
    pre.replaceWith(`\n\`\`\`${lang}\n${raw}\n\`\`\`\n`);
  });

  const text = (clone.innerText || clone.textContent || '').trim();
  return { text, codeBlocks };
}

// Returns class names of el + all its ancestors up to body (for broad matching)
function getFullClassPath(el) {
  const parts = [];
  let node = el;
  let depth = 0;
  while (node && node !== document.body && depth < 10) {
    if (node.className && typeof node.className === 'string') parts.push(node.className);
    node = node.parentElement;
    depth++;
  }
  return parts.join(' ');
}

function guessLang(code) {
  if (/^\s*(import |from )\w|def \w+\(|print\(/.test(code))    return 'python';
  if (/^\s*(const |let |var |function |=>|export )/.test(code)) return 'javascript';
  if (/^\s*(interface |type |enum )/.test(code))                return 'typescript';
  if (/^\s*(<\w+|<!DOCTYPE)/i.test(code))                      return 'html';
  if (/^\s*(SELECT|INSERT|UPDATE|DELETE)/i.test(code))         return 'sql';
  if (/^\s*(fn |let mut|impl |use std)/.test(code))            return 'rust';
  if (/^\s*(package main|func |import \()/.test(code))         return 'go';
  return 'text';
}

// Remove empty + dedupe consecutive same-role
function clean(msgs) {
  return dedupe(msgs.filter(m => m.text.length > 1));
}

function dedupe(msgs) {
  const out = [];
  for (const m of msgs) {
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role && prev.text.slice(0, 80) === m.text.slice(0, 80)) continue;
    out.push(m);
  }
  return out;
}
