/**
 * Collects one native installer and records the source and binary checksums
 * used to identify it in the desktop packaging workflow.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

const [, , target, format] = process.argv;
const extensions = new Map([
  ["deb", ".deb"],
  ["dmg", ".dmg"],
  ["nsis", ".exe"],
]);
const extension = extensions.get(format);
const revision = process.env.GITHUB_SHA;
if (!target || !extension || !revision) {
  throw new Error("Expected a Rust target, bundle format, and GITHUB_SHA");
}

const bundles = join(
  process.env.CARGO_TARGET_DIR ?? "target",
  target,
  "release",
  "bundle",
  format,
);
const entries = await readdir(bundles, { withFileTypes: true });
const installers = entries.filter(
  (entry) => entry.isFile() && entry.name.endsWith(extension),
);
if (installers.length !== 1) {
  throw new Error(
    `Expected one ${extension} installer in ${bundles}, found ${installers.length}`,
  );
}

const config = JSON.parse(
  await readFile("apps/desktop/src-tauri/tauri.conf.json", "utf8"),
);
const artifact = installers[0].name;
const source = join(bundles, artifact);
const hash = createHash("sha256");
for await (const chunk of createReadStream(source)) {
  hash.update(chunk);
}
const sha256 = hash.digest("hex");
const metadata = {
  product: config.productName,
  identifier: config.identifier,
  version: config.version,
  revision,
  target,
  artifact,
  bytes: (await stat(source)).size,
  sha256,
};

const destination = "desktop-package";
await mkdir(destination, { recursive: true });
await copyFile(source, join(destination, artifact));
await writeFile(join(destination, "SHA256SUMS"), `${sha256}  ${artifact}\n`);
await writeFile(
  join(destination, "build.json"),
  `${JSON.stringify(metadata, null, 2)}\n`,
);
