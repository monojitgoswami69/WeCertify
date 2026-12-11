const EXPIRY_SAFETY_BUFFER_MS = 15_000;

export class InMemoryBatchToken {
  private accessToken: string | null;
  public readonly expiresAtMs: number;

  constructor(accessToken: string, expiresAtMs: number) {
    this.accessToken = accessToken;
    this.expiresAtMs = expiresAtMs;
  }

  isValid(nowMs = Date.now()): boolean {
    return this.accessToken !== null && nowMs < this.expiresAtMs - EXPIRY_SAFETY_BUFFER_MS;
  }

  getAccessToken(nowMs = Date.now()): string | null {
    if (!this.isValid(nowMs)) {
      this.clear();
      return null;
    }
    return this.accessToken;
  }

  clear(): void {
    this.accessToken = null;
  }
}
