export const SYNTAX_BLOCK_LINES = 256;
export const syntaxRoles = ["kw", "str", "type", "fn", "num", "com"] as const;

export type SyntaxRequest = { id: number; path: string; text: string } | { id: number; cancel: true };
/** Absolute from, to and role index for each colored run in the block. */
export type SyntaxBlock = { id: number; block: number; ranges: Uint32Array };
