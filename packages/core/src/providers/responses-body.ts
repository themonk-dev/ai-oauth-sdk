function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Drops what only makes sense when OpenAI stores the conversation.
 *
 * Both ChatGPT surfaces run with `store: false`, so an `item_reference` points
 * at nothing and a server-side `id` names something that was never kept. An SDK
 * emits both when it assumes storage.
 */
export function stripServerSideItems(input: unknown[]): unknown[] {
  return input
    .filter((item) => !(isRecord(item) && item['type'] === 'item_reference'))
    .map((item) => {
      if (!isRecord(item) || !('id' in item)) {
        return item
      }

      const { id: _id, ...rest } = item

      return rest
    })
}
