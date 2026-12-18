export type SignedBedrockRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
};

export function sha256Hex(data: string): string;
export function signingKey(secret: string, dateStamp: string, region: string, service: string): Uint8Array;
export function signBedrockRequest(input: {
  region: string;
  modelId: string;
  body: unknown;
  credentials: { accessKeyId?: string; secretAccessKey?: string; sessionToken?: string | undefined };
  now: Date;
}): SignedBedrockRequest;
