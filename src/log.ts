/**
 * Logging that cannot leak the signing key. Every message passes through
 * `redact` against the process's registered secrets before it is written.
 *
 * Everything goes to STDERR, never stdout: when this server speaks MCP over
 * stdio, stdout IS the protocol channel and a stray log line corrupts it.
 */
const secrets: string[] = [];

export function registerSecret(value: string): void {
  if (value) secrets.push(value);
}

export function redact(input: string, against: string[] = secrets): string {
  let out = input;
  for (const s of against) {
    if (!s) continue;
    out = out.split(s).join('[redacted]');
  }
  return out;
}

function write(level: string, message: string): void {
  process.stderr.write(`${new Date().toISOString()} ${level} ${redact(message)}\n`);
}

export const log = {
  info: (m: string) => write('INFO', m),
  warn: (m: string) => write('WARN', m),
  error: (m: string) => write('ERROR', m),
};
