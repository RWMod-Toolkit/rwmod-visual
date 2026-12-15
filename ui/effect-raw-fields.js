export function effectFieldIdentity(key, specs) {
  const lower = String(key).trim().toLocaleLowerCase("en");
  return (specs.find((spec) => [spec.key, ...(spec.aliases ?? [])].some((name) => name.toLocaleLowerCase("en") === lower))?.key ?? lower).toLocaleLowerCase("en");
}

export function effectRawRows(entries, specs) {
  const counts = new Map();
  return entries.map((entry) => {
    const identity = effectFieldIdentity(entry.key, specs);
    const occurrence = (counts.get(identity) ?? 0) + 1;
    counts.set(identity, occurrence);
    const comment = /\s+[;#].*$/u.exec(entry.value)?.[0] ?? /^(?:;|#(?=\s)).*$/u.exec(entry.value)?.[0] ?? "";
    return { key: entry.key, value: comment ? entry.value.slice(0, -comment.length) : entry.value, comment, identity, occurrence };
  });
}

export function effectiveRawRow(entries, spec, specs) {
  const rows = effectRawRows(entries, specs);
  for (const key of [spec.key, ...(spec.aliases ?? [])]) {
    const row = rows.findLast((item) => item.key.toLocaleLowerCase("en") === key.toLocaleLowerCase("en"));
    if (row) return row;
  }
}

/** 从后向前修改原条目，避免 remove/rename 使尚未处理的 occurrence 漂移。 */
export function effectRawEdits(name, original, changed, additions, specs, formEdits = []) {
  const edits = [];
  const touched = new Set();
  for (let index = original.length - 1; index >= 0; index -= 1) {
    const before = original[index]; const after = changed[index];
    if (!after) throw new Error("原文字段列表已变化，请重新读取");
    const renamed = after.key !== before.key;
    if (!after.remove && !renamed && after.value === before.value) continue;
    touched.add(before.identity);
    if (after.remove) { edits.push({ op: "remove", name, key: before.key, occurrence: before.occurrence }); continue; }
    if (after.value !== before.value) edits.push({ op: "set", name, key: before.key, occurrence: before.occurrence, value: after.value });
    if (renamed) {
      touched.add(effectFieldIdentity(after.key, specs));
      edits.push({ op: "rename", name, key: before.key, occurrence: before.occurrence, newKey: after.key });
    }
  }
  const counts = new Map();
  for (const row of changed.filter((row) => !row.remove)) {
    const identity = effectFieldIdentity(row.key, specs);
    counts.set(identity, (counts.get(identity) ?? 0) + 1);
  }
  for (const row of additions) {
    if (!row.key.trim() && !row.value && !row.remove) continue;
    if (row.remove) continue;
    if (!row.key.trim()) throw new Error("新增字段必须填写字段名");
    const identity = effectFieldIdentity(row.key, specs);
    const occurrence = (counts.get(identity) ?? 0) + 1;
    touched.add(identity); counts.set(identity, occurrence);
    edits.push({ op: "set", name, key: row.key.trim(), occurrence, value: row.value });
  }
  if (formEdits.some((edit) => touched.has(effectFieldIdentity(edit.key, specs)))) throw new Error("同一字段在属性面板和原文条目中都被修改，请先预览一侧的修改");
  return [...formEdits, ...edits];
}
