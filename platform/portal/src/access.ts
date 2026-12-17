export function missingPortalSettings(input: {
  secretsFileSet: boolean;
  devSecretsOn: boolean;
  secretsFileExists: boolean;
}): readonly string[] {
  const missing: string[] = [];
  if (!input.secretsFileSet) missing.push("TRIO_SECRETS_FILE");
  if (!input.secretsFileExists && !input.devSecretsOn) missing.push("TRIO_DEV_SECRETS");
  return missing;
}
