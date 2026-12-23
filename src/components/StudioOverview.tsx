import { useEffect, useRef, useState } from "react";
import type { Locale } from "../lib/i18n";
import type { StudioEvent, StudioOverview as Snapshot } from "../lib/studio-overview";
import { studioOverviewCopy } from "../lib/studio-overview-copy";
import "./studio-overview.css";

const eventLimit = 100;

export default function StudioOverview({locale, projectId}: {locale: Locale; projectId: string | null}) {
  const query = projectId ? "?project=" + encodeURIComponent(projectId) : "?all=1";
  const text = studioOverviewCopy[locale];
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [disconnected, setDisconnected] = useState(false);
  const [events, setEvents] = useState<StudioEvent[]>([]);
  const [frozen, setFrozen] = useState<StudioEvent[] | null>(null);
  const [unread, setUnread] = useState(0);
  const unreadByScope = useRef(new Map<string, {node_id: string; projectId?: string; count: number}>());
  const [motion, setMotion] = useState(true);
  const [pulse, setPulse] = useState<StudioEvent>();
  const [selection, setSelection] = useState<{kind: "planet" | "moon" | "comet"; id?: string}>({kind: "planet"});
  const [checking, setChecking] = useState<string>();
  const [checkFailed, setCheckFailed] = useState<string>();
  const refreshNow = useRef<() => void>(() => {});
  const following = useRef(true);
  const panel = useRef<HTMLDivElement>(null);
  const feed = useRef<HTMLOListElement>(null);
  const time = new Intl.DateTimeFormat(locale, {timeStyle: "medium"});
  const fullTime = new Intl.DateTimeFormat(locale, {dateStyle: "medium", timeStyle: "medium"});

  useEffect(() => {
    let cursor: number | null = null;
    let recent: StudioEvent[] = [];
    const projectedOffline = new Map<string, string>();
    let stopped = false;
    let active = false;
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let pulseTimer: ReturnType<typeof setTimeout>;

    async function refresh() {
      if (stopped || active || document.hidden || panel.current?.closest<HTMLElement>("[data-studio-panel]")?.hidden) return;
      active = true;
      let hasMore = false;
      const timeout = new AbortController();
      request = timeout;
      const deadline = setTimeout(() => timeout.abort(), 12_000);
      try {
        const response = await fetch("/moon/v1/overview" + query, {
          method: "POST", headers: {"Content-Type": "application/json"},
          body: JSON.stringify({cursor}), signal: timeout.signal,
        });
        if (stopped) return;
        if ([401, 403, 404].includes(response.status)) {
          cursor = null;
          recent = [];
          projectedOffline.clear();
          unreadByScope.current.clear();
          setSnapshot(undefined);
          setEvents([]);
          setFrozen(following.current ? null : []);
          setUnread(0);
          setPulse(undefined);
        }
        if (!response.ok) throw new Error("Overview unavailable");
        const result: Snapshot = await response.json();
        if (stopped) return;
        const currentNodes = new Map(result.nodes.map((node) => [node.id, node]));
        // A Moon can remain visible through another project after a grant is revoked.
        const visible = ({node_id, projectId}: Pick<StudioEvent, "node_id" | "projectId">) =>
          currentNodes.has(node_id) && (!projectId || currentNodes.get(node_id)?.projectIds?.includes(projectId));
        for (const [id, nodeId] of projectedOffline) {
          if (!currentNodes.has(nodeId)) projectedOffline.delete(id);
        }
        const merged = new Map(recent.filter(visible).map((event) => [event.id, event]));
        const incoming: StudioEvent[] = [];
        for (const event of result.events) {
          if (!visible(event)) continue;
          if (cursor !== null && !merged.has(event.id) && !projectedOffline.has(event.id)) incoming.push(event);
          merged.set(event.id, event);
          if (event.projected) projectedOffline.set(event.id, event.node_id);
          else projectedOffline.delete(event.id);
        }
        const nextEvents = [...merged.values()].sort((a, b) => b.created_at - a.created_at).slice(0, eventLimit);
        if (nextEvents.length !== recent.length || nextEvents.some((event, index) => event.id !== recent[index]?.id)) {
          setEvents(nextEvents);
        }
        recent = nextEvents;
        if (incoming.length) {
          const latest = [...incoming].sort((a, b) => b.created_at - a.created_at)[0];
          // Catch-up history stays in the feed without replaying stale animations.
          if (latest.created_at >= result.updatedAt - 16_000) {
            setPulse(latest);
            clearTimeout(pulseTimer);
            pulseTimer = setTimeout(() => setPulse(undefined), 1400);
          }
        }
        if (!following.current) {
          setFrozen((list) => list?.filter(visible) ?? null);
          const counts = unreadByScope.current;
          for (const [key, scope] of counts) if (!visible(scope)) counts.delete(key);
          for (const {node_id, projectId} of incoming) {
            const key = node_id + "/" + projectId;
            counts.set(key, {node_id, projectId, count: (counts.get(key)?.count ?? 0) + 1});
          }
          setUnread([...counts.values()].reduce((sum, scope) => sum + scope.count, 0));
        }
        cursor = result.cursor;
        hasMore = result.hasMore;
        setSnapshot(result);
        setDisconnected(false);
      } catch {
        if (!stopped) setDisconnected(true);
      } finally {
        clearTimeout(deadline);
        active = false;
        if (!stopped) timer = setTimeout(refresh, hasMore ? 0 : 8000);
      }
    }

    function wake() {
      clearTimeout(timer);
      void refresh();
    }

    refreshNow.current = wake;
    wake();
    window.addEventListener("hashchange", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(pulseTimer);
      request?.abort();
      window.removeEventListener("hashchange", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, []);

  useEffect(() => {
    if (following.current && feed.current) feed.current.scrollTop = 0;
  }, [events]);

  const nodes = snapshot?.nodes ?? [];
  const selectedMoon = nodes.find(({id}) => id === selection.id);
  const selectedKind = selectedMoon ? "moon" : selection.kind === "comet" ? "comet" : "planet";
  const online = nodes.filter((node) => node.online).length;
  const totalDeployments = nodes.reduce((total, node) => total + node.deployments.length, 0);
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const shownEvents = (frozen ?? events).filter((event) => nodeById.has(event.node_id));
  const connection = disconnected ? text.disconnected : snapshot ? text.live : text.loading;

  function describe(event: StudioEvent) {
    const node = nodeById.get(event.node_id)?.label;
    switch (event.kind) {
      case "online": return `${node} ${text.cameOnline}`;
      case "offline": return `${node} ${text.wentOffline}`;
      case "deployed": return `${event.agent} · ${node} · ${text.published}`;
      case "preview-started": return `${event.agent} · ${node} · ${text.previewStarted}`;
      case "preview": return `${event.agent} · ${node} · ${Number(event.detail) < 300 ? text.previewDone : text.previewFailed}`;
    }
  }

  function toggleFollow() {
    following.current = !following.current;
    unreadByScope.current.clear();
    setFrozen(following.current ? null : events);
    setUnread(0);
    if (following.current && feed.current) feed.current.scrollTop = 0;
  }

  async function refreshInventory(id: string) {
    setChecking(id);
    setCheckFailed(undefined);
    try {
      const response = await fetch("/moon/v1/inventory" + query, {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({id}), signal: AbortSignal.timeout(52_000),
      });
      if (!response.ok) throw new Error("Inventory unavailable");
      await response.body?.cancel();
      refreshNow.current();
    } catch {
      setCheckFailed(id);
    } finally {
      setChecking(undefined);
    }
  }

  function locate(id: string) {
    setSelection({kind: "moon", id});
    panel.current?.querySelector(`[data-moon-id="${CSS.escape(id)}"]`)?.scrollIntoView({block: "nearest", inline: "nearest"});
  }

  return <div ref={panel}>
    <h2 id="studio-overview-heading" className="mb-3 text-2xl font-semibold">{text.title}</h2>
    <div className="runtime-overview" data-motion={motion ? "on" : "off"}>
      <div className="runtime-toolbar">
        <span role="status" className="runtime-status" data-state={disconnected ? "offline" : snapshot ? "online" : "unknown"}>
          {connection}
        </span>
        {snapshot && <span className="runtime-muted">{text.updated} <time dateTime={new Date(snapshot.updatedAt).toISOString()}>{time.format(snapshot.updatedAt)}</time></span>}
        <button type="button" className="runtime-control" onClick={() => {setMotion(!motion); setPulse(undefined);}}>
          {motion ? text.pauseMotion : text.resumeMotion}
        </button>
      </div>
      <dl className="runtime-metrics">
        <div><dt>{text.onlineMoons}</dt><dd>{snapshot ? `${online} / ${nodes.length}` : text.noData}</dd></div>
        <div><dt>{text.deployments}</dt><dd>{snapshot ? totalDeployments : text.noData}</dd><small>{text.deploymentSource}</small></div>
        <div><dt>{text.running}</dt><dd>{text.noData}</dd></div>
        <div><dt>{text.pending}</dt><dd>{text.noData}</dd></div>
      </dl>
      <div className="runtime-columns">
        <section className="runtime-box" aria-labelledby="runtime-map-title">
          <h3 id="runtime-map-title">{text.resources}</h3>
          <div className="runtime-map">
            <section className="runtime-layer runtime-planet" data-linked={nodes.length > 0}>
              <h4>{text.planetLayer} · Planet</h4>
              <button type="button" className="runtime-node runtime-planet-node"
                aria-pressed={selectedKind === "planet"} onClick={() => setSelection({kind: "planet"})}>
                <strong>Cloud Planet</strong>
                {snapshot && <span>{text.onlineMoons} · {online} / {nodes.length}</span>}
                <span className="runtime-status" data-state={disconnected ? "offline" : snapshot ? "online" : "unknown"}>
                  {disconnected ? text.unavailable : snapshot ? text.connected : text.loading}
                </span>
              </button>
              {nodes.length > 0 && <div className="runtime-trunk" aria-hidden="true" />}
            </section>
            <section className="runtime-layer runtime-moon-layer" data-linked={nodes.length > 0}>
              <h4>{text.moonLayer} · Moon</h4>
              {nodes.length ? <div className="runtime-moon-scroll">
                <div className="runtime-moons">
                  {nodes.map((node) => <div className="runtime-branch" key={node.id}>
                    <div className="runtime-wire" data-online={node.online} aria-hidden="true">
                      {pulse?.node_id === node.id && motion && <i key={pulse.id} />}
                    </div>
                    <button type="button" className="runtime-node runtime-moon-node" data-moon-id={node.id}
                      data-online={node.online} aria-pressed={selectedMoon?.id === node.id}
                      onClick={() => setSelection({kind: "moon", id: node.id})}>
                      <strong>{node.label}</strong>
                      <span className="runtime-status" data-state={node.online ? "online" : "offline"}>{node.online ? text.online : text.offline}</span>
                      <span>{text.agentCount(node.deployments.length)}</span>
                      {node.deployments.slice(0, 3).map(({name, projectId}) => <span className="runtime-agent" key={projectId + "/" + name}>{name}</span>)}
                      {node.deployments.length > 3 && <span>{text.more(node.deployments.length - 3)}</span>}
                    </button>
                  </div>)}
                </div>
              </div> : <p className="runtime-empty">{snapshot ? <>{text.noMoon} · <a href="#nodes">{text.manageMoon}</a></> : disconnected ? text.unavailable : text.loading}</p>}
            </section>
            <section className="runtime-layer runtime-comet">
              <h4>{text.cometLayer} · Comet</h4>
              <button type="button" className="runtime-node runtime-comet-node"
                aria-pressed={selectedKind === "comet"} onClick={() => setSelection({kind: "comet"})}>
                <strong>Comet</strong>
                <span className="runtime-status" data-state="unknown">{text.comet}</span>
              </button>
            </section>
          </div>
        </section>
        <div className="runtime-side">
          <section className="runtime-box" aria-labelledby="runtime-events-title">
            <div className="runtime-row">
              <h3 id="runtime-events-title">{text.events}</h3>
              <button type="button" className="runtime-control" onClick={toggleFollow}>
                {frozen ? text.resumeFollow : text.pauseFollow}
              </button>
            </div>
            {unread > 0 && <p role="status" className="runtime-unread">{unread} {text.unread}</p>}
            <ol ref={feed} className="runtime-feed">
              {shownEvents.length ? shownEvents.map((event) => <li key={event.id}>
                <button type="button" className="runtime-event" onClick={() => locate(event.node_id)}>
                  <time dateTime={new Date(event.created_at).toISOString()} title={fullTime.format(event.created_at)}>{time.format(event.created_at)}</time>
                  <span>{describe(event)}</span>
                </button>
                <details>
                  <summary>{text.technical}</summary>
                  <div><time dateTime={new Date(event.created_at).toISOString()}>{fullTime.format(event.created_at)}</time></div>
                  <div>{text.nodeId} <code>{event.node_id}</code></div>
                  {event.detail && <div>{event.kind === "preview" ? text.statusCode : text.version} <code>{event.detail}</code></div>}
                </details>
              </li>) : <li className="runtime-empty">{snapshot ? text.noEvents : disconnected ? text.unavailable : text.loading}</li>}
            </ol>
          </section>
          <section className="runtime-box runtime-detail" aria-labelledby="runtime-detail-title">
            <h3 id="runtime-detail-title">{text.details}</h3>
            {selectedMoon ? <>
              <h4>{selectedMoon.label}</h4>
              <p className="runtime-status" data-state={selectedMoon.online ? "online" : "offline"}>
                {selectedMoon.online ? text.online : text.offline} · {text.agentCount(selectedMoon.deployments.length)}
              </p>
              {!selectedMoon.online && selectedMoon.lastSeenAt !== null && <p>{text.lastSeen} <time dateTime={new Date(selectedMoon.lastSeenAt).toISOString()}>{fullTime.format(selectedMoon.lastSeenAt)}</time></p>}
              <p className="runtime-muted">
                {selectedMoon.inventoryAt === null ? text.cloudRecords : <>{text.inventory} <time dateTime={new Date(selectedMoon.inventoryAt).toISOString()}>{fullTime.format(selectedMoon.inventoryAt)}</time></>}
              </p>
              {selectedMoon.online && projectId && <button type="button" className="runtime-inventory" disabled={checking !== undefined}
                onClick={() => void refreshInventory(selectedMoon.id)}>{checking === selectedMoon.id ? text.checking : text.checkInventory}</button>}
              {checkFailed === selectedMoon.id && <p role="status">{text.checkFailed}</p>}
              <h5>{text.records}</h5>
              {selectedMoon.deployments.length ? <ul>
                {selectedMoon.deployments.map(({name, digest, projectId}) => <li key={projectId + "/" + name}>
                  <strong>{name}</strong><code title={digest} aria-label={`${text.version} ${digest}`}>{digest.slice(0, 12)}</code>
                </li>)}
              </ul> : <p>{text.emptyDeployments}</p>}
            </> : selectedKind === "comet" ? <>
              <h4>Comet</h4><p>{text.comet}</p>
            </> : <>
              <h4>Cloud Planet</h4>
              <p>{disconnected ? text.unavailable : snapshot ? text.connected : text.loading}</p>
              {snapshot && <p>{text.onlineMoons} · {online} / {nodes.length}</p>}
              {nodes.length > 0 && <ul>{nodes.map((node) => <li key={node.id}>
                <button type="button" onClick={() => locate(node.id)}>{node.label}</button>
                <span>{node.online ? text.online : text.offline}</span>
              </li>)}</ul>}
              {events.filter(({kind}) => kind === "online" || kind === "offline" || kind === "preview-started").slice(0, 3).map((event) =>
                <p key={event.id} className="runtime-muted">{time.format(event.created_at)} · {describe(event)}</p>)}
            </>}
          </section>
        </div>
      </div>
    </div>
  </div>;
}
