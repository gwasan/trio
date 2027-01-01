export function workspaceClientChat(): string {
  return `function verdictLabel(value) {
  const text = String(value || "").toLowerCase();
  if (text.includes("fail")) return "Failed";
  if (text.includes("pass") || text === "deployed") return "Passed";
  if (text.includes("run") || text.includes("progress") || text.includes("qa") || text === "pending") return "Running";
  return value || "Running";
}

function kvCard(title, rows) {
  const card = el("div", { class: "card kv-card" }, [el("h3", { text: title })]);
  const list = el("dl", { class: "kv" });
  for (const row of rows || []) {
    if (!row || row[1] === undefined || row[1] === "") continue;
    list.append(el("dt", { text: row[0] }));
    list.append(el("dd", { text: String(row[1]) }));
  }
  card.append(list);
  return card;
}

function renderBlocks(blocks) {
  const wrap = el("div", { class: "stack" });
  for (const block of blocks || []) {
    const payload = block.payload || {};
    if (block.kind === "option-card") wrap.append(renderCard(payload));
    else if (block.kind === "plan") {
      const card = el("div", { class: "card plan-card" }, [el("h3", { text: "Plan" })]);
      if (payload.humanGoal || payload.request) card.append(el("p", { text: payload.humanGoal || payload.request }));
      const details = el("details", { class: "fold", open: "open" });
      details.append(el("summary", { text: "Acceptance criteria" }));
      if (payload.engineeringBrief) details.append(el("p", { class: "muted", text: payload.engineeringBrief }));
      if ((payload.criteria || []).length > 0) {
        const checks = el("ul", { class: "checklist" });
        for (const item of payload.criteria || []) checks.append(el("li", { text: item }));
        details.append(checks);
      }
      card.append(details);
      const planFiles = fileList(payload.files);
      if (planFiles) {
        card.append(el("p", { class: "skill-label", text: "Files" }));
        card.append(planFiles);
      }
      wrap.append(card);
    } else if (block.kind === "proof") {
      const commit = String(payload.commit || "");
      const base = location.pathname.replace(/\\/$/, "");
      const card = el("div", { class: "card proof-card" }, [
        el("div", { class: "card-head" }, [
          el("h3", { text: "Proof from the running app" }),
          pill(payload.ok ? "Proof recorded" : "Proof missing", payload.ok ? "ok" : "bad"),
        ]),
        el("p", { class: "muted", text: "Commit " + commit.slice(0, 12) + ". " + String(payload.detail || "") }),
      ]);
      if (payload.recording) {
        const video = document.createElement("video");
        video.controls = true;
        video.src = base + "/proof/" + commit + "/" + payload.recording;
        video.style.maxWidth = "100%";
        card.append(video);
      }
      for (const shot of payload.shots || []) {
        card.append(el("p", { text: shot.criterion + " (" + shot.path + ")" }));
        const row = el("div", { class: "proof-shots" });
        for (const name of [shot.desktop, shot.mobile]) {
          const img = document.createElement("img");
          img.src = base + "/proof/" + commit + "/" + name;
          img.alt = shot.criterion + " " + name;
          img.style.maxWidth = "48%";
          row.append(img);
        }
        card.append(row);
      }
      wrap.append(card);
    } else if (block.kind === "qa-evidence") {
      const card = el("div", { class: "card qa-card" }, [
        el("div", { class: "card-head" }, [
          el("h3", { text: "QA evidence" }),
          pill(verdictLabel(payload.verdict), statusTone(payload.verdict)),
        ]),
      ]);
      const rows = evidenceRows(payload.evidence || [], true);
      if (rows) card.append(rows);
      else card.append(el("p", { class: "muted", text: "No checks recorded yet." }));
      const logs = el("details", { class: "fold raw-logs" });
      const summary = el("summary", { text: "Show raw logs" });
      logs.append(summary);
      logs.addEventListener("toggle", () => {
        summary.textContent = logs.open ? "Hide raw logs" : "Show raw logs";
        if (logs.open) logs.scrollIntoView({ block: "nearest", inline: "nearest" });
      });
      const items = payload.evidence || [];
      if (items.length === 0) logs.append(el("p", { class: "muted", text: "No log lines recorded." }));
      for (const item of items) logs.append(el("p", { text: (item.assertion || item.name || "check") + " · " + evidenceLabel(item.status) }));
      card.append(logs);
      wrap.append(card);
    } else if (block.kind === "spend") {
      const pct = Math.min(100, Math.round(((payload.units || 0) / (payload.cap || 1000)) * 100));
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: "Spend and usage" }),
        el("p", { text: (payload.units || 0) + " units across " + (payload.turns || 0) + " turns" }),
        el("div", { class: "meter" }, [el("span", { style: "width:" + pct + "%" })]),
      ]));
    } else if (block.kind === "flow-preview") {
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: "Customer-first flow" }),
        el("p", { text: ((payload.nodes || []).length) + " nodes from Customer" }),
        el("button", { class: "ghost", text: "Open flow graph", onclick: () => { state.graphOpen = true; showTab("changes"); writeUrl(true); } }),
      ]));
    } else if (block.kind === "completion") {
      const card = el("div", { class: "card shipped-card" }, [
        el("div", { class: "card-head" }, [
          el("h3", { text: "Shipped" }),
          pill(verdictLabel(payload.qaVerdict), statusTone(payload.qaVerdict)),
        ]),
      ]);
      const links = el("div", { class: "row-actions" });
      if (payload.liveUrl) links.append(chipLink("Live preview", payload.liveUrl));
      if (payload.issueUrl) links.append(chipLink(shortRef(payload.issueUrl, "Issue"), payload.issueUrl));
      if (payload.pullUrl) links.append(chipLink(shortRef(payload.pullUrl, "PR"), payload.pullUrl));
      card.append(links);
      const shippedFiles = fileList(payload.files);
      if (shippedFiles) {
        card.append(el("p", { class: "skill-label", text: "Changed files" }));
        card.append(shippedFiles);
      }
      const template = document.getElementById("live-screen");
      if (template) {
        const preview = el("div", { class: "live-product" });
        preview.append(template.content.cloneNode(true));
        presentLiveProduct(preview);
        card.append(preview);
        card.append(el("button", {
          class: "ghost",
          type: "button",
          text: "Expand screen",
          onclick: () => {
            const host = document.getElementById("live-product");
            if (!host) return;
            host.hidden = false;
            host.replaceChildren(template.content.cloneNode(true));
            presentLiveProduct(host);
            openInspector("Screen preview", [host]);
          },
        }));
      }
      wrap.append(card);
    } else if (block.kind === "custom-bot") {
      wrap.append(kvCard(payload.role || "Custom bot", [
        ["Skills", payload.skills || ""],
        ["Tools", payload.tools || ""],
        ["Limits", payload.limits || ""],
      ]));
    } else if (block.kind === "handoff") {
      const card = kvCard("Written handoff", [
        ["From", payload.sourceTeam || ""],
        ["To", payload.targetTeam || ""],
        ["Summary", payload.summary || ""],
      ]);
      if (payload.issueUrl) card.append(chipLink(shortRef(payload.issueUrl, "Issue"), payload.issueUrl));
      wrap.append(card);
    } else if (block.kind === "progress") {
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: "Progress" }),
        pill(verdictLabel(payload.stage || "running"), "warn"),
        el("p", { class: "muted", text: payload.stage || "" }),
      ]));
    } else if (payload.tasks) {
      const card = el("div", { class: "card" }, [el("h3", { text: "Team status" })]);
      for (const task of payload.tasks || []) {
        const row = el("div", { class: "row-actions" }, [
          el("span", { text: task.title || task.id || "Task" }),
          pill(verdictLabel(task.status), statusTone(task.status)),
        ]);
        card.append(row);
      }
      wrap.append(card);
    } else if (payload.state === "ready" && !payload.stage && !payload.text) {
      continue;
    } else {
      wrap.append(kvCard(payload.state || block.kind, [
        ["Detail", payload.stage || payload.text || payload.slot || ""],
      ]));
    }
  }
  return wrap;
}

function chosenOptionIds(cardId) {
  const ids = [];
  for (const message of (state.chat && state.chat.items) || []) {
    if (message.selection && message.selection.cardId === cardId) {
      ids.push(...(message.selection.optionIds || []));
    }
  }
  return ids;
}

function latestChatFocus() {
  const log = document.getElementById("chat-log");
  if (!log) return null;
  const bubbles = log.querySelectorAll("[data-message]");
  const last = bubbles.length > 0 ? bubbles[bubbles.length - 1] : null;
  if (!last) return null;
  return last.querySelector("[data-card]") || last.querySelector("[data-answer]") || last.querySelector(".card") || last;
}

function revealInChat(node) {
  const log = document.getElementById("chat-log");
  if (!log) return;
  const focus = node && node.isConnected ? node : latestChatFocus();
  if (!focus) {
    log.scrollTop = log.scrollHeight;
    return;
  }
  const bubble = focus.closest("[data-message]") || focus;
  const target = focus.closest("[data-card], [data-answer], .card") || focus;
  const logBox = log.getBoundingClientRect();
  const pad = 8;
  const fits = (box) => box.height > 0 && box.height <= log.clientHeight - pad * 2;
  const pin = (box) => {
    log.scrollTop += box.top - logBox.top - pad;
  };
  const bubbleBox = bubble.getBoundingClientRect();
  if (fits(bubbleBox)) {
    pin(bubbleBox);
    return;
  }
  const targetBox = target.getBoundingClientRect();
  pin(fits(targetBox) ? targetBox : bubbleBox);
  const settled = target.getBoundingClientRect();
  const overflow = settled.bottom - (log.getBoundingClientRect().bottom - pad);
  if (fits(targetBox) && overflow > 0) log.scrollTop += overflow;
}

function renderCard(card) {
  const box = el("div", { class: "card", "data-card": card.id });
  box.append(el("h3", { text: card.title || "Decision" }));
  box.append(el("p", { text: card.prompt || "" }));
  const selected = new Set();
  const chosen = new Set(chosenOptionIds(card.id));
  const stepped = card.mode === "stepped" && Array.isArray(card.steps) && card.steps.length > 0;
  let stepIndex = 0;
  const stepPicks = [];
  const optionsHost = el("div", { class: "stack" });
  box.append(optionsHost);

  function paintOptions(options, prompt) {
    optionsHost.replaceChildren();
    if (prompt) optionsHost.append(el("p", { text: prompt }));
    for (const option of options || []) {
      const button = el("button", {
        class: "option" + (option.recommended ? " primary" : ""),
        type: "button",
        "data-option": option.id,
      });
      button.classList.toggle("recommended", !!option.recommended || option.rank === 1);
      button.setAttribute("data-rank", String(option.rank || ""));
      if (chosen.has(option.id)) {
        button.classList.add("selected");
        button.setAttribute("aria-pressed", "true");
      }
      const head = el("div", { class: "option-head" });
      head.append(el("span", { class: "rank", text: String(option.rank || "") }));
      head.append(el("span", { class: "option-label", text: option.label }));
      if (option.recommended || option.rank === 1) {
        head.append(el("span", { class: "badge-rec", text: "Recommended" }));
      }
      button.append(head);
      if (option.detail) button.append(el("div", { class: "option-detail", text: String(option.detail).replace(/^Recommended\\.\\s*/i, "") }));
      button.addEventListener("click", async () => {
        if (card.mode === "multi") {
          if (selected.has(option.id)) selected.delete(option.id);
          else selected.add(option.id);
          button.classList.toggle("selected", selected.has(option.id));
          button.setAttribute("aria-pressed", selected.has(option.id) ? "true" : "false");
          return;
        }
        if (stepped) {
          stepPicks[stepIndex] = option.id;
          stepIndex += 1;
          if (stepIndex < card.steps.length) {
            paintOptions(card.steps[stepIndex].options, card.steps[stepIndex].prompt);
            return;
          }
          await choose(card.id, stepPicks);
          return;
        }
        button.classList.add("selected");
        button.setAttribute("aria-pressed", "true");
        await choose(card.id, [option.id]);
      });
      optionsHost.append(button);
    }
  }

  if (stepped) paintOptions(card.steps[0].options, card.steps[0].prompt);
  else paintOptions(card.options || []);
  if (card.mode === "multi") {
    box.append(el("button", { class: "send", type: "button", text: "Confirm selection", onclick: () => choose(card.id, [...selected]) }));
  }
  if (card.skippable) box.append(el("button", { class: "ghost", type: "button", text: "Skip", onclick: () => choose(card.id, [], true) }));
  if (card.openEnded) {
    const custom = el("div", { class: "custom-answer" });
    const input = el("input", { type: "text", placeholder: "Optional custom answer" });
    custom.append(input);
    custom.append(el("button", { class: "ghost", type: "button", text: "Send custom", onclick: () => choose(card.id, [], false, input.value) }));
    box.append(custom);
  }
  return box;
}

async function choose(cardId, optionIds, skip, customText) {
  state.snap = await api("/select", {
    method: "POST",
    body: JSON.stringify({ bot: state.bot, cardId, optionIds, skip: !!skip, customText }),
  });
  state.chatPage = 1;
  await paint();
}

function selectionLabel(selection) {
  const ids = selection.optionIds || [];
  const labels = [];
  const messages = ((state.chat && state.chat.items) || (state.snap && state.snap.messages) || []);
  for (const message of messages) {
    for (const block of message.blocks || []) {
      if (block.kind !== "option-card") continue;
      const card = block.payload || {};
      if (card.id !== selection.cardId) continue;
      const options = [...(card.options || []), ...((card.steps || []).flatMap((step) => step.options || []))];
      for (const id of ids) {
        const match = options.find((option) => option.id === id);
        labels.push(match ? match.label : id);
      }
    }
  }
  return (labels.length > 0 ? labels : ids).join(", ");
}

function chatParams() {
  const params = new URLSearchParams();
  params.set("bot", state.bot);
  params.set("page", String(state.chatPage));
  params.set("pageSize", String(state.chatPageSize));
  if (state.chatQuery) params.set("q", state.chatQuery);
  if (state.chatArchived) params.set("archived", "1");
  return params.toString();
}

async function loadChat() {
  const generation = ++chatLoadGeneration;
  const query = chatParams();
  const payload = await api("/messages?" + query);
  if (generation !== chatLoadGeneration) return false;
  state.chat = payload;
  return true;
}

async function reloadChat() {
  if (await loadChat()) paintChat();
}

function paintChatToolbar() {
  const bar = document.getElementById("chat-toolbar");
  const active = document.activeElement;
  const draft =
    active && active.getAttribute && active.getAttribute("aria-label") === "Search chat" ? active.value : undefined;
  bar.replaceChildren();
  const search = el("input", { type: "search", "aria-label": "Search chat", placeholder: "Filter messages" });
  search.value = draft !== undefined ? draft : state.chatQuery;
  const applySearch = async () => {
    state.chatQuery = search.value.trim();
    state.chatPage = 1;
    writeUrl(true);
    await reloadChat();
  };
  search.addEventListener("change", applySearch);
  search.addEventListener("keydown", async (event) => {
    if (event.key === "Escape") event.preventDefault();
    if (event.key === "Enter") {
      event.preventDefault();
      await applySearch();
    }
  });
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Search chat",
    onclick: () => { void applySearch(); },
  }));
  bar.append(search);
  if (draft !== undefined) search.focus();
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Load earlier",
    onclick: async () => {
      closeOverflow();
      const pages = Math.max(1, Math.ceil(((state.chat && state.chat.total) || 0) / state.chatPageSize));
      if (state.chatPage >= pages) return;
      state.chatPage += 1;
      writeUrl(true);
      await reloadChat();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Jump to latest",
    onclick: async () => {
      closeOverflow();
      state.chatPage = 1;
      writeUrl(true);
      await reloadChat();
      const latest = document.getElementById("chat-log");
      if (latest) latest.scrollTop = latest.scrollHeight;
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: state.chatArchived ? "Hide archived" : "Show archived",
    onclick: async () => {
      closeOverflow();
      state.chatArchived = !state.chatArchived;
      state.chatPage = 1;
      writeUrl(true);
      await reloadChat();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Archive selected",
    onclick: async () => {
      closeOverflow();
      const ids = selectedIds(state.chatSelected);
      if (ids.length === 0) return;
      await api("/messages/archive", { method: "POST", body: JSON.stringify({ ids }) });
      state.chatSelected = {};
      await reloadChat();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Purge selected",
    onclick: async () => {
      closeOverflow();
      const ids = selectedIds(state.chatSelected);
      await purgeSelected("/messages/purge", ids, "messages");
      state.chatSelected = {};
      await reloadChat();
    },
  }));
}

function paintChat() {
  paintChatToolbar();
  if (document.body.getAttribute("data-graphical") === "1") return;
  const log = document.getElementById("chat-log");
  log.replaceChildren();
  const messages = (state.chat && state.chat.items) || [];
  if (messages.length === 0) {
    const empty = el("div", { class: "card empty-card" }, [
      el("h3", { text: state.chatQuery ? "No matching messages" : "No messages yet" }),
      el("p", { class: "muted", text: state.chatQuery ? "Try a different search, or clear the query to see the full chat." : "Send a request to start." }),
    ]);
    if (state.chatQuery) {
      empty.append(el("button", {
        type: "button",
        class: "solid",
        text: "Clear search",
        onclick: async () => {
          state.chatQuery = "";
          state.chatPage = 1;
          writeUrl(true);
          await reloadChat();
        },
      }));
    }
    log.append(empty);
  }
  for (const message of messages) {
    const bubble = el("div", { class: "bubble " + message.role, "data-message": message.id });
    const pick = el("input", { type: "checkbox", "aria-label": "Select chat item" });
    pick.checked = !!state.chatSelected[message.id];
    pick.addEventListener("change", () => { state.chatSelected[message.id] = pick.checked; });
    const pickWrap = el("label", { class: "pick" });
    pickWrap.append(pick);
    pickWrap.append(el("span", { class: "pick-label", text: "Select" }));
    const who = el("div", { class: "who" });
    const identity = el("div", { class: "who-id" });
    if (message.role === "user") identity.append(monogram("user", "YO"));
    else identity.append(monogram(message.bot));
    identity.append(el("span", { class: "who-name", text: message.role === "user" ? "You" : botName(message.bot) }));
    who.append(identity);
    who.append(el("span", { class: "who-time", text: formatStamp(message.createdAt) }));
    who.append(pickWrap);
    bubble.append(who);
    if (message.selection) bubble.append(el("span", { class: "pill", text: "Selected: " + selectionLabel(message.selection) }));
    else if (message.text) {
      const prose = renderMarkdown(message.text);
      if (message.role === "user") bubble.append(prose);
      else {
        const body = el("div", { class: "card message-card" });
        body.append(prose);
        bubble.append(body);
      }
    }
    bubble.append(renderBlocks(message.blocks));
    if (message.role !== "user") {
      bubble.addEventListener("click", (event) => {
        if (event.target.closest("button, input, a, summary, textarea")) return;
        const card = event.target.closest("[data-card], .qa-card, .card:not(.message-card)");
        if (card) {
          openInspector(card.querySelector("h3") ? card.querySelector("h3").textContent : botName(message.bot), [inspectClone(card)]);
          return;
        }
        if (!message.blocks || message.blocks.length === 0) return;
        openInspector(botName(message.bot), [renderBlocks(message.blocks)]);
      });
    }
    log.append(bubble);
  }
  void hydrateMermaid(log);
  const focus = latestChatFocus();
  revealInChat(focus);
  requestAnimationFrame(() => revealInChat(latestChatFocus()));
}

function shortRole(role) {
  if (role === "Chief of Staff") return "Chief";
  if (role === "Compliance & Site Reliability") return "SRE";
  if (role === "Quality Assurance") return "QA";
  return role;
}

function paintSwitcher() {
  const bar = document.getElementById("bot-switcher");
  if (!bar) return;
  const bots = (state.snap && state.snap.bots) || [];
  if (bots.length === 0) return;
  bar.replaceChildren();
  const compact = window.innerWidth < 768 || document.body.getAttribute("data-inspect") === "open";
  for (const bot of bots) {
    const button = el("button", {
      type: "button",
      "aria-label": bot.role,
      "aria-pressed": bot.id === state.bot ? "true" : "false",
      onclick: async () => {
        state.bot = bot.id;
        state.chatPage = 1;
        writeUrl(true);
        state.snap = await api("/workspace?bot=" + encodeURIComponent(state.bot));
        await paint();
      },
    });
    button.append(monogram(bot.id));
    button.append(el("span", { class: "switcher-label", text: compact ? shortRole(bot.role) : bot.role }));
    bar.append(button);
  }
}
`;
}
