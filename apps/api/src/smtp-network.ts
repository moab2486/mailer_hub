import net from "node:net";
import ipaddr from "ipaddr.js";

export function isAllowedSmtpAddress(address: string, allowPrivateNetwork: boolean) {
  try {
    const parsed = ipaddr.process(address);
    return allowPrivateNetwork || parsed.range() === "unicast";
  } catch {
    return false;
  }
}

export function isAllowedSmtpPort(port: number, allowedPorts: ReadonlySet<number>) {
  return Number.isInteger(port) && allowedPorts.has(port);
}

export function isValidSmtpHost(host: string) {
  if (net.isIP(host)) return true;
  if (host.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  const domain = host.endsWith(".") ? host.slice(0, -1) : host;
  return domain.split(".").every((label) =>
    label.length >= 1
    && label.length <= 63
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
  );
}
