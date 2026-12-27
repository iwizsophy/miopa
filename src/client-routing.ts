import type { ClientRegistries, Manager } from "./doctor-client";

export function httpUrl(value: string, base?: URL): URL | undefined {
  if (!URL.canParse(value, base)) return undefined;
  const url = new URL(value, base);
  return ["http:", "https:"].includes(url.protocol) ? url : undefined;
}

export function registryUrl(value: string): URL {
  const url = httpUrl(value);
  if (!url) throw new Error("Expected an HTTP(S) registry URL in the configuration.");
  url.username = url.password = url.search = url.hash = "";
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

export function registryScope(client: ClientRegistries, name: string) {
  const scope = name.startsWith("@") ? name.split("/")[0] : "";
  if (client.scopes.has(scope)) return scope;
  return client.defaultScope && client.scopes.has(client.defaultScope) ? client.defaultScope : undefined;
}

export function clientRegistry(client: ClientRegistries, name: string): URL {
  const scope = registryScope(client, name);
  return registryUrl(scope ? client.scopes.get(scope)! : client.registry);
}

export function lockedUrl(value: string, selected: URL, client: ClientRegistries, manager: Manager): URL | undefined {
  return lockedRoute(value, selected, client, manager).url;
}

export function lockedRoute(value: string, selected: URL, client: ClientRegistries, manager: Manager) {
  const url = httpUrl(value, selected);
  if (!url || manager === "pnpm" || !/^https?:/i.test(value)) return { url, rewritten: false };
  const replace = client.replaceRegistryHost;
  const match = replace === "npmjs" ? "registry.npmjs.org" : replace;
  if (replace !== "never" && (replace === "always" || url.hostname === match)) {
    const registry = registryUrl(client.registry);
    // npm rebinds registry lock URLs to its default registry, independently of scope lookup.
    const prefix = registry.pathname;
    registry.pathname = url.pathname.startsWith(prefix) ? url.pathname : prefix + url.pathname.slice(1);
    return { url: registry, rewritten: true };
  }
  return { url, rewritten: false };
}
