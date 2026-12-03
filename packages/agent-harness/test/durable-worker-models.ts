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
