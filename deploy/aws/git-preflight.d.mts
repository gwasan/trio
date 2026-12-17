export function reservedGitUrl(url: string): boolean;
export function gitUrlFrom(text: string): string | undefined;
export function gitDeployDecision(url: string | undefined, reachable: boolean): { callTofu: boolean; message: string };
export function oldGitPreflightHolds(url: string, reachable: boolean): boolean;
export function deployGitUrlHonored(url: string, reachable: boolean): boolean;
