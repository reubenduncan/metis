import {dateText} from "../citations/dates.mjs";

const personalFields = ["given", "family", "suffix", "dropping-particle", "non-dropping-particle"];
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function text(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function dateParts(value) {
  const match = /^(-?\d{4,})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(value.trim());
  if (!match) return null;
  const parts = match.slice(1).filter(part => part !== undefined).map(Number);
  const [year, month = 1, day = 1] = parts;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return Number.isSafeInteger(year) && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1] ? parts : null;
}

function readDate(value) {
  const dates = value.split("/").map(dateParts);
  return dates.length <= 2 && dates.every(Boolean) ? {"date-parts": dates} : {literal: value};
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
  const labels = {author: "Author", editor: "Editor", translator: "Translator"};
  const label = labels[section.dataset.creators];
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
  add.onclick = () => {
    const row = append();
    updateOrder();
    row.querySelector('[data-name="given"]').focus();
  };
  return {
    element: section,
    label: section.querySelector("legend").textContent,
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
  const creators = new Map([...form.querySelectorAll("[data-creators]")]
    .map(section => [section.dataset.creators, creatorGroup(section, template)]));
  const keys = [...fields.keys(), ...creators.keys()];
  function fieldText(key, value) {
    if (key === "tags") return tags(value).join("\n");
    return fields.get(key)?.hasAttribute("data-date") ? dateText(value) : text(value);
  }
  function writeField(key, value) {
    if (fields.has(key)) fields.get(key).value = fieldText(key, value);
    else creators.get(key)?.write(value);
  }
  return {
    load(data) {
      for (const key of keys) writeField(key, data[key]);
    },
    apply(values, removed) {
      for (const [key, value] of Object.entries(values)) writeField(key, value);
      for (const key of removed) writeField(key, undefined);
    },
    reveal(keys) {
      for (const key of keys) {
        const details = (fields.get(key) ?? creators.get(key)?.element)?.closest("details");
        if (details) details.open = true;
      }
    },
    editable(allowed) {
      const canEdit = key => allowed === null || allowed.has(key);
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
      return fields.get(key)?.labels[0]?.textContent.trim() ?? creators.get(key)?.label ?? key;
    },
    describe(key, value) {
      if (value == null) return "No value";
      if (creators.has(key) && Array.isArray(value)) {
        return value.map(person => person?.literal || [person?.given, person?.family, person?.suffix].filter(Boolean).join(" "))
          .filter(Boolean).join(", ") || "No value";
      }
      return fieldText(key, value) || JSON.stringify(value);
    }
  };
}
