import { accessSync, constants } from "node:fs";
import { resolve } from "node:path";
import catalog from "../_generated/catalog.json";
import packageFiles from "../_generated/packages";
import { parsePluginDefinition, type PluginDefinition } from "@openteam/plugin-sdk";

/** Every bundled plugin without its package files (the icon is kept): what listings and search read. */
export const pluginCatalog = catalog.map(parsePluginDefinition);

/** One complete bundled package, read from disk on each call so nothing keeps its files in memory. */
export async function readPluginPackage(key: string): Promise<PluginDefinition | undefined> {
  const file = Object.hasOwn(packageFiles, key) ? packageFiles[key] : undefined;
  // Source runs get an absolute path; a bundle gets one relative to itself.
  return file === undefined
    ? undefined
    : parsePluginDefinition(await Bun.file(resolve(import.meta.dir, file)).json());
}

/** Bundled plugins whose package file is missing or unreadable beside the bundle (a packaging error). */
export function missingPluginPackages(): string[] {
  return Object.entries(packageFiles).flatMap(([key, file]) => {
    try {
      accessSync(resolve(import.meta.dir, file), constants.R_OK);
      return [];
    } catch {
      return [key];
    }
  });
}
