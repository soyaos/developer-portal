export type PreviewRun = { owner: string; name: string; nodeId: string; nodeLabel: string; sample: string; started: number };

export async function recordPreview(db: D1Database, run: PreviewRun, status: number, output: string) {
  const now = Date.now();
  await db.batch([
    db.prepare(`INSERT INTO studio_runs(id,owner_id,name,node_label,sample,output,status,duration_ms,created_at,node_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(), run.owner, run.name, run.nodeLabel, run.sample,
      output.slice(0, 12000), status, now - run.started, now, run.nodeId),
    db.prepare(`DELETE FROM studio_runs WHERE owner_id=? AND id IN (
      SELECT id FROM studio_runs WHERE owner_id=? ORDER BY created_at DESC LIMIT -1 OFFSET 20)`).bind(run.owner, run.owner),
  ]);
}
