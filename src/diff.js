export function parseUnifiedDiff(diff = "") {
  const lines = [];
  let oldLine = null;
  let newLine = null;

  for (const raw of diff.split("\n")) {
    const header = raw.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      lines.push({ kind: "hunk", content: `@@${header[3]}`, raw, oldLine: null, newLine: null });
      continue;
    }
    if (oldLine === null || raw.startsWith("\\ No newline")) {
      if (raw) lines.push({ kind: "meta", content: raw, raw, oldLine: null, newLine: null });
      continue;
    }
    if (raw.startsWith("+")) {
      lines.push({ kind: "add", content: raw.slice(1), raw, oldLine: null, newLine });
      newLine += 1;
    } else if (raw.startsWith("-")) {
      lines.push({ kind: "remove", content: raw.slice(1), raw, oldLine, newLine: null });
      oldLine += 1;
    } else {
      const content = raw.startsWith(" ") ? raw.slice(1) : raw;
      lines.push({ kind: "context", content, raw, oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
  }

  return {
    lines,
    before: lines.filter((line) => line.kind !== "add"),
    after: lines.filter((line) => line.kind !== "remove"),
    additions: lines.filter((line) => line.kind === "add").length,
    deletions: lines.filter((line) => line.kind === "remove").length
  };
}

export function serializeForClient(change) {
  const parsed = parseUnifiedDiff(change.diff || "");
  return {
    path: change.new_path || change.old_path,
    oldPath: change.old_path,
    newPath: change.new_path,
    renamed: Boolean(change.renamed_file),
    deleted: Boolean(change.deleted_file),
    added: Boolean(change.new_file),
    collapsed: Boolean(change.collapsed),
    tooLarge: Boolean(change.too_large),
    diff: change.diff || "",
    ...parsed
  };
}

