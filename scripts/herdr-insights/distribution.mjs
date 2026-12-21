import { promises as fs } from "node:fs";
import path from "node:path";

import { lstatOrNull } from "../../herdr-insights/scripts/lib.mjs";
import { validatePng } from "./png.mjs";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function inspectDistribution(packageRoot) {
  const errors = [];
  const notes = [];

  if (path.basename(packageRoot) !== "herdr-insights") {
    errors.push("Distribution folder must be herdr-insights");
  }
  for (const [relative, message] of [
    ["layouts", "Herdr mods must not ship layouts/"],
    ["tests", "Developer tests and fixtures must stay outside herdr-insights/"],
  ]) {
    try {
      if (await lstatOrNull(path.join(packageRoot, relative))) errors.push(message);
    } catch (error) {
      errors.push(`Cannot inspect ${relative}: ${error.message}`);
    }
  }

  try {
    const keysPath = path.join(packageRoot, "keys.json");
    const stat = await lstatOrNull(keysPath);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isFile()) {
        errors.push("keys.json must be a regular file");
      } else {
        const keys = JSON.parse(await fs.readFile(keysPath, "utf8"));
        if (!isPlainObject(keys)) {
          errors.push("keys.json must contain a JSON object");
        } else {
          for (const [section, entries] of Object.entries(keys)) {
            if (!/^(?:global|terminal|layout:[a-zA-Z0-9][a-zA-Z0-9_-]*|mod:[a-zA-Z0-9][a-zA-Z0-9_-]*)$/.test(section)) {
              errors.push(`keys.json has an unsupported section: ${section}`);
            } else if (!isPlainObject(entries)) {
              errors.push(`keys.json section ${section} must be an object`);
            } else {
              for (const [key, action] of Object.entries(entries)) {
                const validAction = (typeof action === "string" && action.length > 0) ||
                  (isPlainObject(action) && typeof action.command === "string" && action.command.length > 0 &&
                    (action.args === undefined || isPlainObject(action.args)));
                if (key.length === 0 || !validAction) {
                  errors.push(`keys.json has an invalid binding: ${section}.${key}`);
                }
              }
            }
          }
        }
      }
    }
  } catch (error) {
    errors.push(`Invalid keys.json: ${error.message}`);
  }

  try {
    const mods = await fs.readdir(path.join(packageRoot, "mods"));
    if (!mods.includes("insights")) errors.push("Distribution must contain mods/insights");
    for (const name of mods) {
      if (name !== "insights" && name !== ".DS_Store") {
        errors.push(`Distribution ships one native mod; remove mods/${name}`);
      }
    }
  } catch (error) {
    errors.push(`Cannot inspect mods/: ${error.message}`);
  }

  try {
    const allowed = new Set(["install.mjs", "lib.mjs", "toolbar.mjs", "uninstall.mjs"]);
    for (const name of await fs.readdir(path.join(packageRoot, "scripts"))) {
      if (!allowed.has(name)) errors.push(`Developer tooling must stay outside herdr-insights/scripts/: ${name}`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") errors.push(`Cannot inspect install scripts: ${error.message}`);
  }

  try {
    const preview = await fs.readFile(path.join(packageRoot, "preview.png"));
    const image = validatePng(preview);
    notes.push(`preview.png is a complete ${image.width}x${image.height} PNG`);
  } catch (error) {
    errors.push(`preview.png is not a complete, valid PNG image: ${error.message}`);
  }

  try {
    const mod = JSON.parse(
      await fs.readFile(path.join(packageRoot, "mods/insights/mod.json"), "utf8"),
    );
    if (mod.title !== "Insights" || mod.place !== "none") {
      errors.push('mod.json must use title "Insights" and place "none"');
    }
    if (mod.focusable !== undefined && typeof mod.focusable !== "boolean") {
      errors.push("mod.json focusable must be a boolean");
    }
    if (mod.overlay !== undefined) {
      const overlay = mod.overlay;
      if (!isPlainObject(overlay)) {
        errors.push("mod.json overlay must be an object");
      } else {
        if (overlay.kind !== undefined && !["dialog", "popup", "window"].includes(overlay.kind)) {
          errors.push("mod.json overlay kind must be dialog, popup or window");
        }
        for (const field of ["width", "height"]) {
          if (overlay[field] !== undefined && (typeof overlay[field] !== "number" || !Number.isFinite(overlay[field]) || overlay[field] <= 0)) {
            errors.push(`mod.json overlay ${field} must be a positive number`);
          }
        }
        if (overlay.key !== undefined && (typeof overlay.key !== "string" || overlay.key.length === 0)) {
          errors.push("mod.json overlay key must be a non-empty string");
        }
        if (overlay.keep !== undefined && typeof overlay.keep !== "boolean") {
          errors.push("mod.json overlay keep must be a boolean");
        }
        if (overlay.keep === true && (typeof overlay.key !== "string" || overlay.key.length === 0)) {
          errors.push("mod.json overlay keep requires key");
        }
      }
    }
    if (mod.palette !== undefined) {
      if (!Array.isArray(mod.palette) || mod.palette.length === 0) {
        errors.push("mod.json palette must be a non-empty array");
      } else {
        for (const entry of mod.palette) {
          if (!isPlainObject(entry) || typeof entry.title !== "string" || entry.title.length === 0 ||
              typeof entry.command !== "string" || entry.command.length === 0) {
            errors.push("mod.json palette entries need a title and command");
          } else if (entry.args !== undefined && !isPlainObject(entry.args)) {
            errors.push("mod.json palette entry args must be an object");
          }
        }
      }
    }
  } catch (error) {
    errors.push(`Invalid Herdr distribution: ${error.message}`);
  }

  return { errors, notes };
}
