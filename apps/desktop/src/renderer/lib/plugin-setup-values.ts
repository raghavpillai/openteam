import type { PluginCatalogSetupFieldView } from "@openteam/contracts";
import { validateValues } from "@openteam/plugin-sdk/configuration";

/** Convert form input to declared types and include defaults in the saved values. */
export function pluginSetupValues(
  fields: readonly PluginCatalogSetupFieldView[],
  inputs: Record<string, string>
) {
  return validateValues(
    fields,
    Object.fromEntries(
      fields.flatMap((field) => {
        const input = inputs[field.key];
        if (input === undefined || !input.trim()) return [];
        const value = field.secret ? input : input.trim();
        return [
          [
            field.key,
            field.type === "number" || field.type === "integer"
              ? Number(value)
              : field.type === "boolean" && (value === "true" || value === "false")
                ? value === "true"
                : value,
          ],
        ];
      })
    )
  );
}

/**
 * Values for a token setup that also declares other fields, such as an MCP URL,
 * so the token is saved together with them. Returns null for a token-only setup.
 */
export function tokenSetupValues(
  fields: readonly PluginCatalogSetupFieldView[],
  inputs: Record<string, string>
) {
  if (!fields.some((field) => field.key !== "token")) return null;
  return pluginSetupValues(fields, { ...inputs, token: inputs.token?.trim() ?? "" });
}
