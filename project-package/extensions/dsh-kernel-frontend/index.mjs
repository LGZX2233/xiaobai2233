import { JsonlHelperBridge, validateConfig } from './helper-bridge.mjs'
import { createApprovalTool, createVerificationTool } from './host.mjs'

export const name = 'dsh-kernel-frontend'
export const inject = ['tools', 'approval']

/** Standard Cordis function plugin; disabled unless explicitly configured. */
export function apply(ctx, input = {}) {
  const config = validateConfig(input)
  if (!config.enabled) return
  const helper = new JsonlHelperBridge(config)
  ctx.effect(() => () => helper.dispose(), 'kernel frontend helper process')
  ctx.tools.register(createApprovalTool(ctx, helper, config))
  if (config.verificationEnabled) ctx.tools.register(createVerificationTool(helper, config))
}
