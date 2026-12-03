// Purpose: Parse agent-browser accessibility snapshot entries.
// Artifact discovery now uses exact-turn DOM capture in response-capture.mjs.
// The driver emits a JSON-quoted accessible name, bracketed attributes (URL last),
// then an optional Rust-debug-quoted hint, cursor metadata and ": value".
const quotedName = String.raw`"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"`;
const head = String.raw`^([ \t]*- (\S+)(?: (${quotedName}))? \[((?:[^,\]\s]+, )*ref=(e\d+))(?:, url=\S*)?\])`;
const entry = new RegExp(head);
const hint = new RegExp(head + String.raw` hint="(?:\\.|[^"\\\n])*"`, "gm");

export function stripSnapshotHints(snapshot) {
  return snapshot.includes(' hint="') ? snapshot.replace(hint, "$1") : snapshot;
}

export function parseSnapshotEntries(snapshot) {
  return stripSnapshotHints(String(snapshot || ""))
    .split("\n")
    .map((line, lineIndex) => {
      const match = entry.exec(line);
      if (!match) return undefined;
      const [, prefix, kind, name, attrs, ref] = match;
      const value = line.slice(prefix.length).match(/^(?: [\w-]+ \[[^\]]*\])?:\s*(.+)$/)?.[1].trim();
      return {
        line,
        lineIndex,
        ref: `@${ref}`,
        kind,
        label: name ? JSON.parse(name) : undefined,
        value,
        disabled: /(?:^|, )disabled(?:, |$)/.test(attrs),
      };
    })
    .filter(Boolean);
}
