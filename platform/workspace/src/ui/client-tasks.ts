export function workspaceClientTasks(): string {
  return `function taskParams() {
  const params = new URLSearchParams();
  params.set("page", String(state.taskPage));
  params.set("pageSize", String(state.taskPageSize));
  params.set("sort", state.taskSort);
  if (state.taskQuery) params.set("q", state.taskQuery);
  if (state.taskStatus && state.taskStatus !== "all") params.set("status", state.taskStatus);
  if (state.taskArchived) params.set("archived", "1");
  return params.toString();
}

async function loadTasks() {
  const generation = ++taskLoadGeneration;
  const query = taskParams();
  const payload = await api("/tasks?" + query);
  if (generation !== taskLoadGeneration) return false;
  state.tasks = payload;
  return true;
}

async function reloadTasks() {
  if (await loadTasks()) paintTasks();
}

function paintTaskToolbar() {
  const bar = document.getElementById("task-toolbar");
  bar.replaceChildren();
  const search = el("input", { type: "search", "aria-label": "Search tasks", placeholder: "Search tasks" });
  search.value = state.taskQuery;
  const applySearch = async () => {
    state.taskQuery = search.value.trim();
    state.taskPage = 1;
    writeUrl(true);
    await reloadTasks();
  };
  search.addEventListener("change", applySearch);
  search.addEventListener("keydown", async (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      await applySearch();
    }
  });
  bar.append(search);
  bar.append(sortSelect(state.taskSort, async (value) => {
    state.taskSort = value;
    state.taskPage = 1;
    writeUrl(true);
    await reloadTasks();
  }));
  for (const status of [["all", "All"], ["progress", "In progress"], ["passed", "Passed"], ["failed", "Failed"]]) {
    bar.append(el("button", {
      type: "button",
      class: "ghost",
      text: status[1],
      "aria-pressed": state.taskStatus === status[0] ? "true" : "false",
      onclick: async () => {
        state.taskStatus = status[0];
        state.taskPage = 1;
        writeUrl(true);
        await reloadTasks();
      },
    }));
  }
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: state.taskArchived ? "Hide archived" : "Show archived",
    onclick: async () => {
      state.taskArchived = !state.taskArchived;
      state.taskPage = 1;
      writeUrl(true);
      await reloadTasks();
    },
  }));
  if (((state.tasks && state.tasks.items) || []).length === 0) return;
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Select failed",
    onclick: () => {
      for (const task of (state.tasks && state.tasks.items) || []) {
        if (isFailedRow(task)) state.taskSelected[task.id] = true;
      }
      paintTasks();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Older than 30 days",
    onclick: () => {
      for (const task of (state.tasks && state.tasks.items) || []) {
        if (olderThan30d(task.updatedAt)) state.taskSelected[task.id] = true;
      }
      paintTasks();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Archive selected",
    onclick: async () => {
      const ids = selectedIds(state.taskSelected);
      if (ids.length === 0) return;
      await api("/tasks/archive", { method: "POST", body: JSON.stringify({ ids }) });
      state.taskSelected = {};
      await reloadTasks();
    },
  }));
  bar.append(el("button", {
    type: "button",
    class: "ghost",
    text: "Purge selected",
    onclick: async () => {
      await purgeSelected("/tasks/purge", selectedIds(state.taskSelected), "tasks");
      state.taskSelected = {};
      await reloadTasks();
    },
  }));
}

function paintTasks() {
  paintTaskToolbar();
  const list = document.getElementById("task-list");
  list.replaceChildren();
  const items = (state.tasks && state.tasks.items) || [];
  if (items.length === 0) list.append(el("div", { class: "card empty-card" }, [
    el("h3", { text: "No tasks yet" }),
    el("p", { class: "empty", text: "Approve a plan in Chat to start delivery." }),
  ]));
  for (const task of items) {
    const card = el("article", { class: "card", "data-task": task.id });
    const pick = el("input", { type: "checkbox", "aria-label": "Select task" });
    pick.checked = !!state.taskSelected[task.id];
    pick.addEventListener("change", () => { state.taskSelected[task.id] = pick.checked; });
    card.append(cardHead(task.title, pick));
    const meta = el("div", { class: "row-actions" });
    meta.append(pill(statusLabel(task.status), statusTone(task.status)));
    if (showQaPill(task.status, task.qaVerdict)) meta.append(pill(qaLabel(task.qaVerdict), statusTone(task.qaVerdict)));
    meta.append(el("span", { class: "muted", text: formatStamp(task.updatedAt) }));
    card.append(meta);
    const links = el("div", { class: "row-actions" });
    if (task.issueUrl) links.append(chipLink(shortRef(task.issueUrl, "Issue"), task.issueUrl));
    if (task.pullUrl) links.append(chipLink(shortRef(task.pullUrl, "PR"), task.pullUrl));
    card.append(links);
    card.addEventListener("click", (event) => {
      if (event.target.closest("input, a, button, summary")) return;
      const inspect = [
        pill(statusLabel(task.status), statusTone(task.status)),
        el("p", { class: "muted", text: formatStamp(task.updatedAt) }),
      ];
      if (showQaPill(task.status, task.qaVerdict)) inspect.push(pill(qaLabel(task.qaVerdict), statusTone(task.qaVerdict)));
      const inspectLinks = el("div", { class: "row-actions" });
      if (task.issueUrl) inspectLinks.append(chipLink(shortRef(task.issueUrl, "Issue"), task.issueUrl));
      if (task.pullUrl) inspectLinks.append(chipLink(shortRef(task.pullUrl, "PR"), task.pullUrl));
      if (inspectLinks.childNodes.length > 0) inspect.push(inspectLinks);
      const rows = evidenceRows(task.qaEvidence, true);
      if (rows) inspect.push(rows);
      openInspector(task.title || "Task", inspect);
    });
    if (task.qaEvidence) {
      const rows = evidenceRows(task.qaEvidence, true);
      if (rows) card.append(rows);
      const fold = el("details", { class: "fold" });
      const summary = el("summary", { text: "Show raw logs" });
      fold.append(summary);
      fold.addEventListener("toggle", () => { summary.textContent = fold.open ? "Hide raw logs" : "Show raw logs"; });
      if (rows) {
        let evidence = [];
        try { evidence = JSON.parse(task.qaEvidence); } catch { evidence = []; }
        for (const item of evidence) fold.append(el("p", { text: (item.assertion || item.name || "check") + " · " + evidenceLabel(item.status) }));
      } else {
        fold.append(el("p", { class: "muted", text: "Evidence is stored with this task." }));
      }
      card.append(fold);
    }
    list.append(card);
  }
  pager(document.getElementById("task-pager"), state.taskPage, (state.tasks && state.tasks.total) || 0, state.taskPageSize, async (page) => {
    state.taskPage = page;
    writeUrl(true);
    await reloadTasks();
  }, async (pageSize) => {
    state.taskPageSize = pageSize;
    state.taskPage = 1;
    writeUrl(true);
    await reloadTasks();
  });
}
`;
}
