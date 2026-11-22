import 'dotenv/config';
import { buildConfigDiagnostics, loadRuntimeConfig } from '../apps/api/src/config/env.ts';

function main() {
  const cfg = loadRuntimeConfig(process.env);
  const report = buildConfigDiagnostics(cfg, undefined, process.env);

  console.log('\n=== PI TRADE CONNECT — ENVIRONMENT AUDIT ===');
  console.log(`Version        : ${report.version}`);
  console.log(`NODE_ENV       : ${report.nodeEnv}`);
  console.log(`APP_URL        : ${cfg.appUrl}`);
  console.log(`Pi Network Mode: ${report.piNetwork.effectiveMode} (Pi SDK sandbox=${report.piNetwork.piSdkSandboxMode}, harness=${report.piNetwork.sandboxHarnessActive})`);
  console.log(`Pi App ID Set  : ${report.piNetwork.appIdConfigured}`);
  console.log(`Pi API Key Set : ${report.piNetwork.serverApiKeyConfigured}`);
  console.log(`Overall Ready  : ${report.overallReady}`);

  console.log('\nAudited Variables (Secret-Free Summary):');
  for (const v of report.variables) {
    console.log(
      `  - ${v.name.padEnd(36)} [${v.scope.padEnd(14)}] ${v.status.padEnd(11)} (${v.source})`
    );
  }

  if (report.warnings.length > 0) {
    console.log('\nWarnings:');
    for (const w of report.warnings) {
      console.log(`  ! ${w}`);
    }
  }

  if (report.errors.length > 0) {
    console.error('\nConfiguration Errors:');
    for (const e of report.errors) {
      console.error(`  x ${e}`);
    }
    if (cfg.isProduction) {
      process.exit(1);
    }
  }

  console.log('\nEnvironment check finished without exposing secret values.');
}

main();
