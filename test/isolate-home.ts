// Tests never read the user's own files: neither the config
// (~/.config/magpie/portkey-bedrock/config.json) nor magpie's plugin list
// (~/.config/magpie/plugins.json). Both point at files that do not exist
// before index.ts loads.
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PORTKEY_BEDROCK_CONFIG = join(tmpdir(), "portkey-bedrock-no-such-config.json");
process.env.PORTKEY_BEDROCK_PLUGINS = join(tmpdir(), "portkey-bedrock-no-such-plugins.json");

// The AI SDK warns of what it drops from a request. None is expected here
// but the one a test provokes on purpose: Claude Opus 4.7 and later take no
// temperature, and a test sends one to see it left out. Any other warning
// still reaches the output, so a new one is not hidden.
type Warning = { type: string; message?: string; feature?: string; details?: string };
const EXPECTED = /^temperature is not supported by /;
(globalThis as { AI_SDK_LOG_WARNINGS?: unknown }).AI_SDK_LOG_WARNINGS = ({ warnings, provider, model }: { warnings: Warning[]; provider: string; model: string }) => {
  for (const warning of warnings) {
    const text = warning.message ?? warning.details ?? warning.feature ?? JSON.stringify(warning);
    if (!EXPECTED.test(text)) console.warn(`AI SDK Warning (${provider} / ${model}): ${text}`);
  }
};
