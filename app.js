// Real-time Notification Panel
// Connects to WebSocket backend
// Live notification panel
// Auto-refresh via incoming messages (no page reload)

(() => {
  const $ = (sel) => document.querySelector(sel);

  const wsUrlEl = $("#wsUrl");
  const connectBtn = $("#connectBtn");
  const disconnectBtn = $("#disconnectBtn");
  const clearBtn = $("#clearBtn");

  const filterTypeEl = $("#filterType");
  const filterTextEl = $("#filterText");

  const wsDot = $("#wsDot");
  const wsStatus = $("#wsStatus");

  const listEl = $("#list");
  const emptyEl = $("#empty");
  const countEl = $("#count");

  let ws = null;
  let receivedCount = 0;
  let items = []; // canonical list
  let nextId = 1;
  const MAX_ITEMS = 200;

  // Reconnect control (exponential backoff)
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let manuallyDisconnected = false;

  function setWsState(state, label) {
    if (!wsDot || !wsStatus) return;
    wsDot.classList.remove("connected", "disconnected", "connecting");
    wsDot.classList.add(state);
    wsStatus.textContent = label;
  }

  function safeParseJSON(text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function formatTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return String(ts);
    return d.toLocaleString();
  }

  function normalizeMessage(raw) {
    const parsed = typeof raw === "string" ? safeParseJSON(raw) : raw;

    if (parsed && typeof parsed === "object") {
      // Support common variants: type|level, message|text|body|data
      const type = String(parsed.type || parsed.level || "notification");
      const message =
        parsed.message ??
        parsed.text ??
        parsed.body ??
        parsed.data ??
        "(no message field)";
      const timestamp =
        parsed.timestamp ?? parsed.time ?? parsed.createdAt ?? parsed.ts;

      return {
        type,
        message: typeof message === "string" ? message : JSON.stringify(message),
        timestamp,
        raw: parsed,
      };
    }

    if (typeof raw === "string") {
      return { type: "notification", message: raw, timestamp: null, raw };
    }

    return { type: "notification", message: String(raw), timestamp: null, raw };
  }

  function badgeClass(type) {
    const t = String(type || "").toLowerCase();
    if (["ok", "success", "passed"].some((x) => t.includes(x))) return "ok";
    if (["warn", "warning"].some((x) => t.includes(x))) return "warn";
    if (["err", "error", "fail"].some((x) => t.includes(x))) return "err";
    return "info";
  }

  // Safe escaping without manual quote handling (prevents syntax issues)
  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = String(str);
    return div.innerHTML;
  }

  function getFilters() {
    const typeRaw = filterTypeEl?.value ? String(filterTypeEl.value) : "";
    const textRaw = filterTextEl?.value ? String(filterTextEl.value) : "";
    return {
      type: typeRaw.trim().toLowerCase(),
      text: textRaw.trim().toLowerCase(),
    };
  }

  function itemMatchesFilters(item) {
    const { type, text } = getFilters();

    if (type) {
      const it = String(item.type || "").toLowerCase();
      if (!it.includes(type)) return false;
    }

    if (text) {
      const hay = [
        item.type,
        item.message,
        item.timestamp ? String(item.timestamp) : "",
        typeof item.raw === "string" ? item.raw : JSON.stringify(item.raw),
      ]
        .join(" ")
        .toLowerCase();

      if (!hay.includes(text)) return false;
    }

    return true;
  }

  function renderList() {
    if (!listEl || !emptyEl || !countEl) return;

    const visible = items.filter(itemMatchesFilters);

    listEl.querySelectorAll(".item").forEach((n) => n.remove());

    if (visible.length === 0) {
      emptyEl.style.display = "block";
      countEl.textContent = String(visible.length);
      return;
    }

    emptyEl.style.display = "none";
    countEl.textContent = String(visible.length);

    for (const item of visible) {
      const { type, message, timestamp, raw } = item;
      const badgeType = badgeClass(type);
      const time = formatTime(timestamp);
      const rawStr = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);

      const el = document.createElement("div");
      el.className = "item";

      el.innerHTML = `
        <span class="badge ${badgeType}" title="${escapeHtml(type)}"></span>
        <div class="msg">
          <div class="headline">
            <span class="type">${escapeHtml(type)}</span>
            <span class="text">${escapeHtml(message)}</span>
          </div>
          <div class="time">${escapeHtml(time)}</div>
          <div class="raw">${escapeHtml(rawStr)}</div>
        </div>
        <div class="actions">
          <button class="link-btn" type="button" data-copy="1">Copy</button>
        </div>
      `;

      const copyBtn = el.querySelector("button[data-copy='1']");
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(rawStr);
          copyBtn.textContent = "Copied";
          setTimeout(() => (copyBtn.textContent = "Copy"), 900);
        } catch {
          copyBtn.textContent = "Copy failed";
          setTimeout(() => (copyBtn.textContent = "Copy"), 900);
        }
      });

      listEl.appendChild(el);
    }
  }

  function addItem(entry) {
    items.push({ id: nextId++, ...entry });
    if (items.length > MAX_ITEMS) items = items.slice(items.length - MAX_ITEMS);

    receivedCount += 1;
    renderList();
  }

  function clearItems() {
    items = [];
    receivedCount = 0;
    nextId = 1;
    renderList();
  }

  function scheduleReconnect(url) {
    if (manuallyDisconnected) return;
    if (reconnectTimer) return;

    const base = 500;
    const max = 10000;
    const delay = Math.min(max, base * Math.pow(2, reconnectAttempt));

    setWsState("connecting", `Reconnecting in ${Math.round(delay / 100) / 10}s…`);

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectAttempt += 1;
      connect(url);
    }, delay);
  }

  function disconnect() {
    manuallyDisconnected = true;

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectAttempt = 0;

    if (ws) {
      try {
        ws.close();
      } catch {}
    }
    ws = null;
    setWsState("disconnected", "Disconnected");
  }

  function connect(url) {
    const targetUrl =
      url ?? (wsUrlEl ? String(wsUrlEl.value || "").trim() : "");

    if (!targetUrl) {
      setWsState("disconnected", "Missing WebSocket URL");
      return;
    }

    manuallyDisconnected = false;

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    setWsState("connecting", "Connecting…");

    if (ws) {
      try {
        ws.close();
      } catch {}
      ws = null;
    }

    ws = new WebSocket(targetUrl);

    ws.addEventListener("open", () => {
      reconnectAttempt = 0;
      setWsState("connected", "Connected");
    });

    ws.addEventListener("message", (ev) => {
      const rawText = typeof ev.data === "string" ? ev.data : JSON.stringify(ev.data);
      addItem(normalizeMessage(rawText));
    });

    ws.addEventListener("close", () => {
      ws = null;
      if (manuallyDisconnected) return;
      setWsState("disconnected", "Disconnected");
      scheduleReconnect(targetUrl);
    });

    ws.addEventListener("error", () => {
      // 'close' event will follow.
      setWsState("disconnected", "WebSocket error");
    });
  }

  connectBtn?.addEventListener("click", () => connect());
  disconnectBtn?.addEventListener("click", () => disconnect());
  clearBtn?.addEventListener("click", () => clearItems());

  // Filter inputs
  let filterRaf = null;
  function onFiltersChanged() {
    if (filterRaf) cancelAnimationFrame(filterRaf);
    filterRaf = requestAnimationFrame(() => renderList());
  }
  filterTypeEl?.addEventListener("input", onFiltersChanged);
  filterTextEl?.addEventListener("input", onFiltersChanged);

  renderList();
  setWsState("disconnected", "Disconnected");
})();

