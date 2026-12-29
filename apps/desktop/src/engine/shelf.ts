// The products that were added to this Deployer: a file for each, with where it comes from and what its
// settings file said at the newest commit.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DeployError, type Shelf, type Source } from "../shared/internal";
import { createSource, type SourceOptions } from "./source";

export function createShelf({ dir, ...opts }: Pick<SourceOptions, "box" | "fetchFn" | "now"> & { dir: string }): Shelf {
  const added = new Map<string, { path: string; source: Source }>();
  const open = (path: string): Source => createSource({ ...opts, path, added: true, standard: null, defaults: { repository: "", branch: "", commit: "" } });
  const productAt = (source: Source) => source.latest().definition;

  for (const name of existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")).sort() : []) {
    const path = join(dir, name);
    const source = open(path);
    const product = productAt(source);
    // An unreadable file is left alone: it can still be repaired by hand.
    if (product && !added.has(product.id)) added.set(product.id, { path, source });
  }

  return {
    products: () => [...added.values()].map(({ source }) => productAt(source)!).sort((a, b) => a.name.localeCompare(b.name)),
    source: (product) => added.get(product)?.source ?? null,

    async add(input) {
      const path = join(dir, `${randomUUID()}.json`);
      const source = open(path);
      await source.save(input);
      const product = productAt(source)!;
      if (added.has(product.id)) {
        rmSync(path, { force: true });
        throw new DeployError({ title: `${product.name} is here already.`, hint: "To use another repository or branch for it, change its source." });
      }
      added.set(product.id, { path, source });
      return product;
    },

    remove(product) {
      const found = added.get(product);
      if (!found) return;
      rmSync(found.path, { force: true });
      added.delete(product);
    },
  };
}
