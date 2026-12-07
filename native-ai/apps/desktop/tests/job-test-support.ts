import type { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { resolveExecutableIdentity } from '../main/security/executable-identity.ts';

/** A job template whose job runs until it is stopped, so a test can hold local work open. */
export async function createBlockingTemplate(
  runtime: Awaited<ReturnType<typeof createDesktopCoordinatorRuntime>>,
  workspaceId: string,
): Promise<{ templateId: string }> {
  const identity = await resolveExecutableIdentity(process.execPath);
  const created = await runtime.internal({
    kind: 'create_job_template', workspaceId, templateId: `job-template:${workspaceId}`, label: 'Blocker',
    executable: identity.path, executableSha256: identity.sha256, fixedArgs: ['-e', 'setTimeout(() => {}, 30_000)'],
    allowUserArgs: false, timeoutMs: 60_000,
  });
  return { templateId: created.template.templateId };
}
