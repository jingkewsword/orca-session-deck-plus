import { organization } from "./organization";
import { sessionMenu } from "./session-menu";
import { deckRefresh, lastRefresh } from "./refresh";
import { panelLanguage } from "./language";
import { sessionTiming } from "./session-timing";
import { needsAttention } from "./attention";
import { tooltipState } from "./tooltip-state";
import { automaticAvatar, reconcileAvatars } from "./automatic-avatar";
import { rangeControl } from "./range-control";
import { visibleSessions } from "./model";
import type { Relation, Session, Snapshot } from "./protocol";
import { botAvatar, labelBotSession, readBotLayout, resolveLinks, splitLights, type BotLayout } from "./bot-layout";
import { curve, incident, lightTitle, readControls, sortSessions } from "./light-visuals";
import { inactiveBotRows } from "./inactive-bots";
import { inventoryView } from "./inventory-view";

function element<K extends keyof HTMLElementTagNameMap>(id: string, name: K) {
  const value = document.getElementById(id);
  if (!value || value.localName !== name) throw new Error(`Missing Session Deck control: ${id}`);
  return value as HTMLElementTagNameMap[K];
}

const languageSelect = element("language", "select");
const { t, sync } = panelLanguage(languageSelect, () => (orca as { locale?: string }).locale);
const deck = element("deck", "div");
const pinDeck = element("pin-deck", "div");
const prefs = organization();
const botDeck = element("bot-deck", "div");
const botsSection = document.getElementById("bots")!;
const board = element("board", "main");
const linksSvg = document.querySelector<SVGSVGElement>("#links")!;
const tooltip = element("tooltip", "div");
const notice = element("notice", "p");
const feedback = element("feedback", "p");
const filters = element("filters", "form");
const paired = element("paired", "input");
const offlineNotices = element("offline-notices", "input");
const offlineAlert = element("offline-alert", "p");
const settingsToggle = element("settings-toggle", "button");
const settingsOptions = element("settings-options", "div");
const sessionScroll = element("session-scroll", "div");
const search = element("search", "input");
const showNames = element("show-names", "input");
const showConnections = element("show-connections", "input");
const showTooltipSetting = element("show-tooltip", "input");
const attentionOnly = element("needs-attention", "input");
const unreadOnly = element("unread-only", "input");
const hideInactiveBots = element("hide-inactive-bots", "input");
const hidePausedBots = element("hide-paused-bots", "input");
const hideSleepingWorkers = element("hide-sleeping-workers", "input");
const completed = rangeControl(element("completed", "select"), element("range-editor", "div"),
  element("custom-minutes", "input"), element("apply-range", "button"), saveControls);
const state = element("state", "select");
const layout = element("layout", "select");
const sort = element("sort", "select");
const refresh = element("refresh", "button");
const refreshStatus = element("refresh-status", "span");
const inventory = element("inventory", "footer");
const inventoryCount = element("inventory-count", "span");
const inventoryFiltered = element("inventory-filtered", "span");
const inventoryFacts = element("inventory-facts", "dl");
const inventoryNotes = element("inventory-notes", "ul");

type Light = { button: HTMLButtonElement; label: HTMLSpanElement; lamp: HTMLSpanElement; row: Session };
const lights = new Map<string, Light>();
let links: Relation[] = [];
let activeNode: string | null = null;
let currentSessionId: string | null = null;
let currentKnown = false;
let currentResolved = false;
let lastHiddenBots: { window: string; ids: Set<string> } | null = null;
let currentRequestPending = false;
let panelClosed = false;
let botLayout: readonly BotLayout[] = [];

function drawLinks() {
  linksSvg.style.display = showConnections.checked ? "" : "none";
  const active = showConnections.checked ? incident(links, activeNode) : [];
  const linked = new Set(active.flatMap(link => [link.from, link.to]));
  const parentBots = new Set(active.filter(link => link.to === activeNode &&
    lights.get(link.from)?.button.classList.contains("bot-light")).map(link => link.from));
  const siblingLinks = new Set(links.filter(link => parentBots.has(link.from) && link.to !== activeNode));
  const siblings = new Set([...siblingLinks].map(link => link.to));
  for (const [id, light] of lights) {
    light.button.classList.toggle("linked-node", linked.has(id));
    light.button.classList.toggle("sibling-node", siblings.has(id) && !linked.has(id));
  }
  if (!showConnections.checked) { linksSvg.replaceChildren(); return; }
  const origin = board.getBoundingClientRect();
  const paths = links.flatMap((link) => {
    const { from, to } = link;
    if ((lights.get(from)?.button.parentElement === pinDeck) !== (lights.get(to)?.button.parentElement === pinDeck)) return [];
    const a = lights.get(from)?.lamp.getBoundingClientRect();
    const b = lights.get(to)?.lamp.getBoundingClientRect();
    if (!a || !b) return [];
    const x1 = a.left + a.width / 2 - origin.left;
    const x2 = b.left + b.width / 2 - origin.left;
    const y1 = a.bottom - origin.top;
    const y2 = b.top - origin.top;
    const d = curve({ x: x1, y: y1 }, { x: x2, y: y2 });
    const makePath = () => {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      path.dataset.relation = link.kind;
      return path;
    };
    const path = makePath();
    if (activeNode !== from && activeNode !== to) {
      if (siblingLinks.has(link)) path.classList.add("sibling-link");
      return [path];
    }
    path.classList.add("active-link");
    const flow = makePath();
    flow.classList.add("link-flow");
    return [path, flow];
  });
  linksSvg.replaceChildren(...paths);
}
let snapshot: Snapshot | null = null;
let activeTooltip: Light | null = null;
let pendingOpen: { id: string; controller: AbortController } | null = null;
const recovery = element("refresh-recovery", "div");
const retry = element("retry", "button");
const lastSuccess = element("last-refresh", "span");
let feedbackTimer: ReturnType<typeof setTimeout> | undefined;

const statusLabel: Record<Session["status"], string> = {
  working: "Working", waiting: "Needs you", done: "Done", error: "Failed",
  idle: "Idle", offline: "Offline", unknown: "Unknown",
};

function showTooltip(light: Light) {
  if (menu.visible()) return;
  activeTooltip = light;
  if (light.row.id !== activeNode) { activeNode = light.row.id; drawLinks(); }
  if (!showTooltipSetting.checked) { tooltip.hidden = true; return; }
  const { row, button } = light;
  const context = row.botHome && row.botName ? row.botName : row.branch?.replace(/^(refs\/heads\/|refs\/remotes\/)/, "") || row.workspace;
  const noticeError = refreshes.error;
  const action = pendingOpen?.id === row.id ? "Opening session…" : row.status === "offline" ? noticeError || "Session is offline" : row.terminalId
    ? "Click to focus this terminal" : "terminalPane" in row && row.terminalPane === true ? "Exact terminal focus unavailable"
      : row.navigation === "bot" ? "Click to request Bot chat focus"
        : "canReopenChat" in row && row.canReopenChat === true ? "Click to reopen this chat"
          : row.navigation === "workspace" || snapshot?.hostApiOnly ? "Click to open the workspace; select the chat in Orca"
            : row.tabId ? (row.status === "unknown" ? "No confirmed activity · Click to activate this tab" : "Click to activate this tab")
              : "No unique tab or verified saved chat · Click to recheck";
  const timing = !snapshot || snapshot.error || noticeError ? "" : sessionTiming(row, t, snapshot.checkedAt);
  tooltip.textContent = `[${context}] ${row.title}\n${tooltipState(row, t)}\n${timing}${t(action)}`;
  tooltip.hidden = false;
  const box = button.getBoundingClientRect();
  const left = Math.max(4, Math.min(box.left, innerWidth - tooltip.offsetWidth - 4));
  const below = box.bottom + 4;
  const top = below + tooltip.offsetHeight <= innerHeight ? below : Math.max(4, box.top - tooltip.offsetHeight - 4);
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
}

function hideTooltip() {
  activeTooltip = null;
  tooltip.hidden = true;
  if (activeNode) { activeNode = null; drawLinks(); }
}

function markCurrent(light: Light) {
  if (light.row.id === currentSessionId && light.row.status !== "offline") {
    light.button.setAttribute("aria-current", "true");
  } else {
    light.button.removeAttribute("aria-current");
  }
}

async function readCurrentSession() {
  if (panelClosed || document.hidden || currentRequestPending || snapshot?.error) return;
  currentRequestPending = true;
  const requestedSnapshot = snapshot;
  let id: string | null = null;
  let known = false;
  try {
    ({ id } = await orca.plugin.request("deck.active", {}, { timeoutMs: 5000 }));
    known = id !== null;
  } catch { /* No verified current session. */ }
  finally { currentRequestPending = false; }
  if (panelClosed || snapshot?.error) return;
  if (snapshot !== requestedSnapshot) { void readCurrentSession(); return; }
  const firstResolution = !currentResolved;
  currentResolved = true;
  if (!firstResolution && id === currentSessionId && known === currentKnown) return;
  currentKnown = known;
  const previous = currentSessionId && lights.get(currentSessionId);
  currentSessionId = id;
  if (previous) markCurrent(previous);
  const current = id && lights.get(id);
  if (current) markCurrent(current);
  if (hideInactiveBots.checked) render();
}

async function open(light: Light) {
  const { row } = light;
  if (pendingOpen?.id === row.id || row.status === "offline") return;
  pendingOpen?.controller.abort();
  const request = { id: row.id, controller: new AbortController() };
  pendingOpen = request;
  hideTooltip();
  light.button.setAttribute("aria-busy", "true");
  clearTimeout(feedbackTimer);
  feedback.dataset.failed = "false";
  feedback.textContent = t("Opening session…");
  feedback.hidden = false;
  try {
    const result = await orca.plugin.request("deck.open", { id: row.id, reviewTurn: row.stateChangedAt }, { signal: request.controller.signal, timeoutMs: 30000 });
    if (pendingOpen !== request || panelClosed) return;
    feedback.textContent = t(result.message);
    feedback.dataset.failed = String(!result.ok);
  } catch (error) {
    if (pendingOpen !== request || panelClosed) return;
    feedback.textContent = requestFailure(error, "Navigation was not confirmed.");
    feedback.dataset.failed = "true";
  } finally {
    light.button.removeAttribute("aria-busy");
    if (pendingOpen !== request || panelClosed) return;
    pendingOpen = null;
    if (light.button.isConnected && (light.button.matches(":hover") || light.button.matches(":focus-visible"))) showTooltip(light);
    feedback.hidden = false;
    if (feedback.dataset.failed === "true") void readDeck(true);
    else void readCurrentSession();
    feedbackTimer = setTimeout(() => { feedback.hidden = true; }, 6000);
  }
}

const menu = sessionMenu(prefs, t, lightTitle, render, hideTooltip, search);

function createLight(row: Session): Light {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "light-button";
  const lamp = document.createElement("span");
  lamp.className = "lamp";
  lamp.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.className = "session-name";
  label.setAttribute("aria-hidden", "true");
  button.append(lamp, label);
  const light = { button, label, lamp, row };
  button.addEventListener("pointerenter", () => showTooltip(light));
  button.addEventListener("pointerleave", () => { if (activeTooltip === light && !button.matches(":focus-visible")) hideTooltip(); });
  button.addEventListener("focus", () => { if (button.matches(":focus-visible")) showTooltip(light); });
  button.addEventListener("blur", () => { if (activeTooltip === light) hideTooltip(); });
  button.addEventListener("click", () => { void open(light); });
  menu.attach(button, () => light.row);
  return light;
}

function render() {
  offlineNotices.disabled = !paired.checked;
  if (snapshot && !paired.checked && (snapshot.offlineDevices?.length || snapshot.sessions.some(row => row.hostId?.startsWith("runtime:")))) {
    snapshot = { ...snapshot, sessions: snapshot.sessions.filter(row => !row.hostId?.startsWith("runtime:")), offlineDevices: [] };
  }
  renderRefresh();
  const noticeError = refreshes.error;
  const showOffline = paired.checked && offlineNotices.checked && !noticeError;
  const offline = showOffline ? snapshot?.offlineDevices : null;
  offlineAlert.textContent = offline?.length ? offline.join(", ") + t(": offline or unavailable. Retrying automatically.")
    : showOffline && snapshot?.warnings.includes("Paired computers unavailable.") ? t("Paired computers unavailable.") : "";
  offlineAlert.hidden = !offlineAlert.textContent;
  board.dataset.layout = layout.value;
  deck.classList.toggle("hide-names", !showNames.checked);
  botDeck.classList.toggle("hide-names", !showNames.checked);
  if (!snapshot) {
    if (!noticeError) notice.textContent = t("Loading sessions…");
    return;
  }
  const now = Date.now();
  const { pinned, concealed, ordinary } = prefs.partition(snapshot.sessions);
  const filtering = hideInactiveBots.checked && !["all", "hide"].includes(completed.value);
  // Keep the last display until the first active-session lookup settles.
  if (filtering && !currentResolved && !snapshot.error) return;
  let hiddenBots = new Set<string>();
  if (filtering && !snapshot.error && currentKnown) {
    hiddenBots = inactiveBotRows(snapshot.sessions, snapshot.relations || [], completed.value, now, currentSessionId);
    lastHiddenBots = { window: completed.value, ids: hiddenBots };
  } else if (filtering && snapshot.error && lastHiddenBots?.window === completed.value) {
    hiddenBots = lastHiddenBots.ids;
  } else {
    lastHiddenBots = null;
  }
  const query = search.value.trim().toLowerCase();
  const selected = ordinary
    .filter(row => !attentionOnly.checked || (!noticeError && !snapshot?.error && needsAttention(row)))
    .filter(row => !unreadOnly.checked || row.unread === true)
    .filter(row => !hiddenBots.has(row.id))
    .filter(row => !(hidePausedBots.checked && row.pausedBot && row.botNeedsYou !== true && row.botNeedsYou !== null) && !(hideSleepingWorkers.checked && row.sleepingWorker))
    .map(row => labelBotSession(row, botLayout))
    .filter(row => !query || `${lightTitle(row)} ${row.title} ${row.workspace} ${row.provider}`.toLowerCase().includes(query));
  const group = splitLights(selected, botLayout);
  const regular = visibleSessions(group.sessions, state.value, completed.value, now);
  const visibleBots = visibleSessions(group.bots, state.value, completed.value, now);
  const favorites = pinned.map(row => labelBotSession(row, botLayout));
  const pinIds = new Set(favorites.map(row => row.id));
  const totalVisible = regular.length + visibleBots.length + favorites.length;
  const existingOrder = new Map([...lights.keys()].map((id, index) => [id, index]));
  const matching = [...visibleBots, ...regular, ...favorites];
  // Remember default positions independently of the selected sort.
  for (const row of matching) if (!existingOrder.has(row.id)) existingOrder.set(row.id, existingOrder.size);
  const rows = [...favorites, ...sortSessions(visibleBots, sort.value, existingOrder), ...sortSessions(regular, sort.value, existingOrder)].slice(0, Math.max(150, favorites.length));
  const botIds = new Set([...group.bots, ...splitLights(favorites, botLayout).bots].map(row => row.id));
  pinDeck.hidden = !favorites.length;
  pinDeck.classList.toggle("hide-names", !showNames.checked);
  botsSection.hidden = !rows.some(row => !pinIds.has(row.id) && botIds.has(row.id));
  reconcileAvatars(rows.filter(row => botIds.has(row.id)));
  const ids = new Set(rows.map(row => row.id));
  for (const [id, light] of lights) {
    if (ids.has(id)) continue;
    if (activeTooltip === light) hideTooltip();
    light.button.remove();
    lights.delete(id);
  }
  menu.update(concealed.map(row => labelBotSession(row, botLayout)));
  // Keep lamp identity when sorting, and preserve the default order independently of DOM order.
  const tails = new Map<HTMLElement, HTMLElement>();
  for (const row of rows) {
    const isBot = botIds.has(row.id);
    const container = pinIds.has(row.id) ? pinDeck : isBot ? botDeck : deck;
    let light = lights.get(row.id);
    if (!light) {
      light = createLight(row);
      lights.set(row.id, light);
    }
    const tail = tails.get(container);
    const cursor = tail ? tail.nextElementSibling : container.firstElementChild;
    if (light.button !== cursor) container.insertBefore(light.button, cursor);
    tails.set(container, light.button);
    light.button.classList.toggle("bot-light", isBot);
    // Inventory and the local avatar layout arrive independently. Reconcile the
    // image even when this lamp already exists (including late layout/refresh).
    const sources = new Set(botLayout.filter(bot => row.hostId === "local" && bot.homeWorkspaceId === row.workspaceId)
      .map(bot => botAvatar(bot.avatar)).filter((source): source is string => !!source));
    const automatic = isBot ? automaticAvatar(row, () => { if (!panelClosed) render(); }) : null;
    const manual = isBot && row.status !== "offline" && sources.size === 1 ? [...sources][0] : null;
    const source = automatic ?? manual;
    const previous = light.lamp.querySelector("img");
    if (!source) previous?.remove();
    else if (!previous || previous.getAttribute("src") !== source) {
      previous?.remove();
      const avatar = document.createElement("img");
      avatar.alt = "";
      avatar.addEventListener("error", () => {
        if (automatic && manual && avatar.getAttribute("src") === automatic) avatar.src = manual; else avatar.remove();
      });
      avatar.src = source;
      light.lamp.append(avatar);
    }
    light.row = row;
    markCurrent(light);
    light.label.textContent = lightTitle(row);
    if (row.remoteLabel) light.label.dataset.origin = row.remoteLabel; else delete light.label.dataset.origin;
    light.button.classList.toggle("bot-home-chat", isBot && row.botHomeChat === true && !!row.botName);
    light.button.dataset.state = row.botNeedsYou ? "waiting" : row.status;
    light.button.dataset.unread = row.unread === true ? "true" : row.unread === false ? "false" : "unknown";
    light.button.dataset.id = row.id;
    light.button.setAttribute("aria-label", `${row.remoteLabel ? row.remoteLabel + " · " : ""}${lightTitle(row)} — ${row.botNeedsYou ? t("Needs you") + (row.status === "working" ? " · " + t("Working") : "") : t(statusLabel[row.status])} · ${t(row.unread === true ? "Unread" : row.unread === false ? "Read" : "Unread unknown")}`);
    if (pinIds.has(row.id)) light.button.setAttribute("aria-label", t("Pinned") + " · " + light.button.getAttribute("aria-label"));
    if (row.status === "offline") light.button.setAttribute("aria-disabled", "true");
    else light.button.removeAttribute("aria-disabled");
  }
  for (const id of existingOrder.keys()) {
    const light = lights.get(id);
    if (!light) continue;
    lights.delete(id);
    lights.set(id, light);
  }
  links = resolveLinks(snapshot.sessions, botLayout, snapshot.relations)
    .filter(link => ids.has(link.from) && ids.has(link.to));
  drawLinks();
  if (activeTooltip) showTooltip(activeTooltip);
  const error = noticeError || snapshot.error;
  notice.textContent = t(error || (rows.length === 0 ? "No sessions match these filters." : ""));
  notice.dataset.error = String(!!error);
  notice.hidden = !notice.textContent;
  const info = inventoryView(snapshot, rows.length, totalVisible, links.length);
  inventory.hidden = false;
  inventoryCount.textContent = t(`${rows.length} / ${info.total} sessions`);
  inventoryFiltered.textContent = [info.filtered ? t(`${info.filtered} filtered`) : "", info.limited ? t(`${info.limited} over display limit`) : ""].filter(Boolean).join(" · ");
  inventoryFiltered.hidden = !inventoryFiltered.textContent;
  info.facts.unshift(["Last successful local refresh", lastRefresh(snapshot.checkedAt, document.documentElement.lang, t)]);
  inventoryFacts.replaceChildren(...info.facts.flatMap(([label, value]) => {
    const term = document.createElement("dt"); term.textContent = t(label);
    const description = document.createElement("dd"); description.textContent = t(value);
    return [term, description];
  }));
  inventoryNotes.replaceChildren(...info.notes.map(note => {
    const item = document.createElement("li"); item.textContent = t(note); return item;
  }));
  inventoryNotes.hidden = !info.notes.length;
}

function apply(value: Snapshot) {
  snapshot = value;
  if (!value.error) prefs.reconcile(value.sessions.filter(row => paired.checked || !row.hostId?.startsWith("runtime:")));
  render();
  void readCurrentSession();
}
function requestFailure(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  fallback = t(fallback);
  if (code === "timeout") return fallback + t(" Orca timed out; refresh to check the current state.");
  if (code === "unavailable" || code === "unknown_method") return fallback + t(" The Orca worker is unavailable") + " (" + code + ").";
  return fallback + (typeof code === "string" && /^[a-z_]{1,32}$/.test(code) ? " (" + code + ")" : "");
}
const refreshes = deckRefresh(
  (refresh, paired) => orca.plugin.request("deck.paired", { refresh, paired }),
  apply, () => refreshes.error && !refreshes.busy ? render() : renderRefresh(),
);
function readDeck(force: boolean) {
  return refreshes.read(force, paired.checked);
}
function renderRefresh() {
  const { busy, error, status } = refreshes;
  refresh.disabled = retry.disabled = busy;
  refresh.dataset.state = busy ? "busy" : error ? "failed" : "done";
  refreshStatus.textContent = t(status);
  recovery.hidden = !error;
  if (error) {
    offlineAlert.hidden = true;
    notice.hidden = false;
    notice.dataset.error = "true";
    notice.textContent = t(error);
    retry.textContent = t("Retry");
    lastSuccess.textContent = t("Last successful local refresh") + " · " + lastRefresh(snapshot?.checkedAt, document.documentElement.lang, t);
  } else if (notice.dataset.error === "true") {
    notice.hidden = true;
    notice.dataset.error = "false";
    notice.textContent = "";
  }
}

filters.addEventListener("submit", event => event.preventDefault());
function setSettingsOpen(open: boolean) {
  if (!open) completed.reset();
  settingsOptions.hidden = !open;
  settingsToggle.setAttribute("aria-expanded", String(open));
}
settingsToggle.addEventListener("click", () => setSettingsOpen(settingsOptions.hasAttribute("hidden")));
const preferencesKey = "session-deck.controls.v1";
try {
  const controls = JSON.parse(localStorage.getItem(preferencesKey) || "null");
  paired.checked = controls?.paired !== false;
  offlineNotices.checked = controls?.offlineNotices === true;
  showTooltipSetting.checked = controls?.showTooltip !== false;
  attentionOnly.checked = controls?.needsAttention === true;
  unreadOnly.checked = controls?.unreadOnly === true;
  const saved = readControls(controls);
  state.value = saved.state; completed.restore(saved); layout.value = saved.layout; sort.value = saved.sort;
  showNames.checked = saved.showNames; showConnections.checked = saved.showConnections;
  hideInactiveBots.checked = saved.hideInactiveBots;
  hidePausedBots.checked = saved.hidePausedBots;
  hideSleepingWorkers.checked = saved.hideSleepingWorkers;
} catch { /* Defaults remain usable when local storage is unavailable. */ }
filters.addEventListener("input", event => {
  if (completed.shouldSave(event.target)) saveControls();
});
function saveControls() {
  try { localStorage.setItem(preferencesKey, JSON.stringify({ state: state.value, ...completed.preferences, layout: layout.value, sort: sort.value,
    paired: paired.checked, offlineNotices: offlineNotices.checked,
    showNames: showNames.checked, showConnections: showConnections.checked, showTooltip: showTooltipSetting.checked,
    needsAttention: attentionOnly.checked,
    unreadOnly: unreadOnly.checked, hideInactiveBots: hideInactiveBots.checked, hidePausedBots: hidePausedBots.checked,
    hideSleepingWorkers: hideSleepingWorkers.checked })); } catch { /* No new storage capability. */ }
  if (!showTooltipSetting.checked) tooltip.hidden = true;
  render();
}
paired.addEventListener("change", () => void readDeck(true));
retry.addEventListener("click", () => void readDeck(true));
refresh.addEventListener("click", () => {
  hideTooltip();
  void readBotLayout().then(value => { botLayout = value; render(); });
  void readDeck(true);
});
window.addEventListener("resize", hideTooltip);
const resize = new ResizeObserver(drawLinks);
resize.observe(board);
resize.observe(botDeck);
resize.observe(pinDeck);
sessionScroll.addEventListener("scroll", hideTooltip, { passive: true });
window.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  hideTooltip();
  if (!settingsOptions.hasAttribute("hidden") && (settingsOptions.contains(document.activeElement) || document.activeElement === settingsToggle)) {
    setSettingsOpen(false);
    settingsToggle.focus();
  }
});
const subscription = orca.plugin.on("deck.changed", refreshes.receive);
// Workspace events do not cover switches between tabs in the same workspace.
// Read only selection metadata while this panel is visible, not the full inventory.
function updateLanguage() {
  if (!sync()) return;
  feedback.hidden = true;
  hideTooltip();
  render();
}
languageSelect.addEventListener("change", updateLanguage);
const currentTimer = setInterval(() => {
  updateLanguage();
  if (!panelClosed && !document.hidden && !tooltip.hidden && activeTooltip?.row.status === "working" &&
      activeTooltip.row.turnTiming) showTooltip(activeTooltip);
  void readCurrentSession();
}, 1500);
function updateWindow() {
  if (!document.hidden && !panelClosed && !["all", "hide"].includes(completed.value)) render();
}
const windowTimer = setInterval(updateWindow, 15000);
document.addEventListener("visibilitychange", updateWindow);
document.addEventListener("visibilitychange", readCurrentSession);
window.addEventListener("pagehide", () => {
  panelClosed = true;
  pendingOpen?.controller.abort();
  pendingOpen = null;
  reconcileAvatars([]);
  clearInterval(currentTimer);
  clearInterval(windowTimer);
  document.removeEventListener("visibilitychange", updateWindow);
  document.removeEventListener("visibilitychange", readCurrentSession);
  subscription.dispose();
  resize.disconnect();
  clearTimeout(feedbackTimer);
  refreshes.dispose();
}, { once: true });
void readDeck(false);
void readBotLayout().then((value) => { botLayout = value; render(); });
