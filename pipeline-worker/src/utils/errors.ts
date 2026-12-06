// Message of anything thrown: lets catch blocks take `unknown` instead of `any`.
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
