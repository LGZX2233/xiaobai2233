export const SCENARIOS = {
  draft: [
    '派发未确认',
    {
      phase: 'designing',
      allowedTools: [],
      allowedCommands: ['requirement.save', 'design.save'],
      waiting: null,
      scopeVerified: false,
      pendingAction: '确认需求与派发依据',
    },
  ],
  running: [
    '执行中',
    {
      phase: 'executing',
      allowedTools: ['write_output'],
      allowedCommands: ['attempt.cancel'],
      waiting: null,
      scopeVerified: true,
      pendingAction: '运行候选检查',
    },
  ],
  human: [
    '等待人工审阅',
    {
      phase: 'approval_pending',
      allowedTools: [],
      allowedCommands: ['delivery.request'],
      waiting: 'human',
      scopeVerified: true,
      pendingAction: null,
    },
  ],
  unknown: [
    '外部效果未知',
    {
      phase: 'delivering',
      allowedTools: [],
      allowedCommands: ['delivery.reconcile'],
      waiting: 'unknown',
      scopeVerified: true,
      pendingAction: null,
    },
  ],
};
