export interface VerificationFailure {
  filePath?: string;
  lineNumber?: number;
  problem: string;
  source?: string;
}

export interface VerificationGateResult {
  success: boolean;
  failures: VerificationFailure[];
  rawErrorSummary?: string;
}

export interface VerificationGate {
  readonly name: string;
  run(workspaceRoot: string): Promise<VerificationGateResult>;
}
