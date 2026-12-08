import { lifecycleConversationRef } from './lifecycle.mjs';

const decimal = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const moduleId = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(value);
const refId = value => typeof value === 'string' && value.length > 0 && value.length <= 240;
const lifecycleLabels = Object.freeze({ requirement: '需求更新', architecture: '架构更新', flow: '流程更新', error: '错误记录更新', skill: '方法观察' });
const exchangeLabels = Object.freeze({ question: '提出问题', answer: '提交答复', close: '结束问答' });

function checkedScope(project, scope) {
  if (!project || !scope || scope.projectId !== project.projectId) throw new Error('trusted inbox source scope mismatch');
}

function summary(label, text) {
  const short = typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
  return short ? `${label} · ${short}`.slice(0, 240) : label;
}

export function createLifecycleInboxSource(lifecycleStore) {
  if (typeof lifecycleStore?.readInboxPage !== 'function') throw new TypeError('trusted lifecycle inbox store required');
  return Object.freeze({
    id: 'lifecycle',
    async readPage({ project, scope, after, watermark, limit }) {
      checkedScope(project, scope);
      const conversationRef = scope.sessionKey === undefined ? undefined : lifecycleConversationRef(project.key, scope.sessionKey);
      const page = lifecycleStore.readInboxPage(project.key, { after: after ?? '0', watermark, limit, sessionKey: scope.sessionKey });
      if (page.projectId !== project.projectId || (project.storeId != null && page.storeId !== project.storeId)) throw new Error('lifecycle inbox source identity mismatch');
      if (page.status === 'stale') return { status: 'stale' };
      const items = page.records.map(record => {
        const scopeFields = record.scope.kind === 'project' ? {} : { sessionKey: scope.sessionKey };
        if (!Object.hasOwn(lifecycleLabels, record.kind) || (record.scope.kind !== 'project' &&
            (conversationRef === undefined || record.scope.kind !== 'session' || record.scope.conversationRef !== conversationRef))) {
          throw new Error('lifecycle inbox source returned an unauthorized record');
        }
        const state = record.data.status;
        return {
          id: `lifecycle:${record.seq}`, projectId: page.projectId, kind: record.kind,
          summary: summary(lifecycleLabels[record.kind], record.data.title ?? record.data.summary),
          ref: { kind: record.kind, recordId: record.recordId, seq: record.seq, digest: record.digest },
          domain: ['blocked', 'failed', 'unknown', 'stale'].includes(state) ? state : 'changed',
          ...scopeFields,
        };
      });
      return { items, cursor: page.cursor, watermark: page.watermark, hasMore: page.hasMore };
    },
  });
}

function exchangeCursor(value) {
  if (!value || !decimal(value.commit_seq) || !Number.isSafeInteger(value.event_index) || value.event_index < 0) throw new TypeError('invalid exchange inbox cursor');
  return value;
}

function cursorKey(value) {
  const cursor = exchangeCursor(value);
  return `${cursor.commit_seq}:${cursor.event_index}`;
}

function decodeCursor(value) {
  if (value === null || value === undefined) return { commit_seq: '0', event_index: 0 };
  const match = /^(0|[1-9][0-9]{0,18}):(0|[1-9][0-9]{0,15})$/.exec(value);
  if (!match) throw new TypeError('invalid exchange inbox cursor token');
  return exchangeCursor({ commit_seq: match[1], event_index: Number(match[2]) });
}

function compareCursor(left, right) {
  const lseq = BigInt(left.commit_seq), rseq = BigInt(right.commit_seq);
  return lseq === rseq ? left.event_index - right.event_index : lseq < rseq ? -1 : 1;
}

// resolveExchange is a trusted deployment callback. Its transport invokes
// ModelExchangeService.read_notices using the authenticated module scope and
// serializes ExchangeNoticePage.to_dict(). Details stay in read_revision().
export function createModuleExchangeInboxSource({ resolveExchange } = {}) {
  if (typeof resolveExchange !== 'function') throw new TypeError('trusted module exchange resolver required');
  return Object.freeze({
    id: 'module-exchange',
    async readPage({ project, invocation, scope, after, watermark, limit }) {
      checkedScope(project, scope);
      const cursor = decodeCursor(after);
      if (scope.moduleId === undefined) return { items: [], cursor: cursorKey(cursor), watermark: watermark ?? cursor.commit_seq, hasMore: false };
      if (!moduleId(scope.moduleId)) throw new Error('invalid trusted exchange module binding');
      const exchange = await resolveExchange({ project, invocation, scope });
      if (typeof exchange?.readNotices !== 'function') throw new Error('trusted module exchange is unavailable');
      const page = await exchange.readNotices(cursor, { asOfSeq: watermark, limit });
      if (!decimal(page?.as_of_seq) || (watermark != null && watermark !== page.as_of_seq) ||
          typeof page.has_more !== 'boolean' || !Array.isArray(page.notices) || page.notices.length > limit) throw new Error('invalid module exchange notice page');
      const next = exchangeCursor(page.next_cursor);
      if (compareCursor(next, cursor) < 0 || BigInt(next.commit_seq) > BigInt(page.as_of_seq) ||
          (page.has_more && compareCursor(next, cursor) === 0)) throw new Error('module exchange cursor did not advance consistently');
      let previous = cursor;
      const items = page.notices.map(notice => {
        const eventCursor = exchangeCursor(notice?.cursor), ref = notice?.revision_ref;
        if (!ref || ref.project_id !== project.projectId || ref.object_type !== 'model_exchange' || !refId(ref.object_id) || !refId(ref.revision_id) ||
            !digest(notice.digest) || !Object.hasOwn(exchangeLabels, notice.kind) || !moduleId(notice.actor_module) ||
            notice.notification_module !== scope.moduleId || compareCursor(eventCursor, previous) <= 0 ||
            compareCursor(eventCursor, next) > 0 || !['open', 'answered', 'closed', 'cancelled'].includes(notice.status)) {
          throw new Error('module exchange returned an unauthorized or inconsistent notice');
        }
        previous = eventCursor;
        return {
          id: `exchange:${cursorKey(eventCursor)}`, projectId: project.projectId, moduleId: scope.moduleId,
          kind: `exchange-${notice.kind}`, summary: `模块 ${notice.actor_module} ${exchangeLabels[notice.kind]}`,
          ref: { project_id: ref.project_id, object_type: ref.object_type, object_id: ref.object_id, revision_id: ref.revision_id, digest: notice.digest },
          domain: notice.status,
        };
      });
      return { items, cursor: cursorKey(next), watermark: page.as_of_seq, hasMore: page.has_more };
    },
  });
}

// The selected task comes from the trusted inbox binding. The query contains
// only revision metadata, and records from other tasks never reach the view.
export function createTaskInboxSource({ resolveConnection } = {}) {
  if (typeof resolveConnection !== 'function') throw new TypeError('trusted task inbox connection resolver required');
  return Object.freeze({
    id: 'task',
    async readPage({ project, invocation, scope, after, watermark, limit }) {
      checkedScope(project, scope);
      const start = after ?? '0';
      if (!decimal(start)) throw new TypeError('invalid task inbox cursor');
      if (scope.taskId === undefined) return { items: [], cursor: start, watermark: watermark ?? start, hasMore: false };
      const connection = await resolveConnection({ project, invocation, scope });
      if (typeof connection?.query !== 'function' || connection.config?.projectId !== project.projectId ||
          (project.storeId != null && connection.config.storeId !== project.storeId)) throw new Error('trusted task inbox connection identity mismatch');
      let response;
      try {
        response = await connection.query({
          query: 'records.changed_since', protocol_version: '1.1.0',
          ...(watermark == null ? {} : { as_of_seq: watermark }),
          payload: { purpose: 'workbench task inbox', object_types: ['task'], watermark: { commit_seq: start, event_index: 0 }, max_rows: limit, max_body_bytes: 0 },
        });
      } catch (error) {
        if (error?.code === 'UNSUPPORTED_PROTOCOL') return { status: 'unavailable' };
        throw error;
      }
      const data = response?.data;
      if (data?.reason_code === 'not_registered') return { status: 'unavailable' };
      if (response?.query !== 'records.changed_since' || !decimal(response.as_of_seq) || data?.as_of_seq !== response.as_of_seq ||
          (watermark != null && response.as_of_seq !== watermark) || !Array.isArray(data.changed) ||
          data.watermark?.commit_seq !== start || data.watermark.event_index !== 0) throw new Error('invalid task inbox query response');
      const next = data.manifest?.next_watermark;
      if (!decimal(next?.commit_seq) || next.event_index !== 0 || BigInt(next.commit_seq) < BigInt(start) ||
          BigInt(next.commit_seq) > BigInt(response.as_of_seq)) throw new Error('invalid task inbox continuation');
      if (response.completeness === 'unknown' || !Array.isArray(response.gaps) || response.gaps.some(gap => gap?.reason !== 'budget') ||
          !Array.isArray(response.required_missing) || response.required_missing.length) return { status: 'stale' };
      const latestByCommit = new Map();
      for (const revision of data.changed) {
        if (!decimal(revision?.commit_seq) || BigInt(revision.commit_seq) <= BigInt(start) || BigInt(revision.commit_seq) > BigInt(next.commit_seq) ||
            revision.object_type !== 'task' || !refId(revision.object_id) || !refId(revision.revision_id) || !digest(revision.digest)) throw new Error('invalid exact task revision delta');
        // Commits are atomic in this query. A single large commit may exceed
        // max_rows, so show the final exact task revision in that commit.
        if (revision.object_id === scope.taskId) latestByCommit.set(revision.commit_seq, revision);
      }
      if (latestByCommit.size > limit) throw new Error('task inbox revision page is unbounded');
      const items = [...latestByCommit.values()].map(revision => ({
        id: `task:${revision.commit_seq}`, projectId: project.projectId, taskId: scope.taskId,
        kind: 'task-revision', summary: revision.change_kind === 'created' ? '任务已建立' : '任务记录更新', domain: 'changed',
        ref: { project_id: project.projectId, object_type: 'task', object_id: revision.object_id, revision_id: revision.revision_id, digest: revision.digest },
      }));
      return { items, cursor: next.commit_seq, watermark: response.as_of_seq, hasMore: next.commit_seq !== response.as_of_seq };
    },
  });
}

// The deployment owns the project binding. The cursor never grants access and
// the same bounded Kernel projection can serve the host's continuation card.
export function createProjectImpactInboxSource({ resolveImpact } = {}) {
  if (typeof resolveImpact !== 'function') throw new TypeError('trusted project impact resolver required');
  return Object.freeze({
    id: 'project-impact',
    async readPage({ project, invocation, scope, after, watermark, limit }) {
      checkedScope(project, scope);
      const reader = await resolveImpact({ project, invocation, scope });
      if (typeof reader?.readImpact !== 'function') return { status: 'unavailable' };
      const page = await reader.readImpact({ after, asOfSeq: watermark, limit });
      if (page?.project_id !== project.projectId || (project.storeId != null && page.store_id !== project.storeId) ||
          !decimal(page.as_of_seq) || (watermark != null && page.as_of_seq !== watermark) ||
          !refId(page.next_cursor) || !Array.isArray(page.impacts) || page.impacts.length > limit ||
          typeof page.has_more !== 'boolean') throw new Error('invalid project impact page');
      const items = page.impacts.map(impact => {
        if (impact?.kind !== 'project-impact' || !['review_needed', 'unknown', 'resolved'].includes(impact.impact_status) ||
            !Array.isArray(impact.affected_modules) || impact.affected_modules.length > 4 ||
            typeof impact.affected_more !== 'boolean' || !refId(impact.next_step)) {
          throw new Error('invalid project impact candidate');
        }
        return {
          id: impact.id, projectId: page.project_id, kind: impact.kind,
          summary: impact.summary, ref: impact.ref, domain: impact.impact_status,
          affectedModules: impact.affected_modules, affectedMore: impact.affected_more,
          nextStep: impact.next_step,
        };
      });
      return { items, cursor: page.next_cursor, watermark: page.as_of_seq, hasMore: page.has_more };
    },
  });
}
