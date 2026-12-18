export type CheckoutFile = { path: string; content?: string; executable?: boolean };
export type BootResult = {
  rootMode: number;
  entries: { path: string; mode: number; directory: boolean }[];
  rendered: { compose: number; caddy: number };
  secrets: { passwords: number; stateDir: number; runtime: number };
  fallbackCaddy: number;
  sourceExecutable: string[];
};
export function readUserData(): string;
export function bootSections(text?: string): { afterCheckout: string; renderAndAfter: string; fallbackCaddy: string };
export function bootCheckout(options: {
  workDir: string;
  files: CheckoutFile[];
  renderUmask?: number;
  sections?: { afterCheckout: string; renderAndAfter: string; fallbackCaddy: string };
}): BootResult;
export function worldCanRead(result: BootResult): boolean;
export function secretsStayPrivate(result: BootResult): boolean;
export function checkoutReadableHolds(options: { workDir: string; files: CheckoutFile[]; renderUmask?: number }): boolean;
export function oldUserDataSections(): { afterCheckout: string; renderAndAfter: string; fallbackCaddy: string };
export function dockerfileProblems(): string[];
