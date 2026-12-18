export type Sigv4Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string | undefined };

export type ReferenceInput = {
  region: string;
  modelId: string;
  body: string;
  credentials: Sigv4Credentials;
  now: Date;
  doubleEncode: boolean;
  blankLineBeforeSignedHeaders: boolean;
};

export function encodeSegment(segment: string): string;
export function referenceSignature(options: ReferenceInput): string;
export function signatureOf(signed: { headers: Record<string, string> }): string;
export const FIXED_VECTOR: {
  region: string;
  modelId: string;
  body: string;
  now: Date;
  credentials: Sigv4Credentials;
  signature: string;
  sessionSignature: string;
};
