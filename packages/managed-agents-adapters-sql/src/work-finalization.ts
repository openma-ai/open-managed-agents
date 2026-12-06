import type { SqlClient } from "@open-managed-agents/sql-client";
import { outstandingRequiresAction } from "@open-managed-agents/session-runtime-contract/requires-action";
import { decodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";
import {
  SessionRuntimeProjectionApplicationService, sessionBudgetExhausted, inspectCanonicalWorkTurn,
  type WorkFinalizationPersistencePort, type WorkTurnRequest, type WorkTurnState,
  type WorkTerminalReceipt, type WorkTurnRevision, type WorkTerminalStopReason,
  type RuntimeProducedSessionEvent,
} from "@open-managed-agents/managed-agents-application";
import { SqlSessionRuntimeProjectionPersistence } from "./session-runtime-projection-sql-persistence";

type Source=ReturnType<typeof decodeSessionEventDocument>;
type Row={document:string;sequence?:number};
const reject=(reason:string)=>({type:"rejected" as const,reason});
const gap=(reason:string)=>({type:"gap" as const,reason});


/** Reads immutable canonical input/terminal evidence, never Session idle alone.
 * Legacy/unattributed history fails closed. No additional ledger or migration. */
export class SqlWorkFinalization implements WorkFinalizationPersistencePort {
  constructor(private readonly sql:SqlClient,private readonly options:{dialect?:"sqlite"|"postgres"|"mysql"}={}){}
  private get dialect(){return this.options.dialect??"sqlite";}
  private get clock(){return this.dialect==="postgres" ? "floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint"
    : this.dialect==="mysql" ? "floor(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000)"
    : "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";}
  private async revision({claim:c}:WorkTurnRequest):Promise<{revision:number;archived:boolean}|null>{
    const row=await this.sql.prepare(`SELECT revision, archived_at FROM managed_sessions s WHERE workspace_id=? AND id=? AND environment_id=?
      AND EXISTS(SELECT 1 FROM managed_environment_work w WHERE w.workspace_id=s.workspace_id AND w.session_id=s.id AND w.environment_id=? AND w.id=?
        AND w.state IN ('starting','active','stopping') AND w.claim_generation=? AND ${this.dialect==='mysql'?'BINARY w.claim_worker_id=BINARY ?':'w.claim_worker_id=?'} AND w.claim_at IS NOT NULL
        AND w.claim_at+w.heartbeat_ttl_seconds*1000>${this.clock})`)
      .bind(c.workspaceId,c.sessionId,c.environmentId,c.environmentId,c.workId,c.generation,c.holder).first<{revision:number;archived_at:number|null}>();
    return row===null?null:{revision:Number(row.revision),archived:row.archived_at!==null};
  }
  private async checkSnapshotRevision(
    input:WorkTurnRequest,
    initial:{revision:number;archived:boolean},
    canRetry:boolean,
  ):Promise<"current"|"retry"|WorkTurnState>{
    const c=input.claim;
    const latestRevision=await this.revision(input);
    if(latestRevision===null){
      console.warn(JSON.stringify({op:"work.finalization.authority_changed",session_id:c.sessionId,work_id:c.workId,generation:c.generation,turn_id:input.turnId,initial_revision:initial.revision,latest_revision:null,latest_archived:null}));
      return reject("authority_changed");
    }
    if(latestRevision.revision!==initial.revision||latestRevision.archived!==initial.archived){
      if(canRetry)return "retry";
      console.warn(JSON.stringify({op:"work.finalization.authority_changed",session_id:c.sessionId,work_id:c.workId,generation:c.generation,turn_id:input.turnId,initial_revision:initial.revision,latest_revision:latestRevision.revision,latest_archived:latestRevision.archived}));
      return reject("authority_changed");
    }
    return "current";
  }
  private async load(input:WorkTurnRequest):Promise<{state:WorkTurnState;pendingRequestIds?:string[];source?:Row & {decoded:Source}}>{
    const c=input.claim;
    if(![c.workspaceId,c.sessionId,c.environmentId,c.workId,c.holder,input.turnId].every(v=>typeof v==="string"&&v.length>0)||!Number.isSafeInteger(c.generation)||c.generation<1)return {state:reject("claim")};
    const MAX_SNAPSHOT_ATTEMPTS=3;
    for(let attempt=0;attempt<MAX_SNAPSHOT_ATTEMPTS;attempt++){
      const canRetry=attempt+1<MAX_SNAPSHOT_ATTEMPTS;
      const revisionRow=await this.revision(input);
      if(revisionRow===null)return {state:reject("claim")};
      const revision=revisionRow.revision;
      const [events,initial]=await Promise.all([
        this.sql.prepare("SELECT document FROM managed_session_events WHERE workspace_id=? AND session_id=?").bind(c.workspaceId,c.sessionId).all<Row>(),
        this.sql.prepare("SELECT document,sequence FROM managed_session_initial_events WHERE workspace_id=? AND session_id=?").bind(c.workspaceId,c.sessionId).all<Row>(),
      ]);
      // Confirm snapshot consistency before inspectCanonicalWorkTurn: a concurrent
      // turn or usage append can bump revision during reads, causing torn rows
      // or position.revision > revision gaps. Retry cleanly on revision bumps;
      // never retry claim loss.
      const snapshotCheck=await this.checkSnapshotRevision(input,revisionRow,canRetry);
      if(snapshotCheck==="retry")continue;
      if(snapshotCheck!=="current")return {state:snapshotCheck};
      const snapshot = [...(events.results ?? []), ...(initial.results ?? [])]
        .map(row => ({ ...row, decoded: decodeSessionEventDocument(row.document) }));
      const plan = inspectCanonicalWorkTurn({ rows: snapshot, revision, sessionId: c.sessionId,
        turnId: input.turnId, workId: c.workId, generation: c.generation });
      if (plan.type !== "turn") return { state: plan };
      // A queued input is not another active execution. Finishing this consumed
      // turn never stops Work or consumes its successor. A successor that has
      // already started does block old-turn state/physical publication.
      if (plan.successors.some(next => next.consumption === "other-turn")) {
        return { state: reject("newer_input") };
      }
      // Pending successors do not invalidate admission of the earlier root.
      // Bootstrap chooses canonical order; this read never consumes either input.
      const { rows, source, terminal } = plan;
      // Archiving ends admission and sandbox ownership, but it must not erase a
      // terminal already committed by this Work. Cleanup publication is
      // idempotent and may finish after the client archives the Session; an
      // archived, non-terminal turn can never be admitted or settled here.
      if (revisionRow.archived && terminal === null) return {state:reject("session_archived")};
      if(!terminal && source.decoded.consumedByExecutionId===undefined) {
        // Admission is distinct from terminal evidence. Reuse the shared parked
        // call planner; its latest status is never a committed-turn receipt.
        const wire=rows.map(({decoded:{event}})=>{
          const e=event as typeof event & {customToolUseId?:string;toolUseId?:string;sessionThreadId?:string;stopReason?:{type:string;eventIds?:string[]}};
          return {...e,session_thread_id:e.sessionThreadId,custom_tool_use_id:e.customToolUseId,tool_use_id:e.toolUseId,
            stop_reason:e.stopReason && {type:e.stopReason.type,event_ids:e.stopReason.eventIds}};
        });
        const pending=outstandingRequiresAction(wire);
        if(pending && pending.length>0)return {state:gap("requires_action_pending")};
        const current=await new SqlSessionRuntimeProjectionPersistence(this.sql, { dialect: this.dialect }).findCurrent(c);
        if(current && sessionBudgetExhausted(current.session))return {state:gap("budget_paused")};
        const work=await this.sql.prepare("SELECT state FROM managed_environment_work WHERE workspace_id=? AND id=?")
          .bind(c.workspaceId,c.workId).first<{state:string}>();
        if(work?.state==="stopping")return {state:reject("work_stopping")};
        const postAdmissionCheck=await this.checkSnapshotRevision(input,revisionRow,canRetry);
        if(postAdmissionCheck==="retry")continue;
        if(postAdmissionCheck!=="current")return {state:postAdmissionCheck};
      }
      return {state:{type:"current",revision,consumed:source.decoded.consumedByExecutionId===input.turnId,terminal},source,pendingRequestIds:plan.pendingRequestIds};
    }
    return {state:reject("authority_changed")};
  }
  async inspect(input:WorkTurnRequest):Promise<WorkTurnState>{return (await this.load(input)).state;}
  async commit(input:WorkTurnRevision & {stopReason:WorkTerminalStopReason;processedAt:string;failure?:"run"|"finalization"}):Promise<WorkTurnState>{
    const {state,source,pendingRequestIds}=await this.load(input);
    if(state.type!=="current")return state;
    if(state.terminal)return state;
    if(state.revision!==input.revision || !state.consumed || !source)return reject("turn_revision");
    const persistence=new SqlSessionRuntimeProjectionPersistence(this.sql, { dialect: this.dialect });
    const current=await persistence.findCurrent(input.claim);
    if(!current || current.revision!==input.revision)return reject("turn_revision");
    const id=`work-terminal:${encodeURIComponent(input.claim.workId)}:${input.claim.generation}:${encodeURIComponent(input.turnId)}:${input.revision}`;
    // Canonical pending calls, not a native cancellation/end_turn label,
    // determine the first custom-tool pause. The same revision/claim CAS below
    // fences this decision and preserves completed ordinary tool results.
    const stopReason = input.stopReason.type === "end_turn" && pendingRequestIds?.length
      ? {type:"requires_action" as const,eventIds:pendingRequestIds} : input.stopReason;
    const events:RuntimeProducedSessionEvent[]=input.failure ? [
      {id:id+":error",type:"session.error",processedAt:input.processedAt,error:{type:"unknown_error",message:input.failure==="run"?"Work run failed":"Work finalization failed",retryStatus:"exhausted"}},
      {id,type:"session.status_idle",processedAt:input.processedAt,stopReason:{type:"retries_exhausted"}},
    ] : [{id,type:"session.status_idle",processedAt:input.processedAt,stopReason}];
    // Reuse the existing budget/usage/exhausted policy, while constraining its
    // persistence to the caller's *captured* revision rather than refreshing it.
    const application=new SessionRuntimeProjectionApplicationService({workspaceId:input.claim.workspaceId,persistence:{
      findCurrent:async()=>current,
      project:command=>persistence.project({...command,expectedRevision:input.revision,workFinalization:{holder:input.claim.holder,turnId:input.turnId,
        inputId:source.decoded.event.id,inputDocument:source.document,bootstrapSequence:source.sequence,dialect:this.dialect}}),
    }});
    const result=await application.recordSessionRuntimeEvents({sessionId:input.claim.sessionId,environmentWorkFence:input.claim,events});
    if(result.type!=="recorded")return reject(result.type);
    return this.inspect(input);
  }
}
