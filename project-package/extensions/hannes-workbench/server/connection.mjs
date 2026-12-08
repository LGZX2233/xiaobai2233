import { spawn } from 'node:child_process';
import { ProtocolClient } from './protocol/client.mjs';

// Query-name -> protocol-version routing (backend-gaps G1). v1.1-only queries
// must be sent with protocol_version 1.1.0; v1 queries keep 1.0.0. A caller
// may pass an explicit protocol_version to override the table.
const V11_QUERIES = new Set([
  'context.sync', 'records.changed_since', 'records.get', 'module.describe',
  'module.validate', 'execution.records', 'execution_flow.task_workflow',
  'evidence.read', 'capabilities.describe', 'skills.relevant', 'profile.view',
  'supervisor.report', 'supervisor.events',
]);

export class KernelConnection {
  constructor(config, { workflow = false } = {}) {
    if (typeof workflow !== 'boolean') throw new TypeError('explicit workflow opt-in required');
    this.config = config; this.closed = false; this.workflowEnabled = workflow;
  }
  async start() {
    if (this.closed) throw new Error('connection disposed');
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const { python, hostConfig, cwd } = this.config;
      this.child = spawn(python, ['-B', '-m', 'project_kernel.interfaces.headless.host', '--config', hostConfig], {
        cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
      this.bridge = new ProtocolClient({ write: bytes => this.child.stdin.write(bytes), machineContextId: 'host-bound', requestTimeoutMs: 8000 });
      this.child.stdout.on('data', bytes => this.bridge.onData(bytes));
      this.child.stdin.on('error', error => this.bridge.close(error));
      this.child.on('error', error => this.bridge.close(error));
      this.child.on('exit', () => this.bridge.close(new Error('kernel connection closed')));
      this.initialization = await this.bridge.initialize('hannes-kernel-workbench', ['1.1.0', '1.0.0']);
      this.protocolVersion = this.initialization.protocol_version;
      return this;
    })();
    return this.starting;
  }
  async query(input) {
    await this.start();
    const protocolVersion = input.protocol_version
      ?? (V11_QUERIES.has(input.query) ? '1.1.0' : '1.0.0');
    if (protocolVersion === '1.1.0' && this.protocolVersion !== '1.1.0') {
      const reason = '当前内核连接未协商协议 1.1.0，无法读取此查询。';
      if (input.query === 'capabilities.describe') {
        return { project_id: this.config.projectId, data: {
          schema: 'capabilities.describe/1', project_id: this.config.projectId,
          protocol_version: this.protocolVersion, capabilities: [], reason_code: 'not_registered', reason,
        } };
      }
      throw Object.assign(new Error(reason), { code: 'UNSUPPORTED_PROTOCOL', query: input.query });
    }
    return this.bridge.query({ query: input.query, selector: { project_id: this.config.projectId },
      payload: input.payload ?? {}, asOfSeq: input.as_of_seq, pageToken: input.page_token,
      protocolVersion });
  }
  async contextRender(payload) {
    await this.start();
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new TypeError('context.render payload must be an object');
    const result = await this.bridge.query({ query: 'context.render', selector: { project_id: this.config.projectId },
      payload, protocolVersion: '2.0.0' });
    if (result?.data?.project_id !== this.config.projectId) throw new Error('Kernel context.render returned another project');
    return result;
  }
  async workflowRead(taskRef, asOfSeq) {
    if (!this.workflowEnabled) throw new Error('trusted workflow connection is not configured');
    await this.start();
    return this.bridge.query({ query: 'execution_flow.task_workflow', protocolVersion: '1.1.0',
      selector: { project_id: this.config.projectId }, asOfSeq,
      payload: { task_ref: taskRef, limit: 100 } });
  }
  async workflowCommand({ command, payload, expected_heads, idempotency_key }) {
    if (!this.workflowEnabled) throw new Error('trusted workflow connection is not configured');
    if (!['execution_flow.task_form.freeze', 'execution_flow.dispatch.create',
      'execution_flow.dispatch.send', 'execution_flow.dispatch.reconcile'].includes(command)) throw new TypeError('unsupported workflow command');
    await this.start();
    return this.bridge.command({ command, payload, expectedHeads: expected_heads, idempotencyKey: idempotency_key,
      protocolVersion: '1.1.0', selector: { project_id: this.config.projectId } });
  }
  async workflowReceipt(idempotencyKey) {
    if (!this.workflowEnabled) throw new Error('trusted workflow connection is not configured');
    await this.start();
    return this.bridge.recoverReceipt({ idempotencyKey, receiptDomain: 'project', selector: { project_id: this.config.projectId } });
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.bridge?.close();
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
  }
}
