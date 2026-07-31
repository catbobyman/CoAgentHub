// Integration-test harness: child_process pipes are intentionally not TTYs.
// Mark only the public process streams as terminals so the real CLI entrypoint
// exercises its interactive branch while the parent can still feed/capture it.
Object.defineProperty(process.stdin, 'isTTY', { value: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true });
