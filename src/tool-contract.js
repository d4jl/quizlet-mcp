/**
 * Stable, order-independent representation of the served tool list for the contract fixture test.
 */
export function normalizeToolDescriptor(tool) {
  return {
    name: tool.name,
    title: tool.title ?? null,
    description: tool.description ?? null,
    annotations: tool.annotations ?? {},
    inputSchema: tool.inputSchema ?? null,
    ...(tool._meta ? { meta: tool._meta } : {}),
  };
}

export function normalizeToolList(tools) {
  return tools.map(normalizeToolDescriptor).sort((a, b) => a.name.localeCompare(b.name));
}
