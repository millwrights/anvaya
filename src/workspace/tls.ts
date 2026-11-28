// Private certificate authority for the desktop app's network requests (AI
// endpoints and Confluence). The native layer already trusts the macOS Keychain;
// this adds a CA certificate file the user picks, for CAs that aren't installed
// in the Keychain. Browser builds use the browser's own trust store and ignore it.

import { isTauri, native } from "@/workspace/tauri";

const KEY = "anvaya:tls:caPath";

export function loadCaPath(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveCaPath(path: string) {
  try {
    localStorage.setItem(KEY, path);
  } catch {
    /* ignore */
  }
  void applyCaPath();
}

/** Push the saved CA path to the native layer. Call at startup and on change. */
export async function applyCaPath(): Promise<void> {
  if (!isTauri) return;
  try {
    await native.setExtraCa(loadCaPath() || null);
  } catch (err) {
    console.error("[anvaya] could not apply the CA certificate setting:", err);
  }
}

/** Ask the user to choose a certificate file. Returns its path, or null if cancelled. */
export async function pickCaFile(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    multiple: false,
    directory: false,
    filters: [{ name: "Certificate", extensions: ["pem", "crt", "cer"] }],
  });
  return typeof picked === "string" ? picked : null;
}
