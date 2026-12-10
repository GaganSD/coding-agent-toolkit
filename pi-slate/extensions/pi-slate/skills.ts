import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installTemplatePicker } from "./template-picker.ts";

export const installSkillPicker = (pi: ExtensionAPI, shortcut?: string, copy?: (text: string) => Promise<void>): void =>
  installTemplatePicker(pi, {
    source: "skill",
    title: "Skills",
    heading: "Skills",
    unreadable: "skill",
    emptyCatalogue: "No readable skills. Add skills and run /reload.",
    emptyBody: "Empty skill",
    id: (_path, name) => name,
    insertText: skill => `/${skill.id} `,
  }, shortcut, copy);
