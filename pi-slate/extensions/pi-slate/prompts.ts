import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installTemplatePicker } from "./template-picker.ts";

export const installPromptPicker = (pi: ExtensionAPI, shortcut?: string, copy?: (text: string) => Promise<void>): void =>
  installTemplatePicker(pi, {
    source: "prompt",
    title: "Prompts",
    heading: "Templates",
    unreadable: "prompt template",
    emptyCatalogue: "No readable prompt templates. Add templates and run /reload.",
    emptyBody: "Empty template",
    id: path => basename(path, ".md").replace(/^prompt:/, ""),
    insertText: template => template.content,
  }, shortcut, copy);
