import { readFile } from "fs/promises";
import path from "path";

import { handle } from "@/lib/server/http";

export interface EnvVar {
  key: string;
  value: string;
  set: boolean;
}

export interface EnvGroup {
  id: string;
  label: string;
  vars: EnvVar[];
}

/** Groups .env.local keys the way Settings talks about accounts. */
const GROUPS: { id: string; label: string; match: (key: string) => boolean }[] = [
  { id: "algotest", label: "AlgoTest", match: (k) => k.startsWith("ALGOTEST_") },
  { id: "fyers", label: "Fyers", match: (k) => k.startsWith("FYERS_") },
  { id: "xts", label: "Muthu · XTS", match: (k) => k.startsWith("XTS_") },
  { id: "fivepaisa", label: "Saranya · 5paisa Xstream", match: (k) => k.startsWith("FIVEPAISA_") },
  { id: "firstock", label: "Indra · Firstock", match: (k) => k.startsWith("FIRSTOCK_") && !k.startsWith("FIRSTOCK2_") },
  { id: "firstock2", label: "Firstock (2nd account)", match: (k) => k.startsWith("FIRSTOCK2_") },
];

function parseEnv(text: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out.push({ key, value });
  }
  return out;
}

export function GET() {
  return handle(async () => {
    const filePath = path.join(process.cwd(), ".env.local");
    let text = "";
    let exists = true;
    try {
      text = await readFile(filePath, "utf8");
    } catch {
      exists = false;
    }
    const parsed = exists ? parseEnv(text) : [];
    const used = new Set<string>();
    const groups: EnvGroup[] = GROUPS.map((g) => {
      const vars = parsed
        .filter((p) => g.match(p.key))
        .map((p) => {
          used.add(p.key);
          return { key: p.key, value: p.value, set: p.value.length > 0 };
        });
      return { id: g.id, label: g.label, vars };
    }).filter((g) => g.vars.length > 0);

    const other = parsed
      .filter((p) => !used.has(p.key))
      .map((p) => ({ key: p.key, value: p.value, set: p.value.length > 0 }));
    if (other.length) groups.push({ id: "other", label: "Other", vars: other });

    return { exists, path: ".env.local", groups };
  });
}
