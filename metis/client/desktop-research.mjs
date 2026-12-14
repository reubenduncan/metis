const el = id => document.getElementById(id);

export function desktopResearchControl(desktop, refreshCapabilities) {
  const template = el("desktopResearchTemplate");
  template.replaceWith(template.content);
  const dialog = el("desktopResearch"), form = el("desktopResearchForm"), status = el("desktopResearchStatus");
  const open = el("openDesktopResearch"), save = el("saveDesktopModel"), remove = el("removeDesktopModel");
  const endpoint = el("desktopModelEndpoint"), model = el("desktopModelName"), key = el("desktopModelKey");
  const reasoningEffort = el("desktopModelReasoningEffort");
  const clearKey = el("desktopClearModelKey");
  open.hidden = false;
  el("closeDesktopResearch").onclick = () => dialog.close();
  dialog.onclose = () => { key.value = ""; };

  function show(settings) {
    form.hidden = Boolean(settings.managed);
    endpoint.value = settings.endpoint ?? "";
    model.value = settings.model ?? "";
    reasoningEffort.value = settings.reasoningEffort ?? "";
    clearKey.checked = false;
    el("desktopClearModelKeyLabel").hidden = !settings.hasKey;
    el("desktopModelKeyHint").textContent = settings.hasKey
      ? "Leave blank to keep the saved key for this endpoint." : "Metis protects API keys using the system credential store.";
    remove.hidden = !settings.endpoint && !settings.warning;
    status.textContent = settings.managed
      ? settings.model ? "The installation manages " + settings.model + "." : "The installation manages the research provider."
      : settings.warning ?? "";
  }

  open.onclick = async () => {
    if (open.disabled) return;
    open.disabled = true;
    form.hidden = true;
    status.textContent = "Loading settings…";
    dialog.showModal();
    try { show(await desktop.researchSettings()); }
    catch (error) { status.textContent = error.message; }
    finally { open.disabled = false; }
  };
  async function update(input) {
    if (save.disabled) return;
    open.disabled = save.disabled = remove.disabled = true;
    status.textContent = "Saving…";
    key.value = "";
    try {
      show(await desktop.saveResearchSettings(input));
      await refreshCapabilities();
      status.textContent = input ? "Model saved." : "Model removed.";
    } catch (error) {
      status.textContent = error.message;
    } finally { open.disabled = save.disabled = remove.disabled = false; }
  }
  form.onsubmit = event => {
    event.preventDefault();
    void update({endpoint: endpoint.value, model: model.value, reasoningEffort: reasoningEffort.value,
      key: key.value, clearKey: clearKey.checked});
  };
  remove.onclick = () => void update(null);
}
