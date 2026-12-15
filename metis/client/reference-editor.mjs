import {cslCreatorFields, cslItemTypes} from "../citations/bibliography.mjs";
import {dateText, readDate} from "../citations/dates.mjs";

const personalFields = ["given", "family", "suffix", "dropping-particle", "non-dropping-particle"];
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const roleName = role => role[0].toUpperCase() + role.slice(1).replaceAll("-", " ");
const hasCreators = value => Array.isArray(value) && value.length > 0;

function text(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function tags(value) {
  return Array.isArray(value) ? value.filter(tag => typeof tag === "string") : [];
}

function nameValues(person, mode) {
  const names = mode === "literal" ? ["literal"] : personalFields;
  return Object.fromEntries(names.map(key => [key, text(person?.[key]).trim()]).filter(([, value]) => value));
}

function creatorGroup(section, template) {
  const list = section.querySelector("[data-names]");
  const add = section.querySelector("[data-add]");
  const label = roleName(section.dataset.creators);
  const editors = new WeakMap();

  function updateOrder() {
    for (const [index, row] of [...list.children].entries()) {
      row.querySelector("legend").textContent = label + " " + (index + 1);
      row.querySelector("[data-up]").disabled = !row.previousElementSibling;
      row.querySelector("[data-down]").disabled = !row.nextElementSibling;
    }
  }
  function append(person) {
    const row = template.content.firstElementChild.cloneNode(true);
    const mode = row.querySelector("[data-name-type]");
    const initialMode = text(person?.literal).trim() ? "literal" : "person";
    const fields = [...row.querySelectorAll("[data-name]")];
    mode.value = initialMode;
    for (const input of fields) input.value = text(person?.[input.dataset.name]);
    function updateMode() {
      row.querySelector("[data-person]").hidden = mode.value === "literal";
      row.querySelector("[data-literal]").hidden = mode.value !== "literal";
    }
    mode.onchange = updateMode;
    updateMode();
    const up = row.querySelector("[data-up]"), down = row.querySelector("[data-down]");
    const move = (neighbor, position, control) => {
      neighbor?.[position](row);
      updateOrder();
      (control.disabled ? mode : control).focus();
    };
    up.onclick = () => move(row.previousElementSibling, "before", up);
    down.onclick = () => move(row.nextElementSibling, "after", down);
    row.querySelector("[data-remove]").onclick = () => {
      const next = row.nextElementSibling ?? row.previousElementSibling;
      row.remove();
      updateOrder();
      (next?.querySelector("[data-name-type]") ?? add).focus();
    };
    editors.set(row, () => {
      const current = nameValues(Object.fromEntries(fields.map(input => [input.dataset.name, input.value])), mode.value);
      if (person && mode.value === initialMode && same(current, nameValues(person, initialMode))) return person;
      if (!current.literal && !current.family && !current.given) return undefined;
      if (person && mode.value === initialMode) {
        const updated = {...person};
        for (const key of mode.value === "literal" ? ["literal"] : personalFields) delete updated[key];
        return {...updated, ...current};
      }
      return current;
    });
    list.append(row);
    return row;
  }
  function addName() {
    const row = append();
    updateOrder();
    row.querySelector('[data-name="given"]').focus();
  }
  add.onclick = addName;
  return {
    element: section,
    add: addName,
    write(values) {
      list.replaceChildren();
      if (Array.isArray(values)) for (const person of values) append(person);
      updateOrder();
    },
    read: () => [...list.children].map(row => editors.get(row)()).filter(Boolean),
    editable: editable => { section.disabled = !editable; }
  };
}

export function referenceEditor(form, template) {
  const fields = new Map([...form.querySelectorAll("[data-field]")].map(control => [control.dataset.field, control]));
  fields.get("type").list.replaceChildren(...cslItemTypes.map(type => new Option(type)));
  const container = form.querySelector("[data-creator-groups]");
  const groupTemplate = form.querySelector("#creatorGroup");
  const creators = new Map([...container.querySelectorAll("[data-creators]")]
    .map(section => [section.dataset.creators, creatorGroup(section, template)]));
  const specialistRoles = cslCreatorFields.filter(role => !creators.has(role));
  const picker = form.querySelector("[data-creator-picker]");
  const roleSelect = picker.querySelector("[data-creator-role]");
  const addRole = picker.querySelector("[data-add-role]");
  const keys = [...fields.keys(), ...cslCreatorFields];
  let allowed = null;
  const canEdit = key => allowed === null || allowed.has(key);
  for (const role of specialistRoles) roleSelect.add(new Option(roleName(role), role));
  roleSelect.onchange = () => { addRole.disabled = !roleSelect.value; };
  addRole.onclick = () => groupFor(roleSelect.value, true)?.add();

  function groupFor(role, create) {
    const existing = creators.get(role);
    if (existing || !create || !specialistRoles.includes(role)) return existing;
    const section = groupTemplate.content.firstElementChild.cloneNode(true);
    const label = roleName(role);
    section.dataset.creators = role;
    section.querySelector("legend").textContent = label + "s";
    section.querySelector("[data-add]").textContent = "Add " + label.toLowerCase();
    container.append(section);
    const group = creatorGroup(section, template);
    group.editable(canEdit(role));
    creators.set(role, group);
    return group;
  }
  function fieldText(key, value) {
    if (key === "tags") return tags(value).join("\n");
    return fields.get(key)?.hasAttribute("data-date") ? dateText(value) : text(value);
  }
  function writeField(key, value) {
    if (fields.has(key)) fields.get(key).value = fieldText(key, value);
    else groupFor(key, hasCreators(value))?.write(value);
  }
  return {
    load(data, previous) {
      if (!previous) {
        for (const role of specialistRoles) {
          if (hasCreators(data[role])) continue;
          creators.get(role)?.element.remove();
          creators.delete(role);
        }
        roleSelect.value = "";
        addRole.disabled = true;
      }
      for (const key of keys) {
        if (!previous || !same(previous[key], data[key])) writeField(key, data[key]);
      }
    },
    apply(values, removed) {
      for (const [key, value] of Object.entries(values)) writeField(key, value);
      for (const key of removed) writeField(key, undefined);
    },
    reveal(keys) {
      for (const key of keys) {
        const details = (fields.get(key) ?? groupFor(key, true)?.element)?.closest("details");
        if (details) details.open = true;
      }
    },
    editable(editableFields) {
      allowed = editableFields;
      picker.hidden = allowed !== null;
      for (const [key, control] of fields) control.disabled = !canEdit(key);
      for (const [key, group] of creators) group.editable(canEdit(key));
    },
    snapshot: data => Object.fromEntries(keys.filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]])),
    read(original, review) {
      const data = {}, fieldsToSet = {}, removeFields = [];
      function choose(key, value, changed) {
        if (value !== undefined) data[key] = value;
        if (review ? !review.has(key) : !changed) return;
        if (value !== undefined) fieldsToSet[key] = value;
        else if (Object.hasOwn(original, key) || review?.has(key)) removeFields.push(key);
      }
      for (const [key, control] of fields) {
        const value = control.value.trim();
        if (key === "tags") {
          const names = value.split(/\r?\n/).map(tag => tag.trim()).filter(Boolean);
          choose(key, names, !same(names, tags(original[key])));
        } else {
          choose(key, value ? (control.hasAttribute("data-date") ? readDate(value) : value) : undefined,
            value !== fieldText(key, original[key]).trim());
        }
      }
      for (const [key, group] of creators) {
        const values = group.read();
        const baseline = Array.isArray(original[key]) ? original[key] : [];
        choose(key, values.length ? values : undefined, !same(values, baseline));
      }
      return {data, fields: fieldsToSet, removeFields};
    },
    label(key) {
      return fields.get(key)?.labels[0]?.textContent.trim() ?? (cslCreatorFields.includes(key) ? roleName(key) + "s" : key);
    },
    describe(key, value) {
      if (value == null) return "No value";
      if (cslCreatorFields.includes(key) && Array.isArray(value)) {
        return value.map(person => person?.literal || [person?.given, person?.family, person?.suffix].filter(Boolean).join(" "))
          .filter(Boolean).join(", ") || "No value";
      }
      return fieldText(key, value) || JSON.stringify(value);
    }
  };
}
