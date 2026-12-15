/** Public entry point for the support screen. No screen in this step. */
export const team = "support" as const;

export function renderScreen(): string {
  return `<h1>support</h1><p>No screen in this step.</p>`;
}
