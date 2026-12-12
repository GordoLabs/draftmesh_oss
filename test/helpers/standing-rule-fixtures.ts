// ---------------------------------------------------------------------------
// Raw-SQL fixtures for standing agent rules (issue #540): enough rows to prove
// what a governance act's eager pause touches, without going through the
// subscription service (which only admins may call, and which would make every
// test re-prove the create path).
// ---------------------------------------------------------------------------

import type { Pool } from "pg";
import { ulid } from "ulid";

/** A registered-looking agent: its principal row plus its registry row. */
export async function seedAgent(pool: Pool, tenantId: string, createdBy: string): Promise<string> {
  const principalId = ulid();
  await pool.query(
    `INSERT INTO principal (id, tenant_id, principal_type, display) VALUES ($1, $2, 'agent', 'Aria')`,
    [principalId, tenantId]
  );
  const agentId = ulid();
  await pool.query(
    `INSERT INTO agent (id, tenant_id, principal_id, display_name, created_by_principal_id)
     VALUES ($1, $2, $3, 'Aria', $4)`,
    [agentId, tenantId, principalId, createdBy]
  );
  return agentId;
}

/** A task-mode rule for `agentId` on `workspaceId`, created by `creator`. */
export async function seedTaskRule(
  pool: Pool,
  q: { tenantId: string; agentId: string; workspaceId: string; creator: string; path?: string | null }
): Promise<string> {
  const id = ulid();
  await pool.query(
    `INSERT INTO agent_subscription
       (id, tenant_id, agent_id, delivery_mode, workspace_id, path, triggers, instructions,
        capability, created_by_principal_id)
     VALUES ($1, $2, $3, 'task', $4, $5, ARRAY['doc.updated'], '', 'suggest', $6)`,
    [id, q.tenantId, q.agentId, q.workspaceId, q.path === undefined ? null : q.path, q.creator]
  );
  return id;
}

/** A notify-mode rule (ADR-029) created by `creator` — never paused by #540. */
export async function seedNotifyRule(
  pool: Pool,
  q: { tenantId: string; workspaceId: string; creator: string }
): Promise<string> {
  const endpointId = ulid();
  await pool.query(
    // Disabled, so the endpoint needs no webhook/secret (its CHECK); the
    // rule's own `enabled` flag is what these tests read.
    `INSERT INTO notification_endpoint (id, tenant_id, name, enabled, created_by_principal_id)
     VALUES ($1, $2, 'Ops feed', false, $3)`,
    [endpointId, q.tenantId, q.creator]
  );
  const id = ulid();
  await pool.query(
    `INSERT INTO agent_subscription
       (id, tenant_id, agent_id, delivery_mode, endpoint_id, workspace_id, path, triggers,
        instructions, capability, created_by_principal_id)
     VALUES ($1, $2, NULL, 'notify', $3, $4, NULL, ARRAY['doc.updated'], NULL, NULL, $5)`,
    [id, q.tenantId, endpointId, q.workspaceId, q.creator]
  );
  return id;
}

/** An UNCLAIMED, due firing for a rule — what an eager pause must sweep. */
export async function seedPendingFiring(
  pool: Pool,
  q: { tenantId: string; subscriptionId: string; workspaceId: string; actor: string }
): Promise<string> {
  const id = ulid();
  const at = new Date();
  await pool.query(
    `INSERT INTO agent_subscription_firing
       (id, tenant_id, subscription_id, workspace_id, path, trigger_type,
        first_event_at, latest_event_at, due_at, coalesced_count,
        actor_display, actor_principal_id, actor_principal_kind, version_id)
     VALUES ($1, $2, $3, $4, 'specs/a.md', 'doc.updated', $5, $5, $5, 1, 'Dana', $6, 'user', 'v1')`,
    [id, q.tenantId, q.subscriptionId, q.workspaceId, at, q.actor]
  );
  return id;
}

export async function ruleEnabled(pool: Pool, id: string): Promise<boolean> {
  const r = await pool.query<{ enabled: boolean }>(
    `SELECT enabled FROM agent_subscription WHERE id = $1`,
    [id]
  );
  const row = r.rows[0];
  if (row === undefined) throw new Error(`fixture rule ${id} missing`);
  return row.enabled;
}

export async function firingIds(pool: Pool): Promise<string[]> {
  return (await pool.query<{ id: string }>(`SELECT id FROM agent_subscription_firing`)).rows.map(
    (r) => r.id
  );
}

export interface AutoPausedRow {
  result: string;
  principal_id: string | null;
  target_ref: string | null;
}

export async function autoPausedRows(pool: Pool, tenantId: string): Promise<AutoPausedRow[]> {
  return (
    await pool.query<AutoPausedRow>(
      `SELECT result, principal_id, target_ref FROM audit_event
        WHERE tenant_id = $1 AND action = 'agent.subscription.auto_paused'
        ORDER BY seq ASC`,
      [tenantId]
    )
  ).rows;
}
