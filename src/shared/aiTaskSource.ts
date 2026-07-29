export interface AiTaskSourceBlock {
  content: string;
  id: string;
  type: string;
}

export function projectAiTaskDocument(blocks: readonly AiTaskSourceBlock[]) {
  return blocks.map((block) => JSON.stringify([
    block.id,
    block.type,
    block.content,
  ])).join("\n");
}
