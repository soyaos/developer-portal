export const moonHeartbeatTimeout = 65_000;

export type StudioDeployment = { name: string; digest: string };
export type StudioOverviewNode = {
  id: string;
  label: string;
  online: boolean;
  lastSeenAt: number | null;
  inventoryAt: number | null;
  deployments: StudioDeployment[];
};
export type StudioEvent = {
  id: string;
  node_id: string;
  kind: "online" | "offline" | "deployed" | "preview-started" | "preview";
  projected?: true;
  created_at: number;
  agent: string | null;
  detail: string | null;
};
export type StudioOverview = {
  nodes: StudioOverviewNode[];
  events: StudioEvent[];
  cursor: number;
  hasMore: boolean;
  updatedAt: number;
};
type NodeRow = { id: string; label: string; last_seen_at: number | null; studio_inventory_at: number | null };
type DeploymentRow = StudioDeployment & { node_id: string };
type EventRow = StudioEvent & { seq: number };

export async function readStudioOverview(
  db: D1Database, owner: string, now: number, cursor: number | null,
): Promise<StudioOverview> {
  const pageSize = 50;
  const eventFields = "seq, id, node_id, kind, created_at, agent, detail";
  const eventQuery = cursor === null
    ? db.prepare(`SELECT ${eventFields} FROM studio_events WHERE owner_id=? ORDER BY seq DESC LIMIT ?`)
      .bind(owner, pageSize)
    : db.prepare(`SELECT ${eventFields} FROM studio_events WHERE owner_id=? AND seq>? ORDER BY seq LIMIT ?`)
      .bind(owner, cursor, pageSize + 1);
  const [nodeRows, deploymentRows, eventRows] = await db.batch<unknown>([
    db.prepare(`SELECT id, label, last_seen_at, studio_inventory_at FROM moon_nodes
      WHERE owner_id=? AND token_hash IS NOT NULL ORDER BY label, id`).bind(owner),
    db.prepare(`SELECT d.node_id, d.name, d.digest FROM studio_deployments d
      JOIN moon_nodes n ON n.id=d.node_id AND n.owner_id=d.owner_id
      WHERE d.owner_id=? AND n.token_hash IS NOT NULL ORDER BY d.name`).bind(owner),
    eventQuery,
  ]);

  const deployments = new Map<string, StudioDeployment[]>();
  for (const { node_id, name, digest } of deploymentRows.results as DeploymentRow[]) {
    if (!deployments.has(node_id)) deployments.set(node_id, []);
    deployments.get(node_id)!.push({name, digest});
  }
  const events: StudioEvent[] = [];
  let next = cursor ?? 0;
  for (const { seq, ...event } of (eventRows.results as EventRow[]).slice(0, pageSize)) {
    next = Math.max(next, seq);
    events.push(event);
  }
  const nodes = (nodeRows.results as NodeRow[]).map(({ id, label, last_seen_at: lastSeenAt, studio_inventory_at: inventoryAt }) => {
    const online = lastSeenAt !== null && lastSeenAt > now - moonHeartbeatTimeout;
    if (!online && lastSeenAt !== null) {
      // Project the missed heartbeat before the next pull can persist it.
      events.push({
        id: `offline:${id}:${lastSeenAt}`, node_id: id, kind: "offline",
        created_at: lastSeenAt + moonHeartbeatTimeout, agent: null, detail: null, projected: true,
      });
    }
    return {id, label, online, lastSeenAt, inventoryAt, deployments: deployments.get(id) ?? []};
  });
  return {nodes, events, cursor: next, hasMore: eventRows.results.length > pageSize, updatedAt: now};
}

export async function recordMoonInventory(
  db: D1Database, owner: string, nodeId: string, observedAt: number, published: unknown,
) {
  if (!Array.isArray(published)) return false;
  const deployments = new Map<string, string>();
  for (const agent of published) {
    if (!agent || typeof agent.name !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(agent.name) ||
        typeof agent.digest !== "string" || !/^[a-f0-9]{64}$/.test(agent.digest) ||
        deployments.has(agent.name)) return false;
    deployments.set(agent.name, agent.digest);
  }
  const inventory = JSON.stringify([...deployments]);
  // Keep releases completed after this observation began and ignore older list results.
  const currentNode = "moon_nodes.id=? AND moon_nodes.owner_id=? AND token_hash IS NOT NULL AND COALESCE(studio_inventory_at,0)<=?";
  await db.batch([
    db.prepare(`DELETE FROM studio_deployments WHERE node_id=? AND owner_id=? AND updated_at<=?
      AND EXISTS (SELECT 1 FROM moon_nodes WHERE ${currentNode})`)
      .bind(nodeId, owner, observedAt, nodeId, owner, observedAt),
    db.prepare(`INSERT INTO studio_deployments(owner_id,node_id,name,digest,updated_at)
      SELECT moon_nodes.owner_id,moon_nodes.id,json_extract(agent.value,'$[0]'),json_extract(agent.value,'$[1]'),?
      FROM moon_nodes, json_each(?) AS agent WHERE ${currentNode}
      ON CONFLICT(owner_id,node_id,name) DO NOTHING`)
      .bind(observedAt, inventory, nodeId, owner, observedAt),
    db.prepare(`UPDATE moon_nodes SET studio_inventory_at=? WHERE ${currentNode}`)
      .bind(observedAt, nodeId, owner, observedAt),
  ]);
  return true;
}
