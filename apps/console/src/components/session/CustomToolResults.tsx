import { useState } from "react";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import type { PendingManagedAction } from "@openma/common/session-events/managed";

export function CustomToolResults({ actions, onSubmit }: {
  actions: readonly PendingManagedAction[];
  onSubmit(id: string, text: string): Promise<void>;
}) {
  return <div aria-label="Outstanding custom tool requests">{actions.map(action =>
    <CustomToolResult key={action.id} action={action} onSubmit={onSubmit} />)}</div>;
}

function CustomToolResult({ action, onSubmit }: {
  action: PendingManagedAction;
  onSubmit(id: string, text: string): Promise<void>;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  return <form className="rounded-lg border border-border bg-bg-surface p-3.5 space-y-2.5 text-sm text-fg" onSubmit={async event => {
    event.preventDefault();
    setSending(true); setError("");
    try { await onSubmit(action.id, text); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setSending(false); }
  }}>
    <p className="font-medium text-fg">Result requested: {String(action.event.name)}</p>
    <pre className="overflow-auto rounded-md border border-border bg-bg px-2.5 py-2 font-mono text-xs text-fg-muted">{JSON.stringify(action.event.input, null, 2)}</pre>
    <Label className="flex flex-col items-start gap-1.5 text-xs font-medium text-fg-muted">Tool result<Textarea aria-label={`Result for ${String(action.event.name)}`} value={text}
      onChange={event => setText(event.target.value)} disabled={sending} className="w-full border-border bg-bg text-fg" /></Label>
    <Button type="submit" disabled={sending || !text.trim()}>{sending ? "Sending…" : "Submit result"}</Button>
    {error && <p className="text-xs text-danger" role="alert">{error}</p>}
  </form>;
}
