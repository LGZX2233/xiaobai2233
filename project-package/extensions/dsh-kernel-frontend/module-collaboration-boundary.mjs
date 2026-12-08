import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const continuity = fileURLToPath(new URL('./panel/continuity.py', import.meta.url))
const workspace = fileURLToPath(new URL('./panel/workspace.py', import.meta.url))

export const operatorActions = new Set([
  'grant-module-member', 'end-module-member', 'prepare-module-conversation', 'claim-module-conversation',
  'cancel-module-conversation', 'link-module-conversation',
])
export const memberActions = new Set([
  'share-context-packet', 'retract-context-packet', 'ask-conversation-question', 'claim-conversation-question',
  'reply-conversation-question', 'close-conversation-question', 'retract-conversation-question',
  'correct-conversation-question', 'assign-work-deliverable', 'update-work-deliverable',
])
export const collaborationKinds = new Set([
  'module-conversations', 'module-conversation-intent', 'module-members', 'conversation-questions', 'module-questions',
])
export const collaborationRecords = new Set([
  'module_conversation', 'module_conversation_intent', 'module_member_term', 'conversation_context_packet', 'conversation_question',
])

function pythonOptions(config, signal, maxBuffer) {
  return { cwd: config.repoRoot, timeout: 10_000, maxBuffer, windowsHide: true, encoding: 'utf8', signal,
    env: { ...process.env, PYTHONUTF8: '1' } }
}

export async function runContinuity(config, project, configPath, sessionId, request, { channel, membershipAdmin, decisionAdmin, signal }) {
  const args = ['-B', continuity, configPath, project.projectId, project.storeId, sessionId, project.directory,
    '--operation-channel', channel]
  if (membershipAdmin) args.push('--membership-admin')
  if (decisionAdmin) args.push('--decision-admin')
  const job = execute(config.pythonExecutable, args, pythonOptions(config, signal, 32 * 1024))
  job.child.stdin.on('error', () => {})
  job.child.stdin.end(JSON.stringify(request))
  return JSON.parse((await job).stdout)
}

export async function readNativeCollaboration(config, project, sessionId, option, value, signal) {
  const { stdout } = await execute(config.pythonExecutable,
    ['-B', workspace, project.configPath, '--current-conversation', sessionId, option, JSON.stringify(value)],
    pythonOptions(config, signal, 1024 * 1024))
  return JSON.parse(stdout)
}
