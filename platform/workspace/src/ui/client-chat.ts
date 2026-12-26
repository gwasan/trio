export function workspaceClientChat(): string {
  return `function renderBlocks(blocks) {
  const wrap = el("div", { class: "stack" });
  for (const block of blocks || []) {
    const payload = block.payload || {};
    if (block.kind === "option-card") wrap.append(renderCard(payload));
    else if (block.kind === "plan") {
      const card = el("details", { class: "card fold" });
      card.append(el("summary", { text: "Plan and acceptance criteria" }));
      if (payload.humanGoal || payload.request) card.append(el("p", { text: "Human goal: " + (payload.humanGoal || payload.request) }));
      if (payload.engineeringBrief) card.append(el("p", { text: payload.engineeringBrief }));
      for (const item of payload.criteria || []) card.append(el("p", { text: item }));
      wrap.append(card);
    } else if (block.kind === "qa-evidence") {
      const card = el("div", { class: "card" }, [
        el("h3", { text: "QA evidence" }),
        pill(payload.verdict || "pending", statusTone(payload.verdict)),
      ]);
      for (const item of payload.evidence || []) card.append(el("p", { text: (item.assertion || "") + " (" + (item.status || "") + ")" }));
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
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: "Shipped" }),
        payload.liveUrl ? chipLink("Live", payload.liveUrl) : el("p", { text: "Live URL pending" }),
        payload.pullUrl ? chipLink(shortRef(payload.pullUrl, "PR"), payload.pullUrl) : el("span"),
        pill("QA " + (payload.qaVerdict || "pending"), statusTone(payload.qaVerdict)),
      ]));
    } else if (block.kind === "custom-bot") {
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: payload.role || "Custom bot" }),
        el("p", { class: "muted", text: payload.skills || "" }),
      ]));
    } else if (block.kind === "handoff") {
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: "Written handoff" }),
        el("p", { text: (payload.sourceTeam || "") + " to " + (payload.targetTeam || "") }),
        payload.issueUrl ? chipLink(shortRef(payload.issueUrl, "Issue"), payload.issueUrl) : el("p", { text: payload.summary || "" }),
      ]));
    } else {
      wrap.append(el("div", { class: "card" }, [
        el("h3", { text: payload.state || block.kind }),
        el("p", { text: payload.stage || payload.text || "" }),
      ]));
    }
  }
  return wrap;
}

function renderCard(card) {
  const box = el("div", { class: "card", "data-card": card.id });
  box.append(el("h3", { text: card.title || "Decision" }));
  box.append(el("p", { text: card.prompt || "" }));
  const selected = new Set();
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
      button.append(el("span", { class: "rank", text: String(option.rank || "") }));
      button.append(document.createTextNode(" " + option.label + (option.recommended ? " · Primary / Recommended" : "")));
      if (option.detail) button.append(el("div", { text: option.detail }));
      button.addEventListener("click", async () => {
        if (card.mode === "multi") {
          if (selected.has(option.id)) selected.delete(option.id);
          else selected.add(option.id);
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
    const input = el("input", { type: "text", placeholder: "Optional custom answer" });
    box.append(input);
    box.append(el("button", { class: "ghost", type: "button", text: "Send custom", onclick: () => choose(card.id, [], false, input.value) }));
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
  state.chat = await api("/messages?" + chatParams());
}

function paintChatToolbar() {
  const bar = document.getElementById("chat-toolbar");
  bar.replaceChildren();
  const search = el("input", { type: "search", "aria-label": "Search chat", placeholder: "Search chat" });
  search.value = state.chatQuery;
  const applySearch = async () => {
    state.chatQuery = search.value.trim();
    state.chatPage = 1;
    writeUrl(true);
    await loadChat();
    paintChat();
  };
  search.addEventListener("change", applySearch);
  search.addEventListener("keydown", async (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      await applySearch();
    }
  });
  bar.append(search);
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Load earlier",
    onclick: async () => {
      const pages = Math.max(1, Math.ceil(((state.chat && state.chat.total) || 0) / state.chatPageSize));
      if (state.chatPage >= pages) return;
      state.chatPage += 1;
      writeUrl(true);
      await loadChat();
      paintChat();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Jump to latest",
    onclick: async () => {
      state.chatPage = 1;
      writeUrl(true);
      await loadChat();
      paintChat();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: state.chatArchived ? "Hide archived" : "Show archived",
    onclick: async () => {
      state.chatArchived = !state.chatArchived;
      state.chatPage = 1;
      writeUrl(true);
      await loadChat();
      paintChat();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Archive selected",
    onclick: async () => {
      const ids = selectedIds(state.chatSelected);
      if (ids.length === 0) return;
      await api("/messages/archive", { method: "POST", body: JSON.stringify({ ids }) });
      state.chatSelected = {};
      await loadChat();
      paintChat();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Purge selected",
    onclick: async () => {
      const ids = selectedIds(state.chatSelected);
      await purgeSelected("/messages/purge", ids, "messages");
      state.chatSelected = {};
      await loadChat();
      paintChat();
    },
  }));
}

function paintChat() {
  paintChatToolbar();
  const log = document.getElementById("chat-log");
  log.replaceChildren();
  const messages = (state.chat && state.chat.items) || [];
  if (messages.length === 0) log.append(el("p", { class: "empty", text: "No messages yet. Send a request to start." }));
  for (const message of messages) {
    const bubble = el("div", { class: "bubble " + message.role, "data-message": message.id });
    const pick = el("input", { type: "checkbox", "aria-label": "Select chat item" });
    pick.checked = !!state.chatSelected[message.id];
    pick.addEventListener("change", () => { state.chatSelected[message.id] = pick.checked; });
    const who = el("div", { class: "who" });
    who.append(el("span", { text: message.role === "user" ? "You" : botName(message.bot) }));
    who.append(el("span", { text: (message.createdAt || "").replace("T", " ").slice(0, 16) }));
    bubble.append(pick);
    bubble.append(who);
    if (message.selection) bubble.append(el("span", { class: "pill", text: "Selected: " + selectionLabel(message.selection) }));
    else if (message.text) bubble.append(renderMarkdown(message.text));
    bubble.append(renderBlocks(message.blocks));
    log.append(bubble);
  }
  log.scrollTop = log.scrollHeight;
}

function paintSwitcher() {
  const bar = document.getElementById("bot-switcher");
  bar.replaceChildren();
  const bots = (state.snap && state.snap.bots) || [];
  for (const bot of bots) {
    bar.append(el("button", {
      type: "button",
      text: bot.role,
      "aria-pressed": bot.id === state.bot ? "true" : "false",
      onclick: async () => {
        state.bot = bot.id;
        state.chatPage = 1;
        writeUrl(true);
        state.snap = await api("/workspace?bot=" + encodeURIComponent(state.bot));
        await paint();
      },
    }));
  }
}
`;
}
