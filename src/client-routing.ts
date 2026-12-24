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

export function clientRegistry(client: ClientRegistries, name: string): URL {
  const scope = name.startsWith("@") ? name.split("/")[0] : "";
  return registryUrl(client.scopes.get(scope) ?? client.scopes.get(client.defaultScope ?? "") ?? client.registry);
}

export function lockedUrl(value: string, selected: URL, client: ClientRegistries, manager: Manager): URL | undefined {
  const url = httpUrl(value, selected);
  if (!url || manager === "pnpm" || !/^https?:/i.test(value)) return url;
  const replace = client.replaceRegistryHost;
  const match = replace === "npmjs" ? "registry.npmjs.org" : replace;
  if (replace !== "never" && (replace === "always" || url.hostname === match)) {
    const registry = registryUrl(client.registry);
    // npm rebinds registry lock URLs to its default registry, independently of scope lookup.
    const prefix = registry.pathname;
    registry.pathname = url.pathname.startsWith(prefix) ? url.pathname : prefix + url.pathname.slice(1);
    return registry;
  }
  return url;
}
