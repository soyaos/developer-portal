export const moonHeartbeatTimeout = 65_000;

export type StudioDeployment = { name: string; digest: string; projectId?: string };
export type StudioOverviewNode = {
  id: string;
  label: string;
  online: boolean;
  lastSeenAt: number | null;
  inventoryAt: number | null;
  deployments: StudioDeployment[];
  projectIds?: string[];
};
export type StudioEvent = {
  id: string;
  node_id: string;
  kind: "online" | "offline" | "deployed" | "preview-started" | "preview";
  projected?: true;
  projectId?: string;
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
  projectIds?: string[];
};
type NodeRow = { id: string; label: string; last_seen_at: number | null; studio_inventory_at: number | null; projects?: string };
type DeploymentRow = StudioDeployment & { node_id: string };
type EventRow = StudioEvent & { seq: number };

type OverviewScope = { id: string; owner: string; workspaceId: string };

export async function readStudioOverview(
  db: D1Database, owner: string, now: number, cursor: number | null,
  moonFilter = {sql: "n.owner_id=?", args: [owner]}, projectId?: string, scopes?: OverviewScope[],
): Promise<StudioOverview> {
  const pageSize = 50;
  const allowed = `WITH authorized AS (
    SELECT json_extract(value,'$.id') AS projectId, json_extract(value,'$.owner') AS owner,
      json_extract(value,'$.workspaceId') AS workspaceId FROM json_each(?)
  ), visible AS (
    SELECT n.id, n.label, n.last_seen_at, n.studio_inventory_at AS inventory_at, a.owner, a.projectId
    FROM authorized a JOIN moon_nodes n ON a.owner=n.owner_id WHERE n.token_hash IS NOT NULL
    UNION ALL
    SELECT n.id, n.label, n.last_seen_at, g.inventory_at, a.owner, a.projectId
    FROM authorized a JOIN studio_project_moons g ON g.project_id=a.projectId
    JOIN moon_nodes n ON n.id=g.node_id
    JOIN studio_workspaces w ON w.id=a.workspaceId
    WHERE a.owner='project:' || a.projectId AND n.owner_id=COALESCE(w.personal_owner,'workspace:' || w.id)
      AND n.token_hash IS NOT NULL
  )`;
  const allowedJSON = JSON.stringify(scopes ?? []);
  const eventFields = "e.seq, e.id, e.node_id, e.kind, e.created_at, e.agent, e.detail";
  const eventScope = scopes
    ? "JOIN visible v ON v.id=e.node_id AND v.owner=e.owner_id WHERE 1=1"
    : projectId
      ? "WHERE e.owner_id=? AND e.node_id IN (SELECT node_id FROM studio_project_moons WHERE project_id=?)"
      : "WHERE e.owner_id=?";
  const eventArgs = scopes ? [allowedJSON] : projectId ? [owner, projectId] : [owner];
  const eventQuery = `${scopes ? allowed : ""} SELECT ${eventFields}${scopes ? ", v.projectId" : ""}
    FROM studio_events e ${eventScope}`;
  const [nodeRows, deploymentRows, eventRows] = await db.batch<unknown>([
    scopes
      ? db.prepare(`${allowed} SELECT id,label,last_seen_at,MAX(inventory_at) AS studio_inventory_at,
          json_group_array(DISTINCT projectId) AS projects
          FROM visible GROUP BY id,label,last_seen_at ORDER BY label,id`).bind(allowedJSON)
      : db.prepare(`SELECT id, label, last_seen_at,
          ${projectId ? "(SELECT inventory_at FROM studio_project_moons WHERE project_id=? AND node_id=n.id)" : "studio_inventory_at"}
          AS studio_inventory_at FROM moon_nodes n
          WHERE ${moonFilter.sql} AND token_hash IS NOT NULL ORDER BY label, id`)
        .bind(...(projectId ? [projectId] : []), ...moonFilter.args),
    scopes
      ? db.prepare(`${allowed} SELECT d.node_id,d.name,d.digest,v.projectId FROM studio_deployments d
          JOIN visible v ON v.id=d.node_id AND v.owner=d.owner_id ORDER BY d.name,v.projectId`).bind(allowedJSON)
      : db.prepare(`SELECT d.node_id, d.name, d.digest FROM studio_deployments d
          JOIN moon_nodes n ON n.id=d.node_id
          WHERE d.owner_id=? AND ${moonFilter.sql} AND n.token_hash IS NOT NULL ORDER BY d.name`)
        .bind(owner, ...moonFilter.args),
    cursor === null
      ? db.prepare(eventQuery + " ORDER BY e.seq DESC LIMIT ?").bind(...eventArgs, pageSize)
      : db.prepare(eventQuery + " AND e.seq>? ORDER BY e.seq LIMIT ?").bind(...eventArgs, cursor, pageSize + 1),
  ]);

  const deployments = new Map<string, StudioDeployment[]>();
  for (const { node_id, ...deployment } of deploymentRows.results as DeploymentRow[]) {
    if (!deployments.has(node_id)) deployments.set(node_id, []);
    deployments.get(node_id)!.push(deployment);
  }

  const events: StudioEvent[] = [];
  let next = cursor ?? 0;
  for (const { seq, ...event } of (eventRows.results as EventRow[]).slice(0, pageSize)) {
    next = Math.max(next, seq);
    events.push(event);
  }
  const nodes = (nodeRows.results as NodeRow[]).map(({ id, label, last_seen_at: lastSeenAt, studio_inventory_at: inventoryAt, projects }) => {
    const online = lastSeenAt !== null && lastSeenAt > now - moonHeartbeatTimeout;
    if (!online && lastSeenAt !== null) {
      // Project the missed heartbeat before the next pull can persist it.
      events.push({
        id: `offline:${id}:${lastSeenAt}`, node_id: id, kind: "offline",
        created_at: lastSeenAt + moonHeartbeatTimeout, agent: null, detail: null, projected: true,
      });
    }
    return {
      id, label, online, lastSeenAt, inventoryAt, deployments: deployments.get(id) ?? [],
      ...(projects ? {projectIds: JSON.parse(projects)} : {}),
    };
  });
  return {
    nodes, events, cursor: next, hasMore: eventRows.results.length > pageSize, updatedAt: now,
    ...(scopes ? {projectIds: scopes.map(({id}) => id)} : {}),
  };
}

export async function recordMoonInventory(
  db: D1Database, owner: string, nodeId: string, observedAt: number, published: unknown, projectId?: string,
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
  if (projectId) {
    const grant = "project_id=? AND node_id=? AND COALESCE(inventory_at,0)<=?";
    await db.batch([
      db.prepare(`DELETE FROM studio_deployments WHERE owner_id=? AND node_id=? AND updated_at<=?
        AND EXISTS (SELECT 1 FROM studio_project_moons WHERE ${grant})`)
        .bind(owner, nodeId, observedAt, projectId, nodeId, observedAt),
      db.prepare(`INSERT INTO studio_deployments(owner_id,node_id,name,digest,updated_at)
        SELECT ?,node_id,json_extract(agent.value,'$[0]'),json_extract(agent.value,'$[1]'),?
        FROM studio_project_moons, json_each(?) AS agent WHERE ${grant}
        ON CONFLICT(owner_id,node_id,name) DO NOTHING`)
        .bind(owner, observedAt, inventory, projectId, nodeId, observedAt),
      db.prepare(`UPDATE studio_project_moons SET inventory_at=? WHERE ${grant}`)
        .bind(observedAt, projectId, nodeId, observedAt),
    ]);
    return true;
  }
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
