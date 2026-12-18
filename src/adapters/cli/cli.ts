import { CliHostAdapter } from './cliHostAdapter';
import { createCopilotCliProvider } from '../../providers/copilotCliProvider';
import { loadSddConfig } from '../../config/sddConfig';
import { runFullSDDPipeline } from '../../core/sddOrchestrator';

async function main() {
  const args = process.argv.slice(2);
  const autoApprove = args.includes('--yes') || args.includes('-y');
  const resume = args.includes('--resume');
  const configIdx = args.indexOf('--config');
  const configPath = configIdx !== -1 ? args[configIdx + 1] : undefined;

  const prompt = args
    .filter((a, idx) => !a.startsWith('-') && (configIdx === -1 || idx !== configIdx + 1))
    .join(' ');

  if (!prompt) {
    console.error('Usage: sdd "Describe your task" [--config sdd.config.json] [--yes] [--resume]');
    process.exit(1);
  }

  const workspaceRoot = process.cwd();
  const sddConfig = await loadSddConfig(workspaceRoot, configPath);
  const provider = createCopilotCliProvider(sddConfig.models, sddConfig.limits.maxToolIterations);

  try {
    const adapter = new CliHostAdapter(
      workspaceRoot,
      configPath,
      autoApprove,
      provider,
      sddConfig,
      resume
    );
    await runFullSDDPipeline(prompt, adapter);
  } finally {
    await provider.dispose();
  }
}

main().catch((err) => {
  console.error('\x1b[31m❌ Error:\x1b[0m', err);
  process.exit(1);
});
