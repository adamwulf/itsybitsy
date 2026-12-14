/**
 * The directory name Claude Code gives a working directory, under
 * `~/.claude/projects` and its scratchpad root: every character that is not an
 * ASCII letter or digit becomes `-`. ib must match it exactly, because an
 * agent's sandbox grants write access to the directory by this name.
 */
export function encodeClaudeProjectPath(path: string): string {
  const encoded = path.replace(/[^A-Za-z0-9]/g, "-");
  if (encoded.length <= 200) return encoded;
  // Claude truncates long directory names and appends the base-36 path hash.
  let hash = 0;
  for (let index = 0; index < path.length; index++) {
    hash = (Math.imul(31, hash) + path.charCodeAt(index)) | 0;
  }
  return `${encoded.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}
