import type { SentSessionEvent } from "@open-managed-agents/managed-agents-ports/domain/session-event";
import type { WorkOutcomeInterruptPort } from "@open-managed-agents/managed-agents-ports/session-events/work-outcome-interrupt";

export type { WorkOutcomeInterruptPort } from "@open-managed-agents/managed-agents-ports/session-events/work-outcome-interrupt";
export async function settleAcceptedWorkOutcomeInterrupts(port:WorkOutcomeInterruptPort|undefined,input:{workspaceId:string;sessionId:string;events:readonly SentSessionEvent[]}):Promise<void>{
  if(!port)return;
  for(const event of input.events)if(event.type==="user.interrupt" && event.environmentWorkId!=null)
    await port.settle({workspaceId:input.workspaceId,sessionId:input.sessionId,interruptId:event.id});
}
