const device = /^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/iu;
const privateNames = new Set([
  '.git', '.hg', '.svn', '.codex', '.claude', '.aws', '.ssh', '.gnupg', '.config', '.venv',
  '.validation-tmp', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'node_modules', '__pycache__',
  '.next', 'dist', 'build', 'coverage', 'private', 'backups', '.npmrc', '.pypirc', '.netrc',
  'credentials', 'secrets', 'auth.json', 'id_ed25519', 'id_rsa',
]);

export function projectPathParts(path) {
  if (typeof path !== 'string' || !path || path.length > 1024) return null;
  const parts = path.split('/');
  if (parts.some(part => !part || part.startsWith(' ') || /[\\:*?"<>|\p{Cc}\p{Cs}]|[. ]$/u.test(part) ||
      device.test(part.split('.', 1)[0].trimEnd()) || /~\d+(?:\.|$)/u.test(part))) return null;
  return parts;
}

export function privateProjectPath(parts) {
  return parts.some(part => {
    const name = part.toLowerCase();
    return privateNames.has(name) || /^(?:\.env(?:\.|$)|credentials\.|secrets\.)/u.test(name) ||
      /\.(?:pem|key|p12|pfx|jks|sqlite|sqlite3|db|kdbx)$/u.test(name);
  });
}
