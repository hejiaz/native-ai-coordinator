#!/usr/bin/env node
import { hostConfigArgument, runNativeMessagingHost } from './native-host.ts';

void (async () => {
  await runNativeMessagingHost(hostConfigArgument(process.argv.slice(2), 'native-ai-native-host'));
})().catch((error) => {
  process.stderr.write(`native-ai-native-host: ${error instanceof Error ? error.message : 'startup failed'}\n`);
  process.exitCode = 1;
});
