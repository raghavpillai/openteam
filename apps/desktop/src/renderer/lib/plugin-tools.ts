/** Each tool once, with the accounts that offer it. Accounts of one plugin usually offer the same tools. */
export function uniquePluginTools(
  connections: readonly { alias: string; tools: readonly { name: string; description: string }[] }[]
): { name: string; description: string; aliases: string[] }[] {
  const tools = new Map<string, { name: string; description: string; aliases: string[] }>();
  for (const connection of connections) {
    for (const tool of connection.tools) {
      const entry = tools.get(tool.name) ?? { name: tool.name, description: tool.description, aliases: [] };
      if (!entry.aliases.includes(connection.alias)) entry.aliases.push(connection.alias);
      tools.set(tool.name, entry);
    }
  }
  return [...tools.values()];
}
