import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";

export function parallelReadModel() {
  const seenMessages: unknown[] = [];
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("read", { file_path: "/workspace/a.txt" }, { id: "cf_read_1" }),
        fauxToolCall("read", { file_path: "/workspace/b.txt" }, { id: "cf_read_2" }),
      ],
      { stopReason: "toolUse" },
    ),
    (context) => {
      seenMessages.push(structuredClone(context.messages));
      return fauxAssistantMessage("Read both files on CF.");
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, seenMessages };
}

export function confirmedBashModel() {
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("bash", { command: "echo cf-confirmed-worker" }, { id: "cf_ask_1" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Confirmed command done on CF."),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

export function egressFollowupModel() {
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("read", { file_path: "/workspace/egress.txt" }, { id: "cf_egress_read" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("First turn done."),
    fauxAssistantMessage("Follow-up turn done."),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

export function evictionRecoveryModel() {
  const seenMessages: unknown[] = [];
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  faux.setResponses([
    (context) => {
      seenMessages.push(structuredClone(context.messages));
      return fauxAssistantMessage("Recovered after eviction.");
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, seenMessages };
}

export function outcomeRevisionModel() {
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  faux.setResponses([
    fauxAssistantMessage("Initial draft without marker."),
    fauxAssistantMessage(
      [fauxToolCall("read", { file_path: "/workspace/marker.txt" }, { id: "cf_out_read" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Updated with CF_OUTCOME_MARKER_OK"),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}
