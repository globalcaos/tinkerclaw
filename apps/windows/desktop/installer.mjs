// Build beside the staged tree, never write an installer into its own input.
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname, posix } from "node:path";
import { audit, digest } from "../pack/payload.mjs";

const [folder,version] = process.argv.slice(2);
if (!folder || !/^\d+\.\d+\.\d+$/.test(version ?? "")) throw Error("Usage: node installer.mjs path/to/payload 0.1.0");
const root = resolve(folder);
const cwd = dirname(root);
if (root !== resolve(cwd, "payload")) throw Error("Name the staged folder payload");
const output=resolve(cwd, `TinkerClaw-${version}-x64.exe`);
if (existsSync(output)) throw Error("Use a new release folder");
const actual=audit(root);
const manifest=JSON.parse(readFileSync(resolve(root,"payload-manifest.json"),"utf8"));
if (manifest.platform!=="win32-x64" || !actual["TinkerClaw.exe"] || !actual["runtime/start.mjs"] || !actual["node.exe"]) throw Error("Incomplete desktop payload");
for(const [file,hash] of Object.entries(manifest.files)) if(actual[file]!==hash) throw Error(`Payload changed: ${file}`);
const directories=new Set();
const remove=[];
for(const file of Object.keys(actual)) {
  if(!Object.hasOwn(manifest.files,file) && !["TinkerClaw.exe","payload-manifest.json"].includes(file)) throw Error(`Unexpected file: ${file}`);
  if(/[\x00-\x1f]/.test(file) || file.includes("${"))throw Error("Invalid installer path");
  const name=file.replaceAll("$",()=> "$$");
  remove.push(`Delete "$INSTDIR\\${name.replaceAll("/", "\\")}"`);
  for(let d=posix.dirname(name); d!=="."; d=posix.dirname(d)) directories.add(d);
}
for (const d of [...directories].sort((a,b)=>b.length-a.length))remove.push(`RMDir "$INSTDIR\\${d.replaceAll("/", "\\")}"`);
writeFileSync(resolve(cwd,"remove-files.nsh"),"\ufeff"+remove.join("\r\n")+"\r\n",{flag:"wx"});
copyFileSync(new URL("./setup.nsi",import.meta.url),resolve(cwd,"setup.nsi"),1);
const flag = process.platform === "win32" ? "/" : "-";
execFileSync(process.env.MAKENSIS || "makensis",[`${flag}V2`,`${flag}DVERSION=${version}`,"setup.nsi"],{cwd,stdio:"inherit"});
console.log(digest(readFileSync(output)),output);
