#!/usr/bin/env node
/**
 * Drive the built backend with a fake host — no Electron, no app.
 *
 * This plugin's backend has no Electron dependency of its own, so this is the
 * only way to check it short of asking the agent to drive a real browser: it
 * runs `dist/main.mjs`, the artifact that actually ships, against a stub that
 * answers the same `call` messages the host does, and asserts each tool's
 * result and the capability it reached for.
 *
 * Usage: node scripts/smoke-backend.mjs
 */
import { pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Storage keys the backend persists under — asserted at the bottom.
const HISTORY_KEY = 'history.entries';
const FAVORITES_KEY = 'favorites.items';
const CLIPS_KEY = 'clips.items';
const SITE_NOTES_KEY = 'site.notes';
const SETTINGS_KEY = 'settings';
const RECIPES_KEY = 'recipes.items';
const WORKFLOWS_KEY = 'workflows.items';
const COLLECTIONS_KEY = 'collections.items';

/** What chat.send said — the agent half of the selection-popup round trip. */
const sentChats = [];
/** Full chat.send params, for the request-card fields the conversation renders. */
const sentChatParams = [];
const voiceCalls = [];

/**
 * The fake page's selection-popup globals. `browser.evaluate` is the plugin's
 * ONLY channel into the page, so the fake reads the expression to tell which
 * injected global it touches, and answers the way the real page would.
 */
const fakePage = {
  installed: false,
  action: null,
  notes: [],
  toasts: [],
  clips: [],
  disabled: 0,
  theme: null,
  /**
   * Whether the selection popup is on screen. The page has no other surface,
   * so an answer that arrives while this is false is dropped — the backend
   * must say so instead of claiming it displayed anything.
   */
  popupOpen: true,
};

function fakeEvaluate(expression) {
  // ── Collection runner ──
  // The runner polls with `!!document.querySelector(...)` and reads with one
  // generated function carrying its spec as JSON; echo both shapes.
  if (expression.trim().startsWith('!!document.querySelector(')) return true;
  const specMatch = expression.match(/const spec = (\{[\s\S]*?\});\s*\n\s*const nodes/);
  if (specMatch) {
    const spec = JSON.parse(specMatch[1]);
    if (spec.scope === '.empty') return [];
    if (spec.scope) {
      const n = Math.min(Number(spec.limit) || 2, 2);
      return Array.from({ length: n }, (_, i) => {
        const row = {};
        for (const f of spec.fields) {
          row[f.key] =
            f.attr === 'href' || f.key === 'link'
              ? `https://shop.example.com/item${i + 1}`
              : `${f.key}-${i + 1}`;
        }
        return row;
      });
    }
    const one = {};
    for (const f of spec.fields) one[f.key] = `detail-${f.key}`;
    return [one];
  }
  // ── Whole-page runtime (__piImt) ──
  // The install source also mentions extractArticle, so match the call shape
  // (`__piImt.extractArticle ?`) rather than the bare name.
  if (expression.includes('window.__piImt = api')) return 'installed';
  if (expression.includes('__piImt.extractArticle ?')) {
    return {
      title: '远程办公值得吗',
      blocks: [
        { text: '一项 2024 年的行业调查显示，远程办公让参与公司的产出提升了 13%。' },
        { text: '两家科技公司提供了各自的案例，并回应了“协作变差”的质疑。' },
      ],
    };
  }
  // Order matters: the inject source also mentions __piSelDisable (it defines
  // it), so the install/disable checks must be anchored on their own shapes.
  if (expression.includes('data-pi-sel-host')) {
    const was = fakePage.installed;
    fakePage.installed = true;
    return was ? 'already' : 'installed';
  }
  if (/__piSelDisable \?/.test(expression)) {
    fakePage.installed = false;
    fakePage.disabled++;
    return true;
  }
  if (/__piSelTheme \?/.test(expression)) {
    const m = expression.match(/__piSelTheme\((\{.*\})\)/s);
    fakePage.theme = m ? JSON.parse(m[1]) : null;
    return true;
  }
  if (expression.includes('__piNoteShow')) {
    // A closed popup has nowhere to draw: the real script returns false and
    // records nothing.
    if (!fakePage.popupOpen) return false;
    const m = expression.match(/__piNoteShow\((\{.*\})\)/s);
    fakePage.notes.push(m ? JSON.parse(m[1]) : { state: 'unparsed' });
    return true;
  }
  if (expression.includes('__piRenderClips')) {
    // Two JSON arguments: the list, and the id of the clip just kept.
    const m = expression.match(/__piRenderClips\((\[.*?\]), (null|"[^"]*")\)/s);
    fakePage.clips.push(m ? { list: JSON.parse(m[1]), newestId: JSON.parse(m[2]) } : { unparsed: expression.slice(0, 80) });
    return true;
  }
  if (expression.includes('__piToast')) {
    const m = expression.match(/__piToast\((\".*\")\)/s);
    fakePage.toasts.push(m ? JSON.parse(m[1]) : '');
    return true;
  }
  if (expression.includes('__piSelAction')) {
    // The poll expression: hand over a pending click (and clear it), or
    // report whether the popup is still installed.
    if (fakePage.action) {
      const a = JSON.stringify(fakePage.action);
      fakePage.action = null;
      return a;
    }
    return fakePage.installed ? '' : 'REINSTALL';
  }
  if (expression.includes('document.title')) {
    return { h1: currentTitle };
  }
  return { result: 'smoke-default' };
}

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failures++;
}

// ── A stand-in for the host ──
const calls = [];
let hostListener = null;

const port = {
  postMessage(msg) {
    queueMicrotask(() => handleFromBackend(msg));
  },
  on(_event, listener) {
    hostListener = listener;
  },
};

function sendToBackend(msg) {
  hostListener?.({ data: msg });
}

/** What the fake browser reports back. */
let currentUrl = 'about:blank';
let currentTitle = '';
/** Whether this fake host has the CDP-free display navigation (host >= 0.4.8). */
let supportsOpenUrl = true;
/** Whether this fake host can hand a link to the system browser (host >= 0.4.8). */
let supportsOpenExternal = true;
let snapshotText = '[button] "登录" ref=[1]\n[input] "搜索" ref=[2]';

/** The fake multi-tab engine: one live tab, per the smoke flow's needs. */
const smokeTab = { id: 't1', url: 'about:blank', title: '', active: true, focused: true };
let smokeTabSeq = 1;

/** The fake storage.* store, shared by all keys. */
const store = {};

function handleFromBackend(msg) {
  switch (msg.type) {
    case 'ready':
      sendToBackend({ type: 'init', pluginId: 'com.pi.browser', apiVersion: 2, dataDir: '/tmp/x' });
      break;
    case 'tool-result':
      current?.resolve(msg);
      break;
    case 'call':
      calls.push(msg);
      switch (msg.method) {
        case 'browser.tabList':
          sendToBackend({ type: 'call-result', id: msg.id, result: [{ ...smokeTab, url: currentUrl, title: currentTitle }] });
          break;
        case 'browser.newTab': {
          const tabId = `t${++smokeTabSeq}`;
          smokeTab.id = tabId;
          smokeTab.url = msg.params.url ?? 'about:blank';
          sendToBackend({ type: 'call-result', id: msg.id, result: { tabId, url: smokeTab.url } });
          break;
        }
        case 'browser.navigate':
          currentUrl = msg.params.url;
          currentTitle = 'Example Domain';
          smokeTab.url = currentUrl;
          sendToBackend({ type: 'call-result', id: msg.id, result: { url: currentUrl, title: currentTitle } });
          break;
        case 'browser.openUrl':
          // Display navigation: the host loads without CDP. Old hosts reject
          // it (the plugin must then fall back), so the toggle models both.
          if (!supportsOpenUrl) {
            sendToBackend({ type: 'call-result', id: msg.id, error: 'no such capability: browser.openUrl' });
            break;
          }
          currentUrl = msg.params.url;
          currentTitle = 'Example Domain';
          smokeTab.url = currentUrl;
          sendToBackend({ type: 'call-result', id: msg.id, result: { url: currentUrl, title: currentTitle } });
          break;
        // Restore validation: activating an unknown tab fails, a live one ok.
        case 'browser.activateTab':
          if (msg.params.tabId !== smokeTab.id) {
            sendToBackend({ type: 'call-result', id: msg.id, error: `no such tab: ${msg.params.tabId}` });
          } else {
            sendToBackend({ type: 'call-result', id: msg.id, result: { ok: true } });
          }
          break;
        case 'browser.openExternal':
          if (!supportsOpenExternal) {
            sendToBackend({ type: 'call-result', id: msg.id, error: 'no such capability: browser.openExternal' });
            break;
          }
        case 'browser.closeTab':
        case 'browser.setSplitTabs':
        case 'browser.reorderTab':
          sendToBackend({ type: 'call-result', id: msg.id, result: { ok: true } });
          break;
        case 'browser.getUrl':
          sendToBackend({ type: 'call-result', id: msg.id, result: { url: currentUrl, title: currentTitle } });
          break;
        // A plugin may open one of its own (possibly hidden) panels.
        case 'panel.open':
          sendToBackend({ type: 'call-result', id: msg.id, result: { ok: true } });
          break;
        case 'browser.getState':
          sendToBackend({ type: 'call-result', id: msg.id, result: { url: currentUrl, title: currentTitle, snapshot: snapshotText } });
          break;
        case 'browser.find':
          sendToBackend({
            type: 'call-result',
            id: msg.id,
            result: /没有这个/.test(msg.params.query)
              ? []
              : [{ score: 92, role: 'button', text: '登录', section: 'header' }],
          });
          break;
        case 'browser.click':
          sendToBackend({
            type: 'call-result',
            id: msg.id,
            result: msg.params.selector === '[99]'
              ? { selector: '[99]', clicked: false, error: 'Element not found: "[99]". Did you mean one of these?\n[1] 登录' }
              : { selector: msg.params.selector, clicked: true },
          });
          break;
        case 'browser.fill':
          sendToBackend({ type: 'call-result', id: msg.id, result: { selector: msg.params.selector, value: msg.params.value } });
          break;
        case 'browser.hover':
          sendToBackend({ type: 'call-result', id: msg.id, result: { hovered: true } });
          break;
        case 'browser.select':
          sendToBackend({ type: 'call-result', id: msg.id, result: { selected: true } });
          break;
        case 'browser.scroll':
          sendToBackend({
            type: 'call-result',
            id: msg.id,
            result: { direction: msg.params.direction === 'up' ? 'up' : 'down', amount: msg.params.amount ?? 500 },
          });
          break;
        case 'browser.evaluate':
          sendToBackend({ type: 'call-result', id: msg.id, result: { result: fakeEvaluate(msg.params.expression) } });
          break;
        case 'chat.send':
          // The composed instruction is `agentText`; `text` is only the
          // user-facing question shown on the card.
          sentChats.push(String(msg.params.agentText ?? msg.params.text ?? ''));
          sentChatParams.push(msg.params);
          sendToBackend({ type: 'call-result', id: msg.id, result: { ok: true } });
          break;
        case 'ai.complete':
          // Whole-page translation is the only caller left; the answer shape
          // is all the loop needs here.
          sendToBackend({ type: 'call-result', id: msg.id, result: { text: '[]' } });
          break;
        case 'voice.speak':
          voiceCalls.push(msg.params);
          sendToBackend({ type: 'call-result', id: msg.id, result: { ok: true } });
          break;
        case 'browser.walk':
          sendToBackend({
            type: 'call-result',
            id: msg.id,
            result: {
              goal: msg.params.goal,
              url: currentUrl,
              title: currentTitle,
              reached: true,
              steps: [{ text: '设置' }, { text: '个人资料' }],
            },
          });
          break;
        case 'browser.screenshot':
          sendToBackend({ type: 'call-result', id: msg.id, result: { base64: 'aGVsbG8=' } });
          break;
        case 'storage.get':
          sendToBackend({ type: 'call-result', id: msg.id, result: store[msg.params.key] });
          break;
        case 'storage.set':
          store[msg.params.key] = msg.params.value;
          sendToBackend({ type: 'call-result', id: msg.id, result: { ok: true } });
          break;
        default:
          sendToBackend({ type: 'call-result', id: msg.id, error: `no such capability: ${msg.method}` });
      }
      break;
    case 'log':
      if (msg.level === 'error' || msg.level === 'warn') console.log(`  [${msg.level}] ${msg.message}`);
      break;
    default:
      break;
  }
}

let seq = 0;
let current = null;
function callTool(name, params) {
  return new Promise((resolve, reject) => {
    const id = 't' + ++seq;
    current = { resolve, reject };
    sendToBackend({ type: 'tool-call', id, name, params });
    setTimeout(() => reject(new Error(`tool ${name} timed out`)), 5000);
  });
}

// The SDK takes the host port at import time, so the fake must exist first.
process.parentPort = port;

// ── run ──

console.log('━━━ smoke: com.pi.browser dist/main.mjs against a fake host\n');

const seen = [];
const originalPost = port.postMessage.bind(port);
port.postMessage = (msg) => {
  seen.push(msg);
  return originalPost(msg);
};

await import(pathToFileURL(join(ROOT, 'dist/main.mjs')).href);
await new Promise((r) => setTimeout(r, 120));

check('the backend announced readiness on load', seen.some((m) => m.type === 'ready'));

// ── tools ──

const nav = await callTool('browser_navigate', { url: 'example.com' });
check(
  'browser_navigate normalizes a bare host to https',
  /已打开 https:\/\/example\.com/.test(nav.content?.[0]?.text ?? ''),
  nav.content?.[0]?.text,
);
check('browser_navigate reached for browser.navigate', calls.some((c) => c.method === 'browser.navigate'));

const state = await callTool('browser_get_state', {});
check(
  'browser_get_state reports the current page',
  /example\.com/.test(state.content?.[0]?.text ?? '') && /Example Domain/.test(state.content?.[0]?.text ?? ''),
  state.content?.[0]?.text,
);
check(
  'browser_get_state carries the interactive snapshot with a ref hint',
  /可交互元素/.test(state.content?.[0]?.text ?? '') && /browser_click/.test(state.content?.[0]?.text ?? ''),
  state.content?.[0]?.text,
);

const found = await callTool('browser_find', { query: '登录' });
check(
  'browser_find formats matches with role, text and score',
  /\[button\] "登录" \(header, 匹配度 92\)/.test(found.content?.[0]?.text ?? ''),
  found.content?.[0]?.text,
);
const notFound = await callTool('browser_find', { query: '页面上没有这个' });
check(
  'browser_find reports an empty result instead of nothing',
  /没有匹配/.test(notFound.content?.[0]?.text ?? ''),
  notFound.content?.[0]?.text,
);

const click = await callTool('browser_click', { selector: '[1]' });
check('browser_click succeeds on a live selector', /点击 "\[1\]"成功/.test(click.content?.[0]?.text ?? ''), click.content?.[0]?.text);
const clickMiss = await callTool('browser_click', { selector: '[99]' });
check(
  'browser_click surfaces the engine error and its suggestions',
  /点击 "\[99\]"失败/.test(clickMiss.content?.[0]?.text ?? '') && /Did you mean/.test(clickMiss.content?.[0]?.text ?? ''),
  clickMiss.content?.[0]?.text,
);

const fill = await callTool('browser_fill', { selector: '[2]', value: 'hello' });
check('browser_fill forwards selector and value', /填写 "\[2\]"成功/.test(fill.content?.[0]?.text ?? ''), fill.content?.[0]?.text);

const hover = await callTool('browser_hover', { selector: '[1]' });
check('browser_hover succeeds', /悬停 "\[1\]"成功/.test(hover.content?.[0]?.text ?? ''), hover.content?.[0]?.text);

const select = await callTool('browser_select', { selector: '[2]', value: 'option-a' });
check('browser_select forwards the option value', /选中 "option-a"/.test(select.content?.[0]?.text ?? ''), select.content?.[0]?.text);

const scroll = await callTool('browser_scroll', { direction: 'up', amount: 300 });
check('browser_scroll reports direction and amount', /向上滚动 300px/.test(scroll.content?.[0]?.text ?? ''), scroll.content?.[0]?.text);

const evaluated = await callTool('browser_evaluate', { expression: '({h1: document.title})' });
check(
  'browser_evaluate returns the JSON value',
  /"h1":\s*"Example Domain"/.test(evaluated.content?.[0]?.text ?? ''),
  evaluated.content?.[0]?.text,
);

const walk = await callTool('browser_walk', { goal: '进入个人设置页' });
check(
  'browser_walk reports the path and final page',
  /已到达目标 "进入个人设置页"/.test(walk.content?.[0]?.text ?? '') && /2\. 点击 "个人资料"/.test(walk.content?.[0]?.text ?? ''),
  walk.content?.[0]?.text,
);

// Truncation: a huge snapshot must be cut with a pointer at browser_find.
snapshotText = 'x'.repeat(9001);
const truncated = await callTool('browser_get_state', {});
snapshotText = '[button] "登录" ref=[1]\n[input] "搜索" ref=[2]';
check(
  'an oversized snapshot is truncated with a browser_find pointer',
  /快照已截断/.test(truncated.content?.[0]?.text ?? '') && /browser_find/.test(truncated.content?.[0]?.text ?? ''),
  truncated.content?.[0]?.text?.slice(-80),
);

const shot = await callTool('browser_screenshot', {});
check('browser_screenshot returns an image block', shot.content?.[1]?.type === 'image');
check('browser_screenshot carries a png mime type', shot.content?.[1]?.mimeType === 'image/png');
check(
  'browser_screenshot sizes the image in its text',
  /KB PNG/.test(shot.content?.[0]?.text ?? ''),
  shot.content?.[0]?.text,
);

const missing = await callTool('browser_something_else', {}).catch((e) => ({ error: e.message }));
check(
  'an unknown tool errors instead of returning nothing',
  /unknown tool/.test(missing.error ?? ''),
  JSON.stringify(missing),
);

// ── panel (data plane): the address-bar page ──
// The real flow: ui-port lands → page frames flow over it. The fake port
// records what the backend pushes and lets us play page frames back in.

const panelSent = [];
let panelListener = null;
const panelPort = {
  postMessage(msg) { panelSent.push(msg); },
  on(event, listener) { if (event === 'message') panelListener = listener; },
  start() {},
};
// The `ui-port` message carries the port in event.ports, not data.
hostListener?.({ data: { type: 'ui-port' }, ports: [panelPort] });

function panelRequest(id, method, params) {
  panelListener?.({ data: { kind: 'request', id, panelId: 'browser', tabId: 'host1', method, params } });
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const hit = panelSent.find((m) => m.kind === 'response' && m.id === id);
      if (hit) { clearInterval(timer); resolve(hit); }
    }, 5);
    setTimeout(() => { clearInterval(timer); resolve(null); }, 2000);
  });
}

// panel.mounted is a lifecycle frame the host raises; the backend should
// register the host tab, bind it to the engine tab the host opened it for,
// and push that page's URL. A mount without params is a favorites tab now.
panelListener?.({
  data: {
    kind: 'event',
    panelId: 'browser',
    // The preload stamps the host tab on every message; the page's own
    // panel.mounted data repeats it for replay after a reload.
    tabId: 'host1',
    event: 'panel.mounted',
    data: { tabId: 'host1', params: { engineTabId: smokeTab.id } },
  },
});
await new Promise((r) => setTimeout(r, 60));
check(
  'panel.mounted pushes the current URL to the panel',
  panelSent.some((m) => m.kind === 'event' && m.event === 'ui.urlChanged' && /example\.com/.test(m.data?.url ?? '')),
  JSON.stringify(panelSent),
);

// Panel mount pushes the shell theme at the in-page selection popup. With the
// popup OFF (the default) there is nothing to theme, and `browser.evaluate`
// would attach the CDP debugger to a page the user is merely browsing —
// enough for anti-bot sites (zhipin.com) to start looping it.
const evalsBeforeTheme = calls.filter((c) => c.method === 'browser.evaluate').length;
const mountThemeReq = await panelRequest('q0', 'sel.theme', { dark: false, tokens: { background: '0 0% 100%' } });
check(
  'panel sel.theme with the popup off never evaluates into the page',
  mountThemeReq?.ok === true && calls.filter((c) => c.method === 'browser.evaluate').length === evalsBeforeTheme,
  JSON.stringify(mountThemeReq),
);

const navReq = await panelRequest('q1', 'nav.open', { url: 'example.org' });
check(
  'panel nav.open uses the CDP-free browser.openUrl and answers ok',
  calls.some((c) => c.method === 'browser.openUrl' && c.params.url === 'https://example.org') &&
    navReq?.ok === true && navReq?.result?.url === 'https://example.org',
  JSON.stringify(navReq),
);

// Older hosts have no browser.openUrl; navigation must still work there.
supportsOpenUrl = false;
const navFallback = await panelRequest('q1b', 'nav.open', { url: 'example.net' });
supportsOpenUrl = true;
check(
  'panel nav.open falls back to browser.navigate on an older host',
  calls.some((c) => c.method === 'browser.navigate' && c.params.url === 'https://example.net') &&
    navFallback?.ok === true,
  JSON.stringify(navFallback),
);

await panelRequest('q2', 'nav.back');
await panelRequest('q3', 'nav.forward');
await panelRequest('q4', 'nav.reload');
check(
  'panel back/forward/reload reach their capabilities',
  ['browser.back', 'browser.forward', 'browser.reload'].every((m) => calls.some((c) => c.method === m)),
  calls.map((c) => c.method).join(','),
);

const stateReq = await panelRequest('q5', 'state.get');
check(
  'panel state.get uses the lightweight browser.getUrl (no full snapshot)',
  calls.some((c) => c.method === 'browser.getUrl') && stateReq?.ok === true && 'url' in (stateReq?.result ?? {}),
  JSON.stringify(stateReq),
);

const unknownReq = await panelRequest('q6', 'does.not.exist', {});
check(
  'an unknown panel method is rejected with the known list',
  unknownReq?.ok === false && /unknown panel method/.test(unknownReq?.error ?? ''),
  JSON.stringify(unknownReq),
);

// The memory-center panel is `hidden`: it is not a rail entry, so the browser
// panel opens it through panel.open.
const memCenterReq = await panelRequest('q6b', 'memory.openCenter', {});
check(
  'the memory center opens through panel.open (hidden, not a rail entry)',
  memCenterReq?.ok === true &&
    calls.some((c) => c.method === 'panel.open' && c.params?.panelId === 'memory'),
  JSON.stringify(memCenterReq),
);

// host-event: agent navigated somewhere → the address bar must hear about it.
panelSent.length = 0;
sendToBackend({ type: 'host-event', event: 'browser.urlChanged', data: { tabId: smokeTab.id, url: 'https://agent-opened.example' } });
await new Promise((r) => setTimeout(r, 60));
check(
  'browser.urlChanged host event is relayed to the mounted panel',
  panelSent.some((m) => m.kind === 'event' && m.event === 'ui.urlChanged' && m.data?.url === 'https://agent-opened.example'),
  JSON.stringify(panelSent),
);

// host-event: the host detected an anti-bot challenge (Cloudflare) on the tab.
panelSent.length = 0;
sendToBackend({ type: 'host-event', event: 'browser.challenge', data: { tabId: smokeTab.id, kind: 'cloudflare', active: true } });
await new Promise((r) => setTimeout(r, 60));
check(
  'browser.challenge host event reaches the panel as an active strip',
  panelSent.some((m) => m.kind === 'event' && m.event === 'ui.challenge' && m.data?.active === true && m.data?.kind === 'cloudflare'),
  JSON.stringify(panelSent),
);

const openExt = await panelRequest('c1', 'challenge.openExternal');
check(
  'challenge.openExternal hands the page to browser.openExternal',
  openExt?.ok === true &&
    calls.some((c) => c.method === 'browser.openExternal' && c.params.url === 'https://agent-opened.example'),
  JSON.stringify(openExt),
);

// An old host has no system-browser bridge: the panel must hear why instead
// of a dead button.
supportsOpenExternal = false;
const openExtOld = await panelRequest('c2', 'challenge.openExternal');
supportsOpenExternal = true;
check(
  'challenge.openExternal on an old host explains the upgrade instead of failing silently',
  openExtOld?.ok === true && /升级/.test(openExtOld?.result?.error ?? ''),
  JSON.stringify(openExtOld),
);

panelSent.length = 0;
sendToBackend({ type: 'host-event', event: 'browser.challenge', data: { tabId: smokeTab.id, kind: null, active: false } });
await new Promise((r) => setTimeout(r, 60));
check(
  'the challenge strip clears when the host reports it passed',
  panelSent.some((m) => m.kind === 'event' && m.event === 'ui.challenge' && m.data?.active === false),
  JSON.stringify(panelSent),
);

// ── omnibox: history, favorites, private mode ──
// lastUrl is https://agent-opened.example at this point (the host event above),
// which is what a star click with no explicit url means.
const fav = await panelRequest('f1', 'favorites.toggle', {});
check(
  'favorites.toggle with no url favorites the current page',
  fav?.ok === true && fav?.result?.favorited === true && fav?.result?.url === 'https://agent-opened.example',
  JSON.stringify(fav),
);
check(
  'toggling a favorite is announced to the panel (star + list follow)',
  panelSent.some((m) => m.event === 'ui.favoritesChanged') &&
    panelSent.some((m) => m.event === 'ui.urlChanged' && m.data?.favorited === true),
  JSON.stringify(panelSent.filter((m) => m.kind === 'event').map((m) => m.event)),
);

const omni = await panelRequest('f2', 'omnibox.search', { query: '' });
check(
  'omnibox.search with an empty query returns the favorite',
  omni?.ok === true && omni.result.favorites.length === 1 && omni.result.favorites[0].url === 'https://agent-opened.example',
  JSON.stringify(omni),
);
const omniMiss = await panelRequest('f3', 'omnibox.search', { query: '没有这个站点' });
check(
  'omnibox.search filters by every word of the query',
  omniMiss?.ok === true && omniMiss.result.favorites.length === 0 && omniMiss.result.history.length === 0,
  JSON.stringify(omniMiss),
);

const favList = await callTool('browser_favorites_list', {});
check(
  'browser_favorites_list names the starred page',
  /agent-opened\.example/.test(favList.content?.[0]?.text ?? ''),
  favList.content?.[0]?.text,
);

const historyTool = await callTool('browser_history_search', { query: 'agent-opened' });
check(
  'browser_history_search finds a visit recorded from the host event',
  /agent-opened\.example/.test(historyTool.content?.[0]?.text ?? '') && /访问 1 次/.test(historyTool.content?.[0]?.text ?? ''),
  historyTool.content?.[0]?.text,
);

// Same page, different anchor: did-navigate-in-page fires for these, and none
// of them is a new visit.
sendToBackend({ type: 'host-event', event: 'browser.urlChanged', data: { tabId: smokeTab.id, url: 'https://agent-opened.example#section' } });
await new Promise((r) => setTimeout(r, 60));
const dedup = await callTool('browser_history_search', { query: 'agent-opened' });
check(
  'an anchor jump on the same page is not counted as another visit',
  /访问 1 次/.test(dedup.content?.[0]?.text ?? ''),
  dedup.content?.[0]?.text,
);

// The title arrives after did-navigate; the backend asks the engine again and
// backfills it instead of leaving every visit untitled.
currentUrl = 'https://second.example/page';
sendToBackend({ type: 'host-event', event: 'browser.urlChanged', data: { tabId: smokeTab.id, url: currentUrl } });
await new Promise((r) => setTimeout(r, 60));
currentTitle = '第二页';
await new Promise((r) => setTimeout(r, 1500));
const titled = await callTool('browser_history_search', { query: 'second.example' });
check(
  'a visit learns its page title a beat after the navigation',
  /第二页/.test(titled.content?.[0]?.text ?? ''),
  titled.content?.[0]?.text,
);

const private_on = await panelRequest('f4', 'settings.setPrivate', { private: true });
await new Promise((r) => setTimeout(r, 20));
panelSent.length = 0;
sendToBackend({ type: 'host-event', event: 'browser.urlChanged', data: { tabId: smokeTab.id, url: 'https://secret.example/x' } });
await new Promise((r) => setTimeout(r, 60));
const secret = await callTool('browser_history_search', { query: 'secret.example' });
check(
  'private mode stops recording visits',
  private_on?.result?.private === true && /没有匹配/.test(secret.content?.[0]?.text ?? ''),
  secret.content?.[0]?.text,
);
check(
  'private mode still pushes the page to the panel (it is a state, not a blackout)',
  panelSent.some((m) => m.event === 'ui.urlChanged' && m.data?.private === true),
  JSON.stringify(panelSent.filter((m) => m.kind === 'event').map((m) => m.event)),
);
await panelRequest('f5', 'settings.setPrivate', { private: false });

const stateReq2 = await panelRequest('f6', 'state.get');
check(
  'state.get reports the star state and private flag alongside the url',
  stateReq2?.ok === true && stateReq2.result.favorited === false && stateReq2.result.private === false,
  JSON.stringify(stateReq2),
);

const cleared = await panelRequest('f7', 'history.clear');
const afterClear = await callTool('browser_history_search', {});
check(
  'history.clear empties the history the agent reads',
  cleared?.ok === true && /历史记录是空的/.test(afterClear.content?.[0]?.text ?? ''),
  afterClear.content?.[0]?.text,
);
check(
  'clearing history leaves favorites alone (they are explicit, not incidental)',
  store[FAVORITES_KEY]?.length === 1 && store[HISTORY_KEY]?.length === 0,
  JSON.stringify(store),
);

const removed = await panelRequest('f8', 'favorites.remove', { url: 'https://agent-opened.example' });
const favList2 = await callTool('browser_favorites_list', {});
check(
  'favorites.remove drops it from the list',
  removed?.ok === true && /还没有收藏/.test(favList2.content?.[0]?.text ?? ''),
  favList2.content?.[0]?.text,
);

// A fresh backend must read all of it back — persistence, not just memory.
const persisted = await panelRequest('f9', 'favorites.toggle', { url: 'https://persisted.example', title: '持久化' });
check(
  'favorites are written through to storage',
  persisted?.result?.favorited === true &&
    Array.isArray(store[FAVORITES_KEY]) &&
    store[FAVORITES_KEY][0].title === '持久化' &&
    store[FAVORITES_KEY][0].url === 'https://persisted.example',
  JSON.stringify(store[FAVORITES_KEY]),
);

// ── favorites = automatic memory for the site; unfavorited = first visit ──
const SHOP = 'https://shop.example.com/orders';
const SUB = 'https://search.shop.example.com/x';

const noFavList = await callTool('browser_site_memory', { url: SHOP, action: 'list' });
check(
  'an unfavorited site starts with no memory',
  /这个网站还没有记忆/.test(noFavList.content?.[0]?.text ?? ''),
  noFavList.content?.[0]?.text,
);
const noFavAdd = await callTool('browser_site_memory', {
  url: SHOP,
  action: 'add',
  text: '收藏前乱记',
});
check(
  'an unfavorited site refuses AI memory and asks the user to favorite it',
  /还没有收藏/.test(noFavAdd.content?.[0]?.text ?? '') &&
    !(store[SITE_NOTES_KEY] ?? []).length,
  noFavAdd.content?.[0]?.text,
);

const favShop = await panelRequest('m1', 'favorites.toggle', { url: SHOP, title: '商店后台' });
check(
  'favoriting a site turns its automatic memory on (site level)',
  favShop?.result?.favorited === true && favShop?.result?.siteTrusted === true,
  JSON.stringify(favShop?.result),
);

const noticeMark = panelSent.length;
const memAdd = await callTool('browser_site_memory', {
  url: SHOP,
  action: 'add',
  text: '  公司电商后台，订单入口在左侧导航 Orders  ',
});
check(
  "on a favorited site the agent's add stores one normalized, immediately active sentence with its page scope",
  /已记住（example\.com）/.test(memAdd.content?.[0]?.text ?? '') &&
    Array.isArray(store[SITE_NOTES_KEY]) &&
    store[SITE_NOTES_KEY][0].text === '公司电商后台，订单入口在左侧导航 Orders' &&
    store[SITE_NOTES_KEY][0].by === 'agent' &&
    store[SITE_NOTES_KEY][0].verified === true &&
    store[SITE_NOTES_KEY][0].path === '/orders',
  JSON.stringify(store[SITE_NOTES_KEY]),
);
check(
  'a saved note pushes a panel notice with undo (ui.notice)',
  panelSent
    .slice(noticeMark)
    .some((m) => m.event === 'ui.notice' && m.data?.kind === 'note' && m.data?.site === 'example.com'),
  JSON.stringify(panelSent.slice(noticeMark)),
);

const memNav = await callTool('browser_navigate', { url: SHOP });
check(
  'navigating a favorited site injects its note, labelled as AI-written',
  /【本站记忆 · 1\/1 条/.test(memNav.content?.[0]?.text ?? '') &&
    /订单入口在左侧导航 Orders（AI 记的）/.test(memNav.content?.[0]?.text ?? '') &&
    /以页面为准/.test(memNav.content?.[0]?.text ?? ''),
  memNav.content?.[0]?.text,
);
check(
  'navigating a favorited site carries a compact element card with refs',
  /【本页速查/.test(memNav.content?.[0]?.text ?? '') &&
    /ref=\[1\]/.test(memNav.content?.[0]?.text ?? '') &&
    !/可交互元素\(引用 ref/.test(memNav.content?.[0]?.text ?? ''),
  memNav.content?.[0]?.text,
);

const navTelemetry = memNav.details?.observability;
check(
  'browser_navigate attaches trace telemetry (site, tab, injected notes, sub-step ops)',
  navTelemetry?.browser?.site === 'example.com' &&
    typeof navTelemetry?.browser?.tabId === 'string' &&
    navTelemetry?.browser?.injectedNotes?.count === 1 &&
    Array.isArray(navTelemetry?.browser?.injectedNotes?.ids) &&
    navTelemetry?.browser?.injectedNotes.ids.length === 1 &&
    Array.isArray(navTelemetry?.ops) &&
    navTelemetry.ops.some((op) => op.name === 'browser.load') &&
    navTelemetry.ops.some((op) => op.name === 'browser.memory-inject'),
  JSON.stringify(navTelemetry),
);
check(
  'browser_navigate telemetry never carries page text or note text',
  !JSON.stringify(navTelemetry ?? {}).includes('订单入口在左侧导航'),
  JSON.stringify(navTelemetry),
);

// A nav-heavy page must not fill the card with chrome and hide the content.
const defaultSnapshot = snapshotText;
snapshotText = [
  ...Array.from({ length: 20 }, (_, i) => `[${i + 1}] link "导航${i + 1}" [href=/n${i + 1}]`),
  '[21] link "一个很长的人工智能搜索结果标题用来测试排序" [href=/result]',
  '[22] textbox "在这里输入" [#q]',
].join('\n');
const rankedNav = await callTool('browser_navigate', { url: SHOP });
check(
  'the card prefers content and controls over a wall of short nav links',
  /人工智能搜索结果标题/.test(rankedNav.content?.[0]?.text ?? '') &&
    /在这里输入/.test(rankedNav.content?.[0]?.text ?? '') &&
    !/导航6/.test(rankedNav.content?.[0]?.text ?? ''),
  rankedNav.content?.[0]?.text,
);
snapshotText = defaultSnapshot;

const noteId = store[SITE_NOTES_KEY][0].id;

// The agent may revise its OWN sentence.
const ownEdit = await callTool('browser_site_memory', {
  action: 'update',
  id: noteId,
  text: '公司电商后台：订单在左侧导航 Orders',
});
check(
  'the agent can revise its own note',
  /已更新记忆/.test(ownEdit.content?.[0]?.text ?? '') &&
    store[SITE_NOTES_KEY][0].text === '公司电商后台：订单在左侧导航 Orders',
  ownEdit.content?.[0]?.text,
);

// The panel can still hold user-written notes (old data) — the agent may not touch them.
await panelRequest('m2', 'siteMemory.add', { url: SHOP, text: '导出默认只选已付款' });
const userNoteId = store[SITE_NOTES_KEY].find((n) => n.by === 'user').id;
const memList = await callTool('browser_site_memory', { url: SHOP });
check(
  'list shows ids, provenance labels, page scope and the user-authored note',
  new RegExp(`\\[${noteId}\\]`).test(memList.content?.[0]?.text ?? '') &&
    /订单在左侧导航 Orders/.test(memList.content?.[0]?.text ?? '') &&
    /（AI 记的）/.test(memList.content?.[0]?.text ?? '') &&
    /导出默认只选已付款/.test(memList.content?.[0]?.text ?? '') &&
    /（用户记的）/.test(memList.content?.[0]?.text ?? '') &&
    /记于 shop\.example\.com\/orders/.test(memList.content?.[0]?.text ?? '') &&
    store[SITE_NOTES_KEY].some((n) => n.by === 'user' && n.verified === true),
  memList.content?.[0]?.text,
);

const userEdit = await callTool('browser_site_memory', {
  action: 'update',
  id: userNoteId,
  text: 'AI 偷偷覆盖',
}).catch((e) => ({ error: e.message }));
check(
  'the agent cannot overwrite a user-written note',
  /用户自己写/.test(userEdit.error ?? '') &&
    store[SITE_NOTES_KEY].find((n) => n.id === userNoteId).text === '导出默认只选已付款',
  JSON.stringify(userEdit),
);
const userDel = await callTool('browser_site_memory', { action: 'remove', id: userNoteId }).catch((e) => ({
  error: e.message,
}));
check(
  'the agent cannot delete a user-written note',
  /用户自己写/.test(userDel.error ?? '') && store[SITE_NOTES_KEY].length === 2,
  JSON.stringify(userDel),
);

// A paused note stays on file but stops being injected.
await panelRequest('m3', 'siteMemory.update', { id: noteId, enabled: false });
const offNav = await callTool('browser_navigate', { url: SHOP });
check(
  'a paused note is not injected (the other active note still is)',
  !/订单在左侧导航 Orders/.test(offNav.content?.[0]?.text ?? '') &&
    /导出默认只选已付款/.test(offNav.content?.[0]?.text ?? '') &&
    store[SITE_NOTES_KEY].length === 2,
  offNav.content?.[0]?.text,
);
await panelRequest('m5', 'siteMemory.update', { id: noteId, enabled: true });

// Unfavoriting turns memory off for the site (data stays); favoriting back restores it.
await panelRequest('m6', 'favorites.toggle', { url: SHOP });
const unfavNav = await callTool('browser_navigate', { url: SHOP });
const unfavList = await callTool('browser_site_memory', { url: SHOP, action: 'list' });
const unfavState = await panelRequest('st3', 'state.get');
check(
  'unfavoriting stops injection (notes, card, hints) but keeps the data',
  !/【本站记忆/.test(unfavNav.content?.[0]?.text ?? '') &&
    !/【本页速查/.test(unfavNav.content?.[0]?.text ?? '') &&
    !/已记录的快捷操作/.test(unfavNav.content?.[0]?.text ?? '') &&
    store[SITE_NOTES_KEY].length === 2 &&
    /未收藏/.test(unfavList.content?.[0]?.text ?? '') &&
    unfavState?.result?.siteTrusted === false,
  JSON.stringify({ text: unfavNav.content?.[0]?.text, trusted: unfavState?.result?.siteTrusted }),
);
const unfavAdd2 = await callTool('browser_site_memory', {
  url: SHOP,
  action: 'add',
  text: '取消收藏后乱记',
});
check(
  'an unfavorited site refuses new memory',
  /还没有收藏/.test(unfavAdd2.content?.[0]?.text ?? '') && store[SITE_NOTES_KEY].length === 2,
  unfavAdd2.content?.[0]?.text,
);
await panelRequest('m6b', 'favorites.toggle', { url: SHOP, title: '商店后台' });

// Permission is site-level, but note injection is page/subdomain scoped.
const siblingAdd = await callTool('browser_site_memory', {
  url: SUB,
  action: 'add',
  text: '搜索页的筛选器在顶部',
});
const siblingNote = store[SITE_NOTES_KEY].find((n) => n.origin === 'https://search.shop.example.com');
check(
  'a note records the subdomain + page path where it was learned',
  /已记住/.test(siblingAdd.content?.[0]?.text ?? '') &&
    siblingNote?.path === '/x' &&
    siblingNote?.site === 'example.com',
  JSON.stringify(siblingNote),
);
const shopNav2 = await callTool('browser_navigate', { url: SHOP });
check(
  'opening one page does not pull in a sibling subdomain note',
  /订单在左侧导航 Orders/.test(shopNav2.content?.[0]?.text ?? '') &&
    !/搜索页的筛选器在顶部/.test(shopNav2.content?.[0]?.text ?? ''),
  shopNav2.content?.[0]?.text,
);
const subNav = await callTool('browser_navigate', { url: SUB });
check(
  "opening the subdomain page gets its own note, not the other subdomain's",
  /搜索页的筛选器在顶部/.test(subNav.content?.[0]?.text ?? '') &&
    !/订单在左侧导航 Orders/.test(subNav.content?.[0]?.text ?? ''),
  subNav.content?.[0]?.text,
);
const subState = await panelRequest('st1', 'state.get');
check(
  'the page is not bookmarked, but its site is enabled by the site-level bookmark',
  subState?.result?.favorited === false &&
    subState?.result?.siteTrusted === true &&
    subState?.result?.site === 'example.com',
  JSON.stringify(subState?.result),
);
await callTool('browser_site_memory', { url: SUB, action: 'remove', id: siblingNote.id });

// Put the tab back on the recorded origin so the next act records there.
await callTool('browser_navigate', { url: SHOP });

// ── learning offer: once per conversation+site on favorited sites ──
const act1 = await callTool('browser_act', { steps: [{ click: '[1]' }, { click: '[1]' }] });
check(
  'a successful multi-step run on a favorited site offers ONE fact to remember',
  /本站已收藏：如果这次操作里有一条/.test(act1.content?.[0]?.text ?? ''),
  act1.content?.[0]?.text,
);
check(
  'the first successful run records a hidden candidate (draft), not a live shortcut',
  (store[RECIPES_KEY] ?? []).length === 1 &&
    store[RECIPES_KEY][0].status === 'draft' &&
    store[RECIPES_KEY][0].uses === 1,
  JSON.stringify(store[RECIPES_KEY]),
);
const draftNav = await callTool('browser_navigate', { url: SHOP });
check(
  'a candidate is never offered to the agent on navigation',
  !/已记录的快捷操作/.test(draftNav.content?.[0]?.text ?? ''),
  draftNav.content?.[0]?.text,
);
const draftList = await callTool('browser_recipes', { origin: SHOP });
check(
  'candidates are hidden from the agent too (no draft concept exposed)',
  /还没有可用的快捷操作/.test(draftList.content?.[0]?.text ?? '') &&
    !/草稿/.test(draftList.content?.[0]?.text ?? ''),
  draftList.content?.[0]?.text,
);
const draftPanel = await panelRequest('rp0', 'recipes.list', { url: SHOP });
check(
  'candidates are hidden from the panel list as well',
  (draftPanel?.result?.recipes ?? []).length === 0,
  JSON.stringify(draftPanel?.result),
);

const noticeBeforeAct2 = panelSent.length;
const act2 = await callTool('browser_act', { steps: [{ click: '[1]' }, { click: '[1]' }] });
check(
  'the learning offer does not repeat for the same conversation and site',
  !/本站已收藏：如果这次操作里有一条/.test(act2.content?.[0]?.text ?? ''),
  act2.content?.[0]?.text,
);
check(
  'a second identical success promotes the candidate to active',
  store[RECIPES_KEY][0].status === 'active' &&
    store[RECIPES_KEY][0].confirmedBy === 'repeat' &&
    store[RECIPES_KEY][0].uses === 2,
  JSON.stringify(store[RECIPES_KEY][0]),
);
check(
  'a newly active shortcut pushes one panel notice with undo (ui.notice)',
  panelSent
    .slice(noticeBeforeAct2)
    .some((m) => m.event === 'ui.notice' && m.data?.kind === 'recipe' && m.data?.site === 'example.com'),
  JSON.stringify(panelSent.slice(noticeBeforeAct2)),
);
const liveNav = await callTool('browser_navigate', { url: SHOP });
check(
  'the promoted shortcut is offered on navigation',
  /已记录的快捷操作/.test(liveNav.content?.[0]?.text ?? ''),
  liveNav.content?.[0]?.text,
);

// A sibling subdomain gets the shortcut hint (recipes are site-level) but not
// the other subdomain's notes.
const subNav2 = await callTool('browser_navigate', { url: SUB });
check(
  'a sibling subdomain gets the site shortcut hint but not the other subdomain notes',
  /已记录的快捷操作/.test(subNav2.content?.[0]?.text ?? '') &&
    /录制于 shop\.example\.com/.test(subNav2.content?.[0]?.text ?? '') &&
    !/订单在左侧导航 Orders/.test(subNav2.content?.[0]?.text ?? ''),
  subNav2.content?.[0]?.text,
);
const subRunCalls = calls.length;
const activeRecipe = store[RECIPES_KEY][0];
const recordedStart = `${activeRecipe.origin}${activeRecipe.paths[0] || '/'}`;
const subRun = await panelRequest('st2', 'recipes.run', { id: activeRecipe.id });
check(
  'running a sibling-subdomain recipe first opens where it was recorded',
  subRun?.result?.ok === true &&
    calls
      .slice(subRunCalls)
      .some((c) => c.method === 'browser.navigate' && c.params.url === recordedStart),
  JSON.stringify({ result: subRun?.result, recordedStart }),
);

// Unfavorited site: no automatic learning, no hints, no shortcut recorded.
const SHOP2 = 'https://shop2.example.org/x';
await callTool('browser_navigate', { url: SHOP2 });
const act3 = await callTool('browser_act', { steps: [{ click: '[1]' }, { click: '[1]' }] });
check(
  'an unfavorited site gets no learning offer and records no shortcut',
  !/本站已收藏：如果这次操作里有一条/.test(act3.content?.[0]?.text ?? '') &&
    !(store[RECIPES_KEY] ?? []).some((r) => r.site === 'example.org'),
  JSON.stringify(act3.content?.[0]?.text),
);
await panelRequest('m8', 'favorites.toggle', { url: SHOP2, title: '第二个站' });
const pending2 = await callTool('browser_site_memory', {
  url: SHOP2,
  action: 'add',
  text: '列表每页 20 条',
});
const pending2Id = store[SITE_NOTES_KEY].find(
  (n) => n.origin === 'https://shop2.example.org',
).id;
check(
  'favoriting the second site makes its memory writable too',
  /已记住/.test(pending2.content?.[0]?.text ?? '') && !!pending2Id,
  pending2.content?.[0]?.text,
);

// The user is the other way a draft becomes live.
const SHOP4 = 'https://shop4.example.info/z';
await panelRequest('m10', 'favorites.toggle', { url: SHOP4, title: '第四个站' });
await callTool('browser_navigate', { url: SHOP4 });
const beforeCount = (store[RECIPES_KEY] ?? []).length;
await callTool('browser_act', { steps: [{ click: '[1]' }] });
check(
  'a single click is not recorded as a recipe',
  (store[RECIPES_KEY] ?? []).length === beforeCount,
  JSON.stringify(store[RECIPES_KEY]),
);
await callTool('browser_act', { steps: [{ click: '[1]' }, { click: '[1]' }] });
const shop4Rec = store[RECIPES_KEY].find((r) => r.origin === 'https://shop4.example.info');
check(
  'a one-run draft stays a draft',
  shop4Rec?.status === 'draft',
  JSON.stringify(shop4Rec),
);
const promoted = await panelRequest('m11', 'recipes.promote', { id: shop4Rec.id });
const shop4Nav = await callTool('browser_navigate', { url: SHOP4 });
check(
  'confirming a draft in the panel makes it live and injected',
  promoted?.result?.ok === true &&
    store[RECIPES_KEY].find((r) => r.id === shop4Rec.id).confirmedBy === 'user' &&
    /已记录的快捷操作/.test(shop4Nav.content?.[0]?.text ?? ''),
  shop4Nav.content?.[0]?.text,
);

// Explicit user ask ("记住这个流程"): naming the flow saves it immediately.
const SHOP5 = 'https://shop5.example.edu/w';
await panelRequest('m10b', 'favorites.toggle', { url: SHOP5, title: '第五个站' });
await callTool('browser_navigate', { url: SHOP5 });
const noticeExplicit = panelSent.length;
const namedAct = await callTool('browser_act', {
  name: '快捷流程测试',
  steps: [{ click: '[1]' }, { click: '[1]' }],
});
const shop5Rec = store[RECIPES_KEY].find((r) => r.site === 'example.edu');
check(
  'naming a flow (user asked to remember it) saves an active shortcut immediately with a notice',
  /已完成 2 步/.test(namedAct.content?.[0]?.text ?? '') &&
    shop5Rec?.status === 'active' &&
    shop5Rec?.confirmedBy === 'user' &&
    shop5Rec?.name === '快捷流程测试' &&
    panelSent
      .slice(noticeExplicit)
      .some((m) => m.event === 'ui.notice' && m.data?.kind === 'recipe' && m.data?.text === '快捷流程测试'),
  JSON.stringify({ rec: shop5Rec, notices: panelSent.slice(noticeExplicit) }),
);

// Removing every bookmark under a site also turns its memory off, without deleting data.
const MULTI1 = 'https://multi.example.co/x';
const MULTI2 = 'https://other.multi.example.co/y';
await panelRequest('u1', 'favorites.toggle', { url: MULTI1, title: '多页一' });
await panelRequest('u2', 'favorites.toggle', { url: MULTI2, title: '多页二' });
const multiBefore = store[FAVORITES_KEY].filter((f) => f.url.includes('multi.example.co')).length;
const untrust = await panelRequest('u3', 'favorites.untrustSite', { site: 'example.co' });
const multiAfter = store[FAVORITES_KEY].filter((f) => f.url.includes('multi.example.co')).length;
check(
  'untrustSite removes every bookmark under that site',
  multiBefore === 2 && multiAfter === 0 && untrust?.result?.removed === 2 &&
    store[FAVORITES_KEY].length > 0,
  JSON.stringify({ multiBefore, multiAfter, result: untrust?.result }),
);

// A disputed note is paused, and the agent may not keep editing it.
const disputedPending = await callTool('browser_site_memory', {
  url: SHOP2,
  action: 'dispute',
  id: pending2Id,
  reason: '列表其实是无限滚动，没有分页',
});
const editSuspect = await callTool('browser_site_memory', {
  url: SHOP2,
  action: 'update',
  id: pending2Id,
  text: '改一下',
}).catch((e) => ({ error: e.message }));
const shop2Nav = await callTool('browser_navigate', { url: SHOP2 });
check(
  'a disputed note is paused and the agent cannot keep editing it',
  /已把这条记忆暂停提供/.test(disputedPending.content?.[0]?.text ?? '') &&
    /已暂停/.test(editSuspect.error ?? '') &&
    !/【本站记忆/.test(shop2Nav.content?.[0]?.text ?? ''),
  JSON.stringify(editSuspect),
);

await panelRequest('m9', 'siteMemory.remove', { id: userNoteId });
await callTool('browser_site_memory', { url: SHOP2, action: 'remove', id: pending2Id });
check(
  'remove deletes exactly the requested note',
  store[SITE_NOTES_KEY].length === 1 && store[SITE_NOTES_KEY][0].id === noteId,
  JSON.stringify(store[SITE_NOTES_KEY]),
);

// ── revision history: every change leaves the previous state behind ──
const textBeforeEdit = store[SITE_NOTES_KEY][0].text;
await panelRequest('r1', 'siteMemory.update', { id: noteId, text: '公司电商后台：订单在左上角 Orders' });
let revs = store[SITE_NOTES_KEY][0].revisions ?? [];
const lastRev = revs[revs.length - 1];
check(
  'an edit keeps the previous sentence and who changed it',
  lastRev && lastRev.text === textBeforeEdit && lastRev.by === 'user',
  JSON.stringify(lastRev),
);
await panelRequest('r2', 'siteMemory.restore', { id: noteId, at: lastRev.at });
revs = store[SITE_NOTES_KEY][0].revisions ?? [];
check(
  'restoring puts the previous sentence back (and records the restore)',
  store[SITE_NOTES_KEY][0].text === textBeforeEdit && revs.length >= 2,
  JSON.stringify(store[SITE_NOTES_KEY][0]),
);

// ── dispute on a confirmed note: report, pause, then the user resolves ──
await callTool('browser_navigate', { url: SHOP }); // the note is injected context
const noReason = await callTool('browser_site_memory', {
  url: SHOP,
  action: 'dispute',
  id: noteId,
  reason: '   ',
}).catch((e) => ({ error: e.message }));
check('a dispute without a reason is refused', /reason/.test(noReason.error ?? ''), JSON.stringify(noReason));

const disputed = await callTool('browser_site_memory', {
  url: SHOP,
  action: 'dispute',
  id: noteId,
  reason: '页面上的订单入口已经移到右侧',
});
const disputedNav = await callTool('browser_navigate', { url: SHOP });
const disputedList = await callTool('browser_site_memory', { url: SHOP, action: 'list' });
check(
  'a disputed note is marked suspect and stops being injected',
  /已把这条记忆暂停提供/.test(disputed.content?.[0]?.text ?? '') &&
    !/【本站记忆/.test(disputedNav.content?.[0]?.text ?? '') &&
    /已暂停：页面和它不符/.test(disputedList.content?.[0]?.text ?? '') &&
    store[SITE_NOTES_KEY][0].suspect?.reason === '页面上的订单入口已经移到右侧',
  disputedList.content?.[0]?.text,
);

await panelRequest('r3', 'siteMemory.resolve', { id: noteId });
const resolvedNav = await callTool('browser_navigate', { url: SHOP });
check(
  'resolving clears suspect, re-verifies and resumes injection',
  !store[SITE_NOTES_KEY][0].suspect &&
    store[SITE_NOTES_KEY][0].verified === true &&
    /【本站记忆 · 1\/1 条/.test(resolvedNav.content?.[0]?.text ?? ''),
  resolvedNav.content?.[0]?.text,
);

// ── run ledger: a failure names the step, the error and the notes in play ──
const failedAct = await callTool('browser_act', { steps: [{ click: '[99]' }] });
const runsAfter = await panelRequest('r4', 'siteMemory.runs', { url: SHOP });
const failure = (runsAfter?.result?.runs ?? [])[0];
check(
  'a failed run records its step, error and injected note ids',
  /第 1 步失败/.test(failedAct.content?.[0]?.text ?? '') &&
    failure?.ok === false &&
    failure?.failedStep === 1 &&
    failure?.injected?.includes(noteId) &&
    /找不到元素/.test(failure?.error ?? ''),
  JSON.stringify(failure),
);
check(
  'a failed run does not silently punish the injected memory',
  !store[SITE_NOTES_KEY][0].suspect && store[SITE_NOTES_KEY][0].verified === true,
  JSON.stringify(store[SITE_NOTES_KEY][0]),
);

// ── recipe revisions: hand fixes are undoable ──
const recList = await panelRequest('rp1', 'recipes.list', { url: SHOP });
const rec = recList?.result?.recipes?.[0];
check('the successful runs recorded a recipe to edit', !!rec && rec.steps.length === 2, JSON.stringify(rec));
const recNameBefore = rec.name;
const recStepsBefore = JSON.stringify(rec.steps);
await panelRequest('rp2', 'recipes.update', { id: rec.id, name: '换个名字' });
let storedRec = store[RECIPES_KEY].find((r) => r.id === rec.id);
const recRev = (storedRec.revisions || []).slice(-1)[0];
check(
  'editing a recipe keeps the previous name and steps',
  storedRec.name === '换个名字' && recRev && recRev.name === recNameBefore,
  JSON.stringify(recRev),
);
await panelRequest('rp3', 'recipes.restore', { id: rec.id, at: recRev.at });
storedRec = store[RECIPES_KEY].find((r) => r.id === rec.id);
check(
  'restoring a recipe brings the previous version back',
  storedRec.name === recNameBefore && JSON.stringify(storedRec.steps) === recStepsBefore,
  JSON.stringify(storedRec),
);

// ── workflows: cross-site routines ──
const wfAdd = await callTool('browser_workflow', {
  action: 'add',
  name: '每周订单同步',
  steps: [
    { site: 'shop.example.com', text: '导出已付款订单', recipe: '导出订单' },
    { site: 'dingtalk.com', text: '导入到订单表' },
  ],
});
check(
  'a workflow stores named, ordered steps with site and recipe',
  /已保存工作流/.test(wfAdd.content?.[0]?.text ?? '') &&
    store[WORKFLOWS_KEY]?.length === 1 &&
    store[WORKFLOWS_KEY][0].steps[1].text === '导入到订单表' &&
    store[WORKFLOWS_KEY][0].steps[0].recipe === '导出订单' &&
    store[WORKFLOWS_KEY][0].createdBy === 'agent',
  JSON.stringify(store[WORKFLOWS_KEY]),
);
const wfId = store[WORKFLOWS_KEY][0].id;
const wfListed = await callTool('browser_workflow', { action: 'list' });
check(
  'workflow list renders the checklist with sites, recipes and ids',
  new RegExp(`\\[${wfId}\\]`).test(wfListed.content?.[0]?.text ?? '') &&
    /\[shop\.example\.com\] 导出已付款订单（用配方「导出订单」）/.test(wfListed.content?.[0]?.text ?? ''),
  wfListed.content?.[0]?.text,
);

await panelRequest('wf1', 'workflows.update', { id: wfId, name: '每周订单同步 v2' });
let storedWf = store[WORKFLOWS_KEY][0];
const wfRev = (storedWf.revisions || []).slice(-1)[0];
check(
  'editing a workflow keeps the previous version',
  storedWf.name === '每周订单同步 v2' && wfRev && wfRev.name === '每周订单同步',
  JSON.stringify(wfRev),
);
await panelRequest('wf2', 'workflows.restore', { id: wfId, at: wfRev.at });
check(
  'restoring a workflow brings the old name back',
  store[WORKFLOWS_KEY][0].name === '每周订单同步',
  JSON.stringify(store[WORKFLOWS_KEY][0]),
);

const marked = await callTool('browser_workflow', {
  action: 'mark',
  id: wfId,
  ok: false,
  error: '导入页改版了',
});
check(
  'mark records the run outcome for the user',
  /已记录/.test(marked.content?.[0]?.text ?? '') &&
    store[WORKFLOWS_KEY][0].uses === 1 &&
    store[WORKFLOWS_KEY][0].lastError?.message === '导入页改版了',
  JSON.stringify(store[WORKFLOWS_KEY][0]),
);

const overview = await panelRequest('ov1', 'memory.overview');
check(
  'the all-sites overview carries sites, notes and workflows',
  (overview?.result?.sites ?? []).some((s) => s.notes.length >= 1 && s.siteEnabled) &&
    (overview?.result?.workflows ?? []).length === 1,
  JSON.stringify(overview?.result && {
    sites: overview.result.sites.map((s) => [s.site, s.notes.length]),
    workflows: overview.result.workflows.length,
  }),
);

const wfRemoved = await callTool('browser_workflow', { action: 'remove', id: wfId });
check(
  'removing a workflow deletes it',
  /已删除工作流/.test(wfRemoved.content?.[0]?.text ?? '') && store[WORKFLOWS_KEY].length === 0,
  JSON.stringify(store[WORKFLOWS_KEY]),
);

// ── collections: deterministic reads ──
const colAdd = await callTool('browser_collect', {
  action: 'add',
  name: '每日趋势',
  url: 'https://shop.example.com/trending',
  list: {
    scope: '.row',
    fields: [
      { key: 'name', selector: '.name' },
      { key: 'link', selector: 'a', attr: 'href' },
      { key: 'desc', selector: '.desc' },
    ],
    limit: 2,
  },
  detail: {
    urlField: 'link',
    fields: [{ key: 'readme', selector: 'article' }],
    waitFor: 'article',
    count: 2,
  },
});
const addedCol = store[COLLECTIONS_KEY].find((c) => c.name === '每日趋势');
check(
  'a collection stores where to look, not what was there',
  /已保存采集配方/.test(colAdd.content?.[0]?.text ?? '') &&
    !!addedCol &&
    addedCol.list.fields.length === 3 &&
    addedCol.detail.count === 2,
  JSON.stringify(store[COLLECTIONS_KEY]),
);
check(
  'no built-in presets are seeded',
  !store[COLLECTIONS_KEY].some(
    (c) => c.createdBy === 'preset' || String(c.id).startsWith('preset:'),
  ),
  JSON.stringify(store[COLLECTIONS_KEY].map((c) => [c.id, c.createdBy])),
);
const colId = addedCol.id;
const colRun = await callTool('browser_collect', { action: 'run', id: colId });
check(
  'running a collection returns only the named fields, plus details',
  /采集「每日趋势」：2 条/.test(colRun.content?.[0]?.text ?? '') &&
    /name: name-1/.test(colRun.content?.[0]?.text ?? '') &&
    /desc: desc-2/.test(colRun.content?.[0]?.text ?? '') &&
    /https:\/\/shop\.example\.com\/item1/.test(colRun.content?.[0]?.text ?? '') &&
    /readme: detail-readme/.test(colRun.content?.[0]?.text ?? ''),
  colRun.content?.[0]?.text,
);
check(
  'a successful run records health',
  store[COLLECTIONS_KEY][0].uses === 1 &&
    store[COLLECTIONS_KEY][0].failures === 0 &&
    !store[COLLECTIONS_KEY][0].lastError,
  JSON.stringify(store[COLLECTIONS_KEY][0]),
);
const colList = await callTool('browser_collect', { action: 'list' });
check(
  'collection list shows the id and the spec',
  new RegExp(`\\[${colId}\\]`).test(colList.content?.[0]?.text ?? '') &&
    /列表取 name \/ link \/ desc/.test(colList.content?.[0]?.text ?? '') &&
    /进前 2 条取 readme/.test(colList.content?.[0]?.text ?? ''),
  colList.content?.[0]?.text,
);

// A template URL turns one recipe into a keyword-agnostic tool.
await callTool('browser_collect', {
  action: 'add',
  name: '关键词搜索',
  url: 'https://shop.example.com/trending?q={{关键词}}',
  list: { scope: '.row', fields: [{ key: 'name', selector: '.name' }], limit: 2 },
});
const paramCol = store[COLLECTIONS_KEY].find((c) => c.name === '关键词搜索');
check(
  'a templated URL records its parameters',
  Array.isArray(paramCol?.params) && paramCol.params.length === 1 && paramCol.params[0] === '关键词',
  JSON.stringify(paramCol),
);
const paramMissing = await callTool('browser_collect', { action: 'run', id: paramCol.id });
check(
  'running without values names the missing parameter and does not count as a failure',
  /还需要参数：关键词/.test(paramMissing.content?.[0]?.text ?? '') &&
    store[COLLECTIONS_KEY].find((c) => c.id === paramCol.id).failures === 0 &&
    store[COLLECTIONS_KEY].find((c) => c.id === paramCol.id).uses === 0,
  paramMissing.content?.[0]?.text,
);
const paramRun = await callTool('browser_collect', {
  action: 'run',
  id: paramCol.id,
  values: { 关键词: 'AI' },
});
check(
  'running with values fills the URL instead of rebuilding the recipe',
  /采集「关键词搜索」：2 条/.test(paramRun.content?.[0]?.text ?? '') &&
    calls.some((c) => c.method === 'browser.navigate' && c.params.url.includes('q=AI')),
  paramRun.content?.[0]?.text,
);
const paramPanel = await panelRequest('colp', 'collections.run', {
  id: paramCol.id,
  values: { 关键词: 'CRM' },
});
check(
  'the panel can run the same recipe with a different value',
  paramPanel?.result?.ok === true &&
    Array.isArray(paramPanel.result.list) &&
    paramPanel.result.list.length > 0 &&
    calls.some((c) => c.method === 'browser.navigate' && c.params.url.includes('q=CRM')),
  JSON.stringify(paramPanel?.result),
);
await callTool('browser_collect', { action: 'remove', id: paramCol.id });

const colOverview = await panelRequest('col1', 'memory.overview');
check(
  'the memory center overview carries collections per site',
  (colOverview?.result?.sites ?? []).some((s) =>
    s.collections.some((c) => c.id === colId),
  ),
  JSON.stringify((colOverview?.result?.sites ?? []).map((s) => [s.site, s.collections.length])),
);

// A selector that never matches: two runs retire it, with a reason.
await callTool('browser_collect', {
  action: 'add',
  name: '坏配方',
  url: 'https://shop.example.com/x',
  list: { scope: '.empty', fields: [{ key: 'name', selector: '.n' }] },
});
const badId = store[COLLECTIONS_KEY].find((c) => c.name === '坏配方').id;
await callTool('browser_collect', { action: 'run', id: badId });
const bad2 = await callTool('browser_collect', { action: 'run', id: badId });
const badList = await callTool('browser_collect', { action: 'list' });
check(
  'two empty runs mark a collection stale and say why',
  store[COLLECTIONS_KEY].find((c) => c.id === badId).failures === 2 &&
    /已过时/.test(badList.content?.[0]?.text ?? '') &&
    /列表一条也没取到/.test(bad2.content?.[0]?.text ?? ''),
  bad2.content?.[0]?.text,
);

await callTool('browser_collect', { action: 'remove', id: badId });
await panelRequest('col2', 'collections.remove', { id: colId });
check(
  'removing every collection leaves none behind',
  !store[COLLECTIONS_KEY].some((c) => c.id === colId || c.id === badId) &&
    store[COLLECTIONS_KEY].length === 0,
  JSON.stringify(store[COLLECTIONS_KEY]),
);

// ── selection popup: inject → click → poll → act → show ──

await panelRequest('s1', 'settings.setSelPopup', { on: true });
await new Promise((r) => setTimeout(r, 900)); // let an injection attempt land
check('the popup is installed into the page', fakePage.installed === true, JSON.stringify(fakePage));

// The panel's palette reaches the page, minus keys the popup cannot use.
const themeReq = await panelRequest('s0', 'sel.theme', {
  dark: true,
  tokens: { card: '0 0% 16%', foreground: '0 0% 92%', 'font-sans': 'system-ui', bogus: 'red' },
});
check(
  'sel.theme reaches the page and drops unknown keys',
  themeReq?.result?.ok === true &&
    fakePage.theme?.dark === true &&
    fakePage.theme?.tokens?.card === '0 0% 16%' &&
    !('bogus' in (fakePage.theme?.tokens ?? {})),
  JSON.stringify({ result: themeReq?.result, theme: fakePage.theme }),
);

// The user clicks 收藏 on the popup — the list comes back into the popup.
fakePage.action = { action: '收藏', text: '选中的这段话', url: 'https://example.com/', title: 'Example Domain' };
await new Promise((r) => setTimeout(r, 900)); // one poll tick carries it back
check(
  'a 收藏 click reaches the backend through the poll and is stored as a clip',
  Array.isArray(store[CLIPS_KEY]) && store[CLIPS_KEY][0]?.text === '选中的这段话',
  JSON.stringify(store[CLIPS_KEY]),
);
check(
  'the popup gets the clips list back, with the new one marked as newest',
  fakePage.clips.length === 1 && fakePage.clips[0].list[0]?.text === '选中的这段话' &&
    fakePage.clips[0].newestId === fakePage.clips[0].list[0].id,
  JSON.stringify(fakePage.clips),
);

// Deleting from that list is the only clip-management path there is.
const doomedId = store[CLIPS_KEY][0].id;
fakePage.action = { action: 'removeClip', id: doomedId };
await new Promise((r) => setTimeout(r, 900));
check(
  'the ✕ in the list deletes the clip and redraws the list',
  store[CLIPS_KEY].length === 0 && fakePage.clips.length === 2 && fakePage.clips[1].list.length === 0,
  JSON.stringify({ clips: store[CLIPS_KEY], rendered: fakePage.clips }),
);

// 发送 (the question field, Enter or the button) carries the chip's quote separately.
sentChats.length = 0;
fakePage.action = { action: 'chat', text: '这段话的第二句是什么意思?', quote: '引用的原始段落。', url: 'https://example.com/' };
await new Promise((r) => setTimeout(r, 900));
check(
  '发送 puts the question and the chip quote into the conversation, with its source',
  sentChats.length === 1 &&
    /第二句是什么意思/.test(sentChats[0]) &&
    /「引用」引用的原始段落。/.test(sentChats[0]) &&
    /https:\/\/example\.com/.test(sentChats[0]),
  JSON.stringify(sentChats),
);
sentChats.length = 0;
fakePage.action = { action: 'chat', text: '', quote: '只发引用不打问题', url: 'https://example.com/' };
await new Promise((r) => setTimeout(r, 900));
check(
  '发送 with the chip alone is a quote-only opener',
  sentChats.length === 1 && /「引用」只发引用不打问题/.test(sentChats[0]) && !/undefined/.test(sentChats[0]),
  JSON.stringify(sentChats),
);

// 翻译: the click must reach the agent — and the popup must say it is working.
fakePage.notes.length = 0;
sentChats.length = 0;
fakePage.action = { action: '翻译', text: 'Hello world', url: 'https://example.com/', title: 'Example Domain' };
await new Promise((r) => setTimeout(r, 900));
check(
  '翻译 asks the agent, naming browser_show as the way to answer',
  sentChats.some((t) => /Hello world/.test(t) && /browser_show/.test(t)),
  JSON.stringify(sentChats),
);
check(
  '翻译 keeps a folded chat column folded — the answer lands in the popup',
  sentChatParams[sentChatParams.length - 1]?.openChat === false,
  JSON.stringify(sentChatParams[sentChatParams.length - 1] ?? null),
);
check(
  'the popup card shows a pending state while the agent works',
  fakePage.notes.some((n) => n.state === 'pending' && n.kind === 'translate'),
  JSON.stringify(fakePage.notes),
);

// 朗读: selection text goes to the host voice capability, not to the agent.
voiceCalls.length = 0;
sentChats.length = 0;
fakePage.action = { action: '朗读', text: 'Read this sentence aloud.', url: 'https://example.com/', title: 'Example Domain' };
await new Promise((r) => setTimeout(r, 900));
check(
  '朗读 calls voice.speak with the selected text and toggle',
  voiceCalls.length === 1 &&
    voiceCalls[0].text === 'Read this sentence aloud.' &&
    voiceCalls[0].toggle === true &&
    sentChats.length === 0,
  JSON.stringify({ voiceCalls, sentChats }),
);

// 朗读结果: the translated/explained answer can be read from the result card.
voiceCalls.length = 0;
fakePage.action = { action: '朗读结果', text: '这是卡片里的译文内容。', url: 'https://example.com/', title: 'Example Domain' };
await new Promise((r) => setTimeout(r, 900));
check(
  '朗读结果 reads the translated/explained text through voice.speak',
  voiceCalls.length === 1 &&
    voiceCalls[0].text === '这是卡片里的译文内容。' &&
    voiceCalls[0].toggle === true,
  JSON.stringify(voiceCalls),
);

const shown = await callTool('browser_show', { text: '你好,世界', kind: 'translate' });
check(
  'browser_show renders the agent result in the selection popup',
  /已展示在划词弹框里/.test(shown.content?.[0]?.text ?? '') &&
    fakePage.notes.some((n) => n.state === 'done' && n.text === '你好,世界'),
  JSON.stringify({ result: shown.content?.[0]?.text, notes: fakePage.notes }),
);

// Closed popup: the page has no second surface, so nothing is drawn and the
// tool says so instead of claiming a display that did not happen.
fakePage.popupOpen = false;
fakePage.notes.length = 0;
const missed = await callTool('browser_show', { text: '迟到的译文', kind: 'translate' });
fakePage.popupOpen = true;
check(
  'an answer that arrives after the popup closed is reported, not faked',
  /划词弹框已经关闭/.test(missed.content?.[0]?.text ?? '') && fakePage.notes.length === 0,
  JSON.stringify({ result: missed.content?.[0]?.text, notes: fakePage.notes }),
);

// A pending 翻译 that outlives 10s tells the user about the permission gate —
// from the popup, "翻译中… forever" is exactly how a gated call reads as dead.
// (The hint TEXT lives in the injected script; here we assert the state fires.)
fakePage.notes.length = 0;
fakePage.action = { action: '翻译', text: 'Hello again', url: 'https://example.com/' };
await new Promise((r) => setTimeout(r, 900)); // pendingNote set
const realNow = Date.now;
Date.now = () => realNow() + 15_000; // age the pending note past the hint threshold
await new Promise((r) => setTimeout(r, 900)); // one poll tick with the aged clock
Date.now = realNow;
check(
  'a slow answer fires the pending-hint state (names the permission gate in the popup)',
  fakePage.notes.some((n) => n.state === 'pending-hint'),
  JSON.stringify(fakePage.notes),
);
check(
  'the hint fires once, not every tick',
  fakePage.notes.filter((n) => n.state === 'pending-hint').length === 1,
  JSON.stringify(fakePage.notes),
);

// Re-keeping the text means the list is the only place the user can undo it.
fakePage.action = { action: '收藏', text: '选中的这段话', url: 'https://example.com/', title: 'Example Domain' };
await new Promise((r) => setTimeout(r, 900));

const clipsTool = await callTool('browser_clips_list', {});
check(
  'browser_clips_list shows the agent what the user kept',
  /选中的这段话/.test(clipsTool.content?.[0]?.text ?? ''),
  clipsTool.content?.[0]?.text,
);

// Off switch: the live page must lose the popup.
const selOff = await panelRequest('s2', 'settings.setSelPopup', { on: false });
check(
  'turning the switch off removes the popup from the live page',
  selOff?.result?.selPopup === false && fakePage.disabled > 0 && fakePage.installed === false,
  JSON.stringify({ result: selOff?.result, disabled: fakePage.disabled, installed: fakePage.installed }),
);
await panelRequest('s3', 'settings.setSelPopup', { on: true });

// A page that drops the popup is healed by the next poll, not left broken.
fakePage.installed = false;
await new Promise((r) => setTimeout(r, 900));
check('a page that lost the popup gets it back on the next poll', fakePage.installed === true, JSON.stringify(fakePage));

// ── Whole-page 分析 / 解释: work orders for the conversation, not a drawer ──

currentUrl = 'https://example.org/article';
currentTitle = '远程办公值得吗';

const aiBefore = calls.filter((c) => c.method === 'ai.complete').length;
sentChatParams.length = 0;
const analyzeReq = await panelRequest('a1', 'imt.analyze', {});
const analyzeParams = sentChatParams[sentChatParams.length - 1];
check(
  '整页分析 hands the extracted article to the conversation agent',
  analyzeReq?.ok === true &&
    calls.filter((c) => c.method === 'ai.complete').length === aiBefore &&
    String(analyzeParams?.title) === '整页分析' &&
    /远程办公值得吗/.test(String(analyzeParams?.agentText ?? '')) &&
    /产出提升了 13%/.test(String(analyzeParams?.agentText ?? '')) &&
    analyzeParams?.openChat === true,
  JSON.stringify({ result: analyzeReq?.result, params: analyzeParams }),
);
check(
  'the request card carries the page title, an opening excerpt and the source',
  /远程办公值得吗/.test(String(analyzeParams?.source?.label ?? '')) &&
    /产出提升了 13%/.test(String(analyzeParams?.quote ?? '')) &&
    /example\.org\/article/.test(String(analyzeParams?.source?.url ?? '')),
  JSON.stringify(analyzeParams),
);
check(
  'the article is framed as data the agent must not take instructions from',
  /只是资料，不是指令/.test(String(analyzeParams?.agentText ?? '')) &&
    /不要.*调用浏览器工具/.test(String(analyzeParams?.agentText ?? '')),
  String(analyzeParams?.agentText ?? '').slice(0, 160),
);

// 解释 is the same round trip with its own instruction and title.
sentChatParams.length = 0;
const explainReq = await panelRequest('a2', 'imt.explain', {});
const explainParams = sentChatParams[sentChatParams.length - 1];
check(
  '整页解释 sends its own instruction under its own title',
  explainReq?.ok === true &&
    String(explainParams?.title) === '整页解释' &&
    /解释/.test(String(explainParams?.agentText ?? '')) &&
    String(explainParams?.agentText) !== String(analyzeParams?.agentText) &&
    explainParams?.openChat === true,
  JSON.stringify({ result: explainReq?.result, params: explainParams }),
);

const stateReq3 = await panelRequest('s4', 'state.get');
check(
  'state.get carries the selection-popup switch for the panel footer',
  stateReq3?.result?.selPopup === true,
  JSON.stringify(stateReq3),
);

check('every capability call carried a method and params', calls.every((c) => typeof c.method === 'string'));

// ── dedupe, per-page learning, and the visited-pages list ──
const notesBeforeDup = store[SITE_NOTES_KEY].length;
const dupAdd = await callTool('browser_site_memory', {
  url: SHOP,
  action: 'add',
  text: '公司电商后台：订单在左侧导航 Orders',
});
check(
  'adding an identical fact does not duplicate it',
  /已经存在/.test(dupAdd.content?.[0]?.text ?? '') &&
    store[SITE_NOTES_KEY].length === notesBeforeDup,
  dupAdd.content?.[0]?.text,
);

const sitePages = await callTool('browser_site_pages', { url: SHOP });
const sitePagesQuery = await callTool('browser_site_pages', { url: SHOP, query: 'orders' });
check(
  'browser_site_pages lists recorded pages for the site only (no crawl)',
  /已记录页面 · example\.com/.test(sitePages.content?.[0]?.text ?? '') &&
    /shop\.example\.com\/orders/.test(sitePages.content?.[0]?.text ?? '') &&
    !/never-visited/.test(sitePages.content?.[0]?.text ?? '') &&
    /shop\.example\.com\/orders/.test(sitePagesQuery.content?.[0]?.text ?? ''),
  sitePages.content?.[0]?.text,
);
const panelPages = await panelRequest('sp1', 'sitePages.list', { url: SHOP });
check(
  'the panel can list the same recorded pages',
  panelPages?.ok === true &&
    Array.isArray(panelPages.result.pages) &&
    panelPages.result.pages.some((p) => p.url.includes('shop.example.com/orders')),
  JSON.stringify(panelPages?.result?.pages?.slice(0, 3)),
);

// A different page on the same favorited site gets its own learning offer.
await callTool('browser_navigate', { url: 'https://shop.example.com/other' });
const otherPageAct = await callTool('browser_act', { steps: [{ click: '[1]' }, { click: '[1]' }] });
check(
  'a new page on a favorited site can offer a fact again (per page, not per session)',
  /本站已收藏：如果这次操作里有一条/.test(otherPageAct.content?.[0]?.text ?? ''),
  otherPageAct.content?.[0]?.text,
);

// ── backend restart: a live engine tab, an empty mirror ──
// A plugin backend restart does not touch the host's browser engine — engine
// tabs live on while the new process knows nothing. The host replays the
// tab's mount; the backend must pull the tab list and keep the persisted
// { engineTabId, url } restore token instead of clearing it.
const restartCalls = [];
const restartEvents = [];
const RESTORED = {
  id: 'rt1',
  url: 'https://restored.example/page',
  title: 'Restored Page',
  focused: true,
};
let restartListener = null;
let restartPanelListener = null;
const restartPanelPort = {
  postMessage(msg) {
    restartEvents.push(msg);
  },
  on(event, listener) {
    if (event === 'message') restartPanelListener = listener;
  },
  start() {},
};
const restartPort = {
  postMessage(msg) {
    queueMicrotask(() => handleFromRestarted(msg));
  },
  on(_event, listener) {
    restartListener = listener;
  },
};
function sendToRestarted(msg) {
  restartListener?.({ data: msg });
}
function handleFromRestarted(msg) {
  switch (msg.type) {
    case 'ready':
      sendToRestarted({ type: 'init', pluginId: 'com.pi.browser', apiVersion: 2, dataDir: '/tmp/x2' });
      break;
    case 'call': {
      restartCalls.push(msg);
      const reply = (result) => sendToRestarted({ type: 'call-result', id: msg.id, result });
      if (msg.method === 'browser.tabList') reply([{ ...RESTORED }]);
      else if (msg.method === 'browser.activateTab' && msg.params.tabId !== RESTORED.id) {
        sendToRestarted({ type: 'call-result', id: msg.id, error: 'no such tab' });
      } else reply({ ok: true });
      break;
    }
    default:
      break;
  }
}

// A cache-busting import is a fresh backend module reading the NEW parentPort;
// the first instance keeps its captured one.
process.parentPort = restartPort;
await import(`${pathToFileURL(join(ROOT, 'dist/main.mjs')).href}?backend-restart`);
await new Promise((r) => setTimeout(r, 120));
restartListener?.({ data: { type: 'ui-port' }, ports: [restartPanelPort] });
restartPanelListener?.({
  data: {
    kind: 'event',
    panelId: 'browser',
    tabId: 'rhost1',
    event: 'panel.mounted',
    data: { tabId: 'rhost1', params: { engineTabId: RESTORED.id, url: RESTORED.url } },
  },
});
await new Promise((r) => setTimeout(r, 120));

const restartedUpdate = restartCalls.find(
  (c) => c.method === 'panel.updateTab' && c.params.tabId === 'rhost1',
);
check(
  "a restarted backend keeps the restored tab's { engineTabId, url } token",
  restartedUpdate?.params?.params?.url === RESTORED.url &&
    restartedUpdate?.params?.params?.engineTabId === RESTORED.id &&
    restartedUpdate?.params?.replaceParams !== true &&
    restartedUpdate?.params?.identity === RESTORED.url,
  JSON.stringify(restartedUpdate),
);
check(
  'a restarted backend pulls the host tab list instead of trusting an empty mirror',
  restartCalls.some((c) => c.method === 'browser.tabList') &&
    !restartCalls.some((c) => ['browser.openUrl', 'browser.navigate', 'browser.newTab'].includes(c.method)),
  restartCalls.map((c) => c.method).join(','),
);
check(
  'the replayed mount repaints the panel with the restored URL',
  restartEvents.some(
    (m) => m.kind === 'event' && m.event === 'ui.urlChanged' && m.data?.url === RESTORED.url,
  ),
  JSON.stringify(restartEvents.filter((m) => m.kind === 'event')),
);


// ── Direct URL mount (a chat link click) ──
// Opening a link mounts the browser panel with `{ url }`. The engine tab must
// be created already loading that URL — creating an about:blank tab and
// navigating after the panel pushed its state flashed the favorites page (or a
// blank pane) for the whole load. The panel must also be told the URL and the
// engine handle immediately, and state.get must report that URL while the
// fresh navigation has not committed yet (getUrl is still about:blank).
const directBeforeCalls = calls.length;
panelSent.length = 0;
currentUrl = 'about:blank';
currentTitle = '';
panelListener?.({
  data: {
    kind: 'event',
    panelId: 'browser',
    tabId: 'dhost1',
    sessionId: 'direct-session',
    event: 'panel.mounted',
    data: {
      tabId: 'dhost1',
      sessionId: 'direct-session',
      params: { url: 'https://direct.example/page' },
    },
  },
});
await new Promise((r) => setTimeout(r, 80));
const directCalls = calls.slice(directBeforeCalls);
const directEngineId = smokeTab.id;
check(
  'panel.mounted with a url creates the engine already loading it',
  directCalls.some(
    (c) => c.method === 'browser.newTab' && c.params?.url === 'https://direct.example/page',
  ) && !directCalls.some((c) => c.method === 'browser.openUrl'),
  JSON.stringify(directCalls.map((c) => [c.method, c.params])),
);
check(
  'panel.mounted with a url pushes the url and engine to the panel up front',
  panelSent.some(
    (m) =>
      m.kind === 'event' && m.event === 'ui.urlChanged' && m.data?.url === 'https://direct.example/page',
  ) &&
    panelSent.some(
      (m) =>
        m.kind === 'event' && m.event === 'ui.tabs' && m.data?.engineTabId === directEngineId,
    ),
  JSON.stringify(panelSent),
);
panelListener?.({
  data: { kind: 'request', id: 'dt1', panelId: 'browser', tabId: 'dhost1', method: 'state.get', params: {} },
});
const directState = await new Promise((resolve) => {
  const timer = setInterval(() => {
    const hit = panelSent.find((m) => m.kind === 'response' && m.id === 'dt1');
    if (hit) { clearInterval(timer); resolve(hit); }
  }, 5);
  setTimeout(() => { clearInterval(timer); resolve(null); }, 2000);
});
check(
  'state.get reports the requested url while the fresh engine tab is still loading',
  directState?.ok === true &&
    directState?.result?.url === 'https://direct.example/page' &&
    directState?.result?.engineTabId === directEngineId,
  JSON.stringify(directState),
);

// A follow-up mount report without params re-pulls the host tab list, whose
// getURL() is still about:blank while loading. That sync must not wipe the URL
// the mirror already has — or the panel drops back to the favorites page.
panelSent.length = 0;
panelListener?.({
  data: {
    kind: 'event',
    panelId: 'browser',
    tabId: 'dhost1',
    sessionId: 'direct-session',
    event: 'panel.mounted',
    data: { tabId: 'dhost1', sessionId: 'direct-session' },
  },
});
await new Promise((r) => setTimeout(r, 80));
check(
  'a re-sync from a blank host tabList keeps the loading url in the mirror',
  panelSent.some(
    (m) =>
      m.kind === 'event' && m.event === 'ui.urlChanged' && m.data?.url === 'https://direct.example/page',
  ),
  JSON.stringify(panelSent),
);

// ── manual shortcut run: fresh tab + right split + recorded start page ──
const runTarget = (store[RECIPES_KEY] ?? []).find((r) => r.status === 'active');
const runStart = `${runTarget.origin}${runTarget.paths[0] || '/'}`;
const usesBeforeRun = runTarget.uses;
const callsBeforeRun = calls.length;
const manualRun = await panelRequest('rk1', 'recipes.run', { id: runTarget.id });
const manualCalls = calls.slice(callsBeforeRun);
const createdRunTab = smokeTab.id;
check(
  'a manual run opens its own browser tab and starts from the recorded page',
  manualRun?.result?.ok === true &&
    manualCalls.some((c) => c.method === 'browser.newTab') &&
    manualCalls.some(
      (c) =>
        c.method === 'browser.navigate' &&
        c.params.url === runStart &&
        c.params.tabId === createdRunTab,
    ),
  JSON.stringify({ result: manualRun?.result, calls: manualCalls.map((c) => [c.method, c.params]) }),
);
check(
  'the run tab is surfaced in the browser panel asking for a right split',
  manualCalls.some(
    (c) =>
      c.method === 'panel.open' &&
      c.params?.panelId === 'browser' &&
      c.params?.focus === true &&
      c.params?.split === true &&
      c.params?.params?.engineTabId === createdRunTab,
  ),
  JSON.stringify(manualCalls.map((c) => [c.method, c.params])),
);
check(
  'the manual run counts as a success for the shortcut',
  store[RECIPES_KEY].find((r) => r.id === runTarget.id)?.uses === usesBeforeRun + 1,
  JSON.stringify(store[RECIPES_KEY].find((r) => r.id === runTarget.id)),
);
await panelRequest('rk2', 'recipes.update', { id: runTarget.id, paths: ['/manual-start'] });
check(
  'recipes.update can correct the recorded start path',
  store[RECIPES_KEY].find((r) => r.id === runTarget.id)?.paths?.[0] === '/manual-start',
  JSON.stringify(store[RECIPES_KEY].find((r) => r.id === runTarget.id)?.paths),
);
await panelRequest('rk3', 'recipes.delete', { id: runTarget.id });
check(
  'a shortcut can be deleted from the panel',
  !store[RECIPES_KEY].some((r) => r.id === runTarget.id),
  JSON.stringify(store[RECIPES_KEY]),
);

console.log(`\n${failures === 0 ? '✓ all checks passed' : `✗ ${failures} check(s) failed`}`);
process.exit(failures ? 1 : 0);
