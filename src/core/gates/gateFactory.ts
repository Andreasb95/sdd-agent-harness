import type { VerificationGateConfig } from '../../config/sddConfig';
import { createCommandGate } from './commandGate';
import { createTypeScriptGate } from './typescriptGate';
import type { VerificationGate } from './verificationGate';

export function createVerificationGate(config: VerificationGateConfig): VerificationGate | null {
  switch (config.type) {
    case 'typescript':
      return createTypeScriptGate(config);
    case 'command':
      return createCommandGate(config);
    case 'none':
      return null;
  }
}
