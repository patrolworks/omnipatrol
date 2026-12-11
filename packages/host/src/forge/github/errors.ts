export class ForgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForgeError";
  }
}

export class ForgeUnavailable extends ForgeError {
  readonly retryAt: number;
  constructor(message: string, retryAt: number) {
    super(message);
    this.name = "ForgeUnavailable";
    this.retryAt = retryAt;
  }
}

export class ForgeDenied extends ForgeError {
  constructor(message: string) {
    super(message);
    this.name = "ForgeDenied";
  }
}

export class ForgeConflict extends ForgeError {
  constructor(message: string) {
    super(message);
    this.name = "ForgeConflict";
  }
}

export const COLUMNS = ["Backlog", "Spec", "Plan", "Build", "Done"] as const;
export const LABELS = ["patrol:running", "patrol:reviewing", "patrol:blocked", "patrol:ready"] as const;
export const API = "https://api.github.com";
