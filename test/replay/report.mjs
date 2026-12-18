import { readFile } from "node:fs/promises";
import { print } from "./reports/index.mjs";
if (process.argv.length < 3) throw Error("Pass one or more replay report JSON paths");
for (const file of process.argv.slice(2)) print(JSON.parse(await readFile(file, "utf8")));
