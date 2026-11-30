type Log = (message: string) => void;
function elapsed(start: number): string {
  const seconds = Math.floor((Date.now() - start) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Stage-only heartbeats: never include command input, credentials or error bodies. */
export async function progress<T>(label: string, action: () => Promise<T>, log: Log = console.log): Promise<T> {
  const start = Date.now();
  log(`→ ${label}`);
  const timer = setInterval(() => log(`  Still working: ${label} (${elapsed(start)} elapsed)`), 15_000);
  timer.unref?.();
  try {
    const result = await action();
    log(`✓ ${label} (${elapsed(start)})`);
    return result;
  } catch (error) {
    log(`✗ ${label} (${elapsed(start)})`);
    throw error;
  } finally {
    clearInterval(timer);
  }
}
