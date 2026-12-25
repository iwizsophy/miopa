// These tests create real SQLite caches, archives and servers. Under parallel
// load on Windows, a five-second timeout can start teardown while the cache
// is still open. Keep the normal timeout for other platforms and unit tests.
export const releaseCacheTestOptions = process.platform === "win32" ? { timeout: 15_000 } : {};
