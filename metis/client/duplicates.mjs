const el = id => document.getElementById(id);
const titleFor = item => [item.title, item.creator, item.date, item.type, item.doi].filter(Boolean).join(" · ");

function button(label, onclick) {
  const control = document.createElement("button");
  control.type = "button";
  control.textContent = label;
  control.onclick = onclick;
  return control;
}

export function duplicateDialog({json, openReference, refresh}) {
  const dialog = el("duplicatesDialog"), kind = el("duplicateKind");
  const status = el("duplicateStatus");
  const groupsList = el("duplicateGroups"), memberList = el("duplicateMembers");
  const moreGroups = el("moreDuplicateGroups"), moreMembers = el("moreDuplicateMembers");
  let groups = [], members = [], nextGroup, nextMember, group, keeper, timer;
  let groupRequest = 0, memberRequest = 0, writable = false, working = false, attempt;

  async function run(task) {
    try { await task(); }
    catch (error) { if (dialog.open) status.textContent = error.message; }
  }

  function renderGroups() {
    groupsList.replaceChildren();
    for (const entry of groups) {
      const row = document.createElement("li");
      const control = button(entry.title + " · " + entry.count + " references", () => run(async () => {
        status.textContent = "";
        keeper = null;
        group = entry;
        members = [];
        renderGroups();
        renderMembers();
        await loadMembers();
      }));
      if (entry.key === group?.key) control.setAttribute("aria-current", "true");
      const identifier = document.createElement("small");
      identifier.textContent = entry.identifier ?? "";
      row.append(control, identifier);
      groupsList.append(row);
    }
    el("duplicateEmpty").hidden = groups.length > 0;
    moreGroups.hidden = !nextGroup;
  }

  function renderMembers() {
    const section = el("duplicateComparison");
    section.hidden = !group;
    el("duplicateComparisonHeading").textContent = group?.identifier || "Matching references";
    el("keepDuplicateHint").hidden = !writable || members.length < 2;
    memberList.replaceChildren();
    for (const item of members) {
      const row = document.createElement("li");
      const title = document.createElement("span");
      title.textContent = titleFor(item);
      row.append(title, button("Open " + item.title, () => run(async () => {
        dialog.close();
        await openReference(item.id);
      })));
      if (writable && (members.length > 1 || nextMember)) {
        const radio = document.createElement("input"), label = document.createElement("label");
        radio.type = "radio";
        radio.name = "retainedDuplicate";
        radio.checked = keeper === item.id;
        radio.disabled = working;
        label.append(radio, "Keep " + item.title);
        radio.onchange = () => {
          keeper = item.id;
          for (const control of memberList.querySelectorAll("[data-archive]")) {
            control.disabled = working || control.dataset.archive === keeper;
          }
        };
        const archive = button("Archive " + item.title, () => run(() => mark(item)));
        archive.dataset.archive = item.id;
        archive.disabled = working || !keeper || keeper === item.id;
        row.append(label, archive);
      }
      memberList.append(row);
    }
    moreMembers.hidden = !nextMember;
    el("duplicateResolved").hidden = !group || !members.length || members.length >= 2 || Boolean(nextMember);
  }

  async function loadGroups(append = false) {
    const request = ++groupRequest;
    const params = new URLSearchParams({kind: kind.value});
    if (append && nextGroup) params.set("after", nextGroup);
    const result = await json("/duplicates?" + params);
    if (!dialog.open || request !== groupRequest) return;
    const entries = append ? [...groups, ...result.groups] : result.groups;
    groups = [...new Map(entries.map(entry => [entry.key, entry])).values()];
    nextGroup = result.next;
    renderGroups();
  }

  async function loadMembers(append = false) {
    if (!group) return;
    const request = ++memberRequest;
    const params = new URLSearchParams({kind: kind.value});
    if (append && nextMember) params.set("after", nextMember);
    const result = await json("/duplicates/" + group.key + "?" + params);
    if (!dialog.open || request !== memberRequest) return;
    members = append ? [...members, ...result.items] : result.items;
    nextMember = result.next;
    if (!members.some(item => item.id === keeper)) keeper = null;
    renderMembers();
  }

  async function mark(archived) {
    const retained = members.find(item => item.id === keeper);
    if (!retained || archived.id === retained.id || working) return;
    const body = JSON.stringify({baseRevision: archived.revision, target: retained.id, targetRevision: retained.revision});
    const path = "/items/" + archived.id + "/duplicate";
    if (attempt?.body !== body || attempt.path !== path) attempt = {body, path, key: crypto.randomUUID()};
    working = kind.disabled = true;
    renderMembers();
    try {
      await json(path, {method: "PUT", body, headers: {"idempotency-key": attempt.key}});
      attempt = null;
      status.textContent = "Duplicate archived.";
      await Promise.all([loadGroups(), loadMembers(), refresh()]);
    } catch (error) {
      if (error.status === 409) await Promise.all([loadGroups(), loadMembers()]);
      throw error;
    } finally {
      working = kind.disabled = false;
      renderMembers();
    }
  }

  async function reset() {
    group = keeper = nextGroup = nextMember = null;
    ++memberRequest;
    groups = members = [];
    status.textContent = "";
    el("duplicateEmpty").hidden = true;
    groupsList.replaceChildren();
    moreGroups.hidden = true;
    renderMembers();
    await loadGroups();
  }

  el("openDuplicates").onclick = () => {
    dialog.showModal();
    void run(reset);
  };
  el("closeDuplicates").onclick = () => dialog.close();
  kind.onchange = () => run(reset);
  moreGroups.onclick = () => run(() => loadGroups(true));
  moreMembers.onclick = () => run(() => loadMembers(true));
  return {
    setWritable(allowed) { writable = allowed; },
    refresh() {
      if (!dialog.open || working) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (dialog.open && !working) void run(() => Promise.all([loadGroups(), loadMembers()]));
      }, 150);
    }
  };
}
